/**
 * Test Failure Parser
 * 
 * Parses test framework output (Jest, Mocha, pytest, etc.) to extract:
 * - Which tests failed
 * - Error messages
 * - Stack traces
 * - File/line references
 * 
 * Part of CapsuleCI Root Cause Engine - Phase 1
 */

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface TestFailure {
  testFile: string;
  testName: string;
  errorType: string;  // TypeError, AssertionError, etc.
  errorMessage: string;
  stackTrace: StackFrame[];
  exitCode?: number;
  framework?: TestFramework;
}

export interface StackFrame {
  file: string;
  line: number;
  column: number;
  function: string;
}

export type TestFramework = 'jest' | 'mocha' | 'pytest' | 'vitest' | 'unknown';

// -----------------------------------------------------------------------------
// Main Function
// -----------------------------------------------------------------------------

/**
 * Parse test failures from logs
 * 
 * @param logs - Raw test output logs
 * @param framework - Test framework ('auto' to detect automatically)
 * @returns Array of parsed test failures
 */
export async function parseTestFailures(
  logs: string,
  framework: TestFramework | 'auto' = 'auto'
): Promise<TestFailure[]> {
  console.log('Parsing test failures', { 
    logLength: logs.length,
    framework 
  });

  if (!logs || logs.trim().length === 0) {
    console.log('No logs provided');
    return [];
  }

  // Auto-detect framework if needed
  const detectedFramework = framework === 'auto' 
    ? detectFramework(logs) 
    : framework;

  console.log('Using test framework:', detectedFramework);

  // Parse based on framework
  let failures: TestFailure[] = [];

  switch (detectedFramework) {
    case 'jest':
      failures = parseJestFailures(logs);
      break;
    case 'mocha':
      failures = parseMochaFailures(logs);
      break;
    case 'pytest':
      failures = parsePytestFailures(logs);
      break;
    case 'vitest':
      failures = parseVitestFailures(logs);
      break;
    default:
      failures = parseGenericFailures(logs);
  }

  console.log('Parsed test failures', { 
    count: failures.length,
    tests: failures.map(f => f.testFile)
  });

  return failures;
}

// -----------------------------------------------------------------------------
// Framework Detection
// -----------------------------------------------------------------------------

function detectFramework(logs: string): TestFramework {
  // Jest signatures
  if (logs.includes('FAIL ') && logs.includes('● ')) {
    return 'jest';
  }
  if (logs.includes('Test Suites:') && logs.includes('Tests:')) {
    return 'jest';
  }

  // Mocha signatures
  if (logs.match(/\d+\) /)) {
    if (logs.includes('passing') || logs.includes('failing')) {
      return 'mocha';
    }
  }

  // Pytest signatures
  if (logs.includes('FAILED ') && logs.includes('::')) {
    return 'pytest';
  }
  if (logs.includes('pytest') || logs.includes('test session starts')) {
    return 'pytest';
  }

  // Vitest signatures
  if (logs.includes('FAIL ') && logs.includes('Vitest')) {
    return 'vitest';
  }

  return 'unknown';
}

// -----------------------------------------------------------------------------
// Jest Parser
// -----------------------------------------------------------------------------

