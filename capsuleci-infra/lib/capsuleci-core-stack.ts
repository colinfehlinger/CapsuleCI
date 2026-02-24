import {
  Stack,
  StackProps,
  Duration,
  RemovalPolicy,
  CfnOutput,
  SecretValue,
  Fn,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambdaNode from 'aws-cdk-lib/aws-lambda-nodejs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigwv2 from '@aws-cdk/aws-apigatewayv2-alpha';
import * as apigwIntegrations from '@aws-cdk/aws-apigatewayv2-integrations-alpha';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cw from 'aws-cdk-lib/aws-cloudwatch';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as ecr_assets from 'aws-cdk-lib/aws-ecr-assets';
import * as path from 'path';

interface CapsuleCiCoreStackProps extends StackProps {
  envName: string;
}

export class CapsuleCiCoreStack extends Stack {
  constructor(scope: Construct, id: string, props: CapsuleCiCoreStackProps) {
    super(scope, id, props);

    const { envName } = props;
    const isProd = envName === 'prod';

    const REGION = Stack.of(this).region;

    //
    // 0. SNS Topic
    //
    const alarmTopic = new sns.Topic(this, 'AlarmTopic', {
      topicName: `capsuleci-alarms-${envName}`,
    });

    //
    // 1. Secrets
    //
    const dashboardApiKeyEnv = process.env.DASHBOARD_API_KEY;

    const dashboardApiKeySecret = new secretsmanager.Secret(
      this,
      'DashboardApiKeySecret',
      {
        secretName: `capsuleci/dashboard-api-key-${envName}`,
        ...(dashboardApiKeyEnv
          ? {
              secretStringValue: SecretValue.unsafePlainText(
                (() => {
                  const s = dashboardApiKeyEnv.trim();
                  if (s.startsWith('{')) return s;
                  return JSON.stringify({ key: dashboardApiKeyEnv });
                })(),
              ),
            }
          : {
              generateSecretString: {
                secretStringTemplate: JSON.stringify({}),
                generateStringKey: 'key',
                passwordLength: 32,
              },
            }),
      },
    );

    const githubWebhookSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'GitHubWebhookSecret',
      `capsuleci/github-webhook-secret`,
    );

    const slackWebhookSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'SlackWebhookSecret',
      `capsuleci/slack-webhook`,
    );

    const githubReplayTokenSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'GitHubReplayTokenSecret',
      `capsuleci/github-token-${envName}`,
    );

    const githubAppIdSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'GitHubAppIdSecret',
      `capsuleci/github-app-${envName}`,
    );

    const githubAppPrivateKeySecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'GitHubAppPrivateKeySecret',
      `capsuleci/github-app-private-key-${envName}`,
    );

    const capsulesPrefix = 'capsules/';
    const scriptsPrefix = 'scripts/';

    //
    // 2. S3 Bucket
    //
    const capsuleBucket = new s3.Bucket(this, 'CapsuleArtifactsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: isProd
        ? s3.BucketEncryption.KMS_MANAGED
        : s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      autoDeleteObjects: !isProd,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
    });

    capsuleBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'DenyInsecureTransport',
        actions: ['s3:*'],
        principals: [new iam.AnyPrincipal()],
        effect: iam.Effect.DENY,
        resources: [capsuleBucket.bucketArn, `${capsuleBucket.bucketArn}/*`],
        conditions: {
          Bool: { 'aws:SecureTransport': 'false' },
        },
      }),
    );

    const LOGS_ORIGINAL_PREFIX = 'logs/original/';
    const LOGS_REPLAYS_PREFIX = 'logs/replays/';
    const DIFFS_PREFIX = 'diffs/';

    //
    // 3. DynamoDB table
    //
    const capsuleTable = new dynamodb.Table(this, 'CapsuleTable', {
      tableName: `CapsuleCI-${envName}`,
      partitionKey: { name: 'capsuleId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });

    capsuleTable.addGlobalSecondaryIndex({
      indexName: 'OrgCreatedAt',
      partitionKey: { name: 'orgId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'createdAt', type: dynamodb.AttributeType.STRING },
    });

    capsuleTable.addGlobalSecondaryIndex({
      indexName: 'OrgProjectCreatedAt',
      partitionKey: { name: 'orgProject', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'createdAt', type: dynamodb.AttributeType.STRING },
    });

    capsuleTable.addGlobalSecondaryIndex({
      indexName: 'StatusCreatedAt',
      partitionKey: { name: 'status', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'createdAt', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    capsuleTable.addGlobalSecondaryIndex({
      indexName: 'by-github-job-id',
      partitionKey: { name: 'githubJobId', type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.INCLUDE,
      nonKeyAttributes: ['capsuleId'],
    });

      // ADD THIS - Deduplication table
    const dedupTable = new dynamodb.Table(this, 'DedupTable', {
      tableName: `CapsuleCI-Dedup-${envName}`,
      partitionKey: { 
        name: 'dedupKey', 
        type: dynamodb.AttributeType.STRING 
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl', // Auto-delete after 1 hour
      removalPolicy: RemovalPolicy.DESTROY, // Can be destroyed in dev/prod
    });

    //
    // 4. Rerun queue + DLQ
    //
    const rerunDlq = new sqs.Queue(this, 'RerunDlq', {
      queueName: `capsuleci-rerun-dlq-${envName}`,
      retentionPeriod: Duration.days(14),
    });

    const rerunQueue = new sqs.Queue(this, 'RerunQueue', {
      queueName: `capsuleci-rerun-queue-${envName}`,
      visibilityTimeout: Duration.minutes(15),
      deadLetterQueue: { maxReceiveCount: 3, queue: rerunDlq },
    });

    //
    // 5. VPC + ECS cluster
    //
    const vpc = new ec2.Vpc(this, 'CapsuleCiVpc', {
      ipAddresses: ec2.IpAddresses.cidr(
        isProd ? '10.0.0.0/16' : '10.42.0.0/16',
      ),
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC },
      ],
    });

    const replayTaskSecurityGroup = new ec2.SecurityGroup(
      this,
      'ReplayTaskSecurityGroup',
      { vpc, allowAllOutbound: true },
    );

    const replayCluster = new ecs.Cluster(this, 'ReplayCluster', {
      vpc,
      clusterName: `capsuleci-replay-cluster-${envName}`,
    });

    //
    // 6. ECR + CodeBuild Image Builder + DockerImageAsset
    //

    const replayImage = new ecr_assets.DockerImageAsset(this, 'ReplayImage', {
      directory: path.join(__dirname, '../../capsuleci-backend'),
      platform: ecr_assets.Platform.LINUX_AMD64,
    });

    const replayRepo = new ecr.Repository(this, 'ReplayImageRepo', {
      repositoryName: `capsuleci-replay-images-${envName}`,
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      emptyOnDelete: !isProd,
    });

    const buildContextBucket = new s3.Bucket(this, 'BuildContextBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: isProd
        ? s3.BucketEncryption.KMS_MANAGED
        : s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      autoDeleteObjects: !isProd,
    });

    const replayImageBuilderProject = new codebuild.Project(
      this,
      'ReplayImageBuilderProject',
      {
        projectName: `capsuleci-replay-image-builder-${envName}`,
        environment: {
          buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
          privileged: true,
        },
        buildSpec: codebuild.BuildSpec.fromObject({
          version: '0.2',
          phases: {
            pre_build: {
              commands: [
                'echo "Logging in to Amazon ECR..."',
                'AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)',
                'AWS_REGION=${AWS_DEFAULT_REGION}',
                'aws ecr get-login-password --region $AWS_REGION | docker login --username AWS --password-stdin $AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com',
              ],
            },
            build: {
              commands: [
                'echo "Building replay image..."',
                'cd capsuleci-backend',
                `docker build -t ${replayRepo.repositoryUri}:latest -f replay/Dockerfile .`,
                `docker push ${replayRepo.repositoryUri}:latest`,
              ],
            },
          },
        }),
      },
    );

    buildContextBucket.grantRead(replayImageBuilderProject);
    replayRepo.grantPullPush(replayImageBuilderProject);

    //
    // 7. Task definition
    //
    const replayTaskRole = new iam.Role(this, 'ReplayTaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });

    replayTaskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject', 's3:PutObject', 's3:HeadObject'],
        resources: [capsuleBucket.arnForObjects('*')],
      }),
    );

    replayTaskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [capsuleBucket.bucketArn],
      }),
    );

    const replayTaskLogGroup = new logs.LogGroup(this, 'ReplayTaskLogGroup', {
      logGroupName: `/capsuleci/replay-tasks/${envName}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'ReplayTaskDef', {
      taskRole: replayTaskRole,
      cpu: 1024,
      memoryLimitMiB: 2048,
    });

    taskDefinition.addContainer('ReplayContainer', {
      image: ecs.ContainerImage.fromDockerImageAsset(replayImage),
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'capsuleci-replay',
        logGroup: replayTaskLogGroup,
      }),
      environment: {
        REGION,
        CAPSULE_BUCKET: capsuleBucket.bucketName,
        LOGS_REPLAYS_PREFIX,
      },
      secrets: {
        GITHUB_TOKEN: ecs.Secret.fromSecretsManager(githubReplayTokenSecret),
      },
    });

    if (taskDefinition.executionRole) {
      taskDefinition.executionRole.addManagedPolicy(
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AmazonECSTaskExecutionRolePolicy',
        ),
      );
    }

    githubReplayTokenSecret.grantRead(replayTaskRole);
    if (taskDefinition.executionRole) {
      githubReplayTokenSecret.grantRead(taskDefinition.executionRole);
    }

    const replayTaskDefArnToUse =
      process.env.REPLAY_TASK_DEFINITION_ARN ?? taskDefinition.taskDefinitionArn;

    //
    // 8. Webhook Lambda
    //
    const webhookFn = new lambdaNode.NodejsFunction(this, 'WebhookHandlerFn', {
      functionName: `capsuleci-webhook-handler-${envName}`,
      entry: '../capsuleci-backend/src/webhook-handler.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: Duration.seconds(30),
      memorySize: 512,
      logRetention: logs.RetentionDays.ONE_MONTH,
      environment: {
        REGION,
        CAPSULE_BUCKET: capsuleBucket.bucketName,
        CAPSULE_TABLE: capsuleTable.tableName,
        DEDUP_TABLE: dedupTable.tableName,
        ENV_NAME: envName,
        RERUN_QUEUE_URL: rerunQueue.queueUrl,
        GITHUB_WEBHOOK_SECRET_ARN: githubWebhookSecret.secretArn,
        SLACK_WEBHOOK_SECRET_ARN: slackWebhookSecret.secretArn,
        CAPSULE_CAPSULES_PREFIX: capsulesPrefix,
        CAPSULE_SCRIPTS_PREFIX: scriptsPrefix,
        LOGS_ORIGINAL_PREFIX,
        LOGS_REPLAYS_PREFIX,
        DIFFS_PREFIX,
        GITHUB_APP_ID_SECRET_ARN: githubAppIdSecret.secretArn,
        GITHUB_APP_PRIVATE_KEY_SECRET_ARN: githubAppPrivateKeySecret.secretArn,
      },
    });

    capsuleBucket.grantReadWrite(webhookFn);
    capsuleTable.grantReadWriteData(webhookFn);
        dedupTable.grantReadWriteData(webhookFn); 
    rerunQueue.grantSendMessages(webhookFn);
    githubWebhookSecret.grantRead(webhookFn);
    slackWebhookSecret.grantRead(webhookFn);
    githubAppIdSecret.grantRead(webhookFn);
    githubAppPrivateKeySecret.grantRead(webhookFn);

    //
    // 9. Dashboard Website Bucket
    //
    const dashboardBucket = new s3.Bucket(this, 'DashboardBucket', {
      bucketName: `capsuleci-dashboard-${envName}`,
      websiteIndexDocument: 'index.html',
      publicReadAccess: true,
      blockPublicAccess: new s3.BlockPublicAccess({
        blockPublicAcls: false,
        blockPublicPolicy: false,
        ignorePublicAcls: false,
        restrictPublicBuckets: false,
      }),
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      autoDeleteObjects: !isProd,
    });

    //
    // 10. Deploy dashboard
    //
    // Dashboard deployment is below, after CloudFront distribution is created

    //
    // 12. API Gateway
    //
    const allowedOrigins = isProd
      ? ['*']
      : [
          '*',
          'http://localhost:3000',
          'http://localhost:5173',
          'http://localhost:8080',
        ];

    const httpApi = new apigwv2.HttpApi(this, 'WebhookApi', {
      apiName: `capsuleci-webhook-api-${envName}`,
      corsPreflight: {
        allowOrigins: allowedOrigins,
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.OPTIONS,
        ],
        allowHeaders: [
          'content-type',
          'authorization',
          'x-api-key',
          'x-capsule-api-key',
        ],
      },
    });

    httpApi.addRoutes({
      path: '/github/webhook',
      methods: [apigwv2.HttpMethod.POST],
      integration: new apigwIntegrations.HttpLambdaIntegration(
        'GithubWebhookIntegration',
        webhookFn,
      ),
    });

    new CfnOutput(this, 'WebhookUrl', {
      value: `${httpApi.apiEndpoint}/github/webhook`,
    });

    //
    // 13. Rerun Worker Lambda
    //
    const rerunWorkerFn = new lambdaNode.NodejsFunction(this, 'RerunWorkerFn', {
      functionName: `capsuleci-rerun-worker-${envName}`,
      entry: '../capsuleci-backend/src/rerun-worker.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: Duration.minutes(5),
      memorySize: 512,
      logRetention: logs.RetentionDays.ONE_MONTH,
      environment: {
        REGION,
        CAPSULE_BUCKET: capsuleBucket.bucketName,
        CAPSULE_TABLE: capsuleTable.tableName,
        ENV_NAME: envName,
        RERUN_QUEUE_URL: rerunQueue.queueUrl,
        REPLAY_IMAGE_BUILDER_PROJECT_NAME: replayImageBuilderProject.projectName,
        REPLAY_REPO_URI: replayRepo.repositoryUri,
        BUILD_CONTEXT_BUCKET: buildContextBucket.bucketName,
        CAPSULE_CAPSULES_PREFIX: capsulesPrefix,
        CAPSULE_SCRIPTS_PREFIX: scriptsPrefix,
      },
    });

    rerunWorkerFn.addEventSource(
      new lambdaEventSources.SqsEventSource(rerunQueue, { batchSize: 5 }),
    );

    capsuleBucket.grantRead(rerunWorkerFn);
    capsuleTable.grant(
      rerunWorkerFn,
      'dynamodb:GetItem',
      'dynamodb:PutItem',
      'dynamodb:UpdateItem',
    );
    rerunQueue.grantConsumeMessages(rerunWorkerFn);

    rerunWorkerFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['codebuild:StartBuild'],
        resources: [replayImageBuilderProject.projectArn],
      }),
    );

    buildContextBucket.grantWrite(rerunWorkerFn);

    //
    // 14. Replay Runner Lambda
    //
    const replayRunnerFn = new lambdaNode.NodejsFunction(
      this,
      'ReplayRunnerFn',
      {
        functionName: `capsuleci-replay-runner-${envName}`,
        entry: '../capsuleci-backend/src/replay-runner.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: Duration.minutes(15),
        memorySize: 1024,
        logRetention: logs.RetentionDays.ONE_MONTH,
        environment: {
          REGION,
          CLUSTER_NAME: replayCluster.clusterName,
          REPLAY_TASK_DEFINITION: replayTaskDefArnToUse,
          SUBNET_IDS: vpc.publicSubnets.map((s) => s.subnetId).join(','),
          TASK_SECURITY_GROUP_ID: replayTaskSecurityGroup.securityGroupId,
          REPLAY_REPO_URI: replayRepo.repositoryUri,
          CAPSULE_TABLE: capsuleTable.tableName,
          CAPSULE_BUCKET: capsuleBucket.bucketName,
          ENV_NAME: envName,
          CAPSULE_CAPSULES_PREFIX: capsulesPrefix,
          CAPSULE_SCRIPTS_PREFIX: scriptsPrefix,
          LOGS_REPLAYS_PREFIX,
          ASSIGN_PUBLIC_IP: 'ENABLED',
          GITHUB_APP_ID_SECRET_ARN: githubAppIdSecret.secretArn,
          GITHUB_APP_PRIVATE_KEY_SECRET_ARN: githubAppPrivateKeySecret.secretArn,
        },
      },
    );

    capsuleBucket.grantReadWrite(replayRunnerFn);
    capsuleTable.grant(
      replayRunnerFn,
      'dynamodb:GetItem',
      'dynamodb:UpdateItem',
    );

    githubAppIdSecret.grantRead(replayRunnerFn);
    githubAppPrivateKeySecret.grantRead(replayRunnerFn);

    replayRunnerFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecs:RunTask', 'ecs:DescribeTasks'],
        resources: ['*'],
      }),
    );

    const passRoleArns: string[] = [replayTaskRole.roleArn];
    if (taskDefinition.executionRole) {
      passRoleArns.push(taskDefinition.executionRole.roleArn);
    }

    replayRunnerFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: passRoleArns,
      }),
    );

    rerunWorkerFn.addEnvironment(
      'REPLAY_RUNNER_FUNCTION_NAME',
      replayRunnerFn.functionName,
    );
    replayRunnerFn.grantInvoke(rerunWorkerFn);

    //
    // Failing Command Sweeper
    //
    const failingCommandSweeperFn = new lambdaNode.NodejsFunction(
      this,
      'FailingCommandSweeperFn',
      {
        functionName: `capsuleci-failing-command-sweeper-${envName}`,
        entry: '../capsuleci-backend/src/failing-command-sweeper.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: Duration.seconds(120),
        memorySize: 1024,
        logRetention: logs.RetentionDays.ONE_MONTH,
        environment: {
          REGION,
          CAPSULE_BUCKET: capsuleBucket.bucketName,
          CAPSULE_TABLE: capsuleTable.tableName,
          ENV_NAME: envName,
          GITHUB_APP_ID_SECRET_ARN: githubAppIdSecret.secretArn,
          GITHUB_APP_PRIVATE_KEY_SECRET_ARN: githubAppPrivateKeySecret.secretArn,
          REPLAY_RUNNER_FUNCTION_NAME: replayRunnerFn.functionName,
          DEFAULT_REPLAY_ATTEMPTS: '3',
          MAX_ITEMS_PER_TICK: '25',
          MAX_FAILING_COMMAND_ATTEMPTS: '10',
          FAILING_COMMAND_BACKOFF_BASE_SECONDS: '60',
          FAILING_COMMAND_BACKOFF_MAX_SECONDS: '900',
          RERUN_QUEUE_URL: rerunQueue.queueUrl,
          STATUS_INDEX_NAME: 'StatusCreatedAt',
        },
      },
    );

    capsuleTable.grant(
      failingCommandSweeperFn,
      'dynamodb:Scan',
      'dynamodb:Query',
      'dynamodb:GetItem',
      'dynamodb:UpdateItem',
    );

    capsuleBucket.grantRead(failingCommandSweeperFn);
    githubAppIdSecret.grantRead(failingCommandSweeperFn);
    githubAppPrivateKeySecret.grantRead(failingCommandSweeperFn);
    replayRunnerFn.grantInvoke(failingCommandSweeperFn);
    rerunQueue.grantSendMessages(failingCommandSweeperFn);

    const failingCommandSweeperRule = new events.Rule(
      this,
      'FailingCommandSweeperScheduleRule',
      {
        ruleName: `capsuleci-failing-command-sweeper-schedule-${envName}`,
        schedule: events.Schedule.rate(Duration.minutes(1)),
      },
    );
    failingCommandSweeperRule.addTarget(
      new targets.LambdaFunction(failingCommandSweeperFn),
    );

    //
    // 14a. Replay Sweeper Lambda
    //
    const replaySweeperFn = new lambdaNode.NodejsFunction(
      this,
      'ReplaySweeperFn',
      {
        functionName: `capsuleci-replay-sweeper-${envName}`,
        entry: '../capsuleci-backend/src/replay-sweeper.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: Duration.seconds(120),
        memorySize: 1024,
        logRetention: logs.RetentionDays.ONE_MONTH,
        environment: {
          REGION,
          CAPSULE_BUCKET: capsuleBucket.bucketName,
          CAPSULE_TABLE: capsuleTable.tableName,
          ENV_NAME: envName,
          LOGS_REPLAYS_PREFIX,
          REPLAY_TIMEOUT_MINUTES: '15',
          REPLAY_PARTIAL_TIMEOUT_MINUTES: '45',
          MAX_REPLAYS_PER_RUN: '50',
          STATUS_INDEX_NAME: 'StatusCreatedAt',
        },
      },
    );

    capsuleBucket.grantRead(replaySweeperFn);
    capsuleTable.grant(
      replaySweeperFn,
      'dynamodb:Scan',
      'dynamodb:Query',
      'dynamodb:GetItem',
      'dynamodb:UpdateItem',
    );

    const replaySweeperRule = new events.Rule(
      this,
      'ReplaySweeperScheduleRule',
      {
        ruleName: `capsuleci-replay-sweeper-schedule-${envName}`,
        schedule: events.Schedule.rate(Duration.minutes(1)),
      },
    );
    replaySweeperRule.addTarget(new targets.LambdaFunction(replaySweeperFn));

    //
    // 15. List-Capsules Lambda
    //
    const listCapsulesFn = new lambdaNode.NodejsFunction(
      this,
      'ListCapsulesFn',
      {
        functionName: `capsuleci-list-capsules-${envName}`,
        entry: '../capsuleci-backend/src/list-capsules.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: Duration.seconds(10),
        memorySize: 256,
        logRetention: logs.RetentionDays.ONE_MONTH,
        environment: {
          REGION,
          CAPSULE_TABLE: capsuleTable.tableName,
          ENV_NAME: envName,
          DASHBOARD_API_KEY_SECRET_ARN: dashboardApiKeySecret.secretArn,
        },
      },
    );

    capsuleTable.grantReadData(listCapsulesFn);
    dashboardApiKeySecret.grantRead(listCapsulesFn);

    //
    // 15a. Get capsule Lambda
    //
    const getCapsuleFn = new lambdaNode.NodejsFunction(this, 'GetCapsuleFn', {
      functionName: `capsuleci-get-capsule-${envName}`,
      entry: '../capsuleci-backend/src/get-capsule.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: Duration.seconds(10),
      memorySize: 256,
      logRetention: logs.RetentionDays.ONE_MONTH,
      environment: {
        REGION,
        CAPSULE_TABLE: capsuleTable.tableName,
        ENV_NAME: envName,
        DASHBOARD_API_KEY_SECRET_ARN: dashboardApiKeySecret.secretArn,
      },
    });

    capsuleTable.grant(getCapsuleFn, 'dynamodb:GetItem');
    dashboardApiKeySecret.grantRead(getCapsuleFn);

    httpApi.addRoutes({
      path: '/capsules',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwIntegrations.HttpLambdaIntegration(
        'ListCapsulesIntegration',
        listCapsulesFn,
      ),
    });

    httpApi.addRoutes({
      path: '/capsules/{id}',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwIntegrations.HttpLambdaIntegration(
        'GetCapsuleIntegration',
        getCapsuleFn,
      ),
    });

    //
    // 15b-s3. Get S3 Content Lambda (serves patches.json / changemap.json to dashboard)
    //
    const getS3ContentFn = new lambdaNode.NodejsFunction(this, 'GetS3ContentFn', {
      functionName: `capsuleci-get-s3-content-${envName}`,
      entry: '../capsuleci-backend/src/get-s3-content.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: Duration.seconds(30),
      memorySize: 256,
      logRetention: logs.RetentionDays.ONE_MONTH,
      environment: {
        REGION,
        CAPSULE_TABLE: capsuleTable.tableName,
        CAPSULE_BUCKET: capsuleBucket.bucketName,
        ENV_NAME: envName,
        DASHBOARD_API_KEY_SECRET_ARN: dashboardApiKeySecret.secretArn,
      },
    });

    capsuleTable.grant(getS3ContentFn, 'dynamodb:GetItem');
    capsuleBucket.grantRead(getS3ContentFn);
    dashboardApiKeySecret.grantRead(getS3ContentFn);

    httpApi.addRoutes({
      path: '/capsules/{id}/s3-content',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwIntegrations.HttpLambdaIntegration(
        'GetS3ContentIntegration',
        getS3ContentFn,
      ),
    });

    //
    // 15b. Diff Engine Lambda
    //
    const diffEngineFn = new lambdaNode.NodejsFunction(this, 'DiffEngineFn', {
  functionName: `capsuleci-diff-engine-${envName}`,
  entry: '../capsuleci-backend/src/diff-engine.ts',
  handler: 'handler',
  runtime: lambda.Runtime.NODEJS_20_X,
  timeout: Duration.seconds(120),
  memorySize: 1024,
  logRetention: logs.RetentionDays.ONE_MONTH,
  environment: {
    REGION,
    CAPSULE_BUCKET: capsuleBucket.bucketName,
    CAPSULE_TABLE: capsuleTable.tableName,
    ENV_NAME: envName,
    LOGS_ORIGINAL_PREFIX,
    LOGS_REPLAYS_PREFIX,
    DIFFS_PREFIX,
    GIT_DIFFS_PREFIX: 'git-diffs/',  // ← ADD THIS LINE
    DASHBOARD_API_KEY_SECRET_ARN: dashboardApiKeySecret.secretArn,
    DIFF_LOCK_STALE_MINUTES: '15',
    GITHUB_APP_ID_SECRET_ARN: githubAppIdSecret.secretArn,  // ← ADD THIS LINE
    GITHUB_APP_PRIVATE_KEY_SECRET_ARN: githubAppPrivateKeySecret.secretArn,  // ← ADD THIS LINE
  },
});

capsuleBucket.grantReadWrite(diffEngineFn);
capsuleTable.grant(diffEngineFn, 'dynamodb:GetItem', 'dynamodb:UpdateItem');
dashboardApiKeySecret.grantRead(diffEngineFn);
githubAppIdSecret.grantRead(diffEngineFn);  // ← ADD THIS LINE
githubAppPrivateKeySecret.grantRead(diffEngineFn);  // ← ADD THIS LINE

    httpApi.addRoutes({
      path: '/capsules/{id}/diff',
      methods: [apigwv2.HttpMethod.POST],
      integration: new apigwIntegrations.HttpLambdaIntegration(
        'DiffEngineIntegration',
        diffEngineFn,
      ),
    });

    // ❌ REMOVED: diff-sweeper, causality-sweeper, attribution-engine

    //
    // 15d. Last Green Lookup Lambda
    //
    const lastGreenLookupFn = new lambdaNode.NodejsFunction(
      this,
      'LastGreenLookupFn',
      {
        functionName: `capsuleci-last-green-lookup-${envName}`,
        entry: '../capsuleci-backend/src/last-green-lookup.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: Duration.seconds(60),
        memorySize: 512,
        logRetention: logs.RetentionDays.ONE_MONTH,
        environment: {
          REGION,
          CAPSULE_TABLE: capsuleTable.tableName,
          ENV_NAME: envName,
          GITHUB_APP_ID_SECRET_ARN: githubAppIdSecret.secretArn,
          GITHUB_APP_PRIVATE_KEY_SECRET_ARN: githubAppPrivateKeySecret.secretArn,
        },
      },
    );

    capsuleTable.grant(
      lastGreenLookupFn,
      'dynamodb:GetItem',
      'dynamodb:UpdateItem',
    );
    githubAppIdSecret.grantRead(lastGreenLookupFn);
    githubAppPrivateKeySecret.grantRead(lastGreenLookupFn);

    webhookFn.addEnvironment(
      'LAST_GREEN_LOOKUP_FUNCTION_NAME',
      lastGreenLookupFn.functionName,
    );
    lastGreenLookupFn.grantInvoke(webhookFn);

    //
    // CloudFront
    //
    const apiDomain = Fn.select(1, Fn.split('://', httpApi.apiEndpoint));

    const apiRewriteFn = new cloudfront.Function(this, 'ApiRewriteFn', {
      functionName: `capsuleci-api-rewrite-${envName}`,
      code: cloudfront.FunctionCode.fromInline(`
function handler(event) {
  var req = event.request;
  if (req.uri && req.uri.indexOf('/api/') === 0) {
    req.uri = req.uri.substring(4);
  }
  return req;
}
      `),
    });

    const dashboardDistribution = new cloudfront.Distribution(
      this,
      'DashboardDistribution',
      {
        comment: `capsuleci-dashboard ${new Date().toISOString()}`,
        defaultBehavior: {
          origin: new origins.S3StaticWebsiteOrigin(dashboardBucket),
          viewerProtocolPolicy:
            cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        },
        additionalBehaviors: {
          '/api/*': {
            origin: new origins.HttpOrigin(apiDomain, {
              protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
            }),
            allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
            cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
            originRequestPolicy:
              cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
            viewerProtocolPolicy:
              cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
            functionAssociations: [
              {
                function: apiRewriteFn,
                eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
              },
            ],
          },
        },
        defaultRootObject: 'index.html',
      },
    );

    //
    // 10. Deploy dashboard (after CloudFront so we can invalidate cache)
    //
    new s3deploy.BucketDeployment(this, 'DashboardDeployment', {
      destinationBucket: dashboardBucket,
      sources: [s3deploy.Source.asset('dashboard')],
      distribution: dashboardDistribution,
      distributionPaths: ['/*'],
      prune: true,
      retainOnDelete: false,
    });

    //
    // 15f. PR Commenter Lambda
    //
    const prCommenterFn = new lambdaNode.NodejsFunction(
      this,
      'PrCommenterFn',
      {
        functionName: `capsuleci-pr-commenter-${envName}`,
        entry: '../capsuleci-backend/src/pr-commenter.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: Duration.seconds(30),
        memorySize: 256,
        logRetention: logs.RetentionDays.ONE_MONTH,
        environment: {
          REGION,
          CAPSULE_TABLE: capsuleTable.tableName,
          ENV_NAME: envName,
          GITHUB_APP_ID_SECRET_ARN: githubAppIdSecret.secretArn,
          GITHUB_APP_PRIVATE_KEY_SECRET_ARN: githubAppPrivateKeySecret.secretArn,
          DASHBOARD_URL: `https://${dashboardDistribution.domainName}`,
        },
      },
    );

    capsuleTable.grant(prCommenterFn, 'dynamodb:GetItem', 'dynamodb:UpdateItem');
    githubAppIdSecret.grantRead(prCommenterFn);
    githubAppPrivateKeySecret.grantRead(prCommenterFn);

    //
    // 15h. Root Cause Engine Lambda
    //
    const rootCauseEngineFn = new lambdaNode.NodejsFunction(
      this,
      'RootCauseEngineFn',
      {
        functionName: `capsuleci-root-cause-engine-${envName}`,
        entry: '../capsuleci-backend/src/root-cause-engine.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: Duration.minutes(10),
        memorySize: 2048,
        logRetention: logs.RetentionDays.ONE_MONTH,
        environment: {
          REGION,
          CAPSULE_TABLE: capsuleTable.tableName,
          ENV_NAME: envName,
          WORKSPACE_DIR: '/tmp/capsuleci-workspaces',
        },
      },
    );

    capsuleTable.grant(
      rootCauseEngineFn,
      'dynamodb:GetItem',
      'dynamodb:UpdateItem',
    );

    const rootCauseEngineErrorAlarm = new cw.Alarm(
      this,
      'RootCauseEngineErrorAlarm',
      {
        metric: rootCauseEngineFn.metricErrors({ period: Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
      },
    );
    rootCauseEngineErrorAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    //
    // DRIFT FIXER LAMBDAS
    //

    const driftClassifierFn = new lambdaNode.NodejsFunction(
      this,
      'DriftClassifierFn',
      {
        functionName: `capsuleci-drift-classifier-${envName}`,
        entry: '../capsuleci-backend/src/drift-classifier.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: Duration.minutes(2),
        memorySize: 1024,
        logRetention: logs.RetentionDays.ONE_MONTH,
        environment: {
          REGION,
          CAPSULE_BUCKET: capsuleBucket.bucketName,
          CAPSULE_TABLE: capsuleTable.tableName,
          DIFFS_PREFIX,
          LOGS_REPLAYS_PREFIX,
        },
      }
    );

    capsuleTable.grantReadWriteData(driftClassifierFn);
    capsuleBucket.grantReadWrite(driftClassifierFn);

    // Git Lambda Layer for patch generation (public layer: github.com/lambci/git-lambda-layer)
    const gitLayerArn = this.node.tryGetContext('gitLayerArn')
      || `arn:aws:lambda:${REGION}:553035198032:layer:git-lambda2:8`;
    const gitLayer = lambda.LayerVersion.fromLayerVersionArn(
      this,
      'GitLayer',
      gitLayerArn,
    );

    const patchGeneratorFn = new lambda.DockerImageFunction(
  this,
  'PatchGeneratorFn',
  {
    functionName: `capsuleci-patch-generator-v2-${envName}`,  // ← Changed from patch-generator to v2
    code: lambda.DockerImageCode.fromImageAsset('../capsuleci-backend', {
      file: 'Dockerfile.patchgen',
      buildArgs: {
        BUILDKIT_INLINE_CACHE: '1',
      },
    }),
    timeout: Duration.minutes(5),
    memorySize: 2048,
    logRetention: logs.RetentionDays.ONE_MONTH,
    environment: {
      REGION,
      CAPSULE_BUCKET: capsuleBucket.bucketName,
      CAPSULE_TABLE: capsuleTable.tableName,
      GITHUB_APP_ID_SECRET_ARN: githubAppIdSecret.secretArn,
      GITHUB_APP_PRIVATE_KEY_SECRET_ARN: githubAppPrivateKeySecret.secretArn,
    },
  }
);

    capsuleTable.grantReadWriteData(patchGeneratorFn);
    capsuleBucket.grantReadWrite(patchGeneratorFn);
    githubAppIdSecret.grantRead(patchGeneratorFn);  
    githubAppPrivateKeySecret.grantRead(patchGeneratorFn);  

    const verificationRunnerFn = new lambdaNode.NodejsFunction(
      this,
      'VerificationRunnerFn',
      {
        functionName: `capsuleci-verification-runner-${envName}`,
        entry: '../capsuleci-backend/src/verification-runner.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: Duration.minutes(15),
        memorySize: 512,
        logRetention: logs.RetentionDays.ONE_MONTH,
        environment: {
          REGION,
          CAPSULE_BUCKET: capsuleBucket.bucketName,
          CAPSULE_TABLE: capsuleTable.tableName,
          ECS_CLUSTER: replayCluster.clusterName,
          TASK_DEFINITION: taskDefinition.taskDefinitionArn,
          TASK_SUBNET: vpc.publicSubnets[0].subnetId,
          TASK_SECURITY_GROUP: replayTaskSecurityGroup.securityGroupId,
          DRIFT_FIXES_PREFIX: 'drift-fixes/',
        },
      }
    );

    capsuleTable.grantReadWriteData(verificationRunnerFn);
    capsuleBucket.grantRead(verificationRunnerFn);

    verificationRunnerFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecs:RunTask', 'ecs:DescribeTasks', 'ecs:StopTask'],
        resources: ['*'],
      })
    );

    verificationRunnerFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: [
          taskDefinition.taskRole.roleArn,
          taskDefinition.executionRole!.roleArn,
        ],
      })
    );

    const fixPrCreatorFn = new lambdaNode.NodejsFunction(
      this,
      'FixPrCreatorFn',
      {
        functionName: `capsuleci-fix-pr-creator-${envName}`,
        entry: '../capsuleci-backend/src/fix-pr-creator.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: Duration.minutes(5),
        memorySize: 1024,
        logRetention: logs.RetentionDays.ONE_MONTH,
        environment: {
          REGION,
          CAPSULE_BUCKET: capsuleBucket.bucketName,
          CAPSULE_TABLE: capsuleTable.tableName,
          DRIFT_FIXES_PREFIX: 'drift-fixes/',
          GITHUB_APP_ID_SECRET_ARN: githubAppIdSecret.secretArn,
          GITHUB_APP_PRIVATE_KEY_SECRET_ARN: githubAppPrivateKeySecret.secretArn,
          DASHBOARD_URL: `https://${dashboardDistribution.domainName}`,
        },
      }
    );

    capsuleTable.grantReadWriteData(fixPrCreatorFn);
    capsuleBucket.grantRead(fixPrCreatorFn);
    githubAppIdSecret.grantRead(fixPrCreatorFn);
    githubAppPrivateKeySecret.grantRead(fixPrCreatorFn);

    const driftFixerSweeperFn = new lambdaNode.NodejsFunction(
      this,
      'DriftFixerSweeperFn',
      {
        functionName: `capsuleci-drift-fixer-sweeper-${envName}`,
        entry: '../capsuleci-backend/src/drift-fixer-sweeper.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: Duration.seconds(60),
        memorySize: 512,
        logRetention: logs.RetentionDays.ONE_MONTH,
        environment: {
          REGION,
          CAPSULE_TABLE: capsuleTable.tableName,
          CAPSULE_BUCKET: capsuleBucket.bucketName,
          DRIFT_CLASSIFIER_FUNCTION: driftClassifierFn.functionName,
          PATCH_GENERATOR_FUNCTION: patchGeneratorFn.functionName,
          VERIFICATION_RUNNER_FUNCTION: verificationRunnerFn.functionName,
          FIX_PR_CREATOR_FUNCTION: fixPrCreatorFn.functionName,
          DIFF_ENGINE_FUNCTION: diffEngineFn.functionName,
        },
      }
    );

    capsuleTable.grantReadWriteData(driftFixerSweeperFn);
    capsuleBucket.grantRead(driftFixerSweeperFn);
    driftClassifierFn.grantInvoke(driftFixerSweeperFn);
    patchGeneratorFn.grantInvoke(driftFixerSweeperFn);
    verificationRunnerFn.grantInvoke(driftFixerSweeperFn);
    fixPrCreatorFn.grantInvoke(driftFixerSweeperFn);
    diffEngineFn.grantInvoke(driftFixerSweeperFn);


    const driftFixerSweeperRule = new events.Rule(
      this,
      'DriftFixerSweeperRule',
      {
        schedule: events.Schedule.rate(Duration.minutes(1)),
      }
    );
    driftFixerSweeperRule.addTarget(
      new targets.LambdaFunction(driftFixerSweeperFn)
    );

    //
    // 16. Monitoring
    //
    const webhookErrorAlarm = new cw.Alarm(this, 'WebhookErrorAlarm', {
      metric: webhookFn.metricErrors({ period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
    });
    webhookErrorAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const rerunWorkerErrorAlarm = new cw.Alarm(this, 'RerunWorkerErrorAlarm', {
      metric: rerunWorkerFn.metricErrors({ period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
    });
    rerunWorkerErrorAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const diffEngineErrorAlarm = new cw.Alarm(this, 'DiffEngineErrorAlarm', {
      metric: diffEngineFn.metricErrors({ period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
    });
    diffEngineErrorAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const replayRunnerErrorAlarm = new cw.Alarm(
      this,
      'ReplayRunnerErrorAlarm',
      {
        metric: replayRunnerFn.metricErrors({ period: Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
      },
    );
    replayRunnerErrorAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const getCapsuleErrorAlarm = new cw.Alarm(this, 'GetCapsuleErrorAlarm', {
      metric: getCapsuleFn.metricErrors({ period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
    });
    getCapsuleErrorAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const listCapsulesErrorAlarm = new cw.Alarm(this, 'ListCapsulesAlarm', {
      metric: listCapsulesFn.metricErrors({ period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
    });
    listCapsulesErrorAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const webhookDurationAlarm = new cw.Alarm(this, 'WebhookDurationAlarm', {
      metric: webhookFn.metricDuration({ period: Duration.minutes(5) }),
      threshold: 8000,
      evaluationPeriods: 1,
    });
    webhookDurationAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const diffEngineDurationAlarm = new cw.Alarm(
      this,
      'DiffEngineDurationAlarm',
      {
        metric: diffEngineFn.metricDuration({ period: Duration.minutes(5) }),
        threshold: 96000,
        evaluationPeriods: 1,
        comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD,
      },
    );
    diffEngineDurationAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const replayRunnerDurationAlarm = new cw.Alarm(
      this,
      'ReplayRunnerDurationAlarm',
      {
        metric: replayRunnerFn.metricDuration({ period: Duration.minutes(5) }),
        threshold: 720000,
        evaluationPeriods: 1,
        comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD,
      },
    );
    replayRunnerDurationAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const webhookThrottleAlarm = new cw.Alarm(this, 'WebhookThrottleAlarm', {
      metric: webhookFn.metricThrottles({ period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
    });
    webhookThrottleAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const diffEngineThrottleAlarm = new cw.Alarm(
      this,
      'DiffEngineThrottleAlarm',
      {
        metric: diffEngineFn.metricThrottles({ period: Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
      },
    );
    diffEngineThrottleAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const replayRunnerThrottleAlarm = new cw.Alarm(
      this,
      'ReplayRunnerThrottleAlarm',
      {
        metric: replayRunnerFn.metricThrottles({ period: Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
      },
    );
    replayRunnerThrottleAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const getCapsuleThrottleAlarm = new cw.Alarm(
      this,
      'GetCapsuleThrottleAlarm',
      {
        metric: getCapsuleFn.metricThrottles({ period: Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
      },
    );
    getCapsuleThrottleAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const queueAgeAlarm = new cw.Alarm(this, 'RerunQueueOldestMsgAlarm', {
      metric: rerunQueue.metricApproximateAgeOfOldestMessage({
        period: Duration.minutes(5),
      }),
      threshold: 600,
      evaluationPeriods: 1,
    });
    queueAgeAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const dlqDepthAlarm = new cw.Alarm(this, 'RerunDlqDepthAlarm', {
      metric: rerunDlq.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
    });
    dlqDepthAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    const lastGreenLookupErrorAlarm = new cw.Alarm(
      this,
      'LastGreenLookupErrorAlarm',
      {
        metric: lastGreenLookupFn.metricErrors({ period: Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
      },
    );
    lastGreenLookupErrorAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    // ❌ REMOVED: Attribution Engine and Causality Sweeper alarms

    const prCommenterErrorAlarm = new cw.Alarm(this, 'PrCommenterErrorAlarm', {
      metric: prCommenterFn.metricErrors({ period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
    });
    prCommenterErrorAlarm.addAlarmAction(new cwActions.SnsAction(alarmTopic));

    //
    // 17. Outputs
    //
    new CfnOutput(this, 'CapsuleBucketName', {
      value: capsuleBucket.bucketName,
    });
    new CfnOutput(this, 'CapsuleTableName', { value: capsuleTable.tableName });
    new CfnOutput(this, 'RerunQueueUrl', { value: rerunQueue.queueUrl });
    new CfnOutput(this, 'ReplayRepoUri', { value: replayRepo.repositoryUri });
    new CfnOutput(this, 'ReplayImageUri', { value: replayImage.imageUri });
    new CfnOutput(this, 'ReplayImageBuilderProjectName', {
      value: replayImageBuilderProject.projectName,
    });
    new CfnOutput(this, 'ApiBaseUrl', { value: httpApi.apiEndpoint });
    new CfnOutput(this, 'DashboardBucketName', {
      value: dashboardBucket.bucketName,
    });
    new CfnOutput(this, 'DashboardWebsiteUrl', {
      value: dashboardBucket.bucketWebsiteUrl,
    });
    new CfnOutput(this, 'DashboardCloudFrontUrl', {
      value: `https://${dashboardDistribution.domainName}`,
    });
    new CfnOutput(this, 'DashboardApiKeySecretArn', {
      value: dashboardApiKeySecret.secretArn,
    });
    new CfnOutput(this, 'GitHubAppIdSecretArn', {
      value: githubAppIdSecret.secretArn,
    });
    new CfnOutput(this, 'GitHubAppPrivateKeySecretArn', {
      value: githubAppPrivateKeySecret.secretArn,
    });
    new CfnOutput(this, 'DeployedRegion', { value: REGION });
  }
}