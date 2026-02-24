// failing-command-sweeper.ts - FIXED to process NEW capsules
import crypto from "crypto";
import https from "https";
import { URL } from "url";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  ScanCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";

const REGION =
  process.env.AWS_REGION ||
  process.env.AWS_DEFAULT_REGION ||
  process.env.REGION ||
  "us-east-1";

const s3 = new S3Client({ region: REGION });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));
const secretsManager = new SecretsManagerClient({ region: REGION });
const lambdaClient = new LambdaClient({ region: REGION });
const sqs = new SQSClient({ region: REGION });

const CAPSULE_BUCKET = process.env.CAPSULE_BUCKET!;
const CAPSULE_TABLE = process.env.CAPSULE_TABLE!;

const RERUN_QUEUE_URL = process.env.RERUN_QUEUE_URL || "";
const REPLAY_RUNNER_FUNCTION_NAME = process.env.REPLAY_RUNNER_FUNCTION_NAME || "";

const GITHUB_APP_ID_SECRET_ARN = process.env.GITHUB_APP_ID_SECRET_ARN || "";
const GITHUB_APP_PRIVATE_KEY_SECRET_ARN =
  process.env.GITHUB_APP_PRIVATE_KEY_SECRET_ARN || "";

const DEFAULT_REPLAY_ATTEMPTS = Number(
  process.env.DEFAULT_REPLAY_ATTEMPTS || "3",
);
const MAX_ITEMS_PER_TICK = Number(process.env.MAX_ITEMS_PER_TICK || "25");

const MAX_EVALUATED_PER_TICK = Number(
  process.env.MAX_EVALUATED_PER_TICK || "2000",
);

const MAX_FAILING_COMMAND_ATTEMPTS = Number(
  process.env.MAX_FAILING_COMMAND_ATTEMPTS || "10",
);
const BACKOFF_BASE_SECONDS = Number(
  process.env.FAILING_COMMAND_BACKOFF_BASE_SECONDS || "60",
);
const BACKOFF_MAX_SECONDS = Number(
  process.env.FAILING_COMMAND_BACKOFF_MAX_SECONDS || "900",
);

