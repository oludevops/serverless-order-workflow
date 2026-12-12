#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { OrderWorkflowStack } from '../lib/order-workflow-stack';

const app = new cdk.App();

// Deploy to the account in your current AWS credentials (never hard-coded, because this repo is public),
// in us-east-2 (Ohio).
new OrderWorkflowStack(app, 'OrderWorkflowStack', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-east-2' },
  description: 'Event-driven serverless order workflow (portfolio lab)',
});

// Tag every resource in the app so the lab's costs can be filtered in Cost Explorer.
cdk.Tags.of(app).add('project', 'serverless-order-workflow');
cdk.Tags.of(app).add('owner', 'oludevops');
