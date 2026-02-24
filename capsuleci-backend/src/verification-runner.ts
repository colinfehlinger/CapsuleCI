/**
 * Verification Runner Lambda
 *
 * Runs 10 deterministic verification replays with patches applied.
 * This proves that the fix actually works before creating a PR.
 *
 * Critical: ALL 10 runs must pass (exit code 0) for verification to succeed.
 *
 * Flow:
 * 1. Fetch patches from S3
 * 2. Launch 10 parallel ECS replay tasks with patches applied
 * 3. Wait for all to complete
 * 4. Update capsule with results (10/10 = VERIFICATION_PASSED)
 */

import {
  S3Client,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  ECSClient,
  RunTaskCommand,
  DescribeTasksCommand,
} from '@aws-sdk/client-ecs';
import { Readable } from 'stream';

// Import types
import type { Patch } from './types';

// -----------------------------------------------------------------------------
// Region & Clients
// -----------------------------------------------------------------------------

const REGION = process.env.REGION || process.env.AWS_REGION || 'us-east-1';

const s3 = new S3Client({ region: REGION });

const ddb = DynamoDBDocumentClient.from(
  new DynamoDBClient({ region: REGION }),
  {
    marshallOptions: {
      removeUndefinedValues: true,
      convertEmptyValues: false,
    },
  }
);

const ecs = new ECSClient({ region: REGION });

