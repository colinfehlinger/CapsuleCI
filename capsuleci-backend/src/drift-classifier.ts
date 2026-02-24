/**
 * Drift Classifier Lambda
 *
 * Determines if a CI failure is fixable DRIFT (refactor-caused) or not.
 * This is the entry point of the Drift Fixer pipeline.
 *
 * DRIFT types we detect:
 * - SYMBOL_RENAME: Function/class/variable renamed
 * - IMPORT_PATH: Module path changed
 * - SIGNATURE: Function signature changed (params added/removed) [PHASE 4]
 * - TYPE_RENAME: Type/interface renamed
 * - DECORATOR: Python decorator changed (@patch, @mock) [PHASE 4]
 *
 * What we DON'T fix (not DRIFT):
 * - Flaky tests (non-deterministic)
 * - Environment/config issues
 * - Assertion changes
 * - Logic bugs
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
import { Readable } from 'stream';

// Import existing analyzers
import { parseTestFailures, TestFailure } from './analyzers/test-failure-parser';
import { ChangedFile } from './analyzers/git-diff-analyzer';
import type { GitDiffResult, ChangeMap } from './types';
// Import change-map-builder
import { buildChangeMap } from './change-map-builder';
import type { Language } from './types';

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
const DIFFS_PREFIX = process.env.DIFFS_PREFIX || 'diffs/';
const LOGS_REPLAYS_PREFIX = process.env.LOGS_REPLAYS_PREFIX || 'logs/replays/';

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface DriftClassificationEvent {
  capsuleId: string;
}

export type DriftType =
  | 'SYMBOL_RENAME'
  | 'IMPORT_PATH'
  | 'SIGNATURE'
  | 'TYPE_RENAME'
  | 'DECORATOR';

export type DriftClassification = 'DRIFT' | 'NOT_DRIFT' | 'UNKNOWN';

export interface DriftClassificationResult {
  capsuleId: string;
  classification: DriftClassification;
  driftType?: DriftType;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  reason: string;
  detectedPatterns: DriftPattern[];
}

interface DriftPattern {
  type: DriftType;
  confidence: number; // 0-1
  evidence: string;
  oldSymbol?: string;
  newSymbol?: string;
  affectedFiles?: string[];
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
  try {
    const response = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: key })
    );
    if (!response.Body) {
      throw new Error(`Empty response body for ${key}`);
    }
    return await streamToString(response.Body);
  } catch (error: any) {
    console.error(`Failed to get S3 object ${key}:`, error);
    throw error;
  }
}

// -----------------------------------------------------------------------------
// Main Handler
// -----------------------------------------------------------------------------

export async function handler(event: DriftClassificationEvent): Promise<DriftClassificationResult> {
  console.log('Drift Classifier invoked', { event });

  const { capsuleId } = event;

  try {
    // 1. Fetch capsule from DynamoDB
    const capsule = await getCapsule(capsuleId);
    console.log('Fetched capsule', {
      capsuleId,
      status: capsule.status,
      repo: capsule.repo,
      prNumber: capsule.prNumber,
    });

    // 2. Get diff from S3
    const diffKey = capsule.gitDiffKey || capsule.diffKey || `${DIFFS_PREFIX}${capsuleId}.diff`;
    let diffContent: string;
    try {
      diffContent = await getS3Object(CAPSULE_BUCKET, diffKey);
    } catch (error) {
      console.error('Failed to fetch diff, using empty diff', error);
      diffContent = '';
    }

    // 3. Parse diff into structured format
    const parsedDiff = parseDiff(diffContent);
    console.log('Parsed diff', {
      filesChanged: parsedDiff.changedFiles.length,
      totalAdditions: parsedDiff.totalAdditions,
      totalDeletions: parsedDiff.totalDeletions,
    });

    // 4. Get original failure logs from S3
    const logKey = capsule.replayLogKeys?.[0] || capsule.originalLogKey || `logs/original/${capsuleId}.log`;
    let logContent: string;
    try {
      logContent = await getS3Object(CAPSULE_BUCKET, logKey);
    } catch (error) {
      console.error('Failed to fetch logs', error);
      logContent = '';
    }

    // 5. Parse test failures
    const testFailures = await parseTestFailures(logContent, 'auto');
    console.log('Parsed test failures', {
      count: testFailures.length,
      frameworks: [...new Set(testFailures.map(f => f.framework))],
    });

    // 5.5. Build ChangeMap (BEFORE classification so we can check Phase 4 patterns)
    let changeMap: ChangeMap | undefined;
    try {
      const gitDiffResult: GitDiffResult = {
        changedFiles: parsedDiff.changedFiles,
        rawDiff: diffContent,
      };
      const primaryLanguage = detectPrimaryLanguage(parsedDiff);
      console.log('Detected primary language', { primaryLanguage });

      changeMap = await buildChangeMap(gitDiffResult, primaryLanguage);
      
      console.log('ChangeMap built', {
        capsuleId,
        symbolRenames: changeMap.symbolRenames.length,
        typeRenames: changeMap.typeRenames.length,
        jsImportChanges: changeMap.jsImportChanges.length,
        pyImportChanges: changeMap.pyImportChanges.length,
        jsSignatureChanges: changeMap.jsSignatureChanges.length,
        pySignatureChanges: changeMap.pySignatureChanges.length,
        pyDecoratorChanges: changeMap.pyDecoratorChanges.length,
        pyMethodChanges: changeMap.pyMethodChanges.length,
        pyFixtureChanges: changeMap.pyFixtureChanges.length,
      });
    } catch (error: any) {
      console.error('Failed to build ChangeMap', {
        capsuleId,
        error: error.message,
        stack: error.stack,
      });
      // Continue without changeMap - classification will use heuristics
      changeMap = undefined;
    }

    // 6. Classify as DRIFT or not (with ChangeMap)
    const result = await classifyDrift(
      capsule,
      parsedDiff,
      testFailures,
      changeMap
    );

    // 7. If DRIFT detected, store ChangeMap in S3
    if (result.classification === 'DRIFT' && changeMap) {
      console.log('DRIFT confirmed, storing ChangeMap', {
        capsuleId,
        driftType: result.driftType,
        patterns: result.detectedPatterns.length,
      });

      try {
        // Store ChangeMap in S3
        const changeMapKey = `changemaps/${capsuleId}.json`;
        await s3.send(
          new PutObjectCommand({
            Bucket: CAPSULE_BUCKET,
            Key: changeMapKey,
            Body: JSON.stringify(changeMap, null, 2),
            ContentType: 'application/json',
          })
        );

        console.log('ChangeMap stored in S3', { capsuleId, key: changeMapKey });

        // Update capsule with changeMapKey
        await ddb.send(
          new UpdateCommand({
            TableName: CAPSULE_TABLE,
            Key: { capsuleId },
            UpdateExpression: 'SET #changeMapKey = :changeMapKey',
            ExpressionAttributeNames: {
              '#changeMapKey': 'changeMapKey',
            },
            ExpressionAttributeValues: {
              ':changeMapKey': changeMapKey,
            },
          })
        );

        console.log('Capsule updated with changeMapKey', { capsuleId });

      } catch (error: any) {
        console.error('Failed to store ChangeMap', {
          capsuleId,
          error: error.message,
          stack: error.stack,
        });
        // Don't throw - we still want to update classification
      }
    }

    // 8. Update capsule in DynamoDB
    await updateCapsuleClassification(capsuleId, result);

    console.log('Drift classification complete', {
      capsuleId,
      classification: result.classification,
      driftType: result.driftType,
      confidence: result.confidence,
    });

    return result;

  } catch (error: any) {
    console.error('Drift classification failed', {
      capsuleId,
      error: error.message,
      stack: error.stack,
    });

    // Update capsule with error status
    await updateCapsuleClassification(capsuleId, {
      capsuleId,
      classification: 'UNKNOWN',
      confidence: 'LOW',
      reason: `Classification failed: ${error.message}`,
      detectedPatterns: [],
    });

    throw error;
  }
}

// -----------------------------------------------------------------------------
// Core Classification Logic
// -----------------------------------------------------------------------------

async function classifyDrift(
  capsule: any,
  diff: ParsedDiff,
  failures: TestFailure[],
  changeMap?: ChangeMap
): Promise<DriftClassificationResult> {
  console.log('Classifying drift', {
    capsuleId: capsule.capsuleId,
    filesChanged: diff.changedFiles.length,
    failureCount: failures.length,
    hasChangeMap: !!changeMap,
  });

  if (failures.length === 0) {
    return {
      capsuleId: capsule.capsuleId,
      classification: 'NOT_DRIFT',
      confidence: 'HIGH',
      reason: 'No test failures detected',
      detectedPatterns: [],
    };
  }

  if (diff.changedFiles.length === 0) {
    return {
      capsuleId: capsule.capsuleId,
      classification: 'NOT_DRIFT',
      confidence: 'HIGH',
      reason: 'No code changes detected',
      detectedPatterns: [],
    };
  }

  // Detect all DRIFT patterns
  const patterns: DriftPattern[] = [];

  // ========================================================================
  // PHASE 4: Check ChangeMap patterns FIRST (highest confidence)
  // ========================================================================
  if (changeMap) {
    console.log('Checking Phase 4 patterns from ChangeMap', {
      jsSignatureChanges: changeMap.jsSignatureChanges.length,
      pySignatureChanges: changeMap.pySignatureChanges.length,
      pyDecoratorChanges: changeMap.pyDecoratorChanges.length,
      pyMethodChanges: changeMap.pyMethodChanges.length,
      pyFixtureChanges: changeMap.pyFixtureChanges.length,
    });

    // JavaScript signature changes
    if (changeMap.jsSignatureChanges.length > 0) {
      for (const sigChange of changeMap.jsSignatureChanges) {
        patterns.push({
          type: 'SIGNATURE',
          confidence: 0.95,
          evidence: `Function signature changed: ${sigChange.functionName}() - ${sigChange.type.replace(/_/g, ' ')}`,
          oldSymbol: sigChange.functionName,
          affectedFiles: [sigChange.sourceFile],
        });
      }
      console.log('✅ Phase 4: JS signature changes detected', {
        count: changeMap.jsSignatureChanges.length,
        functions: changeMap.jsSignatureChanges.map(s => s.functionName),
      });
    }

    // Python signature changes
    if (changeMap.pySignatureChanges.length > 0) {
      for (const sigChange of changeMap.pySignatureChanges) {
        patterns.push({
          type: 'SIGNATURE',
          confidence: 0.95,
          evidence: `Function signature changed: ${sigChange.functionName}() - ${sigChange.type.replace(/_/g, ' ')}`,
          oldSymbol: sigChange.functionName,
          affectedFiles: [sigChange.sourceFile],
        });
      }
      console.log('✅ Phase 4: Python signature changes detected', {
        count: changeMap.pySignatureChanges.length,
        functions: changeMap.pySignatureChanges.map(s => s.functionName),
      });
    }

    // Python decorator changes
    if (changeMap.pyDecoratorChanges.length > 0) {
      for (const decChange of changeMap.pyDecoratorChanges) {
        patterns.push({
          type: 'DECORATOR',
          confidence: 0.9,
          evidence: `Decorator path changed: @${decChange.decoratorName}('${decChange.oldPath}') → @${decChange.decoratorName}('${decChange.newPath}')`,
          oldSymbol: decChange.oldPath,
          newSymbol: decChange.newPath,
          affectedFiles: [decChange.sourceFile],
        });
      }
      console.log('✅ Phase 4: Python decorator changes detected', {
        count: changeMap.pyDecoratorChanges.length,
        decorators: changeMap.pyDecoratorChanges.map(d => `${d.decoratorName}: ${d.oldPath} → ${d.newPath}`),
      });
    }

    // Python method renames
    if (changeMap.pyMethodChanges.length > 0) {
      for (const methodChange of changeMap.pyMethodChanges) {
        patterns.push({
          type: 'SYMBOL_RENAME',
          confidence: 0.9,
          evidence: `Method renamed: ${methodChange.className}.${methodChange.oldName}() → ${methodChange.className}.${methodChange.newName}()`,
          oldSymbol: methodChange.oldName,
          newSymbol: methodChange.newName,
          affectedFiles: [methodChange.sourceFile],
        });
      }
      console.log('✅ Phase 4: Python method renames detected', {
        count: changeMap.pyMethodChanges.length,
        methods: changeMap.pyMethodChanges.map(m => `${m.className}.${m.oldName} → ${m.newName}`),
      });
    }

    // Python fixture renames
    if (changeMap.pyFixtureChanges.length > 0) {
      for (const fixtureChange of changeMap.pyFixtureChanges) {
        patterns.push({
          type: 'SYMBOL_RENAME',
          confidence: 0.9,
          evidence: `Pytest fixture renamed: ${fixtureChange.oldName} → ${fixtureChange.newName}`,
          oldSymbol: fixtureChange.oldName,
          newSymbol: fixtureChange.newName,
          affectedFiles: [fixtureChange.sourceFile],
        });
      }
      console.log('✅ Phase 4: Python fixture renames detected', {
        count: changeMap.pyFixtureChanges.length,
        fixtures: changeMap.pyFixtureChanges.map(f => `${f.oldName} → ${f.newName}`),
      });
    }
  }
  // ========================================================================
  // END Phase 4 checks
  // ========================================================================

  // Pattern 1: Symbol Renames (JavaScript/TypeScript/Python)
  patterns.push(...detectSymbolRenames(diff, failures));

  // Pattern 2: Import Path Changes
  patterns.push(...detectImportPathChanges(diff, failures));

  // Pattern 3: Function Signature Changes (heuristic fallback)
  patterns.push(...detectSignatureChanges(diff, failures));

  // Pattern 4: Type Renames (TypeScript)
  patterns.push(...detectTypeRenames(diff, failures));

  // Pattern 5: Python Decorator Changes (heuristic fallback)
  patterns.push(...detectDecoratorChanges(diff, failures));

  // Pattern 6: Compilation Errors (TypeScript/JavaScript)
  patterns.push(...detectCompilationErrors(diff, failures));

  // Pattern 7: Import Errors
  patterns.push(...detectImportErrors(diff, failures));

  console.log('Detected patterns', {
    count: patterns.length,
    types: patterns.map(p => p.type),
    confidences: patterns.map(p => p.confidence),
  });

  // If no patterns detected, it's not DRIFT
  if (patterns.length === 0) {
    return {
      capsuleId: capsule.capsuleId,
      classification: 'NOT_DRIFT',
      confidence: 'MEDIUM',
      reason: 'No DRIFT patterns detected in failures',
      detectedPatterns: [],
    };
  }

  // Find highest confidence pattern
  patterns.sort((a, b) => b.confidence - a.confidence);
  const topPattern = patterns[0];

  console.log('Top pattern selected', {
    type: topPattern.type,
    confidence: topPattern.confidence,
    evidence: topPattern.evidence,
  });

  // If top pattern has high confidence (>0.7), classify as DRIFT
  if (topPattern.confidence >= 0.7) {
    return {
      capsuleId: capsule.capsuleId,
      classification: 'DRIFT',
      driftType: topPattern.type,
      confidence: 'HIGH',
      reason: topPattern.evidence,
      detectedPatterns: patterns,
    };
  }

  // Medium confidence (0.5-0.7)
  if (topPattern.confidence >= 0.5) {
    return {
      capsuleId: capsule.capsuleId,
      classification: 'DRIFT',
      driftType: topPattern.type,
      confidence: 'MEDIUM',
      reason: topPattern.evidence,
      detectedPatterns: patterns,
    };
  }

  // Low confidence - probably not fixable DRIFT
  return {
    capsuleId: capsule.capsuleId,
    classification: 'NOT_DRIFT',
    confidence: 'LOW',
    reason: 'Low confidence DRIFT patterns detected, likely not fixable',
    detectedPatterns: patterns,
  };
}

// -----------------------------------------------------------------------------
// Pattern Detectors
// -----------------------------------------------------------------------------

/**
 * Detect symbol renames (functions, classes, variables)
 * 
 * Example:
 * Diff shows: getUserById → fetchUser
 * Error says: "getUserById is not a function"
 * 
 * Confidence: HIGH if error mentions old symbol name
 */
