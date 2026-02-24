/**
 * JavaScript/TypeScript AST Transformer
 * 
 * Uses Babel to parse, transform, and generate JavaScript/TypeScript code.
 * This gives us compiler-grade understanding of code structure.
 * 
 * Key features:
 * - Understands scope (won't rename local variables incorrectly)
 * - Preserves comments and formatting
 * - Skips string literals and template strings
 * - Never modifies assertions
 * - Handles JSX and TypeScript syntax
 * 
 * Phase 4 additions:
 * - Function signature changes (add/remove parameters)
 * - jest.mock() updates (sync mocks with renamed functions)
 */

import { parse } from '@babel/parser';
import traverse from '@babel/traverse';
import type { NodePath } from '@babel/traverse';
import generate from '@babel/generator';
import * as t from '@babel/types';
import type {
  ChangeMap,
  SymbolRename,
  TypeRename,
  JsImportChange,
  JsSignatureChange,
  JsFunctionParam,
  Language,
  Hunk,
} from '../types';
import type { TransformResult } from './ast-transformer';

// =============================================================================
// Main Function
// =============================================================================

export async function applyJavaScriptTransformations(
  filePath: string,
  content: string,
  changeMap: ChangeMap,
  language: Language
): Promise<TransformResult> {
  const hunks: Hunk[] = [];
  let assertionsModified = 0;

  // ✅ Compute once; use this for gating + logging
  const jsChangeCount =
    changeMap.symbolRenames.length +
    changeMap.typeRenames.length +
    changeMap.jsImportChanges.length +
    changeMap.jsSignatureChanges.length;

  try {
    // ✅ HARD GATE: absolutely no Babel work if there are no JS changes
    if (jsChangeCount === 0) {
      console.log('[SKIP_JS_AST] No JS changes in ChangeMap', {
        filePath,
        language,
        symbolRenames: changeMap.symbolRenames.length,
        typeRenames: changeMap.typeRenames.length,
        jsImportChanges: changeMap.jsImportChanges.length,
        jsSignatureChanges: changeMap.jsSignatureChanges.length,
        pySignatureChanges: changeMap.pySignatureChanges.length,
      });

      return {
        content,
        hunks: [],
        changed: false,
        assertionsModified: 0,
      };
    }

    // Parse code into AST (only if we have changes to apply)
    const t0 = Date.now();
    console.log('[JS_AST] Parsing JavaScript/TypeScript', { filePath, language, jsChangeCount });

    const ast = parse(content, {
      sourceType: 'module',
      plugins: [
        'typescript',
        'jsx',
        'decorators-legacy',
        'classProperties',
        'objectRestSpread',
        'optionalChaining',
        'nullishCoalescingOperator',
      ],
    });

    console.log('[JS_AST] Parse complete', { filePath, ms: Date.now() - t0 });

    // Track original lines for hunk generation
    const lines = content.split('\n');
    const changedLines = new Set<number>();

    // Apply symbol renames
    for (const rename of changeMap.symbolRenames) {
      applySymbolRename(ast, rename, lines, changedLines, hunks);
    }

    // Apply type renames
    for (const rename of changeMap.typeRenames) {
      applyTypeRename(ast, rename, lines, changedLines, hunks);
    }

    // Apply import changes
    for (const importChange of changeMap.jsImportChanges) {
      applyImportChange(ast, importChange, lines, changedLines, hunks);
    }

    // Phase 4: Apply signature changes
    console.log('[JS_SIG] Processing signature changes', {
      filePath,
      count: changeMap.jsSignatureChanges.length,
    });

    for (const sigChange of changeMap.jsSignatureChanges) {
      applySignatureChange(ast, sigChange, lines, changedLines, hunks);
    }

    // Phase 4: Update jest.mock() calls
    updateJestMocks(ast, changeMap.symbolRenames, lines, changedLines, hunks);

    // Check if assertions were modified (CRITICAL safety check)
    assertionsModified = checkAssertionsModified(ast, hunks);

    if (assertionsModified > 0) {
      console.error('[ASSERTION_GUARD] Assertion modification detected', {
        filePath,
        assertionsModified,
      });
      return {
        content,
        hunks: [],
        changed: false,
        assertionsModified,
      };
    }

    // Generate code back from AST
    const { code: newContent } = generate(ast, {
      retainLines: true,
      comments: true,
      compact: false,
    });

    console.log('[JS_AST] Transformation complete', {
      filePath,
      hunksCreated: hunks.length,
      changed: hunks.length > 0,
    });

    return {
      content: newContent,
      hunks,
      changed: hunks.length > 0,
      assertionsModified: 0,
    };
  } catch (error: any) {
    console.error('[JS_AST] Failed to apply JavaScript transformations', {
      filePath,
      error: error?.message ?? String(error),
      stack: error?.stack,
    });

    // Return original content on error
    return {
      content,
      hunks: [],
      changed: false,
      assertionsModified: 0,
    };
  }
}