// -----------------------------------------------------------------------------
// Environment Variables
// -----------------------------------------------------------------------------

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name} env var`);
  return v;
}

const CAPSULE_BUCKET = requireEnv('CAPSULE_BUCKET');
const CAPSULE_TABLE = requireEnv('CAPSULE_TABLE');
const ECS_CLUSTER = requireEnv('ECS_CLUSTER');
const TASK_DEFINITION = requireEnv('TASK_DEFINITION');
const TASK_SUBNET = requireEnv('TASK_SUBNET');
const TASK_SECURITY_GROUP = requireEnv('TASK_SECURITY_GROUP');

const VERIFICATION_RUNS = 10; // Must be exactly 10
const TASK_TIMEOUT_MS = 20 * 60 * 1000; // 20 minutes

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface VerificationRunnerEvent {
  capsuleId: string;
}

export interface VerificationResult {
  capsuleId: string;
  runs: number;
  passed: number;
  failed: number;
  status: 'VERIFICATION_PASSED' | 'VERIFICATION_FAILED';
  taskArns: string[];
}

interface ReplayTaskResult {
  taskArn: string;
  exitCode: number | null;
  success: boolean;
  error?: string;
}

// -----------------------------------------------------------------------------
// S3 Helpers
// -----------------------------------------------------------------------------

async function streamToString(stream: any): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as Readable) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

async function getS3Object(bucket: string, key: string): Promise<string> {
  const response = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: key })
  );
  if (!response.Body) {
    throw new Error(`Empty response body for ${key}`);
  }
  return await streamToString(response.Body);
}

// -----------------------------------------------------------------------------
// Main Handler
// -----------------------------------------------------------------------------

export async function handler(
  event: VerificationRunnerEvent
): Promise<VerificationResult> {
  console.log('Verification Runner invoked', { event });

  const { capsuleId } = event;

  try {
    // 1. Fetch capsule from DynamoDB
    const capsule = await getCapsule(capsuleId);
    console.log('Fetched capsule', {
      capsuleId,
      patchesKey: capsule.patchesKey,
    });

    if (!capsule.patchesKey) {
      throw new Error('Capsule missing patchesKey');
    }

    // 2. Fetch patches from S3
    const patchesJson = await getS3Object(CAPSULE_BUCKET, capsule.patchesKey);
    const patches: Patch[] = JSON.parse(patchesJson);
    console.log('Fetched patches', {
      count: patches.length,
      files: patches.map(p => p.file),
    });

    // 3. Update status to VERIFICATION_RUNNING
    await updateVerificationStatus(capsuleId, 'VERIFICATION_RUNNING', 0, 0);

    // 4. Launch 10 parallel verification tasks
    console.log('Launching 10 verification tasks', { capsuleId });
    const taskResults = await launchParallelVerification(
      capsuleId,
      patches,
      capsule
    );

    // 5. Count results
    const passed = taskResults.filter(r => r.success).length;
    const failed = taskResults.filter(r => !r.success).length;

    console.log('Verification complete', {
      capsuleId,
      passed,
      failed,
      total: VERIFICATION_RUNS,
    });

    // 6. Determine final status
    const finalStatus =
      passed === VERIFICATION_RUNS
        ? 'VERIFICATION_PASSED'
        : 'VERIFICATION_FAILED';

    // 7. Update capsule with results
    await updateVerificationStatus(
      capsuleId,
      finalStatus,
      VERIFICATION_RUNS,
      passed
    );

    return {
      capsuleId,
      runs: VERIFICATION_RUNS,
      passed,
      failed,
      status: finalStatus,
      taskArns: taskResults.map(r => r.taskArn),
    };
  } catch (error: any) {
    console.error('Verification failed', {
      capsuleId,
      error: error.message,
      stack: error.stack,
    });

    // Update capsule with error
    await updateVerificationError(capsuleId, error.message);

    throw error;
  }
}

// -----------------------------------------------------------------------------
// Parallel Verification
// -----------------------------------------------------------------------------

async function launchParallelVerification(
  capsuleId: string,
  patches: Patch[],
  capsule: any
): Promise<ReplayTaskResult[]> {
  // Launch all 10 tasks in parallel
  const launchPromises = Array.from({ length: VERIFICATION_RUNS }, (_, i) =>
    launchVerificationTask(capsuleId, patches, capsule, i + 1)
  );

  const taskArns = await Promise.all(launchPromises);

  console.log('All tasks launched', {
    capsuleId,
    taskArns,
  });

  // Wait for all tasks to complete
  const resultPromises = taskArns.map(taskArn =>
    waitForTaskCompletion(taskArn)
  );

  const results = await Promise.all(resultPromises);

  return results;
}

/**
 * Launch a single verification task
 */
async function launchVerificationTask(
  capsuleId: string,
  patches: Patch[],
  capsule: any,
  attemptNumber: number
): Promise<string> {
  console.log('Launching verification task', {
    capsuleId,
    attemptNumber,
  });

  // Convert patches to base64 for environment variable
  const patchesBase64 = Buffer.from(JSON.stringify(patches)).toString('base64');

  // Launch ECS task
  const response = await ecs.send(
    new RunTaskCommand({
      cluster: ECS_CLUSTER,
      taskDefinition: TASK_DEFINITION,
      launchType: 'FARGATE',
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: [TASK_SUBNET],
          securityGroups: [TASK_SECURITY_GROUP],
          assignPublicIp: 'ENABLED',
        },
      },
      overrides: {
        containerOverrides: [
          {
            name: 'ReplayContainer',
            environment: [
              { name: 'CAPSULE_ID', value: capsuleId },
              { name: 'COMMIT_SHA', value: capsule.headSha || capsule.commitSha || '' },
              { name: 'GIT_REPO_URL', value: capsule.repoHttpUrl || '' },
              { name: 'FAILING_COMMAND', value: capsule.failingCommand || '' },
              { name: 'PATCHES_BASE64', value: patchesBase64 },
              { name: 'VERIFICATION_RUN', value: attemptNumber.toString() },
              { name: 'MODE', value: 'VERIFICATION' },
              { name: 'PATCHED_FILES', value: patches.map(p => p.file).join(',') },
            ],
          },
        ],
      },
    })
  );

  if (!response.tasks || response.tasks.length === 0) {
    throw new Error('Failed to launch ECS task');
  }

  const taskArn = response.tasks[0].taskArn!;
  console.log('Task launched', {
    capsuleId,
    attemptNumber,
    taskArn,
  });

  return taskArn;
}

/**
 * Wait for a task to complete and return its result
 */
async function waitForTaskCompletion(
  taskArn: string
): Promise<ReplayTaskResult> {
  const startTime = Date.now();
  const pollInterval = 5000; // 5 seconds

  while (true) {
    // Check timeout
    if (Date.now() - startTime > TASK_TIMEOUT_MS) {
      console.error('Task timeout', { taskArn });
      return {
        taskArn,
        exitCode: null,
        success: false,
        error: 'Task timed out after 20 minutes',
      };
    }

    // Describe task
    const response = await ecs.send(
      new DescribeTasksCommand({
        cluster: ECS_CLUSTER,
        tasks: [taskArn],
      })
    );

    if (!response.tasks || response.tasks.length === 0) {
      console.error('Task not found', { taskArn });
      return {
        taskArn,
        exitCode: null,
        success: false,
        error: 'Task not found',
      };
    }

    const task = response.tasks[0];
    const lastStatus = task.lastStatus;

    console.log('Task status', {
      taskArn,
      lastStatus,
      elapsed: Date.now() - startTime,
    });

    // Check if task completed
    if (lastStatus === 'STOPPED') {
      // Get exit code from first container
      const container = task.containers?.[0];
      const exitCode = container?.exitCode ?? null;

      console.log('Task completed', {
        taskArn,
        exitCode,
        stopReason: task.stoppedReason,
      });

      return {
        taskArn,
        exitCode,
        success: exitCode === 0,
        error: exitCode !== 0 ? task.stoppedReason : undefined,
      };
    }

    // Wait before next poll
    await sleep(pollInterval);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// -----------------------------------------------------------------------------
// DynamoDB Helpers
// -----------------------------------------------------------------------------

async function getCapsule(capsuleId: string): Promise<any> {
  const result = await ddb.send(
    new GetCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
    })
  );

  if (!result.Item) {
    throw new Error(`Capsule not found: ${capsuleId}`);
  }

  return result.Item;
}

async function updateVerificationStatus(
  capsuleId: string,
  status: string,
  runs: number,
  passed: number
): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
      UpdateExpression:
        'SET #status = :status, #verificationRuns = :runs, #verificationPassed = :passed, #updatedAt = :updatedAt',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#verificationRuns': 'verificationRuns',
        '#verificationPassed': 'verificationPassed',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':status': status,
        ':runs': runs,
        ':passed': passed,
        ':updatedAt': new Date().toISOString(),
      },
    })
  );

  console.log('Updated verification status', {
    capsuleId,
    status,
    runs,
    passed,
  });
}

async function updateVerificationError(
  capsuleId: string,
  errorMessage: string
): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
      UpdateExpression:
        'SET #status = :status, #error = :error, #updatedAt = :updatedAt',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#error': 'verificationError',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':status': 'VERIFICATION_FAILED',
        ':error': errorMessage,
        ':updatedAt': new Date().toISOString(),
      },
    })
  );
}