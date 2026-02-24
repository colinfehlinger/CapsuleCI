/**
 * CapsuleCI Types
 *
 * Canonical shared types for Capsule lifecycle + Causality V0 + Drift Fixer (Phase 1).
 *
 * Goal:
 * - Keep existing Capsule/Causality fields backward-compatible (optional extensions).
 * - Add Drift Fixer pipeline types in a way that matches the current codebase.
 */

// =============================================================================
// Status Types
// =============================================================================

/**
 * V2 Base Statuses (existing)
 */
export type BaseStatus =
  | 'NEW'
  | 'PENDING'
  | 'FAILED'
  | 'REPLAY_PENDING'
  | 'REPLAY_RUNNING'
  | 'REPLAY_DONE'
  | 'REPLAY_FAILED'
  | 'REPLAY_TIMED_OUT'
  | 'DIFF_PENDING'
  | 'DIFF_RUNNING'
  | 'DIFF_DONE'
  | 'CLASSIFIED';

/**
 * Causality V0 Additional Statuses
 */
export type CausalityStatus =
  | 'LAST_GREEN_PENDING'
  | 'LAST_GREEN_FOUND'
  | 'LAST_GREEN_NOT_FOUND'
  | 'LAST_GREEN_ERROR'
  | 'DUAL_REPLAY_PENDING'
  | 'DUAL_REPLAY_RUNNING'
  | 'ATTRIBUTION_PENDING'
  | 'ATTRIBUTION_COMPLETE'
  | 'PR_COMMENTED';

/**
 * Drift Fixer (Phase 1) Pipeline Statuses
 * (used by drift-fixer-sweeper.ts + lambdas)
 */
export type DriftFixerStatus =
  | 'DRIFT_CLASSIFICATION_PENDING'
  | 'DRIFT_CONFIRMED'
  | 'DRIFT_REJECTED'
  | 'CHANGE_MAP_BUILDING'
  | 'CHANGE_MAP_COMPLETE'
  | 'PATCH_GENERATION_PENDING'
  | 'PATCH_GENERATION_COMPLETE'
  | 'VERIFICATION_PENDING'
  | 'VERIFICATION_PASSED'
  | 'VERIFICATION_FAILED'
  | 'FIX_PR_PENDING'
  | 'FIX_PR_CREATED';

/**
 * Combined Status Type
 */
export type CapsuleStatus = BaseStatus | CausalityStatus | DriftFixerStatus;

// =============================================================================
// Last Green Lookup Types
// =============================================================================

export type LastGreenLookupStatus =
  | 'PENDING'
  | 'FOUND'
  | 'FOUND_PARENT' // PUSH_TO_DEFAULT mode: parent commit used as green
  | 'NOT_NEEDED' // PUSH_TO_DEFAULT mode: initial status before sweeper runs
  | 'NOT_FOUND'
  | 'ERROR';

// =============================================================================
// Replay Stream Types
// =============================================================================

/**
 * Stream lifecycle statuses (writer-owned by runner/sweeper depending on architecture).
 * Keep legacy 'DONE' + 'UNKNOWN' for backward compatibility, but prefer PASSED/FAILED/TIMED_OUT.
 */
export type ReplayStreamStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'DONE' // legacy/ambiguous
  | 'FAILED'
  | 'TIMED_OUT'
  | 'ERROR'
  | 'UNKNOWN'; // legacy/ambiguous

/**
 * Stream result statuses (sweeper-owned). These should be the ones UI/attribution lean on.
 */
export type ReplayStreamResult =
  | 'PASSED'
  | 'FAILED'
  | 'TIMED_OUT'
  | 'ERROR'
  | 'UNKNOWN';

/**
 * Individual replay stream state (optional nested form; most code uses flat head* and green* fields).
 */
export interface ReplayStream {
  attempts: number;
  status: ReplayStreamStatus;
  result?: ReplayStreamResult;
  taskArns?: string[];
  logKeys?: string[];
  exitCodes?: (number | null)[];
  startedAt?: string;
  doneAt?: string;
  error?: string;
}

/**
 * Map of replay streams (head and green)
 */
export interface ReplaysByStream {
  head?: ReplayStream;
  green?: ReplayStream;
}

// =============================================================================
// Attribution Types (CANONICAL CONTRACT)
// =============================================================================

/**
 * Attribution status is lifecycle / processing state (NOT the verdict).
 */
export type AttributionStatus = 'PENDING' | 'COMPLETE' | 'SKIPPED' | 'ERROR';

