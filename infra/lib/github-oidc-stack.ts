import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

export interface GithubOidcStackProps extends cdk.StackProps {
  /** GitHub repository allowed to deploy, as "owner/name". */
  readonly repository: string;
  /** Only workflows running on this branch may assume the role. */
  readonly branch: string;
  /**
   * The start of the "sub" claim GitHub puts in its tokens for this repository.
   * Repositories using GitHub's IMMUTABLE subject format include numeric IDs, e.g.
   *   repo:oludevops@99938589/serverless-order-workflow@1493376745
   * Find yours with: gh api repos/OWNER/REPO/actions/oidc/customization/sub  (the "sub_claim_prefix" field).
   * @default `repo:${repository}` (GitHub's original name-only format)
   */
  readonly subjectPrefix?: string;
}

/**
 * Lets GitHub Actions deploy to AWS WITHOUT stored access keys (OpenID Connect).
 *
 * GitHub issues each workflow run a short-lived signed token. AWS trusts GitHub's token issuer,
 * but the deploy role only accepts tokens from ONE repository and ONE branch.
 *
 * Deployed once, by hand, from your own machine. The pipeline itself cannot change this stack,
 * so it can never widen its own permissions.
 */
export class GithubOidcStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: GithubOidcStackProps) {
    super(scope, id, props);

    const issuer = 'token.actions.githubusercontent.com';

    // An AWS account can only have ONE OIDC provider per issuer URL. If yours already has GitHub's
    // (from an earlier project), pass its ARN instead of creating a second one:
    //   npx cdk deploy GithubOidcStack -c githubOidcProviderArn=arn:aws:iam::<account>:oidc-provider/token.actions.githubusercontent.com
    const existingProviderArn: string | undefined = this.node.tryGetContext('githubOidcProviderArn');
    const provider = existingProviderArn
      ? iam.OidcProviderNative.fromOidcProviderArn(this, 'GithubOidcProvider', existingProviderArn)
      : new iam.OidcProviderNative(this, 'GithubOidcProvider', {
          url: `https://${issuer}`,
          clientIds: ['sts.amazonaws.com'],   // the "audience" GitHub's AWS action requests
        });

    // Trust policy: accept a GitHub token ONLY if it was issued for this repository AND this branch.
    // A fork, another repository, a pull request or any other branch gets a different "sub" claim and is refused.
    // With the immutable format the numeric IDs never change or get reused, so the trust survives renames and
    // can't be claimed by someone who later creates a repository with the same name.
    const subject = `${props.subjectPrefix ?? `repo:${props.repository}`}:ref:refs/heads/${props.branch}`;
    const deployRole = new iam.Role(this, 'GithubDeployRole', {
      roleName: 'github-actions-serverless-order-workflow',
      description: `Assumed by GitHub Actions in ${props.repository} (${props.branch} only) to deploy and test OrderWorkflowStack`,
      maxSessionDuration: cdk.Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(provider.oidcProviderArn, {
        StringEquals: {
          [`${issuer}:aud`]: 'sts.amazonaws.com',
          [`${issuer}:sub`]: subject,
        },
      }),
    });

    // Deploy permission: the role may only assume the CDK bootstrap roles (created by "cdk bootstrap").
    // Those roles do the actual uploading and deploying through CloudFormation, so this role holds
    // no direct permissions on Lambda, DynamoDB, IAM, etc.
    deployRole.addToPolicy(new iam.PolicyStatement({
      sid: 'AssumeCdkBootstrapRoles',
      actions: ['sts:AssumeRole', 'sts:TagSession'],
      resources: [`arn:${this.partition}:iam::${this.account}:role/cdk-hnb659fds-*-${this.account}-${this.region}`],
    }));

    // Integration-test permissions: read the stack's outputs, and reset the test user's password to sign in.
    deployRole.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadOrderWorkflowStackOutputs',
      actions: ['cloudformation:DescribeStacks'],
      resources: [`arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/OrderWorkflowStack/*`],
    }));
    deployRole.addToPolicy(new iam.PolicyStatement({
      sid: 'ManageIntegrationTestUser',
      actions: ['cognito-idp:AdminCreateUser', 'cognito-idp:AdminSetUserPassword'],
      resources: [`arn:${this.partition}:cognito-idp:${this.region}:${this.account}:userpool/*`],
    }));

    new cdk.CfnOutput(this, 'DeployRoleArn', {
      value: deployRole.roleArn,
      description: 'Store as the GitHub secret AWS_DEPLOY_ROLE_ARN',
    });
  }
}
