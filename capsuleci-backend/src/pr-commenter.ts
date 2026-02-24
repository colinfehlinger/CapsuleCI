/**
 * PR Commenter Lambda
 *
 * Posts attribution results as comments on GitHub PRs.
 *
 * Part of CapsuleCI Causality V0.
 */

import crypto from 'crypto';
import https from 'https';
import { URL } from 'url';
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { PrCommenterEvent, PrCommenterResult } from './types';

// -----------------------------------------------------------------------------
// Region & Clients
// -----------------------------------------------------------------------------

const REGION =
  process.env.REGION ||
  process.env.AWS_REGION ||
  process.env.AWS_DEFAULT_REGION ||
  'us-east-1';

const secretsManager = new SecretsManagerClient({ region: REGION });

const ddb = DynamoDBDocumentClient.from(
  new DynamoDBClient({ region: REGION }),
  {
    marshallOptions: {
      removeUndefinedValues: true,
      convertEmptyValues: false,
    },
  }
);

// -----------------------------------------------------------------------------
// Environment Variables
// -----------------------------------------------------------------------------

const CAPSULE_TABLE = process.env.CAPSULE_TABLE!;
const ENV_NAME = process.env.ENV_NAME || 'dev';
const DASHBOARD_URL = process.env.DASHBOARD_URL || '';
const GITHUB_APP_ID_SECRET_ARN = process.env.GITHUB_APP_ID_SECRET_ARN || '';
const GITHUB_APP_PRIVATE_KEY_SECRET_ARN =
  process.env.GITHUB_APP_PRIVATE_KEY_SECRET_ARN || '';

// -----------------------------------------------------------------------------
// GitHub Auth
// -----------------------------------------------------------------------------

async function getSecretString(secretArn: string): Promise<string> {
  const resp = await secretsManager.send(
    new GetSecretValueCommand({ SecretId: secretArn })
  );
  if (!resp.SecretString) throw new Error(`Missing SecretString for ${secretArn}`);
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
    { iat: now - 30, exp: now + 9 * 60, iss: appId },
    privateKeyPem
  );
}

async function loadGitHubAppCreds(): Promise<{ appId: string; privateKeyPem: string } | null> {
  if (!GITHUB_APP_ID_SECRET_ARN || !GITHUB_APP_PRIVATE_KEY_SECRET_ARN) return null;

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
    if (typeof candidate === 'string' || typeof candidate === 'number') appId = String(candidate).trim();
  } catch {
    // raw string ok
  }

  let privateKeyPem = privRaw;
  try {
    const parsed = JSON.parse(privRaw);
    const candidate =
      (parsed as any).privateKey ??
      (parsed as any).PRIVATE_KEY ??
      (parsed as any).pem ??
      (parsed as any).key;
    if (typeof candidate === 'string' && candidate.includes('BEGIN')) privateKeyPem = candidate;
  } catch {
    // raw string ok
  }

  if (privateKeyPem.includes('\\n')) privateKeyPem = privateKeyPem.replace(/\\n/g, '\n');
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
    body?: string | Buffer;
    maxBytes?: number;
    followRedirects?: number;
  } = {}
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  const { method = 'GET', headers = {}, body, maxBytes = 1_000_000, followRedirects = 3 } = opts;

  const u = new URL(url);

  const reqOpts: https.RequestOptions = {
    method,
    hostname: u.hostname,
    path: u.pathname + u.search,
    headers: { 'User-Agent': 'CapsuleCI', ...headers },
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
        const nextUrl = Array.isArray(resHeaders.location) ? resHeaders.location[0] : resHeaders.location;
        res.resume();
        ghRequest(nextUrl, { method: 'GET', headers: {}, maxBytes, followRedirects: followRedirects - 1 })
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

      res.on('end', () =>
        resolve({ status, headers: resHeaders, body: Buffer.concat(chunks) })
      );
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
      maxBytes: 200_000,
    }
  );

  if (resp.status === 404) return null;
  if (resp.status < 200 || resp.status >= 300) throw new Error(`Failed to get repo installation: HTTP ${resp.status}`);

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
      maxBytes: 200_000,
    }
  );

  if (resp.status < 200 || resp.status >= 300) throw new Error(`Failed to create installation token: HTTP ${resp.status}`);

  const json = JSON.parse(resp.body.toString('utf8'));
  if (typeof json?.token !== 'string' || json.token.length < 10) throw new Error('Installation token missing from GitHub response');
  return json.token;
}

