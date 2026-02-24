// webhook-handler.ts - WITH lastGreenSha fetching
import crypto from 'crypto';
import https from 'https';
import { URL } from 'url';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { v4 as uuidv4 } from 'uuid';

const REGION = process.env.REGION || process.env.AWS_REGION || 'us-east-1';

const s3 = new S3Client({ region: REGION });

const ddbDoc = DynamoDBDocumentClient.from(
  new DynamoDBClient({ region: REGION }),
  {
    marshallOptions: {
      removeUndefinedValues: true,
      convertEmptyValues: false,
    },
  },
);

const secretsManager = new SecretsManagerClient({ region: REGION });
const sqs = new SQSClient({ region: REGION });

const DEDUP_TABLE = process.env.DEDUP_TABLE || '';

const CAPSULE_BUCKET = process.env.CAPSULE_BUCKET!;
const CAPSULE_TABLE = process.env.CAPSULE_TABLE!;
const LOGS_ORIGINAL_PREFIX = process.env.LOGS_ORIGINAL_PREFIX || 'logs/original/';
let LOGS_REPLAYS_PREFIX = process.env.LOGS_REPLAYS_PREFIX || 'logs/replays/';
const ENV_NAME = process.env.ENV_NAME || 'dev';
const GITHUB_WEBHOOK_SECRET_ARN = process.env.GITHUB_WEBHOOK_SECRET_ARN!;

const RERUN_QUEUE_URL = process.env.RERUN_QUEUE_URL;

const CAPSULE_CAPSULES_PREFIX =
  process.env.CAPSULE_CAPSULES_PREFIX || 'capsules/';
const CAPSULE_SCRIPTS_PREFIX =
  process.env.CAPSULE_SCRIPTS_PREFIX || 'scripts/';

const GITHUB_APP_ID_SECRET_ARN = process.env.GITHUB_APP_ID_SECRET_ARN || '';
const GITHUB_APP_PRIVATE_KEY_SECRET_ARN =
  process.env.GITHUB_APP_PRIVATE_KEY_SECRET_ARN || '';

if (!LOGS_REPLAYS_PREFIX.endsWith('/')) LOGS_REPLAYS_PREFIX += '/';

interface ApiGatewayEvent {
  headers: Record<string, string | undefined>;
  body: string | null;
  isBase64Encoded?: boolean;
}

function requireEnv(name: string, value: string | undefined) {
  if (!value || value.trim().length === 0) {
    throw new Error(`Missing ${name} env var`);
  }
  return value;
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

async function getSecretString(secretArn: string): Promise<string> {
  const resp = await secretsManager.send(
    new GetSecretValueCommand({ SecretId: secretArn }),
  );
  if (!resp.SecretString) {
    throw new Error(`Missing SecretString for ${secretArn}`);
  }
  return resp.SecretString;
}

async function getGithubWebhookSecret(): Promise<string> {
  const raw = await getSecretString(GITHUB_WEBHOOK_SECRET_ARN);

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const candidate =
      (parsed as any).GITHUB_WEBHOOK_SECRET ??
      (parsed as any).github_webhook_secret ??
      (parsed as any).webhook_secret ??
      (parsed as any).secret ??
      (parsed as any).key;

    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  } catch {
    // fall through
  }

  return raw;
}

