// @ts-nocheck

/**
 * Drift Fixer Engine
 * 
 * Main orchestrator for the Drift Fixer system.
 * Coordinates classification, change map building, patch generation, and PR creation.
 * 
 * Flow:
 * 1. CI fails → webhook receives GitHub event
 * 2. Classify failure → is it DRIFT?
 * 3. Build ChangeMap → extract symbol renames from git diff
 * 4. Generate patches → apply 1:1 mechanical edits to test files
 * 5. Verify fix → run 10/10 deterministic replays
 * 6. Create PR → open PR with grouped diffs and proof
 */

import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';

import type {
  DriftFix,
  ChangeMap,
  Patch,
  Language,
  TestFailure,
  GitDiffResult,
  ClassificationResult,
} from './types';
import { detectLanguage, isTestFile as checkIsTestFile } from './types';

// Import analyzers
import { analyzeGitDiff, cloneRepository, fetchCommit, getFileAtCommit } from './analyzers/git-diff-analyzer';
import { parseTestFailures } from './analyzers/test-failure-parser';
import { classifyFailure, classifyAllFailures } from './analyzers/drift-classifier';
import { buildChangeMap } from './analyzers/change-map-builder';
import { generatePatches, applyPatches, generateUnifiedDiff } from './generators/patch-generator';

// =============================================================================
// Types
// =============================================================================

export interface DriftFixerEvent {
  capsuleId: string;
  headSha: string;
  baseSha: string;       // Last green commit
  repoUrl: string;
  repo: string;          // owner/repo
  prNumber?: number;
  branch?: string;
  testLogs: string;      // CI test output
}

export interface DriftFixerResult {
  success: boolean;
  fixId?: string;
  isDrift: boolean;
  driftFix?: DriftFix;
  error?: string;
  reason?: string;
}

// =============================================================================
// Main Function
// =============================================================================

/**
 * Main entry point for the Drift Fixer
 */
