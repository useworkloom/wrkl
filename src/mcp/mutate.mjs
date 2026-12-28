/**
 * wrkl-mutate — Diff-Scoped AST & Polyglot Mutation Proof Gate (zero npm dependencies).
 *
 * Catches "theater tests" that pass green even when newly added/edited logic is sabotaged.
 * - Uses the repo's TypeScript compiler AST when `typescript` is installed (skips comments,
 *   types, imports, console/logger, JSX styling, and loop incrementors).
 * - Automatically falls back to a zero-dependency comment/string-aware token mutator for
 *   plain JS/ESM, Python, Go, and Rust repos.
 * - Runs inside an isolated disposable git worktree (NEVER mutates the live working tree),
 *   supporting warm Vitest (with strict moduleGraph import check), `node --test`, and custom
 *   test commands, plus Mutant Schemata generation for single-compile JS/TS execution.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const require = createRequire(import.meta.url);

const CODE_EXT_RE = /\.(ts|tsx|js|mjs|cjs|jsx|py|go|rs)$/i;
const JS_TS_RE = /\.(ts|tsx|js|mjs|cjs|jsx)$/i;
const TEST_FILE_RE = /(?:\.test\.|\.spec\.|_test\.|^test\/|\/test\/|\/__tests__\/|test_[^/]+\.py$)/i;
const IGNORE_FILE_RE = /(?:\.d\.ts$|(?:^|\/)(?:e2e|apps\/e2e|dist|\.next|coverage|node_modules|\.wrkl|migrations|fixtures)\/)/i;
const LOG_OBJ_RE = /^(?:console|logger|log|pino|winston|debug|telemetry|metrics)$/i;

const _tsCache = new Map();
function tryLoadTypeScript(repoDir) {
  if (_tsCache.has(repoDir)) return _tsCache.get(repoDir);
  let tsMod = null;
  const candidate = join(repoDir, 'node_modules', 'typescript');
  if (existsSync(candidate)) {
    try { tsMod = require(candidate); } catch { tsMod = null; }
  }
  _tsCache.set(repoDir, tsMod);
  return tsMod;
}

export function parseDiffAddedLines(diffText) {
  const byFile = new Map();
  let curFile = null;
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      curFile = line.slice(6).trim();
      if (!byFile.has(curFile)) byFile.set(curFile, new Set());
      continue;
    }
    if (curFile && line.startsWith('@@ ')) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (!m) continue;
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count === 0) continue;
      const set = byFile.get(curFile);
      for (let ln = start; ln < start + count; ln += 1) set.add(ln);
    }
  }
  return byFile;
}

function isInsideNoiseAncestor(ts, node) {
  let cur = node;
  while (cur) {
    const k = cur.kind;
    if (
      k === ts.SyntaxKind.ImportDeclaration
      || k === ts.SyntaxKind.ExportDeclaration
      || k === ts.SyntaxKind.InterfaceDeclaration
      || k === ts.SyntaxKind.TypeAliasDeclaration
      || k === ts.SyntaxKind.EnumDeclaration
      || k === ts.SyntaxKind.JsxAttribute
      || ts.isTypeNode(cur)
    ) {
      return true;
    }
    if (k === ts.SyntaxKind.CallExpression) {
      const expr = cur.expression;
      if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && LOG_OBJ_RE.test(expr.expression.text)) {
        return true;
      }
    }
    if (cur.parent && cur.parent.kind === ts.SyntaxKind.ForStatement && cur.parent.incrementor === cur) {
      return true;
    }
    if (cur.parent && (cur.parent.kind === ts.SyntaxKind.WhileStatement || cur.parent.kind === ts.SyntaxKind.DoStatement)) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function isStringLike(ts, node) {
  if (!node) return false;
  return (
    node.kind === ts.SyntaxKind.StringLiteral
    || node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral
    || node.kind === ts.SyntaxKind.TemplateExpression
  );
}

/**
 * Compiler-grade TypeScript AST mutator (JS/TS/TSX/JSX).
 */