function detectSymbolRenames(
  diff: ParsedDiff,
  failures: TestFailure[]
): DriftPattern[] {
  const patterns: DriftPattern[] = [];

  // Extract symbol renames from diff
  const renames = extractSymbolRenamesFromDiff(diff);
  
  console.log('Symbol renames extracted from diff', {
    renamesFound: renames.length,
    renames: renames.map(r => ({ oldName: r.oldName, newName: r.newName, file: r.file })),
  });
  
  console.log('Test failures to match against', {
    failureCount: failures.length,
    failures: failures.map(f => ({ 
      testFile: f.testFile, 
      errorMessage: f.errorMessage.substring(0, 200) 
    })),
  });

  // If we have symbol renames AND test failures, it's likely DRIFT
  if (renames.length > 0 && failures.length > 0) {
    for (const rename of renames) {
      const { oldName, newName, file } = rename;

      // Check each failure
      for (const failure of failures) {
        const errorText = failure.errorMessage.toLowerCase();
        const oldNameLower = oldName.toLowerCase();
        
        console.log('Checking rename against failure', {
          oldName,
          newName,
          errorContainsOldName: errorText.includes(oldNameLower),
          errorSnippet: errorText.substring(0, 150),
        });

        // High confidence: error explicitly mentions old symbol
        if (
          errorText.includes(oldNameLower) &&
          (errorText.includes('is not a function') ||
           errorText.includes('is not defined') ||
           errorText.includes('cannot find') ||
           errorText.includes('has no attribute') ||
           errorText.includes('referenceerror') ||
           errorText.includes('nameerror') ||
           errorText.includes('undefined'))
        ) {
          console.log('HIGH CONFIDENCE MATCH!', {
            oldName,
            newName,
            reason: 'Error mentions old symbol with specific error type'
          });
          
          patterns.push({
            type: 'SYMBOL_RENAME',
            confidence: 0.9,
            evidence: `Test error mentions renamed symbol "${oldName}". Symbol was renamed to "${newName}" in ${file}`,
            oldSymbol: oldName,
            newSymbol: newName,
            affectedFiles: [failure.testFile],
          });
          continue; // Don't add medium confidence for same rename
        }

        // Medium confidence: error message contains old name
        if (errorText.includes(oldNameLower)) {
          console.log('MEDIUM CONFIDENCE MATCH!', {
            oldName,
            newName,
            reason: 'Error mentions old symbol'
          });
          
          patterns.push({
            type: 'SYMBOL_RENAME',
            confidence: 0.6,
            evidence: `Test error mentions "${oldName}" which was renamed to "${newName}"`,
            oldSymbol: oldName,
            newSymbol: newName,
            affectedFiles: [failure.testFile],
          });
          continue;
        }

        // Heuristic detection - if test fails and symbol renamed, likely DRIFT
        console.log('HEURISTIC MATCH!', {
          oldName,
          newName,
          reason: 'Symbol renamed in source file, test failing'
        });
        
        patterns.push({
          type: 'SYMBOL_RENAME',
          confidence: 0.75,
          evidence: `Symbol "${oldName}" was renamed to "${newName}" in ${file}. Test "${failure.testFile}" is failing, likely due to outdated imports/references.`,
          oldSymbol: oldName,
          newSymbol: newName,
          affectedFiles: [failure.testFile],
        });
      }
    }
  }

  return patterns;
}

