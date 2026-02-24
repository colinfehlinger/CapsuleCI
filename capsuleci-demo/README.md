# CapsuleCI Drift Fixer Demo

This is a **live demonstration** of the Drift Fixer system that automatically repairs refactor-caused test failures.

## What This Demo Shows

The demo showcases a real-world scenario:

1. **Initial State**: Production code has `getUserById()` function
2. **Refactor**: Developer renames `getUserById` to `fetchUser`
3. **CI Breaks**: 22 tests fail with "getUserById is not a function"
4. **Drift Fixer**: Automatically detects, fixes, and opens PR
5. **Result**: All tests pass in under 60 seconds

---

## Repo Structure

```
capsuleci-demo/
├── src/
│   └── api.ts                 # Production code (getUserById function)
├── __tests__/
│   ├── api.test.ts           # 8 tests using getUserById
│   ├── auth.test.ts          # 5 tests using getUserById
│   └── integration.test.ts   # 9 tests using getUserById
├── package.json
├── tsconfig.json
└── README.md                 # This file
```

**Total: 22 tests** all calling `getUserById()`

---

## Quick Start

```bash
# Install dependencies
npm install

# Run tests (should pass)
npm test
```

---

## Demo Script

### Step 1: Verify Baseline

```bash
npm test
```

**Expected**: 22 tests pass

### Step 2: Refactor (Breaking Change)

```bash
# Rename function in production code
sed -i 's/getUserById/fetchUser/g' src/api.ts

# Or manually edit src/api.ts and rename the function
```

### Step 3: Verify Tests Fail

```bash
npm test
```

**Expected**: 22 tests fail with "getUserById is not a function"

### Step 4: Push and Watch Drift Fixer

```bash
git add src/api.ts
git commit -m "Refactor: rename getUserById to fetchUser"
git push origin main
```

**Result**: In under 60 seconds, Drift Fixer will:
1. Detect SYMBOL_RENAME (HIGH confidence)
2. Build ChangeMap (getUserById -> fetchUser)
3. Generate patches for 3 test files
4. Verify with 10/10 replays
5. Open PR with fixes

---

## Success Criteria

- [x] 22 tests fail after refactor
- [ ] Drift Fixer detects SYMBOL_RENAME
- [ ] 10/10 verification passes
- [ ] PR created in under 60 seconds
- [ ] All tests pass on PR branch

---

## See Full Demo Guide

For complete instructions, variations, and troubleshooting, see `DEMO_GUIDE.md`