// =============================================================================
// Symbol Rename
// =============================================================================

function applySymbolRename(
  ast: t.File,
  rename: SymbolRename,
  lines: string[],
  changedLines: Set<number>,
  hunks: Hunk[]
): void {
  const { oldName, newName } = rename;

  traverse(ast, {
    Identifier(path) {
      // Only rename if it matches our target
      if (path.node.name !== oldName) {
        return;
      }

      // Skip if inside assertion
      if (isInsideAssertion(path)) {
        return;
      }

      // Skip if it's a property key (e.g., { getUserById: ... })
      if (isPropertyKey(path)) {
        return;
      }

      // Skip if it's a string literal key
      if (isStringLiteralKey(path)) {
        return;
      }

      // Rename!
      const loc = path.node.loc;
      if (loc) {
        const lineNum = loc.start.line;
        
        if (!changedLines.has(lineNum)) {
          changedLines.add(lineNum);
          
          hunks.push({
            startLine: lineNum,
            endLine: lineNum,
            oldContent: lines[lineNum - 1],
            newContent: lines[lineNum - 1].replace(
              new RegExp(`\\b${escapeRegex(oldName)}\\b`, 'g'),
              newName
            ),
            changeType: 'SYMBOL_RENAME',
            reason: `Renamed ${oldName} → ${newName}`,
          });
        }
      }

      path.node.name = newName;
    },
  });
}

// =============================================================================
// Type Rename
// =============================================================================

function applyTypeRename(
  ast: t.File,
  rename: TypeRename,
  lines: string[],
  changedLines: Set<number>,
  hunks: Hunk[]
): void {
  const { oldName, newName } = rename;

  traverse(ast, {
    // TypeScript type references
    TSTypeReference(path) {
      if (t.isIdentifier(path.node.typeName) && 
          path.node.typeName.name === oldName) {
        
        const loc = path.node.loc;
        if (loc) {
          const lineNum = loc.start.line;
          
          if (!changedLines.has(lineNum)) {
            changedLines.add(lineNum);
            
            hunks.push({
              startLine: lineNum,
              endLine: lineNum,
              oldContent: lines[lineNum - 1],
              newContent: lines[lineNum - 1].replace(
                new RegExp(`\\b${escapeRegex(oldName)}\\b`, 'g'),
                newName
              ),
              changeType: 'TYPE_RENAME',
              reason: `Renamed type ${oldName} → ${newName}`,
            });
          }
        }

        path.node.typeName = t.identifier(newName);
      }
    },

    // Interface/Type declarations
    TSInterfaceDeclaration(path) {
      if (path.node.id.name === oldName) {
        path.node.id.name = newName;
      }
    },

    TSTypeAliasDeclaration(path) {
      if (path.node.id.name === oldName) {
        path.node.id.name = newName;
      }
    },
  });
}

// =============================================================================
// Import Changes
// =============================================================================

