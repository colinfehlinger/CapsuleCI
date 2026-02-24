// replay-runner.ts
import {
  ECSClient,
  RunTaskCommand,
  RunTaskCommandOutput,
} from "@aws-sdk/client-ecs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import * as crypto from "crypto";
import * as yaml from 'js-yaml';
import https from 'https';
import { URL } from 'url';

/**
 * ✅ FIX: make SDK region deterministic (same pattern as your sweepers)
 * This prevents accidental "default region" drift.
 */
const REGION =
  process.env.AWS_REGION ||
  process.env.AWS_DEFAULT_REGION ||
  process.env.REGION ||
  "us-east-1";

const ecs = new ECSClient({ region: REGION });
const ddb = DynamoDBDocumentClient.from(
  new DynamoDBClient({ region: REGION }),
  {
    marshallOptions: {
      removeUndefinedValues: true,
      convertEmptyValues: false,
    },
  }
);

/* -------------------------
 * Required env vars (validate once, freeze types)
 * ------------------------- */

const CLUSTER_NAME_RAW = process.env.CLUSTER_NAME;
if (!CLUSTER_NAME_RAW) throw new Error("Missing CLUSTER_NAME env var");
const CLUSTER_NAME: string = CLUSTER_NAME_RAW;

const TASK_DEFINITION_RAW =
  process.env.REPLAY_TASK_DEFINITION ||
  process.env.TASK_DEFINITION_ARN ||
  process.env.TASK_DEFINITION;

if (!TASK_DEFINITION_RAW) {
  throw new Error(
    "Missing REPLAY_TASK_DEFINITION (or TASK_DEFINITION_ARN/TASK_DEFINITION) env var",
  );
}
const TASK_DEFINITION: string = TASK_DEFINITION_RAW;

const SUBNET_IDS: string[] =
  process.env.SUBNET_IDS?.split(",")
    .map((s) => s.trim())
    .filter(Boolean) ?? [];
if (SUBNET_IDS.length === 0) {
  throw new Error("Missing or empty SUBNET_IDS env var");
}

const TASK_SECURITY_GROUP_ID_RAW = process.env.TASK_SECURITY_GROUP_ID;
if (!TASK_SECURITY_GROUP_ID_RAW) {
  throw new Error("Missing TASK_SECURITY_GROUP_ID env var");
}
const TASK_SECURITY_GROUP_ID: string = TASK_SECURITY_GROUP_ID_RAW;

const CAPSULE_TABLE_RAW = process.env.CAPSULE_TABLE;
if (!CAPSULE_TABLE_RAW) throw new Error("Missing CAPSULE_TABLE env var");
const CAPSULE_TABLE: string = CAPSULE_TABLE_RAW;

const CAPSULE_BUCKET_RAW = process.env.CAPSULE_BUCKET;
if (!CAPSULE_BUCKET_RAW) throw new Error("Missing CAPSULE_BUCKET env var");
const CAPSULE_BUCKET: string = CAPSULE_BUCKET_RAW;

/* -------------------------
 * Optional env vars
 * ------------------------- */

let LOGS_REPLAYS_PREFIX = process.env.LOGS_REPLAYS_PREFIX || "logs/replays/";
if (!LOGS_REPLAYS_PREFIX.endsWith("/")) LOGS_REPLAYS_PREFIX += "/";

const ENV_NAME = process.env.ENV_NAME || "dev";
const REPLAY_REPO_URI = process.env.REPLAY_REPO_URI || "";

/**
 * Option B: public subnets + assignPublicIp ENABLED.
 */
const ASSIGN_PUBLIC_IP: "ENABLED" | "DISABLED" =
  (process.env.ASSIGN_PUBLIC_IP || "ENABLED").toUpperCase() === "DISABLED"
    ? "DISABLED"
    : "ENABLED";


/**
 * Make HTTPS request to GitHub API
 */
