import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';

export class OrderWorkflowStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ---------- DynamoDB: orders table ----------
    const ordersTable = new dynamodb.TableV2(this, 'OrdersTable', {
      partitionKey: { name: 'orderId', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      encryption: dynamodb.TableEncryptionV2.awsManagedKey(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.DESTROY, // LAB ONLY. Production would use RETAIN.
    });

    // ---------- Cognito: who is allowed to call the API ----------
    const userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: 'order-workflow-users',
      selfSignUpEnabled: false,
      signInAliases: { username: true, email: true },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      featurePlan: cognito.FeaturePlan.LITE,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // LAB ONLY
    });

    const userPoolClient = userPool.addClient('AppClient', {
      authFlows: { userPassword: true, userSrp: true },
      generateSecret: false,
      accessTokenValidity: cdk.Duration.hours(1),
      idTokenValidity: cdk.Duration.hours(1),
      preventUserExistenceErrors: true,
    });

    // ---------- EventBridge: custom bus for order events ----------
    const ordersBus = new events.EventBus(this, 'OrdersBus', { eventBusName: 'orders-bus' });

    // ---------- SQS: fulfillment queue + dead-letter queue ----------
    // Messages that fail 3 times are moved to the dead-letter queue (DLQ) instead of being retried forever.
    const fulfillmentDlq = new sqs.Queue(this, 'FulfillmentDLQ', {
      retentionPeriod: cdk.Duration.days(14),          // keep failed messages for 2 weeks for investigation
      encryption: sqs.QueueEncryption.SQS_MANAGED,     // encryption at rest
      enforceSSL: true,                                // reject unencrypted (non-HTTPS) requests
    });

    const fulfillmentQueue = new sqs.Queue(this, 'FulfillmentQueue', {
      visibilityTimeout: cdk.Duration.seconds(60),     // AWS guidance: at least 6x the consumer function's timeout (10s)
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      deadLetterQueue: { queue: fulfillmentDlq, maxReceiveCount: 3 },   // after 3 failed receives -> DLQ
    });

    // ---------- Lambda: shared settings ----------
    // AWS's official Powertools layer. The SSM parameter is resolved at deploy time, so the latest version is used without hard-coding it.
    const powertoolsLayer = lambda.LayerVersion.fromLayerVersionArn(
      this,
      'PowertoolsLayer',
      ssm.StringParameter.valueForStringParameter(this, '/aws/service/powertools/python/arm64/python3.12/latest'),
    );

    const servicesDir = path.join(__dirname, '..', '..', 'services');

    const commonFunctionProps = {
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.ARM_64,   // Graviton: ~20% cheaper per ms than x86
      handler: 'app.handler',
      memorySize: 256,
      timeout: cdk.Duration.seconds(10),
      tracing: lambda.Tracing.ACTIVE,             // X-Ray
      layers: [powertoolsLayer],
    };

    const powertoolsEnv = {
      POWERTOOLS_SERVICE_NAME: 'orders',
      POWERTOOLS_LOG_LEVEL: 'INFO',
    };

    // Each function gets its own log group with 1-week retention (old logs are deleted automatically).
    const newLogGroup = (name: string) =>
      new logs.LogGroup(this, `${name}Logs`, {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY, // LAB ONLY
      });

    // ---------- API functions ----------
    const createOrderFn = new lambda.Function(this, 'CreateOrderFn', {
      ...commonFunctionProps,
      description: 'POST /orders: validate, save as PENDING, publish OrderPlaced',
      code: lambda.Code.fromAsset(path.join(servicesDir, 'create_order')),
      logGroup: newLogGroup('CreateOrder'),
      environment: { ...powertoolsEnv, TABLE_NAME: ordersTable.tableName, EVENT_BUS_NAME: ordersBus.eventBusName },
    });

    const getOrderFn = new lambda.Function(this, 'GetOrderFn', {
      ...commonFunctionProps,
      description: 'GET /orders/{id}: return the caller\'s own order',
      code: lambda.Code.fromAsset(path.join(servicesDir, 'get_order')),
      logGroup: newLogGroup('GetOrder'),
      environment: { ...powertoolsEnv, TABLE_NAME: ordersTable.tableName },
    });

    // Least privilege: write-only for create, read-only for get, both scoped to this table only.
    ordersTable.grantWriteData(createOrderFn);
    ordersTable.grantReadData(getOrderFn);
    ordersBus.grantPutEventsTo(createOrderFn);   // create-order may publish to orders-bus and nowhere else

    // ---------- Workflow functions (no table or bus access needed) ----------
    const reserveInventoryFn = new lambda.Function(this, 'ReserveInventoryFn', {
      ...commonFunctionProps,
      description: 'Workflow step: reserve stock (simulated)',
      code: lambda.Code.fromAsset(path.join(servicesDir, 'reserve_inventory')),
      logGroup: newLogGroup('ReserveInventory'),
      environment: powertoolsEnv,
    });

    const processPaymentFn = new lambda.Function(this, 'ProcessPaymentFn', {
      ...commonFunctionProps,
      description: 'Workflow step: take payment (simulated)',
      code: lambda.Code.fromAsset(path.join(servicesDir, 'process_payment')),
      logGroup: newLogGroup('ProcessPayment'),
      environment: powertoolsEnv,
    });

    // ---------- Fulfillment function (reads the queue) ----------
    const fulfillOrderFn = new lambda.Function(this, 'FulfillOrderFn', {
      ...commonFunctionProps,
      description: 'Reads paid orders from SQS and marks them FULFILLED',
      code: lambda.Code.fromAsset(path.join(servicesDir, 'fulfill_order')),
      logGroup: newLogGroup('FulfillOrder'),
      environment: { ...powertoolsEnv, TABLE_NAME: ordersTable.tableName },
    });
    // Least privilege: UpdateItem only (not full write access), on this table only.
    ordersTable.grant(fulfillOrderFn, 'dynamodb:UpdateItem');
    // Lambda polls the queue and passes messages in batches of up to 10.
    // reportBatchItemFailures: only the failed messages in a batch are retried, not the whole batch.
    fulfillOrderFn.addEventSource(new SqsEventSource(fulfillmentQueue, {
      batchSize: 10,
      maxBatchingWindow: cdk.Duration.seconds(2),
      reportBatchItemFailures: true,
    }));

    // ---------- Step Functions: the order workflow ----------
    // Workflow input = the OrderPlaced event's detail: { orderId, customerId, item, quantity }.
    // Each step adds its result under its own key (resultPath), so the original order data is kept all the way through.
    // CDK automatically adds a Retry on every Lambda step for Lambda's own temporary service errors (throttling, service exceptions).

    const reserveInventory = new tasks.LambdaInvoke(this, 'Reserve Inventory', {
      lambdaFunction: reserveInventoryFn,
      payloadResponseOnly: true,          // pass on only the function's return value, not Lambda's response metadata
      resultPath: '$.reservation',
    });
    // OutOfStockError is a business error, so it is deliberately NOT retried: it goes straight to Catch.

    const processPayment = new tasks.LambdaInvoke(this, 'Process Payment', {
      lambdaFunction: processPaymentFn,
      payloadResponseOnly: true,
      resultPath: '$.payment',
    });
    // Temporary payment errors are retried with exponential backoff: wait 2s, then 4s, then 8s (3 retries), then give up.
    processPayment.addRetry({
      errors: ['PaymentGatewayTimeout'],   // PaymentDeclinedError is a business error and is NOT retried
      interval: cdk.Duration.seconds(2),
      maxAttempts: 3,
      backoffRate: 2,
    });

    // Direct DynamoDB integration: Step Functions updates the table itself, with no Lambda function in between.
    const markPaid = new tasks.DynamoUpdateItem(this, 'Mark Order PAID', {
      table: ordersTable,
      key: { orderId: tasks.DynamoAttributeValue.fromString(sfn.JsonPath.stringAt('$.orderId')) },
      updateExpression: 'SET #status = :paid, paymentId = :paymentId, updatedAt = :now',
      expressionAttributeNames: { '#status': 'status' },   // "status" is a DynamoDB reserved word, so it needs a placeholder
      expressionAttributeValues: {
        ':paid': tasks.DynamoAttributeValue.fromString('PAID'),
        ':paymentId': tasks.DynamoAttributeValue.fromString(sfn.JsonPath.stringAt('$.payment.paymentId')),
        ':now': tasks.DynamoAttributeValue.fromString(sfn.JsonPath.stringAt('$$.State.EnteredTime')),
      },
      resultPath: sfn.JsonPath.DISCARD,   // keep the workflow data unchanged
    });

    const markFailed = new tasks.DynamoUpdateItem(this, 'Mark Order FAILED', {
      table: ordersTable,
      key: { orderId: tasks.DynamoAttributeValue.fromString(sfn.JsonPath.stringAt('$.orderId')) },
      updateExpression: 'SET #status = :failed, failureReason = :reason, updatedAt = :now',
      expressionAttributeNames: { '#status': 'status' },
      expressionAttributeValues: {
        ':failed': tasks.DynamoAttributeValue.fromString('FAILED'),
        ':reason': tasks.DynamoAttributeValue.fromString(sfn.JsonPath.stringAt('$.error.Error')),   // the error name, e.g. PaymentDeclinedError
        ':now': tasks.DynamoAttributeValue.fromString(sfn.JsonPath.stringAt('$$.State.EnteredTime')),
      },
      resultPath: sfn.JsonPath.DISCARD,
    });

    // If a step still fails after its retries, Catch sends the order to "Mark Order FAILED" instead of leaving it stuck at PENDING.
    reserveInventory.addCatch(markFailed, { resultPath: '$.error' });
    processPayment.addCatch(markFailed, { resultPath: '$.error' });

    markFailed.next(new sfn.Fail(this, 'Order Failed', { error: 'OrderFailed', cause: 'A workflow step failed; see failureReason on the order' }));

    // Direct SQS integration: Step Functions sends the paid order to the fulfillment queue itself, with no Lambda function.
    const sendToFulfillment = new tasks.SqsSendMessage(this, 'Send to Fulfillment', {
      queue: fulfillmentQueue,
      messageBody: sfn.TaskInput.fromObject({
        orderId: sfn.JsonPath.stringAt('$.orderId'),
        item: sfn.JsonPath.stringAt('$.item'),
        quantity: sfn.JsonPath.numberAt('$.quantity'),
      }),
      resultPath: sfn.JsonPath.DISCARD,
    });
    sendToFulfillment.addRetry({ errors: ['States.TaskFailed'], interval: cdk.Duration.seconds(1), maxAttempts: 2, backoffRate: 2 });

    const definition = reserveInventory
      .next(processPayment)
      .next(markPaid)
      .next(sendToFulfillment)
      .next(new sfn.Succeed(this, 'Order Paid'));

    const orderWorkflow = new sfn.StateMachine(this, 'OrderWorkflow', {
      stateMachineName: 'order-workflow',
      stateMachineType: sfn.StateMachineType.STANDARD,   // Standard: full visual execution history (good for auditing and demos)
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      timeout: cdk.Duration.minutes(5),
      tracingEnabled: true,                                // X-Ray
      logs: {
        destination: newLogGroup('OrderWorkflow'),
        level: sfn.LogLevel.ERROR,                         // log failed steps only, to keep log volume (and cost) low
        includeExecutionData: false,
      },
    });
    // CDK grants the workflow permission to invoke the two functions, update this table and send to the fulfillment queue only.

    // ---------- EventBridge rule: OrderPlaced -> start the workflow ----------
    new events.Rule(this, 'OrderPlacedRule', {
      eventBus: ordersBus,
      description: 'Start the order workflow for every OrderPlaced event',
      eventPattern: { source: ['orders.api'], detailType: ['OrderPlaced'] },
      targets: [
        new targets.SfnStateMachine(orderWorkflow, {
          input: events.RuleTargetInput.fromEventPath('$.detail'),   // the workflow receives just the order data
        }),
      ],
    });

    // ---------- API Gateway: REST API protected by Cognito ----------
    const api = new apigw.RestApi(this, 'OrdersApi', {
      restApiName: 'orders-api',
      description: 'Order workflow API (Cognito-protected)',
      endpointTypes: [apigw.EndpointType.REGIONAL],
      deployOptions: {
        stageName: 'v1',
        tracingEnabled: true,          // X-Ray traces start at the API
        metricsEnabled: true,          // per-method CloudWatch metrics
        throttlingRateLimit: 10,       // requests per second; protects the lab from runaway cost
        throttlingBurstLimit: 20,
      },
    });

    const authorizer = new apigw.CognitoUserPoolsAuthorizer(this, 'CognitoAuthorizer', {
      cognitoUserPools: [userPool],
    });
    const requireLogin = { authorizer, authorizationType: apigw.AuthorizationType.COGNITO };

    const orders = api.root.addResource('orders');
    orders.addMethod('POST', new apigw.LambdaIntegration(createOrderFn), requireLogin);   // POST /orders
    orders.addResource('{id}').addMethod('GET', new apigw.LambdaIntegration(getOrderFn), requireLogin);   // GET /orders/{id}

    // =====================================================================
    // ---------- Observability: alarms, notifications, dashboard ----------
    // =====================================================================

    // SNS topic that alarms publish to. Your email is passed at deploy time (never stored in this public repo):
    //   npx cdk deploy -c alarmEmail=you@example.com
    const alarmTopic = new sns.Topic(this, 'AlarmTopic', {
      displayName: 'Order workflow alarms',
      enforceSSL: true,
    });
    const alarmEmail: string | undefined = this.node.tryGetContext('alarmEmail');
    if (alarmEmail) {
      alarmTopic.addSubscription(new subscriptions.EmailSubscription(alarmEmail));
    } else {
      cdk.Annotations.of(this).addWarningV2('order-workflow:noAlarmEmail',
        'No alarm email given. Deploy with -c alarmEmail=you@example.com to receive alarm notifications.');
    }
    const notify = new cwActions.SnsAction(alarmTopic);

    // Alarm 1: anything in the dead-letter queue means an order could not be fulfilled and needs a human.
    const dlqAlarm = new cloudwatch.Alarm(this, 'DlqNotEmptyAlarm', {
      alarmName: 'order-workflow-dlq-not-empty',
      alarmDescription: 'Messages in the fulfillment dead-letter queue: orders that could not be fulfilled. Investigate, fix, then redrive.',
      metric: fulfillmentDlq.metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(1), statistic: 'Maximum' }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Alarm 2: several workflow failures in 5 minutes (a single failure can be a normal business outcome, e.g. card declined).
    const workflowFailedAlarm = new cloudwatch.Alarm(this, 'WorkflowFailuresAlarm', {
      alarmName: 'order-workflow-executions-failing',
      alarmDescription: '3 or more order workflow executions failed within 5 minutes.',
      metric: orderWorkflow.metricFailed({ period: cdk.Duration.minutes(5), statistic: 'Sum' }),
      threshold: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Alarm 3: any server-side (5xx) error from the API means customers are being failed.
    const api5xxAlarm = new cloudwatch.Alarm(this, 'Api5xxAlarm', {
      alarmName: 'order-workflow-api-5xx',
      alarmDescription: 'The orders API returned server errors (5xx).',
      metric: api.metricServerError({ period: cdk.Duration.minutes(5), statistic: 'Sum' }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    for (const alarm of [dlqAlarm, workflowFailedAlarm, api5xxAlarm]) {
      alarm.addAlarmAction(notify);   // email when the alarm fires
      alarm.addOkAction(notify);      // email again when it recovers
    }

    // Dashboard: the golden signals (traffic, errors, latency, saturation) for every part of the system, defined as code.
    const allFunctions: Array<[string, lambda.Function]> = [
      ['create-order', createOrderFn],
      ['get-order', getOrderFn],
      ['reserve-inventory', reserveInventoryFn],
      ['process-payment', processPaymentFn],
      ['fulfill-order', fulfillOrderFn],
    ];
    const perFunction = (fn: (f: lambda.Function) => cloudwatch.Metric) =>
      allFunctions.map(([label, f]) => fn(f).with({ label, period: cdk.Duration.minutes(1) }));
    const oneMinute = { period: cdk.Duration.minutes(1) };

    const dashboard = new cloudwatch.Dashboard(this, 'OrderWorkflowDashboard', {
      dashboardName: 'order-workflow',
      defaultInterval: cdk.Duration.hours(3),
    });
    dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: '# Order workflow\nAPI Gateway → Lambda → DynamoDB → EventBridge → Step Functions → SQS → fulfillment. Golden signals per layer; alarms email via SNS.',
        width: 18, height: 2,
      }),
      new cloudwatch.AlarmStatusWidget({ title: 'Alarms', alarms: [dlqAlarm, workflowFailedAlarm, api5xxAlarm], width: 6, height: 2 }),
    );
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({ title: 'API: requests', left: [api.metricCount({ ...oneMinute, statistic: 'Sum', label: 'requests' })], width: 8 }),
      new cloudwatch.GraphWidget({
        title: 'API: errors',
        left: [
          api.metricClientError({ ...oneMinute, statistic: 'Sum', label: '4xx (client)' }),
          api.metricServerError({ ...oneMinute, statistic: 'Sum', label: '5xx (server)' }),
        ],
        width: 8,
      }),
      new cloudwatch.GraphWidget({
        title: 'API: latency (ms)',
        left: [
          api.metricLatency({ ...oneMinute, statistic: 'p50', label: 'p50' }),
          api.metricLatency({ ...oneMinute, statistic: 'p95', label: 'p95' }),
        ],
        width: 8,
      }),
    );
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({ title: 'Lambda: invocations', left: perFunction((f) => f.metricInvocations({ statistic: 'Sum' })), width: 6 }),
      new cloudwatch.GraphWidget({ title: 'Lambda: errors', left: perFunction((f) => f.metricErrors({ statistic: 'Sum' })), width: 6 }),
      new cloudwatch.GraphWidget({ title: 'Lambda: duration p95 (ms)', left: perFunction((f) => f.metricDuration({ statistic: 'p95' })), width: 6 }),
      new cloudwatch.GraphWidget({ title: 'Lambda: throttles', left: perFunction((f) => f.metricThrottles({ statistic: 'Sum' })), width: 6 }),
    );
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Workflow executions',
        left: [
          orderWorkflow.metricStarted({ ...oneMinute, statistic: 'Sum', label: 'started' }),
          orderWorkflow.metricSucceeded({ ...oneMinute, statistic: 'Sum', label: 'succeeded' }),
          orderWorkflow.metricFailed({ ...oneMinute, statistic: 'Sum', label: 'failed' }),
        ],
        width: 8,
      }),
      new cloudwatch.GraphWidget({
        title: 'Fulfillment queue',
        left: [
          fulfillmentQueue.metricApproximateNumberOfMessagesVisible({ ...oneMinute, statistic: 'Maximum', label: 'waiting' }),
          fulfillmentQueue.metricApproximateNumberOfMessagesNotVisible({ ...oneMinute, statistic: 'Maximum', label: 'in flight' }),
        ],
        right: [fulfillmentQueue.metricApproximateAgeOfOldestMessage({ ...oneMinute, statistic: 'Maximum', label: 'oldest message age (s)' })],
        width: 8,
      }),
      new cloudwatch.GraphWidget({
        title: 'Dead-letter queue',
        left: [fulfillmentDlq.metricApproximateNumberOfMessagesVisible({ ...oneMinute, statistic: 'Maximum', label: 'messages in DLQ' })],
        leftAnnotations: [{ value: 1, label: 'alarm threshold', color: '#d62728' }],
        width: 8,
      }),
    );

    // ---------- Outputs ----------
    new cdk.CfnOutput(this, 'OrdersTableName', { value: ordersTable.tableName });
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, 'ApiUrl', { value: api.url });
    new cdk.CfnOutput(this, 'EventBusName', { value: ordersBus.eventBusName });
    new cdk.CfnOutput(this, 'StateMachineArn', { value: orderWorkflow.stateMachineArn });
    new cdk.CfnOutput(this, 'FulfillmentQueueUrl', { value: fulfillmentQueue.queueUrl });
    new cdk.CfnOutput(this, 'DeadLetterQueueUrl', { value: fulfillmentDlq.queueUrl });
    new cdk.CfnOutput(this, 'AlarmTopicArn', { value: alarmTopic.topicArn });
    new cdk.CfnOutput(this, 'DashboardUrl', {
      value: `https://${this.region}.console.aws.amazon.com/cloudwatch/home?region=${this.region}#dashboards:name=${dashboard.dashboardName}`,
    });
    new cdk.CfnOutput(this, 'Region', { value: this.region });
  }
}
