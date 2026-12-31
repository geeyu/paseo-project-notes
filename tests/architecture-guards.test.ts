import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "..");

const EXCLUDED_DIRS = new Set(["generated", "node_modules", "dist", "build", ".git"]);

function collectTsFiles(subDir: string): string[] {
  const root = path.join(REPO_ROOT, subDir);
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) continue;
        walk(full);
      } else if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out.sort();
}

function toPosixRel(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join("/");
}

const parsedCache = new Map<string, { sourceFile: ts.SourceFile; text: string }>();

function parseSource(absPath: string): { sourceFile: ts.SourceFile; text: string } {
  const cached = parsedCache.get(absPath);
  if (cached) return cached;
  const text = readFileSync(absPath, "utf8");
  const scriptKind = absPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(absPath, text, ts.ScriptTarget.Latest, true, scriptKind);
  const entry = { sourceFile, text };
  parsedCache.set(absPath, entry);
  return entry;
}

function lineNumberOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

interface ModuleEdge {
  specifier: string;
  resolvedRel: string | null;
  isRuntime: boolean;
  line: number;
}

function resolveRelativeModule(fromAbs: string, specifier: string, knownFiles: ReadonlySet<string>): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromAbs), specifier);
  const stripped = base.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    const rel = toPosixRel(candidate);
    if (knownFiles.has(rel)) return rel;
  }
  return null;
}

function extractModuleEdges(absPath: string, knownFiles: ReadonlySet<string>): ModuleEdge[] {
  const { sourceFile } = parseSource(absPath);
  const edges: ModuleEdge[] = [];

  const pushEdge = (specifier: string, isRuntime: boolean, node: ts.Node) => {
    edges.push({
      specifier,
      resolvedRel: resolveRelativeModule(absPath, specifier, knownFiles),
      isRuntime,
      line: lineNumberOf(sourceFile, node.getStart(sourceFile)),
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      let isRuntime = true;
      if (clause?.isTypeOnly) {
        isRuntime = false;
      } else if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        const elems = clause.namedBindings.elements;
        if (elems.length > 0 && elems.every(elem => elem.isTypeOnly)) {
          isRuntime = false;
        }
      }
      pushEdge(node.moduleSpecifier.text, isRuntime, node);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      let isRuntime = !node.isTypeOnly;
      if (isRuntime && node.exportClause && ts.isNamedExports(node.exportClause)) {
        const elems = node.exportClause.elements;
        if (elems.length > 0 && elems.every(elem => elem.isTypeOnly)) {
          isRuntime = false;
        }
      }
      pushEdge(node.moduleSpecifier.text, isRuntime, node);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0]!)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        pushEdge(node.arguments[0]!.text, true, node);
      } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        pushEdge(node.arguments[0]!.text, true, node);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return edges;
}

/** Tarjan's strongly connected components algorithm; returns all cycles (SCC size > 1 or self-loop). */
function findCircularSccs(adjacency: ReadonlyMap<string, readonly string[]>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const sccs: string[][] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adjacency.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1 || (comp.length === 1 && (adjacency.get(v) ?? []).includes(v))) {
        sccs.push(comp.sort());
      }
    }
  };

  for (const node of [...adjacency.keys()].sort()) {
    if (!indices.has(node)) strongConnect(node);
  }
  return sccs;
}

/**
 * Walks executable AST tokens (identifiers & string/template literals) so Guard 2 never produces
 * false positives from comments, JSDoc blocks, or template-expression scanner desynchronization.
 */
