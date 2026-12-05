/**
 * `BudgetHelper-Deploy` (Stage 9b, ADR-0030): what lets GitHub Actions deploy without stored AWS keys. Deployed from
 * the owner's laptop only (`pnpm cdk deploy BudgetHelper-Deploy`). The pipeline doesn't deploy it by accident: it
 * names its stacks (`PIPELINE_STACKS`) and `main.ts` doesn't build this one inside GitHub Actions. That is not a
 * barrier against a deliberately written workflow: through CloudFormation (below) any code on `main` could change
 * any stack. The barrier is who can put code on `main` (ADR-0030).
 *
 * - GitHub's OIDC provider (`token.actions.githubusercontent.com`, audience `sts.amazonaws.com`).
 * - One role, trusted only for workflows running on `refs/heads/main` of `GITHUB_REPO` (owner decision D1b: GitHub Free,
 *   so no environments), and only `deploy.yml` may ask for a token (test). The subject must match the token exactly,
 *   so a repository on GitHub's immutable subject needs `GITHUB_REPO` with its ids (`owner@<id>/repo@<id>`). It may:
 *   - assume CDK's deploy and file-publishing roles, which do the actual work. The deploy role hands templates to
 *     CloudFormation, whose execution role is CDK's default AdministratorAccess: an accepted risk, limited by the trust
 *     above and by deploys being started by hand (ADR-0030). Not the lookup role: it has AWS's ReadOnlyAccess, so it
 *     could read every table and raw email, and the app makes no CDK lookups;
 *   - read the status and template of the pipeline's own stacks (`DescribeStacks`, `GetTemplate`): without the lookup
 *     role, `cdk diff` and `cdk deploy` read the current templates with this role's own credentials;
 *   - read whether a data migration is recorded (`migration#<id>` keys of the Meta table, key attribute only), for the
 *     deploy job's guard (`pnpm deploy:check-migrations`). Nothing else in the tables directly.
 */
import { GITHUB_REPO_PATTERN } from '@budget-helper/adapters';
import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import { Effect, OidcProviderNative, PolicyStatement, Role, WebIdentityPrincipal } from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import { PIPELINE_STACKS } from './settings.js';

export const GITHUB_OIDC_URL = 'https://token.actions.githubusercontent.com';
const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';
/** CDK's default bootstrap qualifier (`cdk bootstrap` without `--qualifier`; DEPLOY "First deploy" step 2). */
export const CDK_QUALIFIER = 'hnb659fds';
/**
 * The bootstrap roles `cdk deploy` and `cdk diff` need. Not image publishing (no container assets), and not lookup
 * (ReadOnlyAccess on the whole account). When the CLI can't assume the lookup role, it reads templates with the
 * caller's own credentials, hence the CloudFormation read statement below.
 */
export const CDK_ROLE_KINDS = ['deploy', 'file-publishing'] as const;
/** A fixed name, so the role's ARN (the `AWS_DEPLOY_ROLE_ARN` repository secret) never changes. */
export const DEPLOY_ROLE_NAME = 'budget-helper-github-deploy';
/** The only branch that may deploy. */
export const DEPLOY_REF = 'refs/heads/main';

export interface DeployStackProps extends StackProps {
  /**
   * `GITHUB_REPO` from `.env.aws`, as the token's subject names the repository: `owner/repo`, or
   * `owner@<id>/repo@<id>` with GitHub's immutable subject (the token's `sub` must match exactly).
   */
  githubRepo: string;
  /** The Meta table's name (`bh-prod-Meta`), for the migration guard. */
  metaTableName: string;
}

export class DeployStack extends Stack {
  readonly role: Role;

  constructor(scope: Construct, id: string, props: DeployStackProps) {
    super(scope, id, props);
    if (!GITHUB_REPO_PATTERN.test(props.githubRepo)) {
      throw new Error('githubRepo must be owner/repo or owner@<id>/repo@<id>');
    }

    const provider = new OidcProviderNative(this, 'GitHubOidc', {
      url: GITHUB_OIDC_URL,
      clientIds: ['sts.amazonaws.com'],
    });

    this.role = new Role(this, 'GitHubDeployRole', {
      roleName: DEPLOY_ROLE_NAME,
      description: 'GitHub Actions deploy (Stage 9b): main branch only; assumes CDK bootstrap roles',
      maxSessionDuration: Duration.hours(1),
      assumedBy: new WebIdentityPrincipal(provider.oidcProviderArn, {
        StringEquals: {
          [`${GITHUB_OIDC_HOST}:aud`]: 'sts.amazonaws.com',
          [`${GITHUB_OIDC_HOST}:sub`]: `repo:${props.githubRepo}:ref:${DEPLOY_REF}`,
        },
      }),
    });

    this.role.addToPolicy(
      new PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: CDK_ROLE_KINDS.map(
          (kind) =>
            `arn:aws:iam::${this.account}:role/cdk-${CDK_QUALIFIER}-${kind}-role-${this.account}-${this.region}`,
        ),
      }),
    );

    // `cdk diff` and `cdk deploy` read each stack's current template with the lookup role, and without it (not
    // granted, above) with this role's own credentials: CDK falls back to them, not to the deploy role (the first
    // pipeline run showed it). So: status and template of the pipeline's own stacks, nothing else in CloudFormation.
    this.role.addToPolicy(
      new PolicyStatement({
        actions: ['cloudformation:DescribeStacks', 'cloudformation:GetTemplate'],
        resources: PIPELINE_STACKS.map(
          (name) => `arn:aws:cloudformation:${this.region}:${this.account}:stack/${name}/*`,
        ),
      }),
    );

    // The migration guard: whether `migration#<id>` exists, reading the key attribute only.
    this.role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['dynamodb:GetItem'],
        resources: [`arn:aws:dynamodb:${this.region}:${this.account}:table/${props.metaTableName}`],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['migration#*'] },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk'] },
          StringEqualsIfExists: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        },
      }),
    );

    new CfnOutput(this, 'DeployRoleArn', {
      description: 'AWS_DEPLOY_ROLE_ARN for the GitHub repository secrets (SETUP §7)',
      value: this.role.roleArn,
    });
  }
}
