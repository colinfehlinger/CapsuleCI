#!/usr/bin/env bash
set -euo pipefail

echo "[replay-entrypoint] Starting replay..."

# Core env vars provided by ECS + Lambda
CAPSULE_ID="${CAPSULE_ID:-unknown-capsule}"

# ✅ default attempt should be 1 (your S3 keys + diff-engine assume attempt-1..N)
REPLAY_ATTEMPT="${REPLAY_ATTEMPT:-1}"

CAPSULE_BUCKET="${CAPSULE_BUCKET:-}"
LOGS_REPLAYS_PREFIX="${LOGS_REPLAYS_PREFIX:-logs/replays/}"
FAILING_COMMAND="${FAILING_COMMAND:-}"

GIT_REPO_URL="${GIT_REPO_URL:-}"
COMMIT_SHA="${COMMIT_SHA:-}"

# ✅ CAUSALITY V0: Stream indicator (optional, for logging)
REPLAY_STREAM="${REPLAY_STREAM:-}"

# ✅ NEW: Verification mode support
MODE="${MODE:-REPLAY}"
PATCHES_BASE64="${PATCHES_BASE64:-}"
VERIFICATION_RUN="${VERIFICATION_RUN:-}"

# ✅ Injected by ECS secrets (CDK)
GITHUB_TOKEN="${GITHUB_TOKEN:-}"

LOCAL_LOG="/tmp/replay.log"
: > "${LOCAL_LOG}"

# ✅ Capture ALL entrypoint stdout/stderr into the log (and still echo to container logs)
exec > >(tee -a "${LOCAL_LOG}") 2>&1

# ✅ capture a start time for duration + better markers
STARTED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

# Track command exit code (default non-zero; we set to 0 only on success)
CMD_EXIT_CODE=1

# Normalize prefix to always end with "/"
if [[ "${LOGS_REPLAYS_PREFIX}" != */ ]]; then
  LOGS_REPLAYS_PREFIX="${LOGS_REPLAYS_PREFIX}/"
fi

# ✅ FIX: Detect if the prefix already contains the capsule path
# For dual replay, replay-runner passes: logs/replays/<capsuleId>/<stream>/
# For single replay, it passes: logs/replays/
#
# We need to detect which case we're in to avoid double-pathing:
# - BAD: logs/replays/<capsuleId>/head/<capsuleId>/attempt-1.log
# - GOOD: logs/replays/<capsuleId>/head/attempt-1.log

if [[ "${LOGS_REPLAYS_PREFIX}" == *"/${CAPSULE_ID}/"* ]]; then
  # Prefix already contains capsuleId (dual replay mode)
  # Just append attempt file directly
  S3_LOG_KEY="${LOGS_REPLAYS_PREFIX}attempt-${REPLAY_ATTEMPT}.log"
  S3_DONE_KEY="${LOGS_REPLAYS_PREFIX}attempt-${REPLAY_ATTEMPT}.done.json"
  echo "[replay-entrypoint] Detected dual replay mode (prefix contains capsuleId)"
else
  # Prefix doesn't contain capsuleId (single replay mode)
  # Need to add capsuleId to the path
  S3_LOG_KEY="${LOGS_REPLAYS_PREFIX}${CAPSULE_ID}/attempt-${REPLAY_ATTEMPT}.log"
  S3_DONE_KEY="${LOGS_REPLAYS_PREFIX}${CAPSULE_ID}/attempt-${REPLAY_ATTEMPT}.done.json"
  echo "[replay-entrypoint] Detected single replay mode (adding capsuleId to path)"
fi

