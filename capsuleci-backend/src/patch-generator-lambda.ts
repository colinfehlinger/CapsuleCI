/**
 * Patch Generator Lambda
 * 
 * Applies AST-based transformations to generate patches for test files.
 * 
 * Flow:
 * 1. Fetch capsule from DynamoDB
 * 2. Get ChangeMap from S3
 * 3. Clone repo at headSha
 * 4. Find affected test files
 * 5. Generate patches using AST transformations
 * 6. Store patches in S3
 * 7. Update status to PATCH_GENERATION_COMPLETE
 */

import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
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
import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import { generatePatches } from './patch-generator';
import type { ChangeMap, Patch, Language } from './types';
import { detectLanguage } from './types';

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
const GITHUB_APP_PRIVATE_KEY_SECRET_ARN = requireEnv('GITHUB_APP_PRIVATE_KEY_SECRET_ARN');

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface PatchGeneratorEvent {
  capsuleId: string;
}

export interface PatchGeneratorResult {
  success: boolean;
  capsuleId: string;
  patchCount: number;
  patchesKey?: string;
  error?: string;
}

// -----------------------------------------------------------------------------
// GitHub Authentication
// -----------------------------------------------------------------------------

async function getGitHubInstallationToken(owner: string, repo: string): Promise<string> {
  // Get GitHub App credentials from Secrets Manager
  const [appIdResponse, privateKeyResponse] = await Promise.all([
    secretsManager.send(
      new GetSecretValueCommand({
        SecretId: GITHUB_APP_ID_SECRET_ARN,
      })
    ),
    secretsManager.send(
      new GetSecretValueCommand({
        SecretId: GITHUB_APP_PRIVATE_KEY_SECRET_ARN,
      })
    ),
  ]);

  let appId = appIdResponse.SecretString!;
  let privateKey = privateKeyResponse.SecretString!;

  // Parse if JSON
  try {
    const parsed = JSON.parse(appId);
    if (parsed.appId) appId = parsed.appId;
  } catch {}

  try {
    const parsed = JSON.parse(privateKey);
    if (parsed.privateKey) privateKey = parsed.privateKey;
  } catch {}

  // Create authenticated Octokit instance
  const octokit = new Octokit({
    authStrategy: createAppAuth,
    auth: {
      appId: appId.trim(),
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

  return installationToken.token;
}

// -----------------------------------------------------------------------------
// Main Handler
// -----------------------------------------------------------------------------

export async function handler(event: PatchGeneratorEvent): Promise<PatchGeneratorResult> {
  console.log('Patch Generator invoked', { event });

  const { capsuleId } = event;
  let workspaceDir: string | null = null;

  try {
    // 1. Fetch capsule from DynamoDB
    const capsule = await getCapsule(capsuleId);
    console.log('Fetched capsule', {
      capsuleId,
      status: capsule.status,
      changeMapKey: capsule.changeMapKey,
    });

    if (!capsule.changeMapKey) {
      throw new Error('Capsule has no changeMapKey');
    }

    // 2. Get ChangeMap from S3
    const changeMapContent = await getS3Object(CAPSULE_BUCKET, capsule.changeMapKey);
    const changeMap: ChangeMap = JSON.parse(changeMapContent);
    
    console.log('Fetched ChangeMap', {
  capsuleId,
  symbolRenames: changeMap.symbolRenames.length,
  jsImportChanges: changeMap.jsImportChanges.length,
  pyImportChanges: changeMap.pyImportChanges.length,
  jsSignatureChanges: changeMap.jsSignatureChanges?.length || 0,  // ← ADD THIS
  pySignatureChanges: changeMap.pySignatureChanges?.length || 0,  // ← ADD THIS
});

// Also log the actual signature changes
if (changeMap.jsSignatureChanges && changeMap.jsSignatureChanges.length > 0) {
  console.log('JS Signature Changes detected:', JSON.stringify(changeMap.jsSignatureChanges, null, 2));
}

    // 3. Clone repo at headSha
    workspaceDir = `/tmp/patchgen-${capsuleId}`;
    
    if (fs.existsSync(workspaceDir)) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }

    console.log('Cloning repository', {
      capsuleId,
      repo: capsule.repo,
      headSha: capsule.headSha,
    });

    await cloneRepository(capsule.repoHttpUrl || `https://github.com/${capsule.repo}.git`, workspaceDir, capsule.headSha);

    // 4. Find affected test files
    const testFiles = await findAffectedTestFiles(capsule, workspaceDir);
    
    console.log('Found affected test files', {
      capsuleId,
      testFiles: testFiles.length,
      files: testFiles,
    });

    if (testFiles.length === 0) {
      console.log('No test files to patch');
      
      await updateCapsuleStatus(capsuleId, 'PATCH_GENERATION_COMPLETE', {
        patchesKey: null,
      });

      return {
        success: true,
        capsuleId,
        patchCount: 0,
      };
    }

    // 5. Generate patches using AST transformations
    console.log('Generating patches with AST transformations', {
      capsuleId,
      testFiles: testFiles.length,
    });

    const patches = await generatePatches(changeMap, testFiles, workspaceDir);

    console.log('Patches generated', {
      capsuleId,
      patchCount: patches.length,
      totalHunks: patches.reduce((sum, p) => sum + p.hunks.length, 0),
    });

    if (patches.length === 0) {
      console.log('No patches generated');
      
      await updateCapsuleStatus(capsuleId, 'PATCH_GENERATION_COMPLETE', {
        patchesKey: null,
      });

      return {
        success: true,
        capsuleId,
        patchCount: 0,
      };
    }

    // 6. Store patches in S3
    const patchesKey = `patches/${capsuleId}/patches.json`;
    
    await s3.send(
      new PutObjectCommand({
        Bucket: CAPSULE_BUCKET,
        Key: patchesKey,
        Body: JSON.stringify(patches, null, 2),
        ContentType: 'application/json',
      })
    );

    console.log('Patches stored in S3', {
      capsuleId,
      key: patchesKey,
      patchCount: patches.length,
    });

    // Store individual patch files for easy viewing
    for (const patch of patches) {
      const patchFileKey = `patches/${capsuleId}/${patch.file}.patch`;
      const patchContent = generateUnifiedDiff(patch);
      
      await s3.send(
        new PutObjectCommand({
          Bucket: CAPSULE_BUCKET,
          Key: patchFileKey,
          Body: patchContent,
          ContentType: 'text/plain',
        })
      );
    }

    // 7. Update capsule status
    await updateCapsuleStatus(capsuleId, 'PATCH_GENERATION_COMPLETE', {
      patchesKey,
      patchCount: patches.length,
    });

    console.log('Patch generation complete', {
      capsuleId,
      patchCount: patches.length,
      status: 'PATCH_GENERATION_COMPLETE',
    });

    // Cleanup
    if (workspaceDir && fs.existsSync(workspaceDir)) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }

    return {
      success: true,
      capsuleId,
      patchCount: patches.length,
      patchesKey,
    };

  } catch (error: any) {
    console.error('Patch generation failed', {
      capsuleId,
      error: error.message,
      stack: error.stack,
    });

    // Cleanup on error
    if (workspaceDir && fs.existsSync(workspaceDir)) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }

    // Update capsule with error
    await updateCapsuleStatus(capsuleId, 'PATCH_GENERATION_FAILED', {
      patchError: error.message,
    });

    return {
      success: false,
      capsuleId,
      patchCount: 0,
      error: error.message,
    };
  }
}

