/**
 * GET /capsules/{id}/s3-content?type=patches|changemap
 *
 * Fetches patches.json or changemap.json from S3 for the given capsule.
 * The S3 key is read from DynamoDB (patchesKey or changeMapKey fields) so
 * the caller never needs to know the internal bucket layout.
 */

import {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
} from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';
import { Readable } from 'stream';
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

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), {
  marshallOptions: { removeUndefinedValues: true, convertEmptyValues: false },
});
const s3 = new S3Client({ region: REGION });
const secrets = new SecretsManagerClient({ region: REGION });

const CAPSULE_TABLE = requireEnv('CAPSULE_TABLE');
const CAPSULE_BUCKET = requireEnv('CAPSULE_BUCKET');
const DASHBOARD_API_KEY_SECRET_ARN = process.env.DASHBOARD_API_KEY_SECRET_ARN || '';

let cachedDashboardKey: string | null = null;

function extractDashboardKey(rawSecret: string): string {
  const raw = (rawSecret ?? '').trim();
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      for (const c of [parsed.key, parsed.apiKey, parsed.value]) {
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
  cachedDashboardKey = extractDashboardKey(resp.SecretString ?? '').trim();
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
  if (!expected) return true;
  const key =
    getHeader(headers, 'x-capsule-api-key') ?? getHeader(headers, 'x-api-key');
  const provided = (key ?? '').trim();
  if (!provided) return false;
  return constantTimeEqual(provided, expected);
}

const ALLOWED_ORIGINS = (process.env.DASHBOARD_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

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

async function streamToString(stream: any): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as Readable) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

export const handler = async (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> => {
  const origin =
    getHeader(event.headers, 'origin') ?? getHeader(event.headers, 'Origin');

  if (
    event?.requestContext?.http?.method === 'OPTIONS' ||
    event?.routeKey?.startsWith('OPTIONS')
  ) {
    return { statusCode: 204, headers: corsHeaders(origin), body: '' };
  }

  const requestId = event?.requestContext?.requestId ?? 'unknown';
  const capsuleId = event.pathParameters?.id;
  const contentType = (event.queryStringParameters?.type ?? '').toLowerCase();

  if (!(await isAuthorized(event.headers))) {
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

    if (contentType !== 'patches' && contentType !== 'changemap') {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'type must be "patches" or "changemap"' }),
        headers: corsHeaders(origin),
      };
    }

    // Fetch capsule to get S3 key
    const capsuleResp = await ddb.send(
      new GetCommand({
        TableName: CAPSULE_TABLE,
        Key: { capsuleId },
        ProjectionExpression: 'capsuleId, patchesKey, changeMapKey',
        ConsistentRead: true,
      }),
    );

    if (!capsuleResp.Item) {
      return {
        statusCode: 404,
        body: JSON.stringify({ error: 'Capsule not found' }),
        headers: corsHeaders(origin),
      };
    }

    const s3Key: string | undefined =
      contentType === 'patches'
        ? capsuleResp.Item.patchesKey
        : capsuleResp.Item.changeMapKey;

    if (!s3Key) {
      return {
        statusCode: 404,
        body: JSON.stringify({
          error: `No ${contentType} available for this capsule`,
        }),
        headers: corsHeaders(origin),
      };
    }

    const s3Resp = await s3.send(
      new GetObjectCommand({ Bucket: CAPSULE_BUCKET, Key: s3Key }),
    );

    if (!s3Resp.Body) {
      return {
        statusCode: 404,
        body: JSON.stringify({ error: `S3 object empty: ${s3Key}` }),
        headers: corsHeaders(origin),
      };
    }

    const content = await streamToString(s3Resp.Body);

    // Return parsed JSON (not a string) so the dashboard can use it directly
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      parsed = content;
    }

    return {
      statusCode: 200,
      body: JSON.stringify({ capsuleId, type: contentType, key: s3Key, data: parsed }),
      headers: corsHeaders(origin),
    };
  } catch (err: any) {
    console.error(
      JSON.stringify({
        stage: 'get-s3-content',
        event: 'error',
        requestId,
        capsuleId,
        contentType,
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