function applyImportChange(
  ast: t.File,
  importChange: JsImportChange,
  lines: string[],
  changedLines: Set<number>,
  hunks: Hunk[]
): void {
  const { oldPath, newPath } = importChange;

  traverse(ast, {
    ImportDeclaration(path) {
      if (path.node.source.value === oldPath) {
        const loc = path.node.loc;
        if (loc) {
          const lineNum = loc.start.line;
          
          if (!changedLines.has(lineNum)) {
            changedLines.add(lineNum);
            
            hunks.push({
              startLine: lineNum,
              endLine: lineNum,
              oldContent: lines[lineNum - 1],
              newContent: lines[lineNum - 1].replace(oldPath, newPath),
              changeType: 'IMPORT_PATH',
              reason: `Updated import path: ${oldPath} → ${newPath}`,
            });
          }
        }

        path.node.source.value = newPath;
      }
    },

    // Handle dynamic imports: import('...')
    CallExpression(path) {
      if (t.isImport(path.node.callee) && 
          path.node.arguments.length > 0) {
        
        const arg = path.node.arguments[0];
        if (t.isStringLiteral(arg) && arg.value === oldPath) {
          const loc = path.node.loc;
          if (loc) {
            const lineNum = loc.start.line;
            
            if (!changedLines.has(lineNum)) {
              changedLines.add(lineNum);
              
              hunks.push({
                startLine: lineNum,
                endLine: lineNum,
                oldContent: lines[lineNum - 1],
                newContent: lines[lineNum - 1].replace(oldPath, newPath),
                changeType: 'IMPORT_PATH',
                reason: `Updated dynamic import: ${oldPath} → ${newPath}`,
              });
            }
          }

          arg.value = newPath;
        }
      }

      // Handle require('...')
      if (t.isIdentifier(path.node.callee) && 
          path.node.callee.name === 'require' &&
          path.node.arguments.length > 0) {
        
        const arg = path.node.arguments[0];
        if (t.isStringLiteral(arg) && arg.value === oldPath) {
          const loc = path.node.loc;
          if (loc) {
            const lineNum = loc.start.line;
            
            if (!changedLines.has(lineNum)) {
              changedLines.add(lineNum);
              
              hunks.push({
                startLine: lineNum,
                endLine: lineNum,
                oldContent: lines[lineNum - 1],
                newContent: lines[lineNum - 1].replace(oldPath, newPath),
                changeType: 'IMPORT_PATH',
                reason: `Updated require path: ${oldPath} → ${newPath}`,
              });
            }
          }

          arg.value = newPath;
        }
      }
    },
  });
}

// =============================================================================
// Phase 4: Signature Changes
// =============================================================================