function parseJestFailures(logs: string): TestFailure[] {
  const failures: TestFailure[] = [];
  const lines = logs.split('\n');

  let currentTestFile = '';
  let currentTestName = '';
  let currentError = '';
  let currentErrorType = '';
  let inErrorBlock = false;
  let stackFrames: StackFrame[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Match FAIL line: FAIL  src/components/Button.test.tsx
    const failMatch = line.match(/FAIL\s+(.+\.test\.(ts|tsx|js|jsx))/);
    if (failMatch) {
      currentTestFile = failMatch[1].trim();
      continue;
    }

    // Match test name: ● Button › should render correctly
    const testNameMatch = line.match(/●\s+(.+)/);
    if (testNameMatch && !line.includes('at ')) {
      currentTestName = testNameMatch[1].trim();
      inErrorBlock = true;
      currentError = '';
      currentErrorType = '';
      stackFrames = [];
      continue;
    }

    if (inErrorBlock) {
      // Match error type: TypeError: Cannot read property 'foo' of undefined
      const errorMatch = line.match(/(.*?Error):\s+(.+)/);
      if (errorMatch) {
        currentErrorType = errorMatch[1].trim();
        currentError = errorMatch[2].trim();
        continue;
      }

      // Match stack trace: at Object.<anonymous> (src/Button.test.tsx:10:5)
      const stackMatch = line.match(/at\s+(.+?)\s+\((.+?):(\d+):(\d+)\)/);
      if (stackMatch) {
        stackFrames.push({
          function: stackMatch[1].trim(),
          file: stackMatch[2].trim(),
          line: parseInt(stackMatch[3]),
          column: parseInt(stackMatch[4])
        });
        continue;
      }

      // Alternative stack format: at src/Button.test.tsx:10:5
      const stackMatch2 = line.match(/at\s+(.+?):(\d+):(\d+)/);
      if (stackMatch2) {
        stackFrames.push({
          function: '',
          file: stackMatch2[1].trim(),
          line: parseInt(stackMatch2[2]),
          column: parseInt(stackMatch2[3])
        });
        continue;
      }

      // End of error block (next test or summary)
      if (line.match(/●\s+/) || line.match(/Test Suites:/) || line.trim() === '') {
        if (currentTestFile && currentTestName) {
          failures.push({
            testFile: currentTestFile,
            testName: currentTestName,
            errorType: currentErrorType || 'Error',
            errorMessage: currentError || 'Test failed',
            stackTrace: stackFrames,
            framework: 'jest'
          });
        }
        inErrorBlock = false;
      }
    }
  }

  // Catch final failure if logs end mid-error
  if (inErrorBlock && currentTestFile && currentTestName) {
    failures.push({
      testFile: currentTestFile,
      testName: currentTestName,
      errorType: currentErrorType || 'Error',
      errorMessage: currentError || 'Test failed',
      stackTrace: stackFrames,
      framework: 'jest'
    });
  }

  return failures;
}

// -----------------------------------------------------------------------------
// Mocha Parser
// -----------------------------------------------------------------------------

function parseMochaFailures(logs: string): TestFailure[] {
  const failures: TestFailure[] = [];
  const lines = logs.split('\n');

  let inFailure = false;
  let currentTestName = '';
  let currentError = '';
  let currentErrorType = '';
  let stackFrames: StackFrame[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Match failure number: 1) User Authentication should login successfully
    const failureMatch = line.match(/^\s*\d+\)\s+(.+)/);
    if (failureMatch) {
      // Save previous failure if exists
      if (inFailure && currentTestName) {
        failures.push({
          testFile: inferTestFile(stackFrames) || 'unknown.test.js',
          testName: currentTestName,
          errorType: currentErrorType || 'AssertionError',
          errorMessage: currentError,
          stackTrace: stackFrames,
          framework: 'mocha'
        });
      }

      currentTestName = failureMatch[1].trim();
      currentError = '';
      currentErrorType = '';
      stackFrames = [];
      inFailure = true;
      continue;
    }

    if (inFailure) {
      // Match error: AssertionError: expected 'foo' to equal 'bar'
      const errorMatch = line.match(/(.*?Error):\s+(.+)/);
      if (errorMatch && !currentErrorType) {
        currentErrorType = errorMatch[1].trim();
        currentError = errorMatch[2].trim();
        continue;
      }

      // Match stack trace
      const stackMatch = line.match(/at\s+(.+?)\s+\((.+?):(\d+):(\d+)\)/);
      if (stackMatch) {
        stackFrames.push({
          function: stackMatch[1].trim(),
          file: stackMatch[2].trim(),
          line: parseInt(stackMatch[3]),
          column: parseInt(stackMatch[4])
        });
        continue;
      }

      // Alternative stack format
      const stackMatch2 = line.match(/at\s+(.+?):(\d+):(\d+)/);
      if (stackMatch2) {
        stackFrames.push({
          function: '',
          file: stackMatch2[1].trim(),
          line: parseInt(stackMatch2[2]),
          column: parseInt(stackMatch2[3])
        });
      }
    }
  }

  // Catch final failure
  if (inFailure && currentTestName) {
    failures.push({
      testFile: inferTestFile(stackFrames) || 'unknown.test.js',
      testName: currentTestName,
      errorType: currentErrorType || 'AssertionError',
      errorMessage: currentError,
      stackTrace: stackFrames,
      framework: 'mocha'
    });
  }

  return failures;
}

