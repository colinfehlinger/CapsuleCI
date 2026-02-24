// rerun-worker.ts - CLEANED (no causality code)
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';

const REGION = process.env.AWS_REGION || process.env.REGION || 'us-east-1';

const ddb = DynamoDBDocumentClient.from(
  new DynamoDBClient({ region: REGION }),
  {
    marshallOptions: {
      removeUndefinedValues: true,
      convertEmptyValues: false,
    },
  }
);
const lambdaClient = new LambdaClient({ region: REGION });

const CAPSULE_TABLE = process.env.CAPSULE_TABLE!;
const ENV_NAME = process.env.ENV_NAME || 'dev';

const REPLAY_RUNNER_FUNCTION_NAME =
  process.env.REPLAY_RUNNER_FUNCTION_NAME ||
  `capsuleci-replay-runner-${ENV_NAME}`;

function requireEnv(name: string, value: string | undefined) {
  if (!value) throw new Error(`Missing ${name} env var`);
  return value;
}

interface SqsRecord {
  messageId: string;
  body: string;
}

interface SqsEvent {
  Records: SqsRecord[];
}

interface SqsBatchResponse {
  batchItemFailures: Array<{ itemIdentifier: string }>;
}

function clampAttempts(attempts: unknown): number {
  const n = typeof attempts === 'number' ? attempts : Number(attempts);
  if (!Number.isFinite(n) || n <= 0) return 3;
  return Math.min(Math.floor(n), 10);
}

function isConditionalCheckFailed(err: any): boolean {
  return (
    err?.name === 'ConditionalCheckFailedException' ||
    err?.__type === 'ConditionalCheckFailedException'
  );
}