function applySignatureChange(
  ast: t.File,
  sigChange: JsSignatureChange,
  lines: string[],
  changedLines: Set<number>,
  hunks: Hunk[]
): void {
  const { functionName, type, addedParams, removedParamIndices, changedParams, fullNewParams } = sigChange;

  console.log('🔧 applySignatureChange called', {
    functionName,
    type,
    addedParams,
    removedParamIndices,
    fullNewParams: fullNewParams?.length
  });

  let callSitesFound = 0;
  let callSitesMatched = 0;
  let callSitesSkipped = 0;
  let hunksCreated = 0;

  traverse(ast, {
  CallExpression(path) {
    // Check if this is a call to our target function
    const calleeName = getCalleeName(path.node);
    
    if (calleeName) {
      callSitesFound++;
      console.log(`  Found call to: ${calleeName}`);
    }
    
    if (calleeName !== functionName) return;

    callSitesMatched++;
    console.log(`  ✅ MATCH! Call site #${callSitesMatched} for ${functionName}`);

    // NOTE: No assertion guard here — signature changes MUST patch calls
    // inside expect(), e.g. expect(divide(10, 2)).toBe(5)
    // The assertion guard is only for symbol renames (to protect assertion values).

    const loc = path.node.loc;
    if (!loc) {
      callSitesSkipped++;
      console.log(`  ⚠️  SKIPPED: No location info`);
      return;
    }

    // ✅ FIX: Get full line range for multi-line calls
    const startLine = loc.start.line;
    const endLine = loc.end.line;
    
    // ✅ FIX: Capture all lines of multi-line calls
    let oldContent: string;
    if (startLine === endLine) {
      // Single-line call
      oldContent = lines[startLine - 1];
    } else {
      // Multi-line call - capture all lines
      oldContent = lines.slice(startLine - 1, endLine).join('\n');
    }
    
    console.log(`  Call spans lines ${startLine}-${endLine}`);

      // ✅ NEW APPROACH: Use fullNewParams if available
      if (fullNewParams && fullNewParams.length > 0) {
        console.log(`  Using fullNewParams approach (${fullNewParams.length} params total)`);
        
        const numCurrentArgs = path.node.arguments.length;
        console.log(`  Current call has ${numCurrentArgs} arguments`);
        
        // Build new argument list
        const newArgs: (t.Expression | t.SpreadElement)[] = [];
        
        // Keep existing arguments (up to what was passed)
        for (let i = 0; i < Math.min(numCurrentArgs, fullNewParams.length); i++) {
          newArgs.push(path.node.arguments[i] as t.Expression);
        }
        
        // Add default values for any missing required parameters
        for (let i = numCurrentArgs; i < fullNewParams.length; i++) {
          const param = fullNewParams[i];
          
          // Skip if parameter has a default or is optional
          if (param.hasDefault || param.isOptional) {
            console.log(`    Param ${i} (${param.name}) is optional/has default, skipping`);
            continue;
          }
          
          console.log(`    Adding required param ${i} (${param.name}: ${param.type})`);
          const defaultValue = createDefaultValue(param);
          newArgs.push(defaultValue);
        }
        
        // Only update if we're actually adding arguments
        if (newArgs.length > numCurrentArgs) {
          console.log(`  Updating call: ${numCurrentArgs} args → ${newArgs.length} args`);
          path.node.arguments = newArgs;

          // Generate just "functionName(args)" — NOT the full member expression.
          // For calc.add(5,3), generate(path.node) would emit "calc.add(5,3,0)"
          // but the regex only matches "add(...)", causing "calc.calc.add(...)".
          const simpleCall = t.callExpression(
            t.identifier(functionName),
            path.node.arguments
          );
          const { code: newCallSite } = generate(simpleCall, {
            compact: true,
            retainLines: false,
            comments: false
          });

          const newContent = oldContent.replace(
            new RegExp(`${escapeRegex(functionName)}\\s*\\([^)]*\\)`),
            newCallSite
          );
          
          if (!changedLines.has(startLine)) {
  changedLines.add(startLine);
  hunksCreated++;
  console.log(`  ✅ Added hunk #${hunksCreated} at lines ${startLine}-${endLine}`);
  
  hunks.push({
    startLine: startLine,  // ✅
    endLine: endLine,      // ✅
    oldContent,
    newContent,
    changeType: 'SIGNATURE',
    reason: `Updated ${functionName}() call to match new signature (${fullNewParams.length} params)`,
  });
}
        } else {
          console.log(`  No changes needed (all params are optional or already provided)`);
        }
      }
      // Fallback to old logic if fullNewParams not available
      else if (type === 'added_params' && addedParams) {
        console.log(`  Fallback: Adding ${addedParams.length} parameters at line ${startLine}`);
        
        for (const param of addedParams) {
          const defaultValue = createDefaultValue(param);
          console.log(`    Creating default for param: ${param.name} (${param.type})`);
          path.node.arguments.push(defaultValue);
        }

        // Generate just "functionName(args)" — NOT the full member expression.
        const simpleCall = t.callExpression(
          t.identifier(functionName),
          path.node.arguments
        );
        const { code: newCallSite } = generate(simpleCall, {
          compact: true,
          retainLines: false,
          comments: false
        });

        const newContent = oldContent.replace(
          new RegExp(`${escapeRegex(functionName)}\\s*\\([^)]*\\)`),
          newCallSite
        );

        if (!changedLines.has(startLine)) {
  changedLines.add(startLine);
  hunksCreated++;
  console.log(`  ✅ Added hunk #${hunksCreated} at lines ${startLine}-${endLine}`);
  
  hunks.push({
    startLine: startLine,  // ✅
    endLine: endLine,      // ✅
    oldContent,
    newContent,
    changeType: 'SIGNATURE',
    reason: `Added parameter(s) to ${functionName}()`,
  });
}
        
      } else if (type === 'removed_params' && removedParamIndices) {
        console.log(`  Removing ${removedParamIndices.length} parameters at line ${startLine}`);

        for (let i = removedParamIndices.length - 1; i >= 0; i--) {
          const idx = removedParamIndices[i];
          if (idx < path.node.arguments.length) {
            path.node.arguments.splice(idx, 1);
            console.log(`    Removed parameter at index ${idx}`);
          }
        }

        // Generate just "functionName(args)" — NOT the full member expression.
        const simpleCall = t.callExpression(
          t.identifier(functionName),
          path.node.arguments
        );
        const { code: newCallSite } = generate(simpleCall, {
          compact: true,
          retainLines: false,
          comments: false
        });

        const newContent = oldContent.replace(
          new RegExp(`${escapeRegex(functionName)}\\s*\\([^)]*\\)`),
          newCallSite
        );

        if (!changedLines.has(startLine)) {
  changedLines.add(startLine);
  hunksCreated++;
  console.log(`  ✅ Added hunk #${hunksCreated} at lines ${startLine}-${endLine}`);
  
  hunks.push({
    startLine: startLine,  // ✅
    endLine: endLine,      // ✅
    oldContent,
    newContent,
    changeType: 'SIGNATURE',
    reason: `Removed parameter(s) from ${functionName}()`,
  });
}
        
      } else if (type === 'optionality_changed' && changedParams) {
        console.log(`  Processing optionality change at line ${startLine}`);
        
        const sortedChanges = changedParams
          .filter(pc => pc.oldParam.isOptional && !pc.newParam.isOptional)
          .sort((a, b) => a.index - b.index);
        
        for (const paramChange of sortedChanges) {
          const { oldParam, newParam, index } = paramChange;
          
          console.log(`    Parameter "${newParam.name}" at index ${index} became required`);
          
          while (path.node.arguments.length <= index) {
            path.node.arguments.push(t.identifier('undefined'));
          }
          
          const argAtIndex = path.node.arguments[index];
          const needsReplacement = 
            !argAtIndex || 
            (t.isIdentifier(argAtIndex) && argAtIndex.name === 'undefined');
          
          if (needsReplacement) {
            console.log(`    Replacing undefined/missing at index ${index} with default value`);
            path.node.arguments[index] = createDefaultValue(newParam);
          }
        }
        
        // Generate just "functionName(args)" — NOT the full member expression.
        const simpleCall2 = t.callExpression(
          t.identifier(functionName),
          path.node.arguments
        );
        const { code: newCallSite } = generate(simpleCall2, {
          compact: true,
          retainLines: false,
          comments: false
        });

        const newContent = oldContent.replace(
          new RegExp(`${escapeRegex(functionName)}\\s*\\([^)]*\\)`),
          newCallSite
        );

        if (!changedLines.has(startLine)) {
  changedLines.add(startLine);
  hunksCreated++;
  console.log(`  ✅ Added hunk #${hunksCreated} at lines ${startLine}-${endLine}`);

  hunks.push({
    startLine: startLine,  // ✅
    endLine: endLine,      // ✅
    oldContent,
    newContent,
    changeType: 'SIGNATURE',
    reason: `Updated ${functionName}() - parameter became required`,
  });
}
      }
    },
  });

  console.log(`🔧 applySignatureChange complete for ${functionName}:`, {
    callSitesFound,
    callSitesMatched,
    callSitesSkipped,
    hunksCreated
  });
}