/**
 * Detect import path changes
 */
function detectImportPathChanges(
  diff: ParsedDiff,
  failures: TestFailure[]
): DriftPattern[] {
  const patterns: DriftPattern[] = [];

  const movedFiles = diff.changedFiles.filter(
    f => f.status === 'R' || f.status === 'A' || f.status === 'D'
  );

  for (const file of movedFiles) {
    const importChanges = extractImportPathChanges(file);

    for (const change of importChanges) {
      for (const failure of failures) {
        const errorText = failure.errorMessage.toLowerCase();

        if (
          errorText.includes('cannot find module') ||
          errorText.includes('module not found') ||
          errorText.includes('no module named') ||
          errorText.includes('importerror')
        ) {
          if (errorText.includes(change.oldPath.toLowerCase())) {
            patterns.push({
              type: 'IMPORT_PATH',
              confidence: 0.85,
              evidence: `Test error mentions old import path "${change.oldPath}". File moved to "${change.newPath}"`,
              oldSymbol: change.oldPath,
              newSymbol: change.newPath,
              affectedFiles: [failure.testFile],
            });
          }
        }
      }
    }
  }

  return patterns;
}

/**
 * Detect function signature changes (heuristic fallback)
 */
function detectSignatureChanges(
  diff: ParsedDiff,
  failures: TestFailure[]
): DriftPattern[] {
  const patterns: DriftPattern[] = [];

  for (const failure of failures) {
    const errorText = failure.errorMessage.toLowerCase();

    if (
      errorText.includes('expected') &&
      (errorText.includes('arguments') ||
       errorText.includes('parameters') ||
       errorText.includes('positional argument'))
    ) {
      patterns.push({
        type: 'SIGNATURE',
        confidence: 0.7,
        evidence: `Test failed due to argument mismatch: "${failure.errorMessage}"`,
        affectedFiles: [failure.testFile],
      });
    }

    if (
      errorText.includes('property') &&
      errorText.includes('does not exist')
    ) {
      patterns.push({
        type: 'SIGNATURE',
        confidence: 0.6,
        evidence: `Property missing from type: "${failure.errorMessage}"`,
        affectedFiles: [failure.testFile],
      });
    }
  }

  return patterns;
}

