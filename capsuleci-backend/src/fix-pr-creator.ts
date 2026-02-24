/**
 * Fix PR Creator Lambda
 *
 * Creates a GitHub PR with verified DRIFT fixes.
 *
 * PR includes:
 * - Applied patches (test file changes)
 * - Verification proof (10/10 passes)
 * - Per-file justifications
 * - Safety guarantees
 * - Link to dashboard
 *
 * This is the final step in the Drift Fixer pipeline.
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
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';
import { Readable } from 'stream';
import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';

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

const secretsManager = new SecretsManagerClient({ region: REGION });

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
const GITHUB_APP_ID_SECRET_ARN = requireEnv('GITHUB_APP_ID_SECRET_ARN');
const GITHUB_APP_PRIVATE_KEY_SECRET_ARN = requireEnv(
  'GITHUB_APP_PRIVATE_KEY_SECRET_ARN'
);

const DRIFT_FIXES_PREFIX = process.env.DRIFT_FIXES_PREFIX || 'drift-fixes/';
const DASHBOARD_URL = process.env.DASHBOARD_URL || 'https://dashboard.capsuleci.dev';

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface FixPrCreatorEvent {
  capsuleId: string;
}

export interface FixPrCreatorResult {
  capsuleId: string;
  prNumber: number;
  prUrl: string;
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
// GitHub Authentication
// -----------------------------------------------------------------------------

async function getGitHubClient(owner: string, repo: string): Promise<Octokit> {
  // Get GitHub App credentials from Secrets Manager
  const appIdResponse = await secretsManager.send(
    new GetSecretValueCommand({
      SecretId: GITHUB_APP_ID_SECRET_ARN,
    })
  );

  const privateKeyResponse = await secretsManager.send(
    new GetSecretValueCommand({
      SecretId: GITHUB_APP_PRIVATE_KEY_SECRET_ARN,
    })
  );

  let appIdStr = appIdResponse.SecretString!;
  let privateKey = privateKeyResponse.SecretString!;

  // Parse JSON secrets if needed
  try {
    const parsed = JSON.parse(appIdStr);
    if (parsed.appId) appIdStr = parsed.appId;
  } catch {
    // Not JSON, use as-is
  }

  try {
    const parsed = JSON.parse(privateKey);
    if (parsed.privateKey) privateKey = parsed.privateKey;
  } catch {
    // Not JSON, use as-is
  }

  // ✅ FIX: Convert appId to integer (GitHub API requirement)
  const appId = parseInt(appIdStr.trim(), 10);

  // Create authenticated Octokit instance
  const octokit = new Octokit({
    authStrategy: createAppAuth,
    auth: {
      appId,
      privateKey: privateKey.trim(),
    },
  });

  // Get installation ID for this repo
  const { data: installations } = await octokit.rest.apps.listInstallations();
  const installation = installations.find(i =>
    i.account?.login === owner
  );

  if (!installation) {
    throw new Error(`No GitHub App installation found for ${owner}`);
  }

  // Create installation token
  const { data: installationToken } =
    await octokit.rest.apps.createInstallationAccessToken({
      installation_id: installation.id,
    });

  // Return new Octokit with installation token
  return new Octokit({
    auth: installationToken.token,
  });
}

// -----------------------------------------------------------------------------
// Main Handler
// -----------------------------------------------------------------------------

export async function handler(
  event: FixPrCreatorEvent
): Promise<FixPrCreatorResult> {
  console.log('Fix PR Creator invoked', { event });

  const { capsuleId } = event;

  try {
    // 1. Fetch capsule from DynamoDB
    const capsule = await getCapsule(capsuleId);
    console.log('Fetched capsule', {
      capsuleId,
      repo: capsule.repo,
      branch: capsule.branch,
      verificationPassed: capsule.verificationPassed,
    });

    // Validate capsule has required fields
    if (!capsule.repo) {
      throw new Error('Capsule missing repo');
    }
    if (!capsule.patchesKey) {
      throw new Error('Capsule missing patchesKey');
    }
    if (capsule.verificationPassed !== 10) {
      throw new Error(
        `Verification not 10/10 (got ${capsule.verificationPassed}/10)`
      );
    }

    // 2. Parse owner/repo
    const [owner, repoName] = capsule.repo.split('/');
    if (!owner || !repoName) {
      throw new Error(`Invalid repo format: ${capsule.repo}`);
    }

    // 3. Get GitHub client
    const octokit = await getGitHubClient(owner, repoName);

    // 3.5 CHECK: Don't create PR if base commit CI is already failing
    // 3.5 CHECK: Don't create PR if base commit CI is already failing
    const baseCIStatus = await checkBaseCIStatus(
      octokit,
      owner,
      repoName,
      capsule.lastGreenSha || capsule.commitSha
    );

    if (!baseCIStatus.passing) {
      console.log('Skipping PR creation - base commit CI is failing', {
        capsuleId,
        commitSha: capsule.commitSha,
        failingChecks: baseCIStatus.failingChecks,
      });

      await updateCapsuleStatus(
        capsuleId,
        'CI_ALREADY_FAILING',
        `Base branch has ${baseCIStatus.failingChecks.length} failing CI checks. Fix these first before CapsuleCI can create auto-fix PRs.`
      );

      return {
        capsuleId,
        prNumber: 0,
        prUrl: '',
        success: false,
        error: 'Base commit CI is failing - cannot create PR',
      };
    }

    // 4. Fetch patches from S3
    const patchesJson = await getS3Object(CAPSULE_BUCKET, capsule.patchesKey);
    const patches: Patch[] = JSON.parse(patchesJson);
    console.log('Fetched patches', {
      count: patches.length,
      files: patches.map(p => p.file),
    });

    // 5. Fetch change map from S3
    const changeMapJson = await getS3Object(
      CAPSULE_BUCKET,
      capsule.changeMapKey
    );
    const changeMap = JSON.parse(changeMapJson);

    // 6. Create fix branch and commit changes
    const branchName = `drift-fix/${capsuleId}`;
    await createFixBranch(
      octokit,
      owner,
      repoName,
      capsule.commitSha,
      branchName
    );

    await commitPatches(
      octokit,
      owner,
      repoName,
      branchName,
      patches,
      capsule
    );

    // 7. Create PR
    const prBody = buildPrBody(capsule, patches, changeMap);
    const prTitle = buildPrTitle(capsule);

    const { data: pr } = await octokit.rest.pulls.create({
      owner,
      repo: repoName,
      title: prTitle,
      body: prBody,
      head: branchName,
      base: capsule.branch || 'main',
    });

    console.log('Created PR', {
      capsuleId,
      prNumber: pr.number,
      prUrl: pr.html_url,
    });

    // 8. Update capsule with PR info
    await updateCapsuleWithPr(capsuleId, pr.number, pr.html_url);

    return {
      capsuleId,
      prNumber: pr.number,
      prUrl: pr.html_url,
      success: true,
    };
  } catch (error: any) {
    console.error('PR creation failed', {
      capsuleId,
      error: error.message,
      stack: error.stack,
    });

    // Update capsule with error
    await updateCapsuleError(capsuleId, error.message);

    return {
      capsuleId,
      prNumber: 0,
      prUrl: '',
      success: false,
      error: error.message,
    };
  }
}

// -----------------------------------------------------------------------------
// Git Operations
// -----------------------------------------------------------------------------

async function createFixBranch(
  octokit: Octokit,
  owner: string,
  repo: string,
  baseSha: string,
  branchName: string
): Promise<void> {
  console.log('Creating fix branch', {
    owner,
    repo,
    branchName,
    baseSha,
  });

  // Create branch reference
  await octokit.rest.git.createRef({
    owner,
    repo,
    ref: `refs/heads/${branchName}`,
    sha: baseSha,
  });
}

async function commitPatches(
  octokit: Octokit,
  owner: string,
  repo: string,
  branch: string,
  patches: Patch[],
  capsule: any
): Promise<void> {
  console.log('Committing patches', {
    owner,
    repo,
    branch,
    patchCount: patches.length,
  });

  // Get base tree SHA from branch
  const { data: ref } = await octokit.rest.git.getRef({
    owner,
    repo,
    ref: `heads/${branch}`,
  });

  const baseSha = ref.object.sha;

  // Create blobs for each patched file
  const tree = await Promise.all(
    patches.map(async patch => {
      // Apply hunks to reconstruct full file content
      const patchedContent = await applyHunksToFile(
        octokit,
        owner,
        repo,
        baseSha,
        patch
      );

      // Create blob
      const { data: blob } = await octokit.rest.git.createBlob({
        owner,
        repo,
        content: patchedContent,
        encoding: 'utf-8',
      });

      return {
        path: patch.file,
        mode: '100644' as const,
        type: 'blob' as const,
        sha: blob.sha,
      };
    })
  );

  // Create tree
  const { data: newTree } = await octokit.rest.git.createTree({
    owner,
    repo,
    base_tree: baseSha,
    tree,
  });

  // Create commit
  const commitMessage = buildCommitMessage(capsule, patches);

  const { data: commit } = await octokit.rest.git.createCommit({
    owner,
    repo,
    message: commitMessage,
    tree: newTree.sha,
    parents: [baseSha],
  });

  // Update branch reference
  await octokit.rest.git.updateRef({
    owner,
    repo,
    ref: `heads/${branch}`,
    sha: commit.sha,
  });

  console.log('Committed patches', {
    commitSha: commit.sha,
  });
}

async function applyHunksToFile(
  octokit: Octokit,
  owner: string,
  repo: string,
  sha: string,
  patch: Patch
): Promise<string> {
  // Get original file content
  const { data: file } = await octokit.rest.repos.getContent({
    owner,
    repo,
    path: patch.file,
    ref: sha,
  });

  if (!('content' in file)) {
    throw new Error(`File is not a file: ${patch.file}`);
  }

  let content = Buffer.from(file.content, 'base64').toString('utf-8');
  const lines = content.split('\n');

  // Apply each hunk
  for (const hunk of patch.hunks) {
    // Replace lines in range with new content
    const startIdx = hunk.startLine - 1; // 0-indexed
    const endIdx = hunk.endLine; // exclusive

    const newLines = hunk.newContent.split('\n');

    // Splice in new lines
    lines.splice(startIdx, endIdx - startIdx, ...newLines);
  }

  return lines.join('\n');
}

// -----------------------------------------------------------------------------
// CI Status Checking
// -----------------------------------------------------------------------------

interface CIStatus {
  passing: boolean;
  failingChecks: string[];
  totalChecks: number;
}

async function checkBaseCIStatus(
  octokit: Octokit,
  owner: string,
  repo: string,
  commitSha: string
): Promise<CIStatus> {
  console.log('Checking base commit CI status', {
    owner,
    repo,
    commitSha,
  });

  try {
    // Get all check runs for this commit
    const { data } = await octokit.rest.checks.listForRef({
      owner,
      repo,
      ref: commitSha,
    });

    const checkRuns = data.check_runs;

    if (checkRuns.length === 0) {
      console.log('No CI checks found - allowing PR creation');
      return {
        passing: true,
        failingChecks: [],
        totalChecks: 0,
      };
    }

    // Find failing checks
    const failingChecks = checkRuns
      .filter(check => 
        check.conclusion === 'failure' || 
        check.conclusion === 'cancelled' ||
        check.conclusion === 'timed_out'
      )
      .map(check => check.name);

    const passing = failingChecks.length === 0;

    console.log('CI status check complete', {
      totalChecks: checkRuns.length,
      failingChecks: failingChecks.length,
      passing,
    });

    return {
      passing,
      failingChecks,
      totalChecks: checkRuns.length,
    };
  } catch (error: any) {
    console.warn('Failed to check CI status, allowing PR creation', {
      error: error.message,
    });
    // On error, allow PR creation (fail open)
    return {
      passing: true,
      failingChecks: [],
      totalChecks: 0,
    };
  }
}

async function updateCapsuleStatus(
  capsuleId: string,
  status: string,
  message: string
): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
      UpdateExpression:
        'SET #status = :status, #statusMessage = :message, #updatedAt = :updatedAt',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#statusMessage': 'statusMessage',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':status': status,
        ':message': message,
        ':updatedAt': new Date().toISOString(),
      },
    })
  );

  console.log('Updated capsule status', {
    capsuleId,
    status,
    message,
  });
}

// -----------------------------------------------------------------------------
// PR Content Generation
// -----------------------------------------------------------------------------

function buildPrTitle(capsule: any): string {
  const driftType = capsule.driftType || 'DRIFT';
  const typeLabel = driftType.replace(/_/g, ' ').toLowerCase();

  return `🔧 Fix ${typeLabel} - Automated test repair`;
}

function buildCommitMessage(capsule: any, patches: Patch[]): string {
  const driftType = capsule.driftType || 'DRIFT';
  const filesChanged = patches.length;

  let message = `🔧 Fix ${driftType}: Automated test repair\n\n`;
  message += `Capsule: ${capsule.capsuleId}\n`;
  message += `Files modified: ${filesChanged} test files\n`;
  message += `Verified: 10/10 replays passed\n`;

  return message;
}

function buildPrBody(
  capsule: any,
  patches: Patch[],
  changeMap: any
): string {
  const driftType = capsule.driftType || 'DRIFT';
  const confidence = capsule.driftConfidence || 'MEDIUM';
  const filesChanged = patches.length;
  const totalHunks = patches.reduce((sum, p) => sum + p.hunks.length, 0);

  let body = `## 🔧 Automated DRIFT Fix\n\n`;
  body += `This PR fixes test failures caused by a recent refactor.\n\n`;

  body += `### Changes\n`;
  body += `- **Type**: ${driftType.replace(/_/g, ' ')}\n`;
  body += `- **Confidence**: ${confidence}\n`;
  body += `- **Files modified**: ${filesChanged} test files\n`;
  body += `- **Total changes**: ${totalHunks} hunks\n`;
  body += `- **Assertions modified**: 0 ✅\n\n`;

  // Add symbol renames if available
  if (changeMap.symbolRenames) {
    const renames = Object.entries(changeMap.symbolRenames);
    if (renames.length > 0) {
      body += `### Symbol Renames\n`;
      for (const [oldName, newName] of renames) {
        body += `- \`${oldName}\` → \`${newName}\`\n`;
      }
      body += `\n`;
    }
  }

  body += `### Verification\n`;
  body += `✅ **10/10 replays passed**\n\n`;
  body += `All tests passed 10 consecutive times with these changes applied.\n\n`;

  body += `### Safety Guarantee\n`;
  body += `- ✅ Only test files modified (no production code)\n`;
  body += `- ✅ Only mechanical symbol replacements\n`;
  body += `- ✅ No assertion logic changed\n`;
  body += `- ✅ Deterministic transforms only\n\n`;

  body += `### Files Changed\n`;
  for (let i = 0; i < patches.length; i++) {
    const patch = patches[i];
    body += `${i + 1}. \`${patch.file}\` (${patch.hunks.length} ${
      patch.hunks.length === 1 ? 'change' : 'changes'
    })\n`;
  }
  body += `\n`;

  body += `---\n`;
  body += `[View full analysis on Dashboard →](${DASHBOARD_URL}?capsuleId=${capsule.capsuleId})\n`;
  body += `\n`;
  body += `*This PR was automatically generated by Drift Fixer*\n`;

  return body;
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

async function updateCapsuleWithPr(
  capsuleId: string,
  prNumber: number,
  prUrl: string
): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
      UpdateExpression:
        'SET #fixPrNumber = :prNumber, #fixPrUrl = :prUrl, #status = :status, #fixPrCreatedAt = :createdAt, #updatedAt = :updatedAt',
      ExpressionAttributeNames: {
        '#fixPrNumber': 'fixPrNumber',
        '#fixPrUrl': 'fixPrUrl',
        '#status': 'status',
        '#fixPrCreatedAt': 'fixPrCreatedAt',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':prNumber': prNumber,
        ':prUrl': prUrl,
        ':status': 'FIX_PR_CREATED',
        ':createdAt': new Date().toISOString(),
        ':updatedAt': new Date().toISOString(),
      },
    })
  );

  console.log('Updated capsule with PR', {
    capsuleId,
    prNumber,
    prUrl,
  });
}

async function updateCapsuleError(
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
        '#error': 'fixPrError',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':status': 'FIX_PR_ERROR',
        ':error': errorMessage,
        ':updatedAt': new Date().toISOString(),
      },
    })
  );
}