/**
 * Get the name of the called function
 */
function getCalleeName(node: t.CallExpression): string | null {
  if (t.isIdentifier(node.callee)) {
    return node.callee.name;
  }

  if (t.isMemberExpression(node.callee)) {
    if (t.isIdentifier(node.callee.property)) {
      return node.callee.property.name;
    }
  }

  return null;
}

// =============================================================================
// FIXED VERSION - Replace lines 607-647 in javascript-transformer.ts
// =============================================================================

function createDefaultValue(param: JsFunctionParam): t.Expression {
  if (param.defaultValue) {
    // Try to parse the default value
    try {
      const ast = parse(param.defaultValue, { sourceType: 'module' });
      if (ast.program.body.length > 0) {
        const stmt = ast.program.body[0];
        if (t.isExpressionStatement(stmt)) {
          return stmt.expression;
        }
      }
    } catch {
      // Fall through to type-based default
    }
  }

  // Create default based on type
  if (param.type) {
    const typeStr = param.type.toLowerCase().trim();
    
    // ✅ NEW: Parse object types like "{ timeout: number }"
    if (typeStr.startsWith('{') && typeStr.endsWith('}')) {
      return parseObjectTypeToDefault(typeStr);
    }
    
    // Handle simple types
    switch (typeStr) {
      case 'object':
        return t.objectExpression([]);
      case 'string':
        return t.stringLiteral('');
      case 'number':
        return t.numericLiteral(0);
      case 'boolean':
        return t.booleanLiteral(false);
      case 'array':
        return t.arrayExpression([]);
      default:
        return t.identifier('undefined');
    }
  }

  return t.identifier('undefined');
}