/**
 * Attribution verdict is the UI-facing decision.
 */
export type AttributionVerdict = 'BLAMED' | 'INCONCLUSIVE' | 'ERROR';

export type AttributionConfidence = 'HIGH' | 'MEDIUM' | 'LOW';

export interface AttributionDetails {
  headReplayPassed: boolean;
  greenReplayPassed: boolean;
  signaturesMatch: boolean;
  signatureSimilarity?: number;
}

export interface FailureSignature {
  exitCode?: number;
  errorType?: string;
  errorMessage?: string;
  failingFile?: string;
  failingLine?: number;
  stackTraceHash?: string;
  testName?: string;
}

// =============================================================================
// Capsule Interface
// =============================================================================

/**
 * The canonical Capsule interface.
 *
 * Design Principle: Backward-Compatible Extension
 * - All causality fields are optional
 * - Old V2 capsules will simply not have causality fields
 * - Old V2 capsules will be ignored by causality sweepers
 */
export interface Capsule {
  // -------------------------------------------------------------------------
  // Core Identity (Required)
  // -------------------------------------------------------------------------
  capsuleId: string;
  orgId: string;
  orgProject: string;
  repo: string;
  createdAt: string;
  env: string;

  // -------------------------------------------------------------------------
  // Event Context
  // -------------------------------------------------------------------------
  eventType?: string;
  githubDeliveryId?: string;
  githubJobId?: number;

  // -------------------------------------------------------------------------
  // PR Context (Required for Causality / Drift Fixer)
  // -------------------------------------------------------------------------
  prNumber?: number;
  branch?: string;
  ref?: string;

  // -------------------------------------------------------------------------
  // Commit & Workflow
  // -------------------------------------------------------------------------
  commitSha?: string;
  workflowName?: string;
  workflowRunId?: number;
  workflowId?: number;

  // -------------------------------------------------------------------------
  // Failure Context
  // -------------------------------------------------------------------------
  failingCommand?: string;
  containerImage?: string;
  repoHttpUrl?: string;
  failureClass?: string;
  failureType?: string;

  // -------------------------------------------------------------------------
  // S3 Artifact Keys
  // -------------------------------------------------------------------------
  capsuleKey?: string;
  scriptKey?: string;
  originalLogKey?: string;

  // -------------------------------------------------------------------------
  // Status & Lifecycle
  // -------------------------------------------------------------------------
  status: CapsuleStatus;
  updatedAt?: string;

  // -------------------------------------------------------------------------
  // V2 Replay Fields (Single Stream)
  // -------------------------------------------------------------------------
  replayRequestedAttempts?: number;
  replayAttempts?: number;
  replayLogKeys?: string[];
  replayTaskArns?: string[];
  replayExitCodes?: (number | null)[];
  replayLaunchErrors?: string[];
  replayStartedAt?: string;
  replayDoneAt?: string;
  replayFailedAt?: string;
  replayError?: string;
  replayWaitSummary?: string;
  replayTerminalStatus?: string;
  lastReplaySweepAt?: string;

  // -------------------------------------------------------------------------
  // V2 Diff Fields
  // -------------------------------------------------------------------------
  diffPending?: boolean;
  diffInProgress?: boolean;
  diffStartedAt?: string;
  diffCompletedAt?: string;
  diffKey?: string;
  diffError?: string;
  diffSummary?: string;
  diffDoneAt?: string;
  diffLastTriedAt?: string;

  // -------------------------------------------------------------------------
  // V2 Classification Fields
  // -------------------------------------------------------------------------
  consistencyPercent?: number | null;
  isFlaky?: boolean | null;

  // -------------------------------------------------------------------------
  // CAUSALITY V0: Last Green Lookup
  // -------------------------------------------------------------------------
  lastGreenSha?: string;
  lastGreenRunId?: number;
  lastGreenRunCreatedAt?: string;

  lastGreenLookupStatus?: LastGreenLookupStatus;
  lastGreenLookupAt?: string;
  lastGreenLookupError?: string;
  lastGreenFoundAt?: string;

  // -------------------------------------------------------------------------
  // CAUSALITY V0: Replay Streams (Dual Replay)
  // -------------------------------------------------------------------------
  causalityMode?: 'SINGLE_REPLAY' | 'DUAL_REPLAY' | 'PR' | 'PUSH_TO_DEFAULT';

  causalityStartedAt?: string;
  dualReplayStartedAt?: string;

