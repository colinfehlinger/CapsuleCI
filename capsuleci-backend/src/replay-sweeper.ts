// replay-sweeper.ts
// Updated for Causality V0: Dual Replay Support (head/green streams + per-stream timeout + attribution pending)
import { ScheduledEvent, Context } from "aws-lambda";
import {
  S3Client,
  HeadObjectCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  ScanCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { Readable } from "stream";

// ✅ REGION: make AWS SDK region deterministic
const REGION =
  process.env.AWS_REGION ||
  process.env.AWS_DEFAULT_REGION ||
  process.env.REGION ||
  "us-east-1";

// ✅ Create clients with explicit region
const s3 = new S3Client({ region: REGION });

// ✅ FIX: removeUndefinedValues prevents accidental DynamoDB NULL/undefined writes later
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), {
  marshallOptions: { removeUndefinedValues: true },
});

// ✅ CAUSALITY V0: Lambda client for triggering attribution engine
const lambdaClient = new LambdaClient({ region: REGION });

const CAPSULE_BUCKET = process.env.CAPSULE_BUCKET!;
const CAPSULE_TABLE = process.env.CAPSULE_TABLE!;

// ✅ CAUSALITY V0: Attribution engine function name
const ATTRIBUTION_ENGINE_FUNCTION_NAME =
  process.env.ATTRIBUTION_ENGINE_FUNCTION_NAME || "";

function requireEnv(name: string, value: string | undefined) {
  if (!value) throw new Error(`Missing ${name} env var`);
  return value;
}

let LOGS_REPLAYS_PREFIX = process.env.LOGS_REPLAYS_PREFIX || "logs/replays/";
if (!LOGS_REPLAYS_PREFIX.endsWith("/")) LOGS_REPLAYS_PREFIX += "/";

function toSafeNumber(raw: unknown, fallback: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

const MAX_CAPSULES_PER_RUN = toSafeNumber(process.env.MAX_REPLAYS_PER_RUN, 50);

const REPLAY_TIMEOUT_MINUTES = toSafeNumber(
  process.env.NO_MARKER_TIMEOUT_MINUTES ||
    process.env.REPLAY_TIMEOUT_MINUTES ||
    "15",
  15,
);

const REPLAY_PARTIAL_TIMEOUT_MINUTES = toSafeNumber(
  process.env.PARTIAL_MARKER_TIMEOUT_MINUTES ||
    process.env.REPLAY_PARTIAL_TIMEOUT_MINUTES ||
    "45",
  45,
);

// ✅ NEW: if logs are still being updated recently, do not time out just due to age
const LOG_FRESHNESS_MINUTES = toSafeNumber(
  process.env.LOG_FRESHNESS_MINUTES || "10",
  10,
);

// ✅ NEW: hard upper bound so we never wait forever
const REPLAY_MAX_TIMEOUT_MINUTES = toSafeNumber(
  process.env.REPLAY_MAX_TIMEOUT_MINUTES || "240",
  240,
);

// Statuses
const STATUS_REPLAY_RUNNING = "REPLAY_RUNNING";

// ✅ PATCH (recommended): keep legacy terminal status consistent
// If you prefer leaving as REPLAY_DONE, revert this line and the writer below.
const STATUS_REPLAY_DONE = "DONE";

const STATUS_REPLAY_FAILED = "REPLAY_FAILED";

// ✅ Distinguish timeout from generic failure
const STATUS_REPLAY_TIMED_OUT = "REPLAY_TIMED_OUT";

// ✅ CAUSALITY V0: Dual replay statuses
const STATUS_DUAL_REPLAY_PENDING = "DUAL_REPLAY_PENDING";
const STATUS_DUAL_REPLAY_RUNNING = "DUAL_REPLAY_RUNNING";
const STATUS_ATTRIBUTION_PENDING = "ATTRIBUTION_PENDING";

// ---- helpers ----
function isNotFoundError(err: any): boolean {
  const http = err?.$metadata?.httpStatusCode;
  const name = err?.name;
  const code = err?.Code || err?.code;
  return (
    http === 404 ||
    name === "NotFound" ||
    code === "NotFound" ||
    code === "NoSuchKey"
  );
}

async function objectExists(bucket: string, key: string): Promise<boolean> {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (err: any) {
    if (isNotFoundError(err)) return false;

    console.warn(
      JSON.stringify({
        stage: "replay-sweeper",
        event: "headObjectError",
        bucket,
        key,
        error: err?.message ?? String(err),
        name: err?.name,
        httpStatus: err?.$metadata?.httpStatusCode,
      }),
    );

    throw err;
  }
}

// ✅ NEW: get LastModified for freshness checks
async function objectLastModified(
  bucket: string,
  key: string,
): Promise<Date | null> {
  try {
    const res = await s3.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key }),
    );
    return res.LastModified ?? null;
  } catch (err: any) {
    if (isNotFoundError(err)) return null;

    console.warn(
      JSON.stringify({
        stage: "replay-sweeper",
        event: "headObjectError",
        bucket,
        key,
        error: err?.message ?? String(err),
        name: err?.name,
        httpStatus: err?.$metadata?.httpStatusCode,
      }),
    );

    throw err;
  }
}

async function headExistsChunked(
  bucket: string,
  keys: string[],
  chunkSize = 10,
): Promise<boolean[]> {
  const out: boolean[] = [];
  for (let i = 0; i < keys.length; i += chunkSize) {
    const chunk = keys.slice(i, i + chunkSize);
    const res = await Promise.all(chunk.map((k) => objectExists(bucket, k)));
    out.push(...res);
  }
  return out;
}