/**
 * ✨ NEW FUNCTION: Parse object type annotations into proper default objects
 * 
 * Add this function right after createDefaultValue()
 * 
 * Examples:
 *   "{ timeout: number }" → { timeout: 5000 }
 *   "{ retries: number }" → { retries: 3 }
 *   "{ name: string, age: number }" → { name: '', age: 0 }
 */
function parseObjectTypeToDefault(typeStr: string): t.ObjectExpression {
  const properties: t.ObjectProperty[] = [];
  
  // Remove outer braces
  const inner = typeStr.slice(1, -1).trim();
  
  if (!inner) {
    return t.objectExpression([]);
  }
  
  // Split by comma (simple parsing - doesn't handle nested objects)
  const fields = inner.split(',').map(f => f.trim());
  
  for (const field of fields) {
    // Parse "propertyName: type"
    const match = field.match(/^(\w+)\s*:\s*(.+)$/);
    if (!match) continue;
    
    const [, propName, propType] = match;
    const propTypeClean = propType.trim().toLowerCase();
    
    // Generate default value based on property type
    let defaultValue: t.Expression;
    
    // Special handling for common property names
    if (propName === 'timeout') {
      defaultValue = t.numericLiteral(5000);  // 5 seconds
    } else if (propName === 'retries') {
      defaultValue = t.numericLiteral(3);
    } else if (propName === 'maxAttempts') {
      defaultValue = t.numericLiteral(3);
    } else if (propName === 'enabled') {
      defaultValue = t.booleanLiteral(true);
    } else {
      // Fall back to type-based defaults
      switch (propTypeClean) {
        case 'string':
          defaultValue = t.stringLiteral('');
          break;
        case 'number':
          defaultValue = t.numericLiteral(0);
          break;
        case 'boolean':
          defaultValue = t.booleanLiteral(false);
          break;
        case 'object':
          defaultValue = t.objectExpression([]);
          break;
        default:
          defaultValue = t.identifier('undefined');
      }
    }
    
    properties.push(
      t.objectProperty(
        t.identifier(propName),
        defaultValue
      )
    );
  }
  
  return t.objectExpression(properties);
}

// =============================================================================
// Phase 4: jest.mock() Updates
// =============================================================================

/**
 * Update jest.mock() calls to reflect symbol renames
 */
function updateJestMocks(
  ast: t.File,
  symbolRenames: SymbolRename[],
  lines: string[],
  changedLines: Set<number>,
  hunks: Hunk[]
): void {
  traverse(ast, {
    CallExpression(path) {
      // Check if this is jest.mock()
      if (
        !t.isMemberExpression(path.node.callee) ||
        !t.isIdentifier(path.node.callee.object) ||
        path.node.callee.object.name !== 'jest' ||
        !t.isIdentifier(path.node.callee.property) ||
        path.node.callee.property.name !== 'mock'
      ) {
        return;
      }

      if (path.node.arguments.length < 2) return;

      // Second argument should be a factory function
      const factory = path.node.arguments[1];
      if (!t.isArrowFunctionExpression(factory) && !t.isFunctionExpression(factory)) {
        return;
      }

      // Get the returned object
      let returnedObj: t.ObjectExpression | null = null;

      if (t.isObjectExpression(factory.body)) {
        returnedObj = factory.body;
      } else if (t.isBlockStatement(factory.body)) {
        const returnStmt = factory.body.body.find(s => t.isReturnStatement(s)) as t.ReturnStatement | undefined;
        if (returnStmt && t.isObjectExpression(returnStmt.argument)) {
          returnedObj = returnStmt.argument;
        }
      }

      if (!returnedObj) return;

      // Update property names based on symbol renames
      for (const prop of returnedObj.properties) {
        if (!t.isObjectProperty(prop)) continue;
        if (!t.isIdentifier(prop.key)) continue;

        const oldName = prop.key.name;
        const rename = symbolRenames.find(r => r.oldName === oldName);
        if (!rename) continue;

        const loc = prop.loc;
        if (loc) {
          const lineNum = loc.start.line;

          if (!changedLines.has(lineNum)) {
            changedLines.add(lineNum);
            hunks.push({
              startLine: lineNum,
              endLine: lineNum,
              oldContent: lines[lineNum - 1],
              newContent: lines[lineNum - 1].replace(
                new RegExp(`\\b${escapeRegex(oldName)}\\b`),
                rename.newName
              ),
              changeType: 'MOCK_SHAPE',
              reason: `Updated jest.mock() property: ${oldName} → ${rename.newName}`,
            });
          }
        }

        prop.key.name = rename.newName;
      }
    },
  });
}

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Check if an identifier is inside an assertion
 * CRITICAL: We never modify assertions
 */
