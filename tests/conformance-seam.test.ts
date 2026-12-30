import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOST_ROOT = join(REPO_ROOT, "packages", "host");
const HOST_SRC = join(HOST_ROOT, "src");
const CONFORMANCE_DIR = join(HOST_SRC, "conformance");
const TRACE_FILE = join(CONFORMANCE_DIR, "trace.ts");

function walkTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      results.push(full);
    }
  }
  return results;
}

function loadHostProgram(): ts.Program {
  const configPath = join(HOST_ROOT, "tsconfig.json");
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  assert.equal(configFile.error, undefined, "tsconfig.json should parse cleanly");
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, HOST_ROOT);
  assert.equal(parsed.errors.length, 0, `tsconfig parse errors: ${parsed.errors.map(e => e.messageText).join("; ")}`);
  return ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
}

function isTracerType(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (type.isUnionOrIntersection()) {
    return type.types.some(part => isTracerType(part, checker));
  }
  const symbol = type.getSymbol() ?? type.aliasSymbol;
  if (symbol && (symbol.name === "ConformanceTracer" || symbol.name === "MemoryTraceSink")) {
    return true;
  }
  const text = checker.typeToString(type);
  return text === "ConformanceTracer" || text === "MemoryTraceSink";
}

function sameReceiverText(a: ts.Expression, b: ts.Expression, sf: ts.SourceFile): boolean {
  return a.getText(sf).replace(/\s+/g, "") === b.getText(sf).replace(/\s+/g, "");
}

function isEnabledGuardFor(condition: ts.Expression, receiver: ts.Expression, sf: ts.SourceFile): boolean {
  let expr: ts.Expression = condition;
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (!ts.isPropertyAccessExpression(expr)) return false;
  if (expr.name.text !== "enabled") return false;
  return sameReceiverText(expr.expression, receiver, sf);
}

function findEnclosingEnabledGuard(call: ts.CallExpression, receiver: ts.Expression, sf: ts.SourceFile): boolean {
  let current: ts.Node = call;
  while (current.parent) {
    const parent = current.parent;
    if (ts.isIfStatement(parent) && parent.thenStatement === current) {
      return isEnabledGuardFor(parent.expression, receiver, sf);
    }
    if (ts.isExpressionStatement(parent) && parent.expression === current) {
      current = parent;
      continue;
    }
    if (ts.isBlock(parent) && parent.statements.length === 1 && parent.statements[0] === current) {
      current = parent;
      continue;
    }
    return false;
  }
  return false;
}

function isInsideEnabledGuard(node: ts.Node, checker: ts.TypeChecker): boolean {
  let current: ts.Node | undefined = node;
  while (current?.parent) {
    const parent = current.parent;
    if (ts.isIfStatement(parent) && parent.thenStatement === current) {
      let expr: ts.Expression = parent.expression;
      while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
      if (ts.isPropertyAccessExpression(expr) && expr.name.text === "enabled") {
        if (isTracerType(checker.getTypeAtLocation(expr.expression), checker)) return true;
      }
    }
    if (ts.isConditionalExpression(parent) && parent.whenTrue === current) {
      let expr: ts.Expression = parent.condition;
      while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
      if (ts.isPropertyAccessExpression(expr) && expr.name.text === "enabled") {
        if (isTracerType(checker.getTypeAtLocation(expr.expression), checker)) return true;
      }
    }
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && parent.right === current) {
      const checkAnd = (expr: ts.Expression): boolean => {
        let cur = expr;
        while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
        if (ts.isPropertyAccessExpression(cur) && cur.name.text === "enabled") {
          return isTracerType(checker.getTypeAtLocation(cur.expression), checker);
        }
        if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
          return checkAnd(cur.left) || checkAnd(cur.right);
        }
        return false;
      };
      if (checkAnd(parent.left)) return true;
    }
    current = parent;
  }
  return false;
}

const TRACE_HELPER_NAMES = new Set(["traceToken", "traceHash", "policyDigestOf", "pullRequestNumber"]);

