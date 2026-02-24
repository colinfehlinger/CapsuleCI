/**
 * Last Green Lookup Lambda
 *
 * Finds the most recent successful CI run on the base branch (main).
 * Updates the capsule with the green commit SHA for dual replay comparison.
 *
 * Part of CapsuleCI Causality V0.
 */

import crypto from 'crypto';
import https from 'https';
import { URL } from 'url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';

// -----------------------------------------------------------------------------
// Region & Clients
// -----------------------------------------------------------------------------

const REGION =
  process.env.REGION ||
  process.env.AWS_REGION ||
  process.env.AWS_DEFAULT_REGION ||
  'us-east-1';

const ddb = DynamoDBDocumentClient.from(
  new DynamoDBClient({ region: REGION }),
  {
    marshallOptions: {
      removeUndefinedValues: true,
      convertEmptyValues: false,
    },
  }
);

const secretsManager = new SecretsManagerClient({ region: REGION });

// -----------------------------------------------------------------------------
// Environment Variables
// -----------------------------------------------------------------------------

const CAPSULE_TABLE = process.env.CAPSULE_TABLE!;
const GITHUB_APP_ID_SECRET_ARN = process.env.GITHUB_APP_ID_SECRET_ARN || '';
const GITHUB_APP_PRIVATE_KEY_SECRET_ARN =
  process.env.GITHUB_APP_PRIVATE_KEY_SECRET_ARN || '';

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface LastGreenLookupEvent {
  capsuleId: string;
  owner: string;
  repo: string;
  branch: string; // "main"
  workflowId: number;           // ✅ add
  workflowName?: string;       // optional, for logs/debug only
  currentCommitSha: string;
  triggeredAt?: string;
}


interface LastGreenLookupResult {
  capsuleId: string;
  status: 'FOUND' | 'NOT_FOUND' | 'ERROR' | 'SKIPPED';
  lastGreenSha?: string;
  lastGreenRunId?: number;
  error?: string;
  elapsedMs: number;
}

// -----------------------------------------------------------------------------
// GitHub Auth (reuse patterns from webhook-handler.ts)
// -----------------------------------------------------------------------------

async function getSecretString(secretArn: string): Promise<string> {
  const resp = await secretsManager.send(
    new GetSecretValueCommand({ SecretId: secretArn })
  );
  if (!resp.SecretString) {
    throw new Error(`Missing SecretString for ${secretArn}`);
  }
  return resp.SecretString;
}

