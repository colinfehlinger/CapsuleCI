/**
 * Change Map Builder
 * 
 * Extracts a structured ChangeMap from git diff.
 * Maps old symbols/paths to new ones for mechanical transformation.
 * 
 * Supports JavaScript/TypeScript and Python.
 * Phase 4: Includes signature changes, decorators, methods, and fixtures.
 */

import * as path from 'path';
import type {
  ChangeMap,
  SymbolRename,
  TypeRename,
  JsImportChange,
  PyImportChange,
  SignatureChange,
  GitDiffResult,
  ChangedFile,
  Language,
  JsSignatureChange,
  PySignatureChange,
  PyDecoratorChange,
  PyMethodChange,
  PyFixtureChange,
  JsFunctionParam,
  PyFunctionParam,
} from './types';
import { detectLanguage, createEmptyChangeMap } from './types';

// =============================================================================
// Main Function
// =============================================================================

/**
 * Build a ChangeMap from git diff results
 */
export async function buildChangeMap(
  gitDiff: GitDiffResult,
  primaryLanguage: Language
): Promise<ChangeMap> {
  console.log('Building change map', {
    filesChanged: gitDiff.changedFiles.length,
    primaryLanguage,
  });

  const changeMap = createEmptyChangeMap(primaryLanguage);

  // Process each changed source file (not test files)
  for (const file of gitDiff.changedFiles) {
    const lang = detectLanguage(file.path);
    if (lang === 'unknown') continue;
    
    // Skip test files - we only care about source code changes
    if (isTestFile(file.path)) continue;

    // Extract changes based on language
    if (lang === 'python') {
      extractPythonChanges(file, changeMap);
    } else {
      extractJavaScriptChanges(file, changeMap);
    }
  }

  // Log summary
  console.log('Change map built', {
    symbolRenames: changeMap.symbolRenames.length,
    typeRenames: changeMap.typeRenames.length,
    jsImportChanges: changeMap.jsImportChanges.length,
    pyImportChanges: changeMap.pyImportChanges.length,
    jsSignatureChanges: changeMap.jsSignatureChanges.length,
    pySignatureChanges: changeMap.pySignatureChanges.length,
    pyDecoratorChanges: changeMap.pyDecoratorChanges.length,
    pyMethodChanges: changeMap.pyMethodChanges.length,
    pyFixtureChanges: changeMap.pyFixtureChanges.length,
  });

  return changeMap;
}

// =============================================================================
// JavaScript/TypeScript Extraction
// =============================================================================

function extractJavaScriptChanges(file: ChangedFile, changeMap: ChangeMap): void {
  const diff = file.diff;
  const removedLines = extractLines(diff, '-');
  const addedLines = extractLines(diff, '+');

  // Extract function/variable renames
  const symbolRenames = extractJsSymbolRenames(removedLines, addedLines, file.path);
  changeMap.symbolRenames.push(...symbolRenames);

  // Extract type/interface renames
  const typeRenames = extractJsTypeRenames(removedLines, addedLines, file.path);
  changeMap.typeRenames.push(...typeRenames);

  // Phase 4: Extract signature changes
  const sigChanges = extractJsSignatureChanges(removedLines, addedLines, file.path);
  changeMap.jsSignatureChanges.push(...sigChanges);

  // Extract export changes from file paths (for file moves)
  if (file.status === 'R') {
    // File was renamed - need to update import paths
    // The actual path change should be extracted from git diff metadata
    // For now, we detect path-like changes in the diff
  }
}