export async function runDriftFixer(event: DriftFixerEvent): Promise<DriftFixerResult> {
  const { capsuleId, headSha, baseSha, repoUrl, testLogs } = event;
  const fixId = uuidv4();

  console.log(JSON.stringify({
    stage: 'drift-fixer-engine',
    event: 'started',
    fixId,
    capsuleId,
    headSha,
    baseSha,
  }));

  try {
    // Step 1: Parse test failures
    console.log(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'parsing-failures',
      fixId,
    }));

    const testFailures = await parseTestFailures(testLogs, 'auto');
    
    if (testFailures.length === 0) {
      return {
        success: false,
        fixId,
        isDrift: false,
        reason: 'Could not parse any test failures from logs',
      };
    }

    console.log(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'failures-parsed',
      fixId,
      count: testFailures.length,
    }));

    // Step 2: Prepare workspace and analyze git diff
    const workspaceDir = `/tmp/driftfixer-${fixId}`;
    
    console.log(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'cloning-repo',
      fixId,
      repoUrl,
    }));

    await cloneRepository(repoUrl, workspaceDir);
    fetchCommit(workspaceDir, headSha);
    fetchCommit(workspaceDir, baseSha);

    console.log(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'analyzing-diff',
      fixId,
    }));

    const gitDiff = await analyzeGitDiff(workspaceDir, headSha, baseSha);

    console.log(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'diff-analyzed',
      fixId,
      filesChanged: gitDiff.changedFiles.length,
    }));

    // Step 3: Classify failures
    console.log(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'classifying',
      fixId,
    }));

    // Enrich test failures with language info
    const enrichedFailures = enrichTestFailures(testFailures, gitDiff);
    
    const classification = classifyAllFailures(enrichedFailures, gitDiff);

    if (!classification.isDrift) {
      // Cleanup workspace
      await cleanupWorkspace(workspaceDir);
      
      return {
        success: true,
        fixId,
        isDrift: false,
        reason: classification.summary,
      };
    }

    console.log(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'classified-as-drift',
      fixId,
      driftType: classification.primaryDriftType,
    }));

    // Step 4: Determine primary language
    const primaryLanguage = detectPrimaryLanguage(gitDiff);

    // Step 5: Build change map
    console.log(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'building-change-map',
      fixId,
      language: primaryLanguage,
    }));

    const changeMap = await buildChangeMap(gitDiff, primaryLanguage);

    if (changeMap.symbolRenames.length === 0 && 
        changeMap.jsImportChanges.length === 0 &&
        changeMap.pyImportChanges.length === 0) {
      await cleanupWorkspace(workspaceDir);
      
      return {
        success: true,
        fixId,
        isDrift: false,
        reason: 'Could not extract any changes to apply',
      };
    }

    console.log(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'change-map-built',
      fixId,
      symbolRenames: changeMap.symbolRenames.length,
      importChanges: changeMap.jsImportChanges.length + changeMap.pyImportChanges.length,
    }));

    // Step 6: Find affected test files
    const affectedTests = findAffectedTestFiles(enrichedFailures, gitDiff, workspaceDir);

    console.log(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'found-test-files',
      fixId,
      testFiles: affectedTests.length,
    }));

    // Step 7: Generate patches
    console.log(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'generating-patches',
      fixId,
    }));

    const patches = await generatePatches(changeMap, affectedTests, workspaceDir);

    if (patches.length === 0) {
      await cleanupWorkspace(workspaceDir);
      
      return {
        success: true,
        fixId,
        isDrift: false,
        reason: 'No patches could be generated',
      };
    }

    // Verify no assertions were modified
    const totalAssertionsModified = patches.reduce((sum, p) => sum + p.assertionsModified, 0);
    if (totalAssertionsModified > 0) {
      await cleanupWorkspace(workspaceDir);
      
      return {
        success: false,
        fixId,
        isDrift: false,
        reason: `Safety check failed: would modify ${totalAssertionsModified} assertions`,
      };
    }

    console.log(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'patches-generated',
      fixId,
      patchCount: patches.length,
      totalHunks: patches.reduce((sum, p) => sum + p.hunks.length, 0),
    }));

    // Step 8: Build DriftFix object
    const driftFix: DriftFix = {
      fixId,
      capsuleId,
      language: primaryLanguage,
      driftType: classification.primaryDriftType!,
      changeMap,
      patches,
      affectedTests,
      verificationStatus: 'PENDING',
      verificationRuns: 0,
      createdAt: new Date().toISOString(),
    };

    // Cleanup workspace
    await cleanupWorkspace(workspaceDir);

    console.log(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'complete',
      fixId,
      success: true,
      patchCount: patches.length,
    }));

    return {
      success: true,
      fixId,
      isDrift: true,
      driftFix,
    };

  } catch (error: any) {
    console.error(JSON.stringify({
      stage: 'drift-fixer-engine',
      event: 'error',
      fixId,
      error: error.message,
      stack: error.stack,
    }));

    return {
      success: false,
      fixId,
      isDrift: false,
      error: error.message,
    };
  }
}

// =============================================================================
// Helper Functions
// =============================================================================

function enrichTestFailures(
  failures: TestFailure[],
  gitDiff: GitDiffResult
): TestFailure[] {
  return failures.map(failure => {
    const lang = detectLanguage(failure.testFile);
    return {
      ...failure,
      language: lang === 'unknown' ? detectPrimaryLanguage(gitDiff) : lang,
    };
  });
}

function detectPrimaryLanguage(gitDiff: GitDiffResult): Language {
  const langCounts = { typescript: 0, javascript: 0, python: 0 };
  
  for (const file of gitDiff.changedFiles) {
    const lang = detectLanguage(file.path);
    if (lang !== 'unknown') {
      langCounts[lang]++;
    }
  }
  
  if (langCounts.typescript > 0 || langCounts.javascript > 0) {
    return langCounts.typescript >= langCounts.javascript ? 'typescript' : 'javascript';
  }
  
  return langCounts.python > 0 ? 'python' : 'javascript';
}