function requireEnv(name: string, value: string | undefined) {
  if (!value) throw new Error(`Missing ${name} env var`);
  return value;
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

async function streamToString(body: any): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function getSecretString(secretArn: string): Promise<string> {
  const resp = await secretsManager.send(
    new GetSecretValueCommand({ SecretId: secretArn }),
  );
  if (!resp.SecretString)
    throw new Error(`Missing SecretString for ${secretArn}`);
  return resp.SecretString;
}

function parseIsoMs(v: any): number | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

function backoffSeconds(attemptsSoFar: number): number {
  const nextAttemptNumber = Math.max(1, Math.floor(attemptsSoFar) + 1);
  const exp = Math.max(0, Math.min(30, nextAttemptNumber - 1));
  const secs = BACKOFF_BASE_SECONDS * Math.pow(2, exp);
  return Math.min(BACKOFF_MAX_SECONDS, Math.floor(secs));
}

function shouldTryNow(
  attemptsSoFar: number,
  lastTriedAt: any,
  nowMs: number,
): boolean {
  if (attemptsSoFar >= MAX_FAILING_COMMAND_ATTEMPTS) return false;
  const lastMs = parseIsoMs(lastTriedAt);
  if (lastMs == null) return true;

  const waitMs = backoffSeconds(attemptsSoFar) * 1000;
  return nowMs - lastMs >= waitMs;
}

function base64url(input: Buffer | string): string {
  const b = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
  return b
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function signJwtRS256(
  payload: Record<string, unknown>,
  privateKeyPem: string,
): string {
  const header = { alg: "RS256", typ: "JWT" };
  const encHeader = base64url(JSON.stringify(header));
  const encPayload = base64url(JSON.stringify(payload));
  const toSign = `${encHeader}.${encPayload}`;

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(toSign);
  signer.end();
  const signature = signer.sign(privateKeyPem);

  return `${toSign}.${base64url(signature)}`;
}

async function loadGitHubAppCreds(): Promise<
  { appId: string; privateKeyPem: string } | null
> {
  if (!GITHUB_APP_ID_SECRET_ARN || !GITHUB_APP_PRIVATE_KEY_SECRET_ARN)
    return null;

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
    if (typeof candidate === "string" || typeof candidate === "number") {
      appId = String(candidate).trim();
    }
  } catch {
    // ok
  }

  let privateKeyPem = privRaw;
  try {
    const parsed = JSON.parse(privRaw);
    const candidate =
      (parsed as any).privateKey ??
      (parsed as any).PRIVATE_KEY ??
      (parsed as any).pem ??
      (parsed as any).key;
    if (typeof candidate === "string" && candidate.includes("BEGIN")) {
      privateKeyPem = candidate;
    }
  } catch {
    // ok
  }

  if (privateKeyPem.includes("\\n"))
    privateKeyPem = privateKeyPem.replace(/\\n/g, "\n");
  privateKeyPem = privateKeyPem.replace(/\r\n/g, "\n");

  if (!appId || !privateKeyPem.includes("BEGIN")) return null;
  return { appId, privateKeyPem };
}

async function ghRequest(
  url: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    maxBytes?: number;
    followRedirects?: number;
  } = {},
): Promise<{ status: number; headers: Record<string, any>; body: Buffer }> {
  const {
    method = "GET",
    headers = {},
    body,
    maxBytes = 1_000_000,
    followRedirects = 3,
  } = opts;

  const u = new URL(url);
  const reqOpts: https.RequestOptions = {
    method,
    hostname: u.hostname,
    path: u.pathname + u.search,
    headers: {
      "User-Agent": "CapsuleCI",
      ...headers,
    },
  };

  return await new Promise((resolve, reject) => {
    const req = https.request(reqOpts, (res) => {
      const status = res.statusCode || 0;
      const resHeaders = res.headers;

      if (
        followRedirects > 0 &&
        [301, 302, 303, 307, 308].includes(status) &&
        resHeaders.location
      ) {
        const nextUrl = Array.isArray(resHeaders.location)
          ? resHeaders.location[0]
          : resHeaders.location;
        res.resume();

        const nextUrlParsed = new URL(nextUrl);
        const isExternalRedirect = nextUrlParsed.hostname !== 'api.github.com';
        const redirectHeaders = isExternalRedirect ? {} : headers;

        ghRequest(nextUrl, {
          method: "GET",
          headers: redirectHeaders,
          maxBytes,
          followRedirects: followRedirects - 1,
        })
          .then(resolve)
          .catch(reject);
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;

      res.on("data", (chunk) => {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += b.length;
        if (total > maxBytes) {
          req.destroy(new Error(`Response too large (> ${maxBytes} bytes)`));
          return;
        }
        chunks.push(b);
      });

      res.on("end", () =>
        resolve({ status, headers: resHeaders, body: Buffer.concat(chunks) }),
      );
    });

    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function makeAppJwt(appId: string, privateKeyPem: string): string {
  const now = Math.floor(Date.now() / 1000);
  return signJwtRS256(
    { iat: now - 30, exp: now + 9 * 60, iss: appId },
    privateKeyPem,
  );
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
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      maxBytes: 200_000,
    },
  );
  if (resp.status === 404) return null;
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(
      `Failed to get repo installation: HTTP ${resp.status} ${resp.body
        .toString("utf8")
        .slice(0, 300)}`,
    );
  }
  const json = JSON.parse(resp.body.toString("utf8"));
  const id = json?.id;
  return typeof id === "number" ? id : null;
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
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({}),
      maxBytes: 200_000,
    },
  );
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(
      `Failed to create installation token: HTTP ${resp.status} ${resp.body
        .toString("utf8")
        .slice(0, 300)}`,
    );
  }
  const json = JSON.parse(resp.body.toString("utf8"));
  const token = json?.token;
  if (typeof token !== "string" || token.length < 10) {
    throw new Error("Installation token missing from GitHub response");
  }
  return token;
}