  replaysByStream?: ReplaysByStream;

  // Flat structure (preferred for DynamoDB)
  headReplayStatus?: ReplayStreamStatus | ReplayStreamResult;
  headReplayAttempts?: number;
  headReplayTaskArns?: string[];
  headReplayLogKeys?: string[];
  headReplayLogKey?: string;
  headReplayExitCodes?: (number | null)[];
  headReplayStartedAt?: string;
  headReplayDoneAt?: string;
  headReplayError?: string;
  headReplayPassed?: boolean;

  greenReplayStatus?: ReplayStreamStatus | ReplayStreamResult;
  greenReplayAttempts?: number;
  greenReplayTaskArns?: string[];
  greenReplayLogKeys?: string[];
  greenReplayLogKey?: string;
  greenReplayExitCodes?: (number | null)[];
  greenReplayStartedAt?: string;
  greenReplayDoneAt?: string;
  greenReplayError?: string;
  greenReplayPassed?: boolean;

  // -------------------------------------------------------------------------
  // CAUSALITY V0: Attribution
  // -------------------------------------------------------------------------
  attributionStatus?: AttributionStatus;
  attributionVerdict?: AttributionVerdict;
  attributionReason?: string;
  attributionConfidence?: AttributionConfidence;
  attributionTimestamp?: string;
  attributionDetails?: AttributionDetails;

  attributionDiffKey?: string;
  attributionError?: string;

  // -------------------------------------------------------------------------
  // CAUSALITY V0: PR Comment
  // -------------------------------------------------------------------------
  prCommented?: boolean;
  prCommentedAt?: string;
  prCommentId?: number;
  prCommentError?: string;

  // -------------------------------------------------------------------------
  // DRIFT FIXER: Classification + Artifact Keys + Verification
  // (used by drift-classifier.ts, drift-fixer-sweeper.ts, verification-runner.ts, fix-pr-creator.ts)
  // -------------------------------------------------------------------------
  driftClassification?: DriftClassification;
  driftType?: DriftType;
  driftConfidence?: DriftConfidence;
  driftReason?: string;

  changeMapKey?: string;
  patchesKey?: string;

  verificationRuns?: number;
  verificationPassed?: number;
  verificationStartedAt?: string;
  verificationCompletedAt?: string;
  verificationError?: string;

  fixPrNumber?: number;
  fixPrUrl?: string;
  fixPrCreatedAt?: string;
  fixPrError?: string;

  // -------------------------------------------------------------------------
  // Raw Payload (for debugging)
  // -------------------------------------------------------------------------
  rawPayload?: unknown;
}

// =============================================================================
// Event Interfaces (Causality)
// =============================================================================

export interface LastGreenLookupEvent {
  capsuleId: string;
  owner: string;
  repo: string;
  branch: string; // "main"
  workflowId: number; // Option A: filter by workflow id
  workflowName?: string; // optional, logs/debug only
  currentCommitSha: string;
  triggeredAt?: string;
}

export interface ReplayRunnerEvent {
  capsuleId: string;
  stream?: 'head' | 'green';
  replayType?: 'HEAD' | 'GREEN';
  commitShaOverride?: string;
  attempt?: number;
}

export interface AttributionEngineEvent {
  capsuleId: string;
}

export type PrCommenterVerdict = 'BLAMED' | 'INCONCLUSIVE' | 'ERROR';

export interface PrCommenterEvent {
  capsuleId: string;
  verdict: PrCommenterVerdict;
  reason: string;
  confidence: AttributionConfidence;
  details: AttributionDetails;
}

// =============================================================================
// Result Interfaces (Causality)
// =============================================================================

export interface LastGreenLookupResult {
  capsuleId: string;
  status: LastGreenLookupStatus; // PENDING | FOUND | NOT_FOUND | ERROR
  lastGreenSha?: string;
  lastGreenRunId?: number;
  error?: string;
  elapsedMs?: number;
}

export interface AttributionResult {
  capsuleId: string;
  verdict: AttributionVerdict;
  reason: string;
  confidence: AttributionConfidence;
  details: AttributionDetails;
}

export interface PrCommenterResult {
  capsuleId: string;
  commented: boolean;
  prNumber?: number;
  commentId?: number;
  error?: string;
}

// =============================================================================
// Utility Helpers (Causality)
// =============================================================================