function extractJsSymbolRenames(
  removedLines: string[],
  addedLines: string[],
  sourceFile: string
): SymbolRename[] {
  const renames: SymbolRename[] = [];
  
  // Patterns for JS/TS symbol definitions
  const patterns = [
    // export function name(
    { regex: /export\s+(?:async\s+)?function\s+(\w+)/g, type: 'function' as const },
    // export const name =
    { regex: /export\s+const\s+(\w+)\s*=/g, type: 'constant' as const },
    // export let name =
    { regex: /export\s+let\s+(\w+)\s*=/g, type: 'variable' as const },
    // export class Name
    { regex: /export\s+class\s+(\w+)/g, type: 'class' as const },
    // function name(
    { regex: /^(?:async\s+)?function\s+(\w+)/gm, type: 'function' as const },
    // const name = (arrow function)
    { regex: /(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\(/g, type: 'function' as const },
    // const name = function
    { regex: /(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?function/g, type: 'function' as const },
  ];

  // Find symbols defined in removed lines
  const removedSymbols = new Map<string, { type: SymbolRename['symbolType']; line: string }>();
  for (const line of removedLines) {
    for (const { regex, type } of patterns) {
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(line)) !== null) {
        removedSymbols.set(match[1], { type, line });
      }
    }
  }

  // Find symbols defined in added lines
  const addedSymbols = new Map<string, { type: SymbolRename['symbolType']; line: string }>();
  for (const line of addedLines) {
    for (const { regex, type } of patterns) {
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(line)) !== null) {
        addedSymbols.set(match[1], { type, line });
      }
    }
  }

  // Find renames: symbol removed + similar symbol added
  for (const [oldName, { type, line: oldLine }] of removedSymbols) {
    // Skip if still present in added (not a rename)
    if (addedSymbols.has(oldName)) continue;

    // Look for similar added symbol
    for (const [newName, { type: newType, line: newLine }] of addedSymbols) {
      // Skip if existed in removed (not a rename)
      if (removedSymbols.has(newName)) continue;
      
      // Must be same type
      if (type !== newType) continue;

      // Check if lines are similar (same structure, different name)
      if (areSimilarDefinitions(oldLine, newLine, oldName, newName)) {
        renames.push({
          oldName,
          newName,
          symbolType: type,
          sourceFile,
        });
        
        // Remove from added so we don't match again
        addedSymbols.delete(newName);
        break;
      }
    }
  }

  return renames;
}

function extractJsTypeRenames(
  removedLines: string[],
  addedLines: string[],
  sourceFile: string
): TypeRename[] {
  const renames: TypeRename[] = [];

  // Patterns for type definitions
  const patterns = [
    { regex: /(?:export\s+)?interface\s+(\w+)/g, isInterface: true },
    { regex: /(?:export\s+)?type\s+(\w+)\s*=/g, isInterface: false },
  ];

  const removedTypes = new Map<string, { isInterface: boolean; line: string }>();
  const addedTypes = new Map<string, { isInterface: boolean; line: string }>();

  for (const line of removedLines) {
    for (const { regex, isInterface } of patterns) {
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(line)) !== null) {
        removedTypes.set(match[1], { isInterface, line });
      }
    }
  }

  for (const line of addedLines) {
    for (const { regex, isInterface } of patterns) {
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(line)) !== null) {
        addedTypes.set(match[1], { isInterface, line });
      }
    }
  }

  // Find renames
  for (const [oldName, { isInterface, line: oldLine }] of removedTypes) {
    if (addedTypes.has(oldName)) continue;

    for (const [newName, { isInterface: newIsInterface, line: newLine }] of addedTypes) {
      if (removedTypes.has(newName)) continue;
      if (isInterface !== newIsInterface) continue;

      if (areSimilarDefinitions(oldLine, newLine, oldName, newName)) {
        renames.push({
          oldName,
          newName,
          sourceFile,
          isInterface,
        });
        addedTypes.delete(newName);
        break;
      }
    }
  }

  return renames;
}

// =============================================================================
// Phase 4: JavaScript Signature Changes
// =============================================================================

/**
 * Control flow keywords that look like method calls but are not functions.
 * Used to avoid false positives from the class method pattern.
 */
const JS_CONTROL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'do', 'else', 'try',
  'return', 'throw', 'typeof', 'instanceof', 'void', 'delete',
]);

/**
 * Extract all function/arrow/method signatures from a single diff line into `sigs`.
 * First match wins per name — avoids duplicates when multiple patterns overlap.
 *
 * Covers three declaration styles:
 *   1. function foo(params) {}              — regular and exported/async function declarations
 *   2. const foo = (params) => {}           — arrow functions (const/let/var, optionally async/exported)
 *   3.   foo(params): ReturnType {}         — class method declarations (indented, optional modifiers)
 */
