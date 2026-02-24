/**
 * Git Diff Analyzer
 * 
 * Analyzes git diff between two commits to identify changed files and their modifications.
 * This is the foundation of root cause analysis - understanding what changed.
 * 
 * Part of CapsuleCI Root Cause Engine - Phase 1
 */

import { execSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface GitDiffResult {
  changedFiles: ChangedFile[];
  totalAdditions: number;
  totalDeletions: number;
  commitMessage: string;
  baseSha: string;
  headSha: string;
}

export interface ChangedFile {
  path: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  diff: string;
  language: string;
}

export type FileStatus = 'M' | 'A' | 'D' | 'R';  // Modified, Added, Deleted, Renamed

// -----------------------------------------------------------------------------
// Main Function
// -----------------------------------------------------------------------------

/**
 * Analyzes git diff between two commits
 * 
 * @param repoPath - Path to local git repository
 * @param headSha - HEAD commit SHA (the failing commit)
 * @param baseSha - Base commit SHA (last green commit)
 * @returns GitDiffResult with all changed files and statistics
 */
export async function analyzeGitDiff(
  repoPath: string,
  headSha: string,
  baseSha: string
): Promise<GitDiffResult> {
  console.log('Analyzing git diff', { repoPath, headSha, baseSha });

  // Validate inputs
  if (!fs.existsSync(repoPath)) {
    throw new Error(`Repository path does not exist: ${repoPath}`);
  }

  if (!isValidSha(headSha) || !isValidSha(baseSha)) {
    throw new Error(`Invalid commit SHA: ${headSha} or ${baseSha}`);
  }

  // Ensure we're in a git repository
  try {
    execSync('git rev-parse --git-dir', { cwd: repoPath, stdio: 'pipe' });
  } catch {
    throw new Error(`Not a git repository: ${repoPath}`);
  }

  // Get changed files with status and stats
  const changedFiles = await getChangedFiles(repoPath, headSha, baseSha);

  // Calculate totals
  const totalAdditions = changedFiles.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = changedFiles.reduce((sum, f) => sum + f.deletions, 0);

  // Get commit message for HEAD
  const commitMessage = getCommitMessage(repoPath, headSha);

  console.log('Git diff analysis complete', {
    filesChanged: changedFiles.length,
    totalAdditions,
    totalDeletions
  });

  return {
    changedFiles,
    totalAdditions,
    totalDeletions,
    commitMessage,
    baseSha,
    headSha
  };
}

// -----------------------------------------------------------------------------
// Helper Functions
// -----------------------------------------------------------------------------

/**
 * Get list of changed files between two commits
 */
async function getChangedFiles(
  repoPath: string,
  headSha: string,
  baseSha: string
): Promise<ChangedFile[]> {
  const changedFiles: ChangedFile[] = [];

  // Get file status and numstat in one go
  // Format: <status>\t<additions>\t<deletions>\t<file>
  const diffOutput = execSync(
    `git diff --name-status --numstat ${baseSha} ${headSha}`,
    { cwd: repoPath, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }
  );

  // Parse the output
  const lines = diffOutput.trim().split('\n').filter(Boolean);
  
  // Process name-status output
  const statusLines = execSync(
    `git diff --name-status ${baseSha} ${headSha}`,
    { cwd: repoPath, encoding: 'utf8' }
  ).trim().split('\n').filter(Boolean);

  const numstatLines = execSync(
    `git diff --numstat ${baseSha} ${headSha}`,
    { cwd: repoPath, encoding: 'utf8' }
  ).trim().split('\n').filter(Boolean);

  // Parse status
  const fileStatusMap = new Map<string, FileStatus>();
  for (const line of statusLines) {
    const [status, filePath] = line.split('\t');
    if (filePath) {
      fileStatusMap.set(filePath, status[0] as FileStatus);
    }
  }

  // Parse numstat and get diffs
  for (const line of numstatLines) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;

    const additions = parseInt(parts[0]) || 0;
    const deletions = parseInt(parts[1]) || 0;
    const filePath = parts[2];

    const status = fileStatusMap.get(filePath) || 'M';

    // Skip binary files (shown as '-' in numstat)
    if (parts[0] === '-' || parts[1] === '-') {
      console.log(`Skipping binary file: ${filePath}`);
      continue;
    }

    // Get the actual diff for this file
    let diff = '';
    try {
      diff = execSync(
        `git diff ${baseSha} ${headSha} -- "${filePath}"`,
        { cwd: repoPath, encoding: 'utf8', maxBuffer: 5 * 1024 * 1024 }
      );
    } catch (error) {
      console.error(`Failed to get diff for ${filePath}:`, error);
      diff = '';
    }

    changedFiles.push({
      path: filePath,
      status,
      additions,
      deletions,
      diff,
      language: detectLanguage(filePath)
    });
  }

  return changedFiles;
}

/**
 * Get commit message for a SHA
 */
function getCommitMessage(repoPath: string, sha: string): string {
  try {
    return execSync(
      `git log -1 --pretty=%B ${sha}`,
      { cwd: repoPath, encoding: 'utf8' }
    ).trim();
  } catch {
    return '';
  }
}

/**
 * Detect programming language from file extension
 */
function detectLanguage(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  
  const languageMap: Record<string, string> = {
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.js': 'javascript',
    '.jsx': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.py': 'python',
    '.rb': 'ruby',
    '.java': 'java',
    '.go': 'go',
    '.rs': 'rust',
    '.c': 'c',
    '.cpp': 'cpp',
    '.cc': 'cpp',
    '.h': 'c',
    '.hpp': 'cpp',
    '.cs': 'csharp',
    '.php': 'php',
    '.swift': 'swift',
    '.kt': 'kotlin',
    '.scala': 'scala',
    '.sh': 'shell',
    '.bash': 'shell',
    '.zsh': 'shell'
  };

  return languageMap[ext] || 'unknown';
}

