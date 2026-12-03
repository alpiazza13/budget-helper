/**
 * `BudgetHelper-App`: the code and everything that can be replaced (owner decision D4). Four parts, each its own
 * construct (the plan's Api, Worker, Web and Ops stacks): only this stack references the Data stack.
 *
 * - Worker: the sync Lambda and its 15-minute schedule (DESIGN F10). No retries anywhere: a failed run is retried by
 *   the next scheduled one, and `lock#sync` keeps overlapping runs apart (no reserved concurrency: the account's limit
 *   of 10 leaves nothing to reserve).
 * - Api: the API Lambda behind an HTTP API, throttled so a flood of requests can't run up the bill.
 * - Web: the built web app in a private bucket behind CloudFront (OAC), `/api/*` forwarded to the HTTP API.
 * - Ops: 30-day log retention, alarms emailed through SNS.
 *
 * No VPC. Lambda environment variables hold only values derived here; secrets and private values come from SSM at cold
 * start (ADR-0029), so no template contains them. IAM is scoped to the exact tables, bucket and parameter paths.
 */
import {
  LAMBDA_ENV_OVERRIDES,
  LAMBDA_FIXED_ENV,
  LAMBDA_SCOPES,
  SSM_PREFIX_ENV,
  SYNC_SUCCESS_METRIC,
  TABLES,
  ssmScopePath,
  type LambdaName,
  type TableKey,
} from '@budget-helper/adapters';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import type { ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import { HttpApi, type CfnStage } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { Alarm, ComparisonOperator, Metric, TreatMissingData, type IMetric } from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import {
  AllowedMethods,
  CachePolicy,
  Distribution,
  Function as CfFunction,
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  HeadersFrameOption,
  HeadersReferrerPolicy,
  OriginRequestPolicy,
  PriceClass,
  ResponseHeadersPolicy,
  ViewerProtocolPolicy,
} from 'aws-cdk-lib/aws-cloudfront';
import { HttpOrigin, S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import type { CfnTable } from 'aws-cdk-lib/aws-dynamodb';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Architecture, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership, type IBucket } from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment';
import { Schedule, ScheduleExpression } from 'aws-cdk-lib/aws-scheduler';
import { LambdaInvoke } from 'aws-cdk-lib/aws-scheduler-targets';
import { Subscription, SubscriptionProtocol, Topic } from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { LAMBDA_ENTRIES, REPO_ROOT, SYNC_SCHEDULE_MINUTES } from './settings.js';
import { WEB_CSP, webRequestFunction } from './web-headers.js';

/** Tables each Lambda uses (the sync Lambda's repos; the API uses all of them). */
export const SYNC_TABLES: readonly TableKey[] = ['emails', 'suggestions', 'meta', 'rules', 'memory'];
/** The item-level calls the repositories make (TransactWrite is authorized per item as Put/Update/ConditionCheck). */
const TABLE_ACTIONS = [
  'dynamodb:GetItem',
  'dynamodb:PutItem',
  'dynamodb:UpdateItem',
  'dynamodb:DeleteItem',
  'dynamodb:ConditionCheckItem',
  'dynamodb:Query',
  'dynamodb:Scan',
];

/** HTTP API throttling (requests per second, burst): far above two people's use, low enough to cap a flood. */
export const API_THROTTLE = { rate: 20, burst: 40 } as const;

export interface AppStackProps extends StackProps {
  tablePrefix: string;
  ssmPrefix: string;
  tables: Readonly<Record<TableKey, CfnTable>>;
  blobBucket: IBucket;
  /** Where alarms are emailed (`ALARM_EMAIL` from `.env.aws`). */
  alarmEmail: string;
  /** The web app's build output to upload. */
  webDist: string;
  /**
   * The custom domain (`WEB_DOMAIN`, Stage 9b) and its certificate from the Cert stack; both or neither. Without them
   * the app is served at its `…cloudfront.net` address only.
   */
  web?: { domain: string; certificate: ICertificate };
}

export class AppStack extends Stack {
  readonly apiFunction: NodejsFunction;
  readonly syncFunction: NodejsFunction;
  readonly distribution: Distribution;

  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);

    const worker = new Construct(this, 'Worker');
    const apiPart = new Construct(this, 'Api');
    const web = new Construct(this, 'Web');
    const ops = new Construct(this, 'Ops');

    const commonEnv = {
      TABLE_PREFIX: props.tablePrefix,
      BLOB_STORE: 's3',
      BLOB_S3_BUCKET: props.blobBucket.bucketName,
      [SSM_PREFIX_ENV]: props.ssmPrefix,
    };

    // ---------- Worker ----------
    this.syncFunction = lambdaFunction(worker, 'SyncFunction', {
      entry: LAMBDA_ENTRIES.sync,
      timeout: Duration.minutes(15),
      memorySize: 512,
      environment: { ...commonEnv, ...LAMBDA_ENV_OVERRIDES.sync, ...LAMBDA_FIXED_ENV.sync },
    });
    this.grantData(this.syncFunction, props, SYNC_TABLES, 'read_write');
    this.grantSsm(this.syncFunction, props.ssmPrefix, 'sync');

    new Schedule(worker, 'SyncSchedule', {
      description: 'Budget Helper sync (DESIGN F10)',
      schedule: ScheduleExpression.rate(Duration.minutes(SYNC_SCHEDULE_MINUTES)),
      target: new LambdaInvoke(this.syncFunction, { retryAttempts: 0, maxEventAge: Duration.minutes(5) }),
    });

    // ---------- Api ----------
    this.apiFunction = lambdaFunction(apiPart, 'ApiFunction', {
      entry: LAMBDA_ENTRIES.api,
      // API Gateway's limit is 30 s; approve publishes inside the request (ADR-0020).
      timeout: Duration.seconds(29),
      memorySize: 1024,
      environment: {
        ...commonEnv,
        ...LAMBDA_ENV_OVERRIDES.api,
        ...LAMBDA_FIXED_ENV.api,
        SYNC_FUNCTION_NAME: this.syncFunction.functionName,
      },
    });
    this.grantData(this.apiFunction, props, Object.keys(TABLES) as TableKey[], 'read');
    this.grantSsm(this.apiFunction, props.ssmPrefix, 'api');
    // "Sync now": an async invoke of the sync Lambda only.
    this.syncFunction.grantInvoke(this.apiFunction);

    const httpApi = new HttpApi(apiPart, 'HttpApi', {
      description: 'Budget Helper API (reached through CloudFront /api/*)',
      defaultIntegration: new HttpLambdaIntegration('ApiIntegration', this.apiFunction),
    });
    const stage = httpApi.defaultStage?.node.defaultChild as CfnStage;
    stage.defaultRouteSettings = {
      throttlingRateLimit: API_THROTTLE.rate,
      throttlingBurstLimit: API_THROTTLE.burst,
    };

    // ---------- Web ----------
    const siteBucket = new Bucket(web, 'SiteBucket', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      // Rebuildable from the repo; kept on stack deletion only because a non-empty bucket can't be deleted anyway.
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const headers = new ResponseHeadersPolicy(web, 'SecurityHeaders', {
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: WEB_CSP, override: true },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: true, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: HeadersReferrerPolicy.NO_REFERRER, override: true },
      },
    });
    const spaRewrite = new CfFunction(web, 'SpaRewrite', {
      code: FunctionCode.fromInline(webRequestFunction(props.web?.domain)),
      runtime: FunctionRuntime.JS_2_0,
      comment: 'App routes without a file extension get /index.html; other hosts go to the custom domain',
    });
    this.distribution = new Distribution(web, 'Distribution', {
      comment: 'Budget Helper',
      ...(props.web && { domainNames: [props.web.domain], certificate: props.web.certificate }),
      defaultRootObject: 'index.html',
      priceClass: PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: headers,
        functionAssociations: [{ function: spaRewrite, eventType: FunctionEventType.VIEWER_REQUEST }],
      },
      additionalBehaviors: {
        '/api/*': {
          origin: new HttpOrigin(`${httpApi.apiId}.execute-api.${this.region}.amazonaws.com`),
          viewerProtocolPolicy: ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: AllowedMethods.ALLOW_ALL,
          // Never cached; cookies, query strings and headers (except Host, which API Gateway needs as its own) pass.
          cachePolicy: CachePolicy.CACHING_DISABLED,
          originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        },
      },
    });
    new BucketDeployment(web, 'SiteDeployment', {
      sources: [Source.asset(props.webDist)],
      destinationBucket: siteBucket,
      distribution: this.distribution,
      distributionPaths: ['/*'],
      prune: true,
    });

    // ---------- Ops ----------
    const topic = new Topic(ops, 'AlarmTopic', { displayName: 'Budget Helper alarms' });
    // A fixed ID: `EmailSubscription` would name the resource after the address, putting it in the resource's logical
    // ID (console, every `cdk diff`, CI logs) and not only in its endpoint (ADR-0029's one exception).
    new Subscription(ops, 'AlarmEmail', { topic, protocol: SubscriptionProtocol.EMAIL, endpoint: props.alarmEmail });
    const alarm = (
      id: string,
      description: string,
      metric: IMetric,
      fires: { when: ComparisonOperator; threshold: number; missing: TreatMissingData },
    ) => {
      const a = new Alarm(ops, id, {
        alarmDescription: description,
        metric,
        threshold: fires.threshold,
        comparisonOperator: fires.when,
        treatMissingData: fires.missing,
        evaluationPeriods: 1,
      });
      a.addAlarmAction(new SnsAction(topic));
      return a;
    };
    const atLeast = (threshold: number) => ({
      when: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      threshold,
      missing: TreatMissingData.NOT_BREACHING,
    });
    alarm(
      'SyncErrors',
      'The sync Lambda failed at least once in the last hour (RUNBOOK "Alarms")',
      this.syncFunction.metricErrors({ period: Duration.hours(1), statistic: 'Sum' }),
      atLeast(1),
    );
    alarm(
      'SyncStale',
      'No sync advanced the cursor in the last 2 hours (RUNBOOK "Alarms")',
      new Metric({
        namespace: SYNC_SUCCESS_METRIC.namespace,
        metricName: SYNC_SUCCESS_METRIC.name,
        period: Duration.hours(2),
        statistic: 'Sum',
      }),
      // No data at all (no run succeeded, or none ran) counts as stale too.
      { when: ComparisonOperator.LESS_THAN_THRESHOLD, threshold: 1, missing: TreatMissingData.BREACHING },
    );
    alarm(
      'ApiErrors',
      'The API Lambda failed at least once in the last hour, e.g. at cold start (RUNBOOK "Alarms")',
      this.apiFunction.metricErrors({ period: Duration.hours(1), statistic: 'Sum' }),
      atLeast(1),
    );
    alarm(
      'Api5xx',
      'The API answered 5xx at least 5 times in the last hour (RUNBOOK "Alarms")',
      httpApi.metricServerError({ period: Duration.hours(1), statistic: 'Sum' }),
      atLeast(5),
    );

    new CfnOutput(this, 'AppUrl', {
      description: 'APP_BASE_URL for .env.aws (then pnpm ssm:put)',
      value: `https://${props.web?.domain ?? this.distribution.distributionDomainName}`,
    });
    new CfnOutput(this, 'DistributionDomainName', {
      description: 'Where the custom domain points: the target of its CNAME at Porkbun (DEPLOY "Custom domain")',
      value: this.distribution.distributionDomainName,
    });
    new CfnOutput(this, 'SyncFunctionName', { value: this.syncFunction.functionName });
    new CfnOutput(this, 'ApiFunctionName', { value: this.apiFunction.functionName });
  }

  /**
   * Item-level access to `keys`' tables and their indexes, and the raw-email bucket: List + Get, and Put only for the
   * sync Lambda, which stores emails. The API only reads them (the email viewer), so the internet-facing function can't
   * overwrite one (review).
   */
  private grantData(
    fn: NodejsFunction,
    props: AppStackProps,
    keys: readonly TableKey[],
    blobs: 'read' | 'read_write',
  ): void {
    const arns = keys.map((k) => props.tables[k].attrArn);
    fn.addToRolePolicy(
      new PolicyStatement({ actions: TABLE_ACTIONS, resources: [...arns, ...arns.map((a) => `${a}/index/*`)] }),
    );
    // ListBucket makes a missing key answer 404 NoSuchKey instead of 403 (S3BlobStore.get relies on it).
    fn.addToRolePolicy(new PolicyStatement({ actions: ['s3:ListBucket'], resources: [props.blobBucket.bucketArn] }));
    fn.addToRolePolicy(
      new PolicyStatement({
        actions: blobs === 'read_write' ? ['s3:GetObject', 's3:PutObject'] : ['s3:GetObject'],
        resources: [props.blobBucket.arnForObjects('emails/*')],
      }),
    );
  }

  /**
   * Read access to this Lambda's SSM paths only. SecureStrings use the AWS-managed `aws/ssm` key, whose key policy lets
   * account principals decrypt through SSM, so no KMS grant is needed.
   */
  private grantSsm(fn: NodejsFunction, ssmPrefix: string, lambda: LambdaName): void {
    const resources = LAMBDA_SCOPES[lambda].map(
      (scope) => `arn:aws:ssm:${this.region}:${this.account}:parameter${ssmScopePath(ssmPrefix, scope)}`,
    );
    fn.addToRolePolicy(new PolicyStatement({ actions: ['ssm:GetParametersByPath'], resources }));
  }
}