function extractSigsFromLine(line: string, sigs: Map<string, string>): void {
  let match: RegExpExecArray | null;

  // Pattern 1: function declarations
  const funcRegex = /(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(([^)]*)\)/g;
  while ((match = funcRegex.exec(line)) !== null) {
    const [, name, params] = match;
    if (!sigs.has(name)) sigs.set(name, params);
  }

  // Pattern 2: arrow functions — const/let/var name = (params) =>
  // The `(` must follow `=` directly (with optional `async`) so this won't
  // match regular call expressions like `const result = fn(a, b)`.
  const arrowRegex = /(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\(([^)]*)\)/g;
  while ((match = arrowRegex.exec(line)) !== null) {
    const [, name, params] = match;
    if (!sigs.has(name)) sigs.set(name, params);
  }

  // Pattern 3: class method declarations
  // Only checked on indented lines (class bodies are always indented) to
  // reduce the chance of matching top-level control flow like `if (x) {`.
  if (/^\s/.test(line)) {
    const methodMatch =
      /^\s+(?:(?:public|private|protected|static|async|override|abstract)\s+)*([a-zA-Z_$]\w*)\s*\(([^)]*)\)(?:[^{]*)\{/.exec(line);
    if (methodMatch) {
      const [, name, params] = methodMatch;
      if (!JS_CONTROL_KEYWORDS.has(name) && !sigs.has(name)) {
        sigs.set(name, params);
      }
    }
  }
}

function extractJsSignatureChanges(
  removedLines: string[],
  addedLines: string[],
  sourceFile: string
): JsSignatureChange[] {
  const changes: JsSignatureChange[] = [];

  const removedSigs = new Map<string, string>();
  for (const line of removedLines) {
    extractSigsFromLine(line, removedSigs);
  }

  const addedSigs = new Map<string, string>();
  for (const line of addedLines) {
    extractSigsFromLine(line, addedSigs);
  }

  for (const [funcName, oldParams] of removedSigs) {
    const newParams = addedSigs.get(funcName);
    if (!newParams) continue;
    if (oldParams === newParams) continue;

    const oldParamList = parseJsParams(oldParams);
    const newParamList = parseJsParams(newParams);
    const fullNewParams = newParamList;

    if (oldParamList.length === newParamList.length) {
      let optionalityChanged = false;
      const changedIndices: number[] = [];

      for (let i = 0; i < oldParamList.length; i++) {
        if (oldParamList[i].isOptional !== newParamList[i].isOptional) {
          optionalityChanged = true;
          changedIndices.push(i);
        }
      }

      if (!optionalityChanged) continue;

      changes.push({
        functionName: funcName,
        sourceFile,
        type: 'optionality_changed',
        changedParams: changedIndices.map(idx => ({
          index: idx,
          oldParam: oldParamList[idx],
          newParam: newParamList[idx],
        })),
      });
      continue;
    }

    if (newParamList.length > oldParamList.length) {
      const addedParams = newParamList.slice(oldParamList.length);
      changes.push({
        functionName: funcName,
        sourceFile,
        type: 'added_params',
        addedParams,
        fullNewParams,
      });
    } else {
      const removedIndices: number[] = [];
      for (let i = newParamList.length; i < oldParamList.length; i++) {
        removedIndices.push(i);
      }
      changes.push({
        functionName: funcName,
        sourceFile,
        type: 'removed_params',
        removedParamIndices: removedIndices,
        fullNewParams,
      });
    }
  }

  return changes;
}

function parseJsParams(paramsStr: string): JsFunctionParam[] {
  if (!paramsStr.trim()) return [];
  
  return paramsStr
    .split(',')
    .map(p => p.trim())
    .filter(p => p.length > 0)
    .map(p => {
      const hasDefault = p.includes('=');
      const isOptional = p.includes('?');
      
      // ✅ SMART PARSING: Handle object types like { timeout: number }
      let name: string;
      let type: string | undefined;
      
      // Find the first colon that's NOT inside braces
      let braceDepth = 0;
      let colonIndex = -1;
      
      for (let i = 0; i < p.length; i++) {
        if (p[i] === '{') braceDepth++;
        if (p[i] === '}') braceDepth--;
        if (p[i] === ':' && braceDepth === 0) {
          colonIndex = i;
          break;
        }
      }
      
      if (colonIndex === -1) {
        // No type annotation
        name = p.split(/[=?]/)[0].trim();
      } else {
        // Has type annotation
        name = p.substring(0, colonIndex).trim();
        
        // Extract type (everything after : but before = if present)
        let typeStr = p.substring(colonIndex + 1);
        
        if (hasDefault) {
          // Find the = that's NOT inside braces
          braceDepth = 0;
          let equalsIndex = -1;
          
          for (let i = 0; i < typeStr.length; i++) {
            if (typeStr[i] === '{') braceDepth++;
            if (typeStr[i] === '}') braceDepth--;
            if (typeStr[i] === '=' && braceDepth === 0) {
              equalsIndex = i;
              break;
            }
          }
          
          if (equalsIndex !== -1) {
            typeStr = typeStr.substring(0, equalsIndex);
          }
        }
        
        // Clean up
        type = typeStr.trim().replace(/\?$/, '');
      }
      
      return {
        name,
        type,
        hasDefault,
        isOptional,
      };
    });
}

// =============================================================================
// Python Extraction
// =============================================================================

function extractPythonChanges(file: ChangedFile, changeMap: ChangeMap): void {
  const diff = file.diff;
  const removedLines = extractLines(diff, '-');
  const addedLines = extractLines(diff, '+');

  // Extract function/variable renames
  const symbolRenames = extractPythonSymbolRenames(removedLines, addedLines, file.path);
  changeMap.symbolRenames.push(...symbolRenames);

  // Extract class renames
  const classRenames = extractPythonClassRenames(removedLines, addedLines, file.path);
  changeMap.typeRenames.push(...classRenames);

  // Phase 4: Extract signature changes
  const pySigChanges = extractPySignatureChanges(removedLines, addedLines, file.path);
  changeMap.pySignatureChanges.push(...pySigChanges);
  
  // Phase 4: Extract decorator changes
  const decoratorChanges = extractPyDecoratorChanges(removedLines, addedLines, file.path);
  changeMap.pyDecoratorChanges.push(...decoratorChanges);
  
  // Phase 4: Extract method renames
  const methodChanges = extractPyMethodChanges(removedLines, addedLines, file.path);
  changeMap.pyMethodChanges.push(...methodChanges);
  
  // Phase 4: Extract fixture renames
  const fixtureChanges = extractPyFixtureChanges(removedLines, addedLines, file.path);
  changeMap.pyFixtureChanges.push(...fixtureChanges);
}

function extractPythonSymbolRenames(
  removedLines: string[],
  addedLines: string[],
  sourceFile: string
): SymbolRename[] {
  const renames: SymbolRename[] = [];

  // Patterns for Python symbol definitions
  const patterns = [
    { regex: /^(?:async\s+)?def\s+(\w+)\s*\(/gm, type: 'function' as const },
    { regex: /^(\w+)\s*=\s*(?!.*(?:class|def))/gm, type: 'variable' as const },
    { regex: /^([A-Z_][A-Z0-9_]*)\s*=/gm, type: 'constant' as const },
  ];

  const removedSymbols = new Map<string, { type: SymbolRename['symbolType']; line: string }>();
  const addedSymbols = new Map<string, { type: SymbolRename['symbolType']; line: string }>();

  for (const line of removedLines) {
    for (const { regex, type } of patterns) {
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(line)) !== null) {
        // Skip dunder methods
        if (match[1].startsWith('__') && match[1].endsWith('__')) continue;
        removedSymbols.set(match[1], { type, line });
      }
    }
  }

  for (const line of addedLines) {
    for (const { regex, type } of patterns) {
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(line)) !== null) {
        if (match[1].startsWith('__') && match[1].endsWith('__')) continue;
        addedSymbols.set(match[1], { type, line });
      }
    }
  }

  // Find renames
  for (const [oldName, { type, line: oldLine }] of removedSymbols) {
    if (addedSymbols.has(oldName)) continue;

    for (const [newName, { type: newType, line: newLine }] of addedSymbols) {
      if (removedSymbols.has(newName)) continue;
      if (type !== newType) continue;

      if (areSimilarDefinitions(oldLine, newLine, oldName, newName)) {
        renames.push({
          oldName,
          newName,
          symbolType: type,
          sourceFile,
        });
        addedSymbols.delete(newName);
        break;
      }
    }
  }

  return renames;
}