function base64url(input: Buffer | string): string {
  const b = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return b
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signJwtRS256(
  payload: Record<string, unknown>,
  privateKeyPem: string
): string {
  const header = { alg: 'RS256', typ: 'JWT' };
  const encHeader = base64url(JSON.stringify(header));
  const encPayload = base64url(JSON.stringify(payload));
  const toSign = `${encHeader}.${encPayload}`;

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(toSign);
  signer.end();
  const signature = signer.sign(privateKeyPem);

  return `${toSign}.${base64url(signature)}`;
}

function makeAppJwt(appId: string, privateKeyPem: string): string {
  const now = Math.floor(Date.now() / 1000);
  return signJwtRS256(
    {
      iat: now - 30,
      exp: now + 9 * 60,
      iss: appId,
    },
    privateKeyPem
  );
}

async function loadGitHubAppCreds(): Promise<{
  appId: string;
  privateKeyPem: string;
} | null> {
  if (!GITHUB_APP_ID_SECRET_ARN || !GITHUB_APP_PRIVATE_KEY_SECRET_ARN) {
    return null;
  }

  const [appIdRaw, privRaw] = await Promise.all([
    getSecretString(GITHUB_APP_ID_SECRET_ARN),
    getSecretString(GITHUB_APP_PRIVATE_KEY_SECRET_ARN),
  ]);

  let appId = appIdRaw.trim();
  try {
    const parsed = JSON.parse(appIdRaw);
    const candidate =
      (parsed as any).appId ??
      (parsed as any).APP_ID ??
      (parsed as any).githubAppId ??
      (parsed as any).id ??
      (parsed as any).key;
    if (typeof candidate === 'string' || typeof candidate === 'number') {
      appId = String(candidate).trim();
    }
  } catch {
    // raw string is fine
  }

  let privateKeyPem = privRaw;
  try {
    const parsed = JSON.parse(privRaw);
    const candidate =
      (parsed as any).privateKey ??
      (parsed as any).PRIVATE_KEY ??
      (parsed as any).pem ??
      (parsed as any).key;
    if (typeof candidate === 'string' && candidate.includes('BEGIN')) {
      privateKeyPem = candidate;
    }
  } catch {
    // raw string is fine
  }

  if (privateKeyPem.includes('\\n')) {
    privateKeyPem = privateKeyPem.replace(/\\n/g, '\n');
  }
  privateKeyPem = privateKeyPem.replace(/\r\n/g, '\n');

  if (!appId || !privateKeyPem.includes('BEGIN')) return null;
  return { appId, privateKeyPem };
}

// -----------------------------------------------------------------------------
// GitHub HTTP Request
// -----------------------------------------------------------------------------

async function ghRequest(
  url: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    maxBytes?: number;
  } = {}
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  const { method = 'GET', headers = {}, body, maxBytes = 1_000_000 } = opts;

  const u = new URL(url);

  const reqOpts: https.RequestOptions = {
    method,
    hostname: u.hostname,
    path: u.pathname + u.search,
    headers: {
      'User-Agent': 'CapsuleCI',
      ...headers,
    },
  };

  return await new Promise((resolve, reject) => {
    const req = https.request(reqOpts, (res) => {
      const status = res.statusCode || 0;
      const resHeaders = res.headers;

      const chunks: Buffer[] = [];
      let total = 0;

      res.on('data', (chunk) => {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += b.length;
        if (total > maxBytes) {
          req.destroy(new Error(`Response too large (> ${maxBytes} bytes)`));
          return;
        }
        chunks.push(b);
      });

      res.on('end', () => {
        resolve({
          status,
          headers: resHeaders,
          body: Buffer.concat(chunks),
        });
      });
    });

    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function getRepoInstallationId(params: {
  appId: string;
  privateKeyPem: string;
  owner: string;
  repo: string;
}): Promise<number | null> {
  const jwt = makeAppJwt(params.appId, params.privateKeyPem);

  const resp = await ghRequest(
    `https://api.github.com/repos/${params.owner}/${params.repo}/installation`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    }
  );

  if (resp.status === 404) return null;
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`Failed to get repo installation: HTTP ${resp.status}`);
  }

  const json = JSON.parse(resp.body.toString('utf8'));
  return typeof json?.id === 'number' ? json.id : null;
}

async function getInstallationToken(params: {
  appId: string;
  privateKeyPem: string;
  installationId: number;
}): Promise<string> {
  const jwt = makeAppJwt(params.appId, params.privateKeyPem);

  const resp = await ghRequest(
    `https://api.github.com/app/installations/${params.installationId}/access_tokens`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({}),
    }
  );

  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`Failed to create installation token: HTTP ${resp.status}`);
  }

  const json = JSON.parse(resp.body.toString('utf8'));
  if (typeof json?.token !== 'string' || json.token.length < 10) {
    throw new Error('Installation token missing from GitHub response');
  }
  return json.token;
}

async function getTokenForRepo(
  owner: string,
  repo: string
): Promise<string> {
  const creds = await loadGitHubAppCreds();
  if (!creds) {
    throw new Error('GitHub App credentials not configured');
  }

  const installationId = await getRepoInstallationId({
    appId: creds.appId,
    privateKeyPem: creds.privateKeyPem,
    owner,
    repo,
  });

  if (!installationId) {
    throw new Error(`No GitHub App installation found for ${owner}/${repo}`);
  }

  return getInstallationToken({
    appId: creds.appId,
    privateKeyPem: creds.privateKeyPem,
    installationId,
  });
}

// -----------------------------------------------------------------------------
// Core Logic: Pick Last Green SHA
// -----------------------------------------------------------------------------

interface WorkflowRun {
  id: number;
  conclusion: string | null;
  head_sha: string;
  created_at: string;
  html_url?: string;
}

/**
 * Pure function to select the last green SHA from a list of runs.
 * Easy to unit test without hitting GitHub.
 */
