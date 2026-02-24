/**
 * Explanation Generator
 * 
 * Generates human-readable explanations of root cause analysis.
 * Takes scored relevance matches and creates actionable summaries.
 * 
 * Part of CapsuleCI Root Cause Engine - Phase 1
 */

import type { ChangedFile } from './git-diff-analyzer';
import type { TestFailure } from './test-failure-parser';
import type { RelevanceScore } from './relevance-scorer';
import * as path from 'path';

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface RootCauseExplanation {
  confidence: Confidence;
  summary: string;
  explanation: string;
  suggestedFix: string;
  primaryFile: string | null;
  affectedTests: string[];
}

export type Confidence = 'HIGH' | 'MEDIUM' | 'LOW';

// -----------------------------------------------------------------------------
// Main Function
// -----------------------------------------------------------------------------

/**
 * Generate explanation from relevance scores
 * 
 * @param topScores - Top relevance matches
 * @param changedFiles - All changed files
 * @param testFailures - All test failures
 * @returns Human-readable explanation with suggested fixes
 */
export function generateExplanation(
  topScores: RelevanceScore[],
  changedFiles: ChangedFile[],
  testFailures: TestFailure[]
): RootCauseExplanation {
  console.log('Generating explanation', {
    topScores: topScores.length,
    changedFiles: changedFiles.length,
    testFailures: testFailures.length
  });

  // No matches found
  if (topScores.length === 0) {
    return generateLowConfidenceExplanation(changedFiles, testFailures);
  }

  const topScore = topScores[0];

  // HIGH CONFIDENCE: Direct stack trace match
  if (topScore.score >= 0.9) {
    return generateHighConfidenceExplanation(topScore, topScores, changedFiles, testFailures);
  }

  // MEDIUM CONFIDENCE: Strong correlation
  if (topScore.score >= 0.6) {
    return generateMediumConfidenceExplanation(topScore, topScores, changedFiles, testFailures);
  }

  // LOW CONFIDENCE: Weak matches
  return generateLowConfidenceExplanation(changedFiles, testFailures, topScore);
}

// -----------------------------------------------------------------------------
// High Confidence Explanation (score >= 0.9)
// -----------------------------------------------------------------------------

function generateHighConfidenceExplanation(
  topScore: RelevanceScore,
  allTopScores: RelevanceScore[],
  changedFiles: ChangedFile[],
  testFailures: TestFailure[]
): RootCauseExplanation {
  const changedFile = changedFiles.find(f => f.path === topScore.file);
  const testFailure = testFailures.find(f => f.testFile === topScore.testFile);

  if (!changedFile || !testFailure) {
    return generateLowConfidenceExplanation(changedFiles, testFailures);
  }

  const fileName = path.basename(topScore.file);
  const testFileName = path.basename(topScore.testFile);

  // Build detailed explanation
  const summary = `Changed ${fileName} broke ${testFileName}`;

  const explanation = buildDetailedExplanation({
    changedFile,
    testFailure,
    topScore,
    template: 'high'
  });

  const suggestedFix = buildSuggestedFix({
    changedFile,
    testFailure,
    confidence: 'HIGH'
  });

  // Find all affected tests by this file
  const affectedTests = Array.from(
    new Set(allTopScores.filter(s => s.file === topScore.file).map(s => s.testFile))
  );

  return {
    confidence: 'HIGH',
    summary,
    explanation,
    suggestedFix,
    primaryFile: topScore.file,
    affectedTests
  };
}

// -----------------------------------------------------------------------------
// Medium Confidence Explanation (0.6 <= score < 0.9)
// -----------------------------------------------------------------------------

function generateMediumConfidenceExplanation(
  topScore: RelevanceScore,
  allTopScores: RelevanceScore[],
  changedFiles: ChangedFile[],
  testFailures: TestFailure[]
): RootCauseExplanation {
  const changedFile = changedFiles.find(f => f.path === topScore.file);
  const testFailure = testFailures.find(f => f.testFile === topScore.testFile);

  if (!changedFile || !testFailure) {
    return generateLowConfidenceExplanation(changedFiles, testFailures);
  }

  const fileName = path.basename(topScore.file);
  const testFileName = path.basename(topScore.testFile);

  const summary = `${fileName} likely related to ${testFileName} failure`;

  const explanation = buildDetailedExplanation({
    changedFile,
    testFailure,
    topScore,
    template: 'medium'
  });

  const suggestedFix = buildSuggestedFix({
    changedFile,
    testFailure,
    confidence: 'MEDIUM'
  });

  const affectedTests = Array.from(
    new Set(allTopScores.filter(s => s.file === topScore.file).map(s => s.testFile))
  );

  return {
    confidence: 'MEDIUM',
    summary,
    explanation,
    suggestedFix,
    primaryFile: topScore.file,
    affectedTests
  };
}