function findAffectedTestFiles(
  failures: TestFailure[],
  gitDiff: GitDiffResult,
  repoPath: string
): string[] {
  const testFiles = new Set<string>();
  
  // Add test files from failures
  for (const failure of failures) {
    testFiles.add(failure.testFile);
  }
  
  // Add test files from stack traces
  for (const failure of failures) {
    for (const frame of failure.stackTrace) {
      if (checkIsTestFile(frame.file, failure.language)) {
        testFiles.add(frame.file);
      }
    }
  }
  
  // Find additional test files that might import changed modules
  for (const changedFile of gitDiff.changedFiles) {
    if (checkIsTestFile(changedFile.path, detectLanguage(changedFile.path) as Language)) {
      continue; // Skip test files in the diff
    }
    
    // Find test files for this source file
    const baseName = path.basename(changedFile.path, path.extname(changedFile.path));
    const dir = path.dirname(changedFile.path);
    
    // Common test file patterns
    const testPatterns = [
      `${baseName}.test.ts`,
      `${baseName}.test.tsx`,
      `${baseName}.test.js`,
      `${baseName}.test.jsx`,
      `${baseName}.spec.ts`,
      `${baseName}.spec.js`,
      `test_${baseName}.py`,
      `${baseName}_test.py`,
    ];
    
    for (const testPattern of testPatterns) {
      // Check in same directory
      const sameDirTest = path.join(dir, testPattern);
      if (fs.existsSync(path.join(repoPath, sameDirTest))) {
        testFiles.add(sameDirTest);
      }
      
      // Check in __tests__ directory
      const testsDir = path.join(dir, '__tests__', testPattern);
      if (fs.existsSync(path.join(repoPath, testsDir))) {
        testFiles.add(testsDir);
      }
      
      // Check in tests/ directory (Python style)
      const testsDirPy = path.join('tests', testPattern);
      if (fs.existsSync(path.join(repoPath, testsDirPy))) {
        testFiles.add(testsDirPy);
      }
    }
  }
  
  return Array.from(testFiles);
}

async function cleanupWorkspace(workspaceDir: string): Promise<void> {
  try {
    if (fs.existsSync(workspaceDir)) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  } catch (error) {
    console.warn('Failed to cleanup workspace:', error);
  }
}

// =============================================================================
// PR Generation
// =============================================================================

export function generatePRBody(driftFix: DriftFix): string {
  const { patches, changeMap, verificationRuns, affectedTests } = driftFix;
  
  const totalHunks = patches.reduce((sum, p) => sum + p.hunks.length, 0);
  const assertionsModified = patches.reduce((sum, p) => sum + p.assertionsModified, 0);
  
  let body = `## 🔧 Drift Fixer: Automated Test Repair

**${affectedTests.length} files changed, ${assertionsModified} assertions modified**

### What Changed
`;

  // List symbol renames
  if (changeMap.symbolRenames.length > 0) {
    body += '\n#### Symbol Renames\n';
    for (const rename of changeMap.symbolRenames) {
      body += `- \`${rename.oldName}\` → \`${rename.newName}\` (${rename.symbolType})\n`;
    }
  }

  // List import changes
  const importChanges = [...changeMap.jsImportChanges, ...changeMap.pyImportChanges];
  if (importChanges.length > 0) {
    body += '\n#### Import Path Changes\n';
    for (const change of importChanges) {
      if ('oldPath' in change) {
        body += `- \`${change.oldPath}\` → \`${change.newPath}\`\n`;
      } else {
        body += `- \`${change.oldModule}\` → \`${change.newModule}\`\n`;
      }
    }
  }

  // Verification status
  body += `
### Verification
${verificationRuns >= 10 ? '✅' : '⏳'} ${verificationRuns}/10 test runs passed

### Changes by File
| File | Changes | Justification |
|------|---------|---------------|
`;

  for (const patch of patches) {
    body += `| \`${patch.file}\` | ${patch.hunks.length} | ${patch.justification} |\n`;
  }

  // Safety guarantee
  body += `
### Safety Guarantee
- ${assertionsModified === 0 ? '✅' : '❌'} No assertions modified
- ✅ No test logic changed
- ✅ No production code touched
- ✅ Only import/call site updates

---
*Generated by [Drift Fixer](https://driftfixer.dev) - Automated Test Repair*
`;

  return body;
}

export function generatePRTitle(driftFix: DriftFix): string {
  const { driftType, affectedTests } = driftFix;
  
  const typeLabels: Record<string, string> = {
    SYMBOL_RENAME: 'symbol renames',
    IMPORT_PATH: 'import path updates',
    SIGNATURE_CHANGE: 'signature updates',
    TYPE_RENAME: 'type renames',
    DECORATOR_CHANGE: 'decorator updates',
    MOCK_SHAPE: 'mock updates',
    EXPORT_CHANGE: 'export updates',
  };
  
  const label = typeLabels[driftType] || 'drift fixes';
  
  return `fix(tests): apply ${label} to ${affectedTests.length} test files`;
}

// =============================================================================
// Exports
// =============================================================================

export {
  enrichTestFailures,
  detectPrimaryLanguage,
  findAffectedTestFiles,
  cleanupWorkspace,
};