async function getTokenForRepo(owner: string, repo: string): Promise<string> {
  const creds = await loadGitHubAppCreds();
  if (!creds) throw new Error('GitHub App credentials not configured');

  const installationId = await getRepoInstallationId({
    appId: creds.appId,
    privateKeyPem: creds.privateKeyPem,
    owner,
    repo,
  });

  if (!installationId) throw new Error(`No GitHub App installation found for ${owner}/${repo}`);

  return getInstallationToken({
    appId: creds.appId,
    privateKeyPem: creds.privateKeyPem,
    installationId,
  });
}

// -----------------------------------------------------------------------------
// Find PR Number
// -----------------------------------------------------------------------------

async function findPrNumber(
  token: string,
  owner: string,
  repo: string,
  commitSha: string
): Promise<number | null> {
  const resp = await ghRequest(
    `https://api.github.com/repos/${owner}/${repo}/commits/${commitSha}/pulls`,
    {
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    }
  );

  if (resp.status < 200 || resp.status >= 300) return null;

  const prs = JSON.parse(resp.body.toString('utf8'));
  if (!Array.isArray(prs) || prs.length === 0) return null;

  const openPr = prs.find((pr: any) => pr.state === 'open');
  return openPr?.number || prs[0]?.number || null;
}

// -----------------------------------------------------------------------------
// Comment Formatting (BLAMED only)
// -----------------------------------------------------------------------------

function buildCapsuleLink(dashboardUrl: string, capsuleId: string): string {
  if (!dashboardUrl) return `Capsule ID: \`${capsuleId}\``;

  // If dashboard is a SPA with hash routing, prefer /#/capsule/<id>
  if (dashboardUrl.includes('#')) {
    const base = dashboardUrl.endsWith('/') ? dashboardUrl.slice(0, -1) : dashboardUrl;
    return `[View Capsule Details](${base}#/capsule/${capsuleId})`;
  }

  // Fallback: query-param based
  return `[View Capsule Details](${dashboardUrl}?capsuleId=${capsuleId})`;
}

function getFailureTypeEmoji(failureClass?: string): string {
  switch (failureClass) {
    case 'ASSERTION_FAILURE':
      return '🐞';
    case 'TIMEOUT':
      return '⏱️';
    case 'DEPENDENCY_ERROR':
      return '📦';
    case 'INFRASTRUCTURE_ERROR':
      return '🧨';
    case 'SYNTAX_ERROR':
      return '⚠️';
    default:
      return '❓';
  }
}

function getFailureTypeLabel(failureClass?: string): string {
  switch (failureClass) {
    case 'ASSERTION_FAILURE':
      return 'Assertion Failure';
    case 'TIMEOUT':
      return 'Timeout';
    case 'DEPENDENCY_ERROR':
      return 'Dependency Error';
    case 'INFRASTRUCTURE_ERROR':
      return 'Infrastructure Error';
    case 'SYNTAX_ERROR':
      return 'Syntax Error';
    case 'UNKNOWN':
      return 'Unknown';
    default:
      return 'Not Classified';
  }
}