export function isCausalityCapsule(capsule: Capsule): boolean {
  return (
    capsule.causalityMode === 'DUAL_REPLAY' ||
    capsule.causalityMode === 'PR' ||
    capsule.causalityMode === 'PUSH_TO_DEFAULT' ||
    capsule.lastGreenLookupStatus !== undefined ||
    capsule.headReplayStatus !== undefined ||
    capsule.greenReplayStatus !== undefined
  );
}

function normUpper(v: unknown): string {
  return String(v ?? '').trim().toUpperCase();
}

function getPrimaryLogKey(capsule: Capsule, which: 'head' | 'green'): string {
  if (which === 'head') {
    if (
      typeof capsule.headReplayLogKey === 'string' &&
      capsule.headReplayLogKey.trim()
    )
      return capsule.headReplayLogKey.trim();

    const arr = capsule.headReplayLogKeys;
    if (Array.isArray(arr) && typeof arr[0] === 'string' && arr[0].trim())
      return arr[0].trim();

    return '';
  }

  if (
    typeof capsule.greenReplayLogKey === 'string' &&
    capsule.greenReplayLogKey.trim()
  )
    return capsule.greenReplayLogKey.trim();

  const arr = capsule.greenReplayLogKeys;
  if (Array.isArray(arr) && typeof arr[0] === 'string' && arr[0].trim())
    return arr[0].trim();

  return '';
}

function isTerminalReplayStatus(v: unknown): boolean {
  const s = normUpper(v);
  if (s === 'PASSED' || s === 'FAILED' || s === 'TIMED_OUT' || s === 'ERROR')
    return true;
  if (s === 'DONE' || s === 'UNKNOWN') return true;
  return false;
}

export function isReadyForAttribution(capsule: Capsule): boolean {
  const greenLookup = normUpper(capsule.lastGreenLookupStatus);
  const greenOk = greenLookup === 'FOUND' || greenLookup === 'FOUND_PARENT';

  const headAttempts =
    typeof capsule.headReplayAttempts === 'number'
      ? capsule.headReplayAttempts
      : Number(capsule.headReplayAttempts);

  const greenAttempts =
    typeof capsule.greenReplayAttempts === 'number'
      ? capsule.greenReplayAttempts
      : Number(capsule.greenReplayAttempts);

  if (!Number.isFinite(headAttempts) || headAttempts <= 0) return false;
  if (!Number.isFinite(greenAttempts) || greenAttempts <= 0) return false;

  const headTerminal = isTerminalReplayStatus(capsule.headReplayStatus);
  const greenTerminal = isTerminalReplayStatus(capsule.greenReplayStatus);

  const headLog = getPrimaryLogKey(capsule, 'head');
  const greenLog = getPrimaryLogKey(capsule, 'green');

  return greenOk && headTerminal && greenTerminal && !!headLog && !!greenLog;
}

export function isAttributed(capsule: Capsule): boolean {
  const aStatus = normUpper(capsule.attributionStatus);
  return (
    aStatus === 'COMPLETE' ||
    capsule.status === 'ATTRIBUTION_COMPLETE' ||
    capsule.status === 'PR_COMMENTED'
  );
}

// =============================================================================
// Drift Fixer Types (Phase 1) — matches current codebase
// =============================================================================

export type Language = 'javascript' | 'typescript' | 'python' | 'unknown';

/**
 * Drift types used across:
 * - drift-fixer-engine.ts (PR title labels)
 * - drift-classifier.ts (classifier output)
 * - patch-generator.ts (hunk.changeType values)
 */
export type DriftType =
  | 'SYMBOL_RENAME'
  | 'IMPORT_PATH'
  | 'SIGNATURE_CHANGE'
  | 'TYPE_RENAME'
  | 'DECORATOR_CHANGE'
  | 'MOCK_SHAPE'
  | 'EXPORT_CHANGE'
  // Back-compat / permissive:
  | 'SIGNATURE'
  | 'DECORATOR'
  | 'UNKNOWN';

export type DriftConfidence = 'HIGH' | 'MEDIUM' | 'LOW';
export type DriftClassification = 'DRIFT' | 'NOT_DRIFT' | 'UNKNOWN';

/**
 * Re-export-style “ClassificationResult” used by drift-fixer-engine.ts.
 * (Your analyzer currently returns something shaped like this.)
 */
export interface ClassificationResult {
  isDrift: boolean;
  summary: string;
  primaryDriftType?: DriftType;
  confidence?: DriftConfidence;
  // Optional extra details if you decide to include them later
  patterns?: Array<{
    type: DriftType;
    evidence?: string;
    confidence?: number;
    oldSymbol?: string;
    newSymbol?: string;
    affectedFiles?: string[];
  }>;
}