function tryCoerceLooseObjectToJson(text: string): string | null {
  const t = String(text || '').trim();
  if (!t.startsWith('{') || !t.endsWith('}')) return null;

  if (/"\s*:\s*/.test(t)) return null;

  let s = t.replace(/([{,]\s*)([A-Za-z0-9_]+)\s*:/g, '$1"$2":');

  s = s.replace(
    /:\s*([A-Za-z0-9_.:@\-]+)\s*(?=[,}])/g,
    (_m, v: string) => {
      const lower = v.toLowerCase();
      if (lower === 'true' || lower === 'false' || lower === 'null') return `:${lower}`;
      if (/^-?\d+(\.\d+)?$/.test(v)) return `:${v}`;
      return `:"${v}"`;
    },
  );

  return s;
}

function parseSqsBody(rawBody: unknown): any {
  let body: any = rawBody;

  if (typeof body === 'string') {
    const raw = body;

    try {
      body = JSON.parse(raw);
    } catch {
      const coerced = tryCoerceLooseObjectToJson(raw);
      if (coerced) {
        try {
          body = JSON.parse(coerced);
        } catch {
          const snippet = raw.slice(0, 500);
          throw new Error(
            `Failed to parse SQS record.body as JSON (even after coercion). Snippet=${snippet}`,
          );
        }
      } else {
        const snippet = raw.slice(0, 500);
        throw new Error(`Failed to JSON.parse SQS record.body. Snippet=${snippet}`);
      }
    }
  }

  if (body && typeof body === 'object' && typeof body.Message === 'string') {
    const msgRaw = body.Message;
    try {
      body = JSON.parse(msgRaw);
    } catch {
      const coerced = tryCoerceLooseObjectToJson(msgRaw);
      if (coerced) {
        try {
          body = JSON.parse(coerced);
        } catch {
          throw new Error(
            `Failed to parse SNS Message wrapper (even after coercion). MessageSnippet=${msgRaw.slice(
              0,
              500,
            )}`,
          );
        }
      } else {
        throw new Error(
          `Failed to JSON.parse SNS Message wrapper. MessageSnippet=${msgRaw.slice(
            0,
            500,
          )}`,
        );
      }
    }
  }

  return body;
}

export const handler = async (event: SqsEvent): Promise<SqsBatchResponse> => {
  requireEnv('CAPSULE_TABLE', CAPSULE_TABLE);
  requireEnv('REPLAY_RUNNER_FUNCTION_NAME', REPLAY_RUNNER_FUNCTION_NAME);

  console.log(
    JSON.stringify({
      stage: 'rerun-worker',
      event: 'invoked',
      records: event?.Records?.length ?? 0,
      env: ENV_NAME,
      replayRunner: REPLAY_RUNNER_FUNCTION_NAME,
      region: REGION,
    }),
  );

  const failures: Array<{ itemIdentifier: string }> = [];

  for (const record of event.Records ?? []) {
    try {
      const msg = parseSqsBody(record?.body);

      const capsuleId: string | undefined =
        msg?.capsuleId ?? msg?.detail?.capsuleId;
      const orgId: string | undefined = msg?.orgId ?? msg?.detail?.orgId;
      const repo: string | undefined = msg?.repo ?? msg?.detail?.repo;
      const attempts = clampAttempts(msg?.attempts ?? msg?.detail?.attempts ?? 3);

      if (!capsuleId || typeof capsuleId !== 'string') {
        console.error(
          JSON.stringify({
            stage: 'rerun-worker',
            event: 'badMessageMissingCapsuleId',
            messageId: record?.messageId,
            msgPreview: JSON.stringify(msg)?.slice(0, 2000),
            bodyPreview:
              typeof record?.body === 'string' ? record.body.slice(0, 500) : null,
          }),
        );
        failures.push({ itemIdentifier: record.messageId });
        continue;
      }

      console.log(
        JSON.stringify({
          stage: 'rerun-worker',
          event: 'start',
          capsuleId,
          orgId,
          repo,
          attempts,
          replayRunner: REPLAY_RUNNER_FUNCTION_NAME,
        }),
      );

      const existing = await ddb.send(
        new GetCommand({
          TableName: CAPSULE_TABLE,
          Key: { capsuleId },
          ConsistentRead: true,
        }),
      );

      if (!existing.Item) {
        console.error(
          JSON.stringify({
            stage: 'rerun-worker',
            event: 'capsuleNotFound',
            capsuleId,
            messageId: record?.messageId,
          }),
        );
        failures.push({ itemIdentifier: record.messageId });
        continue;
      }

      const capsule = existing.Item;

      console.log(
        JSON.stringify({
          stage: 'rerun-worker',
          event: 'processingCapsule',
          capsuleId,
          status: capsule.status,
        })
      );

      const nowIso = new Date().toISOString();
      let shouldInvoke = true;

      try {
        await ddb.send(
          new UpdateCommand({
            TableName: CAPSULE_TABLE,
            Key: { capsuleId },
            ConditionExpression:
              'attribute_not_exists(#status) OR #status <> :running',
            UpdateExpression: [
              'SET #rerunRequestedAt = :t, #rerunAttempts = :a, #lastRerunWorkerAt = :t, #status = :newStatus',
              'REMOVE #diffKey, #diffSummary, #failureClass, #isFlaky, #consistencyPercent, ' +
                '#replayAttempts, #replayLogKeys, #replayTaskArns, #replayStartedAt, #replayDoneAt, #replayFailedAt, ' +
                '#replayExitCodes, #replayError, #replayWaitSummary',
            ].join(' '),
            ExpressionAttributeNames: {
              '#status': 'status',
              '#rerunRequestedAt': 'rerunRequestedAt',
              '#rerunAttempts': 'rerunAttempts',
              '#lastRerunWorkerAt': 'lastRerunWorkerAt',

              '#diffKey': 'diffKey',
              '#diffSummary': 'diffSummary',
              '#failureClass': 'failureClass',
              '#isFlaky': 'isFlaky',
              '#consistencyPercent': 'consistencyPercent',

              '#replayAttempts': 'replayAttempts',
              '#replayLogKeys': 'replayLogKeys',
              '#replayTaskArns': 'replayTaskArns',
              '#replayStartedAt': 'replayStartedAt',
              '#replayDoneAt': 'replayDoneAt',
              '#replayFailedAt': 'replayFailedAt',
              '#replayExitCodes': 'replayExitCodes',
              '#replayError': 'replayError',
              '#replayWaitSummary': 'replayWaitSummary',
            },
            ExpressionAttributeValues: {
              ':t': nowIso,
              ':a': attempts,
              ':running': 'REPLAY_RUNNING',
              ':newStatus': 'NEW',
            },
          }),
        );
      } catch (err) {
        if (isConditionalCheckFailed(err)) {
          shouldInvoke = false;
          console.log(
            JSON.stringify({
              stage: 'rerun-worker',
              event: 'skipInvokeAlreadyRunning',
              capsuleId,
              error: (err as Error)?.message ?? String(err),
            }),
          );
        } else {
          throw err;
        }
      }

      if (!shouldInvoke) continue;

      await lambdaClient.send(
        new InvokeCommand({
          FunctionName: REPLAY_RUNNER_FUNCTION_NAME,
          InvocationType: 'Event',
          Payload: Buffer.from(JSON.stringify({ capsuleId, attempts })),
        }),
      );

      console.log(
        JSON.stringify({
          stage: 'rerun-worker',
          event: 'replayRunnerInvoked',
          capsuleId,
          functionName: REPLAY_RUNNER_FUNCTION_NAME,
          attempts,
        }),
      );
    } catch (err) {
      console.error(
        JSON.stringify({
          stage: 'rerun-worker',
          event: 'recordFailed',
          messageId: record?.messageId,
          error: (err as Error)?.message ?? String(err),
          stack: (err as Error)?.stack,
        }),
      );
      failures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures: failures };
};