function formatBlamedComment(
  event: PrCommenterEvent,
  dashboardUrl: string,
  capsule: any
): string {
  const { reason, confidence, details, capsuleId } = event;

  const capsuleLink = buildCapsuleLink(dashboardUrl, capsuleId);

  // Extract failure classification and consistency data
  const failureClass = capsule.failureClass;
  const isFlaky = capsule.isFlaky === true;
  const consistencyPercent = typeof capsule.consistencyPercent === 'number' 
    ? capsule.consistencyPercent 
    : undefined;
  const headReplayExitCodes = capsule.headReplayExitCodes || [];
  const greenReplayExitCodes = capsule.greenReplayExitCodes || [];

  // Determine failure category
  const failureEmoji = getFailureTypeEmoji(failureClass);
  const failureLabel = getFailureTypeLabel(failureClass);

  // Determine if deterministic or flaky
  const isDeterministic = !isFlaky && consistencyPercent !== undefined && consistencyPercent >= 80;
  
  let categoryEmoji = '🔍';
  let categoryLabel = 'Likely caused by this PR';
  
  if (isDeterministic) {
    categoryEmoji = '🐞';
    categoryLabel = 'Deterministic code bug';
  } else if (isFlaky) {
    categoryEmoji = '🎲';
    categoryLabel = 'Possibly flaky';
  }

  const confidenceEmoji = confidence === 'HIGH' ? '🔴' : '🟠';
  const signatureInfo =
    (details as any)?.signatureSimilarity !== undefined
      ? `\n- Signature similarity: ${Math.round(((details as any).signatureSimilarity as number) * 100)}%`
      : '';

  const signaturesMatch = Boolean((details as any)?.signaturesMatch);

  // Build replay summary
  const headFailCount = headReplayExitCodes.filter((code: number) => code !== 0).length;
  const headTotalCount = headReplayExitCodes.length || 3;
  const greenFailCount = greenReplayExitCodes.filter((code: number) => code !== 0).length;
  const greenTotalCount = greenReplayExitCodes.length || 3;

  const replaySummary = consistencyPercent !== undefined
    ? `(${headFailCount}/${headTotalCount} replays failed)`
    : '';

  // NEW: Root cause section (if available)
  let rootCauseSection = '';
  if (capsule.rootCause && capsule.rootCause.confidence !== 'LOW') {
    const rc = capsule.rootCause;
    const topFile = rc.changedFiles && rc.changedFiles[0];
    
    if (topFile) {
      rootCauseSection = `

### 🔍 Root Cause Analysis

**${rc.confidence} Confidence**

**Breaking Change:**
\`${topFile.path}\` (${topFile.additions} additions, ${topFile.deletions} deletions)

${rc.explanation}

**Suggested Fix:**
${rc.suggestedFix}
`;
    }
  }

  return `## ❌ CI Failed

${categoryEmoji} **${categoryLabel}** ${replaySummary}
${rootCauseSection}

### ${failureEmoji} Failure Type: ${failureLabel}

${consistencyPercent !== undefined 
  ? `**Consistency:** ${consistencyPercent}% ${isDeterministic ? '(Deterministic)' : isFlaky ? '(Flaky)' : ''}` 
  : ''}

### 📊 Analysis

| Commit | Replay Result | Details |
|--------|---------------|---------|
| Last known good | ✅ **PASSED** | ${greenFailCount}/${greenTotalCount} runs passed |
| This PR (HEAD) | ❌ **FAILED** | ${headFailCount}/${headTotalCount} runs failed |

${consistencyPercent !== undefined 
  ? `- **Reproducibility:** ${consistencyPercent}% consistent across replays`
  : ''}
- **Error signatures match:** ${signaturesMatch ? '✅ Yes' : '⚠️ Partial'}${signatureInfo}
- **Confidence:** ${confidence}

### 💡 Summary
${reason}

---
📦 ${capsuleLink}

<sub>🤖 Powered by CapsuleCI Causality</sub>`;
}

// -----------------------------------------------------------------------------
// Post Comment
// -----------------------------------------------------------------------------

async function postPrComment(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  body: string
): Promise<void> {
  const resp = await ghRequest(
    `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments`,
    {
      method: 'POST',
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ body }),
    }
  );

  if (resp.status < 200 || resp.status >= 300) {
    const errorBody = resp.body.toString('utf8').slice(0, 500);
    throw new Error(`Failed to post comment: HTTP ${resp.status} - ${errorBody}`);
  }
}

// -----------------------------------------------------------------------------
// Update Capsule with Comment Status
// -----------------------------------------------------------------------------