// -----------------------------------------------------------------------------
// Change Map Types (extracted from git diff)
// -----------------------------------------------------------------------------

export interface ChangeMap {
  symbolRenames: SymbolRename[];
  typeRenames: TypeRename[];
  jsImportChanges: JsImportChange[];
  pyImportChanges: PyImportChange[];
  signatureChanges: SignatureChange[];
  jsSignatureChanges: JsSignatureChange[];
  pySignatureChanges: PySignatureChange[];
  pyDecoratorChanges: PyDecoratorChange[];
  pyMethodChanges: PyMethodChange[];
  pyFixtureChanges: PyFixtureChange[];
}

export interface SymbolRename {
  oldName: string;
  newName: string;
  /**
   * IMPORTANT: codebase expects `symbolType` (not `type`)
   * See change-map-builder.ts and drift-fixer-engine.ts PR body.
   */
  symbolType: 'function' | 'class' | 'variable' | 'constant';
  sourceFile: string;
}

/**
 * IMPORTANT: codebase writes BOTH:
 * - { isInterface: boolean } (JS/TS)
 * - { isClass: true } (Python class renames)
 */
export interface TypeRename {
  oldName: string;
  newName: string;
  sourceFile: string;
  isInterface?: boolean;
  isClass?: boolean;
}

export interface JsImportChange {
  oldPath: string;
  newPath: string;
  /**
   * change-map-builder.ts currently writes `symbols` + `importStyle`
   * Patch generator only needs oldPath/newPath, so these are optional.
   */
  symbols?: string[];
  importStyle?: 'default' | 'named' | 'namespace' | 'require' | 'dynamic';
  isDefault?: boolean;
  namedImports?: string[];
}

export interface PyImportChange {
  oldModule: string;
  newModule: string;
  symbols?: string[];
  importStyle?: 'from' | 'import';
}

export interface SignatureChange {
  functionName: string;
  oldSignature: string;
  newSignature: string;
  changes: {
    addedParams?: string[];
    removedParams?: string[];
    renamedParams?: Record<string, string>;
  };
}

// Add these new interfaces after SignatureChange

export interface JsSignatureChange {
  functionName: string;
  sourceFile: string;
  type: 'added_params' | 'removed_params' | 'changed_params'| 'optionality_changed';
  addedParams?: JsFunctionParam[];
  removedParamIndices?: number[];
  changedParams?: JsParamChange[];
  fullNewParams?: JsFunctionParam[];
}

export interface JsFunctionParam {
  name: string;
  type?: string;
  hasDefault: boolean;
  defaultValue?: string;
  isOptional?: boolean;
}

export interface PySignatureChange {
  functionName: string;
  sourceFile: string;
  type: 'added_params' | 'removed_params' | 'changed_params'| 'optionality_changed';
  addedParams?: PyFunctionParam[];
  removedParamIndices?: number[];
  changedParams?: PyParamChange[];
  fullNewParams?: PyFunctionParam[];  
}

export interface PyFunctionParam {
  name: string;
  type?: string;
  hasDefault: boolean;
  defaultValue?: string;
}

// Parameter change tracking for signature changes
export interface JsParamChange {
  index: number;
  oldParam: JsFunctionParam;
  newParam: JsFunctionParam;
}

export interface PyParamChange {
  index: number;
  oldParam: PyFunctionParam;
  newParam: PyFunctionParam;
}

export interface PyDecoratorChange {
  sourceFile: string;
  decoratorName: string;
  oldPath: string;
  newPath: string;
  functionName: string;
}

export interface PyMethodChange {
  sourceFile: string;
  className: string;
  oldName: string;
  newName: string;
}

export interface PyFixtureChange {
  sourceFile: string;
  oldName: string;
  newName: string;
}
// -----------------------------------------------------------------------------
// Git diff types (used by analyzers + change-map-builder + drift-fixer-engine)
// -----------------------------------------------------------------------------

/**
 * Current code assumes `gitDiff.changedFiles` exists.
 * Keep `files` optional alias for any older helpers.
 */
export interface GitDiffResult {
  changedFiles: ChangedFile[];
  rawDiff: string;
  files?: ChangedFile[];
}

export type DiffFileStatus =
  | 'A'
  | 'M'
  | 'D'
  | 'R'
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed';

export interface ChangedFile {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  diff: string;
}