function checkZeroOverheadInSourceFile(sf: ts.SourceFile, checker: ts.TypeChecker): string[] {
  const violations: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "record") {
        const receiver = node.expression.expression;
        const receiverType = checker.getTypeAtLocation(receiver);
        if (isTracerType(receiverType, checker)) {
          if (!findEnclosingEnabledGuard(node, receiver, sf)) {
            const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            violations.push(`${relative(REPO_ROOT, sf.fileName)}:${pos.line + 1}:${pos.character + 1}: unguarded tracer.record(...)`);
          }
        }
      } else if (ts.isIdentifier(node.expression) && TRACE_HELPER_NAMES.has(node.expression.text)) {
        if (!isInsideEnabledGuard(node, checker)) {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          violations.push(`${relative(REPO_ROOT, sf.fileName)}:${pos.line + 1}:${pos.character + 1}: unguarded trace helper ${node.expression.text}(...)`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function extractImportSpecifiers(sf: ts.SourceFile): string[] {
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length === 1) {
      const arg = node.arguments[0]!;
      if (ts.isStringLiteral(arg)) specifiers.push(arg.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      specifiers.push(node.argument.literal.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specifiers;
}

function resolveRelativeSource(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const raw = resolve(dirname(fromFile), specifier);
  if (raw.endsWith(".js")) return `${raw.slice(0, -3)}.ts`;
  if (raw.endsWith(".ts")) return raw;
  return `${raw}.ts`;
}

test("zero-overhead rule: every ConformanceTracer.record call in host src is guarded by if (<receiver>.enabled)", () => {
  const program = loadHostProgram();
  const checker = program.getTypeChecker();
  const violations: string[] = [];
  let checkedRecordCalls = 0;

  for (const sf of program.getSourceFiles()) {
    const filePath = resolve(sf.fileName);
    if (!filePath.startsWith(HOST_SRC) || filePath.endsWith(".d.ts")) continue;
    if (filePath === TRACE_FILE) continue;
    const visitCount = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "record") {
        if (isTracerType(checker.getTypeAtLocation(node.expression.expression), checker)) checkedRecordCalls += 1;
      }
      ts.forEachChild(node, visitCount);
    };
    visitCount(sf);
    violations.push(...checkZeroOverheadInSourceFile(sf, checker));
  }

  assert.ok(checkedRecordCalls >= 40, `expected at least 40 guarded tracer.record sites, found ${checkedRecordCalls}`);
  assert.deepEqual(violations, []);
});

test("zero-overhead AST verifier rejects unguarded, compound-if, mismatched-receiver, and unguarded trace-helper calls", () => {
  const fixtureCode = [
    "interface ConformanceTracer { readonly enabled: boolean; record(m: string, e: string, k: string, p: object): void }",
    "declare function traceHash(v: string): string;",
    "function bad(a: ConformanceTracer, b: ConformanceTracer, flag: boolean) {",
    "  a.record('permission-delivery', 'e', 'k', {});",
    "  if (b.enabled) a.record('permission-delivery', 'e', 'k', {});",
    "  if (flag && a.enabled) a.record('permission-delivery', 'e', 'k', {});",
    "  const h = traceHash('raw-boot-id');",
    "  if (a.enabled) a.record('permission-delivery', 'e', 'k', { boot: traceHash(h) });",
    "}",
  ].join("\n");
  const virtualFile = join(HOST_SRC, "__seam_negative_probe__.ts");
  const host = ts.createCompilerHost({ target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, strict: true });
  const originalGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion) => {
    if (resolve(fileName) === resolve(virtualFile)) {
      return ts.createSourceFile(fileName, fixtureCode, languageVersion, true);
    }
    return originalGetSourceFile(fileName, languageVersion);
  };
  const program = ts.createProgram([virtualFile], { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, strict: true }, host);
  const sf = program.getSourceFile(virtualFile)!;
  const violations = checkZeroOverheadInSourceFile(sf, program.getTypeChecker());
  assert.equal(violations.length, 4, `expected 4 violations, got: ${violations.join("; ")}`);
});

test("composition-root rule: production entry points never reference MemoryTraceSink", () => {
  const allFiles = walkTsFiles(HOST_SRC);
  const compositionRoots = allFiles.filter(filePath => {
    const rel = relative(HOST_SRC, filePath).replaceAll("\\", "/");
    return rel === "server.ts"
      || rel === "teams.ts"
      || rel === "sprites/service.ts"
      || /^cli.*\.ts$/.test(basename(filePath));
  });
  assert.ok(compositionRoots.length >= 4, "expected server.ts, teams.ts, sprites/service.ts, and cli*.ts");
  const hits: string[] = [];
  for (const filePath of compositionRoots) {
    const source = readFileSync(filePath, "utf8");
    const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === "MemoryTraceSink") {
        hits.push(relative(REPO_ROOT, filePath));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  assert.deepEqual(hits, []);
});

test("import-independence rule: checkers never import product modules, and product modules never import checkers", () => {
  const allFiles = walkTsFiles(HOST_SRC);
  const violations: string[] = [];

  for (const filePath of allFiles) {
    const source = readFileSync(filePath, "utf8");
    const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
    const specifiers = extractImportSpecifiers(sf);
    const inConformance = filePath.startsWith(`${CONFORMANCE_DIR}/`) || filePath.startsWith(`${CONFORMANCE_DIR}\\`);

    for (const specifier of specifiers) {
      if (inConformance) {
        if (specifier.startsWith("node:")) continue;
        const resolved = resolveRelativeSource(filePath, specifier);
        if (filePath === TRACE_FILE) {
          violations.push(`${relative(REPO_ROOT, filePath)} imports non-builtin ${specifier}`);
          continue;
        }
        if (!resolved || (!resolved.startsWith(`${CONFORMANCE_DIR}/`) && !resolved.startsWith(`${CONFORMANCE_DIR}\\`))) {
          violations.push(`${relative(REPO_ROOT, filePath)} imports outside conformance/: ${specifier}`);
        }
      } else {
        const resolved = resolveRelativeSource(filePath, specifier);
        if (resolved && (resolved.startsWith(`${CONFORMANCE_DIR}/`) || resolved.startsWith(`${CONFORMANCE_DIR}\\`)) && resolved !== TRACE_FILE) {
          violations.push(`${relative(REPO_ROOT, filePath)} imports checker module ${specifier}`);
        }
      }
    }
  }

  assert.deepEqual(violations, []);
});