async function updateCapsuleCommentStatus(
  capsuleId: string,
  prNumber: number | null,
  commented: boolean,
  error?: string
): Promise<void> {
  const timestamp = new Date().toISOString();

  const updateParts = [
    'SET prCommentedAt = :ts',
    'prCommented = :commented',
    'updatedAt = :ts',
  ];

  const values: Record<string, any> = {
    ':ts': timestamp,
    ':commented': commented,
  };

  if (commented) updateParts.push('#st = :st');

  if (prNumber !== null) {
    updateParts.push('prNumber = :prNum');
    values[':prNum'] = prNumber;
  }

  if (error) {
    updateParts.push('prCommentError = :err');
    values[':err'] = error.slice(0, 1000);
  }

  await ddb.send(
    new UpdateCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
      UpdateExpression: updateParts.join(', '),
      ExpressionAttributeNames: commented ? { '#st': 'status' } : undefined,
      ExpressionAttributeValues: {
        ...values,
        ...(commented ? { ':st': 'PR_COMMENTED' } : {}),
      },
    })
  );
}

// -----------------------------------------------------------------------------
// Lambda Handler
// -----------------------------------------------------------------------------

export async function handler(event: PrCommenterEvent): Promise<PrCommenterResult> {
  console.log(JSON.stringify({ stage: 'pr-commenter', event: 'invoked', payload: event }));

  const { capsuleId } = event;

  if (!capsuleId) throw new Error('Missing capsuleId in event');

  // Guard: we only comment on BLAMED
  if (event.verdict !== 'BLAMED') {
    console.log(
      JSON.stringify({
        stage: 'pr-commenter',
        event: 'skippingNonBlamedVerdict',
        capsuleId,
        verdict: event.verdict,
      })
    );
    return { capsuleId, commented: false };
  }

  try {
    const response = await ddb.send(
      new GetCommand({ TableName: CAPSULE_TABLE, Key: { capsuleId } })
    );
    if (!response.Item) throw new Error(`Capsule not found: ${capsuleId}`);

    const capsule: any = response.Item;

    // ✅ Idempotency: don't double comment (support both flags)
    if (capsule.prCommented === true || capsule.status === 'PR_COMMENTED') {
      console.log(
        JSON.stringify({
          stage: 'pr-commenter',
          event: 'skippedAlreadyCommented',
          capsuleId,
          prNumber: capsule.prNumber ?? null,
          status: capsule.status ?? null,
        })
      );
      return {
        capsuleId,
        commented: true,
        prNumber: typeof capsule.prNumber === 'number' ? capsule.prNumber : undefined,
      };
    }

    // Repo parsing
    const orgId = String(capsule.orgId || '');
    const repoFull = String(capsule.repo || '');
    const commitSha = String(capsule.commitSha || '');

    let owner = '';
    let repo = '';
    if (repoFull.includes('/')) {
      [owner, repo] = repoFull.split('/');
    } else {
      owner = orgId;
      repo = repoFull;
    }
    if (!owner || !repo) throw new Error(`Invalid repo format: ${repoFull}`);

    // Auth
    const token = await getTokenForRepo(owner, repo);

    // PR number
    let prNumber: number | null = null;
    if (typeof capsule.prNumber === 'number') {
      prNumber = capsule.prNumber;
    } else if (commitSha) {
      prNumber = await findPrNumber(token, owner, repo, commitSha);
    }

    if (!prNumber) {
      await updateCapsuleCommentStatus(capsuleId, null, false, 'No PR found for commit');
      return { capsuleId, commented: false, error: 'No PR found for commit' };
    }

    // UPDATED: Pass capsule data to formatBlamedComment
    const commentBody = formatBlamedComment(event, DASHBOARD_URL, capsule);
    await postPrComment(token, owner, repo, prNumber, commentBody);

    await updateCapsuleCommentStatus(capsuleId, prNumber, true);

    console.log(JSON.stringify({ stage: 'pr-commenter', event: 'complete', capsuleId, prNumber, commented: true }));

    return { capsuleId, commented: true, prNumber };
  } catch (error: any) {
    const msg = error?.message ?? String(error);
    console.error(JSON.stringify({ stage: 'pr-commenter', event: 'error', capsuleId, error: msg, stack: error?.stack }));

    try {
      await updateCapsuleCommentStatus(capsuleId, null, false, msg);
    } catch {
      // ignore secondary
    }

    return { capsuleId, commented: false, error: msg };
  }
}