/**
 * Detect type/interface renames (TypeScript)
 */
function detectTypeRenames(
  diff: ParsedDiff,
  failures: TestFailure[]
): DriftPattern[] {
  const patterns: DriftPattern[] = [];

  const tsFiles = diff.changedFiles.filter(
    f => f.language === 'typescript'
  );

  for (const file of tsFiles) {
    const typeRenames = extractTypeRenames(file);

    for (const rename of typeRenames) {
      for (const failure of failures) {
        const errorText = failure.errorMessage.toLowerCase();

        if (errorText.includes(rename.oldName.toLowerCase())) {
          patterns.push({
            type: 'TYPE_RENAME',
            confidence: 0.75,
            evidence: `Type "${rename.oldName}" was renamed to "${rename.newName}"`,
            oldSymbol: rename.oldName,
            newSymbol: rename.newName,
            affectedFiles: [failure.testFile],
          });
        }
      }
    }
  }

  return patterns;
}

/**
 * Detect Python decorator changes (heuristic fallback)
 */
function detectDecoratorChanges(
  diff: ParsedDiff,
  failures: TestFailure[]
): DriftPattern[] {
  const patterns: DriftPattern[] = [];

  const pyFiles = diff.changedFiles.filter(f => f.language === 'python');

  for (const file of pyFiles) {
    const decoratorChanges = extractDecoratorChanges(file);

    for (const change of decoratorChanges) {
      for (const failure of failures) {
        const errorText = failure.errorMessage.toLowerCase();

        if (
          errorText.includes('mock') ||
          errorText.includes('patch') ||
          errorText.includes('attributeerror')
        ) {
          patterns.push({
            type: 'DECORATOR',
            confidence: 0.7,
            evidence: `Decorator changed in ${file.path}: ${change.description}`,
            affectedFiles: [failure.testFile],
          });
        }
      }
    }
  }

  return patterns;
}