function scanAstLiteralsAndIdentifiers(
  absPath: string,
  matchText: (text: string) => string | null,
): Array<{ line: number; detail: string; rawText: string }> {
  const { sourceFile } = parseSource(absPath);
  const hits: Array<{ line: number; detail: string; rawText: string }> = [];

  const visit = (node: ts.Node): void => {
    let raw: string | null = null;
    if (ts.isIdentifier(node)) {
      raw = node.text;
    } else if (
      ts.isStringLiteral(node)
      || ts.isNoSubstitutionTemplateLiteral(node)
      || ts.isTemplateHead(node)
      || ts.isTemplateMiddle(node)
      || ts.isTemplateTail(node)
    ) {
      raw = node.text;
    }
    if (raw !== null) {
      const matched = matchText(raw);
      if (matched) {
        hits.push({
          line: lineNumberOf(sourceFile, node.getStart(sourceFile)),
          detail: matched,
          rawText: raw,
        });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return hits;
}

const SHARED_FILES = collectTsFiles("shared");
const CLIENT_FILES = collectTsFiles("client");
const SERVER_FILES = collectTsFiles("server");
const ALL_FILES = [...SHARED_FILES, ...CLIENT_FILES, ...SERVER_FILES];
const KNOWN_FILE_SET = new Set(ALL_FILES.map(toPosixRel));

describe("Architecture Hard-Law Automated Guards", { timeout: 20_000 }, () => {
  it("Guard 1a (Layer Boundaries): shared/ never imports server|client; client/ never imports server|node:*; server/ never imports client|react|react-native", () => {
    const violations: string[] = [];

    for (const absPath of ALL_FILES) {
      const rel = toPosixRel(absPath);
      const edges = extractModuleEdges(absPath, KNOWN_FILE_SET);
      for (const edge of edges) {
        if (rel.startsWith("shared/")) {
          if (edge.resolvedRel && (edge.resolvedRel.startsWith("server/") || edge.resolvedRel.startsWith("client/"))) {
            violations.push(`${rel}:${edge.line} imports forbidden layer "${edge.resolvedRel}"`);
          }
        } else if (rel.startsWith("client/")) {
          if (edge.resolvedRel && edge.resolvedRel.startsWith("server/")) {
            violations.push(`${rel}:${edge.line} imports server module "${edge.resolvedRel}"`);
          }
          if (edge.specifier.startsWith("node:")) {
            violations.push(`${rel}:${edge.line} imports Node builtin "${edge.specifier}"`);
          }
        } else if (rel.startsWith("server/")) {
          if (edge.resolvedRel && edge.resolvedRel.startsWith("client/")) {
            violations.push(`${rel}:${edge.line} imports client module "${edge.resolvedRel}"`);
          }
          if (
            edge.specifier === "react"
            || edge.specifier === "react-native"
            || edge.specifier.startsWith("react/")
            || edge.specifier.startsWith("react-native/")
          ) {
            violations.push(`${rel}:${edge.line} imports UI package "${edge.specifier}"`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("Guard 1b (Acyclicity): zero runtime circular dependency SCCs across shared/, client/, and server/", () => {
    const adjacency = new Map<string, string[]>();
    for (const absPath of ALL_FILES) {
      const rel = toPosixRel(absPath);
      const runtimeTargets = new Set<string>();
      for (const edge of extractModuleEdges(absPath, KNOWN_FILE_SET)) {
        if (edge.isRuntime && edge.resolvedRel) {
          runtimeTargets.add(edge.resolvedRel);
        }
      }
      adjacency.set(rel, [...runtimeTargets].sort());
    }

    const sccs = findCircularSccs(adjacency);
    const formatted = sccs.map(comp => {
      const compSet = new Set(comp);
      const cycleEdges: string[] = [];
      for (const node of comp) {
        for (const target of adjacency.get(node) ?? []) {
          if (compSet.has(target)) cycleEdges.push(`${node} -> ${target}`);
        }
      }
      return `SCC(${comp.length}): [${comp.join(", ")}] | edges: ${cycleEdges.join("; ")}`;
    });

    expect(formatted).toEqual([]);
  });

  it("Guard 1c (Vertical Subdomain Boundaries): client/canvas/* never imports PM/board UI; server/canvas/* never imports board store operations or reconciler", () => {
    const violations: string[] = [];

    const forbiddenClientCanvasPrefixes = [
      "client/board",
      "client/space-cockpit",
      "client/design-gallery",
      "client/chat-footer",
    ];
    const forbiddenClientCanvasExact = new Set(["client/detail.tsx"]);
    // `server/store.ts` currently re-exports pure path/ID helpers (`PLUGIN_ID`, `pluginDataRoot`)
    // used by canvas adapters. Permit only those constant/path bindings and type-only imports from
    // `server/store.ts`, while banning `BoardStore` runtime imports, wildcard/default/dynamic
    // imports of `server/store.ts`, all `server/store/*`, and all `server/reconciler*`.
    const ALLOWED_SERVER_STORE_CONSTANTS = new Set(["PLUGIN_ID", "pluginDataRoot"]);

    for (const absPath of CLIENT_FILES) {
      const rel = toPosixRel(absPath);
      if (!rel.startsWith("client/canvas/")) continue;
      for (const edge of extractModuleEdges(absPath, KNOWN_FILE_SET)) {
        const target = edge.resolvedRel;
        if (!target) continue;
        if (
          forbiddenClientCanvasExact.has(target)
          || forbiddenClientCanvasPrefixes.some(prefix => target.startsWith(prefix))
        ) {
          violations.push(`${rel}:${edge.line} imports forbidden PM/board UI module "${target}"`);
        }
      }
    }

    for (const absPath of SERVER_FILES) {
      const rel = toPosixRel(absPath);
      if (!rel.startsWith("server/canvas/")) continue;
      const { sourceFile } = parseSource(absPath);

      for (const edge of extractModuleEdges(absPath, KNOWN_FILE_SET)) {
        const target = edge.resolvedRel;
        if (!target) continue;
        if (
          target.startsWith("server/store/")
          || target === "server/reconciler.ts"
          || target.startsWith("server/reconciler/")
        ) {
          violations.push(`${rel}:${edge.line} imports forbidden PM/reconciler module "${target}"`);
        }
      }

      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          const resolved = resolveRelativeModule(absPath, node.moduleSpecifier.text, KNOWN_FILE_SET);
          if (resolved === "server/store.ts") {
            const clause = node.importClause;
            if (!clause) {
              violations.push(`${rel}:${lineNumberOf(sourceFile, node.getStart(sourceFile))} side-effect import of "server/store.ts"`);
            } else if (!clause.isTypeOnly) {
              if (clause.name) {
                violations.push(`${rel}:${lineNumberOf(sourceFile, node.getStart(sourceFile))} default import from "server/store.ts"`);
              }
              if (clause.namedBindings) {
                if (ts.isNamespaceImport(clause.namedBindings)) {
                  violations.push(`${rel}:${lineNumberOf(sourceFile, node.getStart(sourceFile))} namespace import from "server/store.ts"`);
                } else {
                  for (const elem of clause.namedBindings.elements) {
                    if (elem.isTypeOnly) continue;
                    const importedName = elem.propertyName?.text ?? elem.name.text;
                    if (!ALLOWED_SERVER_STORE_CONSTANTS.has(importedName)) {
                      violations.push(
                        `${rel}:${lineNumberOf(sourceFile, elem.getStart(sourceFile))} imports forbidden runtime symbol "${importedName}" from "server/store.ts"`,
                      );
                    }
                  }
                }
              }
            }
          }
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          const resolved = resolveRelativeModule(absPath, node.moduleSpecifier.text, KNOWN_FILE_SET);
          if (resolved === "server/store.ts" && !node.isTypeOnly) {
            violations.push(`${rel}:${lineNumberOf(sourceFile, node.getStart(sourceFile))} re-exports runtime symbols from "server/store.ts"`);
          }
        } else if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0]!)) {
          const isDynamicImport =
            node.expression.kind === ts.SyntaxKind.ImportKeyword
            || (ts.isIdentifier(node.expression) && node.expression.text === "require");
          if (isDynamicImport) {
            const resolved = resolveRelativeModule(absPath, node.arguments[0]!.text, KNOWN_FILE_SET);
            if (resolved === "server/store.ts") {
              violations.push(`${rel}:${lineNumberOf(sourceFile, node.getStart(sourceFile))} dynamically imports "server/store.ts"`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }

    expect(violations).toEqual([]);
  });

  it("Guard 2 (Single Source of Truth): zero legacy dual-write/blob references in server/ and client/ code", () => {
    const forbiddenSymbols = [
      "state_documents",
      "state_document_meta",
      "migrated_files",
      "PENDING_PROJECT_ACTION",
      "createThrowingMetadataHost",
      "desktop-workspace-panes",
      "syntheticLinkLaunchId",
      "NotesUiStore",
      "mirrorLedgerToUnifiedDb",
      "design.keys",
    ] as const;

    const violations: string[] = [];
    for (const absPath of [...SERVER_FILES, ...CLIENT_FILES]) {
      const rel = toPosixRel(absPath);
      const rawLines = readFileSync(absPath, "utf8").split("\n");
      const hits = scanAstLiteralsAndIdentifiers(absPath, rawText => {
        for (const symbol of forbiddenSymbols) {
          if (rawText.includes(symbol)) return symbol;
        }
        return null;
      });
      for (const hit of hits) {
        const lineText = rawLines[hit.line - 1]?.trim() ?? "";
        // Intentional v1-refusal safety probe in initSchemaV2 (`SELECT name FROM sqlite_master ... 'state_documents'`).
        if (rel === "server/unified-db.ts" && hit.detail === "state_documents" && hit.rawText.includes("sqlite_master")) {
          continue;
        }
        violations.push(`${rel}:${hit.line} references legacy symbol "${hit.detail}" -> ${lineText}`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("Guard 3 (Hexagonal ACL Integrity): zero raw `as unknown as` Paseo SDK probing in server/ outside server/paseo-host-gateway.ts", () => {
    const violations: string[] = [];

    const exprRootTouchesPaseoOrHost = (expr: ts.Expression): boolean => {
      let cur: ts.Expression = expr;
      while (true) {
        if (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur) || ts.isAwaitExpression(cur)) {
          cur = cur.expression;
          continue;
        }
        if (ts.isPropertyAccessExpression(cur)) {
          if (/^(?:paseo|host)$/i.test(cur.name.text)) return true;
          cur = cur.expression;
          continue;
        }
        if (ts.isCallExpression(cur) || ts.isElementAccessExpression(cur)) {
          cur = cur.expression;
          continue;
        }
        if (ts.isIdentifier(cur)) {
          return /^(?:paseo|host)$/i.test(cur.text);
        }
        return false;
      }
    };

    for (const absPath of SERVER_FILES) {
      const rel = toPosixRel(absPath);
      if (rel === "server/paseo-host-gateway.ts") continue;

      const { sourceFile } = parseSource(absPath);
      const visit = (node: ts.Node): void => {
        if (
          ts.isAsExpression(node)
          && ts.isAsExpression(node.expression)
          && node.expression.type.kind === ts.SyntaxKind.UnknownKeyword
        ) {
          if (exprRootTouchesPaseoOrHost(node.expression.expression)) {
            const line = lineNumberOf(sourceFile, node.getStart(sourceFile));
            const snippet = node.getText(sourceFile).replace(/\s+/g, " ").slice(0, 120);
            violations.push(`${rel}:${line}: ${snippet}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }

    expect(violations).toEqual([]);
  });

  it("Guard 4 (Declarative Esc & KeyScope): zero DOM testid sniffing or synthetic Escape KeyboardEvent dispatch in client/", () => {
    const violations: string[] = [];
    const testIdSniffRe = /querySelector(?:All)?\(\s*['"`][^'"`]*\[data-testid=/;
    const syntheticEscRe = /new\s+KeyboardEvent\(\s*['"]keydown['"]\s*,\s*\{[^}]*\bkey\s*:\s*['"]Escape['"]/;

    for (const absPath of CLIENT_FILES) {
      const rel = toPosixRel(absPath);
      const { sourceFile, text } = parseSource(absPath);
      const lines = text.split("\n");

      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const callText = node.getText(sourceFile).replace(/\s+/g, " ");
          if (testIdSniffRe.test(callText)) {
            const line = lineNumberOf(sourceFile, node.getStart(sourceFile));
            violations.push(`${rel}:${line}: DOM testid sniffing -> ${lines[line - 1]?.trim() ?? callText.slice(0, 100)}`);
          }
        } else if (ts.isNewExpression(node)) {
          const exprText = node.getText(sourceFile).replace(/\s+/g, " ");
          if (syntheticEscRe.test(exprText)) {
            const line = lineNumberOf(sourceFile, node.getStart(sourceFile));
            violations.push(`${rel}:${line}: synthetic Escape dispatch -> ${lines[line - 1]?.trim() ?? exprText.slice(0, 100)}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }

    expect(violations).toEqual([]);
  });

  it("Guard 5a (Paseo RN Cross-Platform Hygiene): zero bare HTML tags or unguarded HTML createElement calls in client/**/*.tsx components", () => {
    const violations: string[] = [];
    const tsxFiles = CLIENT_FILES.filter(f => f.endsWith(".tsx"));
    const WEB_GUARD_HELPERS = new Set(["isWeb", "hasWebDocument", "hasWebWindow", "getWebDocument"]);

    const unwrap = (expr: ts.Expression): ts.Expression => {
      let cur = expr;
      while (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur)) {
        cur = cur.expression;
      }
      return cur;
    };

    const isPlatformOs = (expr: ts.Expression): boolean => {
      const e = unwrap(expr);
      return ts.isPropertyAccessExpression(e)
        && ts.isIdentifier(e.expression)
        && e.expression.text === "Platform"
        && e.name.text === "OS";
    };

    const isWebLiteral = (expr: ts.Expression): boolean => {
      const e = unwrap(expr);
      return ts.isStringLiteral(e) && e.text === "web";
    };

    const isHelperCall = (expr: ts.Expression, names: ReadonlySet<string>): boolean => {
      const e = unwrap(expr);
      if (!ts.isCallExpression(e)) return false;
      if (ts.isIdentifier(e.expression) && names.has(e.expression.text)) return true;
      if (ts.isPropertyAccessExpression(e.expression) && names.has(e.expression.name.text)) return true;
      return false;
    };

    const isPositiveWebGuard = (expr: ts.Expression): boolean => {
      const e = unwrap(expr);
      if (isHelperCall(e, WEB_GUARD_HELPERS)) return true;
      if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) {
        return isNegatedWebGuard(e.operand);
      }
      if (ts.isBinaryExpression(e)) {
        const op = e.operatorToken.kind;
        if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken) {
          return (isPlatformOs(e.left) && isWebLiteral(e.right)) || (isPlatformOs(e.right) && isWebLiteral(e.left));
        }
        if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
          return isPositiveWebGuard(e.left) || isPositiveWebGuard(e.right);
        }
        if (op === ts.SyntaxKind.BarBarToken) {
          return isPositiveWebGuard(e.left) && isPositiveWebGuard(e.right);
        }
      }
      return false;
    };

    const isNegatedWebGuard = (expr: ts.Expression): boolean => {
      const e = unwrap(expr);
      if (isHelperCall(e, new Set(["isNative"]))) return true;
      if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) {
        return isPositiveWebGuard(e.operand);
      }
      if (ts.isBinaryExpression(e)) {
        const op = e.operatorToken.kind;
        if (op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken) {
          return (isPlatformOs(e.left) && isWebLiteral(e.right)) || (isPlatformOs(e.right) && isWebLiteral(e.left));
        }
        if (op === ts.SyntaxKind.BarBarToken) {
          return isNegatedWebGuard(e.left) || isNegatedWebGuard(e.right);
        }
        if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
          return isNegatedWebGuard(e.left) && isNegatedWebGuard(e.right);
        }
      }
      return false;
    };

    const statementAlwaysExits = (stmt: ts.Statement): boolean => {
      if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
      if (ts.isBlock(stmt)) return stmt.statements.some(statementAlwaysExits);
      return false;
    };

    const isInsideWebGuard = (node: ts.Node): boolean => {
      let cur: ts.Node = node;
      let parent = cur.parent;
      while (parent) {
        if (ts.isIfStatement(parent)) {
          if (cur === parent.thenStatement && isPositiveWebGuard(parent.expression)) return true;
          if (cur === parent.elseStatement && isNegatedWebGuard(parent.expression)) return true;
        } else if (ts.isConditionalExpression(parent)) {
          if (cur === parent.whenTrue && isPositiveWebGuard(parent.condition)) return true;
          if (cur === parent.whenFalse && isNegatedWebGuard(parent.condition)) return true;
        } else if (
          ts.isBinaryExpression(parent)
          && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
          && cur === parent.right
          && isPositiveWebGuard(parent.left)
        ) {
          return true;
        } else if (ts.isBlock(parent)) {
          const idx = parent.statements.indexOf(cur as ts.Statement);
          for (let i = 0; i < idx; i++) {
            const prev = parent.statements[i]!;
            if (ts.isIfStatement(prev) && statementAlwaysExits(prev.thenStatement) && isNegatedWebGuard(prev.expression)) {
              return true;
            }
          }
        }
        cur = parent;
        parent = cur.parent;
      }
      return false;
    };

    const isCreateElementCallee = (expr: ts.Expression): boolean => {
      if (ts.isIdentifier(expr) && expr.text === "createElement") return true;
      if (ts.isPropertyAccessExpression(expr) && expr.name.text === "createElement") return true;
      return false;
    };

    for (const absPath of tsxFiles) {
      const rel = toPosixRel(absPath);
      if (rel.startsWith("client/platform/")) continue;

      const { sourceFile } = parseSource(absPath);
      const visit = (node: ts.Node): void => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          const tag = node.tagName.getText(sourceFile);
          if (/^[a-z]/.test(tag)) {
            const line = lineNumberOf(sourceFile, node.getStart(sourceFile));
            violations.push(`${rel}:${line}: bare HTML tag <${tag}>`);
          }
        } else if (
          ts.isCallExpression(node)
          && isCreateElementCallee(node.expression)
          && node.arguments.length >= 1
          && ts.isStringLiteral(node.arguments[0]!)
          && /^[a-z][a-z0-9-]*$/.test(node.arguments[0]!.text)
        ) {
          if (!isInsideWebGuard(node)) {
            const line = lineNumberOf(sourceFile, node.getStart(sourceFile));
            violations.push(`${rel}:${line}: unguarded HTML createElement("${node.arguments[0]!.text}")`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }

    expect(violations).toEqual([]);
  });

  it("Guard 5b (Paseo RN Cross-Platform Hygiene): zero bare document/window/localStorage/navigator globals in client/**/*.tsx outside client/platform/*", () => {
    const violations: string[] = [];
    const BARE_DOM_GLOBALS = new Set(["document", "window", "localStorage", "sessionStorage", "navigator"]);
    const tsxFiles = CLIENT_FILES.filter(f => f.endsWith(".tsx"));

    for (const absPath of tsxFiles) {
      const rel = toPosixRel(absPath);
      if (rel.startsWith("client/platform/")) continue;

      const { sourceFile } = parseSource(absPath);
      const visit = (node: ts.Node): void => {
        if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
          return;
        }
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && BARE_DOM_GLOBALS.has(node.expression.text)) {
          const line = lineNumberOf(sourceFile, node.getStart(sourceFile));
          violations.push(`${rel}:${line}: ${node.getText(sourceFile)}`);
          return;
        }
        if (ts.isIdentifier(node) && BARE_DOM_GLOBALS.has(node.text)) {
          const parent = node.parent;
          const isSafeDeclarationOrKey =
            (ts.isPropertyAccessExpression(parent) && parent.name === node)
            || (ts.isPropertyAssignment(parent) && parent.name === node)
            || (ts.isParameter(parent) && parent.name === node)
            || (ts.isVariableDeclaration(parent) && parent.name === node)
            || (ts.isBindingElement(parent) && (parent.propertyName === node || parent.name === node))
            || (ts.isMethodDeclaration(parent) && parent.name === node)
            || (ts.isJsxAttribute(parent) && parent.name === node)
            || ts.isImportSpecifier(parent)
            || ts.isExportSpecifier(parent);
          if (!isSafeDeclarationOrKey) {
            const line = lineNumberOf(sourceFile, node.getStart(sourceFile));
            violations.push(`${rel}:${line}: ${node.text}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }

    expect(violations).toEqual([]);
  });

  it("Guard 6 (Ubiquitous Language — effectiveItemPoolId): zero `poolId ?? ...projectId` patterns in server/", () => {
    const violations: string[] = [];

    for (const absPath of SERVER_FILES) {
      const rel = toPosixRel(absPath);
      const { sourceFile, text } = parseSource(absPath);
      const lines = text.split("\n");

      const visit = (node: ts.Node): void => {
        if (
          ts.isBinaryExpression(node)
          && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        ) {
          const left = node.left.getText(sourceFile);
          const right = node.right.getText(sourceFile);
          if (/\bpoolId\b/.test(left) && /\bprojectId\b/.test(right)) {
            const line = lineNumberOf(sourceFile, node.getStart(sourceFile));
            violations.push(`${rel}:${line}: ${lines[line - 1]?.trim() ?? node.getText(sourceFile)}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }

    expect(violations).toEqual([]);
  });

  const HOOK_NAME_RE = /^use[A-Z0-9]/;
  const COMPONENT_NAME_RE = /^[A-Z][A-Za-z0-9_$]*$/;
  const REACT_COMPONENT_WRAPPERS = new Set(["memo", "forwardRef"]);
  const MUTABLE_COLLECTION_CTORS = new Set(["Map", "WeakMap", "Set", "WeakSet"]);

  const unwrapExpression = (expr: ts.Expression): ts.Expression => {
    let cur = expr;
    while (
      ts.isParenthesizedExpression(cur)
      || ts.isNonNullExpression(cur)
      || ts.isAsExpression(cur)
      || ts.isSatisfiesExpression(cur)
      || ts.isTypeAssertionExpression(cur)
    ) {
      cur = cur.expression;
    }
    return cur;
  };

  const isNestedScopeBoundary = (node: ts.Node): boolean =>
    ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
    || ts.isConstructorDeclaration(node)
    || ts.isClassDeclaration(node)
    || ts.isClassExpression(node);

  const isComponentOrHookName = (name: string | null): name is string =>
    Boolean(name && (HOOK_NAME_RE.test(name) || COMPONENT_NAME_RE.test(name)));

  const getDirectHookCallName = (node: ts.Node): string | null => {
    if (!ts.isCallExpression(node)) return null;
    const callee = unwrapExpression(node.expression);
    if (ts.isIdentifier(callee) && HOOK_NAME_RE.test(callee.text)) {
      return callee.text;
    }
    if (
      ts.isPropertyAccessExpression(callee)
      && ts.isIdentifier(callee.expression)
      && callee.expression.text === "React"
      && HOOK_NAME_RE.test(callee.name.text)
    ) {
      return `React.${callee.name.text}`;
    }
    return null;
  };

  type ReactCallableNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;

  const getReactCallableName = (fn: ReactCallableNode): string | null => {
    if ((ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name) {
      return isComponentOrHookName(fn.name.text) ? fn.name.text : null;
    }
    let cur: ts.Node = fn;
    let wrappedByReactHelper = false;
    while (cur.parent) {
      const parent = cur.parent;
      if (
        ts.isParenthesizedExpression(parent)
        || ts.isAsExpression(parent)
        || ts.isSatisfiesExpression(parent)
        || ts.isNonNullExpression(parent)
        || ts.isTypeAssertionExpression(parent)
      ) {
        cur = parent;
        continue;
      }
      if (ts.isCallExpression(parent) && parent.arguments[0] === cur) {
        const callee = unwrapExpression(parent.expression);
        const helperName = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            && ts.isIdentifier(callee.expression)
            && callee.expression.text === "React"
            ? callee.name.text
            : null;
        if (helperName && REACT_COMPONENT_WRAPPERS.has(helperName)) {
          wrappedByReactHelper = true;
          cur = parent;
          continue;
        }
      }
      if (ts.isVariableDeclaration(parent) && parent.initializer === cur && ts.isIdentifier(parent.name)) {
        return isComponentOrHookName(parent.name.text) ? parent.name.text : null;
      }
      if (ts.isPropertyAssignment(parent) && parent.initializer === cur && ts.isIdentifier(parent.name)) {
        return isComponentOrHookName(parent.name.text) ? parent.name.text : null;
      }
      break;
    }
    return wrappedByReactHelper ? "<memo/forwardRef>" : null;
  };

  const findFirstOwnEarlyExit = (
    sf: ts.SourceFile,
    stmt: ts.Statement,
  ): { kind: "return" | "throw"; line: number } | null => {
    if (isNestedScopeBoundary(stmt)) return null;
    let found: { kind: "return" | "throw"; line: number } | null = null;
    const visit = (node: ts.Node, allowThrow: boolean): void => {
      if (found !== null) return;
      if (isNestedScopeBoundary(node)) return;
      if (ts.isReturnStatement(node)) {
        found = { kind: "return", line: lineNumberOf(sf, node.getStart(sf)) };
        return;
      }
      if (allowThrow && ts.isThrowStatement(node)) {
        found = { kind: "throw", line: lineNumberOf(sf, node.getStart(sf)) };
        return;
      }
      if (ts.isTryStatement(node)) {
        // A `throw` inside `try { ... } catch { ... }` is caught locally and does not exit the component/hook.
        visit(node.tryBlock, !node.catchClause && allowThrow);
        if (node.catchClause) visit(node.catchClause, allowThrow);
        if (node.finallyBlock) visit(node.finallyBlock, allowThrow);
        return;
      }
      ts.forEachChild(node, child => visit(child, allowThrow));
    };
    visit(stmt, true);
    return found;
  };

  const describeNonReactScope = (node: ts.Node): string => {
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) {
      return node.name.text;
    }
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
      return node.name.text;
    }
    if (node.parent && ts.isVariableDeclaration(node.parent) && node.parent.initializer === node && ts.isIdentifier(node.parent.name)) {
      return node.parent.name.text;
    }
    if (node.parent && ts.isPropertyAssignment(node.parent) && node.parent.initializer === node && ts.isIdentifier(node.parent.name)) {
      return node.parent.name.text;
    }
    return "<callback>";
  };

  const findRulesOfHooksViolations = (sourceFile: ts.SourceFile, rel: string): string[] => {
    const violations: string[] = [];

    const checkCallable = (fn: ReactCallableNode, fnName: string): void => {
      if (!fn.body) return;

      const scanNode = (node: ts.Node, branchContext: string | null): void => {
        if (node !== fn && isNestedScopeBoundary(node)) return;

        const hookName = getDirectHookCallName(node);
        if (hookName && ts.isCallExpression(node)) {
          if (branchContext !== null) {
            // Known test-only provider-less fallback in `useCanvasTranslateNative` (guarded in try block).
            const isAllowedCanvasTranslateTry =
              rel === "client/canvas/translations.ts"
              && fnName === "useCanvasTranslateNative"
              && hookName === "useSdkTranslation"
              && branchContext === "TryStatement(try)";
            if (!isAllowedCanvasTranslateTry) {
              const line = lineNumberOf(sourceFile, node.getStart(sourceFile));
              violations.push(`${rel}:${line} [${fnName}] hook "${hookName}" inside ${branchContext}`);
            }
          }
          for (const arg of node.arguments) {
            scanNode(arg, branchContext);
          }
          return;
        }

        if (ts.isIfStatement(node)) {
          scanNode(node.expression, branchContext);
          scanNode(node.thenStatement, branchContext ?? "IfStatement");
          if (node.elseStatement) scanNode(node.elseStatement, branchContext ?? "IfStatement");
          return;
        }
        if (ts.isForStatement(node)) {
          if (node.initializer) scanNode(node.initializer, branchContext);
          if (node.condition) scanNode(node.condition, branchContext ?? "ForStatement");
          if (node.incrementor) scanNode(node.incrementor, branchContext ?? "ForStatement");
          scanNode(node.statement, branchContext ?? "ForStatement");
          return;
        }
        if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
          scanNode(node.expression, branchContext);
          scanNode(node.statement, branchContext ?? (ts.isForInStatement(node) ? "ForInStatement" : "ForOfStatement"));
          return;
        }
        if (ts.isWhileStatement(node) || ts.isDoStatement(node)) {
          const kindLabel = ts.isWhileStatement(node) ? "WhileStatement" : "DoStatement";
          scanNode(node.expression, branchContext ?? kindLabel);
          scanNode(node.statement, branchContext ?? kindLabel);
          return;
        }
        if (ts.isSwitchStatement(node)) {
          scanNode(node.expression, branchContext);
          scanNode(node.caseBlock, branchContext ?? "SwitchStatement");
          return;
        }
        if (ts.isConditionalExpression(node)) {
          scanNode(node.condition, branchContext);
          scanNode(node.whenTrue, branchContext ?? "ConditionalExpression");
          scanNode(node.whenFalse, branchContext ?? "ConditionalExpression");
          return;
        }
        if (
          ts.isBinaryExpression(node)
          && (
            node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
            || node.operatorToken.kind === ts.SyntaxKind.BarBarToken
            || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
          )
        ) {
          const op = node.operatorToken.getText(sourceFile);
          scanNode(node.left, branchContext);
          scanNode(node.right, branchContext ?? `BinaryExpression(${op})`);
          return;
        }
        if (ts.isTryStatement(node)) {
          scanNode(node.tryBlock, branchContext ?? "TryStatement(try)");
          if (node.catchClause) scanNode(node.catchClause, branchContext ?? "TryStatement(catch)");
          if (node.finallyBlock) scanNode(node.finallyBlock, branchContext ?? "TryStatement(finally)");
          return;
        }

        ts.forEachChild(node, child => scanNode(child, branchContext));
      };

      if (ts.isBlock(fn.body)) {
        let earlyExit: { kind: "return" | "throw"; line: number } | null = null;
        for (const stmt of fn.body.statements) {
          if (earlyExit !== null) {
            const reportPostExitHooks = (node: ts.Node): void => {
              if (isNestedScopeBoundary(node)) return;
              const hookName = getDirectHookCallName(node);
              if (hookName) {
                const line = lineNumberOf(sourceFile, node.getStart(sourceFile));
                violations.push(
                  `${rel}:${line} [${fnName}] hook "${hookName}" called after ${earlyExit!.kind} at line ${earlyExit!.line}`,
                );
              }
              ts.forEachChild(node, reportPostExitHooks);
            };
            reportPostExitHooks(stmt);
          }
          scanNode(stmt, null);
          if (earlyExit === null) {
            const exit = findFirstOwnEarlyExit(sourceFile, stmt);
            if (exit !== null) earlyExit = exit;
          }
        }
      } else {
        scanNode(fn.body, null);
      }
    };

    interface EnclosingScope {
      reactName: string | null;
      label: string;
    }

    const walk = (node: ts.Node, scope: EnclosingScope | null): void => {
      const hookName = getDirectHookCallName(node);
      if (hookName && (!scope || scope.reactName === null)) {
        const line = lineNumberOf(sourceFile, node.getStart(sourceFile));
        const scopeLabel = scope?.label ?? "<module>";
        violations.push(
          `${rel}:${line} [${scopeLabel}] bare hook "${hookName}" called inside non-component/non-hook scope`,
        );
      }

      if (
        ts.isFunctionDeclaration(node)
        || ts.isFunctionExpression(node)
        || ts.isArrowFunction(node)
      ) {
        const name = getReactCallableName(node);
        if (name) checkCallable(node, name);
        const nextScope: EnclosingScope = {
          reactName: name,
          label: name ?? describeNonReactScope(node),
        };
        ts.forEachChild(node, child => walk(child, nextScope));
        return;
      }

      if (isNestedScopeBoundary(node)) {
        const nextScope: EnclosingScope = {
          reactName: null,
          label: describeNonReactScope(node),
        };
        ts.forEachChild(node, child => walk(child, nextScope));
        return;
      }

      ts.forEachChild(node, child => walk(child, scope));
    };

    walk(sourceFile, null);
    return violations;
  };

  const ARRAY_MUTATOR_METHODS = new Set(["push", "pop", "splice", "shift", "unshift", "sort", "reverse", "fill", "copyWithin"]);

  const getRootIdentifier = (expr: ts.Expression): ts.Identifier | null => {
    let cur = unwrapExpression(expr);
    while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      cur = unwrapExpression(cur.expression);
    }
    return ts.isIdentifier(cur) ? cur : null;
  };

  const isAssignmentOperator = (kind: ts.SyntaxKind): boolean =>
    kind === ts.SyntaxKind.EqualsToken
    || kind === ts.SyntaxKind.PlusEqualsToken
    || kind === ts.SyntaxKind.MinusEqualsToken
    || kind === ts.SyntaxKind.AsteriskEqualsToken
    || kind === ts.SyntaxKind.SlashEqualsToken
    || kind === ts.SyntaxKind.PercentEqualsToken
    || kind === ts.SyntaxKind.BarBarEqualsToken
    || kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken
    || kind === ts.SyntaxKind.QuestionQuestionEqualsToken;

  const isShadowedByInnerBinding = (ident: ts.Identifier, name: string): boolean => {
    let cur: ts.Node | undefined = ident.parent;
    while (cur && !ts.isSourceFile(cur)) {
      if (ts.isFunctionLike(cur)) {
        for (const param of cur.parameters) {
          if (ts.isIdentifier(param.name) && param.name.text === name) return true;
        }
      }
      if (ts.isBlock(cur)) {
        for (const stmt of cur.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (ts.isIdentifier(decl.name) && decl.name.text === name) return true;
            }
          }
        }
      }
      cur = cur.parent;
    }
    return false;
  };

  const findModuleTopLevelMutableState = (sourceFile: ts.SourceFile, rel: string): string[] => {
    const violations: string[] = [];
    const topLevelConstContainers = new Set<string>();

    const scanTopLevelNode = (node: ts.Node): void => {
      if (ts.isFunctionLike(node) || ts.isTypeNode(node)) return;
      if (ts.isNewExpression(node)) {
        const callee = unwrapExpression(node.expression);
        const ctorName = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            && ts.isIdentifier(callee.expression)
            && callee.expression.text === "globalThis"
            ? callee.name.text
            : null;
        if (ctorName && MUTABLE_COLLECTION_CTORS.has(ctorName)) {
          const line = lineNumberOf(sourceFile, node.getStart(sourceFile));
          const snippet = node.getText(sourceFile).replace(/\s+/g, " ").slice(0, 120);
          violations.push(
            `${rel}:${line}: module top-level mutable \`new ${ctorName}()\` must live in client/runtime-slots.ts -> ${snippet}`,
          );
        }
      }
      ts.forEachChild(node, scanTopLevelNode);
    };

    for (const stmt of sourceFile.statements) {
      if (ts.isFunctionDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
        continue;
      }
      if (ts.isVariableStatement(stmt)) {
        const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
        if (!isConst) {
          const kw = (stmt.declarationList.flags & ts.NodeFlags.Let) !== 0 ? "let" : "var";
          const line = lineNumberOf(sourceFile, stmt.getStart(sourceFile));
          const names = stmt.declarationList.declarations.map(d => d.name.getText(sourceFile)).join(", ");
          const snippet = stmt.getText(sourceFile).replace(/\s+/g, " ").slice(0, 120);
          violations.push(
            `${rel}:${line}: module top-level mutable \`${kw} ${names}\` must live in client/runtime-slots.ts -> ${snippet}`,
          );
        } else {
          for (const decl of stmt.declarationList.declarations) {
            if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
            const init = unwrapExpression(decl.initializer);
            const isObjectCreate =
              ts.isCallExpression(init)
              && ts.isPropertyAccessExpression(init.expression)
              && ts.isIdentifier(init.expression.expression)
              && init.expression.expression.text === "Object"
              && init.expression.name.text === "create";
            if (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init) || isObjectCreate) {
              topLevelConstContainers.add(decl.name.text);
            }
          }
        }
      }
      scanTopLevelNode(stmt);
    }

    if (topLevelConstContainers.size > 0) {
      const scanMutations = (node: ts.Node): void => {
        if (ts.isTypeNode(node)) return;
        let mutatedTarget: ts.Identifier | null = null;
        if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) {
          const lhs = unwrapExpression(node.left);
          if (ts.isPropertyAccessExpression(lhs) || ts.isElementAccessExpression(lhs)) {
            mutatedTarget = getRootIdentifier(lhs);
          }
        } else if (ts.isDeleteExpression(node)) {
          mutatedTarget = getRootIdentifier(node.expression);
        } else if (
          (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
          && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
        ) {
          const opTarget = unwrapExpression(node.operand);
          if (ts.isPropertyAccessExpression(opTarget) || ts.isElementAccessExpression(opTarget)) {
            mutatedTarget = getRootIdentifier(opTarget);
          }
        } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          if (ARRAY_MUTATOR_METHODS.has(node.expression.name.text)) {
            mutatedTarget = getRootIdentifier(node.expression.expression);
          }
        }

        if (
          mutatedTarget
          && topLevelConstContainers.has(mutatedTarget.text)
          && !isShadowedByInnerBinding(mutatedTarget, mutatedTarget.text)
        ) {
          const line = lineNumberOf(sourceFile, node.getStart(sourceFile));
          const snippet = node.getText(sourceFile).replace(/\s+/g, " ").slice(0, 120);
          violations.push(
            `${rel}:${line}: module top-level mutable cache "${mutatedTarget.text}" must live in client/runtime-slots.ts -> ${snippet}`,
          );
        }
        ts.forEachChild(node, scanMutations);
      };
      scanMutations(sourceFile);
    }

    return violations;
  };

  it("Guard 7 (React Rules-of-Hooks AST Static Gate): zero conditional, looped, catch/finally, post-return/throw, or non-component/non-hook callback hook calls in index.client.tsx and client/", () => {
    const indexClientPath = path.join(REPO_ROOT, "index.client.tsx");
    const targetFiles = [
      ...(existsSync(indexClientPath) ? [indexClientPath] : []),
      ...CLIENT_FILES,
    ];
    const violations: string[] = [];

    for (const absPath of targetFiles) {
      const rel = toPosixRel(absPath);
      const { sourceFile } = parseSource(absPath);
      violations.push(...findRulesOfHooksViolations(sourceFile, rel));
    }

    expect(violations).toEqual([]);
  });

  it("Guard 7 (Self-Test): detects post-return/throw, branched/looped/try-catch, and non-component/non-hook callback hook violations without false positives", () => {
    const sample = `
      function BadAfterReturn(props: { ready: boolean }) {
        if (!props.ready) return null;
        const [x] = useState(0);
        return x;
      }
      function BadAfterThrow(props: { ready: boolean }) {
        if (!props.ready) throw new Error("missing");
        const [x] = useState(0);
        return x;
      }
      function BadNestedCallback(props: { items: string[] }) {
        const onClick = () => {
          useState(1);
        };
        const mapped = props.items.map(item => {
          const ctx = useContext(Ctx);
          return [item, ctx];
        });
        function helper() {
          useEffect(() => {}, []);
        }
        return [onClick, mapped, helper];
      }
      const useBadBranches = (flag: boolean, items: string[]) => {
        if (flag) { useEffect(() => {}, []); }
        for (const item of items) { useMemo(() => item, [item]); }
        while (flag) { useRef(null); }
        switch (flag) { case true: useContext(Ctx); break; }
        const a = flag ? useQuery() : null;
        const b = flag && useRpc();
        const c = flag || React.useCallback(() => {}, []);
        try { useState(1); } catch { useState(2); } finally { useState(3); }
        return [a, b, c];
      };
      function GoodComponent(props: { ok: boolean }) {
        try {
          if (!props.ok) throw new Error("handled");
        } catch {
          // caught locally: not an early exit
        }
        const [v] = useState(0);
        function localHelper() {
          if (!props.ok) return 0;
          return 1;
        }
        const memoized = useMemo(() => {
          if (!props.ok) return null;
          return foo.useBar(v);
        }, [props.ok, v]);
        const Inner = () => {
          const [inner] = useState(1);
          return inner;
        };
        if (!props.ok) return null;
        return [localHelper(), memoized, Inner];
      }
    `;
    const sf = ts.createSourceFile("virtual.tsx", sample, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const hits = findRulesOfHooksViolations(sf, "virtual.tsx");

    expect(hits.some(h => h.includes("[BadAfterReturn]") && h.includes(`hook "useState" called after return`))).toBe(true);
    expect(hits.some(h => h.includes("[BadAfterThrow]") && h.includes(`hook "useState" called after throw`))).toBe(true);
    expect(hits.some(h => h.includes("[onClick]") && h.includes(`bare hook "useState" called inside non-component/non-hook scope`))).toBe(true);
    expect(hits.some(h => h.includes("[<callback>]") && h.includes(`bare hook "useContext" called inside non-component/non-hook scope`))).toBe(true);
    expect(hits.some(h => h.includes("[helper]") && h.includes(`bare hook "useEffect" called inside non-component/non-hook scope`))).toBe(true);
    expect(hits.some(h => h.includes("[useBadBranches]") && h.includes(`hook "useEffect" inside IfStatement`))).toBe(true);
    expect(hits.some(h => h.includes("[useBadBranches]") && h.includes(`hook "useMemo" inside ForOfStatement`))).toBe(true);
    expect(hits.some(h => h.includes("[useBadBranches]") && h.includes(`hook "useRef" inside WhileStatement`))).toBe(true);
    expect(hits.some(h => h.includes("[useBadBranches]") && h.includes(`hook "useContext" inside SwitchStatement`))).toBe(true);
    expect(hits.some(h => h.includes("[useBadBranches]") && h.includes(`hook "useQuery" inside ConditionalExpression`))).toBe(true);
    expect(hits.some(h => h.includes("[useBadBranches]") && h.includes(`hook "useRpc" inside BinaryExpression(&&)`))).toBe(true);
    expect(hits.some(h => h.includes("[useBadBranches]") && h.includes(`hook "React.useCallback" inside BinaryExpression(||)`))).toBe(true);
    expect(hits.some(h => h.includes("[useBadBranches]") && h.includes(`hook "useState" inside TryStatement(try)`))).toBe(true);
    expect(hits.some(h => h.includes("[useBadBranches]") && h.includes(`hook "useState" inside TryStatement(catch)`))).toBe(true);
    expect(hits.some(h => h.includes("[useBadBranches]") && h.includes(`hook "useState" inside TryStatement(finally)`))).toBe(true);
    expect(hits.some(h => h.includes("[GoodComponent]") || h.includes("[Inner]"))).toBe(false);
  });

  it("Guard 8 (Cross-Chunk Singleton Split-Brain Gate): zero module top-level mutable collections, let/var state, or non-slot caches in cross-chunk shared state modules", () => {
    const CROSS_CHUNK_SHARED_STATE_FILES = new Set([
      "client/workbench-state.ts",
      "client/canvas/runtime-loader.ts",
      "client/canvas/load-canvas-chunk.ts",
      "client/chat-footer/task-bar.tsx",
      "client/design-popover-bus.ts",
      "client/design-canvas-view.tsx",
      "client/platform/key-scope.ts",
      "client/platform/command-registry.ts",
      "client/composer-cache.ts",
      "client/overlay-state.ts",
    ]);

    const guardedFiles = CLIENT_FILES.filter(absPath => {
      const rel = toPosixRel(absPath);
      return /^client\/queries\/[^/]+\.tsx?$/.test(rel) || CROSS_CHUNK_SHARED_STATE_FILES.has(rel);
    });
    const guardedRelSet = new Set(guardedFiles.map(toPosixRel));
    for (const requiredRel of CROSS_CHUNK_SHARED_STATE_FILES) {
      expect(guardedRelSet.has(requiredRel), `Guard 8 target missing: ${requiredRel}`).toBe(true);
    }

    const violations: string[] = [];
    for (const absPath of guardedFiles) {
      const rel = toPosixRel(absPath);
      const { sourceFile } = parseSource(absPath);
      violations.push(...findModuleTopLevelMutableState(sourceFile, rel));
    }

    expect(violations).toEqual([]);

    // Self-test: top-level mutable collections, let/var caches, and mutated const cache objects are rejected;
    // read-only constants and function-local collections are allowed.
    const probeSf = ts.createSourceFile(
      "client/queries/probe.ts",
      `
        const badMap = new Map<string, number>();
        const badWeak = new WeakMap<object, string>();
        const badSet = new Set<string>();
        let badSingleton: string | null = null;
        const badSlotCache = { desktop: { code: "" } };
        const badQueue: string[] = [];
        const READONLY_CONFIG = { retries: 3, list: [1, 2, 3] } as const;
        export function mutateBad() {
          badSingleton = "x";
          badSlotCache.desktop.code = "stale";
          badQueue.push("item");
        }
        export function okHelper() {
          const localMap = new Map<string, number>();
          const localSet = new Set<string>();
          return { localMap, localSet, READONLY_CONFIG };
        }
      `,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const probeHits = findModuleTopLevelMutableState(probeSf, "client/queries/probe.ts");
    expect(probeHits.some(h => h.includes("new Map()"))).toBe(true);
    expect(probeHits.some(h => h.includes("new WeakMap()"))).toBe(true);
    expect(probeHits.some(h => h.includes("new Set()"))).toBe(true);
    expect(probeHits.some(h => h.includes("`let badSingleton`"))).toBe(true);
    expect(probeHits.some(h => h.includes('mutable cache "badSlotCache"'))).toBe(true);
    expect(probeHits.some(h => h.includes('mutable cache "badQueue"'))).toBe(true);
    expect(probeHits.some(h => h.includes("READONLY_CONFIG"))).toBe(false);
  });
});
