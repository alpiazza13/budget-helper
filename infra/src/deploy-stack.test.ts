/**
 * The Deploy stack (Stage 9b): GitHub's OIDC trust and what the deploy role may do. Synthetic repo and account only.
 */
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { CDK_QUALIFIER, DEPLOY_REF, DEPLOY_ROLE_NAME, DeployStack } from './deploy-stack.js';
import { PIPELINE_STACKS } from './settings.js';

const REPO = 'someone/budget-helper';
const ACCOUNT = '111111111111';
let t: Template;

beforeAll(() => {
  const app = new App();
  const stack = new DeployStack(app, 'Deploy', {
    env: { account: ACCOUNT, region: 'us-east-1' },
    githubRepo: REPO,
    metaTableName: 'bh-prod-Meta',
  });
  t = Template.fromStack(stack);
});

type Statement = { Effect: string; Action: string | string[]; Resource: unknown; Condition?: unknown };
const statements = (): Statement[] =>
  Object.values(t.findResources('AWS::IAM::Policy')).flatMap(
    (p) => (p as { Properties: { PolicyDocument: { Statement: Statement[] } } }).Properties.PolicyDocument.Statement,
  );

describe('Deploy stack', () => {
  it("registers GitHub's OIDC provider for STS, as a native resource (no helper Lambda)", () => {
    t.resourceCountIs('AWS::IAM::OIDCProvider', 1);
    t.hasResourceProperties('AWS::IAM::OIDCProvider', {
      Url: 'https://token.actions.githubusercontent.com',
      ClientIdList: ['sts.amazonaws.com'],
    });
    t.resourceCountIs('AWS::Lambda::Function', 0);
  });

  it('trusts only workflows on main of this repo, by exact audience and subject (no wildcards)', () => {
    const role = Object.values(t.findResources('AWS::IAM::Role'))[0] as {
      Properties: { RoleName: string; MaxSessionDuration: number; AssumeRolePolicyDocument: { Statement: unknown[] } };
    };
    expect(role.Properties.RoleName).toBe(DEPLOY_ROLE_NAME);
    expect(role.Properties.MaxSessionDuration).toBe(3600);
    expect(role.Properties.AssumeRolePolicyDocument.Statement).toEqual([
      {
        Action: 'sts:AssumeRoleWithWebIdentity',
        Effect: 'Allow',
        Principal: { Federated: expect.anything() as unknown },
        Condition: {
          StringEquals: {
            'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
            'token.actions.githubusercontent.com:sub': `repo:${REPO}:ref:${DEPLOY_REF}`,
          },
        },
      },
    ]);
    expect(JSON.stringify(role.Properties.AssumeRolePolicyDocument)).not.toContain('*');
    expect(DEPLOY_REF).toBe('refs/heads/main');
  });

  it('may only assume the CDK bootstrap roles, read its stacks and read migration records: nothing else', () => {
    const all = statements();
    expect(all).toHaveLength(3);
    const [assume, templates, guard] = all;
    // CDK reads current templates with this role's own credentials when it can't use the lookup role.
    expect(templates).toEqual({
      Effect: 'Allow',
      Action: ['cloudformation:DescribeStacks', 'cloudformation:GetTemplate'],
      Resource: PIPELINE_STACKS.map((name) => `arn:aws:cloudformation:us-east-1:${ACCOUNT}:stack/${name}/*`),
    });
    expect(JSON.stringify(templates)).not.toContain('BudgetHelper-Deploy');
    expect(assume?.Action).toBe('sts:AssumeRole');
    expect(assume?.Resource).toEqual(
      ['deploy', 'file-publishing'].map(
        (k) => `arn:aws:iam::${ACCOUNT}:role/cdk-${CDK_QUALIFIER}-${k}-role-${ACCOUNT}-us-east-1`,
      ),
    );
    expect(guard).toMatchObject({
      Effect: 'Allow',
      Action: 'dynamodb:GetItem',
      Resource: `arn:aws:dynamodb:us-east-1:${ACCOUNT}:table/bh-prod-Meta`,
      Condition: {
        'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['migration#*'] },
        'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk'] },
        StringEqualsIfExists: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
      },
    });
    // Never the lookup role: AWS's ReadOnlyAccess would let a workflow read every table and raw email (review).
    expect(JSON.stringify(all)).not.toContain('lookup-role');
    t.resourceCountIs('AWS::IAM::ManagedPolicy', 0);
    const role = Object.values(t.findResources('AWS::IAM::Role'))[0] as { Properties: Record<string, unknown> };
    expect(role.Properties.ManagedPolicyArns).toBeUndefined();
  });

  it('outputs the role ARN for the repository secret, and refuses a malformed repo', () => {
    t.hasOutput('DeployRoleArn', { Value: Match.anyValue() });
    expect(
      () =>
        new DeployStack(new App(), 'Bad', {
          env: { account: ACCOUNT, region: 'us-east-1' },
          githubRepo: 'someone/*',
          metaTableName: 'bh-prod-Meta',
        }),
    ).toThrow(/owner\/repo/);
  });

  it("trusts GitHub's immutable subject verbatim when GITHUB_REPO carries the ids", () => {
    const immutable = 'someone@111/budget-helper@222';
    const stack = new DeployStack(new App(), 'Immutable', {
      env: { account: ACCOUNT, region: 'us-east-1' },
      githubRepo: immutable,
      metaTableName: 'bh-prod-Meta',
    });
    Template.fromStack(stack).hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub': `repo:${immutable}:ref:${DEPLOY_REF}`,
              },
            },
          }),
        ],
      },
    });
    for (const bad of ['someone@111/budget-helper', 'someone/budget-helper@222']) {
      expect(
        () =>
          new DeployStack(new App(), `Bad${String(bad.length)}`, {
            env: { account: ACCOUNT, region: 'us-east-1' },
            githubRepo: bad,
            metaTableName: 'bh-prod-Meta',
          }),
      ).toThrow(/owner@<id>\/repo@<id>/);
    }
  });
});