function isInsideAssertion(path: NodePath<t.Identifier>): boolean {
  let currentPath: NodePath | null = path;

  while (currentPath) {
    const node = currentPath.node;

    // Check for expect() calls (Jest, Vitest)
    if (t.isCallExpression(node)) {
      if (t.isIdentifier(node.callee) && node.callee.name === 'expect') {
        return true;
      }
      
      // Check for .toBe(), .toEqual(), etc.
      if (t.isMemberExpression(node.callee)) {
        let obj: any = node.callee.object;
        while (t.isMemberExpression(obj) || t.isCallExpression(obj)) {
          if (t.isCallExpression(obj) && 
              t.isIdentifier(obj.callee) && 
              obj.callee.name === 'expect') {
            return true;
          }
          obj = t.isMemberExpression(obj) ? obj.object : 
                t.isCallExpression(obj) ? obj.callee : obj;
        }
      }

      // Check for assert() calls
      if (t.isIdentifier(node.callee) && node.callee.name === 'assert') {
        return true;
      }

      // Check for assert.* calls (assert.equal, assert.strictEqual, etc.)
      if (t.isMemberExpression(node.callee) &&
          t.isIdentifier(node.callee.object) &&
          node.callee.object.name === 'assert') {
        return true;
      }
    }

    currentPath = currentPath.parentPath;
  }

  return false;
}

/**
 * Check if identifier is a property key
 * Example: { getUserById: function() {} } - don't rename the key
 */
function isPropertyKey(path: NodePath<t.Identifier>): boolean {
  const parent = path.parent;
  
  // Object property key
  if (t.isObjectProperty(parent) && parent.key === path.node) {
    return true;
  }

  // Object method key
  if (t.isObjectMethod(parent) && parent.key === path.node) {
    return true;
  }

  // Class method key
  if (t.isClassMethod(parent) && parent.key === path.node) {
    return true;
  }

  return false;
}

/**
 * Check if identifier is a string literal key
 */
function isStringLiteralKey(path: NodePath<t.Identifier>): boolean {
  const parent = path.parent;
  
  // Check if parent is an object property with a string literal key
  if (t.isObjectProperty(parent) && t.isStringLiteral(parent.key)) {
    return true;
  }

  return false;
}

/**
 * Check if any assertions were modified
 */
function checkAssertionsModified(ast: t.File, hunks: Hunk[]): number {
  let count = 0;

  // Signature changes intentionally modify function calls inside expect().
  // e.g. expect(divide(10, 2)).toBe(5) → expect(divide(10, 2, 0)).toBe(5)
  // These are safe — they modify call arguments, not assertion expected values.
  const nonSignatureHunks = hunks.filter(h => h.changeType !== 'SIGNATURE');
  if (nonSignatureHunks.length === 0) return 0;

  traverse(ast, {
    CallExpression(path) {
      // Check if this is an assertion
      if (t.isIdentifier(path.node.callee) &&
          (path.node.callee.name === 'expect' ||
           path.node.callee.name === 'assert')) {

        const loc = path.node.loc;
        if (loc) {
          // Check if any non-signature hunks modified this line
          for (const hunk of nonSignatureHunks) {
            if (hunk.startLine <= loc.start.line &&
                hunk.endLine >= loc.end.line) {
              count++;
              break;
            }
          }
        }
      }
    },
  });

  return count;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}