function verifySignature(
  bodyBytes: Buffer,
  signature: string | undefined,
  secret: string,
) {
  const sigHeader = (signature ?? '').trim();
  if (!sigHeader) throw new Error('Missing X-Hub-Signature-256 header');

  const hmac = crypto.createHmac('sha256', secret);
  const digestStr = 'sha256=' + hmac.update(bodyBytes).digest('hex');

  const sig = Buffer.from(sigHeader, 'utf8');
  const digest = Buffer.from(digestStr, 'utf8');

  const equal =
    sig.length === digest.length && crypto.timingSafeEqual(sig, digest);
  if (!equal) throw new Error('Invalid GitHub signature');
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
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
  privateKeyPem: string,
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

async function loadGitHubAppCreds(): Promise<
  { appId: string; privateKeyPem: string } | null
> {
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

async function ghRequest(
  url: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    maxBytes?: number;
    followRedirects?: number;
  } = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  const {
    method = 'GET',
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
      'User-Agent': 'CapsuleCI',
      ...headers,
    },
  };

  return await new Promise((resolve, reject) => {
    const req = https.request(reqOpts, (res) => {
      const status = res.statusCode || 0;
      const resHeaders = res.headers;

      if (
        followRedirects > 0 &&
        (status === 301 ||
          status === 302 ||
          status === 303 ||
          status === 307 ||
          status === 308) &&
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
          method: 'GET',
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

function makeAppJwt(appId: string, privateKeyPem: string): string {
  const now = Math.floor(Date.now() / 1000);
  return signJwtRS256(
    {
      iat: now - 30,
      exp: now + 9 * 60,
      iss: appId,
    },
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
      method: 'GET',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      maxBytes: 200_000,
    },
  );

  if (resp.status === 404) return null;
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(
      `Failed to get repo installation: HTTP ${resp.status} ${resp.body
        .toString('utf8')
        .slice(0, 300)}`,
    );
  }

  const json = JSON.parse(resp.body.toString('utf8'));
  const id = json?.id;
  return typeof id === 'number' ? id : null;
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
      maxBytes: 200_000,
    },
  );

  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(
      `Failed to create installation token: HTTP ${resp.status} ${resp.body
        .toString('utf8')
        .slice(0, 300)}`,
    );
  }

  const json = JSON.parse(resp.body.toString('utf8'));
  const token = json?.token;
  if (typeof token !== 'string' || token.length < 10) {
    throw new Error('Installation token missing from GitHub response');
  }
  return token;
}

async function getBestEffortInstallationToken(payload: any): Promise<{
  token: string;
  installationId: number;
} | null> {
  const owner = payload?.repository?.owner?.login;
  const repo = payload?.repository?.name;
  if (!owner || !repo) return null;

  const creds = await loadGitHubAppCreds();
  if (!creds) return null;

  const installationIdFromPayload = payload?.installation?.id;
  if (typeof installationIdFromPayload === 'number') {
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
  if (buf.length < 2) return false;
  return buf[0] === 0x50 && buf[1] === 0x4b;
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
  console.log(
    JSON.stringify({
      stage: 'webhook-handler',
      event: 'fetchingJobLogs',
      owner: params.owner,
      repo: params.repo,
      jobId: params.jobId,
    }),
  );

  const logsResp = await ghRequest(
    `https://api.github.com/repos/${params.owner}/${params.repo}/actions/jobs/${params.jobId}/logs`,
    {
      method: 'GET',
      headers: {
        Authorization: `token ${params.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      maxBytes: 2_000_000,
      followRedirects: 3,
    },
  );

  const isZip = looksLikeZip(logsResp.body);

  console.log(
    JSON.stringify({
      stage: 'webhook-handler',
      event: 'jobLogsResponse',
      jobId: params.jobId,
      status: logsResp.status,
      bodyLength: logsResp.body.length,
      isZip,
    }),
  );

  if (logsResp.status < 200 || logsResp.status >= 300) {
    console.log(
      JSON.stringify({
        stage: 'webhook-handler',
        event: 'jobLogsFailed',
        jobId: params.jobId,
        status: logsResp.status,
        body: logsResp.body.toString('utf8').slice(0, 500),
      }),
    );
    return null;
  }

  if (isZip) {
    console.log(
      JSON.stringify({
        stage: 'webhook-handler',
        event: 'jobLogsIsZip',
        jobId: params.jobId,
      }),
    );
    return null;
  }

  const text = logsResp.body.toString('utf8').replace(/^\uFEFF/, '');

  console.log(
    JSON.stringify({
      stage: 'webhook-handler',
      event: 'jobLogsDebug',
      jobId: params.jobId,
      bodyLength: text.length,
      first500chars: text.slice(0, 500),
      last2000chars: text.slice(Math.max(0, text.length - 2000)),
    }),
  );

  const runLines = text
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => /##\[group\]Run\s+/.test(l));

  console.log(
    JSON.stringify({
      stage: 'webhook-handler',
      event: 'jobLogsRunLines',
      jobId: params.jobId,
      runLinesCount: runLines.length,
      firstRunLine: runLines.length > 0 ? runLines[0].slice(0, 200) : null,
      lastRunLine:
        runLines.length > 0 ? runLines[runLines.length - 1].slice(0, 200) : null,
    }),
  );

  const result = inferFromLogText(text);

  console.log(
    JSON.stringify({
      stage: 'webhook-handler',
      event: 'inferFromLogTextResult',
      jobId: params.jobId,
      result,
    }),
  );

  return result;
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
      method: 'GET',
      headers: {
        Authorization: `token ${tokenInfo.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      maxBytes: 1_000_000,
    },
  );

  if (jobsResp.status < 200 || jobsResp.status >= 300) return null;

  const jobsJson = JSON.parse(jobsResp.body.toString('utf8'));
  const jobs = Array.isArray(jobsJson?.jobs) ? jobsJson.jobs : [];
  if (jobs.length === 0) return null;

  const webhookJobId = payload?.workflow_job?.id;
  const targetJob =
    (typeof webhookJobId === 'number' &&
      jobs.find((j: any) => j?.id === webhookJobId)) ||
    jobs.find((j: any) => j?.conclusion === 'failure') ||
    jobs[jobs.length - 1];

  const steps = Array.isArray(targetJob?.steps) ? targetJob.steps : [];
  const failingStep =
    steps.find((s: any) => s?.conclusion === 'failure') ??
    steps.find(
      (s: any) => s?.status === 'completed' && s?.conclusion === 'failure',
    ) ??
    null;

  const stepName = asNonEmptyString(failingStep?.name);
  if (stepName) return stepName;

  const jobName = asNonEmptyString(targetJob?.name);
  return jobName;
}

async function inferFailingCommand(payload: any): Promise<string | null> {
  const owner = payload?.repository?.owner?.login;
  const repo = payload?.repository?.name;
  if (!owner || !repo) return null;

  const tokenInfo = await getBestEffortInstallationToken(payload);
  if (!tokenInfo) return null;

  const jobIdFromWebhook = payload?.workflow_job?.id;
  if (typeof jobIdFromWebhook === 'number') {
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
  if (typeof runId === 'number') {
    const jobsResp = await ghRequest(
      `https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=100`,
      {
        method: 'GET',
        headers: {
          Authorization: `token ${tokenInfo.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        maxBytes: 1_000_000,
      },
    );

    if (jobsResp.status >= 200 && jobsResp.status < 300) {
      const jobsJson = JSON.parse(jobsResp.body.toString('utf8'));
      const jobs = Array.isArray(jobsJson?.jobs) ? jobsJson.jobs : [];

      const failedJob =
        jobs.find((j: any) => j?.conclusion === 'failure') ||
        jobs[jobs.length - 1];

      const jobId = failedJob?.id;
      if (typeof jobId === 'number') {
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

/**
 * Fetch the last successful (green) commit SHA from GitHub Actions
 * This is used to determine the baseline for drift detection
 */
async function getLastGreenCommit(params: {
  owner: string;
  repo: string;
  token: string;
  currentCommitSha: string;
  workflowId?: number;
  branch?: string;
}): Promise<string | null> {
  try {
    console.log(
      JSON.stringify({
        stage: 'webhook-handler',
        event: 'fetchingLastGreenCommit',
        owner: params.owner,
        repo: params.repo,
        workflowId: params.workflowId,
        branch: params.branch,
      }),
    );

    // Build the API URL - get recent successful runs
    let url = `https://api.github.com/repos/${params.owner}/${params.repo}/actions/runs?status=completed&conclusion=success&per_page=20`;
    
    if (params.branch) {
      url += `&branch=${encodeURIComponent(params.branch)}`;
    }
    
    const resp = await ghRequest(url, {
      method: 'GET',
      headers: {
        Authorization: `token ${params.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      maxBytes: 2_000_000,
    });

    if (resp.status < 200 || resp.status >= 300) {
      console.warn(
        JSON.stringify({
          stage: 'webhook-handler',
          event: 'getLastGreenCommitFailed',
          status: resp.status,
          body: resp.body.toString('utf8').slice(0, 500),
        }),
      );
      return null;
    }

    const runsJson = JSON.parse(resp.body.toString('utf8'));
    const runs = Array.isArray(runsJson?.workflow_runs) ? runsJson.workflow_runs : [];
    
    if (runs.length === 0) {
      console.log(
        JSON.stringify({
          stage: 'webhook-handler',
          event: 'noSuccessfulRunsFound',
        }),
      );
      return null;
    }

    // If we have a specific workflow ID, filter to that workflow
    let filteredRuns = runs;
    if (params.workflowId) {
      filteredRuns = runs.filter((r: any) => r?.workflow_id === params.workflowId);
      
      if (filteredRuns.length === 0) {
        console.log(
          JSON.stringify({
            stage: 'webhook-handler',
            event: 'noSuccessfulRunsForWorkflow',
            workflowId: params.workflowId,
          }),
        );
        return null;
      }
    }

    // Find the first successful run that's different from the current commit
    for (const run of filteredRuns) {
      const commitSha = run?.head_sha || run?.head_commit?.id;
      const commitShaStr = asNonEmptyString(commitSha);
      
      if (commitShaStr && commitShaStr !== params.currentCommitSha) {
        console.log(
          JSON.stringify({
            stage: 'webhook-handler',
            event: 'lastGreenCommitFound',
            lastGreenSha: commitShaStr,
            currentSha: params.currentCommitSha,
          }),
        );
        return commitShaStr;
      }
    }

    console.log(
      JSON.stringify({
        stage: 'webhook-handler',
        event: 'noDistinctGreenCommitFound',
        reason: 'All successful runs are for the current commit',
      }),
    );
    return null;
  } catch (err: any) {
    console.error(
      JSON.stringify({
        stage: 'webhook-handler',
        event: 'getLastGreenCommitError',
        error: err?.message ?? String(err),
      }),
    );
    return null;
  }
}

async function enqueueRerun(params: {
  capsuleId: string;
  attempts: number;
  orgId?: string;
  repo?: string;
  eventType?: string;
}) {
  const queueUrl = requireEnv('RERUN_QUEUE_URL', RERUN_QUEUE_URL);

  const body = JSON.stringify({
    capsuleId: params.capsuleId,
    attempts: params.attempts,
    orgId: params.orgId,
    repo: params.repo,
    eventType: params.eventType,
  });

  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: body,
      MessageAttributes: {
        capsuleId: { DataType: 'String', StringValue: params.capsuleId },
      },
    }),
  );
}

interface WebhookFilterResult {
  shouldProcess: boolean;
  reason: string;
  action?: string;
  conclusion?: string;
  eventType?: string;
  jobId?: number;
}

function shouldProcessWebhook(eventType: string, payload: any): WebhookFilterResult {
  if (eventType === 'ping') {
    return { shouldProcess: false, reason: 'Ping event', eventType };
  }

  if (eventType !== 'workflow_job') {
    return {
      shouldProcess: false,
      reason: `Ignoring event type '${eventType}' — only processing workflow_job`,
      eventType
    };
  }

  const action = payload?.action;
  const conclusion = payload?.workflow_job?.conclusion;
  const jobId = payload?.workflow_job?.id;

  if (action !== 'completed') {
    return {
      shouldProcess: false,
      reason: `workflow_job action is '${action}', not 'completed'`,
      action,
      conclusion,
      eventType,
      jobId,
    };
  }

  if (conclusion !== 'failure') {
    return {
      shouldProcess: false,
      reason: `workflow_job conclusion is '${conclusion}', not 'failure'`,
      action,
      conclusion,
      eventType,
      jobId,
    };
  }

  return {
    shouldProcess: true,
    reason: 'workflow_job completed with failure',
    action,
    conclusion,
    eventType,
    jobId,
  };
}

export const handler = async (event: ApiGatewayEvent) => {
  const startedAt = new Date().toISOString();

  try {
    requireEnv('CAPSULE_BUCKET', CAPSULE_BUCKET);
    requireEnv('CAPSULE_TABLE', CAPSULE_TABLE);
    requireEnv('GITHUB_WEBHOOK_SECRET_ARN', GITHUB_WEBHOOK_SECRET_ARN);

    console.log(
      JSON.stringify({
        stage: 'webhook-handler',
        event: 'start',
        startedAt,
        region: REGION,
        headerKeys: Object.keys(event.headers || {}),
        bodyLength: event.body?.length ?? 0,
        isBase64Encoded: !!event.isBase64Encoded,
      }),
    );

    const rawBody = event.body || '';
    const bodyBytes = event.isBase64Encoded
      ? Buffer.from(rawBody, 'base64')
      : Buffer.from(rawBody, 'utf8');

    const body = bodyBytes.toString('utf8');

    const sigHeader = getHeader(event.headers, 'x-hub-signature-256');
    const eventType = getHeader(event.headers, 'x-github-event') || 'unknown';
    const deliveryId = getHeader(event.headers, 'x-github-delivery') || null;

    const secret = await getGithubWebhookSecret();
    verifySignature(bodyBytes, sigHeader, secret);

    if (eventType === 'ping') {
      return { statusCode: 200, body: JSON.stringify({ ok: true, pong: true }) };
    }

    const payload = JSON.parse(body);

    const filterResult = shouldProcessWebhook(eventType, payload);

    console.log(
      JSON.stringify({
        stage: 'webhook-handler',
        event: 'webhookFilter',
        deliveryId,
        ...filterResult,
      }),
    );

    if (!filterResult.shouldProcess) {
      return {
        statusCode: 200,
        body: JSON.stringify({
          ok: true,
          skipped: true,
          reason: filterResult.reason,
        }),
      };
    }

    // Extract commit SHA and repo early for deduplication
    const commitShaForDedup: string | null =
      payload?.workflow_run?.head_commit?.id ??
      payload?.workflow_run?.head_sha ??
      payload?.workflow_job?.head_sha ??
      payload?.check_suite?.head_sha ??
      payload?.check_run?.head_sha ??
      payload?.after ??
      payload?.head_commit?.id ??
      null;

    const repoFullNameForDedup: string =
      payload?.repository?.full_name ?? 'unknown/unknown';

    // Deduplicate by commit SHA + repo using atomic conditional write
// This prevents race conditions where multiple webhooks arrive simultaneously
if (commitShaForDedup && repoFullNameForDedup !== 'unknown/unknown' && DEDUP_TABLE) {
  try {
    const dedupKey = `${repoFullNameForDedup}#${commitShaForDedup}`;
    const ttl = Math.floor(Date.now() / 1000) + 3600; // Expire in 1 hour
    
    // Try to atomically create dedup record
    // This will FAIL if the key already exists (another capsule for same commit)
    await ddbDoc.send(
      new PutCommand({
        TableName: DEDUP_TABLE,
        Item: {
          dedupKey,
          commitSha: commitShaForDedup,
          repo: repoFullNameForDedup,
          createdAt: new Date().toISOString(),
          ttl,
        },
        ConditionExpression: 'attribute_not_exists(dedupKey)', // ATOMIC: only succeeds if key doesn't exist
      }),
    );
    
    // If we got here, we successfully created the dedup record
    // This means we're the FIRST capsule for this commit
    console.log(
      JSON.stringify({
        stage: 'webhook-handler',
        event: 'dedupRecordCreated',
        dedupKey,
        commitSha: commitShaForDedup,
        repo: repoFullNameForDedup,
        message: 'First capsule for this commit - proceeding',
      }),
    );
  } catch (e: any) {
    // ConditionalCheckFailedException means the key already exists
    // This means another capsule for this commit already exists
    if (e.name === 'ConditionalCheckFailedException') {
      console.log(
        JSON.stringify({
          stage: 'webhook-handler',
          event: 'duplicateCommitDetected',
          commitSha: commitShaForDedup,
          repo: repoFullNameForDedup,
          deliveryId,
          message: 'Another capsule already exists for this commit - skipping',
        }),
      );
      
      return {
        statusCode: 200,
        body: JSON.stringify({
          ok: true,
          duplicate: true,
          reason: 'commit_already_processed',
          commitSha: commitShaForDedup,
          repo: repoFullNameForDedup,
        }),
      };
    }
    
    // Other errors - log but continue (better to have duplicates than miss failures)
    console.error(
      JSON.stringify({
        stage: 'webhook-handler',
        event: 'dedupCheckFailed',
        commitSha: commitShaForDedup,
        repo: repoFullNameForDedup,
        error: e?.message,
        errorCode: e?.code,
        errorName: e?.name,
        message: 'Dedup check failed - continuing anyway',
      }),
    );
  }
}

    const capsuleId = uuidv4();

    const createdAt = new Date().toISOString();

    const repoOwner =
      payload?.repository?.owner?.login ??
      payload?.repository?.owner?.name ??
      (payload?.repository?.full_name ?? 'unknown/unknown').split('/')[0] ??
      'unknown';

    const repoName =
      payload?.repository?.name ??
      (payload?.repository?.full_name ?? 'unknown/unknown').split('/')[1] ??
      'unknown';

    const originalLogKey = `${LOGS_ORIGINAL_PREFIX}${capsuleId}.log`;

    const jobId = payload?.workflow_job?.id;
    let originalLogBody = body;

    if (typeof jobId === 'number') {
      try {
        const tokenInfo = await getBestEffortInstallationToken(payload);
        if (tokenInfo) {
          const logsResp = await ghRequest(
            `https://api.github.com/repos/${repoOwner}/${repoName}/actions/jobs/${jobId}/logs`,
            {
              method: 'GET',
              headers: {
                Authorization: `token ${tokenInfo.token}`,
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
              },
              maxBytes: 2_000_000,
              followRedirects: 3,
            },
          );

          if (logsResp.status >= 200 && logsResp.status < 300) {
            const isZip = looksLikeZip(logsResp.body);
            
            if (!isZip) {
              originalLogBody = logsResp.body.toString('utf8');
              
              console.log(
                JSON.stringify({
                  stage: 'webhook-handler',
                  event: 'fetchedJobLogs',
                  capsuleId,
                  jobId,
                  logSize: originalLogBody.length,
                }),
              );
            } else {
              console.warn(
                JSON.stringify({
                  stage: 'webhook-handler',
                  event: 'jobLogsIsZip',
                  capsuleId,
                  jobId,
                  message: 'Falling back to webhook payload',
                }),
              );
            }
          } else {
            console.warn(
              JSON.stringify({
                stage: 'webhook-handler',
                event: 'fetchJobLogsFailed',
                capsuleId,
                jobId,
                status: logsResp.status,
                message: 'Falling back to webhook payload',
              }),
            );
          }
        } else {
          console.warn(
            JSON.stringify({
              stage: 'webhook-handler',
              event: 'noInstallationToken',
              capsuleId,
              jobId,
              message: 'Falling back to webhook payload',
            }),
          );
        }
      } catch (err) {
        console.error(
          JSON.stringify({
            stage: 'webhook-handler',
            event: 'fetchJobLogsError',
            capsuleId,
            jobId,
            error: (err as Error)?.message ?? String(err),
            message: 'Falling back to webhook payload',
          }),
        );
      }
    }

    await s3.send(
      new PutObjectCommand({
        Bucket: CAPSULE_BUCKET,
        Key: originalLogKey,
        Body: originalLogBody,
        ContentType: 'text/plain',
      }),
    );

    const repoFullName: string =
      payload?.repository?.full_name ?? 'unknown/unknown';

    const orgId: string =
      payload?.organization?.id?.toString() ??
      payload?.repository?.owner?.id?.toString() ??
      'unknown-org';

    const orgProject = `${orgId}#${repoFullName}`;

    const repoHttpUrl: string | null =
      payload?.repository?.clone_url ??
      payload?.repository?.ssh_url ??
      payload?.repository?.html_url ??
      null;

    const commitSha: string | null =
      payload?.workflow_run?.head_commit?.id ??
      payload?.workflow_run?.head_sha ??
      payload?.workflow_job?.head_sha ??
      payload?.check_suite?.head_sha ??
      payload?.check_run?.head_sha ??
      payload?.after ??
      payload?.head_commit?.id ??
      null;

    let failingCommand =
      asNonEmptyString(payload?.failingCommand) ??
      asNonEmptyString(payload?.capsuleci?.failingCommand) ??
      null;

    if (!failingCommand) {
      try {
        const owner = payload?.repository?.owner?.login;
        const repo = payload?.repository?.name;
        const jobId = payload?.workflow_job?.id;

        if (owner && repo && typeof jobId === 'number') {
          const tokenInfo = await getBestEffortInstallationToken(payload);
          if (tokenInfo) {
            console.log(
              JSON.stringify({
                stage: 'webhook-handler',
                event: 'inferringFromJobLogs',
                capsuleId,
                owner,
                repo,
                jobId,
              }),
            );
            failingCommand = await inferFailingCommandFromJobLogsWithToken({
              owner,
              repo,
              token: tokenInfo.token,
              jobId,
            });
            if (failingCommand) {
              console.log(
                JSON.stringify({
                  stage: 'webhook-handler',
                  event: 'inferredFromJobLogs',
                  capsuleId,
                  failingCommand,
                }),
              );
            } else {
              console.log(
                JSON.stringify({
                  stage: 'webhook-handler',
                  event: 'jobLogsInferenceReturnedNull',
                  capsuleId,
                }),
              );
            }
          } else {
            console.log(
              JSON.stringify({
                stage: 'webhook-handler',
                event: 'noInstallationToken',
                capsuleId,
              }),
            );
          }
        }
      } catch (e: any) {
        console.error(
          JSON.stringify({
            stage: 'webhook-handler',
            event: 'inferFailingCommandFromLogsFailed',
            capsuleId,
            error: e?.message ?? String(e),
          }),
        );
      }
    }

    if (!failingCommand) {
      const stepGuess = (() => {
        try {
          const steps = payload?.workflow_job?.steps as any[] | undefined;
          if (!Array.isArray(steps) || steps.length === 0) return null;
          const failingStep =
            steps.find((s) => s.conclusion === 'failure') ||
            steps[steps.length - 1];
          return (
            asNonEmptyString(failingStep?.run) ??
            asNonEmptyString(failingStep?.name)
          );
        } catch {
          return null;
        }
      })();
      failingCommand = stepGuess;
      if (failingCommand) {
        console.log(
          JSON.stringify({
            stage: 'webhook-handler',
            event: 'inferredFromStepName',
            capsuleId,
            failingCommand,
            warning: 'Using step name as fallback - may not be actual command',
          }),
        );
      }
    }

    console.log(
      JSON.stringify({
        stage: 'webhook-handler',
        event: 'extractedReplayInputs',
        capsuleId,
        repo: repoFullName,
        eventType,
        hasRepoHttpUrl: Boolean(repoHttpUrl),
        hasCommitSha: Boolean(commitSha),
        hasFailingCommand: Boolean(failingCommand),
      }),
    );

    const repoSlug = repoFullName.replace('/', '_');
    const capsuleKey = `${CAPSULE_CAPSULES_PREFIX}${repoSlug}/${capsuleId}.json`;
    const scriptKey = `${CAPSULE_SCRIPTS_PREFIX}${repoSlug}/${capsuleId}/repro.sh`;

    const status = failingCommand ? 'NEW' : 'FAILING_COMMAND_PENDING';
    const diffPending = Boolean(failingCommand);

    const capsule = {
      capsuleId,
      orgId,
      orgProject,
      repo: repoFullName,
      eventType,
      createdAt,
      env: ENV_NAME,

      status,
      capsuleKey,
      scriptKey,

      originalLogKey,
      replayLogKeys: [] as string[],
      replayAttempts: 0,
      consistencyPercent: null as number | null,
      isFlaky: null as boolean | null,

      diffPending,

      repoHttpUrl,
      commitSha,
      failingCommand,

      githubDeliveryId: deliveryId,
      rawPayload: payload,
    };

    const reproScript = `#!/usr/bin/env bash
set -euo pipefail

echo "[CapsuleCI] Reproducing CI event for capsule ${capsuleId}"
echo "Repo: ${repoFullName}"
echo "Environment: ${ENV_NAME}"
echo "Commit: ${commitSha || 'UNKNOWN_COMMIT'}"
echo

${
  failingCommand
    ? `echo "Failing command (inferred):"
echo "  ${failingCommand}"
echo
echo "TODO: implement actual repro steps."
`
    : `echo "Failing command could not be inferred yet."
echo "This capsule is saved as PENDING. Check logs/original and GitHub deliveries."
`
}
`;

    await s3.send(
      new PutObjectCommand({
        Bucket: CAPSULE_BUCKET,
        Key: capsuleKey,
        Body: JSON.stringify(capsule, null, 2),
        ContentType: 'application/json',
      }),
    );

    await s3.send(
      new PutObjectCommand({
        Bucket: CAPSULE_BUCKET,
        Key: scriptKey,
        Body: reproScript,
        ContentType: 'text/x-shellscript',
      }),
    );

    const item: Record<string, any> = {
      capsuleId,
      orgId,
      orgProject,
      repo: repoFullName,
      eventType,
      createdAt,
      env: ENV_NAME,

      status,
      capsuleKey,
      scriptKey,

      // DRIFT FIXER FIELDS - mark as GitHub-triggered
      trigger: "github",           // ← Tells diff-engine this came from GitHub
      headSha: null,               // ← Will be set below if we have a commit
      lastGreenSha: null,          // ← Will be populated below by querying GitHub

      originalLogKey,
      replayLogKeys: [] as string[],
      replayAttempts: 0,

      consistencyPercent: null as number | null,
      isFlaky: null as boolean | null,

      diffPending,
      diffInProgress: false,

      githubDeliveryId: deliveryId,
      githubJobId: payload?.workflow_job?.id ?? null,
      githubRunId: payload?.workflow_job?.run_id ?? null,

      failingCommandAttempts: 0,
    };

    const repoHttpUrlStr = asNonEmptyString(repoHttpUrl);
    if (repoHttpUrlStr) item.repoHttpUrl = repoHttpUrlStr;

    const commitShaStr = asNonEmptyString(commitSha);
    if (commitShaStr) {
      item.commitSha = commitShaStr;
      item.headSha = commitShaStr;  // ← Set headSha when we have a commit
      
      // Try to fetch the last green (successful) commit for drift detection
      const owner = payload?.repository?.owner?.login;
      const repo = payload?.repository?.name;
      const workflowId = payload?.workflow_job?.workflow_id || payload?.workflow_run?.workflow_id;
      const branch = payload?.workflow_run?.head_branch || payload?.workflow_job?.head_branch;
      
      if (owner && repo) {
        try {
          const tokenInfo = await getBestEffortInstallationToken(payload);
          if (tokenInfo) {
            item.installationId = tokenInfo.installationId;
            const lastGreenSha = await getLastGreenCommit({
              owner,
              repo,
              token: tokenInfo.token,
              currentCommitSha: commitShaStr,
              workflowId,
              branch,
            });
            
            if (lastGreenSha) {
              item.lastGreenSha = lastGreenSha;
              console.log(
                JSON.stringify({
                  stage: 'webhook-handler',
                  event: 'lastGreenShaPopulated',
                  capsuleId,
                  headSha: commitShaStr,
                  lastGreenSha,
                  installationId: tokenInfo.installationId
                }),
              );
            } else {
              console.log(
                JSON.stringify({
                  stage: 'webhook-handler',
                  event: 'lastGreenShaNotFound',
                  capsuleId,
                  message: 'No previous successful run found - drift detection may be limited',
                }),
              );
            }
          }
        } catch (err: any) {
          console.error(
            JSON.stringify({
              stage: 'webhook-handler',
              event: 'fetchLastGreenShaFailed',
              capsuleId,
              error: err?.message ?? String(err),
            }),
          );
          // Continue without lastGreenSha - not critical for capsule creation
        }
      }
    }

    const failingCommandStr = asNonEmptyString(failingCommand);
    if (failingCommandStr) {
      item.failingCommand = failingCommandStr;
      item.failingCommandInferredAt = new Date().toISOString();
    }

    await ddbDoc.send(
      new PutCommand({
        TableName: CAPSULE_TABLE,
        Item: item,
      }),
    );

    if (!failingCommandStr) {
      return {
        statusCode: 202,
        body: JSON.stringify({
          ok: true,
          capsuleId,
          pending: true,
          reason: 'Failing command could not be inferred yet',
        }),
      };
    }

    // Always enqueue for V2 replays
    const defaultAttempts = 3;
    await enqueueRerun({
      capsuleId: capsuleId,
      attempts: defaultAttempts,
      orgId,
      repo: repoFullName,
      eventType,
    });

    console.log(
      JSON.stringify({
        stage: 'webhook-handler',
        event: 'rerunEnqueued',
        capsuleId,
        attempts: defaultAttempts,
      }),
    );

    return {
      statusCode: 200,
      body: JSON.stringify({ ok: true, capsuleId }),
    };
  } catch (err: any) {
    console.error(
      JSON.stringify({
        stage: 'webhook-handler',
        event: 'error',
        error: err?.message ?? 'Unknown error',
        stack: err?.stack,
      }),
    );

    return {
      statusCode: 400,
      body: JSON.stringify({ error: err?.message ?? 'Unknown error' }),
    };
  }
};