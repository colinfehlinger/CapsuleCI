/**
 * Relevance Scorer
 * 
 * Scores how likely each changed file is to have caused each test failure.
 * This is the "magic" of root cause analysis - connecting what changed to what broke.
 * 
 * Scoring Strategy:
 * 1.0 - Direct stack trace reference (file appears in error stack)
 * 0.7 - File name correlation (changed user.ts, failed user.test.ts)
 * 0.6 - Error message mentions file/symbol
 * 0.5 - Same directory as failing test
 * 0.1 - Default low score
 * 
 * Part of CapsuleCI Root Cause Engine - Phase 1
 */

import * as path from 'path';
import type { ChangedFile } from './git-diff-analyzer';
import type { TestFailure } from './test-failure-parser';

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface RelevanceScore {
  file: string;
  score: number;  // 0.0 - 1.0
  reasons: string[];
  matchType: MatchType;
  testFile: string;
  testName: string;
}

export type MatchType = 'direct' | 'correlated' | 'directory' | 'none';

export interface ScoringResult {
  scores: RelevanceScore[];
  topMatches: RelevanceScore[];
  summary: string;
}

// -----------------------------------------------------------------------------
// Main Function
// -----------------------------------------------------------------------------

/**
 * Score relevance of all changed files against all test failures
 * 
 * @param changedFiles - Files that were modified in HEAD vs last green
 * @param testFailures - Tests that failed
 * @returns Scored and sorted relevance matches
 */
export function scoreAllRelevance(
  changedFiles: ChangedFile[],
  testFailures: TestFailure[]
): ScoringResult {
  console.log('Scoring relevance', {
    changedFiles: changedFiles.length,
    testFailures: testFailures.length
  });

  const scores: RelevanceScore[] = [];

  // Score each changed file against each test failure
  for (const changedFile of changedFiles) {
    for (const testFailure of testFailures) {
      const score = scoreFileRelevance(changedFile, testFailure);
      
      // Only keep scores above threshold
      if (score.score > 0.05) {
        scores.push(score);
      }
    }
  }

  // Sort by score descending
  scores.sort((a, b) => b.score - a.score);

  // Get top matches (top 5 or all with score > 0.4)
  const topMatches = scores.filter(s => s.score > 0.4).slice(0, 5);
  if (topMatches.length === 0 && scores.length > 0) {
    // If nothing scored high, take top 3
    topMatches.push(...scores.slice(0, 3));
  }

  // Generate summary
  const summary = generateScoringSummary(scores, topMatches, changedFiles, testFailures);

  console.log('Relevance scoring complete', {
    totalScores: scores.length,
    topMatches: topMatches.length,
    highestScore: scores[0]?.score.toFixed(2)
  });

  return {
    scores,
    topMatches,
    summary
  };
}

/**
 * Score a single changed file against a single test failure
 */
