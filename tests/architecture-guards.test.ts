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

describe("Architecture Hard-Law Automated Guards", () => {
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
});
