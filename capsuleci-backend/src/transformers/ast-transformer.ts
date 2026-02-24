/**
 * AST Transformer
 * 
 * Main entry point for applying AST-based code transformations.
 * Routes to language-specific transformers (JavaScript/TypeScript or Python).
 * 
 * This is the "magic" that makes Drift Fixer work - we parse code into
 * Abstract Syntax Trees, apply surgical transformations, and generate back.
 */

import type {
  ChangeMap,
  SymbolRename,
  TypeRename,
  JsImportChange,
  PyImportChange,
  Language,
  Hunk,
} from '../types';
import { applyJavaScriptTransformations } from './javascript-transformer';
import { applyPythonTransformations } from './python-transformer';

// =============================================================================
// Types
// =============================================================================

export interface TransformResult {
  content: string;
  hunks: Hunk[];
  changed: boolean;
  assertionsModified: number;
}

// =============================================================================
// Main Function
// =============================================================================

/**
 * Apply all transformations from ChangeMap to a file using AST parsing
 * 
 * This is production-grade transformation that:
 * - Parses code into AST (Abstract Syntax Tree)
 * - Applies transformations while understanding code structure
 * - Preserves comments, formatting, and semantics
 * - Skips assertions (CRITICAL safety constraint)
 */
export async function applyASTTransformations(
  filePath: string,
  content: string,
  changeMap: ChangeMap,
  language: Language
): Promise<TransformResult> {
  const jsChangeCount =
    changeMap.symbolRenames.length +
    changeMap.typeRenames.length +
    changeMap.jsImportChanges.length +
    changeMap.jsSignatureChanges.length;

  const pyChangeCount =
    changeMap.pyImportChanges.length +
    changeMap.pySignatureChanges.length;

  console.log('[AST] Applying transformations', {
    filePath,
    language,
    js: {
      symbolRenames: changeMap.symbolRenames.length,
      typeRenames: changeMap.typeRenames.length,
      importChanges: changeMap.jsImportChanges.length,
      signatureChanges: changeMap.jsSignatureChanges.length,
      total: jsChangeCount,
    },
    py: {
      importChanges: changeMap.pyImportChanges.length,
      signatureChanges: changeMap.pySignatureChanges.length,
      total: pyChangeCount,
    },
  });

  // Route to language-specific transformer
  if (language === 'javascript' || language === 'typescript') {
    // ✅ PRODUCTION SAFETY: If there are no JS/TS changes, never invoke Babel at all.
    if (jsChangeCount === 0) {
      console.log('[SKIP_JS_AST] No JS changes in ChangeMap; returning original content', { filePath, language });
      return {
        content,
        hunks: [],
        changed: false,
        assertionsModified: 0,
      };
    }

    return await applyJavaScriptTransformations(filePath, content, changeMap, language);
  }

  if (language === 'python') {
    // (You may optionally add a similar gate for python if you ever process python files with no py changes.)
    return await applyPythonTransformations(filePath, content, changeMap);
  }

  console.warn('[AST] Unknown language, no transformations applied', { language, filePath });
  return {
    content,
    hunks: [],
    changed: false,
    assertionsModified: 0,
  };
}


// =============================================================================
// Exports
// =============================================================================

export {
  applyJavaScriptTransformations,
  applyPythonTransformations,
};