async function streamToString(stream: any, maxBytes = 64_000): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of stream as Readable) {
    const buf = Buffer.from(chunk);
    if (total + buf.length > maxBytes) break;
    chunks.push(buf);
    total += buf.length;
  }
  return Buffer.concat(chunks).toString("utf-8");
}

function buildDoneKey(capsuleId: string, attempt: number): string {
  return `${LOGS_REPLAYS_PREFIX}${capsuleId}/attempt-${attempt}.done.json`;
}

// ✅ 1D: logs exist as partial signal
function buildLogKey(capsuleId: string, attempt: number): string {
  return `${LOGS_REPLAYS_PREFIX}${capsuleId}/attempt-${attempt}.log`;
}

// ✅ CAUSALITY V0: Build keys for dual replay (HEAD/GREEN)
// FIX: Use lowercase 'head'/'green' to match replay-runner.ts
function buildDualReplayDoneKey(
  capsuleId: string,
  stream: "head" | "green",
  attempt: number,
): string {
  return `${LOGS_REPLAYS_PREFIX}${capsuleId}/${stream}/attempt-${attempt}.done.json`;
}

function buildDualReplayLogKey(
  capsuleId: string,
  stream: "head" | "green",
  attempt: number,
): string {
  return `${LOGS_REPLAYS_PREFIX}${capsuleId}/${stream}/attempt-${attempt}.log`;
}

function clampAttempts(attempts: unknown): number {
  const n = typeof attempts === "number" ? attempts : Number(attempts);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), 10);
}

