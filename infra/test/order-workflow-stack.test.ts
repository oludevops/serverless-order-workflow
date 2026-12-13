// Infrastructure tests: assert on the synthesized CloudFormation template, so risky configuration
// changes (encryption removed, authorizer dropped, tracing off) fail here BEFORE anything is deployed.
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { OrderWorkflowStack } from '../lib/order-workflow-stack';

const synth = (context: Record<string, string> = {}) => {
  const app = new cdk.App({ context });
  const stack = new OrderWorkflowStack(app, 'TestStack', { env: { account: '123456789012', region: 'us-east-2' } });
  return Template.fromStack(stack);
};

const template = synth();

describe('data: DynamoDB orders table', () => {
  test('is encrypted with KMS, on-demand, with point-in-time recovery', () => {
    template.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      KeySchema: [{ AttributeName: 'orderId', KeyType: 'HASH' }],
      BillingMode: 'PAY_PER_REQUEST',
      SSESpecification: { SSEEnabled: true, SSEType: 'KMS' },
      Replicas: [Match.objectLike({ PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } })],
    });
  });
});

describe('compute: Lambda functions', () => {
  test('there are exactly 5 functions', () => {
    template.resourceCountIs('AWS::Lambda::Function', 5);
  });

  test('every function is Python 3.12 on arm64 with X-Ray active tracing and a timeout', () => {
    const functions = template.findResources('AWS::Lambda::Function');
    for (const [name, fn] of Object.entries(functions)) {
      const props = (fn as any).Properties;
      expect({ name, runtime: props.Runtime }).toEqual({ name, runtime: 'python3.12' });
      expect({ name, arch: props.Architectures }).toEqual({ name, arch: ['arm64'] });
      expect({ name, tracing: props.TracingConfig }).toEqual({ name, tracing: { Mode: 'Active' } });
      expect(props.Timeout).toBeLessThanOrEqual(30);
    }
  });

  test('every function has its own log group with 1-week retention', () => {
    template.resourcePropertiesCountIs('AWS::Logs::LogGroup', { RetentionInDays: 7 }, 6);   // 5 functions + the workflow
  });
});

describe('security: API and IAM', () => {
  test('every API method requires a Cognito token', () => {
    const methods = template.findResources('AWS::ApiGateway::Method');
    expect(Object.keys(methods).length).toBeGreaterThan(0);
    for (const method of Object.values(methods)) {
      expect((method as any).Properties.AuthorizationType).toBe('COGNITO_USER_POOLS');
    }
  });

  test('the API stage is traced and throttled', () => {
    template.hasResourceProperties('AWS::ApiGateway::Stage', {
      TracingEnabled: true,
      MethodSettings: Match.arrayWith([Match.objectLike({ ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 })]),
    });
  });

  test('user sign-up is closed and passwords are strong', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      Policies: { PasswordPolicy: Match.objectLike({ MinimumLength: 12, RequireSymbols: true }) },
    });
  });

  test('no IAM policy grants a wildcard action ("*" or "service:*")', () => {
    const policies = template.findResources('AWS::IAM::Policy');
    for (const [name, policy] of Object.entries(policies)) {
      for (const statement of (policy as any).Properties.PolicyDocument.Statement) {
        const actions: string[] = [].concat(statement.Action);
        for (const action of actions) {
          expect({ name, action, wildcard: action === '*' || action.endsWith(':*') }).toEqual({ name, action, wildcard: false });
        }
      }
    }
  });

  test('queues and the alarm topic reject non-HTTPS requests', () => {
    const httpsOnly = Match.objectLike({ Statement: Match.arrayWith([Match.objectLike({
      Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } },
    })]) });
    template.resourcePropertiesCountIs('AWS::SQS::QueuePolicy', { PolicyDocument: httpsOnly }, 2);
    template.hasResourceProperties('AWS::SNS::TopicPolicy', { PolicyDocument: httpsOnly });
  });
});

describe('messaging: EventBridge, Step Functions, SQS', () => {
  test('OrderPlaced events on orders-bus start the workflow', () => {
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: { source: ['orders.api'], 'detail-type': ['OrderPlaced'] },
      Targets: Match.arrayWith([Match.objectLike({ InputPath: '$.detail' })]),
    });
  });

  test('the workflow is a traced Standard state machine', () => {
    template.hasResourceProperties('AWS::StepFunctions::StateMachine', {
      StateMachineType: 'STANDARD',
      TracingConfiguration: { Enabled: true },
    });
  });

  test('the fulfillment queue sends messages to the DLQ after 3 failed receives', () => {
    template.hasResourceProperties('AWS::SQS::Queue', {
      VisibilityTimeout: 60,
      RedrivePolicy: Match.objectLike({ maxReceiveCount: 3 }),
    });
  });

  test('the consumer reports partial batch failures', () => {
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      FunctionResponseTypes: ['ReportBatchItemFailures'],
    });
  });
});

describe('observability: alarms and notifications', () => {
  test('there are 3 alarms, each notifying on ALARM and on OK', () => {
    const alarms = template.findResources('AWS::CloudWatch::Alarm');
    expect(Object.keys(alarms)).toHaveLength(3);
    for (const alarm of Object.values(alarms)) {
      expect((alarm as any).Properties.AlarmActions).toHaveLength(1);
      expect((alarm as any).Properties.OKActions).toHaveLength(1);
    }
  });

  test('no email address is subscribed unless one is passed at deploy time', () => {
    template.resourceCountIs('AWS::SNS::Subscription', 0);
    synth({ alarmEmail: 'ops@example.com' }).hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'ops@example.com',
    });
  });

  test('a dashboard is defined as code', () => {
    template.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
  });
});