function pickLastGreenSha(
  runs: WorkflowRun[],
  currentCommitSha: string
): { sha: string; runId: number } | null {
  for (const run of runs) {
    // Only consider successful runs
    if (run.conclusion !== 'success') continue;
    
    // Don't select the current failing commit
    if (run.head_sha === currentCommitSha) continue;
    
    return {
      sha: run.head_sha,
      runId: run.id,
    };
  }
  return null;
}

/**
 * Fetch workflow runs from GitHub Actions API.
 * Uses repo-wide runs endpoint (Option B from the guide) for simplicity.
 */
async function fetchWorkflowRuns(params: {
  token: string;
  owner: string;
  repo: string;
  branch: string;
  workflowId: number;
}): Promise<WorkflowRun[]> {

  const { token, owner, repo, branch } = params;

  // Use repo-wide runs endpoint with branch filter
  // per_page=30 is sufficient - last green is usually near the top
  const url = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${params.workflowId}/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=30`;

  console.log(
    JSON.stringify({
      stage: 'last-green-lookup',
      event: 'fetchingRuns',
      owner,
      repo,
      branch,
      workflowId: params.workflowId,
      url,
    })
  );

  const resp = await ghRequest(url, {
    headers: {
      Authorization: `token ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });

  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(
      `GitHub API error: HTTP ${resp.status} - ${resp.body.toString('utf8').slice(0, 200)}`
    );
  }

  const json = JSON.parse(resp.body.toString('utf8'));
  const runs = Array.isArray(json?.workflow_runs) ? json.workflow_runs : [];

  console.log(
    JSON.stringify({
      stage: 'last-green-lookup',
      event: 'fetchedRuns',
      totalCount: json?.total_count ?? 0,
      returnedCount: runs.length,
    })
  );

  return runs.map((r: any) => ({
    id: r.id,
    conclusion: r.conclusion,
    head_sha: r.head_sha,
    created_at: r.created_at,
    html_url: r.html_url,
  }));
}

// -----------------------------------------------------------------------------
// DynamoDB Update Functions
// -----------------------------------------------------------------------------

async function updateCapsuleFound(
  capsuleId: string,
  sha: string,
  runId: number
): Promise<void> {
  const now = new Date().toISOString();

  await ddb.send(
    new UpdateCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
      UpdateExpression: `
        SET lastGreenSha = :sha,
            lastGreenRunId = :runId,
            lastGreenLookupStatus = :status,
            lastGreenLookupAt = :t,
            #status = :nextStatus,
            updatedAt = :t
      `,
      ExpressionAttributeNames: {
        '#status': 'status',
      },
      ExpressionAttributeValues: {
        ':sha': sha,
        ':runId': runId,
        ':status': 'FOUND',
        ':t': now,
        ':nextStatus': 'LAST_GREEN_FOUND',
      },
    })
  );
}

async function updateCapsuleNotFound(capsuleId: string): Promise<void> {
  const now = new Date().toISOString();

  await ddb.send(
    new UpdateCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
                  UpdateExpression: `
        SET lastGreenSha = :null,
            lastGreenLookupStatus = :status,
            lastGreenLookupAt = :t,
            #status = :nextStatus,
            updatedAt = :t
      `,

      ExpressionAttributeNames: {
        '#status': 'status',
      },
            ExpressionAttributeValues: {
        ':null': null,
        ':status': 'NOT_FOUND',
        ':t': now,
        ':nextStatus': 'LAST_GREEN_NOT_FOUND',
      },

    })
  );
}

async function updateCapsuleError(
  capsuleId: string,
  errorMessage: string
): Promise<void> {
  const now = new Date().toISOString();

  await ddb.send(
    new UpdateCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
            UpdateExpression: `
        SET lastGreenSha = :null,
            lastGreenLookupStatus = :status,
            lastGreenLookupAt = :t,
            lastGreenLookupError = :err,
            #status = :nextStatus,
            updatedAt = :t
      `,

      ExpressionAttributeNames: {
        '#status': 'status',
      },
            ExpressionAttributeValues: {
        ':null': null,
        ':status': 'ERROR',
        ':t': now,
        ':err': errorMessage.slice(0, 500), // Keep error message compact
        ':nextStatus': 'LAST_GREEN_ERROR',
      },

    })
  );
}

// -----------------------------------------------------------------------------
// Lambda Handler
// -----------------------------------------------------------------------------