// -----------------------------------------------------------------------------
// Patch plan types (used by patch-generator + verification-runner + PR creator)
// -----------------------------------------------------------------------------

export interface Patch {
  file: string;
  language: Language;
  hunks: Hunk[];
  justification: string;
  assertionsModified: number;
}

/**
 * patch-generator.ts imports `Hunk` directly from ./types and uses:
 * - startLine/endLine
 * - oldContent/newContent
 * - changeType includes SYMBOL_RENAME / IMPORT_PATH etc.
 */
export interface Hunk {
  startLine: number;
  endLine: number;
  oldContent: string;
  newContent: string;
  changeType: DriftType | 'other';
  reason: string;
}

// -----------------------------------------------------------------------------
// DriftFix object (built in drift-fixer-engine.ts)
// -----------------------------------------------------------------------------

export type VerificationStatus = 'PENDING' | 'RUNNING' | 'PASSED' | 'FAILED';

export interface DriftFix {
  fixId: string;
  capsuleId: string;
  language: Language;
  driftType: DriftType;

  changeMap: ChangeMap;
  patches: Patch[];
  affectedTests: string[];

  verificationStatus: VerificationStatus;
  verificationRuns: number;

  createdAt: string;

  // Optional, if you later attach PR info or verification details
  prNumber?: number;
  prUrl?: string;
  verificationPassed?: number;
  verificationError?: string;
}

// -----------------------------------------------------------------------------
// Test failure types
// (drift-fixer-engine.ts imports TestFailure from ./types; your parser defines these)
// -----------------------------------------------------------------------------

export interface TestFailure {
  testFile: string;
  testName: string;
  errorType: string;
  errorMessage: string;
  stackTrace: StackFrame[];
  exitCode?: number;
  framework?: TestFramework;
  /**
   * drift-fixer-engine.ts adds this in enrichTestFailures()
   */
  language?: Language;
}

export interface StackFrame {
  file: string;
  line: number;
  column: number;
  function: string;
}

export type TestFramework = 'jest' | 'mocha' | 'pytest' | 'vitest' | 'unknown';

// =============================================================================
// Helper functions used across drift fixer modules
// =============================================================================

export function detectLanguage(filepath: string): Language {
  if (filepath.endsWith('.ts') || filepath.endsWith('.tsx')) return 'typescript';
  if (filepath.endsWith('.js') || filepath.endsWith('.jsx')) return 'javascript';
  if (filepath.endsWith('.py')) return 'python';
  return 'unknown';
}

/**
 * change-map-builder.ts calls createEmptyChangeMap(primaryLanguage)
 * so accept an optional arg (even if not used).
 */
export function createEmptyChangeMap(_primaryLanguage?: Language): ChangeMap {
  return {
    symbolRenames: [],
    typeRenames: [],
    jsImportChanges: [],
    pyImportChanges: [],
    signatureChanges: [],
    jsSignatureChanges: [],
    pySignatureChanges: [],
    pyDecoratorChanges: [],
    pyMethodChanges: [],
    pyFixtureChanges: [],
  };
}

/**
 * drift-fixer-engine.ts calls isTestFile(file, language)
 * patch-generator.ts imports isTestFile too.
 */
export function isTestFile(filepath: string, language?: Language): boolean {
  const normalized = filepath.toLowerCase();

  // Common test directory patterns
  if (normalized.includes('__tests__/')) return true;
  if (normalized.includes('__test__/')) return true;
  if (normalized.includes('/tests/')) return true;
  if (normalized.includes('/test/')) return true;

  // Generic naming patterns
  if (normalized.includes('.test.')) return true;
  if (normalized.includes('.spec.')) return true;

  // Language-specific patterns
  if (language === 'python' || normalized.endsWith('.py')) {
    if (normalized.startsWith('test_') && normalized.endsWith('.py')) return true;
    if (normalized.endsWith('_test.py')) return true;
    if (normalized.includes('conftest.py')) return true;
  } else {
    if (normalized.endsWith('.test.ts')) return true;
    if (normalized.endsWith('.test.tsx')) return true;
    if (normalized.endsWith('.test.js')) return true;
    if (normalized.endsWith('.test.jsx')) return true;
    if (normalized.endsWith('.spec.ts')) return true;
    if (normalized.endsWith('.spec.tsx')) return true;
    if (normalized.endsWith('.spec.js')) return true;
    if (normalized.endsWith('.spec.jsx')) return true;
  }

  return false;
}
