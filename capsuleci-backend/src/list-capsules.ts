import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';
import * as crypto from 'crypto';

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

// ✅ safer marshalling (prevents undefined from leaking into writes elsewhere)
// (Scan is read-only, but keep it consistent with other lambdas)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), {
  marshallOptions: {
    removeUndefinedValues: true,
    convertEmptyValues: false,
  },
});

const secrets = new SecretsManagerClient({ region: REGION });

const CAPSULE_TABLE = requireEnv('CAPSULE_TABLE');
const ENV_NAME = process.env.ENV_NAME || 'dev';

const DASHBOARD_API_KEY_SECRET_ARN =
  process.env.DASHBOARD_API_KEY_SECRET_ARN || '';

const ALLOWED_ORIGINS = (process.env.DASHBOARD_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// ✅ safety cap on scan work per request
const MAX_EVALUATED_PER_REQUEST_RAW = Number(
  process.env.MAX_EVALUATED_PER_LIST_REQUEST || '5000',
);
const MAX_EVALUATED_PER_REQUEST =
  Number.isFinite(MAX_EVALUATED_PER_REQUEST_RAW) &&
  MAX_EVALUATED_PER_REQUEST_RAW > 0
    ? Math.min(Math.floor(MAX_EVALUATED_PER_REQUEST_RAW), 200_000)
    : 5000;

interface HttpEvent {
  queryStringParameters?: { limit?: string };
  headers?: { [key: string]: string | undefined };
  requestContext?: any;
  routeKey?: string;
}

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
  headers: { [key: string]: string | undefined } | undefined,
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

async function isAuthorized(headers?: { [key: string]: string | undefined }) {
  const expected = (await getDashboardKey()).trim();
  if (!expected) return true;

  const providedRaw =
    getHeader(headers, 'x-capsule-api-key') ?? getHeader(headers, 'x-api-key');

  const provided = (providedRaw ?? '').trim();
  if (!provided) return false;

  return constantTimeEqual(provided, expected);
}

function resolveCorsOrigin(origin?: string) {
  if (!origin) return '*';
  if (ALLOWED_ORIGINS.length === 0) return origin;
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

function isoToMs(v: any): number {
  if (typeof v !== 'string') return 0;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : 0;
}

export const handler = async (event: HttpEvent) => {
  const method =
    event?.requestContext?.http?.method ??
    (event?.routeKey?.startsWith('OPTIONS') ? 'OPTIONS' : undefined);

  const origin =
    getHeader(event.headers, 'origin') ?? getHeader(event.headers, 'Origin');

  if (method === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders(origin), body: '' };
  }

  if (method && method !== 'GET') {
    return {
      statusCode: 405,
      headers: corsHeaders(origin),
      body: JSON.stringify({ error: 'Method not allowed' }),
    };
  }

  if (!(await isAuthorized(event.headers))) {
    const provided =
      getHeader(event.headers, 'x-capsule-api-key') ??
      getHeader(event.headers, 'x-api-key');

    console.warn(
      JSON.stringify({
        stage: 'list-capsules',
        event: 'unauthorized',
        env: ENV_NAME,
        providedKeyLen: (provided ?? '').trim().length,
        host: getHeader(event.headers, 'host'),
        via: getHeader(event.headers, 'via'),
        cfId: getHeader(event.headers, 'x-amz-cf-id'),
        headerKeys: Object.keys(event.headers || {}),
      }),
    );

    return {
      statusCode: 401,
      headers: corsHeaders(origin),
      body: JSON.stringify({ error: 'Unauthorized' }),
    };
  }

  const limitRaw = event.queryStringParameters?.limit;
  let limit = 50;

  try {
    if (limitRaw) {
      const parsed = parseInt(limitRaw, 10);
      if (!Number.isNaN(parsed) && parsed > 0 && parsed <= 200) {
        limit = parsed;
      }
    }

    // ✅ List endpoint should stay light — details endpoint can return full attributionDetails blob.
    const projection = [
      'capsuleId',
      '#repo',
      '#status',
      'failureClass',
      'orgId',
      'orgProject',
      'createdAt',
      'updatedAt',

      // --- legacy replay+diff ---
      'replayAttempts',
      'consistencyPercent',
      'isFlaky',
      'diffSummary',
      'diffKey',
      'diffPending',
      'diffInProgress',
      'replayWaitSummary',
      'replayError',
      'replayTerminalStatus',

      // --- Causality V0 / dual replay ---
      'causalityMode',
      'branch',
      'prNumber',
      'commitSha',
      'workflowId',
      'lastGreenSha',
      'lastGreenLookupStatus',
      'lastGreenFoundAt',
      'dualReplayStartedAt',
      'headReplayStatus',
      'headReplayStartedAt',
      'headReplayAttempts',
      'headReplayExitCodes',
      'headReplayLogKey',
      'headReplayLogKeys',
      'headReplayPassed',
      'greenReplayStatus',
      'greenReplayStartedAt',
      'greenReplayAttempts',
      'greenReplayExitCodes',
      'greenReplayLogKey',
      'greenReplayLogKeys',
      'greenReplayPassed',

      // --- Attribution / verdict ---
      'attributionStatus',
      'attributionConfidence',
      'attributionReason',
      'attributionTimestamp',
      'attributionVerdict', // safe if absent
      'failureType', // safe if absent (your UI uses "Failure Type")
    ].join(', ');

    const filter = '#env = :env';

    const collected: any[] = [];
    let lastEvaluatedKey: Record<string, any> | undefined = undefined;
    let evaluatedTotal = 0;

    while (
      collected.length < limit &&
      evaluatedTotal < MAX_EVALUATED_PER_REQUEST
    ) {
      const resp = await ddb.send(
        new ScanCommand({
          TableName: CAPSULE_TABLE,
          ExclusiveStartKey: lastEvaluatedKey,

          // Limit is evaluated items, not returned items
          Limit: 200,

          ProjectionExpression: projection,
          FilterExpression: filter,
          ExpressionAttributeNames: {
            '#env': 'env',
            '#repo': 'repo',
            '#status': 'status',
          },
          ExpressionAttributeValues: {
            ':env': ENV_NAME,
          },
        }),
      );

      evaluatedTotal += resp.ScannedCount ?? 0;

      const items = resp.Items ?? [];
      for (const item of items) {
        collected.push(item);
        if (collected.length >= limit) break;
      }

      lastEvaluatedKey = resp.LastEvaluatedKey as any;
      if (!lastEvaluatedKey) break;
    }

    // ✅ newest-first (prefer updatedAt, fallback to createdAt)
    const sorted = collected.sort((a, b) => {
      const aMs = isoToMs((a as any).updatedAt) || isoToMs((a as any).createdAt);
      const bMs = isoToMs((b as any).updatedAt) || isoToMs((b as any).createdAt);
      return bMs - aMs;
    });

    // ✅ log scan pressure so you notice when you’re bumping into the cap
    console.log(
      JSON.stringify({
        stage: 'list-capsules',
        event: 'scanComplete',
        env: ENV_NAME,
        requestedLimit: limit,
        returned: sorted.length,
        evaluatedTotal,
        maxEvaluatedPerRequest: MAX_EVALUATED_PER_REQUEST,
        hitCap: evaluatedTotal >= MAX_EVALUATED_PER_REQUEST,
        hasMore: !!lastEvaluatedKey,
      }),
    );

    return {
      statusCode: 200,
      headers: corsHeaders(origin),
      body: JSON.stringify(sorted),
    };
  } catch (err: any) {
    console.error(
      JSON.stringify({
        stage: 'list-capsules',
        event: 'error',
        requestedLimit: limitRaw,
        effectiveLimit: limit,
        error: err?.message ?? 'Unknown error',
        stack: err?.stack,
      }),
    );

    return {
      statusCode: 500,
      headers: corsHeaders(origin),
      body: JSON.stringify({ error: err?.message ?? 'Unknown error' }),
    };
  }
};
