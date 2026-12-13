#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { OrderWorkflowStack } from '../lib/order-workflow-stack';
import { GithubOidcStack } from '../lib/github-oidc-stack';

const app = new cdk.App();

// Deploy to the account in your current AWS credentials (never hard-coded, because this repo is public),
// in us-east-2 (Ohio).
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-east-2' };

// The application. Deployed by the GitHub Actions pipeline on every push to main.
new OrderWorkflowStack(app, 'OrderWorkflowStack', {
  env,
  description: 'Event-driven serverless order workflow (portfolio lab)',
});

// The pipeline's identity in AWS (OIDC trust + deploy role). Deployed once by hand; the pipeline never changes it.
new GithubOidcStack(app, 'GithubOidcStack', {
  env,
  description: 'GitHub Actions OIDC trust and least-privilege deploy role for serverless-order-workflow',
  repository: 'oludevops/serverless-order-workflow',
  branch: 'main',
  // GitHub's immutable subject for this repository (owner@ownerId/repo@repoId), from:
  //   gh api repos/oludevops/serverless-order-workflow/actions/oidc/customization/sub
  subjectPrefix: 'repo:oludevops@99938589/serverless-order-workflow@1493376745',
});

// Tag every resource in the app so the lab's costs can be filtered in Cost Explorer.
cdk.Tags.of(app).add('project', 'serverless-order-workflow');
cdk.Tags.of(app).add('owner', 'oludevops');