async function ghRequest(
  url: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    maxBytes?: number;
  } = {},
): Promise<{
  status: number;
  body: Buffer;
}> {
  const {
    method = 'GET',
    headers = {},
    body,
    maxBytes = 500_000,
  } = opts;

  const u = new URL(url);

  const reqOpts: https.RequestOptions = {
    method,
    hostname: u.hostname,
    path: u.pathname + u.search,
    headers: {
      'User-Agent': 'CapsuleCI-ReplayRunner',
      ...headers,
    },
  };

  return await new Promise((resolve, reject) => {
    const req = https.request(reqOpts, (res) => {
      const status = res.statusCode || 0;
      const chunks: Buffer[] = [];
      let total = 0;

      res.on('data', (chunk) => {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += b.length;
        if (total > maxBytes) {
          req.destroy(new Error(`Response too large`));
          return;
        }
        chunks.push(b);
      });

      res.on('end', () => {
        resolve({ status, body: Buffer.concat(chunks) });
      });
    });

    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Extract environment variables from workflow YAML for a specific commit
 */
async function extractEnvFromWorkflowYamlForCommit(params: {
  owner: string;
  repo: string;
  token: string | undefined;
  commitSha: string;
  workflowPath: string;
  jobName?: string;
}): Promise<Record<string, string>> {
  const { owner, repo, token, commitSha, workflowPath, jobName } = params;

  if (!token) {
    console.log(
      JSON.stringify({
        stage: 'replay-runner',
        event: 'skipEnvExtractionNoToken',
        commitSha,
      })
    );
    return {};
  }

  console.log(
    JSON.stringify({
      stage: 'replay-runner',
      event: 'fetchingWorkflowYamlForCommit',
      owner,
      repo,
      commitSha,
      workflowPath,
    })
  );

  try {
    const resp = await ghRequest(
      `https://api.github.com/repos/${owner}/${repo}/contents/${workflowPath}?ref=${commitSha}`,
      {
        method: 'GET',
        headers: {
          Authorization: `token ${token}`,
          Accept: 'application/vnd.github.raw+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      }
    );

    if (resp.status < 200 || resp.status >= 300) {
      console.warn(
        JSON.stringify({
          stage: 'replay-runner',
          event: 'fetchWorkflowYamlForCommitFailed',
          status: resp.status,
          commitSha,
        })
      );
      return {};
    }

    const yamlContent = resp.body.toString('utf8');
    const workflow = yaml.load(yamlContent) as any;

    const env: Record<string, string> = {};

    if (workflow.env && typeof workflow.env === 'object') {
      for (const [key, value] of Object.entries(workflow.env)) {
        if (typeof value === 'string' || typeof value === 'number') {
          env[key] = String(value);
        }
      }
    }

    if (jobName && workflow.jobs && workflow.jobs[jobName]) {
      const job = workflow.jobs[jobName];
      if (job.env && typeof job.env === 'object') {
        for (const [key, value] of Object.entries(job.env)) {
          if (typeof value === 'string' || typeof value === 'number') {
            env[key] = String(value);
          }
        }
      }
    }

    console.log(
      JSON.stringify({
        stage: 'replay-runner',
        event: 'extractedEnvForCommit',
        commitSha,
        envVarCount: Object.keys(env).length,
        envVars: Object.keys(env),
      })
    );

    return env;
  } catch (err: any) {
    console.error(
      JSON.stringify({
        stage: 'replay-runner',
        event: 'extractEnvForCommitError',
        error: err?.message ?? String(err),
        commitSha,
      })
    );
    return {};
  }
}

/**
 * Load GitHub App credentials from Secrets Manager
 */
async function loadGitHubAppCreds(): Promise<{ appId: string; privateKeyPem: string } | null> {
  const appIdArn = process.env.GITHUB_APP_ID_SECRET_ARN;
  const privateKeyArn = process.env.GITHUB_APP_PRIVATE_KEY_SECRET_ARN;

  if (!appIdArn || !privateKeyArn) {
    console.log(
      JSON.stringify({
        stage: 'replay-runner',
        event: 'githubAppCredsNotConfigured',
        message: 'GITHUB_APP_ID_SECRET_ARN or GITHUB_APP_PRIVATE_KEY_SECRET_ARN not set',
      })
    );
    return null;
  }

  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const secretsManager = new SecretsManagerClient({ region: REGION });

  try {
    const [appIdResp, privateKeyResp] = await Promise.all([
      secretsManager.send(new GetSecretValueCommand({ SecretId: appIdArn })),
      secretsManager.send(new GetSecretValueCommand({ SecretId: privateKeyArn })),
    ]);

    let appId = appIdResp.SecretString?.trim() || '';
    let privateKeyPem = privateKeyResp.SecretString || '';

    try {
      const parsed = JSON.parse(appId);
      appId = String(parsed.appId || parsed.APP_ID || parsed.id || appId);
    } catch {}

    try {
      const parsed = JSON.parse(privateKeyPem);
      privateKeyPem = String(parsed.privateKey || parsed.PRIVATE_KEY || parsed.pem || privateKeyPem);
    } catch {}

    if (privateKeyPem.includes('\\n')) {
      privateKeyPem = privateKeyPem.replace(/\\n/g, '\n');
    }

    if (!appId || !privateKeyPem.includes('BEGIN')) {
      return null;
    }

    return { appId, privateKeyPem };
  } catch (err: any) {
    console.error(
      JSON.stringify({
        stage: 'replay-runner',
        event: 'loadGitHubAppCredsFailed',
        error: err?.message ?? String(err),
      })
    );
    return null;
  }
}

function base64url(input: Buffer | string): string {
  const b = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return b
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signJwtRS256(payload: Record<string, unknown>, privateKeyPem: string): string {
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
  return signJwtRS256({ iat: now - 30, exp: now + 9 * 60, iss: appId }, privateKeyPem);
}

async function getRepoInstallationId(params: { appId: string; privateKeyPem: string; owner: string; repo: string }): Promise<number | null> {
  const jwt = makeAppJwt(params.appId, params.privateKeyPem);

  const resp = await ghRequest(`https://api.github.com/repos/${params.owner}/${params.repo}/installation`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });

  if (resp.status === 404) return null;
  if (resp.status < 200 || resp.status >= 300) {
    console.error(JSON.stringify({ stage: 'replay-runner', event: 'getRepoInstallationIdFailed', status: resp.status, owner: params.owner, repo: params.repo }));
    return null;
  }

  const json = JSON.parse(resp.body.toString('utf8'));
  return typeof json?.id === 'number' ? json.id : null;
}

async function getInstallationToken(params: { appId: string; privateKeyPem: string; installationId: number }): Promise<string | null> {
  const jwt = makeAppJwt(params.appId, params.privateKeyPem);

  const resp = await ghRequest(`https://api.github.com/app/installations/${params.installationId}/access_tokens`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({}),
  });

  if (resp.status < 200 || resp.status >= 300) {
    console.error(JSON.stringify({ stage: 'replay-runner', event: 'getInstallationTokenFailed', status: resp.status }));
    return null;
  }

  const json = JSON.parse(resp.body.toString('utf8'));
  return typeof json?.token === 'string' ? json.token : null;
}

async function getGitHubToken(params: { owner: string; repo: string; installationId?: number }): Promise<string | null> {
  const creds = await loadGitHubAppCreds();
  if (!creds) return null;

  if (params.installationId) {
    return await getInstallationToken({ appId: creds.appId, privateKeyPem: creds.privateKeyPem, installationId: params.installationId });
  }

  const installationId = await getRepoInstallationId({ appId: creds.appId, privateKeyPem: creds.privateKeyPem, owner: params.owner, repo: params.repo });
  if (!installationId) return null;

  return await getInstallationToken({ appId: creds.appId, privateKeyPem: creds.privateKeyPem, installationId });
}

/* -------------------------
 * Types
 * ------------------------- */

interface ReplayEvent {
  capsuleId: string;
  attempts?: number;
  // CAUSALITY V0: Stream support
  stream?: "head" | "green";
  commitShaOverride?: string;
  triggeredAt?: string;
}

interface LaunchArgs {
  capsuleId: string;
  attempts: number;
  failingCommand: string;
  repoHttpUrl?: string;
  commitSha?: string;
  runId: string;
  // CAUSALITY V0: Stream support
  stream?: "head" | "green";
  // ✅ NEW: CI environment variables from webhook
  ciEnvironment?: Record<string, string>;
}

type ReplayStatus = "REPLAY_RUNNING" | "REPLAY_FAILED";

/* -------------------------
 * Helpers
 * ------------------------- */

function clampAttempts(attempts: unknown): number {
  const n = typeof attempts === "number" ? attempts : Number(attempts);
  if (!Number.isFinite(n) || n <= 0) return 3;
  return Math.min(Math.floor(n), 10);
}

/**
 * ECS startedBy has a 36-char limit.
 * Format: cc:<8capsule>:<attempt>:<8hash>
 * For streams: cc:<8capsule>:<stream[0]><attempt>:<6hash>
 */
function startedByFor(
  capsuleId: string,
  attempt: number,
  runId: string,
  stream?: "head" | "green"
): string {
  const capsulePart = capsuleId.slice(0, 8);
  const hash = crypto.createHash("sha1").update(runId).digest("hex");

  if (stream) {
    // Include stream indicator: h=head, g=green
    const streamChar = stream === "head" ? "h" : "g";
    return `cc:${capsulePart}:${streamChar}${attempt}:${hash.slice(0, 6)}`;
  }

  return `cc:${capsulePart}:${attempt}:${hash.slice(0, 8)}`;
}

function ecsFailureSummaries(resp: RunTaskCommandOutput | undefined): string[] {
  const failures = resp?.failures ?? [];
  return failures.map((f) => {
    const arn = f.arn ? ` arn=${f.arn}` : "";
    const reason = f.reason ? ` reason=${f.reason}` : "";
    const detail = f.detail ? ` detail=${f.detail}` : "";
    return `${f?.reason ?? "failure"}${arn}${reason}${detail}`.trim();
  });
}

/**
 * Build replay log keys.
 * For streams: logs/replays/<capsuleId>/<stream>/attempt-N.log
 * For legacy: logs/replays/<capsuleId>/attempt-N.log
 */
function buildReplayLogKeys(
  capsuleId: string,
  attempts: number,
  stream?: "head" | "green"
): string[] {
  const streamPath = stream ? `${stream}/` : "";
  return Array.from({ length: attempts }, (_, i) =>
    `${LOGS_REPLAYS_PREFIX}${capsuleId}/${streamPath}attempt-${i + 1}.log`,
  );
}

/**
 * Build the LOGS_REPLAYS_PREFIX for ECS container.
 * For streams, we append the stream to the prefix so the container
 * writes to the correct path.
 */
function buildContainerLogsPrefix(
  capsuleId: string,
  stream?: "head" | "green"
): string {
  // The container uses: LOGS_REPLAYS_PREFIX + CAPSULE_ID + /attempt-N.log
  // For streams, we want: logs/replays/<capsuleId>/<stream>/attempt-N.log
  // So we pass: logs/replays/<capsuleId>/<stream>/ as a modified prefix
  if (stream) {
    return `${LOGS_REPLAYS_PREFIX}${capsuleId}/${stream}/`;
  }
  return LOGS_REPLAYS_PREFIX;
}

function normUpper(v: unknown): string {
  return String(v ?? "").trim().toUpperCase();
}

function isTerminalReplayStatus(v: unknown): boolean {
  const s = normUpper(v);
  // Prefer result statuses
  if (s === "PASSED" || s === "FAILED" || s === "TIMED_OUT" || s === "ERROR")
    return true;
  // Back-compat
  if (s === "DONE" || s === "UNKNOWN") return true;
  return false;
}

// -----------------------------------------------------------------------------
// CAUSALITY V0: Stream-specific DynamoDB updates
// -----------------------------------------------------------------------------

async function markStreamStatus(params: {
  capsuleId: string;
  stream: "head" | "green";
  status: "PENDING" | "RUNNING" | "PASSED" | "FAILED" | "TIMED_OUT" | "ERROR" | "UNKNOWN";
  attempts?: number;
  logKeys?: string[];
  taskArns?: string[];
  error?: string;
  updateTopLevelStatus?: boolean; // ✅ Option to also update top-level status
}): Promise<void> {
  const {
    capsuleId,
    stream,
    status,
    attempts,
    logKeys,
    taskArns,
    error,
    updateTopLevelStatus,
  } = params;

  const nowIso = new Date().toISOString();

  // Build field names based on stream
  const statusField = stream === "head" ? "headReplayStatus" : "greenReplayStatus";
  const attemptsField =
    stream === "head" ? "headReplayAttempts" : "greenReplayAttempts";
  const logKeysField =
    stream === "head" ? "headReplayLogKeys" : "greenReplayLogKeys";
  const logKeyField =
    stream === "head" ? "headReplayLogKey" : "greenReplayLogKey";
  const taskArnsField =
    stream === "head" ? "headReplayTaskArns" : "greenReplayTaskArns";
  const errorField = stream === "head" ? "headReplayError" : "greenReplayError";
  const startedAtField =
    stream === "head" ? "headReplayStartedAt" : "greenReplayStartedAt";

  const sets: string[] = [
    `${statusField} = :status`,
    "updatedAt = :t",
  ];
  const eav: Record<string, any> = {
    ":status": status,
    ":t": nowIso,
  };
  const ean: Record<string, string> = {};

  // ✅ Update top-level status when launching replays so replay-sweeper can find this capsule
  // IMPORTANT: replay-runner should NOT decide causalityMode. That should be set at capsule creation.
  if (status === "RUNNING" && updateTopLevelStatus) {
    sets.push("#topStatus = :topStatus");
    ean["#topStatus"] = "status";
    eav[":topStatus"] = "DUAL_REPLAY_RUNNING";

    // Set dualReplayStartedAt if not already set
    sets.push("dualReplayStartedAt = if_not_exists(dualReplayStartedAt, :t)");
  }

  if (status === "RUNNING") {
    sets.push(`${startedAtField} = if_not_exists(${startedAtField}, :t)`);
  }

  if (typeof attempts === "number") {
    sets.push(`${attemptsField} = :attempts`);
    eav[":attempts"] = attempts;
  }

  if (Array.isArray(logKeys)) {
    sets.push(`${logKeysField} = :logKeys`);
    eav[":logKeys"] = logKeys;

    // ✅ convenience: keep a single primary key too
    const primary = logKeys.find((k) => typeof k === "string" && k.trim().length > 0);
    if (primary) {
      sets.push(`${logKeyField} = :logKey`);
      eav[":logKey"] = primary;
    }
  }

  if (Array.isArray(taskArns)) {
    sets.push(`${taskArnsField} = :taskArns`);
    eav[":taskArns"] = taskArns;
  }

  if (error) {
    sets.push(`${errorField} = :error`);
    eav[":error"] = error.slice(0, 1000);
  }

  await ddb.send(
    new UpdateCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
      UpdateExpression: `SET ${sets.join(", ")}`,
      ExpressionAttributeValues: eav,
      ...(Object.keys(ean).length > 0 ? { ExpressionAttributeNames: ean } : {}),
    })
  );
}

// -----------------------------------------------------------------------------
// Legacy: Single-replay DynamoDB updates (V2 compatibility)
// -----------------------------------------------------------------------------

async function markReplayStatus(params: {
  capsuleId: string;
  status: ReplayStatus;
  replayAttempts?: number;
  replayRequestedAttempts?: number;
  replayLogKeys?: string[];
  replayTaskArns?: string[];
  replayLaunchErrors?: Array<{ attempt: number; message: string; failures?: string[] }>;
  errorMessage?: string;
}) {
  const {
    capsuleId,
    status,
    replayAttempts,
    replayRequestedAttempts,
    replayLogKeys,
    replayTaskArns,
    replayLaunchErrors,
    errorMessage,
  } = params;

  const sets: string[] = ["#status = :status"];
  const ean: Record<string, string> = { "#status": "status" };
  const eav: Record<string, any> = { ":status": status };

  const nowIso = new Date().toISOString();

  if (status === "REPLAY_RUNNING") {
    sets.push("#replayStartedAt = if_not_exists(#replayStartedAt, :t)");
    ean["#replayStartedAt"] = "replayStartedAt";
    eav[":t"] = nowIso;
  }

  if (status === "REPLAY_FAILED") {
    sets.push("#replayFailedAt = :rf");
    ean["#replayFailedAt"] = "replayFailedAt";
    eav[":rf"] = nowIso;
  }

  if (typeof replayRequestedAttempts === "number") {
    sets.push("#replayRequestedAttempts = :ra");
    ean["#replayRequestedAttempts"] = "replayRequestedAttempts";
    eav[":ra"] = replayRequestedAttempts;
  }

  if (typeof replayAttempts === "number") {
    sets.push("#replayAttempts = :n");
    ean["#replayAttempts"] = "replayAttempts";
    eav[":n"] = replayAttempts;
  }

  if (Array.isArray(replayLogKeys)) {
    sets.push("#replayLogKeys = :keys");
    ean["#replayLogKeys"] = "replayLogKeys";
    eav[":keys"] = replayLogKeys;
  }

  if (Array.isArray(replayTaskArns)) {
    sets.push("#replayTaskArns = :arns");
    ean["#replayTaskArns"] = "replayTaskArns";
    eav[":arns"] = replayTaskArns;
  }

  if (Array.isArray(replayLaunchErrors)) {
    sets.push("#replayLaunchErrors = :le");
    ean["#replayLaunchErrors"] = "replayLaunchErrors";
    eav[":le"] = replayLaunchErrors.slice(0, 25);
  }

  if (errorMessage) {
    sets.push("#replayError = :err");
    ean["#replayError"] = "replayError";
    eav[":err"] = errorMessage.slice(0, 1000);
  }

  // ✅ Don't clobber final DONE rows when marking failure
  let conditionExpression: string | undefined;
  if (status === "REPLAY_FAILED") {
    conditionExpression = "attribute_not_exists(#status) OR #status <> :done";
    eav[":done"] = "DONE";
  }

  await ddb.send(
    new UpdateCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
      UpdateExpression: `SET ${sets.join(", ")}`,
      ExpressionAttributeNames: ean,
      ExpressionAttributeValues: eav,
      ...(conditionExpression ? { ConditionExpression: conditionExpression } : {}),
    }),
  );
}