// -----------------------------------------------------------------------------
// Low Confidence Explanation (score < 0.6 or no clear match)
// -----------------------------------------------------------------------------

function generateLowConfidenceExplanation(
  changedFiles: ChangedFile[],
  testFailures: TestFailure[],
  topScore?: RelevanceScore
): RootCauseExplanation {
  const summary = 'Root cause unclear';

  let explanation = '';

  if (topScore) {
    explanation = 
      `The most likely connection is between \`${topScore.file}\` and \`${topScore.testFile}\`, ` +
      `but the confidence is low (${(topScore.score * 100).toFixed(0)}%).\n\n` +
      `**Reasons:** ${topScore.reasons.join('. ')}\n\n`;
  }

  explanation += 
    `**Changed Files:** ${changedFiles.length} file${changedFiles.length !== 1 ? 's' : ''}\n` +
    `**Failed Tests:** ${testFailures.length} test${testFailures.length !== 1 ? 's' : ''}\n\n`;

  if (changedFiles.length > 5) {
    explanation += 
      `This is a large change affecting many files. The failure could be due to a complex ` +
      `interaction between multiple changes.\n\n`;
  }

  explanation +=
    `Could not determine a clear connection between specific changes and test failures. ` +
    `This may indicate:\n` +
    `- A complex integration issue\n` +
    `- An environmental problem\n` +
    `- A flaky test\n` +
    `- Changes in test infrastructure or dependencies`;

  const suggestedFix = 
    `**Recommendations:**\n` +
    `1. Review the full diff to understand all changes\n` +
    `2. Run the failing tests locally to reproduce\n` +
    `3. Use the debug shell to investigate the CI environment\n` +
    `4. Check if tests pass when changes are reverted\n\n` +
    `If this is a flaky test, consider running it multiple times or checking historical failure rates.`;

  return {
    confidence: 'LOW',
    summary,
    explanation,
    suggestedFix,
    primaryFile: topScore?.file || null,
    affectedTests: testFailures.map(f => f.testFile)
  };
}

// -----------------------------------------------------------------------------
// Helper Functions
// -----------------------------------------------------------------------------

interface ExplanationContext {
  changedFile: ChangedFile;
  testFailure: TestFailure;
  topScore: RelevanceScore;
  template: 'high' | 'medium';
}

function buildDetailedExplanation(context: ExplanationContext): string {
  const { changedFile, testFailure, topScore, template } = context;

  let explanation = '';

  // Opening statement
  if (template === 'high') {
    explanation = `**Direct connection found:** The failing test's stack trace points to \`${changedFile.path}\`.\n\n`;
  } else {
    explanation = `**Likely connection:** ${topScore.reasons.join('. ')}.\n\n`;
  }

  // File change details
  explanation += `**Changed File:** \`${changedFile.path}\`\n`;
  explanation += `- Status: ${getStatusDescription(changedFile.status)}\n`;
  explanation += `- Changes: ${changedFile.additions} additions, ${changedFile.deletions} deletions\n`;
  
  if (changedFile.additions + changedFile.deletions > 50) {
    explanation += `- ⚠️ Large change (${changedFile.additions + changedFile.deletions} total lines)\n`;
  }
  
  explanation += '\n';

  // Test failure details
  explanation += `**Test Failure:** \`${testFailure.testFile}\`\n`;
  explanation += `- Test: ${testFailure.testName}\n`;
  explanation += `- Error: ${testFailure.errorType}\n`;
  
  if (testFailure.errorMessage) {
    const truncatedMessage = testFailure.errorMessage.length > 100 
      ? testFailure.errorMessage.substring(0, 100) + '...'
      : testFailure.errorMessage;
    explanation += `- Message: ${truncatedMessage}\n`;
  }

  // Stack trace reference (if available)
  if (testFailure.stackTrace.length > 0) {
    const relevantFrames = testFailure.stackTrace.filter(frame => 
      frame.file.includes(changedFile.path) || changedFile.path.includes(frame.file)
    );

    if (relevantFrames.length > 0) {
      explanation += '\n**Stack Trace Reference:**\n';
      for (const frame of relevantFrames.slice(0, 3)) {
        explanation += `- ${frame.file}:${frame.line}`;
        if (frame.function) {
          explanation += ` in ${frame.function}`;
        }
        explanation += '\n';
      }
    }
  }

  return explanation;
}

interface FixContext {
  changedFile: ChangedFile;
  testFailure: TestFailure;
  confidence: Confidence;
}

