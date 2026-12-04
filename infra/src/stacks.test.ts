/**
 * CDK assertion tests (Stage 9a): the synthesized templates, with Lambda bundling skipped (the bundle has its own test).
 * Synthetic values only; the alarm address is a placeholder.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AWS_PLACEMENT,
  AWS_PROD,
  LAMBDA_ENV_OVERRIDES,
  SSM_PREFIX_ENV,
  TABLES,
  TABLE_KEYS,
} from '@budget-helper/adapters';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_THROTTLE, AppStack, SYNC_TABLES } from './app-stack.js';
import { CertStack } from './cert-stack.js';
import { BLOB_CHECK_PREFIX, DataStack } from './data-stack.js';
import { PIPELINE_STACKS, SSM_PREFIX, STACK_NAMES, TABLE_PREFIX } from './settings.js';

const ALARM_EMAIL = 'alarms@example.com';
let webDist: string;
let data: Template;
let app: Template;
let appJson: string;
let dataJson: string;

beforeAll(() => {
  webDist = mkdtempSync(join(tmpdir(), 'bh-web-'));
  writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>t</title>');
  const cdkApp = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const env = { account: '111111111111', region: 'us-east-1' };
  const dataStack = new DataStack(cdkApp, 'Data', { env, tablePrefix: TABLE_PREFIX });
  const appStack = new AppStack(cdkApp, 'App', {
    env,
    tablePrefix: TABLE_PREFIX,
    ssmPrefix: SSM_PREFIX,
    tables: dataStack.tables,
    blobBucket: dataStack.blobBucket,
    alarmEmail: ALARM_EMAIL,
    webDist,
  });
  data = Template.fromStack(dataStack);
  app = Template.fromStack(appStack);
  appJson = JSON.stringify(app.toJSON());
  dataJson = JSON.stringify(data.toJSON());
});

afterAll(() => {
  rmSync(webDist, { recursive: true, force: true });
});

const policyStatements = (t: Template, roleLogicalIdPrefix: string) =>
  Object.entries(t.findResources('AWS::IAM::Policy'))
    .filter(([id]) => id.startsWith(roleLogicalIdPrefix))
    .flatMap(
      ([, r]) =>
        (r as { Properties: { PolicyDocument: { Statement: Record<string, unknown>[] } } }).Properties.PolicyDocument
          .Statement,
    );

describe('Data stack', () => {
  it('builds every table from the shared definitions, on demand, protected and retained', () => {
    data.resourceCountIs('AWS::DynamoDB::Table', TABLE_KEYS.length);
    for (const key of TABLE_KEYS) {
      data.hasResource('AWS::DynamoDB::Table', {
        Properties: Match.objectLike({
          TableName: `${TABLE_PREFIX}${TABLES[key].name}`,
          BillingMode: 'PAY_PER_REQUEST',
          DeletionProtectionEnabled: true,
        }),
        DeletionPolicy: 'Retain',
        UpdateReplacePolicy: 'Retain',
      });
    }
    data.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: `${TABLE_PREFIX}SourceEmails`,
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({ IndexName: 'byWaiting', Projection: { ProjectionType: 'ALL' } }),
      ]),
    });
  });

  it('keeps the raw-email bucket private, encrypted, https-only and retained, with no expiry on emails', () => {
    data.hasResource('AWS::S3::Bucket', {
      Properties: Match.objectLike({
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
        },
      }),
      DeletionPolicy: 'Retain',
    });
    data.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
        ]),
      },
    });
    const rules = (
      Object.values(data.findResources('AWS::S3::Bucket'))[0] as {
        Properties: { LifecycleConfiguration: { Rules: { Prefix?: string; ExpirationInDays?: number }[] } };
      }
    ).Properties.LifecycleConfiguration.Rules;
    for (const rule of rules.filter((r) => r.ExpirationInDays !== undefined))
      expect(rule.Prefix).toBe(BLOB_CHECK_PREFIX);
    // blobs:check writes under the same prefix the bucket expires, and never among the emails.
    expect(BLOB_CHECK_PREFIX).toBe(AWS_PROD.blobCheckPrefix);
    expect(BLOB_CHECK_PREFIX.startsWith('emails/')).toBe(false);
  });

  it('outputs the raw-email bucket name for .env.aws (BLOB_S3_BUCKET)', () => {
    const [id] = Object.keys(data.findResources('AWS::S3::Bucket'));
    data.hasOutput('BlobBucketName', { Value: { Ref: id } });
  });
});

describe('App stack', () => {
  it('has no VPC and no public bucket', () => {
    for (const type of ['AWS::EC2::VPC', 'AWS::EC2::NatGateway', 'AWS::EC2::SecurityGroup'])
      app.resourceCountIs(type, 0);
    for (const fn of Object.values(app.findResources('AWS::Lambda::Function'))) {
      expect((fn as { Properties: Record<string, unknown> }).Properties.VpcConfig).toBeUndefined();
    }
    app.allResourcesProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
  });

  it('runs both Lambdas on Node 24 arm64 with no reserved concurrency (the account limit of 10 allows none)', () => {
    const fns = app.findResources('AWS::Lambda::Function', { Properties: { Runtime: 'nodejs24.x' } });
    expect(Object.keys(fns)).toHaveLength(2);
    for (const fn of Object.values(fns)) {
      const p = (fn as { Properties: Record<string, unknown> }).Properties;
      expect(p.Architectures).toEqual(['arm64']);
      expect(p.ReservedConcurrentExecutions).toBeUndefined();
    }
  });

  it('never retries a sync: no async retries, no schedule retries, every 15 minutes', () => {
    app.resourcePropertiesCountIs('AWS::Lambda::EventInvokeConfig', { MaximumRetryAttempts: 0 }, 2);
    app.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: 'rate(15 minutes)',
      State: 'ENABLED',
      Target: Match.objectLike({ RetryPolicy: Match.objectLike({ MaximumRetryAttempts: 0 }) }),
    });
  });

  it('keeps logs 30 days', () => {
    app.resourceCountIs('AWS::Logs::LogGroup', 2);
    app.allResourcesProperties('AWS::Logs::LogGroup', { RetentionInDays: 30 });
  });

  it('puts only derived values in Lambda environments: the API gets the AI off and the Sync-now target', () => {
    app.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: {
          TABLE_PREFIX,
          BLOB_STORE: 's3',
          BLOB_S3_BUCKET: Match.anyValue(),
          SSM_PREFIX,
          NODE_ENV: 'production',
          API_PORT: '8787',
          SUGGESTER: 'off',
          SYNC_FUNCTION_NAME: Match.anyValue(),
        },
      },
    });
    app.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: { TABLE_PREFIX, BLOB_STORE: 's3', BLOB_S3_BUCKET: Match.anyValue(), SSM_PREFIX } },
      Timeout: 900,
    });
  });

  it('scopes IAM: no wildcard actions or resources, each Lambda its own SSM paths and tables', () => {
    // Our roles: the two Lambdas and the schedule. CDK's BucketDeployment helper (which uploads the web app) needs
    // `cloudfront:CreateInvalidation` on `*` (CloudFront has no resource-level permission for it): not ours to scope.
    const ours = ['ApiApiFunctionServiceRole', 'WorkerSyncFunctionServiceRole', 'SchedulerRoleForTarget'].flatMap((p) =>
      policyStatements(app, p),
    );
    expect(ours.length).toBeGreaterThan(5);
    for (const s of ours) {
      for (const a of [s.Action].flat()) expect(a).not.toMatch(/^\*$|:\*$/);
      expect([s.Resource].flat()).not.toContain('*');
    }

    const api = JSON.stringify(policyStatements(app, 'ApiApiFunctionServiceRoleDefaultPolicy'));
    const sync = JSON.stringify(policyStatements(app, 'WorkerSyncFunctionServiceRoleDefaultPolicy'));
    expect(sync).toContain(`parameter${SSM_PREFIX}/sync`);
    expect(sync).not.toContain(`parameter${SSM_PREFIX}/api`);
    expect(api).toContain(`parameter${SSM_PREFIX}/api`);
    expect(api).not.toContain(`parameter${SSM_PREFIX}/sync`);
    expect(api).toContain('lambda:InvokeFunction');
    expect(sync).not.toContain('lambda:InvokeFunction');
    // The sync Lambda reaches only its repositories' tables (no Users, no Interactions).
    for (const key of TABLE_KEYS) {
      const ref = `GetAttTable${TABLES[key].name}Arn`; // the Data stack's export of the table's ARN
      if (SYNC_TABLES.includes(key)) expect(sync).toContain(ref);
      else expect(sync).not.toContain(ref);
      expect(api).toContain(ref);
    }
    // ListBucket on the bucket (S3 answers NoSuchKey, not 403) and objects only under emails/.
    for (const doc of [api, sync]) {
      expect(doc).toContain('s3:ListBucket');
      expect(doc).toContain('/emails/*');
      expect(doc).toContain('s3:GetObject');
    }
    // Only sync stores emails; the internet-facing API can read them but never overwrite one.
    expect(sync).toContain('s3:PutObject');
    expect(api).not.toContain('s3:PutObject');
  });

  it('throttles the HTTP API', () => {
    app.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      DefaultRouteSettings: { ThrottlingRateLimit: API_THROTTLE.rate, ThrottlingBurstLimit: API_THROTTLE.burst },
    });
  });

  it('serves the web app through CloudFront: https, OAC, the SPA rewrite, /api/* uncached to the HTTP API', () => {
    app.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultRootObject: 'index.html',
        DefaultCacheBehavior: Match.objectLike({
          ViewerProtocolPolicy: 'redirect-to-https',
          FunctionAssociations: [Match.objectLike({ EventType: 'viewer-request' })],
        }),
        CacheBehaviors: [
          Match.objectLike({
            PathPattern: '/api/*',
            ViewerProtocolPolicy: 'https-only',
            CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad', // CachingDisabled
            OriginRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac', // AllViewerExceptHostHeader
          }),
        ],
      }),
    });
    app.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    // No error-page fallback: it would replace the API's JSON errors with the app's HTML.
    const dist = Object.values(app.findResources('AWS::CloudFront::Distribution'))[0] as {
      Properties: { DistributionConfig: Record<string, unknown> };
    };
    expect(dist.Properties.DistributionConfig.CustomErrorResponses).toBeUndefined();
    app.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: Match.objectLike({
          ContentSecurityPolicy: Match.objectLike({
            ContentSecurityPolicy: Match.stringLikeRegexp("script-src 'self'"),
          }),
          FrameOptions: Match.objectLike({ FrameOption: 'DENY' }),
        }),
      }),
    });
  });

  it('emails alarms: sync errors, no successful sync in 2 h (missing data breaches), API errors and 5xx', () => {
    app.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: ALARM_EMAIL });
    app.resourceCountIs('AWS::CloudWatch::Alarm', 4);
    app.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: 'BudgetHelper',
      MetricName: 'SyncSucceeded',
      Period: 7200,
      ComparisonOperator: 'LessThanThreshold',
      Threshold: 1,
      TreatMissingData: 'breaching',
    });
    app.allResourcesProperties('AWS::CloudWatch::Alarm', {
      AlarmActions: [Match.objectLike({ Ref: Match.anyValue() })],
    });
  });

  it('contains no SSM parameter and no secret-looking value: only paths and names', () => {
    for (const [t, json] of [
      [app, appJson],
      [data, dataJson],
    ] as const) {
      expect(json).not.toMatch(/sk-ant-|BEGIN PRIVATE KEY|refresh_token|client_secret/i);
      t.resourceCountIs('AWS::SSM::Parameter', 0);
    }
  });

  it('puts the alarm address only in the subscription endpoint, never in a resource ID or path (diff review)', () => {
    const local = ALARM_EMAIL.split('@')[0] ?? ALARM_EMAIL;
    for (const t of [app, data]) {
      const resources = t.toJSON() as { Resources: Record<string, { Metadata?: Record<string, unknown> }> };
      for (const [id, r] of Object.entries(resources.Resources)) {
        expect(id).not.toContain(local);
        expect(JSON.stringify(r.Metadata ?? {})).not.toContain(local);
      }
    }
    app.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: ALARM_EMAIL });
    expect(appJson.split(ALARM_EMAIL).length - 1).toBe(1); // the endpoint, once
  });

  it("sets only `lambda`-placed keys, the Lambda's overrides and SSM_PREFIX as environment variables", () => {
    // Enforced on the synthesized template itself, so a private key can't reach it by a later CDK change (review).
    const byRuntime = app.findResources('AWS::Lambda::Function', { Properties: { Runtime: 'nodejs24.x' } });
    for (const [id, fn] of Object.entries(byRuntime)) {
      const lambda = id.startsWith('Api') ? 'api' : 'sync';
      const allowed = new Set<string>([
        ...Object.entries(AWS_PLACEMENT)
          .filter(([, p]) => p.where === 'lambda')
          .map(([k]) => k),
        ...Object.keys(LAMBDA_ENV_OVERRIDES[lambda]),
        SSM_PREFIX_ENV,
      ]);
      const vars = Object.keys(
        (fn as { Properties: { Environment: { Variables: Record<string, unknown> } } }).Properties.Environment
          .Variables,
      );
      for (const v of vars) expect(allowed.has(v), `${lambda}: ${v}`).toBe(true);
    }
  });

  it('has no custom domain or certificate without WEB_DOMAIN, and AppUrl is the CloudFront address', () => {
    const dist = Object.values(app.findResources('AWS::CloudFront::Distribution'))[0] as {
      Properties: { DistributionConfig: Record<string, unknown> };
    };
    expect(dist.Properties.DistributionConfig.Aliases).toBeUndefined();
    expect(dist.Properties.DistributionConfig.ViewerCertificate).toBeUndefined();
    const fn = Object.values(app.findResources('AWS::CloudFront::Function'))[0] as {
      Properties: { FunctionCode: string };
    };
    expect(fn.Properties.FunctionCode).not.toContain('statusCode: 301');
    expect(JSON.stringify(app.findOutputs('AppUrl'))).toContain('DomainName');
  });
});

describe('with a custom domain (Stage 9b)', () => {
  const DOMAIN = 'budget.example.com';
  let cert: Template;
  let site: Template;

  beforeAll(() => {
    const cdkApp = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const env = { account: '111111111111', region: 'us-east-1' };
    const dataStack = new DataStack(cdkApp, 'Data', { env, tablePrefix: TABLE_PREFIX });
    const certStack = new CertStack(cdkApp, 'Cert', { env, domain: DOMAIN });
    const appStack = new AppStack(cdkApp, 'App', {
      env,
      tablePrefix: TABLE_PREFIX,
      ssmPrefix: SSM_PREFIX,
      tables: dataStack.tables,
      blobBucket: dataStack.blobBucket,
      alarmEmail: ALARM_EMAIL,
      webDist,
      web: { domain: DOMAIN, certificate: certStack.certificate },
    });
    cert = Template.fromStack(certStack);
    site = Template.fromStack(appStack);
  });

  it('requests a DNS-validated certificate for exactly the domain, with no Route 53 zone', () => {
    cert.resourceCountIs('AWS::CertificateManager::Certificate', 1);
    cert.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: DOMAIN,
      ValidationMethod: 'DNS',
      SubjectAlternativeNames: Match.absent(),
      DomainValidationOptions: Match.absent(), // no hosted zone: the CNAME is added at Porkbun by hand
    });
    cert.resourceCountIs('AWS::Route53::HostedZone', 0);
  });

  it('serves the domain over SNI with the certificate, and redirects other hosts to it', () => {
    site.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Aliases: [DOMAIN],
        ViewerCertificate: Match.objectLike({
          AcmCertificateArn: Match.anyValue(),
          SslSupportMethod: 'sni-only',
          MinimumProtocolVersion: 'TLSv1.2_2021',
        }),
      }),
    });
    site.hasResourceProperties('AWS::CloudFront::Function', {
      FunctionCode: Match.stringLikeRegexp(`host !== '${DOMAIN.replaceAll('.', '\\.')}'`),
    });
    site.hasOutput('AppUrl', { Value: `https://${DOMAIN}` });
    site.hasOutput('DistributionDomainName', { Value: Match.anyValue() });
  });

  it('puts the domain only in the alias, the redirect and the AppUrl output, never in an ID or path', () => {
    for (const t of [cert, site]) {
      const resources = t.toJSON() as { Resources: Record<string, { Metadata?: Record<string, unknown> }> };
      for (const [id, r] of Object.entries(resources.Resources)) {
        expect(id.toLowerCase()).not.toContain('example');
        expect(JSON.stringify(r.Metadata ?? {})).not.toContain(DOMAIN);
      }
    }
  });

  it('deploys the pipeline stacks in order, never the Deploy stack', () => {
    expect(PIPELINE_STACKS).toEqual([STACK_NAMES.data, STACK_NAMES.cert, STACK_NAMES.app]);
    expect(PIPELINE_STACKS).not.toContain(STACK_NAMES.deploy);
  });
});