// -----------------------------------------------------------------------------
// Helper Functions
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

async function updateCapsuleStatus(
  capsuleId: string,
  status: string,
  additionalFields: Record<string, any> = {}
): Promise<void> {
  const updateExpression: string[] = ['#status = :status', '#updatedAt = :updatedAt'];
  const expressionAttributeNames: Record<string, string> = {
    '#status': 'status',
    '#updatedAt': 'updatedAt',
  };
  const expressionAttributeValues: Record<string, any> = {
    ':status': status,
    ':updatedAt': new Date().toISOString(),
  };

  // Add additional fields
  Object.keys(additionalFields).forEach((key, index) => {
    const attrName = `#field${index}`;
    const attrValue = `:value${index}`;
    
    updateExpression.push(`${attrName} = ${attrValue}`);
    expressionAttributeNames[attrName] = key;
    expressionAttributeValues[attrValue] = additionalFields[key];
  });

  await ddb.send(
    new UpdateCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
      UpdateExpression: `SET ${updateExpression.join(', ')}`,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues,
    })
  );
}

async function cloneRepository(
  repoUrl: string,
  targetDir: string,
  sha: string
): Promise<void> {
  // Extract owner/repo from URL
  // repoUrl format: https://github.com/owner/repo.git
  const match = repoUrl.match(/github\.com[:/]([^/]+)\/([^/.]+)/);
  if (!match) {
    throw new Error(`Invalid GitHub URL: ${repoUrl}`);
  }

  const owner = match[1];
  const repo = match[2];

  // Get installation token
  const token = await getGitHubInstallationToken(owner, repo);

  // Build authenticated URL
  const authenticatedUrl = `https://x-access-token:${token}@github.com/${owner}/${repo}.git`;

  // Clone with depth 1 for speed
  execSync(`git clone --depth 1 ${authenticatedUrl} ${targetDir}`, {
    stdio: 'pipe',
  });

  // Fetch the specific commit
  execSync(`git fetch origin ${sha}`, {
    cwd: targetDir,
    stdio: 'pipe',
  });

  // Checkout the commit
  execSync(`git checkout ${sha}`, {
    cwd: targetDir,
    stdio: 'pipe',
  });
}