function extractPythonClassRenames(
  removedLines: string[],
  addedLines: string[],
  sourceFile: string
): TypeRename[] {
  const renames: TypeRename[] = [];
  const classRegex = /^class\s+(\w+)/gm;

  const removedClasses = new Map<string, string>();
  const addedClasses = new Map<string, string>();

  for (const line of removedLines) {
    classRegex.lastIndex = 0;
    const match = classRegex.exec(line);
    if (match) {
      removedClasses.set(match[1], line);
    }
  }

  for (const line of addedLines) {
    classRegex.lastIndex = 0;
    const match = classRegex.exec(line);
    if (match) {
      addedClasses.set(match[1], line);
    }
  }

  for (const [oldName, oldLine] of removedClasses) {
    if (addedClasses.has(oldName)) continue;

    for (const [newName, newLine] of addedClasses) {
      if (removedClasses.has(newName)) continue;

      if (areSimilarDefinitions(oldLine, newLine, oldName, newName)) {
        renames.push({
          oldName,
          newName,
          sourceFile,
          isClass: true,
        });
        addedClasses.delete(newName);
        break;
      }
    }
  }

  return renames;
}

// =============================================================================
// Phase 4: Python Signature Changes
// =============================================================================

function extractPySignatureChanges(
  removedLines: string[],
  addedLines: string[],
  sourceFile: string
): PySignatureChange[] {
  const changes: PySignatureChange[] = [];
  
  // Pattern: def name(params):
  const funcRegex = /(?:async\s+)?def\s+(\w+)\s*\(([^)]*)\)/g;
  
  const removedSigs = new Map<string, string>();
  for (const line of removedLines) {
    funcRegex.lastIndex = 0;
    let match;
    while ((match = funcRegex.exec(line)) !== null) {
      const [, funcName, params] = match;
      removedSigs.set(funcName, params);
    }
  }
  
  const addedSigs = new Map<string, string>();
  for (const line of addedLines) {
    funcRegex.lastIndex = 0;
    let match;
    while ((match = funcRegex.exec(line)) !== null) {
      const [, funcName, params] = match;
      addedSigs.set(funcName, params);
    }
  }
  
  for (const [funcName, oldParams] of removedSigs) {
    const newParams = addedSigs.get(funcName);
    if (!newParams) continue;
    if (oldParams === newParams) continue;
    
    const oldParamList = parsePyParams(oldParams);
    const newParamList = parsePyParams(newParams);
    
    // ✅ CRITICAL: Always store the full new parameter list
    const fullNewParams = newParamList;
    
    // Check if parameter count is the same
    if (oldParamList.length === newParamList.length) {
      // Check if any parameter changed default value (became required/optional)
      let defaultChanged = false;
      const changedIndices: number[] = [];
      
      for (let i = 0; i < oldParamList.length; i++) {
        if (oldParamList[i].hasDefault !== newParamList[i].hasDefault) {
          defaultChanged = true;
          changedIndices.push(i);
        }
      }
      
      if (!defaultChanged) continue;
      
      // Report as optionality change
      changes.push({
        functionName: funcName,
        sourceFile,
        type: 'optionality_changed',
        changedParams: changedIndices.map(idx => ({
          index: idx,
          oldParam: oldParamList[idx],
          newParam: newParamList[idx],
        })),
        fullNewParams,  // ✅ Include full signature
      });
      continue;
    }
    
    if (newParamList.length > oldParamList.length) {
      const addedParams = newParamList.slice(oldParamList.length);
      changes.push({
        functionName: funcName,
        sourceFile,
        type: 'added_params',
        addedParams,
        fullNewParams,  // ✅ Include full signature
      });
    } else {
      const removedIndices: number[] = [];
      for (let i = newParamList.length; i < oldParamList.length; i++) {
        removedIndices.push(i);
      }
      changes.push({
        functionName: funcName,
        sourceFile,
        type: 'removed_params',
        removedParamIndices: removedIndices,
        fullNewParams,  // ✅ Include full signature
      });
    }
  }
  
  return changes;
}