/**
 * A Lambda bundled with esbuild from its handler entry (never `apps/api/dist`, which also holds the e2e API and test
 * helpers), as one ESM file with every dependency inside (the runtime's AWS SDK isn't used, so the versions are the
 * pinned ones). Node 24 on arm64, 30-day logs, no VPC, no retries of async invokes.
 */
function lambdaFunction(
  scope: Construct,
  id: string,
  opts: { entry: string; timeout: Duration; memorySize: number; environment: Record<string, string> },
): NodejsFunction {
  const logGroup = new LogGroup(scope, `${id}Logs`, {
    retention: RetentionDays.ONE_MONTH,
    removalPolicy: RemovalPolicy.DESTROY,
  });
  return new NodejsFunction(scope, id, {
    entry: opts.entry,
    handler: 'handler',
    runtime: Runtime.NODEJS_24_X,
    architecture: Architecture.ARM_64,
    timeout: opts.timeout,
    memorySize: opts.memorySize,
    environment: opts.environment,
    logGroup,
    retryAttempts: 0,
    projectRoot: REPO_ROOT,
    depsLockFilePath: `${REPO_ROOT}/pnpm-lock.yaml`,
    bundling: {
      format: OutputFormat.ESM,
      target: LAMBDA_BUNDLE.target,
      minify: true,
      sourceMap: false,
      externalModules: [],
      mainFields: [...LAMBDA_BUNDLE.mainFields],
      banner: LAMBDA_BUNDLE.banner,
    },
  });
}

/** The esbuild settings both Lambdas use; the bundle test builds with the same ones. */
export const LAMBDA_BUNDLE = {
  target: 'node24',
  mainFields: ['module', 'main'],
  // Some dependencies are CommonJS and call require(); give the ESM bundle one.
  banner: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
} as const;