// -----------------------------------------------------------------------------
// Pytest Parser
// -----------------------------------------------------------------------------

function parsePytestFailures(logs: string): TestFailure[] {
  const failures: TestFailure[] = [];
  const lines = logs.split('\n');

  let currentTestFile = '';
  let currentTestName = '';
  let currentError = '';
  let currentErrorType = '';
  let stackFrames: StackFrame[] = [];
  let inFailure = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Match BOTH formats:
    // Format 1: "FAILED tests/test_user.py::test_login - Error"
    // Format 2: "tests/test_user.py::test_login FAILED"
    const failedMatch1 = line.match(/FAILED\s+(.+\.py)::([^\s-]+)/);
    const failedMatch2 = line.match(/(.+\.py)::([^\s-]+)\s+FAILED/);
    const failedMatch = failedMatch1 || failedMatch2;
    
    if (failedMatch) {
      // Save previous failure
      if (inFailure && currentTestFile) {
        failures.push({
          testFile: currentTestFile,
          testName: currentTestName,
          errorType: currentErrorType || 'AssertionError',
          errorMessage: currentError,
          stackTrace: stackFrames,
          framework: 'pytest'
        });
      }

      currentTestFile = failedMatch[1].trim();
      currentTestName = failedMatch[2].trim();
      
      // Try to extract error info from the FAILED line itself (format 1 only)
      if (failedMatch1) {
        const restOfLine = line.substring(line.indexOf(currentTestName) + currentTestName.length).trim();
        if (restOfLine.startsWith('-')) {
          const errorInfo = restOfLine.substring(1).trim();
          const typeMatch = errorInfo.match(/^(\w+Error):\s*(.+)/);
          if (typeMatch) {
            currentErrorType = typeMatch[1];
            currentError = typeMatch[2];
          } else {
            currentError = errorInfo;
            currentErrorType = '';
          }
        } else {
          currentError = '';
          currentErrorType = '';
        }
      } else {
        currentError = '';
        currentErrorType = '';
      }
      
      stackFrames = [];
      inFailure = true;
      continue;
    }

    if (inFailure) {
      // Match error: AssertionError: assert 1 == 2
      // Also match pytest's "E       TypeError: message" format
      const errorMatch = line.match(/^\s*E\s+(.*?Error):\s+(.+)/) || line.match(/^\s*(.*?Error):\s+(.+)/);
      if (errorMatch) {
        currentErrorType = errorMatch[1].trim();
        currentError = errorMatch[2].trim();
        continue;
      }

      // Match stack trace: File "tests/test_user.py", line 42, in test_login
      const stackMatch = line.match(/File\s+"(.+?)",\s+line\s+(\d+)/);
      if (stackMatch) {
        stackFrames.push({
          file: stackMatch[1].trim(),
          line: parseInt(stackMatch[2]),
          column: 0,
          function: ''
        });
        continue;
      }

      // Alternative: in function_name
      const funcMatch = line.match(/in\s+(\w+)/);
      if (funcMatch && stackFrames.length > 0) {
        stackFrames[stackFrames.length - 1].function = funcMatch[1];
      }

      // End of failure section - look for specific end markers
      // Don't end on header lines like "=== FAILURES ===" 
      if (line.includes('short test summary') || 
          line.match(/^\d+ failed in/) || 
          line.match(/^_{20,}/) && !line.includes('FAILURES')) {
        inFailure = false;
      }
    }
  }

  // Catch final failure
  if (inFailure && currentTestFile) {
    failures.push({
      testFile: currentTestFile,
      testName: currentTestName,
      errorType: currentErrorType || 'AssertionError',
      errorMessage: currentError,
      stackTrace: stackFrames,
      framework: 'pytest'
    });
  }

  return failures;
}