function buildSuggestedFix(context: FixContext): string {
  const { changedFile, testFailure, confidence } = context;

  let fix = '';

  // Specific suggestions based on error type
  if (testFailure.errorType === 'TypeError') {
    fix += `**Type Error Detected**\n\n`;
    fix += `The test encountered a TypeError, which often means:\n`;
    fix += `- A function or property was removed or renamed\n`;
    fix += `- An object structure changed\n`;
    fix += `- A null/undefined value was unexpected\n\n`;
    fix += `**Action:** Review changes in \`${changedFile.path}\` for removed or modified exports.\n\n`;
  } else if (testFailure.errorType === 'AssertionError') {
    fix += `**Assertion Failed**\n\n`;
    fix += `The test expected different behavior after your changes.\n\n`;
    fix += `**Action:** Either:\n`;
    fix += `1. Fix the implementation in \`${changedFile.path}\` to match expected behavior, or\n`;
    fix += `2. Update test expectations in \`${testFailure.testFile}\` if the change is intentional\n\n`;
  } else if (testFailure.errorType.includes('Import') || testFailure.errorType.includes('Module')) {
    fix += `**Import/Module Error**\n\n`;
    fix += `**Action:** Check if \`${changedFile.path}\` exports have changed and update imports in tests.\n\n`;
  } else {
    fix += `**Review Required**\n\n`;
    fix += `**Action:** Examine the changes in \`${changedFile.path}\` and how they affect \`${testFailure.testFile}\`.\n\n`;
  }

  // General recommendations based on confidence
  if (confidence === 'HIGH') {
    fix += `**Next Steps:**\n`;
    fix += `1. Review the specific lines changed in \`${changedFile.path}\`\n`;
    fix += `2. Check if the test "${testFailure.testName}" needs updating\n`;
    fix += `3. Run the test locally to verify the fix\n`;
  } else if (confidence === 'MEDIUM') {
    fix += `**Next Steps:**\n`;
    fix += `1. Compare \`${changedFile.path}\` against \`${testFailure.testFile}\`\n`;
    fix += `2. Look for dependencies between these files\n`;
    fix += `3. Run tests locally to understand the failure better\n`;
    fix += `4. Use the debug shell if the connection isn't clear\n`;
  }

  return fix;
}

function getStatusDescription(status: string): string {
  switch (status) {
    case 'M': return 'Modified';
    case 'A': return 'Added';
    case 'D': return 'Deleted';
    case 'R': return 'Renamed';
    default: return status;
  }
}

// -----------------------------------------------------------------------------
// Formatting Utilities
// -----------------------------------------------------------------------------

/**
 * Format explanation for PR comment (Markdown)
 */
export function formatForPRComment(explanation: RootCauseExplanation): string {
  let markdown = '';

  // Confidence badge
  const emoji = explanation.confidence === 'HIGH' ? '🔴' : 
                 explanation.confidence === 'MEDIUM' ? '🟡' : '⚪';
  
  markdown += `### ${emoji} Root Cause Analysis\n\n`;
  markdown += `**Confidence:** ${explanation.confidence}\n\n`;

  // Summary
  markdown += `**${explanation.summary}**\n\n`;

  // Explanation
  markdown += `${explanation.explanation}\n\n`;

  // Suggested fix
  markdown += `---\n\n`;
  markdown += `### 💡 Suggested Fix\n\n`;
  markdown += `${explanation.suggestedFix}\n`;

  return markdown;
}

/**
 * Format explanation for dashboard (HTML-friendly)
 */
export function formatForDashboard(explanation: RootCauseExplanation): {
  html: string;
  plain: string;
} {
  const plain = `${explanation.summary}\n\n${explanation.explanation}\n\n${explanation.suggestedFix}`;
  
  // Simple HTML formatting
  const html = `
<div class="root-cause-explanation">
  <div class="confidence-badge ${explanation.confidence.toLowerCase()}">${explanation.confidence}</div>
  <h3>${explanation.summary}</h3>
  <div class="explanation">${explanation.explanation.replace(/\n/g, '<br>')}</div>
  <div class="suggested-fix">
    <h4>💡 Suggested Fix</h4>
    ${explanation.suggestedFix.replace(/\n/g, '<br>')}
  </div>
</div>
  `.trim();

  return { html, plain };
}

/**
 * Create a short summary (for notifications, etc.)
 */
export function createShortSummary(explanation: RootCauseExplanation): string {
  if (explanation.confidence === 'HIGH' && explanation.primaryFile) {
    const fileName = path.basename(explanation.primaryFile);
    return `${fileName} likely caused the failure (HIGH confidence)`;
  }

  if (explanation.confidence === 'MEDIUM' && explanation.primaryFile) {
    const fileName = path.basename(explanation.primaryFile);
    return `${fileName} may be related (MEDIUM confidence)`;
  }

  return 'Root cause unclear - multiple files changed';
}