# Best-effort upload on any exit (log + done marker)
FINALIZED=0
finalize_best_effort() {
  set +e

  if [[ "${FINALIZED}" == "1" ]]; then
    return 0
  fi
  FINALIZED=1

  finished_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

  # ✅ write marker locally too (helps debugging even if S3 upload fails)
  LOCAL_DONE="/tmp/attempt-${REPLAY_ATTEMPT}.done.json"
  printf '{"capsuleId":"%s","attempt":"%s","exitCode":%s,"startedAt":"%s","finishedAt":"%s","logKey":"%s","doneKey":"%s","stream":"%s","mode":"%s","verificationRun":"%s"}\n' \
    "${CAPSULE_ID}" "${REPLAY_ATTEMPT}" "${CMD_EXIT_CODE}" "${STARTED_AT}" "${finished_at}" "${S3_LOG_KEY}" "${S3_DONE_KEY}" "${REPLAY_STREAM}" "${MODE}" "${VERIFICATION_RUN}" \
    > "${LOCAL_DONE}" 2>/dev/null || true

  # Upload log + done marker (best effort; do not fail the container on upload problems)
  if command -v aws >/dev/null 2>&1 && [[ -n "${CAPSULE_BUCKET}" ]]; then
    echo "[replay-entrypoint] Uploading log to s3://${CAPSULE_BUCKET}/${S3_LOG_KEY}"
    aws s3 cp "${LOCAL_LOG}" "s3://${CAPSULE_BUCKET}/${S3_LOG_KEY}" --only-show-errors >/dev/null 2>&1 || true
    echo "[replay-entrypoint] Uploading done marker to s3://${CAPSULE_BUCKET}/${S3_DONE_KEY}"
    aws s3 cp "${LOCAL_DONE}" "s3://${CAPSULE_BUCKET}/${S3_DONE_KEY}" --only-show-errors >/dev/null 2>&1 || true
  fi

  echo "[replay-entrypoint] Finalize: attempted S3 log upload + done marker (exitCode=${CMD_EXIT_CODE})"
  return 0
}
# ✅ FIX: install trap immediately so early exits still write marker/logs
trap finalize_best_effort EXIT

fail() {
  local code="${1:-1}"
  shift || true
  CMD_EXIT_CODE="${code}"
  echo "[replay-entrypoint] ERROR: $*"
  exit "${code}"
}

echo "[replay-entrypoint] MODE=${MODE}"
echo "[replay-entrypoint] CAPSULE_ID=${CAPSULE_ID}"
echo "[replay-entrypoint] REPLAY_ATTEMPT=${REPLAY_ATTEMPT}"
echo "[replay-entrypoint] REPLAY_STREAM=${REPLAY_STREAM}"
echo "[replay-entrypoint] VERIFICATION_RUN=${VERIFICATION_RUN}"
echo "[replay-entrypoint] CAPSULE_BUCKET=${CAPSULE_BUCKET}"
echo "[replay-entrypoint] LOGS_REPLAYS_PREFIX=${LOGS_REPLAYS_PREFIX}"
echo "[replay-entrypoint] S3_LOG_KEY=${S3_LOG_KEY}"
echo "[replay-entrypoint] S3_DONE_KEY=${S3_DONE_KEY}"
echo "[replay-entrypoint] GIT_REPO_URL=${GIT_REPO_URL}"
echo "[replay-entrypoint] COMMIT_SHA=${COMMIT_SHA}"
echo "[replay-entrypoint] GITHUB_TOKEN_SET=$([[ -n "${GITHUB_TOKEN}" ]] && echo yes || echo no)"

if [[ -z "${CAPSULE_BUCKET}" ]]; then
  fail 2 "CAPSULE_BUCKET is not set"
fi

if [[ -z "${FAILING_COMMAND}" ]]; then
  fail 2 "FAILING_COMMAND is not set (expected from replay-runner)"
fi

# ✅ Validate attempt is a positive integer
if ! [[ "${REPLAY_ATTEMPT}" =~ ^[0-9]+$ ]] || [[ "${REPLAY_ATTEMPT}" -le 0 ]]; then
  fail 2 "REPLAY_ATTEMPT must be a positive integer, got: ${REPLAY_ATTEMPT}"
fi

echo "[replay-entrypoint] Will upload logs to s3://${CAPSULE_BUCKET}/${S3_LOG_KEY}"
echo "[replay-entrypoint] Will write done marker to s3://${CAPSULE_BUCKET}/${S3_DONE_KEY}"

# --- Helpers ---
aws_identity_ok() {
  # In ECS task-role mode, creds are usually provided via the metadata endpoint,
  # not environment variables. Validate by making a real STS call.
  aws sts get-caller-identity --output json >/dev/null 2>&1
}

have_aws_cli() {
  command -v aws >/dev/null 2>&1
}

have_git() {
  command -v git >/dev/null 2>&1
}

have_npm() {
  command -v npm >/dev/null 2>&1
}