export function scoreFileRelevance(
  changedFile: ChangedFile,
  testFailure: TestFailure
): RelevanceScore {
  let score = 0;
  const reasons: string[] = [];
  const filePath = changedFile.path;

  // 1. DIRECT STACK TRACE REFERENCE (1.0) - Highest confidence
  // The changed file appears directly in the test's stack trace
  const inStackTrace = testFailure.stackTrace.some(frame => 
    frame.file.includes(filePath) || 
    filePath.includes(frame.file) ||
    normalizeFilePath(frame.file) === normalizeFilePath(filePath)
  );

  if (inStackTrace) {
    score = 1.0;
    reasons.push('File appears directly in test failure stack trace');
    
    return {
      file: filePath,
      score,
      reasons,
      matchType: 'direct',
      testFile: testFailure.testFile,
      testName: testFailure.testName
    };
  }

  // 2. FILE NAME CORRELATION (0.7) - Strong signal
  // Changed user.ts and user.test.ts failed
  const changedBase = path.basename(filePath, path.extname(filePath));
  const testBase = path.basename(testFailure.testFile)
    .replace('.test', '')
    .replace('.spec', '')
    .replace(/\.(ts|js|tsx|jsx|py)$/, '');

  if (changedBase === testBase) {
    score = Math.max(score, 0.7);
    reasons.push(`File name matches test file (${changedBase} ↔ ${testBase})`);
  }

  // Also check if test file name contains changed file name or vice versa
  if (changedBase.length > 3 && testBase.includes(changedBase)) {
    score = Math.max(score, 0.65);
    reasons.push(`Test file name contains changed file name (${testBase} includes ${changedBase})`);
  }

  // 3. ERROR MESSAGE MENTIONS FILE OR SYMBOLS (0.6) - Good signal
  // Error message contains the filename
  const fileName = path.basename(filePath);
  const fileNameNoExt = path.basename(filePath, path.extname(filePath));
  
  if (testFailure.errorMessage.includes(fileName)) {
    score = Math.max(score, 0.6);
    reasons.push(`Error message mentions file name: "${fileName}"`);
  } else if (testFailure.errorMessage.includes(fileNameNoExt)) {
    score = Math.max(score, 0.55);
    reasons.push(`Error message mentions file name without extension: "${fileNameNoExt}"`);
  }

  // Check if error message mentions symbols that might be from this file
  // Look for camelCase or PascalCase identifiers
  const symbolsInError = extractSymbolsFromError(testFailure.errorMessage);
  const symbolsInFile = extractSymbolsFromFilePath(filePath);
  
  const commonSymbols = symbolsInError.filter(sym => symbolsInFile.includes(sym));
  if (commonSymbols.length > 0) {
    score = Math.max(score, 0.6);
    reasons.push(`Error mentions symbols from file: ${commonSymbols.join(', ')}`);
  }

  // 4. SAME DIRECTORY (0.5) - Medium signal
  // Files in same directory are likely related
  const changedDir = path.dirname(filePath);
  const testDir = path.dirname(testFailure.testFile);

  if (changedDir === testDir) {
    score = Math.max(score, 0.5);
    reasons.push('File in same directory as failing test');
  } else if (testDir.startsWith(changedDir) || changedDir.startsWith(testDir)) {
    score = Math.max(score, 0.4);
    reasons.push('File in parent/child directory of test');
  }

  // 5. SAME MODULE/PACKAGE (0.3) - Weaker signal
  // e.g., src/auth/* and tests/auth/*
  const changedParts = changedDir.split(path.sep);
  const testParts = testDir.split(path.sep);
  
  const sharedDepth = getSharedPathDepth(changedParts, testParts);
  if (sharedDepth >= 2) {
    score = Math.max(score, 0.3);
    reasons.push(`Files share ${sharedDepth} directory levels (same module)`);
  }

  // 6. ERROR TYPE CORRELATION (0.2) - Weak signal
  // Some error types suggest certain file types
  if (testFailure.errorType === 'TypeError' && filePath.includes('type')) {
    score = Math.max(score, 0.2);
    reasons.push('Error type matches file name pattern');
  }

  // 7. LARGE CHANGES BOOST (multiplier up to 1.1x)
  // Files with many changes are more likely to cause issues
  const totalChanges = changedFile.additions + changedFile.deletions;
  if (totalChanges > 50 && score > 0) {
    const boost = Math.min(0.1, totalChanges / 1000);
    const oldScore = score;
    score = Math.min(1.0, score * (1 + boost));
    if (score > oldScore) {
      reasons.push(`Large change (${totalChanges} lines) increases likelihood`);
    }
  }

  // Determine match type
  let matchType: MatchType;
  if (score >= 0.8) {
    matchType = 'direct';
  } else if (score >= 0.5) {
    matchType = 'correlated';
  } else if (score >= 0.2) {
    matchType = 'directory';
  } else {
    matchType = 'none';
  }

  // If no good reasons found, add a default low score
  if (reasons.length === 0) {
    score = 0.1;
    reasons.push('No clear connection to test failure');
  }

  return {
    file: filePath,
    score,
    reasons,
    matchType,
    testFile: testFailure.testFile,
    testName: testFailure.testName
  };
}

// -----------------------------------------------------------------------------
// Helper Functions
// -----------------------------------------------------------------------------

/**
 * Normalize file path for comparison
 */
