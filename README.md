# CapsuleCI — Automated CI Drift Fixer

A serverless platform that detects when CI test failures are caused by code refactorings (not logic bugs) and automatically generates verified fix PRs. Built entirely on AWS with CDK.

## How It Works

```
GitHub CI Failure (webhook)
        |
        v
  [webhook-handler] ──> Create Capsule (DynamoDB)
        |
        v
  [last-green-lookup] ──> Find last passing commit via GitHub API
        |
        v
  [replay-runner] ──> Re-run tests in ECS Fargate containers
        |
        v
  [diff-engine] ──> Generate git diff (HEAD vs last-green)
        |
        v
  [drift-classifier] ──> Classify failure as DRIFT or NOT_DRIFT
        |                  (SYMBOL_RENAME, IMPORT_PATH, SIGNATURE_CHANGE,
        |                   TYPE_RENAME, DECORATOR_CHANGE, etc.)
        |
        v
  [patch-generator] ──> AST-powered patch generation (Babel + Python AST)
        |                Never modifies assertions — only imports & references
        |
        v
  [verification-runner] ──> 10 parallel ECS Fargate replays with patches applied
        |                    Requires 100% pass rate (10/10) to proceed
        |
        v
  [fix-pr-creator] ──> Opens GitHub PR with verified patches
```

The entire pipeline runs autonomously in under 60 seconds with zero manual intervention.

## Architecture

### AWS Services (12+)

| Service | Usage |
|---------|-------|
| **Lambda** (x15) | Event-driven handlers for each pipeline stage |
| **ECS Fargate** | Deterministic test replay containers |
| **DynamoDB** | Capsule state persistence with 4 GSIs |
| **S3** | Artifact storage (diffs, patches, logs) with KMS encryption |
| **API Gateway** | GitHub webhook ingestion + dashboard API |
| **EventBridge** | Sub-minute sweeper orchestration (state machine) |
| **SQS + DLQ** | Replay job queuing with failure isolation |
| **CloudFront** | Dashboard CDN distribution |
| **Secrets Manager** | GitHub App credentials, webhook secrets |
| **ECR** | Custom replay + patch generator container images |
| **CloudWatch** | 14 alarms, structured JSON logging, SNS alerting |
| **SNS** | Alarm notification delivery |

### Security

- Least-privilege IAM policies scoped per Lambda function
- HMAC-SHA256 webhook signature validation
- GitHub App JWT authentication (no long-lived tokens)
- KMS-encrypted S3 with TLS transport enforcement
- DynamoDB TTL-based deduplication to prevent replay attacks
- No `DeleteItem` permissions — immutable audit trail

## Project Structure

```
capsuleci-backend/        # Lambda handlers + core logic
  src/
    analyzers/            # Test failure parsing, diff analysis, relevance scoring
    transformers/         # AST-powered code transformers (JS/TS/Python)
    webhook-handler.ts    # GitHub webhook entry point
    drift-classifier.ts   # Drift type classification engine
    patch-generator.ts    # AST patch generation (Babel + Python AST)
    verification-runner.ts # 10x parallel verification orchestrator
    fix-pr-creator.ts     # GitHub PR creation via App auth
    drift-fixer-sweeper.ts # EventBridge state machine orchestrator
    ...                   # 15 handlers total
  replay/
    replay-entrypoint.sh  # ECS Fargate replay container entrypoint
  Dockerfile              # Replay container image
  Dockerfile.patchgen     # Patch generator Docker Lambda image

capsuleci-infra/          # AWS CDK infrastructure
  lib/
    capsuleci-core-stack.ts # Full stack definition
  bin/
    capsuleci-infra.ts    # CDK app entry point
  dashboard/
    index.html            # Pipeline observability dashboard

capsuleci-demo/           # Demo repo with 22 sample tests
  src/                    # Source modules
  __tests__/              # Test files that break on refactor
  .github/workflows/      # GitHub Actions CI workflow
```

## Drift Types Detected

| Type | Example |
|------|---------|
| `SYMBOL_RENAME` | `getUserById` renamed to `fetchUser` |
| `IMPORT_PATH` | Module moved from `src/utils` to `src/helpers` |
| `SIGNATURE_CHANGE` | Parameter added/removed from function |
| `TYPE_RENAME` | Interface or type alias renamed |
| `DECORATOR_CHANGE` | Python decorator modified |

## Deployment

Requires AWS CLI configured and CDK bootstrapped.

```bash
# Install dependencies
cd capsuleci-infra && npm install
cd ../capsuleci-backend && npm install

# Deploy infrastructure
cd ../capsuleci-infra
npx cdk synth
npx cdk deploy
```

## Tech Stack

**Languages:** TypeScript, Python, Bash
**Infrastructure:** AWS CDK, CloudFormation
**Compute:** Lambda, ECS Fargate, Docker
**Storage:** DynamoDB, S3, Secrets Manager
**Integration:** API Gateway, EventBridge, SQS, SNS
**Observability:** CloudWatch Alarms, CloudFront
**Code Analysis:** Babel AST, Python AST
**CI/CD:** GitHub Actions, GitHub App API
