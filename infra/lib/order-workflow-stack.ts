import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as apigw from 'aws-cdk-lib/aws-apigateway';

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
      environment: {
        TABLE_NAME: ordersTable.tableName,
        POWERTOOLS_SERVICE_NAME: 'orders',
        POWERTOOLS_LOG_LEVEL: 'INFO',
      },
    };

    // Each function gets its own log group with 1-week retention (old logs are deleted automatically).
    const newLogGroup = (name: string) =>
      new logs.LogGroup(this, `${name}Logs`, {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY, // LAB ONLY
      });

    const createOrderFn = new lambda.Function(this, 'CreateOrderFn', {
      ...commonFunctionProps,
      description: 'POST /orders: validate and save a new order as PENDING',
      code: lambda.Code.fromAsset(path.join(servicesDir, 'create_order')),
      logGroup: newLogGroup('CreateOrder'),
    });

    const getOrderFn = new lambda.Function(this, 'GetOrderFn', {
      ...commonFunctionProps,
      description: 'GET /orders/{id}: return the caller\'s own order',
      code: lambda.Code.fromAsset(path.join(servicesDir, 'get_order')),
      logGroup: newLogGroup('GetOrder'),
    });

    // Least privilege: write-only for create, read-only for get, both scoped to this table only.
    ordersTable.grantWriteData(createOrderFn);
    ordersTable.grantReadData(getOrderFn);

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

    // ---------- Outputs ----------
    new cdk.CfnOutput(this, 'OrdersTableName', { value: ordersTable.tableName });
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, 'ApiUrl', { value: api.url });
    new cdk.CfnOutput(this, 'Region', { value: this.region });
  }
}