// -----------------------------------------------------------------------------
// Vitest Parser (similar to Jest)
// -----------------------------------------------------------------------------

function parseVitestFailures(logs: string): TestFailure[] {
  // Vitest output is very similar to Jest
  const failures = parseJestFailures(logs);
  
  // Update framework
  return failures.map(f => ({ ...f, framework: 'vitest' as TestFramework }));
}

// -----------------------------------------------------------------------------
// Generic Parser (fallback)
// -----------------------------------------------------------------------------

function parseGenericFailures(logs: string): TestFailure[] {
  const failures: TestFailure[] = [];
  const lines = logs.split('\n');

  let stackFrames: StackFrame[] = [];
  let currentError = '';
  let currentErrorType = '';

  for (const line of lines) {
    // Look for error patterns
    const errorMatch = line.match(/(.*?Error):\s+(.+)/);
    if (errorMatch) {
      currentErrorType = errorMatch[1].trim();
      currentError = errorMatch[2].trim();
    }

    // Look for stack traces
    const stackMatch = line.match(/at\s+(.+?)\s+\((.+?):(\d+):(\d+)\)/);
    if (stackMatch) {
      stackFrames.push({
        function: stackMatch[1].trim(),
        file: stackMatch[2].trim(),
        line: parseInt(stackMatch[3]),
        column: parseInt(stackMatch[4])
      });
    }
  }

  // If we found any errors, create a generic failure
  if (currentError && stackFrames.length > 0) {
    const testFile = inferTestFile(stackFrames) || 'unknown.test.js';
    
    failures.push({
      testFile,
      testName: 'Test failed',
      errorType: currentErrorType || 'Error',
      errorMessage: currentError,
      stackTrace: stackFrames,
      framework: 'unknown'
    });
  }

  return failures;
}

// -----------------------------------------------------------------------------
// Helper Functions
// -----------------------------------------------------------------------------

/**
 * Infer test file from stack trace
 * (useful when framework doesn't explicitly state test file)
 */
function inferTestFile(stackFrames: StackFrame[]): string | null {
  // Look for files with .test. or .spec. in their name
  for (const frame of stackFrames) {
    if (frame.file.includes('.test.') || frame.file.includes('.spec.')) {
      return frame.file;
    }
  }

  // Fall back to first frame
  return stackFrames[0]?.file || null;
}

/**
 * Extract unique files mentioned in stack traces
 */
export function getFilesFromStackTraces(failures: TestFailure[]): string[] {
  const files = new Set<string>();

  for (const failure of failures) {
    for (const frame of failure.stackTrace) {
      if (frame.file) {
        files.add(frame.file);
      }
    }
  }

  return Array.from(files);
}

/**
 * Group failures by test file
 */
export function groupFailuresByFile(
  failures: TestFailure[]
): Map<string, TestFailure[]> {
  const grouped = new Map<string, TestFailure[]>();

  for (const failure of failures) {
    const existing = grouped.get(failure.testFile) || [];
    existing.push(failure);
    grouped.set(failure.testFile, existing);
  }

  return grouped;
}

/**
 * Extract error summary statistics
 */
export interface FailureStats {
  totalFailures: number;
  byFramework: Map<TestFramework, number>;
  byErrorType: Map<string, number>;
  uniqueTestFiles: number;
}

export function getFailureStats(failures: TestFailure[]): FailureStats {
  const byFramework = new Map<TestFramework, number>();
  const byErrorType = new Map<string, number>();
  const testFiles = new Set<string>();

  for (const failure of failures) {
    // Count by framework
    const framework = failure.framework || 'unknown';
    byFramework.set(framework, (byFramework.get(framework) || 0) + 1);

    // Count by error type
    byErrorType.set(failure.errorType, (byErrorType.get(failure.errorType) || 0) + 1);

    // Track unique test files
    testFiles.add(failure.testFile);
  }

  return {
    totalFailures: failures.length,
    byFramework,
    byErrorType,
    uniqueTestFiles: testFiles.size
  };
}