function normalizeFilePath(filePath: string): string {
  // Remove leading ./ and normalize slashes
  return filePath
    .replace(/^\.\//, '')
    .replace(/\\/g, '/')
    .toLowerCase();
}

/**
 * Extract potential symbol names from error message
 * Looks for camelCase, PascalCase identifiers
 */
function extractSymbolsFromError(errorMessage: string): string[] {
  const symbols: string[] = [];
  
  // Match camelCase and PascalCase words (likely function/class names)
  const symbolRegex = /\b[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*\b|\b[A-Z][a-zA-Z0-9]+\b/g;
  const matches = errorMessage.match(symbolRegex);
  
  if (matches) {
    symbols.push(...matches);
  }

  // Also extract quoted strings (might be function names)
  const quotedRegex = /['"`]([a-zA-Z_][a-zA-Z0-9_]*)['"` ]/g;
  let match;
  while ((match = quotedRegex.exec(errorMessage)) !== null) {
    symbols.push(match[1]);
  }

  return Array.from(new Set(symbols)); // unique
}

/**
 * Extract potential symbol names from file path
 */
function extractSymbolsFromFilePath(filePath: string): string[] {
  const symbols: string[] = [];
  
  // Get filename without extension
  const fileName = path.basename(filePath, path.extname(filePath));
  
  // Split on common separators
  const parts = fileName.split(/[-_.]/).filter(Boolean);
  
  // Add each part and combinations
  symbols.push(...parts);
  
  // Add camelCase version
  if (parts.length > 1) {
    const camelCase = parts[0] + parts.slice(1).map(p => 
      p.charAt(0).toUpperCase() + p.slice(1)
    ).join('');
    symbols.push(camelCase);
    
    // Add PascalCase version
    const pascalCase = parts.map(p => 
      p.charAt(0).toUpperCase() + p.slice(1)
    ).join('');
    symbols.push(pascalCase);
  }

  return symbols;
}

/**
 * Get depth of shared path between two paths
 */
function getSharedPathDepth(parts1: string[], parts2: string[]): number {
  let depth = 0;
  const minLength = Math.min(parts1.length, parts2.length);
  
  for (let i = 0; i < minLength; i++) {
    if (parts1[i] === parts2[i]) {
      depth++;
    } else {
      break;
    }
  }
  
  return depth;
}

/**
 * Generate summary of scoring results
 */
function generateScoringSummary(
  allScores: RelevanceScore[],
  topMatches: RelevanceScore[],
  changedFiles: ChangedFile[],
  testFailures: TestFailure[]
): string {
  if (topMatches.length === 0) {
    return `Analyzed ${changedFiles.length} changed file(s) against ${testFailures.length} test failure(s). ` +
           `No clear connections found. This may be a complex integration issue.`;
  }

  const topScore = topMatches[0];
  
  if (topScore.score >= 0.8) {
    return `High confidence match: ${topScore.file} likely caused ${topScore.testFile} to fail. ` +
           `${topScore.reasons[0]}.`;
  }

  if (topScore.score >= 0.5) {
    return `Likely match: ${topScore.file} appears related to ${topScore.testFile}. ` +
           `${topScore.reasons.join('. ')}.`;
  }

  return `Analyzed ${changedFiles.length} file(s). Top match is ${topScore.file} ` +
         `with ${(topScore.score * 100).toFixed(0)}% relevance, but confidence is low.`;
}

// -----------------------------------------------------------------------------
// Grouping & Analysis Functions
// -----------------------------------------------------------------------------

/**
 * Group scores by changed file
 */
export function groupScoresByFile(scores: RelevanceScore[]): Map<string, RelevanceScore[]> {
  const grouped = new Map<string, RelevanceScore[]>();
  
  for (const score of scores) {
    const existing = grouped.get(score.file) || [];
    existing.push(score);
    grouped.set(score.file, existing);
  }
  
  return grouped;
}

/**
 * Group scores by test file
 */
export function groupScoresByTest(scores: RelevanceScore[]): Map<string, RelevanceScore[]> {
  const grouped = new Map<string, RelevanceScore[]>();
  
  for (const score of scores) {
    const existing = grouped.get(score.testFile) || [];
    existing.push(score);
    grouped.set(score.testFile, existing);
  }
  
  return grouped;
}

/**
 * Find files that affected multiple tests (cascade candidates)
 */
export function findCascadeCandidates(scores: RelevanceScore[], minTests: number = 2): string[] {
  const fileToTests = new Map<string, Set<string>>();
  
  for (const score of scores) {
    if (score.score < 0.4) continue; // Only consider decent matches
    
    const tests = fileToTests.get(score.file) || new Set();
    tests.add(score.testFile);
    fileToTests.set(score.file, tests);
  }
  
  const cascadeCandidates: string[] = [];
  for (const [file, tests] of fileToTests.entries()) {
    if (tests.size >= minTests) {
      cascadeCandidates.push(file);
    }
  }
  
  return cascadeCandidates;
}

/**
 * Get statistics about relevance scoring
 */
export interface RelevanceStats {
  totalScores: number;
  directMatches: number;
  correlatedMatches: number;
  directoryMatches: number;
  noMatches: number;
  averageScore: number;
  highestScore: number;
}

export function getRelevanceStats(scores: RelevanceScore[]): RelevanceStats {
  if (scores.length === 0) {
    return {
      totalScores: 0,
      directMatches: 0,
      correlatedMatches: 0,
      directoryMatches: 0,
      noMatches: 0,
      averageScore: 0,
      highestScore: 0
    };
  }

  let directMatches = 0;
  let correlatedMatches = 0;
  let directoryMatches = 0;
  let noMatches = 0;
  let totalScore = 0;

  for (const score of scores) {
    totalScore += score.score;
    
    switch (score.matchType) {
      case 'direct':
        directMatches++;
        break;
      case 'correlated':
        correlatedMatches++;
        break;
      case 'directory':
        directoryMatches++;
        break;
      case 'none':
        noMatches++;
        break;
    }
  }

  return {
    totalScores: scores.length,
    directMatches,
    correlatedMatches,
    directoryMatches,
    noMatches,
    averageScore: totalScore / scores.length,
    highestScore: scores[0]?.score || 0
  };
}

/**
 * Filter scores by minimum threshold
 */
export function filterByThreshold(
  scores: RelevanceScore[],
  minScore: number
): RelevanceScore[] {
  return scores.filter(s => s.score >= minScore);
}

/**
 * Get best match for each test file
 */
export function getBestMatchPerTest(scores: RelevanceScore[]): Map<string, RelevanceScore> {
  const bestMatches = new Map<string, RelevanceScore>();
  
  for (const score of scores) {
    const current = bestMatches.get(score.testFile);
    if (!current || score.score > current.score) {
      bestMatches.set(score.testFile, score);
    }
  }
  
  return bestMatches;
}