// Security tests for the pipeline's AWS identity: the trust policy must stay locked to one repository and branch.
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { GithubOidcStack } from '../lib/github-oidc-stack';

const IMMUTABLE_PREFIX = 'repo:oludevops@99938589/serverless-order-workflow@1493376745';

const synth = (context: Record<string, string> = {}, subjectPrefix: string | null = IMMUTABLE_PREFIX) => {   // null = no prefix
  const app = new cdk.App({ context });
  const stack = new GithubOidcStack(app, 'TestOidcStack', {
    env: { account: '123456789012', region: 'us-east-2' },
    repository: 'oludevops/serverless-order-workflow',
    branch: 'main',
    subjectPrefix: subjectPrefix ?? undefined,
  });
  return Template.fromStack(stack);
};

const trustedSubject = (t: Template) => {
  const role = Object.values(t.findResources('AWS::IAM::Role'))[0] as any;
  return role.Properties.AssumeRolePolicyDocument.Statement[0].Condition.StringEquals['token.actions.githubusercontent.com:sub'];
};

const template = synth();

test('creates GitHub\'s OIDC provider for the STS audience', () => {
  template.hasResourceProperties('AWS::IAM::OIDCProvider', {
    Url: 'https://token.actions.githubusercontent.com',
    ClientIdList: ['sts.amazonaws.com'],
  });
});

test('reuses an existing provider instead of creating a second one when its ARN is given', () => {
  synth({ githubOidcProviderArn: 'arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com' })
    .resourceCountIs('AWS::IAM::OIDCProvider', 0);
});

test('trusts GitHub\'s immutable subject (numeric owner and repository IDs) on main', () => {
  expect(trustedSubject(template)).toBe(`${IMMUTABLE_PREFIX}:ref:refs/heads/main`);
});

test('falls back to the name-only subject format when no prefix is given', () => {
  expect(trustedSubject(synth({}, null))).toBe('repo:oludevops/serverless-order-workflow:ref:refs/heads/main');
});

test('the deploy role only trusts tokens from this exact repository AND the main branch (no wildcards)', () => {
  template.hasResourceProperties('AWS::IAM::Role', {
    AssumeRolePolicyDocument: {
      Statement: [Match.objectLike({
        Action: 'sts:AssumeRoleWithWebIdentity',
        Condition: {
          StringEquals: {
            'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
            'token.actions.githubusercontent.com:sub': `${IMMUTABLE_PREFIX}:ref:refs/heads/main`,
          },
        },
      })],
    },
    MaxSessionDuration: 3600,
  });
});

test('the deploy role has no direct service permissions: it can only assume the CDK bootstrap roles', () => {
  const policies = template.findResources('AWS::IAM::Policy');
  const actions = Object.values(policies)
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
    .flatMap((s: any) => [].concat(s.Action));
  expect(actions.sort()).toEqual([
    'cloudformation:DescribeStacks',
    'cognito-idp:AdminCreateUser',
    'cognito-idp:AdminSetUserPassword',
    'sts:AssumeRole',
    'sts:TagSession',
  ]);
});
