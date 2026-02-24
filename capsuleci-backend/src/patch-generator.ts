/**
 * Patch Generator (AST-POWERED)
 * 
 * Generates file patches that apply ChangeMap transformations to test files.
 * 
 * ✨ NEW: Uses AST-based transformations for production-grade code understanding!
 * ✨ PRODUCTION FIX: Added timeout protection for transformer hangs
 * 
 * CRITICAL CONSTRAINT: NEVER modify assertions.
 * Only modify: import statements, function calls, type references, mock shapes.
 */

import * as fs from 'fs';
import * as path from 'path';
import type {
  ChangeMap,
  Patch,
  Hunk,
  DriftType,
  Language,
  SymbolRename,
  JsImportChange,
  PyImportChange,
} from './types';
import { detectLanguage, isTestFile } from './types';

// ✨ NEW: Import AST transformers
import { applyASTTransformations } from './transformers/ast-transformer';

// =============================================================================
// Main Function
// =============================================================================

/**
 * Generate patches for all affected test files
 */
export async function generatePatches(
  changeMap: ChangeMap,
  testFiles: string[],
  repoPath: string
): Promise<Patch[]> {
  console.log('Generating patches (AST-powered)', {
    testFiles: testFiles.length,
    symbolRenames: changeMap.symbolRenames.length,
  });

  const patches: Patch[] = [];

  for (const testFile of testFiles) {
    try {
      console.log('[DEBUG] Processing test file:', { testFile });
      
      const fullPath = path.join(repoPath, testFile);
      console.log('[DEBUG] Full path:', { fullPath, exists: fs.existsSync(fullPath) });
      
      if (!fs.existsSync(fullPath)) {
        console.warn(`Test file not found: ${fullPath}`);
        console.log('[DEBUG] File does not exist, skipping');
        continue;
      }

      const content = fs.readFileSync(fullPath, 'utf8');
      const language = detectLanguage(testFile);
      console.log('[DEBUG] Detected language:', { testFile, language });
      
      if (language === 'unknown') {
        console.warn(`Unknown language for: ${testFile}`);
        console.log('[DEBUG] Unknown language, skipping');
        continue;
      }

      console.log('[DEBUG] Calling generatePatchForFile for:', { testFile, language });
      
      // ✨ PRODUCTION FIX: Add timeout protection (10 seconds)
      // This prevents hanging transformers from blocking the entire pipeline
      let timeoutId: ReturnType<typeof setTimeout>;
      const patch = await Promise.race([
        generatePatchForFile(testFile, content, changeMap, language),
        new Promise<null>((resolve) => {
          timeoutId = setTimeout(() => {
            console.error(`[TIMEOUT] generatePatchForFile timed out after 10s for: ${testFile}`);
            resolve(null);
          }, 10000); // 10 second timeout
        })
      ]);
      clearTimeout(timeoutId!);
      
      console.log('[DEBUG] Patch result:', { 
        file: testFile, 
        hasHunks: patch?.hunks.length || 0,
        patchGenerated: !!patch,
        timedOut: patch === null
      });
      
      if (patch && patch.hunks.length > 0) {
        patches.push(patch);
        console.log('[DEBUG] Patch added to results');
      } else {
        console.log('[DEBUG] Patch not added (no hunks, null, or timeout)');
      }
    } catch (error) {
      // ✨ FIX: Catch errors and continue to next file
      console.error(`[ERROR] Failed to process ${testFile}:`, {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        testFile
      });
      // Continue to next file instead of breaking the loop
    }
  }

  console.log('[DEBUG] Loop completed. Total patches generated:', patches.length);
  
  console.log('Patches generated', {
    patchCount: patches.length,
    totalHunks: patches.reduce((sum, p) => sum + p.hunks.length, 0),
  });

  return patches;
}

/**
 * Generate a patch for a single test file using AST transformations
 * 
 * ✨ THIS IS THE PRODUCTION-GRADE VERSION using compiler-grade AST parsing!
 */
export async function generatePatchForFile(
  filePath: string,
  content: string,
  changeMap: ChangeMap,
  language: Language
): Promise<Patch | null> {
  
  // ✨ Use AST-based transformations (production-grade!)
  const result = await applyASTTransformations(
    filePath,
    content,
    changeMap,
    language
  );
  
  if (!result.changed || result.hunks.length === 0) {
    return null;
  }

  // CRITICAL: Verify no assertions were modified
  if (result.assertionsModified > 0) {
    console.error(`ABORTING: Would modify ${result.assertionsModified} assertions in ${filePath}`);
    return null;
  }

  return {
    file: filePath,
    language,
    hunks: result.hunks,
    justification: generateJustification(result.hunks, changeMap),
    assertionsModified: 0,
  };
}

// =============================================================================
// Helper Functions (Kept from original)
// =============================================================================

function generateJustification(hunks: Hunk[], changeMap: ChangeMap): string {
  const parts: string[] = [];
  
  const symbolRenames = hunks.filter(h => h.changeType === 'SYMBOL_RENAME');
  const importChanges = hunks.filter(h => h.changeType === 'IMPORT_PATH');
  const typeRenames = hunks.filter(h => h.changeType === 'TYPE_RENAME');
  
  if (symbolRenames.length > 0) {
    const uniqueRenames = new Set(symbolRenames.map(h => h.reason));
    parts.push(`Symbol renames: ${[...uniqueRenames].join(', ')}`);
  }
  
  if (typeRenames.length > 0) {
    parts.push(`Type renames: ${typeRenames.length} changes`);
  }
  
  if (importChanges.length > 0) {
    parts.push(`Import path updates: ${importChanges.length} changes`);
  }
  
  return parts.join('. ') || 'Mechanical updates only';
}

// =============================================================================
// Apply Patches to Files
// =============================================================================

/**
 * Apply patches to files and write to disk
 */
export async function applyPatches(
  patches: Patch[],
  repoPath: string
): Promise<{ applied: number; failed: string[] }> {
  let applied = 0;
  const failed: string[] = [];
  
  for (const patch of patches) {
    const fullPath = path.join(repoPath, patch.file);
    
    try {
      // Read current content
      const content = fs.readFileSync(fullPath, 'utf8');
      
      // Apply all hunks
      let newContent = content;
      for (const hunk of patch.hunks) {
        newContent = newContent.replace(hunk.oldContent, hunk.newContent);
      }
      
      // Write back
      fs.writeFileSync(fullPath, newContent, 'utf8');
      applied++;
      
      console.log(`Applied patch to ${patch.file}: ${patch.hunks.length} hunks`);
    } catch (error) {
      console.error(`Failed to apply patch to ${patch.file}:`, error);
      failed.push(patch.file);
    }
  }
  
  return { applied, failed };
}

/**
 * Generate unified diff format for a patch
 */
export function generateUnifiedDiff(patch: Patch): string {
  const lines: string[] = [];
  
  lines.push(`--- a/${patch.file}`);
  lines.push(`+++ b/${patch.file}`);
  
  for (const hunk of patch.hunks) {
    lines.push(`@@ -${hunk.startLine},1 +${hunk.startLine},1 @@ ${hunk.reason}`);
    lines.push(`-${hunk.oldContent}`);
    lines.push(`+${hunk.newContent}`);
  }
  
  return lines.join('\n');
}