async function getBestEffortInstallationToken(
  payload: any,
): Promise<{ token: string; installationId: number } | null> {
  const owner = payload?.repository?.owner?.login;
  const repo = payload?.repository?.name;
  if (!owner || !repo) return null;

  const creds = await loadGitHubAppCreds();
  if (!creds) return null;

  const installationIdFromPayload = payload?.installation?.id;
  if (typeof installationIdFromPayload === "number") {
    const token = await getInstallationToken({
      appId: creds.appId,
      privateKeyPem: creds.privateKeyPem,
      installationId: installationIdFromPayload,
    });
    return { token, installationId: installationIdFromPayload };
  }

  const discoveredId = await getRepoInstallationId({
    appId: creds.appId,
    privateKeyPem: creds.privateKeyPem,
    owner,
    repo,
  });
  if (!discoveredId) return null;

  const token = await getInstallationToken({
    appId: creds.appId,
    privateKeyPem: creds.privateKeyPem,
    installationId: discoveredId,
  });
  return { token, installationId: discoveredId };
}

function looksLikeZip(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b;
}

function inferFromLogText(text: string): string | null {
  const lines = text.split('\n').map(l => l.trimEnd());

  const isRun = (l: string) => /##\[group\]Run\s+/.test(l);
  const isFailure = (l: string) =>
    /##\[error\]Process completed with exit code\b/.test(l) ||
    /##\[error\]/.test(l);
  const looksLikeAction = (cmd: string) =>
    cmd.startsWith('actions/') || cmd.startsWith('docker://');

  const failIdx = lines.findIndex(isFailure);
  
  if (failIdx === -1) {
    const runLines = lines.filter(isRun);
    if (runLines.length === 0) return null;
    const last = runLines[runLines.length - 1];
    const m = last.match(/##\[group\]Run\s+(.+)$/);
    return m ? m[1].trim() : null;
  }

  for (let i = failIdx; i >= 0; i--) {
    const l = lines[i];
    if (isRun(l)) {
      const m = l.match(/##\[group\]Run\s+(.+)$/);
      if (m) {
        const cmd = m[1].trim();
        if (!looksLikeAction(cmd)) return cmd;
      }
    }
  }

  const runLines = lines.filter(isRun);
  for (let i = runLines.length - 1; i >= 0; i--) {
    const m = runLines[i].match(/##\[group\]Run\s+(.+)$/);
    if (m) {
      const cmd = m[1].trim();
      if (!looksLikeAction(cmd)) return cmd;
    }
  }

  if (runLines.length > 0) {
    const m = runLines[runLines.length - 1].match(/##\[group\]Run\s+(.+)$/);
    return m ? m[1].trim() : null;
  }

  return null;
}

async function inferFailingCommandFromJobLogsWithToken(params: {
  owner: string;
  repo: string;
  token: string;
  jobId: number;
}): Promise<string | null> {
  const logsResp = await ghRequest(
    `https://api.github.com/repos/${params.owner}/${params.repo}/actions/jobs/${params.jobId}/logs`,
    {
      headers: {
        Authorization: `token ${params.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      maxBytes: 2_000_000,
      followRedirects: 3,
    },
  );

  if (logsResp.status < 200 || logsResp.status >= 300) return null;
  if (looksLikeZip(logsResp.body)) return null;

  return inferFromLogText(logsResp.body.toString("utf8"));
}

async function inferFailingCommandFromJobsApi(payload: any): Promise<string | null> {
  const owner = payload?.repository?.owner?.login;
  const repo = payload?.repository?.name;
  const runId =
    payload?.workflow_run?.id ?? payload?.workflow_job?.run_id ?? null;
  if (!owner || !repo || !runId) return null;

  const tokenInfo = await getBestEffortInstallationToken(payload);
  if (!tokenInfo) return null;

  const jobsResp = await ghRequest(
    `https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=100`,
    {
      headers: {
        Authorization: `token ${tokenInfo.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      maxBytes: 1_000_000,
    },
  );

  if (jobsResp.status < 200 || jobsResp.status >= 300) return null;

  const jobsJson = JSON.parse(jobsResp.body.toString("utf8"));
  const jobs = Array.isArray(jobsJson?.jobs) ? jobsJson.jobs : [];
  if (jobs.length === 0) return null;

  const webhookJobId = payload?.workflow_job?.id;
  const targetJob =
    (typeof webhookJobId === "number" &&
      jobs.find((j: any) => j?.id === webhookJobId)) ||
    jobs.find((j: any) => j?.conclusion === "failure") ||
    jobs[jobs.length - 1];

  const steps = Array.isArray(targetJob?.steps) ? targetJob.steps : [];
  const failingStep =
    steps.find((s: any) => s?.conclusion === "failure") ??
    steps.find(
      (s: any) => s?.status === "completed" && s?.conclusion === "failure",
    ) ??
    null;

  const stepName = asNonEmptyString(failingStep?.name);
  if (stepName) return stepName;

  return asNonEmptyString(targetJob?.name);
}

async function inferFailingCommand(payload: any): Promise<string | null> {
  const owner = payload?.repository?.owner?.login;
  const repo = payload?.repository?.name;
  if (!owner || !repo) return null;

  const tokenInfo = await getBestEffortInstallationToken(payload);
  if (!tokenInfo) return null;

  const jobIdFromWebhook = payload?.workflow_job?.id;
  if (typeof jobIdFromWebhook === "number") {
    const cmdFromLogs = await inferFailingCommandFromJobLogsWithToken({
      owner,
      repo,
      token: tokenInfo.token,
      jobId: jobIdFromWebhook,
    });
    if (cmdFromLogs) return cmdFromLogs;
    return await inferFailingCommandFromJobsApi(payload);
  }

  const runId = payload?.workflow_run?.id;
  if (typeof runId === "number") {
    const jobsResp = await ghRequest(
      `https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=100`,
      {
        headers: {
          Authorization: `token ${tokenInfo.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        maxBytes: 1_000_000,
      },
    );

    if (jobsResp.status >= 200 && jobsResp.status < 300) {
      const jobsJson = JSON.parse(jobsResp.body.toString("utf8"));
      const jobs = Array.isArray(jobsJson?.jobs) ? jobsJson.jobs : [];
      const failedJob =
        jobs.find((j: any) => j?.conclusion === "failure") ||
        jobs[jobs.length - 1];
      const jobId = failedJob?.id;
      if (typeof jobId === "number") {
        const cmdFromLogs = await inferFailingCommandFromJobLogsWithToken({
          owner,
          repo,
          token: tokenInfo.token,
          jobId,
        });
        if (cmdFromLogs) return cmdFromLogs;
      }
    }
    return await inferFailingCommandFromJobsApi(payload);
  }

  return null;
}

async function enqueueRerun(capsuleId: string, attempts: number) {
  requireEnv("RERUN_QUEUE_URL", RERUN_QUEUE_URL);

  await sqs.send(
    new SendMessageCommand({
      QueueUrl: RERUN_QUEUE_URL,
      MessageBody: JSON.stringify({ capsuleId, attempts }),
    }),
  );
}

async function invokeReplayRunner(capsuleId: string, attempts: number) {
  requireEnv("REPLAY_RUNNER_FUNCTION_NAME", REPLAY_RUNNER_FUNCTION_NAME);

  await lambdaClient.send(
    new InvokeCommand({
      FunctionName: REPLAY_RUNNER_FUNCTION_NAME,
      InvocationType: "Event",
      Payload: Buffer.from(JSON.stringify({ capsuleId, attempts })),
    }),
  );
}

export const handler = async () => {
  requireEnv("CAPSULE_BUCKET", CAPSULE_BUCKET);
  requireEnv("CAPSULE_TABLE", CAPSULE_TABLE);

  console.log(
    JSON.stringify({
      stage: "failing-command-sweeper",
      event: "regionDebug",
      envAWS_REGION: process.env.AWS_REGION,
      envAWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION,
      envREGION: process.env.REGION,
      resolvedRegion: REGION,
      queueMode: Boolean(RERUN_QUEUE_URL),
      directInvokeMode: Boolean(REPLAY_RUNNER_FUNCTION_NAME),
    }),
  );

  if (!GITHUB_APP_ID_SECRET_ARN || !GITHUB_APP_PRIVATE_KEY_SECRET_ARN) {
    console.warn(
      JSON.stringify({
        stage: "failing-command-sweeper",
        event: "missingGithubAppCreds",
        msg: "GITHUB_APP_ID_SECRET_ARN / GITHUB_APP_PRIVATE_KEY_SECRET_ARN not set; inference likely cannot run.",
      }),
    );
  }

  // ✅ FIX: Query for NEW or FAILED capsules without replays (not FAILING_COMMAND_PENDING)
  const items: any[] = [];
  let lastEvaluatedKey: Record<string, any> | undefined = undefined;
  let scannedEvaluated = 0;

  while (
    items.length < MAX_ITEMS_PER_TICK &&
    scannedEvaluated < MAX_EVALUATED_PER_TICK
  ) {
    const page = await ddb.send(
      new ScanCommand({
        TableName: CAPSULE_TABLE,
        FilterExpression: "(#s = :new OR #s = :failed) AND (attribute_not_exists(replayAttempts) OR replayAttempts = :zero)",
        ProjectionExpression:
          "capsuleId, capsuleKey, failingCommandAttempts, failingCommandLastTriedAt, failingCommand, #s, replayAttempts",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { 
          ":new": "NEW",
          ":failed": "FAILED",
          ":zero": 0
        },
        Limit: 200,
        ExclusiveStartKey: lastEvaluatedKey,
      }),
    );

    scannedEvaluated += page.ScannedCount ?? 0;

    const pageItems = page.Items ?? [];
    for (const it of pageItems) {
      items.push(it);
      if (items.length >= MAX_ITEMS_PER_TICK) break;
    }

    console.log(
      JSON.stringify({
        stage: "failing-command-sweeper",
        event: "scanPage",
        collected: items.length,
        scannedEvaluated,
        hasMore: !!page.LastEvaluatedKey,
        maxItemsPerTick: MAX_ITEMS_PER_TICK,
        maxEvaluatedPerTick: MAX_EVALUATED_PER_TICK,
      }),
    );

    lastEvaluatedKey = page.LastEvaluatedKey as any;
    if (!lastEvaluatedKey) break;
  }

  let processed = 0;
  let inferred = 0;
  let triggered = 0;
  let raceSkipped = 0;
  let retryMarked = 0;
  let skippedBackoff = 0;
  let markedTerminal = 0;
  let triggerFailed = 0;
  let alreadyHasCommand = 0;

  const nowMs = Date.now();

  for (const item of items) {
    const capsuleId = item?.capsuleId;
    const capsuleKey = item?.capsuleKey;

    if (typeof capsuleId !== "string" || !capsuleId) continue;
    if (typeof capsuleKey !== "string" || !capsuleKey) continue;

    processed++;

    const failingCommandAttr = item?.failingCommand;
    const failingCommandIsUnset =
      failingCommandAttr == null ||
      (typeof failingCommandAttr === "string" && failingCommandAttr.trim() === "");

    // ✅ If failingCommand already exists, skip inference and trigger replays directly
    if (!failingCommandIsUnset) {
      alreadyHasCommand++;
      
      // Trigger replay directly (no need to update DynamoDB status)
      try {
        if (RERUN_QUEUE_URL) {
          await enqueueRerun(capsuleId, DEFAULT_REPLAY_ATTEMPTS);
        } else if (REPLAY_RUNNER_FUNCTION_NAME) {
          await invokeReplayRunner(capsuleId, DEFAULT_REPLAY_ATTEMPTS);
        } else {
          throw new Error(
            "No trigger configured: set RERUN_QUEUE_URL (preferred) or REPLAY_RUNNER_FUNCTION_NAME (fallback).",
          );
        }
        triggered++;
      } catch (e: any) {
        triggerFailed++;
        console.error(
          JSON.stringify({
            stage: "failing-command-sweeper",
            event: "triggerReplayFailed",
            capsuleId,
            queueMode: Boolean(RERUN_QUEUE_URL),
            directInvokeMode: Boolean(REPLAY_RUNNER_FUNCTION_NAME),
            error: e?.message ?? String(e),
          }),
        );
      }
      continue;
    }

    const attemptsSoFarRaw = Number(item?.failingCommandAttempts ?? 0);
    const attemptsSoFar =
      Number.isFinite(attemptsSoFarRaw) && attemptsSoFarRaw >= 0
        ? attemptsSoFarRaw
        : 0;

    const lastTriedAt = item?.failingCommandLastTriedAt;
    const nowIso = new Date().toISOString();

    if (attemptsSoFar >= MAX_FAILING_COMMAND_ATTEMPTS) {
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: CAPSULE_TABLE,
            Key: { capsuleId },
            ConditionExpression: "#s IN (:new, :failed)",
            UpdateExpression:
              "SET #s = :terminal, failingCommandInferenceError = :msg, failingCommandLastTriedAt = :now",
            ExpressionAttributeNames: { "#s": "status" },
            ExpressionAttributeValues: {
              ":new": "NEW",
              ":failed": "FAILED",
              ":terminal": "FAILING_COMMAND_FAILED",
              ":msg": `Unable to infer failing command after ${attemptsSoFar} attempts.`,
              ":now": nowIso,
            },
          }),
        );
        markedTerminal++;
      } catch (e: any) {
        if (e?.name !== "ConditionalCheckFailedException") {
          console.error(
            JSON.stringify({
              stage: "failing-command-sweeper",
              event: "markTerminalFailed",
              capsuleId,
              error: e?.message ?? String(e),
            }),
          );
        }
      }
      continue;
    }

    if (!shouldTryNow(attemptsSoFar, lastTriedAt, nowMs)) {
      skippedBackoff++;
      continue;
    }

    let capsuleJson: any;
    try {
      const obj = await s3.send(
        new GetObjectCommand({ Bucket: CAPSULE_BUCKET, Key: capsuleKey }),
      );
      const text = await streamToString(obj.Body);
      capsuleJson = JSON.parse(text);
    } catch (e: any) {
      console.error(
        JSON.stringify({
          stage: "failing-command-sweeper",
          event: "loadCapsuleJsonFailed",
          capsuleId,
          capsuleKey,
          error: e?.message ?? String(e),
        }),
      );
      continue;
    }

    const payload = capsuleJson?.rawPayload;
    if (!payload) {
      console.error(
        JSON.stringify({
          stage: "failing-command-sweeper",
          event: "missingRawPayload",
          capsuleId,
          capsuleKey,
        }),
      );
      continue;
    }

    let failingCommand: string | null = null;
    try {
      failingCommand = await inferFailingCommand(payload);
    } catch (e: any) {
      console.error(
        JSON.stringify({
          stage: "failing-command-sweeper",
          event: "inferFailingCommandFailed",
          capsuleId,
          error: e?.message ?? String(e),
        }),
      );
    }

    if (!failingCommand) {
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: CAPSULE_TABLE,
            Key: { capsuleId },
            ConditionExpression: "#s IN (:new, :failed)",
            UpdateExpression:
              "SET failingCommandAttempts = if_not_exists(failingCommandAttempts, :zero) + :one, failingCommandLastTriedAt = :now",
            ExpressionAttributeNames: { "#s": "status" },
            ExpressionAttributeValues: {
              ":new": "NEW",
              ":failed": "FAILED",
              ":zero": 0,
              ":one": 1,
              ":now": nowIso,
            },
          }),
        );
        retryMarked++;
      } catch (e: any) {
        if (e?.name !== "ConditionalCheckFailedException") {
          console.error(
            JSON.stringify({
              stage: "failing-command-sweeper",
              event: "markRetryAttemptFailed",
              capsuleId,
              error: e?.message ?? String(e),
            }),
          );
        }
      }
      continue;
    }

    let claimed = false;
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: CAPSULE_TABLE,
          Key: { capsuleId },
          ConditionExpression:
            "#s IN (:new, :failed) AND (attribute_not_exists(#fc) OR #fc = :empty OR attribute_type(#fc, :nullType))",
          UpdateExpression:
            "SET #fc = :cmd, failingCommandInferredAt = :now, failingCommandLastTriedAt = :now " +
            "ADD failingCommandAttempts :one",
          ExpressionAttributeNames: { "#s": "status", "#fc": "failingCommand" },
          ExpressionAttributeValues: {
            ":new": "NEW",
            ":failed": "FAILED",
            ":cmd": failingCommand,
            ":now": nowIso,
            ":one": 1,
            ":empty": "",
            ":nullType": "NULL",
          },
        }),
      );
      inferred++;
      claimed = true;
    } catch (e: any) {
      if (e?.name === "ConditionalCheckFailedException") {
        raceSkipped++;
        claimed = false;
      } else {
        console.error(
          JSON.stringify({
            stage: "failing-command-sweeper",
            event: "dynamoUpdateFailed",
            capsuleId,
            error: e?.message ?? String(e),
          }),
        );
        claimed = false;
      }
    }

    if (!claimed) continue;

    try {
      if (RERUN_QUEUE_URL) {
        await enqueueRerun(capsuleId, DEFAULT_REPLAY_ATTEMPTS);
      } else if (REPLAY_RUNNER_FUNCTION_NAME) {
        await invokeReplayRunner(capsuleId, DEFAULT_REPLAY_ATTEMPTS);
      } else {
        throw new Error(
          "No trigger configured: set RERUN_QUEUE_URL (preferred) or REPLAY_RUNNER_FUNCTION_NAME (fallback).",
        );
      }
      triggered++;
    } catch (e: any) {
      triggerFailed++;
      console.error(
        JSON.stringify({
          stage: "failing-command-sweeper",
          event: "triggerReplayFailed",
          capsuleId,
          queueMode: Boolean(RERUN_QUEUE_URL),
          directInvokeMode: Boolean(REPLAY_RUNNER_FUNCTION_NAME),
          error: e?.message ?? String(e),
        }),
      );
    }
  }

  return {
    ok: true,
    processed,
    inferred,
    triggered,
    alreadyHasCommand,
    raceSkipped,
    retryMarked,
    skippedBackoff,
    markedTerminal,
    triggerFailed,
    collected: items.length,
    scannedEvaluated,
    maxItemsPerTick: MAX_ITEMS_PER_TICK,
    maxEvaluatedPerTick: MAX_EVALUATED_PER_TICK,
    maxFailingCommandAttempts: MAX_FAILING_COMMAND_ATTEMPTS,
    backoffBaseSeconds: BACKOFF_BASE_SECONDS,
    backoffMaxSeconds: BACKOFF_MAX_SECONDS,
  };
};