async function findAffectedTestFiles(
  capsule: any,
  repoPath: string
): Promise<string[]> {
  const testFiles = new Set<string>();

  // Get test files from original failure logs if available
  if (capsule.originalLogKey) {
    try {
      const logContent = await getS3Object(CAPSULE_BUCKET, capsule.originalLogKey);
      
      // Parse test file names from logs (simple regex extraction)
      const testFileMatches = logContent.matchAll(/(?:FAIL|PASS|ERROR)\s+(.+?\.(?:test|spec)\.\w+)/g);
      for (const match of testFileMatches) {
        testFiles.add(match[1]);
      }
    } catch (error) {
      console.warn('Could not parse test files from logs', error);
    }
  }

  // ALWAYS scan for test files, don't just rely on logs
  const commonTestDirs = ['__tests__', 'test', 'tests', 'spec', 'python'];
  const testExtensions = ['.test.ts', '.test.js', '.test.tsx', '.test.jsx', '.spec.ts', '.spec.js'];

  console.log('[DEBUG] Scanning for test files in:', repoPath);
  console.log('[DEBUG] Checking directories:', commonTestDirs);

  for (const dir of commonTestDirs) {
    const testDir = path.join(repoPath, dir);
    const exists = fs.existsSync(testDir);
    console.log(`[DEBUG] Directory '${dir}': exists=${exists}, path=${testDir}`);
    if (exists) {
      const items = fs.readdirSync(testDir);
      console.log(`[DEBUG]   Contents (${items.length} items):`, items.join(', '));
      scanForTestFiles(testDir, repoPath, testFiles, testExtensions);
    }
  }

  // Also scan src directory for co-located tests
  const srcDir = path.join(repoPath, 'src');
  if (fs.existsSync(srcDir)) {
    scanForTestFiles(srcDir, repoPath, testFiles, testExtensions);
  }

  return Array.from(testFiles);
}

function scanForTestFiles(
  dir: string,
  repoPath: string,
  testFiles: Set<string>,
  testExtensions: string[]
): void {
  const items = fs.readdirSync(dir);

  for (const item of items) {
    const fullPath = path.join(dir, item);
    const stat = fs.statSync(fullPath);

    if (stat.isDirectory()) {
      // Skip node_modules
      if (item === 'node_modules' || item === '.git') {
        continue;
      }
      scanForTestFiles(fullPath, repoPath, testFiles, testExtensions);
    } else if (stat.isFile()) {
      const isTestFile = testExtensions.some(ext => item.endsWith(ext)) ||
        (item.endsWith('.py') && (item.startsWith('test_') || item.endsWith('_test.py')));
      
      if (isTestFile) {
        // Store relative path
        const relativePath = path.relative(repoPath, fullPath);
        testFiles.add(relativePath);
      }
    }
  }
}

function generateUnifiedDiff(patch: Patch): string {
  const lines: string[] = [];
  
  lines.push(`--- a/${patch.file}`);
  lines.push(`+++ b/${patch.file}`);
  
  for (const hunk of patch.hunks) {
    lines.push(`@@ -${hunk.startLine},1 +${hunk.startLine},1 @@ ${hunk.reason}`);
    lines.push(`-${hunk.oldContent}`);
    lines.push(`+${hunk.newContent}`);
  }
  
  return lines.join('\n');
}