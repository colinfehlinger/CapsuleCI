import {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
} from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';
import * as crypto from 'crypto';

// ✅ REGION consistency (helps local runs too)
const REGION =
  process.env.AWS_REGION ||
  process.env.AWS_DEFAULT_REGION ||
  process.env.REGION ||
  'us-east-1';

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v || v.trim().length === 0) throw new Error(`Missing ${name} env var`);
  return v;
}

// ✅ DynamoDB Doc client with safe marshalling behavior
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), {
  marshallOptions: {
    removeUndefinedValues: true,
    convertEmptyValues: false,
  },
});

const secrets = new SecretsManagerClient({ region: REGION });

const CAPSULE_TABLE = requireEnv('CAPSULE_TABLE');

const DASHBOARD_API_KEY_SECRET_ARN =
  process.env.DASHBOARD_API_KEY_SECRET_ARN || '';

// Optional: lock CORS in prod if you want
const ALLOWED_ORIGINS = (process.env.DASHBOARD_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

let cachedDashboardKey: string | null = null;

function extractDashboardKey(rawSecret: string): string {
  const raw = (rawSecret ?? '').trim();
  if (!raw) return '';

  try {
    const parsed = JSON.parse(raw);

    if (parsed && typeof parsed === 'object') {
      const candidates = [
        (parsed as any).key,
        (parsed as any).apiKey,
        (parsed as any).value,
      ];

      for (const c of candidates) {
        if (typeof c === 'string' && c.trim()) return c.trim();
      }
    }

    return raw;
  } catch {
    return raw;
  }
}

async function getDashboardKey(): Promise<string> {
  if (!DASHBOARD_API_KEY_SECRET_ARN) return '';
  if (cachedDashboardKey != null) return cachedDashboardKey;

  const resp = await secrets.send(
    new GetSecretValueCommand({ SecretId: DASHBOARD_API_KEY_SECRET_ARN }),
  );

  const raw = resp.SecretString ?? '';
  const key = extractDashboardKey(raw);

  cachedDashboardKey = (key ?? '').trim();
  return cachedDashboardKey;
}

function getHeader(
  headers: Record<string, string | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a || '', 'utf8');
  const bb = Buffer.from(b || '', 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

async function isAuthorized(headers?: Record<string, string | undefined>) {
  const expected = (await getDashboardKey()).trim();
  if (!expected) return true; // dev mode / auth disabled

  const key =
    getHeader(headers, 'x-capsule-api-key') ?? getHeader(headers, 'x-api-key');

  const provided = (key ?? '').trim();
  if (!provided) return false;

  return constantTimeEqual(provided, expected);
}

function resolveCorsOrigin(origin?: string) {
  if (!origin) return '*';
  if (ALLOWED_ORIGINS.length === 0) return origin; // dev/permissive mode
  return ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
}

function corsHeaders(origin?: string) {
  const allowOrigin = resolveCorsOrigin(origin);
  return {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': allowOrigin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET,OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type,Authorization,X-Api-Key,X-Capsule-Api-Key,x-api-key,x-capsule-api-key',
  };
}

export const handler = async (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> => {
  const origin =
    getHeader(event.headers, 'origin') ?? getHeader(event.headers, 'Origin');

  // Preflight
  if (
    event?.requestContext?.http?.method === 'OPTIONS' ||
    event?.routeKey?.startsWith('OPTIONS')
  ) {
    return { statusCode: 204, headers: corsHeaders(origin), body: '' };
  }

  const requestId = event?.requestContext?.requestId ?? 'unknown';
  const capsuleId = event.pathParameters?.id;

  if (!(await isAuthorized(event.headers))) {
    console.warn(
      JSON.stringify({
        stage: 'get-capsule',
        event: 'unauthorized',
        requestId,
        capsuleId,
        headerKeys: Object.keys(event.headers || {}),
      }),
    );
    return {
      statusCode: 401,
      body: JSON.stringify({ error: 'Unauthorized' }),
      headers: corsHeaders(origin),
    };
  }

  try {
    if (!capsuleId) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Missing capsule id' }),
        headers: corsHeaders(origin),
      };
    }

    // ✅ Include fields the dashboard + causality attribution needs.
    // Keep explicit projection so list/detail views don't show "-" just because API omitted fields.
    const projection = [
      'capsuleId',
      '#repo',
      '#status',
      'failureClass',
      'orgId',
      'orgProject',
      'createdAt',
      'updatedAt',

      // --- repo / run context (helpful for dashboard headers) ---
      'env',
      'eventType',
      'workflowName',
      'workflowId',
      'branch',
      'commitSha',
      'githubRunId',
      'githubJobId',
      'githubDeliveryId',

      // --- original failure inputs ---
      'originalLogKey',
      'failingCommand',
      'failingCommandAttempts',
      'failingCommandInferredAt',
      'scriptKey',
      'capsuleKey',
      'repoHttpUrl',

      // --- legacy diff (single stream) ---
      'diffKey',
      'diffSummary',
      'diffPending',
      'diffInProgress',
      'diffDoneAt',
      'diffLastTriedAt',

      // --- legacy replay lifecycle + debugging ---
      'replayRequestedAttempts',
      'replayAttempts',
      'replayLogKeys',
      'replayTaskArns',
      'replayExitCodes',
      'replayLaunchErrors',
      'replayWaitSummary',
      'replayStartedAt',
      'replayDoneAt',
      'replayFailedAt',
      'replayError',
      'lastReplaySweepAt',

      // --- classification outputs ---
      'consistencyPercent',
      'isFlaky',
      'replayTerminalStatus', // safe if absent

      // --- Causality V0 / last-green + dual replay ---
      'causalityMode',
      'causalityStartedAt',
      'dualReplayStartedAt',
      'lastGreenLookupStatus',
      'lastGreenFoundAt',
      'lastGreenSha',

      // Dual replay fields (your schema is flat head*/green* on the capsule item)
      'headReplayStatus',
      'headReplayStartedAt',
      'headReplayAttempts',
      'headReplayExitCodes',
      'headReplayLogKey',
      'headReplayLogKeys',
      'headReplayPassed',
      'headReplayTaskArns',

      'greenReplayStatus',
      'greenReplayStartedAt',
      'greenReplayAttempts',
      'greenReplayExitCodes',
      'greenReplayLogKey',
      'greenReplayLogKeys',
      'greenReplayPassed',
      'greenReplayTaskArns',

      // --- Attribution / verdict ---
      'attributionStatus',
      'attributionConfidence',
      'attributionReason',
      'attributionDetails',
      'attributionTimestamp',
      'failureType', // safe if absent
      'attributionVerdict', // safe if absent

      // --- Drift Fixer ---
      'driftClassification',
      'driftType',
      'driftConfidence',
      'driftReason',
      'changeMapKey',
      'patchesKey',
      'patchCount',
      'verificationPassed',
      'verificationRuns',
      'verificationStartedAt',
      'verificationCompletedAt',
      'verificationError',
      'fixPrNumber',
      'fixPrUrl',
      'fixPrCreatedAt',
      'fixPrError',
      'headSha',
      'statusMessage',
    ].join(', ');

    const resp = await ddb.send(
      new GetCommand({
        TableName: CAPSULE_TABLE,
        Key: { capsuleId },
        ProjectionExpression: projection,
        ExpressionAttributeNames: {
          '#repo': 'repo',
          '#status': 'status',
        },
        // ✅ helps when UI refreshes right after update/sweeper runs
        ConsistentRead: true,
      }),
    );

    if (!resp.Item) {
      return {
        statusCode: 404,
        body: JSON.stringify({ error: 'Capsule not found' }),
        headers: corsHeaders(origin),
      };
    }

    return {
      statusCode: 200,
      body: JSON.stringify(resp.Item),
      headers: corsHeaders(origin),
    };
  } catch (err: any) {
    console.error(
      JSON.stringify({
        stage: 'get-capsule',
        event: 'error',
        requestId,
        capsuleId,
        error: err?.message ?? 'Internal error',
        stack: err?.stack,
      }),
    );

    return {
      statusCode: 500,
      body: JSON.stringify({ error: err?.message || 'Internal error' }),
      headers: corsHeaders(origin),
    };
  }
};