export async function handler(
  event: LastGreenLookupEvent
): Promise<LastGreenLookupResult> {
  const startMs = Date.now();

  console.log(
    JSON.stringify({
      stage: 'last-green-lookup',
      event: 'invoked',
      payload: event,
    })
  );

  const {
  capsuleId,
  owner,
  repo,
  branch,
  workflowId,
  workflowName,
  currentCommitSha,
} = event;


  // Validate required fields
  if (!capsuleId || !owner || !repo || !currentCommitSha || !workflowId) {
    const error = 'Missing required fields: capsuleId, owner, repo, or currentCommitSha';
    console.error(
      JSON.stringify({
        stage: 'last-green-lookup',
        event: 'validationError',
        error,
      })
    );
    return {
      capsuleId: capsuleId || 'unknown',
      status: 'ERROR',
      error,
      elapsedMs: Date.now() - startMs,
    };
  }

  try {
    // -------------------------------------------------------------------------
    // Idempotency Check: Skip if already processed
    // -------------------------------------------------------------------------
    const existing = await ddb.send(
      new GetCommand({
        TableName: CAPSULE_TABLE,
        Key: { capsuleId },
        ProjectionExpression: 'lastGreenLookupStatus',
      })
    );

    const existingStatus = existing.Item?.lastGreenLookupStatus;
    if (existingStatus === 'FOUND' || existingStatus === 'FOUND_PARENT' || existingStatus === 'NOT_FOUND' || existingStatus === 'ERROR') {
      console.log(
        JSON.stringify({
          stage: 'last-green-lookup',
          event: 'skippedAlreadyProcessed',
          capsuleId,
          existingStatus,
        })
      );
      return {
        capsuleId,
        status: 'SKIPPED',
        elapsedMs: Date.now() - startMs,
      };
    }

    // -------------------------------------------------------------------------
    // Get GitHub Token
    // -------------------------------------------------------------------------
    const token = await getTokenForRepo(owner, repo);

    // -------------------------------------------------------------------------
    // Fetch Workflow Runs
    // -------------------------------------------------------------------------
    const runs = await fetchWorkflowRuns({
  token,
  owner,
  repo,
  branch: branch || 'main',
  workflowId,
});


    // -------------------------------------------------------------------------
    // Find Last Green SHA
    // -------------------------------------------------------------------------
    const result = pickLastGreenSha(runs, currentCommitSha);

    if (result) {
      // FOUND path
      await updateCapsuleFound(capsuleId, result.sha, result.runId);

      console.log(
        JSON.stringify({
          stage: 'last-green-lookup',
          event: 'complete',
          capsuleId,
          owner,
          repo,
          branch,
          status: 'FOUND',
          lastGreenSha: result.sha,
          lastGreenRunId: result.runId,
          elapsedMs: Date.now() - startMs,
        })
      );

      return {
        capsuleId,
        status: 'FOUND',
        lastGreenSha: result.sha,
        lastGreenRunId: result.runId,
        elapsedMs: Date.now() - startMs,
      };
    } else {
      // NOT_FOUND path
      await updateCapsuleNotFound(capsuleId);

      console.log(
        JSON.stringify({
          stage: 'last-green-lookup',
          event: 'complete',
          capsuleId,
          owner,
          repo,
          branch,
          status: 'NOT_FOUND',
          runsChecked: runs.length,
          elapsedMs: Date.now() - startMs,
        })
      );

      return {
        capsuleId,
        status: 'NOT_FOUND',
        elapsedMs: Date.now() - startMs,
      };
    }
  } catch (error: any) {
    // ERROR path
    const errorMessage = error?.message ?? String(error);

    console.error(
      JSON.stringify({
        stage: 'last-green-lookup',
        event: 'error',
        capsuleId,
        owner,
        repo,
        error: errorMessage,
        stack: error?.stack,
      })
    );

    // Try to update capsule with error (best effort)
    try {
      await updateCapsuleError(capsuleId, errorMessage);
    } catch (updateError: any) {
      console.error(
        JSON.stringify({
          stage: 'last-green-lookup',
          event: 'errorUpdateFailed',
          capsuleId,
          updateError: updateError?.message,
        })
      );
    }

    return {
      capsuleId,
      status: 'ERROR',
      error: errorMessage,
      elapsedMs: Date.now() - startMs,
    };
  }
}