function parsePyParams(paramsStr: string): PyFunctionParam[] {
  if (!paramsStr.trim()) return [];
  
  return paramsStr
    .split(',')
    .map(p => p.trim())
    .filter(p => p.length > 0 && p !== 'self' && p !== 'cls')
    .map(p => {
      const hasDefault = p.includes('=');
      
      // ✅ SMART PARSING: Handle Dict[str, int] and TypedDict types
      let name: string;
      let type: string | undefined;
      
      // Find the first colon that's NOT inside brackets
      let bracketDepth = 0;
      let colonIndex = -1;
      
      for (let i = 0; i < p.length; i++) {
        if (p[i] === '[') bracketDepth++;
        if (p[i] === ']') bracketDepth--;
        if (p[i] === ':' && bracketDepth === 0) {
          colonIndex = i;
          break;
        }
      }
      
      if (colonIndex === -1) {
        // No type annotation
        name = p.split('=')[0].trim();
      } else {
        // Has type annotation
        name = p.substring(0, colonIndex).trim();
        
        // Extract type (everything after : but before = if present)
        let typeStr = p.substring(colonIndex + 1);
        
        if (hasDefault) {
          // Find the = that's NOT inside brackets
          bracketDepth = 0;
          let equalsIndex = -1;
          
          for (let i = 0; i < typeStr.length; i++) {
            if (typeStr[i] === '[') bracketDepth++;
            if (typeStr[i] === ']') bracketDepth--;
            if (typeStr[i] === '=' && bracketDepth === 0) {
              equalsIndex = i;
              break;
            }
          }
          
          if (equalsIndex !== -1) {
            typeStr = typeStr.substring(0, equalsIndex);
          }
        }
        
        // Clean up and preserve the full type
        type = typeStr.trim();
        
        // ✅ PRESERVE detailed types - don't collapse them!
        // The patch generator needs Dict[str, int], not just "dict"
      }
      
      return {
        name,
        type,
        hasDefault,
      };
    });
}