/**
 * Detect TypeScript/JavaScript compilation errors
 */
function detectCompilationErrors(
  diff: ParsedDiff,
  failures: TestFailure[]
): DriftPattern[] {
  const patterns: DriftPattern[] = [];
  
  const renames = extractSymbolRenamesFromDiff(diff);
  const renameMap = new Map(renames.map(r => [r.oldName.toLowerCase(), r.newName]));

  for (const failure of failures) {
    const errorText = failure.errorMessage.toLowerCase();

    // TypeScript: "Cannot find name 'X'"
    const cannotFindMatch = errorText.match(/cannot find name ['"`](\w+)['"`]/i);
    if (cannotFindMatch) {
      const missingName = cannotFindMatch[1];
      const newName = renameMap.get(missingName.toLowerCase());
      
      patterns.push({
        type: 'SYMBOL_RENAME',
        confidence: newName ? 0.95 : 0.7,
        evidence: newName 
          ? `TypeScript error: Cannot find name "${missingName}". This symbol was renamed to "${newName}"`
          : `TypeScript error: Cannot find name "${missingName}". Symbol may have been renamed or removed`,
        oldSymbol: missingName,
        newSymbol: newName,
        affectedFiles: [failure.testFile],
      });
    }

    // TypeScript: "Property 'X' does not exist on type"
    const propertyMatch = errorText.match(/property ['"`](\w+)['"`] does not exist/i);
    if (propertyMatch) {
      const missingProp = propertyMatch[1];
      const newName = renameMap.get(missingProp.toLowerCase());
      
      patterns.push({
        type: 'SYMBOL_RENAME',
        confidence: newName ? 0.9 : 0.65,
        evidence: newName
          ? `Property "${missingProp}" does not exist. It was renamed to "${newName}"`
          : `Property "${missingProp}" does not exist on type`,
        oldSymbol: missingProp,
        newSymbol: newName,
        affectedFiles: [failure.testFile],
      });
    }

    // TypeScript: "Module has no exported member 'X'"
    const exportMatch = errorText.match(/module.*has no exported member ['"`](\w+)['"`]/i);
    if (exportMatch) {
      const missingExport = exportMatch[1];
      const newName = renameMap.get(missingExport.toLowerCase());
      
      patterns.push({
        type: 'SYMBOL_RENAME',
        confidence: newName ? 0.95 : 0.75,
        evidence: newName
          ? `Module has no exported member "${missingExport}". It was renamed to "${newName}"`
          : `Module has no exported member "${missingExport}"`,
        oldSymbol: missingExport,
        newSymbol: newName,
        affectedFiles: [failure.testFile],
      });
    }

    // JavaScript: "X is not defined"
    const notDefinedMatch = errorText.match(/(\w+) is not defined/i);
    if (notDefinedMatch) {
      const undefinedName = notDefinedMatch[1];
      const newName = renameMap.get(undefinedName.toLowerCase());
      
      const commonGlobals = ['window', 'document', 'console', 'process', 'require'];
      if (!commonGlobals.includes(undefinedName.toLowerCase())) {
        patterns.push({
          type: 'SYMBOL_RENAME',
          confidence: newName ? 0.85 : 0.6,
          evidence: newName
            ? `ReferenceError: "${undefinedName}" is not defined. It was renamed to "${newName}"`
            : `ReferenceError: "${undefinedName}" is not defined`,
          oldSymbol: undefinedName,
          newSymbol: newName,
          affectedFiles: [failure.testFile],
        });
      }
    }

    // JavaScript: "X is not a function"
    const notFunctionMatch = errorText.match(/(\w+) is not a function/i);
    if (notFunctionMatch) {
      const notAFunction = notFunctionMatch[1];
      const newName = renameMap.get(notAFunction.toLowerCase());
      
      patterns.push({
        type: 'SYMBOL_RENAME',
        confidence: newName ? 0.9 : 0.7,
        evidence: newName
          ? `TypeError: "${notAFunction}" is not a function. It was renamed to "${newName}"`
          : `TypeError: "${notAFunction}" is not a function`,
        oldSymbol: notAFunction,
        newSymbol: newName,
        affectedFiles: [failure.testFile],
      });
    }

    // Python: "NameError: name 'X' is not defined"
    const pythonNameError = errorText.match(/nameerror:.*name ['"`](\w+)['"`] is not defined/i);
    if (pythonNameError) {
      const missingName = pythonNameError[1];
      const newName = renameMap.get(missingName.toLowerCase());
      
      const commonBuiltins = ['self', 'cls', 'super', 'print', 'len', 'str', 'int', 'list', 'dict'];
      if (!commonBuiltins.includes(missingName.toLowerCase())) {
        patterns.push({
          type: 'SYMBOL_RENAME',
          confidence: newName ? 0.95 : 0.75,
          evidence: newName
            ? `NameError: name "${missingName}" is not defined. It was renamed to "${newName}"`
            : `NameError: name "${missingName}" is not defined`,
          oldSymbol: missingName,
          newSymbol: newName,
          affectedFiles: [failure.testFile],
        });
      }
    }

    // Python: "AttributeError: module 'X' has no attribute 'Y'"
    const pythonModuleAttr = errorText.match(/attributeerror:.*module ['"`](\w+)['"`] has no attribute ['"`](\w+)['"`]/i);
    if (pythonModuleAttr) {
      const missingAttr = pythonModuleAttr[2];
      const newName = renameMap.get(missingAttr.toLowerCase());
      
      patterns.push({
        type: 'SYMBOL_RENAME',
        confidence: newName ? 0.95 : 0.8,
        evidence: newName
          ? `AttributeError: module has no attribute "${missingAttr}". It was renamed to "${newName}"`
          : `AttributeError: module has no attribute "${missingAttr}"`,
        oldSymbol: missingAttr,
        newSymbol: newName,
        affectedFiles: [failure.testFile],
      });
    }

    // Python: "AttributeError: 'X' object has no attribute 'Y'"
    const pythonObjectAttr = errorText.match(/attributeerror:.*['"`](\w+)['"`] object has no attribute ['"`](\w+)['"`]/i);
    if (pythonObjectAttr) {
      const missingAttr = pythonObjectAttr[2];
      const newName = renameMap.get(missingAttr.toLowerCase());
      
      patterns.push({
        type: 'SYMBOL_RENAME',
        confidence: newName ? 0.85 : 0.7,
        evidence: newName
          ? `AttributeError: object has no attribute "${missingAttr}". It was renamed to "${newName}"`
          : `AttributeError: object has no attribute "${missingAttr}"`,
        oldSymbol: missingAttr,
        newSymbol: newName,
        affectedFiles: [failure.testFile],
      });
    }

    // Python: "TypeError: X() takes N positional arguments but M were given"
    const pythonTypeError = errorText.match(/typeerror:.*(\w+)\(\) takes (\d+) positional argument/i);
    if (pythonTypeError) {
      const functionName = pythonTypeError[1];
      
      patterns.push({
        type: 'SIGNATURE',
        confidence: 0.85,
        evidence: `TypeError: Function signature mismatch for "${functionName}()". Arguments count changed`,
        oldSymbol: functionName,
        affectedFiles: [failure.testFile],
      });
    }

    // Python: Generic AttributeError (catch-all)
    if (errorText.includes('attributeerror') && !pythonModuleAttr && !pythonObjectAttr) {
      const attrMatch = errorText.match(/['"`](\w+)['"`]/);
      if (attrMatch) {
        const attr = attrMatch[1];
        const newName = renameMap.get(attr.toLowerCase());
        
        patterns.push({
          type: 'SYMBOL_RENAME',
          confidence: newName ? 0.75 : 0.5,
          evidence: newName
            ? `AttributeError mentions "${attr}". It may have been renamed to "${newName}"`
            : `AttributeError mentions "${attr}"`,
          oldSymbol: attr,
          newSymbol: newName,
          affectedFiles: [failure.testFile],
        });
      }
    }
  }

  return patterns;
}

/**
 * Detect import-related errors
 */
function detectImportErrors(
  diff: ParsedDiff,
  failures: TestFailure[]
): DriftPattern[] {
  const patterns: DriftPattern[] = [];
  
  const renames = extractSymbolRenamesFromDiff(diff);
  const renameMap = new Map(renames.map(r => [r.oldName.toLowerCase(), r.newName]));

  for (const failure of failures) {
    const errorText = failure.errorMessage.toLowerCase();

    // ES6: "The requested module does not provide an export named 'X'"
    const namedExportMatch = errorText.match(/does not provide an export named ['"`](\w+)['"`]/i);
    if (namedExportMatch) {
      const missingExport = namedExportMatch[1];
      const newName = renameMap.get(missingExport.toLowerCase());
      
      patterns.push({
        type: 'SYMBOL_RENAME',
        confidence: newName ? 0.95 : 0.8,
        evidence: newName
          ? `Import error: Module does not export "${missingExport}". It was renamed to "${newName}"`
          : `Import error: Module does not export "${missingExport}"`,
        oldSymbol: missingExport,
        newSymbol: newName,
        affectedFiles: [failure.testFile],
      });
    }

    // Python: "ImportError: cannot import name 'X'"
    const pythonImportMatch = errorText.match(/cannot import name ['"`](\w+)['"`]/i);
    if (pythonImportMatch) {
      const missingImport = pythonImportMatch[1];
      const newName = renameMap.get(missingImport.toLowerCase());
      
      patterns.push({
        type: 'SYMBOL_RENAME',
        confidence: newName ? 0.95 : 0.8,
        evidence: newName
          ? `ImportError: cannot import name "${missingImport}". It was renamed to "${newName}"`
          : `ImportError: cannot import name "${missingImport}"`,
        oldSymbol: missingImport,
        newSymbol: newName,
        affectedFiles: [failure.testFile],
      });
    }

    // Python: "ModuleNotFoundError: No module named 'X'"
    const pythonModuleNotFound = errorText.match(/modulenotfounderror:.*no module named ['"`]([^'"`]+)['"`]/i);
    if (pythonModuleNotFound) {
      const missingModule = pythonModuleNotFound[1];
      
      patterns.push({
        type: 'IMPORT_PATH',
        confidence: 0.85,
        evidence: `ModuleNotFoundError: No module named "${missingModule}". Module may have been moved or renamed`,
        oldSymbol: missingModule,
        affectedFiles: [failure.testFile],
      });
    }

    // Python: Generic "No module named"
    if (errorText.includes('no module named') && !pythonModuleNotFound) {
      const moduleMatch = errorText.match(/no module named ['"`]([^'"`]+)['"`]/i);
      if (moduleMatch) {
        patterns.push({
          type: 'IMPORT_PATH',
          confidence: 0.8,
          evidence: `ImportError: No module named "${moduleMatch[1]}". Module may have been moved or renamed`,
          oldSymbol: moduleMatch[1],
          affectedFiles: [failure.testFile],
        });
      }
    }

    // General module not found
    if (
      errorText.includes('cannot find module') ||
      errorText.includes('module not found') ||
      errorText.includes('no such file or directory')
    ) {
      const moduleMatch = errorText.match(/['"`]([^'"`]+)['"`]/);
      if (moduleMatch) {
        patterns.push({
          type: 'IMPORT_PATH',
          confidence: 0.7,
          evidence: `Cannot find module "${moduleMatch[1]}". File may have been moved or renamed`,
          oldSymbol: moduleMatch[1],
          affectedFiles: [failure.testFile],
        });
      }
    }
  }

  return patterns;
}

// -----------------------------------------------------------------------------
// Diff Parsing Helpers
// -----------------------------------------------------------------------------

interface ParsedDiff {
  changedFiles: ChangedFile[];
  totalAdditions: number;
  totalDeletions: number;
}

function parseDiff(diffContent: string): ParsedDiff {
  const changedFiles: ChangedFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  if (!diffContent) {
    return { changedFiles, totalAdditions, totalDeletions };
  }

  const fileSections = diffContent.split(/^diff --git /m).filter(Boolean);

  for (const section of fileSections) {
    const lines = section.split('\n');
    const firstLine = lines[0];

    const match = firstLine.match(/a\/(.+?)\s+b\/(.+)/);
    if (!match) continue;

    const path = match[2];

    let status: 'M' | 'A' | 'D' | 'R' = 'M';
    if (section.includes('new file mode')) status = 'A';
    else if (section.includes('deleted file mode')) status = 'D';
    else if (section.includes('rename from')) status = 'R';

    let additions = 0;
    let deletions = 0;
    for (const line of lines) {
      if (line.startsWith('+') && !line.startsWith('+++')) additions++;
      if (line.startsWith('-') && !line.startsWith('---')) deletions++;
    }

    totalAdditions += additions;
    totalDeletions += deletions;

    const language = detectLanguage(path);

    changedFiles.push({
      path,
      status,
      additions,
      deletions,
      diff: section,
      language,
    });
  }

  return { changedFiles, totalAdditions, totalDeletions };
}

function detectLanguage(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';

  const langMap: Record<string, string> = {
    'ts': 'typescript',
    'tsx': 'typescript',
    'js': 'javascript',
    'jsx': 'javascript',
    'py': 'python',
    'rb': 'ruby',
    'go': 'go',
    'java': 'java',
  };

  return langMap[ext] || 'unknown';
}

// -----------------------------------------------------------------------------
// Symbol Extraction Helpers
// -----------------------------------------------------------------------------

interface SymbolRename {
  oldName: string;
  newName: string;
  file: string;
  type: 'function' | 'class' | 'variable';
}

function extractSymbolRenamesFromDiff(diff: ParsedDiff): SymbolRename[] {
  const renames: SymbolRename[] = [];

  for (const file of diff.changedFiles) {
    if (file.language === 'javascript' || file.language === 'typescript') {
      const lines = file.diff.split('\n');
      
      for (let i = 0; i < lines.length - 1; i++) {
        const currentLine = lines[i];
        const nextLine = lines[i + 1];
        
        const oldFuncMatch = currentLine.match(/^-\s*(?:export\s+)?(?:async\s+)?(?:function\s+|const\s+)(\w+)/);
        const newFuncMatch = nextLine.match(/^\+\s*(?:export\s+)?(?:async\s+)?(?:function\s+|const\s+)(\w+)/);
        
        if (oldFuncMatch && newFuncMatch && oldFuncMatch[1] !== newFuncMatch[1]) {
          renames.push({
            oldName: oldFuncMatch[1],
            newName: newFuncMatch[1],
            file: file.path,
            type: 'function',
          });
        }
        
        const oldClassMatch = currentLine.match(/^-\s*(?:export\s+)?class\s+(\w+)/);
        const newClassMatch = nextLine.match(/^\+\s*(?:export\s+)?class\s+(\w+)/);
        
        if (oldClassMatch && newClassMatch && oldClassMatch[1] !== newClassMatch[1]) {
          renames.push({
            oldName: oldClassMatch[1],
            newName: newClassMatch[1],
            file: file.path,
            type: 'class',
          });
        }
      }
    }

    if (file.language === 'python') {
      const lines = file.diff.split('\n');
      
      for (let i = 0; i < lines.length - 1; i++) {
        const currentLine = lines[i];
        const nextLine = lines[i + 1];
        
        const oldPyFunc = currentLine.match(/^-\s*def\s+(\w+)\(/);
        const newPyFunc = nextLine.match(/^\+\s*def\s+(\w+)\(/);
        
        if (oldPyFunc && newPyFunc && oldPyFunc[1] !== newPyFunc[1]) {
          renames.push({
            oldName: oldPyFunc[1],
            newName: newPyFunc[1],
            file: file.path,
            type: 'function',
          });
        }
        
        const oldPyClass = currentLine.match(/^-\s*class\s+(\w+)/);
        const newPyClass = nextLine.match(/^\+\s*class\s+(\w+)/);
        
        if (oldPyClass && newPyClass && oldPyClass[1] !== newPyClass[1]) {
          renames.push({
            oldName: oldPyClass[1],
            newName: newPyClass[1],
            file: file.path,
            type: 'class',
          });
        }
      }
    }
  }

  return renames;
}

interface ImportPathChange {
  oldPath: string;
  newPath: string;
  file: string;
}

function extractImportPathChanges(file: ChangedFile): ImportPathChange[] {
  const changes: ImportPathChange[] = [];

  if (file.language === 'javascript' || file.language === 'typescript') {
    const importChanges = file.diff.matchAll(
      /-\s*import\s+.*from\s+['"]([^'"]+)['"]\n\+\s*import\s+.*from\s+['"]([^'"]+)['"]/g
    );
    for (const match of importChanges) {
      changes.push({
        oldPath: match[1],
        newPath: match[2],
        file: file.path,
      });
    }
  }

  if (file.language === 'python') {
    const pyImportChanges = file.diff.matchAll(
      /-\s*from\s+([\w.]+)\s+import\n\+\s*from\s+([\w.]+)\s+import/g
    );
    for (const match of pyImportChanges) {
      changes.push({
        oldPath: match[1],
        newPath: match[2],
        file: file.path,
      });
    }
  }

  return changes;
}

interface TypeRename {
  oldName: string;
  newName: string;
}

function extractTypeRenames(file: ChangedFile): TypeRename[] {
  const renames: TypeRename[] = [];

  const typeRenames = file.diff.matchAll(
    /-\s*(?:export\s+)?(?:interface|type)\s+(\w+).*\n\+\s*(?:export\s+)?(?:interface|type)\s+(\w+)/g
  );
  for (const match of typeRenames) {
    renames.push({
      oldName: match[1],
      newName: match[2],
    });
  }

  return renames;
}

interface DecoratorChange {
  description: string;
  oldDecorator?: string;
  newDecorator?: string;
}

function extractDecoratorChanges(file: ChangedFile): DecoratorChange[] {
  const changes: DecoratorChange[] = [];

  const decoratorChanges = file.diff.matchAll(
    /-\s*@(patch|mock)\(['"]([^'"]+)['"]\)\n\+\s*@(patch|mock)\(['"]([^'"]+)['"]\)/g
  );
  for (const match of decoratorChanges) {
    changes.push({
      description: `@${match[1]} target changed from "${match[2]}" to "${match[4]}"`,
      oldDecorator: `@${match[1]}('${match[2]}')`,
      newDecorator: `@${match[3]}('${match[4]}')`,
    });
  }

  return changes;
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

async function updateCapsuleClassification(
  capsuleId: string,
  result: DriftClassificationResult
): Promise<void> {
  const updateExpression: string[] = [];
  const expressionAttributeNames: Record<string, string> = {};
  const expressionAttributeValues: Record<string, any> = {};

  updateExpression.push('#driftClassification = :driftClassification');
  expressionAttributeNames['#driftClassification'] = 'driftClassification';
  expressionAttributeValues[':driftClassification'] = result.classification;

  if (result.driftType) {
    updateExpression.push('#driftType = :driftType');
    expressionAttributeNames['#driftType'] = 'driftType';
    expressionAttributeValues[':driftType'] = result.driftType;
  }

  updateExpression.push('#driftConfidence = :driftConfidence');
  expressionAttributeNames['#driftConfidence'] = 'driftConfidence';
  expressionAttributeValues[':driftConfidence'] = result.confidence;

  updateExpression.push('#driftReason = :driftReason');
  expressionAttributeNames['#driftReason'] = 'driftReason';
  expressionAttributeValues[':driftReason'] = result.reason;

  if (result.classification === 'DRIFT') {
    updateExpression.push('#status = :status');
    expressionAttributeNames['#status'] = 'status';
    expressionAttributeValues[':status'] = 'DRIFT_CONFIRMED';
  } else {
    updateExpression.push('#status = :status');
    expressionAttributeNames['#status'] = 'status';
    expressionAttributeValues[':status'] = 'DRIFT_REJECTED';
  }

  updateExpression.push('#updatedAt = :updatedAt');
  expressionAttributeNames['#updatedAt'] = 'updatedAt';
  expressionAttributeValues[':updatedAt'] = new Date().toISOString();

  await ddb.send(
    new UpdateCommand({
      TableName: CAPSULE_TABLE,
      Key: { capsuleId },
      UpdateExpression: `SET ${updateExpression.join(', ')}`,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues,
    })
  );

  console.log('Updated capsule classification', {
    capsuleId,
    classification: result.classification,
    driftType: result.driftType,
  });
}

// -----------------------------------------------------------------------------
// Helper Functions
// -----------------------------------------------------------------------------

function detectPrimaryLanguage(diff: ParsedDiff): Language {
  const langCounts = new Map<string, number>();
  
  for (const file of diff.changedFiles) {
    const lang = file.language;
    if (lang && lang !== 'unknown') {
      langCounts.set(lang, (langCounts.get(lang) || 0) + 1);
    }
  }
  
  let maxLang: Language = 'javascript';
  let maxCount = 0;
  
  for (const [lang, count] of langCounts) {
    if (count > maxCount) {
      maxCount = count;
      maxLang = lang as Language;
    }
  }
  
  return maxLang;
}