function parseIsoToMs(iso: unknown): number | null {
  if (typeof iso !== "string" || !iso.trim()) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function pickStartMs(item: any): number | null {
  // ✅ Do NOT use lastReplaySweepAt as start; that can drift.
  // Prefer replayStartedAt if set by replay-runner, else createdAt.
  // For dual replays, also check dualReplayStartedAt
  return (
    parseIsoToMs(item?.dualReplayStartedAt) ??
    parseIsoToMs(item?.replayStartedAt) ??
    parseIsoToMs(item?.createdAt) ??
    null
  );
}

function shouldTimeoutStream(args: {
  ageMinutes: number | null;
  hasAnyOutput: boolean;
  hasRecentLog: boolean;
}): boolean {
  const { ageMinutes, hasAnyOutput, hasRecentLog } = args;
  if (ageMinutes == null) return false;

  // hard cap always wins
  if (ageMinutes > REPLAY_MAX_TIMEOUT_MINUTES) return true;

  if (!hasAnyOutput) return ageMinutes > REPLAY_TIMEOUT_MINUTES;

  // output exists; if logs fresh, don’t time out unless hard cap (already handled)
  if (hasRecentLog) return false;

  return ageMinutes > REPLAY_PARTIAL_TIMEOUT_MINUTES;
}

// ✅ CAUSALITY V0: Trigger attribution engine
async function triggerAttributionEngine(capsuleId: string): Promise<void> {
  if (!ATTRIBUTION_ENGINE_FUNCTION_NAME) {
    console.log(
      JSON.stringify({
        stage: "replay-sweeper",
        event: "attributionEngineSkipped",
        reason: "ATTRIBUTION_ENGINE_FUNCTION_NAME not set",
        capsuleId,
      }),
    );
    return;
  }

  console.log(
    JSON.stringify({
      stage: "replay-sweeper",
      event: "triggeringAttributionEngine",
      capsuleId,
      functionName: ATTRIBUTION_ENGINE_FUNCTION_NAME,
    }),
  );

  try {
    await lambdaClient.send(
      new InvokeCommand({
        FunctionName: ATTRIBUTION_ENGINE_FUNCTION_NAME,
        InvocationType: "Event", // Async
        Payload: Buffer.from(JSON.stringify({ capsuleId })),
      }),
    );

    console.log(
      JSON.stringify({
        stage: "replay-sweeper",
        event: "attributionEngineTriggered",
        capsuleId,
      }),
    );
  } catch (error: any) {
    console.error(
      JSON.stringify({
        stage: "replay-sweeper",
        event: "attributionEngineTriggerFailed",
        capsuleId,
        error: error?.message ?? String(error),
      }),
    );
  }
}

// ✅ CAUSALITY V0: Check dual replay completion status for a single stream
async function checkStreamReplayStatus(
  capsuleId: string,
  stream: "head" | "green",
  attempts: number,
  nowMs: number,
): Promise<{
  streamInvalid: boolean;
  allDone: boolean;
  doneCount: number;
  logCount: number;
  exitCodes: (number | null)[];
  missingDoneAttempts: number[];
  missingLogAttempts: number[];
  existingLogKeys: string[];
  latestLogMs: number | null;
  hasRecentLog: boolean;
  hasAnyOutput: boolean;
}> {
  // ✅ Guard: attempts <= 0 must NEVER be treated as complete.
  if (!Number.isFinite(attempts) || attempts <= 0) {
    return {
      streamInvalid: true,
      allDone: false,
      doneCount: 0,
      logCount: 0,
      exitCodes: [],
      missingDoneAttempts: [],
      missingLogAttempts: [],
      existingLogKeys: [],
      latestLogMs: null,
      hasRecentLog: false,
      hasAnyOutput: false,
    };
  }

  const doneKeys = Array.from({ length: attempts }, (_, i) =>
    buildDualReplayDoneKey(capsuleId, stream, i + 1),
  );
  const logKeys = Array.from({ length: attempts }, (_, i) =>
    buildDualReplayLogKey(capsuleId, stream, i + 1),
  );

  const [doneExists, logExists] = await Promise.all([
    headExistsChunked(CAPSULE_BUCKET, doneKeys),
    headExistsChunked(CAPSULE_BUCKET, logKeys),
  ]);

  const doneCount = doneExists.filter(Boolean).length;
  const logCount = logExists.filter(Boolean).length;
  const allDone = doneCount === attempts;

  const missingDoneAttempts = doneExists
    .map((exists, i) => (exists ? null : i + 1))
    .filter((n): n is number => n !== null);

  const missingLogAttempts = logExists
    .map((exists, i) => (exists ? null : i + 1))
    .filter((n): n is number => n !== null);

  const existingLogKeys = logKeys.filter((_, i) => Boolean(logExists[i]));

  // ✅ freshness tracking per stream
  let latestLogMs: number | null = null;
  let hasRecentLog = false;

  if (logCount > 0) {
    const modDates = await Promise.all(
      logKeys.map((k, i) =>
        logExists[i] ? objectLastModified(CAPSULE_BUCKET, k) : Promise.resolve(null),
      ),
    );

    for (const d of modDates) {
      if (!d) continue;
      const ms = d.getTime();
      if (latestLogMs == null || ms > latestLogMs) latestLogMs = ms;
    }

    if (latestLogMs != null) {
      const ageSinceUpdateMin = (nowMs - latestLogMs) / 60_000;
      hasRecentLog = ageSinceUpdateMin <= LOG_FRESHNESS_MINUTES;
    }
  }

  const hasAnyOutput = doneCount > 0 || logCount > 0;

  // Read exit codes if all done
  let exitCodes: (number | null)[] = Array(attempts).fill(null);
  if (allDone) {
    try {
      const reads = await Promise.all(
        doneKeys.map(async (k) => {
          const obj = await s3.send(
            new GetObjectCommand({ Bucket: CAPSULE_BUCKET, Key: k }),
          );
          const raw = await streamToString(obj.Body, 16_000);
          return raw;
        }),
      );

      exitCodes = reads.map((raw) => {
        try {
          const parsed = JSON.parse(raw);
          const n = Number(parsed?.exitCode);
          return Number.isFinite(n) ? n : null;
        } catch {
          return null;
        }
      });
    } catch (err) {
      console.warn(
        JSON.stringify({
          stage: "replay-sweeper",
          event: "dualReplayMarkerReadFailed",
          capsuleId,
          stream,
          error: (err as Error)?.message ?? String(err),
        }),
      );
    }
  }

  return {
    streamInvalid: false,
    allDone,
    doneCount,
    logCount,
    exitCodes,
    missingDoneAttempts,
    missingLogAttempts,
    existingLogKeys,
    latestLogMs,
    hasRecentLog,
    hasAnyOutput,
  };
}

// ✅ CAUSALITY V0: Process dual replay capsules
async function processDualReplayCapsule(
  item: any,
  nowIso: string,
  nowMs: number,
): Promise<{ completed: boolean; stillWaiting: boolean; timedOut: boolean }> {
  const capsuleId = item.capsuleId;

  // ✅ IMPORTANT: use nullish coalescing so that 0 is not masked.
  const headAttempts = clampAttempts(item.headReplayAttempts ?? 1);
  const greenAttempts = clampAttempts(item.greenReplayAttempts ?? 1);

  console.log(
    JSON.stringify({
      stage: "replay-sweeper",
      event: "processingDualReplay",
      capsuleId,
      headAttempts,
      greenAttempts,
      headReplayStatus: item.headReplayStatus,
      greenReplayStatus: item.greenReplayStatus,
    }),
  );

  // Check for timeout window start
  const startMs = pickStartMs(item);
  const ageMinutes = startMs ? (nowMs - startMs) / 60_000 : null;

  // Check HEAD replay status
  const headStatus = await checkStreamReplayStatus(
    capsuleId,
    "head",
    headAttempts,
    nowMs,
  );

  // Check GREEN replay status
  const greenStatus = await checkStreamReplayStatus(
    capsuleId,
    "green",
    greenAttempts,
    nowMs,
  );

  // ✅ If either stream is invalid (attempts<=0), fail safely and do not trigger attribution.
  if (headStatus.streamInvalid || greenStatus.streamInvalid) {
    const summary =
      `Dual replay invalid: ` +
      `HEAD attempts=${item.headReplayAttempts ?? "missing"} (clamped=${headAttempts}), ` +
      `GREEN attempts=${item.greenReplayAttempts ?? "missing"} (clamped=${greenAttempts}). ` +
      `Marking ${STATUS_REPLAY_FAILED}.`;

    try {
      await ddb.send(
        new UpdateCommand({
          TableName: CAPSULE_TABLE,
          Key: { capsuleId },
          UpdateExpression: `
            SET #status = :failed,
                headReplayStatus = :headStatus,
                greenReplayStatus = :greenStatus,
                replayWaitSummary = :summary,
                replayError = :summary,
                lastReplaySweepAt = :now
          `,
          ExpressionAttributeNames: {
            "#status": "status",
          },
          ExpressionAttributeValues: {
            ":failed": STATUS_REPLAY_FAILED,
            ":headStatus": headStatus.streamInvalid
              ? "FAILED"
              : String(item.headReplayStatus ?? "RUNNING"),
            ":greenStatus": greenStatus.streamInvalid
              ? "FAILED"
              : String(item.greenReplayStatus ?? "RUNNING"),
            ":summary": summary.slice(0, 2000),
            ":now": nowIso,
          },
        }),
      );
    } catch (err) {
      console.warn(
        JSON.stringify({
          stage: "replay-sweeper",
          event: "dualReplayInvalidAttemptsUpdateError",
          capsuleId,
          error: (err as Error)?.message ?? String(err),
        }),
      );
    }

    console.log(
      JSON.stringify({
        stage: "replay-sweeper",
        event: "dualReplayInvalidAttempts",
        capsuleId,
        headAttempts,
        greenAttempts,
      }),
    );

    return { completed: false, stillWaiting: false, timedOut: false };
  }

  // Compute per-stream terminal status
  const headPassed =
    headStatus.allDone &&
    headStatus.exitCodes.length > 0 &&
    headStatus.exitCodes.every((c) => c === 0);

  const greenPassed =
    greenStatus.allDone &&
    greenStatus.exitCodes.length > 0 &&
    greenStatus.exitCodes.every((c) => c === 0);

  const headTimedOut =
    !headStatus.allDone &&
    shouldTimeoutStream({
      ageMinutes,
      hasAnyOutput: headStatus.hasAnyOutput,
      hasRecentLog: headStatus.hasRecentLog,
    });

  const greenTimedOut =
    !greenStatus.allDone &&
    shouldTimeoutStream({
      ageMinutes,
      hasAnyOutput: greenStatus.hasAnyOutput,
      hasRecentLog: greenStatus.hasRecentLog,
    });

  const headTerminal = headStatus.allDone || headTimedOut;
  const greenTerminal = greenStatus.allDone || greenTimedOut;

  const headReplayStatus = headStatus.allDone
    ? headPassed
      ? "PASSED"
      : "FAILED"
    : headTimedOut
      ? "TIMED_OUT"
      : "RUNNING";

  const greenReplayStatus = greenStatus.allDone
    ? greenPassed
      ? "PASSED"
      : "FAILED"
    : greenTimedOut
      ? "TIMED_OUT"
      : "RUNNING";

  const bothTerminal = headTerminal && greenTerminal;

  const headLogKeys = headStatus.existingLogKeys;
  const greenLogKeys = greenStatus.existingLogKeys;
  const headLogKey = headLogKeys[0] ?? null;
  const greenLogKey = greenLogKeys[0] ?? null;

  // ✅ Update per-stream fields continuously while waiting.
  // - If a stream terminalizes early (timeout), set its doneAt immediately.
  if (!bothTerminal) {
    const summary =
      `Waiting for dual replays. ` +
      `HEAD: ${headStatus.doneCount}/${headAttempts} done (${headReplayStatus}), ` +
      `GREEN: ${greenStatus.doneCount}/${greenAttempts} done (${greenReplayStatus}).` +
      (ageMinutes !== null ? ` (age: ${ageMinutes.toFixed(1)} min)` : "");

    try {
      const setParts: string[] = [
        "headReplayStatus = :headStatus",
        "greenReplayStatus = :greenStatus",
        "replayWaitSummary = :summary",
        "lastReplaySweepAt = :now",
      ];

      // keep these helpful fields up to date
      setParts.push("headReplayLogKeys = :headLogKeys");
      setParts.push("greenReplayLogKeys = :greenLogKeys");
      setParts.push("headReplayExitCodes = :headCodes");
      setParts.push("greenReplayExitCodes = :greenCodes");
      setParts.push("headReplayPassed = :headPassed");
      setParts.push("greenReplayPassed = :greenPassed");

      // doneAt per stream when terminal
      if (headTerminal) setParts.push("headReplayDoneAt = :now");
      if (greenTerminal) setParts.push("greenReplayDoneAt = :now");

      const removeParts: string[] = [];
      if (headLogKey) setParts.push("headReplayLogKey = :headLogKey");
      else removeParts.push("headReplayLogKey");
      if (greenLogKey) setParts.push("greenReplayLogKey = :greenLogKey");
      else removeParts.push("greenReplayLogKey");

      const updateExpression =
        `SET ${setParts.join(",\n                ")}` +
        (removeParts.length ? `\n            REMOVE ${removeParts.join(", ")}` : "");

      await ddb.send(
        new UpdateCommand({
          TableName: CAPSULE_TABLE,
          Key: { capsuleId },
          ConditionExpression: "#status = :running OR #status = :pending",
          UpdateExpression: updateExpression,
          ExpressionAttributeNames: {
            "#status": "status",
          },
          ExpressionAttributeValues: {
            ":running": STATUS_DUAL_REPLAY_RUNNING,
            ":pending": STATUS_DUAL_REPLAY_PENDING,
            ":headStatus": headReplayStatus,
            ":greenStatus": greenReplayStatus,
            ":summary": summary.slice(0, 2000),
            ":now": nowIso,

            ":headLogKey": headLogKey ?? undefined,
            ":greenLogKey": greenLogKey ?? undefined,
            ":headLogKeys": headLogKeys,
            ":greenLogKeys": greenLogKeys,
            ":headCodes": headStatus.exitCodes,
            ":greenCodes": greenStatus.exitCodes,
            ":headPassed": headTerminal ? !!headPassed : undefined,
            ":greenPassed": greenTerminal ? !!greenPassed : undefined,
          },
        }),
      );
    } catch {
      // ignore races
    }

    console.log(
      JSON.stringify({
        stage: "replay-sweeper",
        event: "dualReplayStillWaiting",
        capsuleId,
        headDone: headStatus.doneCount,
        greenDone: greenStatus.doneCount,
        ageMinutes,
        headReplayStatus,
        greenReplayStatus,
      }),
    );

    // "timedOut" here means at least one stream timed out this sweep
    return { completed: false, stillWaiting: true, timedOut: headTimedOut || greenTimedOut };
  }

  // ✅ Both terminal! Transition to ATTRIBUTION_PENDING, set attributionStatus=PENDING, and invoke attribution-engine.
  try {
    const setParts: string[] = [
      "#status = :attrPending",
      "attributionStatus = :attrStatus",

      "headReplayStatus = :headStatus",
      "headReplayExitCodes = :headCodes",
      "headReplayLogKeys = :headLogKeys",
      "headReplayPassed = :headPassed",
      "headReplayDoneAt = :now",

      "greenReplayStatus = :greenStatus",
      "greenReplayExitCodes = :greenCodes",
      "greenReplayLogKeys = :greenLogKeys",
      "greenReplayPassed = :greenPassed",
      "greenReplayDoneAt = :now",

      "replayDoneAt = :now",
      "replayWaitSummary = :summary",
      "lastReplaySweepAt = :now",
    ];

    const removeParts: string[] = [];
    if (headLogKey) setParts.push("headReplayLogKey = :headLogKey");
    else removeParts.push("headReplayLogKey");
    if (greenLogKey) setParts.push("greenReplayLogKey = :greenLogKey");
    else removeParts.push("greenReplayLogKey");

    const updateExpression =
      `SET ${setParts.join(",\n              ")}` +
      (removeParts.length ? `\n          REMOVE ${removeParts.join(", ")}` : "");

    await ddb.send(
      new UpdateCommand({
        TableName: CAPSULE_TABLE,
        Key: { capsuleId },
        UpdateExpression: updateExpression,
        ExpressionAttributeNames: {
          "#status": "status",
        },
        ExpressionAttributeValues: {
          ":attrPending": STATUS_ATTRIBUTION_PENDING,
          ":attrStatus": "PENDING",

          ":headStatus": headReplayStatus,
          ":headCodes": headStatus.exitCodes,
          ":headLogKey": headLogKey ?? undefined,
          ":headLogKeys": headLogKeys,
          ":headPassed": headReplayStatus === "PASSED",

          ":greenStatus": greenReplayStatus,
          ":greenCodes": greenStatus.exitCodes,
          ":greenLogKey": greenLogKey ?? undefined,
          ":greenLogKeys": greenLogKeys,
          ":greenPassed": greenReplayStatus === "PASSED",

          ":now": nowIso,
          ":summary": `Dual replays terminal. HEAD: ${headReplayStatus}, GREEN: ${greenReplayStatus}. Pending attribution.`,
        },
      }),
    );
  } catch (err) {
    console.warn(
      JSON.stringify({
        stage: "replay-sweeper",
        event: "dualReplayCompleteUpdateError",
        capsuleId,
        error: (err as Error)?.message ?? String(err),
      }),
    );
  }

  console.log(
    JSON.stringify({
      stage: "replay-sweeper",
      event: "dualReplayTerminal",
      capsuleId,
      ageMinutes,
      headReplayStatus,
      greenReplayStatus,
      headExitCodes: headStatus.exitCodes,
      greenExitCodes: greenStatus.exitCodes,
      headLogKey: headLogKey ?? undefined,
      greenLogKey: greenLogKey ?? undefined,
      headLogKeys,
      greenLogKeys,
      headTimedOut,
      greenTimedOut,
    }),
  );

  await triggerAttributionEngine(capsuleId);

  return { completed: true, stillWaiting: false, timedOut: headTimedOut || greenTimedOut };
}

export const handler = async (event: ScheduledEvent, context: Context) => {
  requireEnv("CAPSULE_BUCKET", CAPSULE_BUCKET);
  requireEnv("CAPSULE_TABLE", CAPSULE_TABLE);

  console.log(
    JSON.stringify({
      stage: "replay-sweeper",
      event: "regionDebug",
      requestId: context.awsRequestId,
      envAWS_REGION: process.env.AWS_REGION,
      envAWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION,
      envREGION: process.env.REGION,
      resolvedRegion: REGION,
    }),
  );

  console.log(
    JSON.stringify({
      stage: "replay-sweeper",
      event: "invoked",
      requestId: context.awsRequestId,
      scheduleEvent: event,
      bucket: CAPSULE_BUCKET,
      table: CAPSULE_TABLE,
      logsReplaysPrefix: LOGS_REPLAYS_PREFIX,
      maxCapsulesPerRun: MAX_CAPSULES_PER_RUN,
      replayTimeoutMinutes: REPLAY_TIMEOUT_MINUTES,
      replayPartialTimeoutMinutes: REPLAY_PARTIAL_TIMEOUT_MINUTES,
      logFreshnessMinutes: LOG_FRESHNESS_MINUTES,
      replayMaxTimeoutMinutes: REPLAY_MAX_TIMEOUT_MINUTES,
      attributionEngineFunctionName: ATTRIBUTION_ENGINE_FUNCTION_NAME,
    }),
  );

  // ✅ CAUSALITY V0: Updated filter to include dual replay statuses
  const filter =
    "(#status = :running AND attribute_exists(#replayAttempts) AND #replayAttempts > :zero) OR " +
    "#status = :dualPending OR #status = :dualRunning";

  let processed = 0;
  let completed = 0;
  let stillWaiting = 0;
  let failed = 0;
  let scannedTotal = 0;

  // ✅ CAUSALITY V0: Track dual replay stats
  let dualReplayProcessed = 0;
  let dualReplayCompleted = 0;
  let dualReplayWaiting = 0;
  let dualReplayTimedOut = 0;

  let lastEvaluatedKey: Record<string, any> | undefined = undefined;

  while (processed < MAX_CAPSULES_PER_RUN) {
    const resp = await ddb.send(
      new ScanCommand({
        TableName: CAPSULE_TABLE,
        FilterExpression: filter,
        ProjectionExpression:
          "#capsuleId, #status, #replayAttempts, #replayStartedAt, #createdAt, #lastReplaySweepAt, " +
          "#headReplayStatus, #greenReplayStatus, #headReplayAttempts, #greenReplayAttempts, #dualReplayStartedAt",
        ExpressionAttributeNames: {
          "#capsuleId": "capsuleId",
          "#status": "status",
          "#replayAttempts": "replayAttempts",
          "#replayStartedAt": "replayStartedAt",
          "#createdAt": "createdAt",
          "#lastReplaySweepAt": "lastReplaySweepAt",
          "#headReplayStatus": "headReplayStatus",
          "#greenReplayStatus": "greenReplayStatus",
          "#headReplayAttempts": "headReplayAttempts",
          "#greenReplayAttempts": "greenReplayAttempts",
          "#dualReplayStartedAt": "dualReplayStartedAt",
        },
        ExpressionAttributeValues: {
          ":running": STATUS_REPLAY_RUNNING,
          ":zero": 0,
          ":dualPending": STATUS_DUAL_REPLAY_PENDING,
          ":dualRunning": STATUS_DUAL_REPLAY_RUNNING,
        },
        Limit: 200,
        ExclusiveStartKey: lastEvaluatedKey,
      }),
    );

    scannedTotal += resp.ScannedCount ?? 0;
    const items = resp.Items ?? [];

    console.log(
      JSON.stringify({
        stage: "replay-sweeper",
        event: "scanPageComplete",
        requestId: context.awsRequestId,
        foundThisPage: items.length,
        scannedThisPage: resp.ScannedCount,
        scannedTotal,
        processed,
        hasMore: !!resp.LastEvaluatedKey,
      }),
    );

    for (const item of items) {
      if (processed >= MAX_CAPSULES_PER_RUN) break;

      const capsuleId = (item as any).capsuleId as string | undefined;
      if (!capsuleId) continue;

      const status = (item as any).status as string;

      const nowIso = new Date().toISOString();
      const nowMs = Date.now();

      // ✅ CAUSALITY V0: Handle dual replay capsules
      if (
        status === STATUS_DUAL_REPLAY_PENDING ||
        status === STATUS_DUAL_REPLAY_RUNNING
      ) {
        dualReplayProcessed++;
        processed++;

        try {
          const result = await processDualReplayCapsule(item, nowIso, nowMs);
          if (result.completed) dualReplayCompleted++;
          if (result.stillWaiting) dualReplayWaiting++;
          if (result.timedOut) dualReplayTimedOut++;
        } catch (err) {
          console.error(
            JSON.stringify({
              stage: "replay-sweeper",
              event: "dualReplayProcessError",
              capsuleId,
              error: (err as Error)?.message ?? String(err),
            }),
          );
        }

        continue;
      }

      // ----- Original single-replay logic below -----

      const attempts = clampAttempts((item as any).replayAttempts);
      if (attempts <= 0) continue;

      processed++;

      const startMs = pickStartMs(item);
      const ageMinutes = startMs != null ? (nowMs - startMs) / 60000 : null;

      // ✅ Always update lastReplaySweepAt so you can see liveness
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: CAPSULE_TABLE,
            Key: { capsuleId },
            ConditionExpression:
              "attribute_exists(#capsuleId) AND #status = :running",
            UpdateExpression: "SET #lastReplaySweepAt = :t",
            ExpressionAttributeNames: {
              "#capsuleId": "capsuleId",
              "#status": "status",
              "#lastReplaySweepAt": "lastReplaySweepAt",
            },
            ExpressionAttributeValues: {
              ":running": STATUS_REPLAY_RUNNING,
              ":t": nowIso,
            },
          }),
        );
      } catch {
        // ignore races
      }

      const doneKeys = Array.from({ length: attempts }, (_, i) =>
        buildDoneKey(capsuleId, i + 1),
      );

      const doneExists = await headExistsChunked(CAPSULE_BUCKET, doneKeys, 10);
      const doneCount = doneExists.filter(Boolean).length;

      const missingDoneAttempts: number[] = [];
      for (let i = 0; i < doneExists.length; i++) {
        if (!doneExists[i]) missingDoneAttempts.push(i + 1);
      }

      // ✅ 1D: if any done markers missing, check whether logs exist as partial signal
      let logExists: boolean[] = [];
      let logCount = 0;
      let missingLogAttempts: number[] = [];

      // ✅ freshness tracking
      let latestLogMs: number | null = null;
      let hasRecentLog = false;

      if (missingDoneAttempts.length > 0) {
        const logKeys = Array.from({ length: attempts }, (_, i) =>
          buildLogKey(capsuleId, i + 1),
        );

        logExists = await headExistsChunked(CAPSULE_BUCKET, logKeys, 10);
        logCount = logExists.filter(Boolean).length;

        for (let i = 0; i < logExists.length; i++) {
          if (!logExists[i]) missingLogAttempts.push(i + 1);
        }

        // ✅ compute LastModified freshness from existing logs
        if (logCount > 0) {
          const modDates = await Promise.all(
            logKeys.map((k, i) =>
              logExists[i]
                ? objectLastModified(CAPSULE_BUCKET, k)
                : Promise.resolve(null),
            ),
          );

          for (const d of modDates) {
            if (!d) continue;
            const ms = d.getTime();
            if (latestLogMs == null || ms > latestLogMs) latestLogMs = ms;
          }

          if (latestLogMs != null) {
            const ageSinceUpdateMin = (nowMs - latestLogMs) / 60000;
            hasRecentLog = ageSinceUpdateMin <= LOG_FRESHNESS_MINUTES;
          }
        }
      }

      // ✅ If any done markers missing, decide whether to wait or time out
      if (missingDoneAttempts.length > 0) {
        // true "no output" means: no done markers AND no logs
        const hasAnyOutput = doneCount > 0 || logCount > 0;

        const shouldFail =
          ageMinutes != null &&
          (!hasAnyOutput
            ? ageMinutes > REPLAY_TIMEOUT_MINUTES
            : hasRecentLog
              ? // ✅ logs still updating; only fail if exceed hard cap
                ageMinutes > REPLAY_MAX_TIMEOUT_MINUTES
              : // partial output exists but appears stalled => longer timeout
                ageMinutes > REPLAY_PARTIAL_TIMEOUT_MINUTES);

        if (shouldFail) {
          failed++;

          const summary = !hasAnyOutput
            ? `Replay timed out after ${ageMinutes.toFixed(
                1,
              )} minutes. No logs or done markers found. Marking ${STATUS_REPLAY_TIMED_OUT}.`
            : hasRecentLog
              ? `Replay exceeded hard max timeout after ${ageMinutes.toFixed(
                  1,
                )} minutes despite recent log updates. done=${doneCount}/${attempts}, logs=${logCount}/${attempts}. Missing done attempts: ${missingDoneAttempts.join(
                  ", ",
                )}${
                  missingLogAttempts.length
                    ? `; missing log attempts: ${missingLogAttempts.join(", ")}`
                    : ""
                }. Marking ${STATUS_REPLAY_TIMED_OUT}.`
              : `Replay timed out after ${ageMinutes.toFixed(
                  1,
                )} minutes. Output exists but completion markers missing. done=${doneCount}/${attempts}, logs=${logCount}/${attempts}. Missing done attempts: ${missingDoneAttempts.join(
                  ", ",
                )}${
                  missingLogAttempts.length
                    ? `; missing log attempts: ${missingLogAttempts.join(", ")}`
                    : ""
                }. Marking ${STATUS_REPLAY_TIMED_OUT}.`;

          try {
            await ddb.send(
              new UpdateCommand({
                TableName: CAPSULE_TABLE,
                Key: { capsuleId },
                ConditionExpression:
                  "attribute_exists(#capsuleId) AND #status = :running",
                // ✅ FIX: write a dedicated terminal field for other components/UI to read reliably
                UpdateExpression:
                  "SET #status = :failed, #replayTerminalStatus = :term, #replayFailedAt = :t, #replayError = :err, #replayWaitSummary = :ws, #lastReplaySweepAt = :ls",
                ExpressionAttributeNames: {
                  "#capsuleId": "capsuleId",
                  "#status": "status",
                  "#replayTerminalStatus": "replayTerminalStatus",
                  "#replayFailedAt": "replayFailedAt",
                  "#replayError": "replayError",
                  "#replayWaitSummary": "replayWaitSummary",
                  "#lastReplaySweepAt": "lastReplaySweepAt",
                },
                ExpressionAttributeValues: {
                  ":running": STATUS_REPLAY_RUNNING,
                  ":failed": STATUS_REPLAY_TIMED_OUT,
                  ":term": STATUS_REPLAY_TIMED_OUT,
                  ":t": nowIso,
                  ":err": summary.slice(0, 1000),
                  ":ws": summary.slice(0, 2000),
                  ":ls": nowIso,
                },
              }),
            );
          } catch (err) {
            console.warn(
              JSON.stringify({
                stage: "replay-sweeper",
                event: "timeoutMarkFailedUpdateError",
                capsuleId,
                error: (err as Error)?.message ?? String(err),
              }),
            );
          }

          console.log(
            JSON.stringify({
              stage: "replay-sweeper",
              event: "markedReplayTimedOut",
              capsuleId,
              attempts,
              doneCount,
              logCount,
              missingDoneAttempts,
              missingLogAttempts,
              ageMinutes,
              hasRecentLog,
              latestLogMs,
            }),
          );
          continue;
        }

        stillWaiting++;

        const waitSummary =
          missingDoneAttempts.length > 0
            ? `Waiting for replay completion markers. Missing done attempts: ${missingDoneAttempts.join(
                ", ",
              )}. ` +
              (logCount > 0
                ? hasRecentLog
                  ? `Logs are being updated recently for ${logCount}/${attempts} attempts.`
                  : `Logs present for ${logCount}/${attempts} attempts (marker upload may have failed).`
                : `No logs yet for missing attempts: ${
                    missingLogAttempts.join(", ") || "unknown"
                  }.`) +
              (ageMinutes != null ? ` (age: ${ageMinutes.toFixed(1)} min)` : "")
            : `Waiting for replay done markers.` +
              (ageMinutes != null ? ` (age: ${ageMinutes.toFixed(1)} min)` : "");

        try {
          await ddb.send(
            new UpdateCommand({
              TableName: CAPSULE_TABLE,
              Key: { capsuleId },
              ConditionExpression:
                "attribute_exists(#capsuleId) AND #status = :running",
              UpdateExpression:
                "SET #replayWaitSummary = :s, #lastReplaySweepAt = :t",
              ExpressionAttributeNames: {
                "#capsuleId": "capsuleId",
                "#status": "status",
                "#replayWaitSummary": "replayWaitSummary",
                "#lastReplaySweepAt": "lastReplaySweepAt",
              },
              ExpressionAttributeValues: {
                ":running": STATUS_REPLAY_RUNNING,
                ":s": waitSummary.slice(0, 2000),
                ":t": nowIso,
              },
            }),
          );
        } catch {
          // ignore races
        }

        console.log(
          JSON.stringify({
            stage: "replay-sweeper",
            event: "stillWaiting",
            capsuleId,
            attempts,
            doneCount,
            logCount,
            missingDoneAttempts,
            missingLogAttempts,
            ageMinutes,
            hasRecentLog,
            latestLogMs,
          }),
        );
        continue;
      }

      // All done markers exist. Optionally parse them for exit codes.
      let exitCodes: Array<number | null> = Array.from(
        { length: attempts },
        () => null,
      );

      try {
        const reads = await Promise.all(
          doneKeys.map(async (k) => {
            const obj = await s3.send(
              new GetObjectCommand({ Bucket: CAPSULE_BUCKET, Key: k }),
            );
            const raw = await streamToString(obj.Body, 16_000);
            return { key: k, raw };
          }),
        );

        exitCodes = reads.map(({ raw }) => {
          try {
            const parsed = JSON.parse(raw);
            const n = Number(parsed?.exitCode);
            return Number.isFinite(n) ? n : null;
          } catch {
            return null;
          }
        });
      } catch (err) {
        console.warn(
          JSON.stringify({
            stage: "replay-sweeper",
            event: "markerReadFailed",
            capsuleId,
            error: (err as Error)?.message ?? String(err),
          }),
        );
      }

      const anyNonZero = exitCodes.some(
        (c) => typeof c === "number" && c !== 0,
      );

      try {
        await ddb.send(
          new UpdateCommand({
            TableName: CAPSULE_TABLE,
            Key: { capsuleId },
            ConditionExpression:
              "attribute_exists(#capsuleId) AND #status = :running",
            // ✅ FIX: if we successfully complete, clear terminal marker if it exists
            UpdateExpression:
              "SET #status = :s, #replayDoneAt = :t, #replayExitCodes = :codes, #replayWaitSummary = :ws, #lastReplaySweepAt = :ls REMOVE #replayTerminalStatus",
            ExpressionAttributeNames: {
              "#capsuleId": "capsuleId",
              "#status": "status",
              "#replayDoneAt": "replayDoneAt",
              "#replayExitCodes": "replayExitCodes",
              "#replayWaitSummary": "replayWaitSummary",
              "#lastReplaySweepAt": "lastReplaySweepAt",
              "#replayTerminalStatus": "replayTerminalStatus",
            },
            ExpressionAttributeValues: {
              ":running": STATUS_REPLAY_RUNNING,
              ":s": STATUS_REPLAY_DONE,
              ":t": nowIso,
              ":codes": exitCodes,
              ":ws": anyNonZero
                ? `Replays completed (some commands failed as expected). Exit codes: ${exitCodes.join(
                    ", ",
                  )}`
                : `Replays completed. Exit codes: ${exitCodes.join(", ")}`,
              ":ls": nowIso,
            },
          }),
        );

        completed++;

        console.log(
          JSON.stringify({
            stage: "replay-sweeper",
            event: "markedReplayDone",
            capsuleId,
            attempts,
            exitCodes,
            anyNonZero,
          }),
        );
      } catch (err) {
        console.warn(
          JSON.stringify({
            stage: "replay-sweeper",
            event: "markReplayDoneUpdateError",
            capsuleId,
            error: (err as Error)?.message ?? String(err),
          }),
        );
      }
    }

    lastEvaluatedKey = resp.LastEvaluatedKey as any;
    if (!lastEvaluatedKey) break;
  }

  const result = {
    ok: true,
    processed,
    completed,
    stillWaiting,
    failed,
    scannedTotal,
    // ✅ CAUSALITY V0: Include dual replay stats
    dualReplay: {
      processed: dualReplayProcessed,
      completed: dualReplayCompleted,
      waiting: dualReplayWaiting,
      timedOut: dualReplayTimedOut,
    },
    requestId: context.awsRequestId,
  };

  console.log(
    JSON.stringify({ stage: "replay-sweeper", event: "done", ...result }),
  );
  return result;
};