have_node() {
  command -v node >/dev/null 2>&1
}

# ✅ FIX: fail fast if AWS CLI or creds are missing.
# With the early trap installed, we still write the local marker and attempt uploads.
if ! have_aws_cli; then
  fail 2 "aws CLI not found in image (required to upload replay logs/markers)"
fi
if ! aws_identity_ok; then
  fail 2 "AWS credentials not available (task role/env misconfigured). 'aws sts get-caller-identity' failed."
fi

# --- Workspace setup ---
RUN_DIR="/app"

# ✅ FIX: prefer a writable workspace location.
WORKSPACE_DIR="/workspace"
if ! mkdir -p "${WORKSPACE_DIR}" 2>/dev/null; then
  echo "[replay-entrypoint] WARNING: cannot create/write ${WORKSPACE_DIR}; falling back to /tmp/workspace"
  WORKSPACE_DIR="/tmp/workspace"
  mkdir -p "${WORKSPACE_DIR}"
fi

if [[ -n "${GIT_REPO_URL}" && -n "${COMMIT_SHA}" ]]; then
  if ! have_git; then
    echo "[replay-entrypoint] WARNING: git not found in image; will run from /app"
  else
    if [[ -z "${GITHUB_TOKEN}" ]]; then
      echo "[replay-entrypoint] WARNING: GITHUB_TOKEN is not set; private repo clones will fail"
    fi

    echo "[replay-entrypoint] Cloning repo ${GIT_REPO_URL} into ${WORKSPACE_DIR}/repo"
    cd "${WORKSPACE_DIR}"
    rm -rf repo || true

    CLONE_URL="${GIT_REPO_URL}"
    if [[ -n "${GITHUB_TOKEN}" ]]; then
      if [[ "${GIT_REPO_URL}" == https://github.com/* ]]; then
        CLONE_URL="https://x-access-token:${GITHUB_TOKEN}@${GIT_REPO_URL#https://}"
      fi
    fi

    # Avoid leaking token in logs
    set +x 2>/dev/null || true
    git clone "${CLONE_URL}" repo || {
      echo "[replay-entrypoint] WARNING: Failed to clone repo"
    }

    if [[ -d "${WORKSPACE_DIR}/repo" ]]; then
      cd "${WORKSPACE_DIR}/repo"
      echo "[replay-entrypoint] Checking out commit ${COMMIT_SHA}"
      git checkout "${COMMIT_SHA}" || {
        echo "[replay-entrypoint] WARNING: Failed to checkout commit ${COMMIT_SHA}"
      }
      RUN_DIR="${WORKSPACE_DIR}/repo"
    else
      echo "[replay-entrypoint] WARNING: ${WORKSPACE_DIR}/repo missing after clone; will run from /app"
    fi
  fi
else
  echo "[replay-entrypoint] No GIT_REPO_URL/COMMIT_SHA provided; will run from /app"
fi

if [[ ! -d "${RUN_DIR}" ]]; then
  echo "[replay-entrypoint] WARNING: RUN_DIR=${RUN_DIR} does not exist; falling back to ${WORKSPACE_DIR}"
  RUN_DIR="${WORKSPACE_DIR}"
fi

cd "${RUN_DIR}"

# Diagnostics
echo "[replay-entrypoint] RUN_DIR=${RUN_DIR}"
echo "[replay-entrypoint] PWD=$(pwd)"
echo "[replay-entrypoint] ls -al:"
ls -al || true
echo "[replay-entrypoint] package.json exists here? $(test -f package.json && echo yes || echo no)"
echo "[replay-entrypoint] package-lock.json exists here? $(test -f package-lock.json && echo yes || echo no)"
echo "[replay-entrypoint] node_modules exists here? $(test -d node_modules && echo yes || echo no)"

# =============================================================================
# ✨ NEW: Apply patches (VERIFICATION mode only)
# =============================================================================

if [[ "${MODE}" == "VERIFICATION" ]]; then
  echo "=========================================="
  echo "🔧 VERIFICATION MODE: Applying patches"
  echo "=========================================="
  
  if [[ -z "${PATCHES_BASE64}" ]]; then
    fail 2 "MODE=VERIFICATION but PATCHES_BASE64 not provided"
  fi
  
  # Decode patches
  echo "[verification] Decoding patches from base64..."
  PATCHES_JSON=$(echo "${PATCHES_BASE64}" | base64 -d)
  
  if [[ -z "${PATCHES_JSON}" ]]; then
    fail 2 "Failed to decode PATCHES_BASE64"
  fi
  
  # Save to temp file
  echo "${PATCHES_JSON}" > /tmp/patches.json
  
  echo "[verification] Patches decoded successfully"
  echo "[verification] Patch summary:"
  if have_node; then
    node -e "const p = require('/tmp/patches.json'); console.log('  Files to patch:', p.length); p.forEach(f => console.log('    -', f.file, '(' + f.hunks.length + ' hunks)'));" || true
  fi
  
  # Apply patches using Node.js script
  echo "[verification] Applying patches..."
  
  cat > /tmp/apply-patches.js << 'APPLY_PATCHES_EOF'
const fs = require('fs');
const path = require('path');

const patches = JSON.parse(fs.readFileSync('/tmp/patches.json', 'utf8'));

console.log(`\nApplying ${patches.length} patches...`);

let totalHunks = 0;
for (const patch of patches) {
  const filePath = path.join(process.cwd(), patch.file);
  
  console.log(`\n  📄 Patching: ${patch.file} (${patch.hunks.length} hunks)`);
  
  if (!fs.existsSync(filePath)) {
    console.error(`    ❌ ERROR: File not found: ${filePath}`);
    process.exit(1);
  }
  
  let content = fs.readFileSync(filePath, 'utf8');
  
  // Apply all hunks
  for (const hunk of patch.hunks) {
    const oldContent = hunk.oldContent;
    const newContent = hunk.newContent;
    
    if (!content.includes(oldContent)) {
      console.error(`    ❌ ERROR: Hunk not found in ${patch.file}`);
      console.error(`    Looking for: ${oldContent.substring(0, 80)}...`);
      process.exit(1);
    }
    
    content = content.replace(oldContent, newContent);
    totalHunks++;
    console.log(`    ✅ Applied: ${hunk.reason}`);
  }
  
  // Write back
  fs.writeFileSync(filePath, content, 'utf8');
}

console.log(`\n✨ Successfully applied ${totalHunks} hunks across ${patches.length} files!\n`);
APPLY_PATCHES_EOF
  
  # Run patch application
  if ! have_node; then
    fail 2 "node not found (required for patch application)"
  fi
  
  node /tmp/apply-patches.js || fail 2 "Failed to apply patches"
  
  echo "[verification] ✅ All patches applied successfully!"
  echo "=========================================="
else
  echo "[replay-entrypoint] Skipping patches (MODE=${MODE})"
fi

# =============================================================================
# Continue with normal replay flow
# =============================================================================

# Install repo deps (with dev deps) so jest exists
if [[ -f "package.json" ]] && have_npm; then
  if [[ ! -d "node_modules" ]]; then
    echo "[replay-entrypoint] Installing repo dependencies (including dev deps)..."
    if [[ -f "package-lock.json" ]]; then
      NODE_ENV=development npm ci || fail 10 "npm ci failed"
    else
      NODE_ENV=development npm install || fail 10 "npm install failed"
    fi
  else
    echo "[replay-entrypoint] node_modules already present; skipping install"
  fi
else
  echo "[replay-entrypoint] WARNING: No package.json or npm missing; skipping dependency install"
fi

COMMAND="${FAILING_COMMAND}"

DEFAULT_SEED="${CAPSULE_ID}-${REPLAY_ATTEMPT}"
if [[ -z "${TEST_SEED:-}" ]]; then
  TEST_SEED="${DEFAULT_SEED}"
fi
export TEST_SEED
echo "[replay-entrypoint] Using TEST_SEED=${TEST_SEED}"

if [[ "${COMMAND}" == "jest" ]] || [[ "${COMMAND}" == jest\ * ]] || [[ "${COMMAND}" == *" jest "* ]] || [[ "${COMMAND}" == *" jest" ]]; then
  if [[ "${COMMAND}" != *"--runInBand"* ]] && [[ "${COMMAND}" != *"--run-in-band"* ]]; then
    echo "[replay-entrypoint] Detected Jest; appending --runInBand for determinism"
    COMMAND="${COMMAND} --runInBand"
  fi
fi

echo "[replay-entrypoint] Running failing command: ${COMMAND}"

# =============================================================================
# ✨ TEST-AWARE VERIFICATION: Only run tests for patched files
# =============================================================================

PATCHED_FILES="${PATCHED_FILES:-}"
HAS_PYTHON_PATCHES=0
HAS_TS_PATCHES=0

if [[ -n "${PATCHED_FILES}" ]]; then
  echo "[replay-entrypoint] Patched files: ${PATCHED_FILES}"
  
  # Check if any Python files were patched
  if [[ "${PATCHED_FILES}" == *"python/"* ]]; then
    HAS_PYTHON_PATCHES=1
    echo "[replay-entrypoint] ✓ Python files were patched"
  fi
  
  # Check if any TypeScript/JavaScript files were patched
  if [[ "${PATCHED_FILES}" == *"src/"* ]] || [[ "${PATCHED_FILES}" == *"__tests__"* ]] || [[ "${PATCHED_FILES}" == *".ts"* ]] || [[ "${PATCHED_FILES}" == *".js"* ]]; then
    HAS_TS_PATCHES=1
    echo "[replay-entrypoint] ✓ TypeScript/JavaScript files were patched"
  fi
else
  echo "[replay-entrypoint] WARNING: PATCHED_FILES not set, running all tests"
  HAS_PYTHON_PATCHES=1
  HAS_TS_PATCHES=1
fi

# Run TypeScript/JavaScript tests only if TS files were patched
if [[ "${HAS_TS_PATCHES}" -eq 1 ]]; then
  echo ""
  echo "=========================================="
  echo "📦 Running TypeScript/JavaScript tests"
  echo "=========================================="
  
  set +e
  bash -lc "${COMMAND}"
  CMD_EXIT_CODE=$?
  set -e
  
  echo "[replay-entrypoint] Jest exited with code: ${CMD_EXIT_CODE}"
  echo "=========================================="
else
  echo "[replay-entrypoint] Skipping TypeScript tests (no TS files patched)"
  CMD_EXIT_CODE=0
fi

# Run Python tests only if Python files were patched
if [[ "${HAS_PYTHON_PATCHES}" -eq 1 ]]; then
  if [[ -d "python" ]] && command -v pytest >/dev/null 2>&1; then
    echo ""
    echo "=========================================="
    echo "🐍 Running Python tests with pytest"
    echo "=========================================="
    
    # Check if there are Python test files
    if ls python/test_*.py >/dev/null 2>&1 || ls python/*_test.py >/dev/null 2>&1; then
      echo "[replay-entrypoint] Found Python test files, running pytest..."
      
      set +e
      pytest python/ -v
      PYTEST_EXIT_CODE=$?
      set -e
      
      echo "[replay-entrypoint] pytest exited with code: ${PYTEST_EXIT_CODE}"
      
      # Combine exit codes: fail if either failed
      if [[ "${PYTEST_EXIT_CODE}" -ne 0 ]]; then
        echo "[replay-entrypoint] Python tests failed (pytest exit code: ${PYTEST_EXIT_CODE})"
        CMD_EXIT_CODE="${PYTEST_EXIT_CODE}"
      elif [[ "${CMD_EXIT_CODE}" -eq 0 ]]; then
        echo "[replay-entrypoint] ✅ All tests passed"
      fi
      
      echo "=========================================="
    else
      echo "[replay-entrypoint] No Python test files found in python/ directory"
    fi
  else
    if [[ ! -d "python" ]]; then
      echo "[replay-entrypoint] No python/ directory found, skipping Python tests"
    elif ! command -v pytest >/dev/null 2>&1; then
      echo "[replay-entrypoint] pytest not found in image, skipping Python tests"
    fi
  fi
else
  echo "[replay-entrypoint] Skipping Python tests (no Python files patched)"
fi

if [[ "${CMD_EXIT_CODE}" -ne 0 ]]; then
  echo "[replay-entrypoint] Command exited with non-zero status (expected for failing tests): ${CMD_EXIT_CODE}"
else
  echo "[replay-entrypoint] Command exited successfully: ${CMD_EXIT_CODE}"
fi

echo "[replay-entrypoint] Done (exitCode=${CMD_EXIT_CODE})."
exit "${CMD_EXIT_CODE}"