// =============================================================================
// Phase 4: Python Decorator Changes
// =============================================================================

function extractPyDecoratorChanges(
  removedLines: string[],
  addedLines: string[],
  sourceFile: string
): PyDecoratorChange[] {
  const changes: PyDecoratorChange[] = [];
  
  // Pattern: @patch('path.to.function')
  const decoratorRegex = /@(patch|mock)\s*\(\s*['"]([^'"]+)['"]/g;
  
  // Build a map of line number -> decorator info
  const removedDecorators = new Map<string, { name: string; path: string; lineIdx: number }>();
  const addedDecorators = new Map<string, { name: string; path: string; lineIdx: number }>();
  
  removedLines.forEach((line, idx) => {
    decoratorRegex.lastIndex = 0;
    const match = decoratorRegex.exec(line);
    if (match) {
      const [, name, path] = match;
      removedDecorators.set(`${idx}`, { name, path, lineIdx: idx });
    }
  });
  
  addedLines.forEach((line, idx) => {
    decoratorRegex.lastIndex = 0;
    const match = decoratorRegex.exec(line);
    if (match) {
      const [, name, path] = match;
      addedDecorators.set(`${idx}`, { name, path, lineIdx: idx });
    }
  });
  
  // Match decorators at same position
  for (const [key, removed] of removedDecorators) {
    const added = addedDecorators.get(key);
    if (!added) continue;
    if (removed.path === added.path) continue;
    if (removed.name !== added.name) continue;
    
    // Find function this decorator applies to (next few lines)
    let functionName = '';
    for (let i = removed.lineIdx + 1; i < Math.min(removed.lineIdx + 5, addedLines.length); i++) {
      const funcMatch = addedLines[i].match(/def\s+(\w+)/);
      if (funcMatch) {
        functionName = funcMatch[1];
        break;
      }
    }
    
    changes.push({
      sourceFile,
      decoratorName: removed.name,
      oldPath: removed.path,
      newPath: added.path,
      functionName,
    });
  }
  
  return changes;
}

// =============================================================================
// Phase 4: Python Method Renames
// =============================================================================

function extractPyMethodChanges(
  removedLines: string[],
  addedLines: string[],
  sourceFile: string
): PyMethodChange[] {
  const changes: PyMethodChange[] = [];
  
  // Track current class context
  let currentClass = '';
  
  // Build maps of method names
  const removedMethods = new Map<string, { className: string; lineIdx: number }>();
  const addedMethods = new Map<string, { className: string; lineIdx: number }>();
  
  // Scan removed lines
  for (let i = 0; i < removedLines.length; i++) {
    const line = removedLines[i];
    
    const classMatch = line.match(/class\s+(\w+)/);
    if (classMatch) {
      currentClass = classMatch[1];
      continue;
    }
    
    const methodMatch = line.match(/def\s+(\w+)\s*\(self/);
    if (methodMatch && currentClass) {
      removedMethods.set(`${currentClass}.${methodMatch[1]}`, {
        className: currentClass,
        lineIdx: i,
      });
    }
  }
  
  // Reset class context
  currentClass = '';
  
  // Scan added lines
  for (let i = 0; i < addedLines.length; i++) {
    const line = addedLines[i];
    
    const classMatch = line.match(/class\s+(\w+)/);
    if (classMatch) {
      currentClass = classMatch[1];
      continue;
    }
    
    const methodMatch = line.match(/def\s+(\w+)\s*\(self/);
    if (methodMatch && currentClass) {
      addedMethods.set(`${currentClass}.${methodMatch[1]}`, {
        className: currentClass,
        lineIdx: i,
      });
    }
  }
  
  // Find renames within same class at similar positions
  for (const [removedKey, removedInfo] of removedMethods) {
    const [className, oldName] = removedKey.split('.');
    
    // Check if same method name exists in added (not a rename)
    if (addedMethods.has(removedKey)) continue;
    
    // Look for methods in same class at similar positions
    for (const [addedKey, addedInfo] of addedMethods) {
      const [addedClass, newName] = addedKey.split('.');
      
      if (addedClass !== className) continue;
      if (removedMethods.has(addedKey)) continue;
      
      // Check if positions are close (within 2 lines)
      if (Math.abs(addedInfo.lineIdx - removedInfo.lineIdx) <= 2) {
        changes.push({
          sourceFile,
          className,
          oldName,
          newName,
        });
        
        addedMethods.delete(addedKey);
        break;
      }
    }
  }
  
  return changes;
}

// =============================================================================
// Phase 4: Python Fixture Renames
// =============================================================================

function extractPyFixtureChanges(
  removedLines: string[],
  addedLines: string[],
  sourceFile: string
): PyFixtureChange[] {
  const changes: PyFixtureChange[] = [];
  
  // Find @pytest.fixture followed by def
  for (let i = 0; i < removedLines.length - 1; i++) {
    if (!removedLines[i].includes('@pytest.fixture')) continue;
    
    const oldMatch = removedLines[i + 1]?.match(/def\s+(\w+)\s*\(/);
    const newMatch = addedLines[i + 1]?.match(/def\s+(\w+)\s*\(/);
    
    if (oldMatch && newMatch && oldMatch[1] !== newMatch[1]) {
      changes.push({
        sourceFile,
        oldName: oldMatch[1],
        newName: newMatch[1],
      });
    }
  }
  
  return changes;
}

// =============================================================================
// Import Path Change Detection
// =============================================================================

/**
 * Detect import path changes from file renames/moves
 */
export function detectImportPathChanges(
  gitDiff: GitDiffResult,
  language: Language
): (JsImportChange | PyImportChange)[] {

  const changes: (JsImportChange | PyImportChange)[] = [];

  // Look for renamed files
  for (const file of gitDiff.changedFiles) {
    if (file.status !== 'R') continue;
    
    // Git diff format for renames shows old and new path
    // This needs to be parsed from the raw diff or git command
    // For now, we detect from the diff header
    const renameMatch = file.diff.match(/rename from (.+)\nrename to (.+)/);
    if (renameMatch) {
      const [, oldPath, newPath] = renameMatch;
      
      if (language === 'python') {
        changes.push({
          oldModule: pathToModule(oldPath, 'python'),
          newModule: pathToModule(newPath, 'python'),
          symbols: [], // Will be populated when parsing imports
          importStyle: 'from',
        } as PyImportChange);
      } else {
        changes.push({
          oldPath: pathToImport(oldPath),
          newPath: pathToImport(newPath),
          symbols: [],
          importStyle: 'named',
        } as JsImportChange);
      }
    }
  }

  return changes;
}

// =============================================================================
// Helper Functions
// =============================================================================

function extractLines(diff: string, prefix: '+' | '-'): string[] {
  return diff
    .split('\n')
    .filter(line => {
      if (prefix === '+') {
        return line.startsWith('+') && !line.startsWith('+++');
      } else {
        return line.startsWith('-') && !line.startsWith('---');
      }
    })
    .map(line => line.substring(1));
}

function isTestFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.includes('.test.') ||
         lower.includes('.spec.') ||
         lower.includes('test_') ||
         lower.includes('_test.py') ||
         lower.includes('__tests__') ||
         lower.includes('/tests/') ||
         lower.includes('conftest.py');
}

function areSimilarDefinitions(
  oldLine: string,
  newLine: string,
  oldName: string,
  newName: string
): boolean {
  // Replace old name with new name in old line
  const normalizedOld = oldLine.replace(new RegExp(`\\b${oldName}\\b`, 'g'), '___SYMBOL___');
  const normalizedNew = newLine.replace(new RegExp(`\\b${newName}\\b`, 'g'), '___SYMBOL___');
  
  // Strip whitespace for comparison
  const cleanOld = normalizedOld.replace(/\s+/g, ' ').trim();
  const cleanNew = normalizedNew.replace(/\s+/g, ' ').trim();
  
  // Exact match after normalization
  if (cleanOld === cleanNew) return true;
  
  // Fuzzy match: allow small differences (e.g., added type annotation)
  const similarity = calculateSimilarity(cleanOld, cleanNew);
  return similarity > 0.8;
}

function calculateSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  
  // Simple Jaccard similarity on character bigrams
  const bigramsA = new Set<string>();
  const bigramsB = new Set<string>();
  
  for (let i = 0; i < a.length - 1; i++) {
    bigramsA.add(a.substring(i, i + 2));
  }
  for (let i = 0; i < b.length - 1; i++) {
    bigramsB.add(b.substring(i, i + 2));
  }
  
  let intersection = 0;
  for (const bg of bigramsA) {
    if (bigramsB.has(bg)) intersection++;
  }
  
  const union = bigramsA.size + bigramsB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function pathToModule(filePath: string, language: 'python'): string {
  // Convert file path to Python module notation
  // src/utils/helpers.py -> src.utils.helpers
  return filePath
    .replace(/\.py$/, '')
    .replace(/\//g, '.')
    .replace(/^\.+/, '');
}

function pathToImport(filePath: string): string {
  // Convert file path to JS import path
  // src/utils/helpers.ts -> ./src/utils/helpers
  const withoutExt = filePath.replace(/\.(ts|tsx|js|jsx|mjs|cjs)$/, '');
  return withoutExt.startsWith('.') ? withoutExt : './' + withoutExt;
}

// =============================================================================
// Exports
// =============================================================================

export {
  extractJavaScriptChanges,
  extractPythonChanges,
  extractLines,
  isTestFile,
};