export function generateTsAstMutants({ ts, sourceText, filePath, allowedLines, maxPerFile = 8 }) {
  const ext = extname(filePath).toLowerCase();
  const scriptKind = ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.jsx' ? ts.ScriptKind.JSX : ext === '.ts' ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const rawLines = sourceText.split(/\r?\n/);

  const EQUALITY_MAP = new Map([
    [ts.SyntaxKind.EqualsEqualsEqualsToken, '!=='],
    [ts.SyntaxKind.ExclamationEqualsEqualsToken, '==='],
    [ts.SyntaxKind.EqualsEqualsToken, '!='],
    [ts.SyntaxKind.ExclamationEqualsToken, '=='],
  ]);
  const BOUNDARY_MAP = new Map([
    [ts.SyntaxKind.GreaterThanToken, '>='],
    [ts.SyntaxKind.GreaterThanEqualsToken, '>'],
    [ts.SyntaxKind.LessThanToken, '<='],
    [ts.SyntaxKind.LessThanEqualsToken, '<'],
  ]);
  const LOGICAL_MAP = new Map([
    [ts.SyntaxKind.AmpersandAmpersandToken, '||'],
    [ts.SyntaxKind.BarBarToken, '&&'],
  ]);
  const ARITH_MAP = new Map([
    [ts.SyntaxKind.PlusToken, '-'],
    [ts.SyntaxKind.MinusToken, '+'],
    [ts.SyntaxKind.AsteriskToken, '/'],
    [ts.SyntaxKind.SlashToken, '*'],
  ]);

  const candidates = [];
  const getLine = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;

  const push = (item) => {
    if (!allowedLines.has(item.line)) return;
    candidates.push({
      ...item,
      file: filePath,
      original: item.original.slice(0, 80),
      mutated: item.mutated.slice(0, 80),
      codeLine: (rawLines[item.line - 1] || '').trim().slice(0, 120),
    });
  };

  function visit(node) {
    if (isInsideNoiseAncestor(ts, node)) return;

    if (ts.isBinaryExpression(node)) {
      const opTok = node.operatorToken;
      const opKind = opTok.kind;
      const opStart = opTok.getStart(sf);
      const opEnd = opTok.getEnd();
      const line = getLine(opStart);

      if (allowedLines.has(line)) {
        const exprText = node.getText(sf).replace(/\s+/g, ' ');
        const exprStart = node.getStart(sf);
        const exprEnd = node.getEnd();
        const lhs = node.left.getText(sf).replace(/\s+/g, ' ');
        const rhs = node.right.getText(sf).replace(/\s+/g, ' ');
        if (EQUALITY_MAP.has(opKind)) {
          const repl = EQUALITY_MAP.get(opKind);
          push({ priority: 1, operator: 'EQUALITY_FLIP', line, start: opStart, end: opEnd, replacement: repl, exprStart, exprEnd, schemaMutated: `(${node.left.getText(sf)} ${repl} ${node.right.getText(sf)})`, original: exprText, mutated: `${lhs} ${repl} ${rhs}` });
        } else if (BOUNDARY_MAP.has(opKind)) {
          const repl = BOUNDARY_MAP.get(opKind);
          push({ priority: 1, operator: 'BOUNDARY_FLIP', line, start: opStart, end: opEnd, replacement: repl, exprStart, exprEnd, schemaMutated: `(${node.left.getText(sf)} ${repl} ${node.right.getText(sf)})`, original: exprText, mutated: `${lhs} ${repl} ${rhs}` });
        } else if (LOGICAL_MAP.has(opKind)) {
          const repl = LOGICAL_MAP.get(opKind);
          push({ priority: 2, operator: 'LOGICAL_FLIP', line, start: opStart, end: opEnd, replacement: repl, exprStart, exprEnd, schemaMutated: `(${node.left.getText(sf)} ${repl} ${node.right.getText(sf)})`, original: exprText, mutated: `${lhs} ${repl} ${rhs}` });
        } else if (ARITH_MAP.has(opKind) && !isStringLike(ts, node.left) && !isStringLike(ts, node.right)) {
          const hasNum = ts.isNumericLiteral(node.left) || ts.isNumericLiteral(node.right);
          if (hasNum && !(opKind === ts.SyntaxKind.SlashToken && ts.isNumericLiteral(node.right) && node.right.text === '0')) {
            const repl = ARITH_MAP.get(opKind);
            push({ priority: 4, operator: 'ARITHMETIC_FLIP', line, start: opStart, end: opEnd, replacement: repl, exprStart, exprEnd, schemaMutated: `(${node.left.getText(sf)} ${repl} ${node.right.getText(sf)})`, original: exprText, mutated: `${lhs} ${repl} ${rhs}` });
          }
        }
      }
    }

    if (ts.isIfStatement(node)) {
      const expr = node.expression;
      const eStart = expr.getStart(sf);
      const eEnd = expr.getEnd();
      const line = getLine(eStart);
      const isSimpleOp = ts.isBinaryExpression(expr) && (
        EQUALITY_MAP.has(expr.operatorToken.kind)
        || BOUNDARY_MAP.has(expr.operatorToken.kind)
      );
      if (allowedLines.has(line) && !isSimpleOp) {
        const exprText = expr.getText(sf).replace(/\s+/g, ' ');
        push({
          priority: 2,
          operator: 'CONDITION_NEGATE',
          line,
          start: eStart,
          end: eEnd,
          replacement: `!(${expr.getText(sf)})`,
          exprStart: eStart,
          exprEnd: eEnd,
          schemaMutated: `(!(${expr.getText(sf)}))`,
          original: `if (${exprText})`,
          mutated: `if (!(${exprText}))`,
        });
      }
    }

    if (ts.isReturnStatement(node) && node.expression) {
      const ek = node.expression.kind;
      if (ek === ts.SyntaxKind.TrueKeyword || ek === ts.SyntaxKind.FalseKeyword) {
        const s = node.expression.getStart(sf);
        const e = node.expression.getEnd();
        const line = getLine(s);
        const origVal = ek === ts.SyntaxKind.TrueKeyword ? 'true' : 'false';
        const repl = origVal === 'true' ? 'false' : 'true';
        push({
          priority: 3,
          operator: 'BOOLEAN_RETURN_FLIP',
          line,
          start: s,
          end: e,
          replacement: repl,
          exprStart: s,
          exprEnd: e,
          schemaMutated: repl,
          original: `return ${origVal}`,
          mutated: `return ${repl}`,
        });
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return selectDistinctMutants(candidates, maxPerFile);
}

/**
 * Zero-dependency polyglot fallback mutator (plain JS/ESM, Python, Go, Rust).
 * Masks string literals & comments before matching operators so zero junk mutants are emitted.
 */
export function generatePolyglotMutants({ sourceText, filePath, allowedLines, maxPerFile = 8 }) {
  const isPy = filePath.endsWith('.py');
  const lines = sourceText.split(/\r?\n/);
  const candidates = [];

  // Compute exact byte offsets for each line
  let offset = 0;
  const lineOffsets = [];
  for (const line of lines) {
    lineOffsets.push(offset);
    offset += line.length + 1;
  }

  // Mask strings and inline comments on a single line (preserving length/offsets)
  const maskLine = (line) => {
    const chars = line.split('');
    let inStr = null;
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      if (inStr) {
        chars[i] = ' ';
        if (ch === '\\') { i += 1; if (i < chars.length) chars[i] = ' '; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'" || (!isPy && ch === '`')) {
        inStr = ch;
        chars[i] = ' ';
        continue;
      }
      if ((isPy && ch === '#') || (!isPy && ch === '/' && chars[i + 1] === '/')) {
        for (let j = i; j < chars.length; j += 1) chars[j] = ' ';
        break;
      }
    }
    return chars.join('');
  };

  const rules = isPy
    ? [
      { re: /(?<![=!<>])==(?!=)/g, repl: '!=', operator: 'EQUALITY_FLIP', priority: 1 },
      { re: /!=/g, repl: '==', operator: 'EQUALITY_FLIP', priority: 1 },
      { re: />=/g, repl: '>', operator: 'BOUNDARY_FLIP', priority: 1 },
      { re: /<=/g, repl: '<', operator: 'BOUNDARY_FLIP', priority: 1 },
      { re: /(?<![=<>\-])>(?!=)/g, repl: '>=', operator: 'BOUNDARY_FLIP', priority: 1 },
      { re: /(?<![=<>])<(?![=<>])/g, repl: '<=', operator: 'BOUNDARY_FLIP', priority: 1 },
      { re: /\band\b/g, repl: 'or', operator: 'LOGICAL_FLIP', priority: 2 },
      { re: /\bor\b/g, repl: 'and', operator: 'LOGICAL_FLIP', priority: 2 },
      { re: /\breturn\s+True\b/g, repl: 'return False', operator: 'BOOLEAN_RETURN_FLIP', priority: 3 },
      { re: /\breturn\s+False\b/g, repl: 'return True', operator: 'BOOLEAN_RETURN_FLIP', priority: 3 },
    ]
    : [
      { re: /===/g, repl: '!==', operator: 'EQUALITY_FLIP', priority: 1 },
      { re: /!==/g, repl: '===', operator: 'EQUALITY_FLIP', priority: 1 },
      { re: /(?<![=!<>])==(?!=)/g, repl: '!=', operator: 'EQUALITY_FLIP', priority: 1 },
      { re: /(?<![!])!=(?!=)/g, repl: '==', operator: 'EQUALITY_FLIP', priority: 1 },
      { re: />=/g, repl: '>', operator: 'BOUNDARY_FLIP', priority: 1 },
      { re: /<=/g, repl: '<', operator: 'BOUNDARY_FLIP', priority: 1 },
      { re: /(?<![=<>\-])>(?!=)/g, repl: '>=', operator: 'BOUNDARY_FLIP', priority: 1 },
      { re: /(?<![=<>])<(?![=<>\/])/g, repl: '<=', operator: 'BOUNDARY_FLIP', priority: 1 },
      { re: /&&/g, repl: '||', operator: 'LOGICAL_FLIP', priority: 2 },
      { re: /\|\|/g, repl: '&&', operator: 'LOGICAL_FLIP', priority: 2 },
      { re: /\breturn\s+true\b/g, repl: 'return false', operator: 'BOOLEAN_RETURN_FLIP', priority: 3 },
      { re: /\breturn\s+false\b/g, repl: 'return true', operator: 'BOOLEAN_RETURN_FLIP', priority: 3 },
    ];

  for (const ln of allowedLines) {
    const raw = lines[ln - 1];
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed || /^(?:import|export|from|package|use|type|interface|\/\/|\/\*|\*|#|for\s*\(|while\s*\()/.test(trimmed)) continue;
    if (/(?:console|logger)\./.test(trimmed)) continue;

    const masked = maskLine(raw);
    const baseOff = lineOffsets[ln - 1];
    for (const rule of rules) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(masked)) !== null) {
        const start = baseOff + m.index;
        const end = start + m[0].length;
        // Guard against JSX/arrow/generics `=>`
        if ((m[0] === '>' || m[0] === '>=') && raw[m.index - 1] === '=') continue;
        const mutatedLine = (raw.slice(0, m.index) + rule.repl + raw.slice(m.index + m[0].length)).trim();
        candidates.push({
          priority: rule.priority,
          operator: rule.operator,
          file: filePath,
          line: ln,
          start,
          end,
          replacement: rule.repl,
          original: trimmed.slice(0, 80),
          mutated: mutatedLine.slice(0, 80),
          codeLine: trimmed.slice(0, 120),
        });
      }
    }
  }

  return selectDistinctMutants(candidates, maxPerFile);
}

function selectDistinctMutants(candidates, maxPerFile) {
  const seen = new Set();
  const deduped = [];
  for (const c of candidates) {
    const k = `${c.start}:${c.end}`;
    if (seen.has(k)) continue;
    seen.add(k);
    deduped.push(c);
  }
  deduped.sort((a, b) => (a.priority - b.priority) || (a.line - b.line));
  const picked = [];
  const usedLines = new Set();
  for (const c of deduped) {
    if (picked.length >= maxPerFile) break;
    if (!usedLines.has(c.line)) {
      usedLines.add(c.line);
      picked.push(c);
    }
  }
  for (const c of deduped) {
    if (picked.length >= maxPerFile) break;
    if (!picked.includes(c)) picked.push(c);
  }
  return picked;
}

export function applyMutant(sourceText, mutant) {
  return sourceText.slice(0, mutant.start) + mutant.replacement + sourceText.slice(mutant.end);
}

/**
 * Build a single-compile Mutant Schemata file for non-overlapping JS/TS AST mutants.
 * At runtime, setting `process.env.WRKL_MUTANT_ID="3"` activates mutant #3 with ZERO recompile.
 */
export function buildMutantSchemata(sourceText, mutants) {
  const eligible = mutants
    .map((m, idx) => ({ ...m, schemaId: idx + 1 }))
    .filter((m) => Number.isInteger(m.exprStart) && Number.isInteger(m.exprEnd) && typeof m.schemaMutated === 'string');

  // Filter non-overlapping expression spans sorted ascending
  eligible.sort((a, b) => a.exprStart - b.exprStart || (b.exprEnd - a.exprEnd));
  const nonOverlapping = [];
  let lastEnd = -1;
  for (const m of eligible) {
    if (m.exprStart >= lastEnd) {
      nonOverlapping.push(m);
      lastEnd = m.exprEnd;
    }
  }
  if (!nonOverlapping.length) return { instrumentedText: null, activeIds: [] };

  // Apply replacements from end to start so byte offsets remain exact
  let out = sourceText;
  for (let i = nonOverlapping.length - 1; i >= 0; i -= 1) {
    const m = nonOverlapping[i];
    const origExpr = sourceText.slice(m.exprStart, m.exprEnd);
    const wrapped = `(process.env.WRKL_MUTANT_ID==='${m.schemaId}'?${m.schemaMutated}:(${origExpr}))`;
    out = out.slice(0, m.exprStart) + wrapped + out.slice(m.exprEnd);
  }
  return { instrumentedText: out, activeMutants: nonOverlapping };
}

/**
 * Fast (<10ms) static diff mutant planner — safe to call synchronously inside `wl_task_submit_pow`.
 */
export function planDiffMutants({ repoDir, baseSha = 'HEAD~1', commitSha = 'HEAD', maxMutants = 8 } = {}) {
  if (!repoDir || !existsSync(join(repoDir, '.git'))) {
    return { engine: 'none', prodFiles: [], testFiles: [], mutants: [] };
  }
  const changedFiles = execFileSync(
    'git',
    ['-C', repoDir, 'diff', '--name-only', `${baseSha}..${commitSha}`],
    { encoding: 'utf8', timeout: 5000 },
  ).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

  const prodFiles = changedFiles.filter((f) => CODE_EXT_RE.test(f) && !TEST_FILE_RE.test(f) && !IGNORE_FILE_RE.test(f));
  const testFiles = changedFiles.filter((f) => TEST_FILE_RE.test(f) && !IGNORE_FILE_RE.test(f));
  if (!prodFiles.length) return { engine: 'none', prodFiles: [], testFiles, mutants: [] };

  const diffText = execFileSync(
    'git',
    ['-C', repoDir, 'diff', '-U0', `${baseSha}..${commitSha}`, '--', ...prodFiles],
    { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 5000 },
  );
  const addedLinesByFile = parseDiffAddedLines(diffText);
  const ts = tryLoadTypeScript(repoDir);
  let engine = 'polyglot-token';
  const allMutants = [];

  for (const relFile of prodFiles) {
    const allowedLines = addedLinesByFile.get(relFile);
    if (!allowedLines || allowedLines.size === 0) continue;
    let sourceText = '';
    try {
      sourceText = execFileSync('git', ['-C', repoDir, 'show', `${commitSha}:${relFile}`], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 3000 });
    } catch {
      const abs = join(repoDir, relFile);
      if (existsSync(abs)) sourceText = readFileSync(abs, 'utf8');
    }
    if (!sourceText) continue;

    if (ts && JS_TS_RE.test(relFile)) {
      engine = 'typescript-ast';
      allMutants.push(...generateTsAstMutants({ ts, sourceText, filePath: relFile, allowedLines, maxPerFile: maxMutants }));
    } else {
      allMutants.push(...generatePolyglotMutants({ sourceText, filePath: relFile, allowedLines, maxPerFile: maxMutants }));
    }
  }

  allMutants.sort((a, b) => (a.priority - b.priority) || a.file.localeCompare(b.file) || (a.line - b.line));
  return {
    engine,
    prodFiles,
    testFiles,
    mutants: allMutants.slice(0, maxMutants),
  };
}

function runShell(cmd, args, cwd, timeoutMs, extraEnv = {}) {
  return new Promise((resolveRun) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let done = false;
    // Strip parent test-runner env vars so nested `node --test` / Vitest / Jest runs report real exit codes
    const cleanEnv = { ...process.env, ...extraEnv };
    delete cleanEnv.NODE_TEST_CONTEXT;
    delete cleanEnv.VITEST;
    delete cleanEnv.VITEST_WORKER_ID;
    delete cleanEnv.VITEST_POOL_ID;
    delete cleanEnv.JEST_WORKER_ID;
    const child = spawn(cmd, args, {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanEnv,
    });
    const finish = (ok, code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveRun({ ok, code, timedOut, stdout: stdout.slice(-2000), stderr: stderr.slice(-2000) });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      }
      finish(false, 'ETIMEDOUT');
    }, timeoutMs);
    child.stdout?.on('data', (b) => { stdout += b.toString('utf8'); });
    child.stderr?.on('data', (b) => { stderr += b.toString('utf8'); });
    child.on('error', (err) => finish(false, err?.code || 1));
    child.on('close', (code) => finish(!timedOut && code === 0, code ?? 1));
  });
}

function symlinkNodeModules(repoDir, wtDir) {
  const rootNm = join(repoDir, 'node_modules');
  if (existsSync(rootNm) && !existsSync(join(wtDir, 'node_modules'))) {
    symlinkSync(rootNm, join(wtDir, 'node_modules'));
  }
  for (const top of ['apps', 'packages', 'app-packages', 'capabilities', 'packs']) {
    const topDir = join(repoDir, top);
    if (!existsSync(topDir)) continue;
    for (const entry of readdirSync(topDir)) {
      const srcNm = join(topDir, entry, 'node_modules');
      const dstNm = join(wtDir, top, entry, 'node_modules');
      if (existsSync(srcNm) && existsSync(dirname(dstNm)) && !existsSync(dstNm)) {
        symlinkSync(srcNm, dstNm);
      }
    }
  }
}

function resolveDefaultTestCommand(wtDir, testFiles) {
  if (testFiles.length) {
    const first = testFiles[0];
    if (/\.(mjs|js|cjs)$/.test(first) && !existsSync(join(wtDir, 'node_modules', '.bin', 'vitest'))) {
      return { runner: 'node-test', cmd: process.execPath, args: ['--test', ...testFiles], cwd: wtDir };
    }
    if (first.endsWith('.py')) {
      return { runner: 'pytest', cmd: 'pytest', args: ['-q', ...testFiles], cwd: wtDir };
    }
    if (first.endsWith('_test.go')) {
      return { runner: 'go-test', cmd: 'go', args: ['test', `./${dirname(first)}`], cwd: wtDir };
    }
  }
  if (existsSync(join(wtDir, 'package.json'))) {
    try {
      const pkg = JSON.parse(readFileSync(join(wtDir, 'package.json'), 'utf8'));
      if (pkg.scripts?.test) {
        return { runner: 'npm-test', cmd: 'sh', args: ['-lc', 'npm test'], cwd: wtDir };
      }
    } catch {}
  }
  return null;
}

function countVitestResults(files) {
  let passed = 0;
  let failed = 0;
  let anySuiteFailed = false;
  const walk = (tasks) => {
    for (const t of tasks || []) {
      if (t.type === 'test') {
        if (t.result?.state === 'pass') passed += 1;
        else if (t.result?.state === 'fail') failed += 1;
      }
      if (t.tasks) walk(t.tasks);
    }
  };
  for (const f of files || []) {
    if (f?.result?.state === 'fail') anySuiteFailed = true;
    walk(f?.tasks);
  }
  return { passed, failed, anySuiteFailed };
}

/**
 * Full async Diff-Scoped Mutation Proof Gate.
 * Executes safely inside a disposable detached git worktree and returns exact kill/survival stats.
 */
export async function runDiffMutationGate({
  repoDir,
  baseSha = 'HEAD~1',
  commitSha = 'HEAD',
  testFiles = null,
  testCommand = null,
  maxMutants = 6,
  timeoutMs = 15_000,
} = {}) {
  const t0 = performance.now();
  const absRepo = resolve(repoDir || process.cwd());
  const plan = planDiffMutants({ repoDir: absRepo, baseSha, commitSha, maxMutants });
  const targetTests = Array.isArray(testFiles) && testFiles.length ? testFiles : plan.testFiles;

  if (!plan.mutants.length) {
    return {
      ok: true,
      skipped: true,
      reason: 'no_mutable_logic_in_diff',
      engine: plan.engine,
      baseSha,
      commitSha,
      durationMs: Math.round(performance.now() - t0),
      totalMutants: 0,
      killed: 0,
      survived: 0,
      killRate: 1,
      survivors: [],
      results: [],
    };
  }

  const wtParent = mkdtempSync(join(tmpdir(), 'wrkl-mutate-'));
  const wtDir = join(wtParent, 'wt');

  try {
    execFileSync('git', ['-C', absRepo, 'worktree', 'add', '--detach', wtDir, commitSha, '-q'], { stdio: 'ignore', timeout: 10_000 });
    symlinkNodeModules(absRepo, wtDir);

    // Path 1: Warm Vitest runner (when Vitest is installed and no custom testCommand overrides it)
    const vitestNodeEntry = join(absRepo, 'node_modules', 'vitest', 'dist', 'node.js');
    const canUseVitest = !testCommand && existsSync(vitestNodeEntry) && targetTests.length > 0 && targetTests.every((t) => JS_TS_RE.test(t));

    if (canUseVitest) {
      const firstParts = targetTests[0].split('/');
      const pkgPrefix = ['apps', 'packages', 'app-packages', 'capabilities', 'packs'].includes(firstParts[0]) && firstParts.length >= 2
        ? `${firstParts[0]}/${firstParts[1]}`
        : '';
      const pkgRoot = pkgPrefix ? join(wtDir, pkgPrefix) : wtDir;
      const relTests = pkgPrefix
        ? targetTests.filter((t) => t.startsWith(`${pkgPrefix}/`)).map((t) => t.slice(pkgPrefix.length + 1))
        : targetTests;
      const absTests = relTests.map((t) => join(pkgRoot, t));

      const { createVitest } = await import(vitestNodeEntry);
      const vitest = await createVitest('test', {
        root: pkgRoot,
        watch: false,
        pool: 'threads',
        fileParallelism: false,
        silent: true,
        reporters: [],
      });

      try {
        await vitest.start(relTests);
        const baseCounts = countVitestResults(vitest.state.getFiles().filter((f) => absTests.includes(f.filepath)));
        if (baseCounts.anySuiteFailed || baseCounts.failed > 0 || baseCounts.passed === 0) {
          return {
            ok: false,
            error: baseCounts.passed === 0 ? 'baseline_zero_tests_ran' : 'baseline_failed',
            engine: plan.engine,
            runner: 'vitest-warm',
            baseSha,
            commitSha,
            durationMs: Math.round(performance.now() - t0),
            baselinePassed: false,
            totalMutants: 0,
            killed: 0,
            survived: 0,
            killRate: 0,
            survivors: [],
            results: [],
          };
        }

        const mg = vitest.server?.moduleGraph || vitest.vite?.moduleGraph;
        const results = [];
        const unimportedFiles = new Set();

        for (const m of plan.mutants) {
          const absProd = join(wtDir, m.file);
          const mods = mg?.getModulesByFile(absProd);
          if (!mods || mods.size === 0) {
            unimportedFiles.add(m.file);
            continue;
          }
          const orig = readFileSync(absProd, 'utf8');
          const m0 = performance.now();
          let outcome = 'SURVIVED';
          try {
            writeFileSync(absProd, applyMutant(orig, m), 'utf8');
            if (typeof vitest.invalidateFile === 'function') vitest.invalidateFile(absProd);
            for (const mod of mods) mg.invalidateModule(mod);
            if (typeof mg.onFileChange === 'function') mg.onFileChange(absProd);
            const specs = await vitest.globTestSpecifications(relTests);
            await Promise.race([
              vitest.rerunTestSpecifications(specs, true),
              new Promise((_, rej) => setTimeout(() => rej(new Error('MUTANT_TIMEOUT')), timeoutMs)),
            ]);
            const mc = countVitestResults(vitest.state.getFiles().filter((f) => absTests.includes(f.filepath)));
            outcome = (mc.anySuiteFailed || mc.failed > 0 || mc.passed < baseCounts.passed) ? 'KILLED' : 'SURVIVED';
          } catch (err) {
            outcome = String(err?.message).includes('MUTANT_TIMEOUT') ? 'KILLED_TIMEOUT' : 'KILLED_ERROR';
          } finally {
            writeFileSync(absProd, orig, 'utf8');
            if (typeof vitest.invalidateFile === 'function') vitest.invalidateFile(absProd);
            for (const mod of mods) mg.invalidateModule(mod);
          }
          results.push({ ...m, outcome, ms: Math.round(performance.now() - m0) });
        }

        return formatMutationReport({ engine: plan.engine, runner: 'vitest-warm', baseSha, commitSha, t0, results, unimportedFiles: [...unimportedFiles] });
      } finally {
        try { await vitest.close(); } catch {}
      }
    }

    // Path 2: Generic / Polyglot Runner (`node --test`, `pytest`, `go test`, or custom `testCommand`)
    // Uses single-compile Mutant Schemata (`WRKL_MUTANT_ID`) for JS/TS files when possible!
    const runnerSpec = testCommand
      ? { runner: 'custom-command', cmd: 'sh', args: ['-lc', testCommand], cwd: wtDir }
      : resolveDefaultTestCommand(wtDir, targetTests);

    if (!runnerSpec) {
      return {
        ok: true,
        skipped: true,
        reason: 'no_test_runner_detected',
        engine: plan.engine,
        baseSha,
        commitSha,
        durationMs: Math.round(performance.now() - t0),
        totalMutants: 0,
        killed: 0,
        survived: 0,
        killRate: 1,
        survivors: [],
        results: [],
      };
    }

    const baseRes = await runShell(runnerSpec.cmd, runnerSpec.args, runnerSpec.cwd, Math.max(timeoutMs, 30_000));
    if (!baseRes.ok) {
      return {
        ok: false,
        error: 'baseline_failed',
        engine: plan.engine,
        runner: runnerSpec.runner,
        baseSha,
        commitSha,
        durationMs: Math.round(performance.now() - t0),
        baselinePassed: false,
        baselineStderr: baseRes.stderr.slice(-400),
        totalMutants: 0,
        killed: 0,
        survived: 0,
        killRate: 0,
        survivors: [],
        results: [],
      };
    }

    // Group mutants by file; use Mutant Schemata for JS/TS AST mutants when available!
    const results = [];
    const byFile = new Map();
    for (const m of plan.mutants) {
      if (!byFile.has(m.file)) byFile.set(m.file, []);
      byFile.get(m.file).push(m);
    }

    for (const [relFile, fileMutants] of byFile.entries()) {
      const absProd = join(wtDir, relFile);
      if (!existsSync(absProd)) continue;
      const orig = readFileSync(absProd, 'utf8');

      // Try single-write Mutant Schemata first for JS/TS AST mutants
      const schemata = JS_TS_RE.test(relFile) ? buildMutantSchemata(orig, fileMutants) : { instrumentedText: null, activeMutants: [] };
      const handled = new Set();

      if (schemata.instrumentedText && schemata.activeMutants.length > 0) {
        try {
          writeFileSync(absProd, schemata.instrumentedText, 'utf8');
          for (const sm of schemata.activeMutants) {
            handled.add(`${sm.start}:${sm.end}`);
            const m0 = performance.now();
            const run = await runShell(runnerSpec.cmd, runnerSpec.args, runnerSpec.cwd, timeoutMs, { WRKL_MUTANT_ID: String(sm.schemaId) });
            const outcome = run.timedOut ? 'KILLED_TIMEOUT' : (run.ok ? 'SURVIVED' : 'KILLED');
            results.push({ ...sm, outcome, ms: Math.round(performance.now() - m0) });
          }
        } finally {
          writeFileSync(absProd, orig, 'utf8');
        }
      }

      // Per-mutant swap for any remaining mutants (polyglot or overlapping AST spans)
      for (const m of fileMutants) {
        if (handled.has(`${m.start}:${m.end}`)) continue;
        const m0 = performance.now();
        let outcome = 'SURVIVED';
        try {
          writeFileSync(absProd, applyMutant(orig, m), 'utf8');
          const run = await runShell(runnerSpec.cmd, runnerSpec.args, runnerSpec.cwd, timeoutMs);
          outcome = run.timedOut ? 'KILLED_TIMEOUT' : (run.ok ? 'SURVIVED' : 'KILLED');
        } finally {
          writeFileSync(absProd, orig, 'utf8');
        }
        results.push({ ...m, outcome, ms: Math.round(performance.now() - m0) });
      }
    }

    return formatMutationReport({ engine: plan.engine, runner: runnerSpec.runner, baseSha, commitSha, t0, results, unimportedFiles: [] });
  } finally {
    rmSync(wtParent, { recursive: true, force: true });
    try { execFileSync('git', ['-C', absRepo, 'worktree', 'prune'], { stdio: 'ignore', timeout: 5000 }); } catch {}
  }
}

function formatMutationReport({ engine, runner, baseSha, commitSha, t0, results, unimportedFiles }) {
  const totalMutants = results.length;
  const survivors = results
    .filter((r) => r.outcome === 'SURVIVED')
    .map((r) => ({
      file: r.file,
      line: r.line,
      operator: r.operator,
      original: r.original,
      mutated: r.mutated,
      codeLine: r.codeLine,
      message: `${r.file}:${r.line} (${r.operator}): changing "${r.original}" to "${r.mutated}" STILL PASSED all tests — add a test covering this branch/boundary.`,
    }));
  const survived = survivors.length;
  const killed = totalMutants - survived;
  const killRate = totalMutants ? Math.round((killed / totalMutants) * 100) / 100 : 1;

  return {
    ok: true,
    engine,
    runner,
    baseSha,
    commitSha,
    durationMs: Math.round(performance.now() - t0),
    baselinePassed: true,
    totalMutants,
    killed,
    survived,
    killRate,
    ...(unimportedFiles.length ? { unimportedFiles } : {}),
    survivors,
    results: results.map((r) => ({
      file: r.file,
      line: r.line,
      operator: r.operator,
      original: r.original,
      mutated: r.mutated,
      outcome: r.outcome,
      ms: r.ms,
    })),
  };
}
