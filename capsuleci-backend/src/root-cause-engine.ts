/**
 * Root Cause Engine Lambda
 * 
 * Main orchestrator for root cause analysis.
 * Coordinates git diff analysis, test failure parsing, relevance scoring, and explanation generation.
 * 
 * Triggered after attribution engine determines verdict = BLAMED
 * 
 * Part of CapsuleCI Root Cause Engine - Phase 1
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import * as fs from 'fs';
import * as path from 'path';
import { analyzeGitDiff, cloneRepository, fetchCommit, type GitDiffResult } from './analyzers/git-diff-analyzer';
import { parseTestFailures, type TestFailure } from './analyzers/test-failure-parser';
import { scoreAllRelevance, type ScoringResult } from './analyzers/relevance-scorer';
import { generateExplanation, type RootCauseExplanation } from './analyzers/explanation-generator';

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface RootCauseEvent {
  capsuleId: string;
  headSha: string;
  lastGreenSha: string;
  repo?: string;
  repoUrl?: string;
}

export interface RootCauseResult {
  capsuleId: string;
  success: boolean;
  rootCause?: RootCauseData;
  error?: string;
}

export interface RootCauseData {
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  changedFiles: Array<{
    path: string;
    status: string;
    additions: number;
    deletions: number;
    relevanceScore: number;
    reasons: string[];
  }>;
  affectedTests: Array<{
    testFile: string;
    testName: string;
    errorMessage: string;
    stackTrace: string;
  }>;
  explanation: string;
  summary: string;
  suggestedFix: string;
  primaryFile: string | null;
}

// -----------------------------------------------------------------------------
// AWS Clients
// -----------------------------------------------------------------------------

const REGION = process.env.REGION || process.env.AWS_REGION || 'us-east-1';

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
const WORKSPACE_DIR = process.env.WORKSPACE_DIR || '/tmp/capsuleci-workspaces';

// -----------------------------------------------------------------------------
// Lambda Handler
// -----------------------------------------------------------------------------

export async function handler(event: RootCauseEvent): Promise<RootCauseResult> {
  const { capsuleId } = event;

  console.log(JSON.stringify({
    stage: 'root-cause-engine',
    event: 'invoked',
    capsuleId,
    headSha: event.headSha,
    lastGreenSha: event.lastGreenSha
  }));

  try {
    // 1. Fetch capsule data
    const capsule = await getCapsule(capsuleId);

    if (!capsule) {
      throw new Error(`Capsule not found: ${capsuleId}`);
    }

    // Extract required data
    const headSha = event.headSha || capsule.headSha || capsule.commitSha;
    const lastGreenSha = event.lastGreenSha || capsule.lastGreenSha;
    const repoUrl = event.repoUrl || capsule.repoUrl || constructRepoUrl(capsule);
    const logs = capsule.originalLogs || capsule.headReplayLogs || '';

    if (!headSha || !lastGreenSha) {
      throw new Error('Missing required SHAs for root cause analysis');
    }

    if (!repoUrl) {
      throw new Error('Missing repository URL');
    }

    console.log(JSON.stringify({
      stage: 'root-cause-engine',
      event: 'starting-analysis',
      capsuleId,
      headSha,
      lastGreenSha,
      repoUrl
    }));

    // 2. Prepare workspace
    const workspaceId = `${capsuleId}-${Date.now()}`;
    const repoPath = await prepareWorkspace(workspaceId, repoUrl, headSha, lastGreenSha);

    try {
      // 3. Analyze git diff
      console.log(JSON.stringify({
        stage: 'root-cause-engine',
        event: 'analyzing-diff',
        capsuleId
      }));

      const gitDiff = await analyzeGitDiff(repoPath, headSha, lastGreenSha);

      console.log(JSON.stringify({
        stage: 'root-cause-engine',
        event: 'diff-analyzed',
        capsuleId,
        filesChanged: gitDiff.changedFiles.length,
        additions: gitDiff.totalAdditions,
        deletions: gitDiff.totalDeletions
      }));

      // 4. Parse test failures
      console.log(JSON.stringify({
        stage: 'root-cause-engine',
        event: 'parsing-failures',
        capsuleId
      }));

      const testFailures = await parseTestFailures(logs, 'auto');

      console.log(JSON.stringify({
        stage: 'root-cause-engine',
        event: 'failures-parsed',
        capsuleId,
        failureCount: testFailures.length,
        tests: testFailures.map(f => f.testFile)
      }));

      if (testFailures.length === 0) {
        console.warn(JSON.stringify({
          stage: 'root-cause-engine',
          event: 'no-failures-found',
          capsuleId,
          message: 'Could not parse any test failures from logs'
        }));
      }

      // 5. Score relevance
      console.log(JSON.stringify({
        stage: 'root-cause-engine',
        event: 'scoring-relevance',
        capsuleId
      }));

      const scoringResult = scoreAllRelevance(gitDiff.changedFiles, testFailures);

      console.log(JSON.stringify({
        stage: 'root-cause-engine',
        event: 'relevance-scored',
        capsuleId,
        topScore: scoringResult.topMatches[0]?.score.toFixed(2),
        topFile: scoringResult.topMatches[0]?.file,
        totalMatches: scoringResult.scores.length
      }));

      // 6. Generate explanation
      console.log(JSON.stringify({
        stage: 'root-cause-engine',
        event: 'generating-explanation',
        capsuleId
      }));

      const explanation = generateExplanation(
        scoringResult.topMatches,
        gitDiff.changedFiles,
        testFailures
      );

      console.log(JSON.stringify({
        stage: 'root-cause-engine',
        event: 'explanation-generated',
        capsuleId,
        confidence: explanation.confidence,
        primaryFile: explanation.primaryFile
      }));

      // 7. Build root cause data
      const rootCause = buildRootCauseData(
        explanation,
        scoringResult,
        gitDiff,
        testFailures
      );

      // 8. Update capsule
      await updateCapsule(capsuleId, {
        rootCause,
        rootCauseStatus: 'COMPLETE',
        status: 'ROOT_CAUSE_COMPLETE',
        rootCauseCompletedAt: new Date().toISOString()
      });

      console.log(JSON.stringify({
        stage: 'root-cause-engine',
        event: 'complete',
        capsuleId,
        confidence: explanation.confidence,
        primaryFile: explanation.primaryFile
      }));

      return {
        capsuleId,
        success: true,
        rootCause
      };

    } finally {
      // Cleanup workspace
      await cleanupWorkspace(repoPath);
    }

  } catch (error: any) {
    const msg = error?.message ?? String(error);
    console.error(JSON.stringify({
      stage: 'root-cause-engine',
      event: 'error',
      capsuleId,
      error: msg,
      stack: error?.stack
    }));

    // Update capsule with error
    try {
      await updateCapsule(capsuleId, {
        rootCauseStatus: 'ERROR',
        rootCauseError: msg,
        rootCauseCompletedAt: new Date().toISOString()
      });
    } catch (updateError) {
      console.error(JSON.stringify({
        stage: 'root-cause-engine',
        event: 'update-error-failed',
        capsuleId,
        error: String(updateError)
      }));
    }

    return {
      capsuleId,
      success: false,
      error: msg
    };
  }
}

// -----------------------------------------------------------------------------
// DynamoDB Operations
// -----------------------------------------------------------------------------

async function getCapsule(capsuleId: string): Promise<any> {
  const response = await ddb.send(
    new GetCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId }
    })
  );

  return response.Item;
}

async function updateCapsule(capsuleId: string, updates: Record<string, any>): Promise<void> {
  const updateParts: string[] = [];
  const expressionAttributeValues: Record<string, any> = {};
  const expressionAttributeNames: Record<string, string> = {};

  Object.entries(updates).forEach(([key, value], index) => {
    const attrName = `#attr${index}`;
    const attrValue = `:val${index}`;
    
    updateParts.push(`${attrName} = ${attrValue}`);
    expressionAttributeNames[attrName] = key;
    expressionAttributeValues[attrValue] = value;
  });

  await ddb.send(
    new UpdateCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
      UpdateExpression: `SET ${updateParts.join(', ')}`,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues
    })
  );
}

// -----------------------------------------------------------------------------
// Workspace Management
// -----------------------------------------------------------------------------

async function prepareWorkspace(
  workspaceId: string,
  repoUrl: string,
  headSha: string,
  lastGreenSha: string
): Promise<string> {
  const repoPath = path.join(WORKSPACE_DIR, workspaceId);

  console.log(JSON.stringify({
    stage: 'root-cause-engine',
    event: 'preparing-workspace',
    repoPath,
    repoUrl
  }));

  // Create workspace directory
  if (!fs.existsSync(WORKSPACE_DIR)) {
    fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
  }

  // Clone repository
  await cloneRepository(repoUrl, repoPath);

  // Ensure both commits are available
  fetchCommit(repoPath, headSha);
  fetchCommit(repoPath, lastGreenSha);

  console.log(JSON.stringify({
    stage: 'root-cause-engine',
    event: 'workspace-ready',
    repoPath
  }));

  return repoPath;
}

async function cleanupWorkspace(repoPath: string): Promise<void> {
  try {
    if (fs.existsSync(repoPath)) {
      console.log(JSON.stringify({
        stage: 'root-cause-engine',
        event: 'cleaning-workspace',
        repoPath
      }));

      fs.rmSync(repoPath, { recursive: true, force: true });
    }
  } catch (error) {
    console.error(JSON.stringify({
      stage: 'root-cause-engine',
      event: 'cleanup-failed',
      repoPath,
      error: String(error)
    }));
  }
}

// -----------------------------------------------------------------------------
// Data Construction
// -----------------------------------------------------------------------------

function buildRootCauseData(
  explanation: RootCauseExplanation,
  scoringResult: ScoringResult,
  gitDiff: GitDiffResult,
  testFailures: TestFailure[]
): RootCauseData {
  // Map changed files with their relevance scores
  const changedFilesWithScores = gitDiff.changedFiles.map(file => {
    const scores = scoringResult.scores.filter(s => s.file === file.path);
    const topScore = scores.length > 0 
      ? scores.reduce((max, s) => s.score > max.score ? s : max, scores[0])
      : null;

    return {
      path: file.path,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      relevanceScore: topScore?.score || 0,
      reasons: topScore?.reasons || []
    };
  });

  // Sort by relevance score
  changedFilesWithScores.sort((a, b) => b.relevanceScore - a.relevanceScore);

  // Map affected tests
  const affectedTests = testFailures.map(failure => ({
    testFile: failure.testFile,
    testName: failure.testName,
    errorMessage: failure.errorMessage,
    stackTrace: failure.stackTrace
      .map(frame => `${frame.file}:${frame.line}:${frame.column}`)
      .join('\n')
  }));

  return {
    confidence: explanation.confidence,
    changedFiles: changedFilesWithScores,
    affectedTests,
    explanation: explanation.explanation,
    summary: explanation.summary,
    suggestedFix: explanation.suggestedFix,
    primaryFile: explanation.primaryFile
  };
}

function constructRepoUrl(capsule: any): string | null {
  // Try to construct from orgId and repo
  if (capsule.orgId && capsule.repo) {
    // Assume GitHub for now
    return `https://github.com/${capsule.orgId}/${capsule.repo}.git`;
  }

  // Check if repoUrl is directly available
  if (capsule.repoUrl) {
    return capsule.repoUrl;
  }

  return null;
}

// -----------------------------------------------------------------------------
// Testing Utilities (for local development)
// -----------------------------------------------------------------------------

/**
 * Test the root cause engine locally with a capsule ID
 */
export async function testLocally(capsuleId: string): Promise<void> {
  console.log(`Testing root cause engine with capsule: ${capsuleId}`);

  const capsule = await getCapsule(capsuleId);
  
  if (!capsule) {
    console.error(`Capsule not found: ${capsuleId}`);
    return;
  }

  const event: RootCauseEvent = {
    capsuleId,
    headSha: capsule.headSha || capsule.commitSha,
    lastGreenSha: capsule.lastGreenSha,
    repoUrl: capsule.repoUrl || constructRepoUrl(capsule)
  };

  const result = await handler(event);

  console.log('Result:', JSON.stringify(result, null, 2));
}