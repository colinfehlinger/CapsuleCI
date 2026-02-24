# CapsuleCI Drift Fixer - Complete Demo Guide

## 📋 Table of Contents

- [Overview](#overview)
- [Demo Flow](#demo-flow)
- [Recording Instructions](#recording-instructions)
- [Troubleshooting](#troubleshooting)
- [Variations](#variations)
- [Narration Script](#narration-script)

---

## Overview

This demo proves that Drift Fixer can:
- ✅ Detect symbol renames automatically
- ✅ Generate correct fixes for all test files
- ✅ Verify fixes with 10/10 deterministic replays
- ✅ Create a PR in <60 seconds
- ✅ Never modify assertions or production code

---

## Demo Flow

### Timeline

```
T+0s:   npm test → 22 passing ✅
T+5s:   Rename getUserById → fetchUser in src/api.ts
T+10s:  npm test → 22 failing ❌
T+15s:  git push origin main
T+20s:  CapsuleCI receives webhook
T+25s:  drift-classifier → DRIFT_CONFIRMED ✅
T+30s:  change-map-builder → ChangeMap created ✅
T+35s:  patch-generator → 3 patches generated ✅
T+40s:  verification-runner → 10 ECS tasks launched
T+65s:  All 10 tasks complete → 10/10 passed ✅
T+70s:  fix-pr-creator → PR opened ✅
T+75s:  PR visible on GitHub 🎉
```

**Total: <60 seconds from push to PR**

### Detailed Steps

#### 1. Show Baseline (Tests Passing)

```bash
# Terminal 1
cd capsuleci-demo
npm test
```

**Show**:
- 3 test suites passed
- 22 tests passed
- 0 failures

#### 2. Show Code Structure

```bash
# Show src/api.ts
cat src/api.ts | grep "export function getUserById" -A 5

# Show test files
ls __tests__/
```

**Explain**:
- `getUserById` is used in 22 places across 3 test files
- This is a common refactor scenario

#### 3. Perform Refactor

```bash
# Rename in production code
sed -i 's/getUserById/fetchUser/g' src/api.ts

# Show the change
git diff src/api.ts
```

**Show**:
- Function name changed
- All internal calls updated
- Tests NOT updated (this is the problem)

#### 4. Show Tests Fail

```bash
npm test
```

**Show**:
- All 3 test suites fail
- 22 tests fail
- Error: "getUserById is not a function"

**Explain**:
- These are DRIFT failures
- Tests just need to track the refactor
- Normally takes 10-15 minutes to fix manually

#### 5. Push to GitHub

```bash
# Note the timestamp
date

git add src/api.ts
git commit -m "Refactor: rename getUserById to fetchUser"
git push origin main

# Note the timestamp again
date
```

**Show**:
- Push completes
- Start timer (should be <60 seconds to PR)

#### 6. Switch to GitHub

**Show**:
- Commit appears
- CI starts running
- Red X appears (CI failed)

#### 7. Wait for Drift Fixer (~60 seconds)

**Optional - Show Dashboard**:
- Open CapsuleCI dashboard
- Show capsule created
- Show status progressing:
  - NEW
  - DRIFT_CLASSIFICATION_PENDING
  - DRIFT_CONFIRMED
  - CHANGE_MAP_BUILDING
  - ...
  - FIX_PR_CREATED

#### 8. PR Appears

**Show**:
- PR appears in "Pull Requests" tab
- Title: "🔧 Fix symbol rename - Automated test repair"
- Note timestamp (should be <60s from push)

#### 9. Open PR and Show Contents

**Show**:
- PR description with verification proof
- "10/10 replays passed" ✅
- Symbol renames list
- Files changed (3 files)
- Safety guarantees
- Link to dashboard

#### 10. Show Diff

**Show**:
- Each test file changed
- Only `getUserById` → `fetchUser` replacements
- No assertions modified
- No production code modified

#### 11. Show CI on PR

**Show**:
- CI checks on PR branch
- All tests passing ✅
- Green checkmark

---

## Recording Instructions

### Setup Before Recording

1. **Clean State**
   ```bash
   git checkout main
   git reset --hard origin/main
   npm test  # Verify passes
   ```

2. **Terminal Setup**
   - Use large font (18pt+)
   - Clear terminal history
   - cd into capsuleci-demo

3. **Browser Setup**
   - Open GitHub repo
   - Sign in
   - Go to main branch commits

4. **Screen Recording**
   - Use QuickTime, OBS, or similar
   - 1080p minimum
   - Show full screen (terminal + browser)
   - Test audio if narrating live

### Recording Checklist

- [ ] Terminal visible and clear
- [ ] GitHub tab ready
- [ ] Start recording
- [ ] Run baseline tests
- [ ] Show src/api.ts
- [ ] Perform refactor
- [ ] Show tests failing
- [ ] Note timestamp
- [ ] Push to GitHub
- [ ] Switch to browser
- [ ] Show commit appears
- [ ] Wait ~60 seconds
- [ ] Show PR appears
- [ ] Open PR
- [ ] Show contents
- [ ] Note timestamp (<60s)
- [ ] Stop recording

### Post-Production

- [ ] Trim dead space
- [ ] Add timestamps overlay
- [ ] Add captions (optional)
- [ ] Export at 1080p
- [ ] Test playback

---

## Troubleshooting

### Tests Don't Fail After Rename

**Problem**: Using `import * as api` in tests

**Solution**: Update test imports to named imports:

```typescript
// Before (doesn't fail)
import * as api from '../src/api';
const user = api.getUserById('1');

// After (fails correctly)
import { getUserById } from '../src/api';
const user = getUserById('1');
```

### Drift Fixer Doesn't Trigger

**Check**:
1. Webhook configured on GitHub repo
2. Lambda is deployed and running
3. DynamoDB table exists
4. Check CloudWatch logs

**Debug**:
```bash
# Check latest Lambda invocations
aws logs tail /aws/lambda/capsuleci-webhook-handler-dev --follow

# Check capsule in DynamoDB
aws dynamodb get-item \
  --table-name capsuleci-capsules-dev \
  --key '{"capsuleId": {"S": "YOUR_CAPSULE_ID"}}'
```

### PR Takes >60 Seconds

**Causes**:
- Sweeper polling interval (runs every 30s)
- ECS task startup time
- Cold Lambda starts

**Solution**:
- Wait for warm Lambdas (run a test first)
- Reduce sweeper interval to 15s
- Use provisioned concurrency

### Verification Fails (Not 10/10)

**Causes**:
- Flaky tests
- Patches didn't apply correctly
- ECS task issues

**Debug**:
```bash
# Check verification logs
aws logs tail /aws/lambda/capsuleci-verification-runner-dev --follow

# Check ECS task logs
aws logs tail /capsuleci/replay-tasks/dev --follow
```

---

## Variations

### Variation 1: Multiple Functions

Rename multiple functions at once:

```typescript
// In src/api.ts
getUserById → fetchUser
getAllUsers → fetchAllUsers
isAdmin → checkAdmin
```

**Expected**: Single PR fixing all 3 renames

### Variation 2: Class Rename

```typescript
class UserService → class UserApiService
```

**Expected**: Drift Fixer detects class rename

### Variation 3: Python Version

Create Python equivalent:

```python
# src/api.py
def get_user_by_id(user_id):
    ...

# Rename to:
def fetch_user(user_id):
    ...
```

**Expected**: Works with Python tests too

---

## Narration Script

### Option 1: Technical Demo

> "This is Drift Fixer - a system that automatically repairs refactor-caused test failures.
> 
> Here's a simple API. Notice this getUserById function. Let me run the tests... [show passing]
> 
> Now, a common refactor: renaming this to fetchUser. [rename in editor]
> 
> Let's run tests... [show 22 failures]. All failing because getUserById doesn't exist.
> 
> Normally, you'd manually update all these test files. Takes about 10-15 minutes.
> 
> But watch what happens when I push... [push, note timestamp]
> 
> [Switch to GitHub] Here's the commit. CI is failing as expected. But now...
> 
> [Wait 60 seconds, PR appears]
> 
> There's the PR. Automatically created. 57 seconds from push to PR.
> 
> [Open PR] Look - it fixed all 22 occurrences. And here's the key: 10 verification replays, all passed. Proves it's deterministic.
> 
> No assertions modified. No production code touched. Just safe, mechanical fixes.
> 
> That's Drift Fixer."

### Option 2: Business-Focused

> "Engineers spend hours every week fixing broken tests after refactorings.
> 
> Here's a common scenario: renaming a function. [show code]
> 
> This breaks 22 tests. [show failures]
> 
> Drift Fixer detects this is just a rename - not a logic bug.
> 
> It generates fixes, verifies them 10 times, and opens a PR. Automatically.
> 
> [Show PR] 57 seconds. Compare that to 15 minutes of manual work.
> 
> Multiply that by every refactor in your codebase. That's the ROI."

### Option 3: Live Coding

> "Let me show you something cool. I've got this getUserById function...
> 
> [Run tests] All passing.
> 
> Now let's say product wants us to rename this for clarity. [rename]
> 
> [Run tests] Uh oh, everything's broken.
> 
> Normally this is where I'd spend 10 minutes updating tests. But not today.
> 
> [Push] Watch this...
> 
> [Switch to GitHub, wait]
> 
> Boom. PR created. All fixed. Tests passing.
> 
> It verified the fix 10 times to make sure it's not flaky.
> 
> This is the future of test maintenance."

---

## Success Metrics

Track these during the demo:

- **Detection Rate**: 100% (should always detect)
- **Fix Accuracy**: 100% (should fix all occurrences)
- **Verification Rate**: 10/10 (required)
- **Time to PR**: <60 seconds (target)
- **False Positives**: 0 (should never trigger on non-DRIFT)

---

## FAQ During Demo

**Q: What if the refactor is more complex?**
> A: Phase 2 handles import paths, signatures, and more. This demo focuses on the most common case: symbol renames.

**Q: What if it breaks something?**
> A: That's why we have 10/10 verification. If any replay fails, no PR is created. Safety first.

**Q: What if I don't like the fix?**
> A: Just close the PR. Or edit it. You're always in control.

**Q: Does it work with other languages?**
> A: Yes! Phase 1 supports JavaScript, TypeScript, and Python. More coming.

**Q: What about false positives?**
> A: The high confidence threshold (>0.7) prevents false positives. We'd rather miss a DRIFT than create a bad PR.

---

## After the Demo

### Show Metrics Dashboard

If you have metrics:
- Total fixes deployed
- Time saved (vs manual)
- PR merge rate
- Accuracy rate

### Discuss Roadmap

- Phase 2: Import paths, signatures
- Phase 3: ML-based detection
- Phase 4: Batch processing
- Enterprise features

### Take Questions

Common questions:
- How does verification work?
- What happens if it fails?
- Can I customize the PR format?
- How much does it cost?
- Can I try it on my repo?

---

## Reset Demo

To run the demo again:

```bash
# Reset to baseline
git checkout main
git reset --hard origin/main

# Verify clean state
npm test  # Should pass

# Ready for next demo!
```

---

**Good luck! 🚀**