/* -------------------------
 * Handler
 * ------------------------- */

export const handler = async (event: ReplayEvent) => {
  console.log(
    JSON.stringify({
      stage: "replay-runner",
      event: "invoked",
      capsuleId: event?.capsuleId,
      stream: event?.stream || "single",
      attempts: event?.attempts,
      hasCommitShaOverride: Boolean(event?.commitShaOverride),
      region: REGION,
    }),
  );

  const capsuleId = event?.capsuleId;
  const requestedAttempts = clampAttempts(event?.attempts ?? 1);
  const stream = event?.stream; // undefined for legacy single-replay
  const commitShaOverride = event?.commitShaOverride;

  const runId = `${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;

  if (!capsuleId || typeof capsuleId !== "string") {
    throw new Error("Missing capsuleId in event payload");
  }

  // -------------------------------------------------------------------------
  // Load capsule
  // -------------------------------------------------------------------------
  const capsuleResp = await ddb.send(
    new GetCommand({ TableName: CAPSULE_TABLE, Key: { capsuleId } }),
  );

  if (!capsuleResp.Item) {
    if (stream) {
      await markStreamStatus({
        capsuleId,
        stream,
        status: "FAILED",
        error: `Capsule ${capsuleId} not found`,
      });
    } else {
      await markReplayStatus({
        capsuleId,
        status: "REPLAY_FAILED",
        replayRequestedAttempts: requestedAttempts,
        replayAttempts: 0,
        errorMessage: `Capsule ${capsuleId} not found`,
      });
    }
    throw new Error(`Capsule ${capsuleId} not found`);
  }

  const capsule = capsuleResp.Item as any;

  // ✅ FIX: treat DynamoDB NULL failingCommand as missing
  const failingCommand =
    typeof capsule.failingCommand === "string"
      ? capsule.failingCommand.trim()
      : "";

  if (!failingCommand) {
    if (stream) {
      await markStreamStatus({
        capsuleId,
        stream,
        status: "FAILED",
        error: "Missing failingCommand",
      });
    } else {
      await markReplayStatus({
        capsuleId,
        status: "REPLAY_FAILED",
        replayRequestedAttempts: requestedAttempts,
        replayAttempts: 0,
        errorMessage: "Missing failingCommand",
      });
    }
    throw new Error("Capsule missing failingCommand");
  }

  // -------------------------------------------------------------------------
  // Determine which commit SHA to use
  // For GREEN stream: use commitShaOverride (lastGreenSha)
  // For HEAD stream or legacy: use capsule.commitSha
  // -------------------------------------------------------------------------
  const effectiveCommitSha = commitShaOverride || capsule.commitSha;

  console.log(
    JSON.stringify({
      stage: "replay-runner",
      event: "commitShaResolved",
      capsuleId,
      stream: stream || "single",
      capsuleCommitSha: capsule.commitSha,
      commitShaOverride,
      effectiveCommitSha,
    }),
  );

  // -------------------------------------------------------------------------
  // CAUSALITY V0: Stream-aware replay
  // -------------------------------------------------------------------------
  if (stream) {
    return await handleStreamedReplay({
      capsule,
      capsuleId,
      stream,
      requestedAttempts,
      failingCommand,
      repoHttpUrl: capsule.repoHttpUrl,
      commitSha: effectiveCommitSha,
      runId,
    });
  }

  // -------------------------------------------------------------------------
  // Legacy: Single-replay path (V2 compatibility)
  // -------------------------------------------------------------------------
  return await handleLegacyReplay({
    capsuleId,
    requestedAttempts,
    failingCommand,
    repoHttpUrl: capsule.repoHttpUrl,
    commitSha: effectiveCommitSha,
    runId,
    ciEnvironment: capsule.ciEnvironment, // ✅ NEW: Pass it through
  });
};

// -----------------------------------------------------------------------------
// CAUSALITY V0: Streamed Replay Handler
// -----------------------------------------------------------------------------

async function handleStreamedReplay(params: {
  capsule: any;
  capsuleId: string;
  stream: "head" | "green";
  requestedAttempts: number;
  failingCommand: string;
  repoHttpUrl?: string;
  commitSha?: string;
  runId: string;
}) {
  const {
    capsule,
    capsuleId,
    stream,
    requestedAttempts,
    failingCommand,
    repoHttpUrl,
    commitSha,
    runId,
  } = params;

  // ✅ Idempotency: skip if stream already running or terminal
  const currentStatus =
    stream === "head" ? capsule?.headReplayStatus : capsule?.greenReplayStatus;

  const currentUpper = normUpper(currentStatus);
  const isRunning = currentUpper === "RUNNING";

  const isTerminal = isTerminalReplayStatus(currentUpper);

  if (isRunning || isTerminal) {
    console.log(
      JSON.stringify({
        stage: "replay-runner",
        event: "streamReplaySkippedIdempotent",
        capsuleId,
        stream,
        currentStatus: currentStatus ?? null,
      }),
    );
    return { ok: true, skipped: true, capsuleId, stream, status: currentStatus ?? null };
  }

  const replayLogKeys = buildReplayLogKeys(capsuleId, requestedAttempts, stream);

  // Mark stream as RUNNING and update top-level status to DUAL_REPLAY_RUNNING
  await markStreamStatus({
    capsuleId,
    stream,
    status: "RUNNING",
    attempts: requestedAttempts,
    logKeys: replayLogKeys,
    updateTopLevelStatus: true, // ✅ ensures sweeper can find this capsule
  });

  // Launch ECS tasks
  // ✅ CAUSALITY V0: Extract env vars for this specific commit
  let ciEnvironmentForCommit: Record<string, string> = {};

  if (stream === 'head') {
    // HEAD: use the ciEnvironment from capsule (already extracted from HEAD's workflow)
    ciEnvironmentForCommit = capsule.ciEnvironment || {};
  } else if (stream === 'green' && commitSha) {
    // GREEN: extract env vars from GREEN commit's workflow YAML
    const workflowPath = capsule.workflowPath || '.github/workflows/ci.yml';
    const jobName = capsule.jobName;
    const repoFullName = capsule.repo || '';
    const [owner, repo] = repoFullName.split('/');

    if (owner && repo) {
      // Get GitHub token for API access
      const token = await getGitHubToken({
        owner,
        repo,
        installationId: capsule.installationId, // May be undefined, will discover if needed
      });

      ciEnvironmentForCommit = await extractEnvFromWorkflowYamlForCommit({
        owner,
        repo,
        token: token ?? undefined,
        commitSha,
        workflowPath,
        jobName,
      });
    }
  }

  // Launch ECS tasks
  const { tasksLaunched, launchErrors } = await launchDeterministicReplays({
    capsuleId,
    attempts: requestedAttempts,
    failingCommand,
    repoHttpUrl,
    commitSha,
    runId,
    stream,
    ciEnvironment: ciEnvironmentForCommit, // ✅ Use commit-specific env
  });

  if (tasksLaunched.length === 0) {
    const combined = launchErrors
      .map((e) => {
        const f = e.failures?.length ? ` failures=${e.failures.join(" | ")}` : "";
        return `attempt=${e.attempt} msg=${e.message}${f}`;
      })
      .slice(0, 10)
      .join(" ;; ");

    await markStreamStatus({
      capsuleId,
      stream,
      status: "FAILED",
      attempts: 0,
      logKeys: replayLogKeys,
      taskArns: [],
      error: `No ECS tasks launched. ${combined || "Check CloudWatch logs."}`.slice(0, 1000),
    });

    return {
      ok: false,
      capsuleId,
      stream,
      requestedAttempts,
      launchedAttempts: 0,
      replayLogKeys,
      replayTaskArns: [],
      launchErrors,
    };
  }

  const launchedAttempts = tasksLaunched.length;
  const replayLogKeysToUse = replayLogKeys.slice(0, launchedAttempts);

  await markStreamStatus({
    capsuleId,
    stream,
    status: "RUNNING",
    attempts: launchedAttempts,
    logKeys: replayLogKeysToUse,
    taskArns: tasksLaunched,
  });

  console.log(
    JSON.stringify({
      stage: "replay-runner",
      event: "streamReplayLaunched",
      capsuleId,
      stream,
      requestedAttempts,
      launchedAttempts,
      replayLogKeys: replayLogKeysToUse,
      replayTaskArns: tasksLaunched,
    }),
  );

  return {
    ok: true,
    capsuleId,
    stream,
    requestedAttempts,
    launchedAttempts,
    replayLogKeys: replayLogKeysToUse,
    replayTaskArns: tasksLaunched,
  };
}

// -----------------------------------------------------------------------------
// Legacy: Single Replay Handler (V2 compatibility)
// -----------------------------------------------------------------------------

async function handleLegacyReplay(params: {
  capsuleId: string;
  requestedAttempts: number;
  failingCommand: string;
  repoHttpUrl?: string;
  commitSha?: string;
  runId: string;
  ciEnvironment?: Record<string, string>; // ✅ NEW: Add to params
}) {
  const {
    capsuleId,
    requestedAttempts,
    failingCommand,
    repoHttpUrl,
    commitSha,
    runId,
    ciEnvironment, // ✅ NEW: Destructure it
  } = params;

  const requestedReplayLogKeys = buildReplayLogKeys(capsuleId, requestedAttempts);

  // ✅ Idempotency: skip if already running or final DONE
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: CAPSULE_TABLE,
        Key: { capsuleId },
        ConditionExpression:
          "attribute_not_exists(#status) OR (#status <> :running AND #status <> :done)",
        UpdateExpression:
          "SET #status = :running, #replayStartedAt = if_not_exists(#replayStartedAt, :t), #replayRequestedAttempts = :ra, #replayAttempts = :ra, #replayLogKeys = :keys",
        ExpressionAttributeNames: {
          "#status": "status",
          "#replayStartedAt": "replayStartedAt",
          "#replayRequestedAttempts": "replayRequestedAttempts",
          "#replayAttempts": "replayAttempts",
          "#replayLogKeys": "replayLogKeys",
        },
        ExpressionAttributeValues: {
          ":running": "REPLAY_RUNNING",
          ":done": "DONE",
          ":t": new Date().toISOString(),
          ":ra": requestedAttempts,
          ":keys": requestedReplayLogKeys,
        },
      }),
    );
  } catch {
    return { ok: true, skipped: true, capsuleId };
  }

  const { tasksLaunched, launchErrors } = await launchDeterministicReplays({
    capsuleId,
    attempts: requestedAttempts,
    failingCommand,
    repoHttpUrl,
    commitSha,
    runId,
    ciEnvironment, // ✅ CORRECT - use the parameter
  });

  if (tasksLaunched.length === 0) {
    const combined = launchErrors
      .map((e) => {
        const f = e.failures?.length ? ` failures=${e.failures.join(" | ")}` : "";
        return `attempt=${e.attempt} msg=${e.message}${f}`;
      })
      .slice(0, 10)
      .join(" ;; ");

    await markReplayStatus({
      capsuleId,
      status: "REPLAY_FAILED",
      replayRequestedAttempts: requestedAttempts,
      replayAttempts: 0,
      replayLogKeys: requestedReplayLogKeys,
      replayTaskArns: [],
      replayLaunchErrors: launchErrors,
      errorMessage:
        `No ECS tasks launched. ${combined || "Check CloudWatch logs for replay-runner."}`.slice(
          0,
          1000,
        ),
    });

    return {
      ok: false,
      capsuleId,
      requestedAttempts,
      launchedAttempts: 0,
      replayLogKeys: requestedReplayLogKeys,
      replayTaskArns: [],
      replayLaunchErrors: launchErrors,
      errorMessage:
        `No ECS tasks launched. ${combined || "Check CloudWatch logs for replay-runner."}`.slice(
          0,
          1000,
        ),
    };
  }

  // ✅ only wait for as many attempts as actually launched
  const launchedAttempts = tasksLaunched.length;
  const replayLogKeysToUse = requestedReplayLogKeys.slice(0, launchedAttempts);

  await markReplayStatus({
    capsuleId,
    status: "REPLAY_RUNNING",
    replayRequestedAttempts: requestedAttempts,
    replayAttempts: launchedAttempts,
    replayLogKeys: replayLogKeysToUse,
    replayTaskArns: tasksLaunched,
    replayLaunchErrors: launchErrors.length ? launchErrors : undefined,
  });

  return {
    ok: true,
    capsuleId,
    requestedAttempts,
    launchedAttempts,
    replayLogKeys: replayLogKeysToUse,
    replayTaskArns: tasksLaunched,
  };
}

/* -------------------------
 * ECS launcher
 * ------------------------- */

async function launchDeterministicReplays(
  args: LaunchArgs,
): Promise<{
  tasksLaunched: string[];
  launchErrors: Array<{ attempt: number; message: string; failures?: string[] }>;
}> {
  const { capsuleId, attempts, failingCommand, repoHttpUrl, commitSha, runId, stream, ciEnvironment } =
    args;

  const tasksLaunched: string[] = [];
  const launchErrors: Array<{ attempt: number; message: string; failures?: string[] }> =
    [];

  // Compute the logs prefix for the container
  // For streams: logs/replays/<capsuleId>/<stream>/
  // For legacy: logs/replays/
  const containerLogsPrefix = buildContainerLogsPrefix(capsuleId, stream);

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const resp = await ecs.send(
        new RunTaskCommand({
          cluster: CLUSTER_NAME,
          taskDefinition: TASK_DEFINITION,
          launchType: "FARGATE",
          count: 1,
          startedBy: startedByFor(capsuleId, attempt, runId, stream),

          networkConfiguration: {
            awsvpcConfiguration: {
              assignPublicIp: ASSIGN_PUBLIC_IP,
              subnets: SUBNET_IDS,
              securityGroups: [TASK_SECURITY_GROUP_ID],
            },
          },

          overrides: {
            containerOverrides: [
              {
                name: "ReplayContainer",
                environment: [
                  { name: "CAPSULE_ID", value: capsuleId },
                  { name: "REPLAY_ATTEMPT", value: String(attempt) },
                  { name: "FAILING_COMMAND", value: failingCommand },
                  ...(repoHttpUrl
                    ? [{ name: "GIT_REPO_URL", value: repoHttpUrl }]
                    : []),
                  ...(commitSha ? [{ name: "COMMIT_SHA", value: commitSha }] : []),
                  { name: "CAPSULE_BUCKET", value: CAPSULE_BUCKET },
                  // For streams: pass modified prefix so container writes to correct path
                  { name: "LOGS_REPLAYS_PREFIX", value: containerLogsPrefix },
                  { name: "ENV_NAME", value: ENV_NAME },
                  ...(REPLAY_REPO_URI
                    ? [{ name: "REPLAY_REPO_URI", value: REPLAY_REPO_URI }]
                    : []),
                  // CAUSALITY V0: Pass stream info to container (optional, for logging)
                  // CAUSALITY V0: Pass stream info to container (optional, for logging)
                  ...(stream ? [{ name: "REPLAY_STREAM", value: stream }] : []),
                  
                  // ✅ CAUSALITY V0: Forward captured CI environment variables
                  ...Object.entries(args.ciEnvironment || {}).map(([name, value]) => ({
                    name,
                    value: String(value),
                  })),
                ],
              },
            ],
          },
        }),
      );

      const arn = resp.tasks?.[0]?.taskArn;
      if (arn) {
        tasksLaunched.push(arn);
        console.log(
          JSON.stringify({
            stage: "replay-runner",
            event: "ecsTaskLaunched",
            capsuleId,
            stream: stream || "single",
            attempt,
            taskArn: arn,
            commitSha,
          }),
        );
      } else {
        const failures = ecsFailureSummaries(resp);
        launchErrors.push({
          attempt,
          message: "RunTask returned no taskArn",
          failures: failures.length ? failures : undefined,
        });
      }
    } catch (err: any) {
      launchErrors.push({
        attempt,
        message: err?.message ?? String(err),
      });
    }
  }

  if (launchErrors.length > 0) {
    console.warn(
      JSON.stringify({
        stage: "replay-runner",
        event: "ecsRunTaskIssues",
        capsuleId,
        stream: stream || "single",
        attemptsRequested: attempts,
        tasksLaunched: tasksLaunched.length,
        errors: launchErrors,
        cluster: CLUSTER_NAME,
        taskDefinition: TASK_DEFINITION,
        subnets: SUBNET_IDS,
        securityGroups: [TASK_SECURITY_GROUP_ID],
        assignPublicIp: ASSIGN_PUBLIC_IP,
      }),
    );
  }

  return { tasksLaunched, launchErrors };
}