import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as cognito from 'aws-cdk-lib/aws-cognito';

export class OrderWorkflowStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ---------- DynamoDB: orders table ----------
    // The only lookup is "get order by ID", so a single partition key (orderId) fits the access pattern.
    const ordersTable = new dynamodb.TableV2(this, 'OrdersTable', {
      partitionKey: { name: 'orderId', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),                       // pay per request; nothing to pre-provision; ~$0 at lab traffic
      encryption: dynamodb.TableEncryptionV2.awsManagedKey(),     // encryption at rest with the AWS-managed KMS key (aws/dynamodb)
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true }, // restore to any second in the last 35 days
      removalPolicy: cdk.RemovalPolicy.DESTROY,                   // LAB ONLY: delete the table on "cdk destroy". Production would use RETAIN.
    });

    // ---------- Cognito: who is allowed to call the API ----------
    const userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: 'order-workflow-users',
      selfSignUpEnabled: false,                                   // only users we create can sign in
      signInAliases: { username: true, email: true },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      featurePlan: cognito.FeaturePlan.LITE,                      // basic sign-in features only; lowest-cost plan
      removalPolicy: cdk.RemovalPolicy.DESTROY,                   // LAB ONLY: delete the pool on "cdk destroy"
    });

    // The app client is the "application" allowed to sign users in and receive tokens.
    const userPoolClient = userPool.addClient('AppClient', {
      authFlows: {
        userPassword: true,                                       // lets us get a token from the terminal for API testing
        userSrp: true,                                            // secure password protocol used by real front ends
      },
      generateSecret: false,                                      // public client (CLI / browser), so no client secret
      accessTokenValidity: cdk.Duration.hours(1),
      idTokenValidity: cdk.Duration.hours(1),
      preventUserExistenceErrors: true,                           // don't reveal whether a username exists
    });

    // ---------- Outputs: values we need in later steps ----------
    new cdk.CfnOutput(this, 'OrdersTableName', { value: ordersTable.tableName });
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, 'Region', { value: this.region });
  }
}