/**
 * Validate SHA format
 */
function isValidSha(sha: string): boolean {
  // Git SHAs are 40 character hex strings (or 7+ for short SHAs)
  return /^[0-9a-f]{7,40}$/i.test(sha);
}

// -----------------------------------------------------------------------------
// Utility Functions for File Content
// -----------------------------------------------------------------------------

/**
 * Get file content at a specific commit
 */
export function getFileAtCommit(
  repoPath: string,
  sha: string,
  filePath: string
): string {
  try {
    return execSync(
      `git show ${sha}:"${filePath}"`,
      { cwd: repoPath, encoding: 'utf8', maxBuffer: 5 * 1024 * 1024 }
    );
  } catch (error) {
    // File might not exist at this commit (newly added or deleted)
    return '';
  }
}

/**
 * Get list of all source files in repository at a specific commit
 */
export function getAllSourceFiles(
  repoPath: string,
  sha: string,
  extensions: string[] = ['.ts', '.js', '.tsx', '.jsx', '.py']
): string[] {
  try {
    const output = execSync(
      `git ls-tree -r --name-only ${sha}`,
      { cwd: repoPath, encoding: 'utf8' }
    );

    return output
      .trim()
      .split('\n')
      .filter(file => {
        const ext = path.extname(file).toLowerCase();
        return extensions.includes(ext);
      });
  } catch (error) {
    console.error('Failed to list source files:', error);
    return [];
  }
}

// -----------------------------------------------------------------------------
// Clone/Fetch Functions (for when we need to get the repo)
// -----------------------------------------------------------------------------

/**
 * Clone repository to a temporary location
 * @param repoUrl - GitHub repository URL
 * @param targetPath - Where to clone the repo
 * @returns Path to cloned repository
 */
export async function cloneRepository(
  repoUrl: string,
  targetPath: string
): Promise<string> {
  console.log('Cloning repository', { repoUrl, targetPath });

  // Create target directory if it doesn't exist
  if (!fs.existsSync(targetPath)) {
    fs.mkdirSync(targetPath, { recursive: true });
  }

  // Clone the repository
  try {
    execSync(
      `git clone --depth=50 "${repoUrl}" "${targetPath}"`,
      { stdio: 'pipe', maxBuffer: 50 * 1024 * 1024 }
    );
  } catch (error: any) {
    throw new Error(`Failed to clone repository: ${error.message}`);
  }

  console.log('Repository cloned successfully');
  return targetPath;
}

/**
 * Fetch a specific commit if not already present
 */
export function fetchCommit(repoPath: string, sha: string): void {
  try {
    // Check if commit exists
    execSync(`git cat-file -e ${sha}^{commit}`, { cwd: repoPath, stdio: 'pipe' });
    console.log(`Commit ${sha} already exists locally`);
  } catch {
    // Commit doesn't exist, fetch it
    console.log(`Fetching commit ${sha}`);
    try {
      execSync(
        `git fetch origin ${sha}`,
        { cwd: repoPath, stdio: 'pipe' }
      );
    } catch (error: any) {
      console.warn(`Could not fetch specific commit, fetching more depth: ${error.message}`);
      // Try fetching with more depth
      execSync(
        `git fetch --depth=100`,
        { cwd: repoPath, stdio: 'pipe' }
      );
    }
  }
}

// -----------------------------------------------------------------------------
// Statistics & Analysis Helpers
// -----------------------------------------------------------------------------

/**
 * Get statistics about the changes
 */
export interface DiffStats {
  filesChanged: number;
  totalAdditions: number;
  totalDeletions: number;
  byLanguage: Map<string, { files: number; additions: number; deletions: number }>;
  byStatus: Map<FileStatus, number>;
}

export function calculateDiffStats(result: GitDiffResult): DiffStats {
  const byLanguage = new Map<string, { files: number; additions: number; deletions: number }>();
  const byStatus = new Map<FileStatus, number>();

  for (const file of result.changedFiles) {
    // By language
    const langStats = byLanguage.get(file.language) || { files: 0, additions: 0, deletions: 0 };
    langStats.files++;
    langStats.additions += file.additions;
    langStats.deletions += file.deletions;
    byLanguage.set(file.language, langStats);

    // By status
    byStatus.set(file.status, (byStatus.get(file.status) || 0) + 1);
  }

  return {
    filesChanged: result.changedFiles.length,
    totalAdditions: result.totalAdditions,
    totalDeletions: result.totalDeletions,
    byLanguage,
    byStatus
  };
}

/**
 * Filter changed files by criteria
 */
export function filterChangedFiles(
  files: ChangedFile[],
  criteria: {
    languages?: string[];
    minChanges?: number;
    excludePaths?: string[];
    status?: FileStatus[];
  }
): ChangedFile[] {
  return files.filter(file => {
    // Language filter
    if (criteria.languages && !criteria.languages.includes(file.language)) {
      return false;
    }

    // Minimum changes filter
    if (criteria.minChanges && (file.additions + file.deletions) < criteria.minChanges) {
      return false;
    }

    // Path exclusion filter
    if (criteria.excludePaths) {
      for (const excludePath of criteria.excludePaths) {
        if (file.path.includes(excludePath)) {
          return false;
        }
      }
    }

    // Status filter
    if (criteria.status && !criteria.status.includes(file.status)) {
      return false;
    }

    return true;
  });
}