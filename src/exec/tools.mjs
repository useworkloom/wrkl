/**
 * wrkl exec — Zero-dependency surgical toolset for autonomous coding agents.
 *
 * Study #1 proved targeted search (rg / git grep) + line-range file reading +
 * exact search-replace edits + stateful shell outperform heavy AST/RAG bloat
 * in both accuracy and token efficiency.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.venv',
  'venv',
  '.tox',
  '.next',
  '.turbo',
  'target',
]);

/**
 * Truncate long tool output while keeping BOTH the head (first errors / headers)
 * and tail (final test summary / exit trace).
 */
export function smartTruncate(text, maxChars = 16000) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  const headLen = Math.floor(maxChars * 0.45);
  const tailLen = Math.floor(maxChars * 0.50);
  const omitted = s.length - headLen - tailLen;
  return `${s.slice(0, headLen)}\n\n... [wrkl truncated ${omitted} chars; use read_file or narrower commands to inspect] ...\n\n${s.slice(-tailLen)}`;
}

function resolvePath(workspaceDir, targetPath) {
  if (!targetPath || targetPath === '.') return resolve(workspaceDir);
  return isAbsolute(targetPath) ? resolve(targetPath) : resolve(workspaceDir, targetPath);
}

/**
 * Static OpenAI-compatible tool definitions (kept compact and byte-stable
 * across turns for maximum prompt-cache hit rate).
 */
export const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'bash',
      description: 'Run a bash command in the workspace. Use for builds, tests, git, compilers, scripts, and inspecting runtime state.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute via bash -c' },
          cwd: { type: 'string', description: 'Optional working directory (relative to workspace or absolute)' },
          timeout_sec: { type: 'integer', description: 'Timeout in seconds (default 120, dynamically capped against remaining task budget)' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a line-numbered slice of a text file. Prefer reading focused line ranges over dumping whole large files.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path (relative to workspace or absolute)' },
          start_line: { type: 'integer', description: '1-based start line (default 1)' },
          end_line: { type: 'integer', description: '1-based inclusive end line (default start_line + 249)' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace an exact text snippet inside an existing file. Include enough surrounding lines so old_string matches uniquely.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path (relative to workspace or absolute)' },
          old_string: { type: 'string', description: 'Exact existing text to replace' },
          new_string: { type: 'string', description: 'Replacement text' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match (default false)' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create a new file or completely overwrite an existing file (parent directories are created automatically).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path (relative to workspace or absolute)' },
          content: { type: 'string', description: 'Complete file content to write' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep_search',
      description: 'Search files for a regex or literal pattern using ripgrep/grep. Returns file:line:text matches.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regex or literal pattern to search for' },
          path: { type: 'string', description: 'Directory or file to search (default workspace root)' },
          glob: { type: 'string', description: 'Optional filename glob filter (e.g. "*.py", "*.ts")' },
          max_results: { type: 'integer', description: 'Max matching lines to return (default 60, max 200)' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files in a directory tree (skipping .git, node_modules, __pycache__, .venv).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory to list (default workspace root)' },
          max_depth: { type: 'integer', description: 'Max recursion depth (default 3, max 6)' },
          max_entries: { type: 'integer', description: 'Max paths returned (default 150, max 500)' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'view_image',
      description: 'Inspect a local image file (PNG, JPEG, WebP, GIF) directly with vision. Use whenever a task involves reading images, screenshots, diagrams, boards, or video frames.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to the image file (relative to workspace or absolute)' },
        },
        required: ['path'],
      },
    },
  },
];

function execProcess(cmd, args, { cwd, timeoutMs = 180000, env }) {
  return new Promise((resolveDone) => {
    const child = spawn(cmd, args, {
      cwd,
      env: env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const maxBuf = 2 * 1024 * 1024;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      resolveDone({ code: code ?? (timedOut ? 124 : 1), stdout, stderr, timedOut });
    };

    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxBuf) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < maxBuf) stderr += chunk.toString('utf8');
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGTERM'); } catch {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
      setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
        finish(124);
      }, 2000).unref();
    }, timeoutMs);

    child.on('error', (err) => {
      stderr = `${stderr}\n${err.message}`.trim();
      finish(1);
    });
    // Resolve cleanly when bash exits even if a background daemon inherited stdout/stderr pipes
    child.on('exit', (code) => {
      setTimeout(() => finish(code), 250).unref();
    });
    child.on('close', (code) => finish(code));
  });
}

function cleanEnv(extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  // Never leak test runner vars or proxy keys unintentionally when running user shell commands
  delete env.NODE_TEST_CONTEXT;
  delete env.VITEST;
  delete env.VITEST_WORKER_ID;
  delete env.JEST_WORKER_ID;
  return env;
}

async function runBash(workspaceDir, args, opts = {}) {
  const command = String(args.command || '').trim();
  if (!command) return { ok: false, output: 'Error: command is required', mutated: false };

  // Optional arena fair-play guard (when FH_RULES=arena or WRKL_ARENA_GUARD=1)
  if (opts.arenaGuard) {
    const forbidden = [
      /\bstockfish\b/i,
      /\bleela\b/i,
      /\bkomodo\b/i,
      /frontier-harness-eval|terminal-bench|tbench\.ai|harborframework/i,
    ];
    for (const rx of forbidden) {
      if (rx.test(command)) {
        return {
          ok: false,
          output: `Blocked by arena fair-play guard (${rx}): solve the task using local code/tools without external engines or benchmark lookups.`,
          mutated: false,
        };
      }
    }
  }

  const cwd = resolvePath(workspaceDir, args.cwd);
  if (!existsSync(cwd)) {
    return { ok: false, output: `Error: working directory does not exist: ${cwd}`, mutated: false };
  }
  const requestedTimeoutSec = Math.max(5, Math.min(1800, Number(args.timeout_sec) || 120));
  let timeoutSec = requestedTimeoutSec;
  if (typeof opts.remainingSec === 'number' && Number.isFinite(opts.remainingSec) && opts.remainingSec > 0) {
    const budgetCap = opts.remainingSec > 1800
      ? Math.min(600, Math.max(30, Math.floor(opts.remainingSec * 0.45)))
      : Math.min(240, Math.max(20, Math.floor(opts.remainingSec * 0.35)));
    timeoutSec = Math.max(5, Math.min(requestedTimeoutSec, budgetCap));
  }
  const res = await execProcess('bash', ['-lc', command], {
    cwd,
    timeoutMs: timeoutSec * 1000,
    env: cleanEnv(opts.shellEnv),
  });

  const parts = [];
  if (res.timedOut) parts.push(`[TIMEOUT after ${timeoutSec}s]`);
  parts.push(`exit_code: ${res.code}`);
  if (res.stdout) parts.push(`--- stdout ---\n${res.stdout.trimEnd()}`);
  if (res.stderr) parts.push(`--- stderr ---\n${res.stderr.trimEnd()}`);
  if (!res.stdout && !res.stderr) parts.push('(no output)');

  // Heuristic: only genuine execution/test/build/verification commands clear the pre-finish verify gate
  // (mere read-only listing/printing like ls/cat/head/tail/wc must NOT bypass execution verification).
  const looksLikeMutation = /(?:^|\s|&&|\|\||;)(?:tee\b|sed\s+-i|cp\s+|mv\s+|chmod\s+|python3?\s+.*open\(|cat\s+.*>|echo\s+.*>)/i.test(command);
  const looksLikeVerify = /\b(pytest|unittest|go\s+test|cargo\s+(?:test|check)|npm\s+test|pnpm\s+test|vitest|jest|node\s+--test|python3?|node|make|ctest|phpunit|rspec|mvn\s+test|gradle\s+test|tsc|g\+\+|gcc|rustc|check|verify|curl|diff)\b|\.\/[a-zA-Z0-9_.-]+/i.test(command);

  return {
    ok: res.code === 0 && !res.timedOut,
    output: smartTruncate(parts.join('\n'), 16000),
    exitCode: res.code,
    mutated: looksLikeMutation,
    verified: looksLikeVerify && !looksLikeMutation && res.code === 0,
  };
}

function runReadFile(workspaceDir, args) {
  const full = resolvePath(workspaceDir, args.path);
  if (!existsSync(full)) return { ok: false, output: `Error: file not found: ${args.path}`, mutated: false };
  const st = statSync(full);
  if (st.isDirectory()) return { ok: false, output: `Error: path is a directory, use list_files: ${args.path}`, mutated: false };
  if (st.size > 10 * 1024 * 1024) {
    return { ok: false, output: `Error: file is ${st.size} bytes (>10MB); inspect with bash head/tail/sed instead.`, mutated: false };
  }
  const raw = readFileSync(full, 'utf8');
  const lines = raw.split('\n');
  const start = Math.max(1, Number(args.start_line) || 1);
  const end = Math.min(lines.length, Math.max(start, Number(args.end_line) || (start + 249)));
  const slice = lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`).join('\n');
  const header = `File: ${args.path} (lines ${start}-${end} of ${lines.length})`;
  return { ok: true, output: smartTruncate(`${header}\n${slice}`, 18000), mutated: false };
}

function runEditFile(workspaceDir, args) {
  const full = resolvePath(workspaceDir, args.path);
  if (!existsSync(full)) return { ok: false, output: `Error: file not found: ${args.path}`, mutated: false };
  const oldStr = String(args.old_string ?? '');
  const newStr = String(args.new_string ?? '');
  if (!oldStr) return { ok: false, output: 'Error: old_string must be non-empty', mutated: false };
  const content = readFileSync(full, 'utf8');
  const occurrences = content.split(oldStr).length - 1;
  if (occurrences === 0) {
    // Helpful hint: search for the first non-empty line of oldStr to tell the model exact line numbers
    const firstLine = oldStr.split('\n').map((l) => l.trim()).find((l) => l.length >= 6);
    let hint = '';
    if (firstLine) {
      const lines = content.split('\n');
      const matches = [];
      for (let i = 0; i < lines.length && matches.length < 5; i++) {
        if (lines[i].includes(firstLine)) matches.push(`L${i + 1}: ${lines[i].trim().slice(0, 120)}`);
      }
      if (matches.length) hint = `\nClosest matching lines:\n${matches.join('\n')}`;
    }
    return { ok: false, output: `Error: old_string not found in ${args.path}. Re-read the exact lines before editing.${hint}`, mutated: false };
  }
  if (occurrences > 1 && !args.replace_all) {
    return {
      ok: false,
      output: `Error: old_string matched ${occurrences} times in ${args.path}. Include more surrounding context or set replace_all=true.`,
      mutated: false,
    };
  }
  const updated = args.replace_all ? content.split(oldStr).join(newStr) : content.replace(oldStr, () => newStr);
  writeFileSync(full, updated, 'utf8');
  const oldLines = oldStr.split('\n').length;
  const newLines = newStr.split('\n').length;
  return {
    ok: true,
    output: `Edited ${args.path} (${occurrences > 1 ? `${occurrences} occurrences` : '1 occurrence'}, ${oldLines} -> ${newLines} lines).`,
    mutated: true,
  };
}

function runWriteFile(workspaceDir, args) {
  const full = resolvePath(workspaceDir, args.path);
  mkdirSync(dirname(full), { recursive: true });
  const content = String(args.content ?? '');
  writeFileSync(full, content, 'utf8');
  const lines = content.split('\n').length;
  return { ok: true, output: `Wrote ${args.path} (${Buffer.byteLength(content, 'utf8')} bytes, ${lines} lines).`, mutated: true };
}

async function runGrepSearch(workspaceDir, args) {
  const pattern = String(args.pattern || '');
  if (!pattern) return { ok: false, output: 'Error: pattern is required', mutated: false };
  const target = resolvePath(workspaceDir, args.path);
  if (!existsSync(target)) return { ok: false, output: `Error: path not found: ${args.path}`, mutated: false };
  const maxResults = Math.max(1, Math.min(200, Number(args.max_results) || 60));

  // Try rg first, fallback cleanly to grep -rn
  const rgArgs = ['--no-heading', '--line-number', '--color', 'never', '-m', String(maxResults)];
  if (args.glob) rgArgs.push('-g', String(args.glob));
  rgArgs.push('--', pattern, target);

  let res = await execProcess('rg', rgArgs, { cwd: workspaceDir, timeoutMs: 20000 });
  if (res.code === 1 && !res.stdout && !res.stderr) {
    return { ok: true, output: '(no matches)', mutated: false };
  }
  if (res.stderr && /ENOENT|not found/i.test(res.stderr)) {
    const grepArgs = ['-rn', '-E', '--exclude-dir=.git', '--exclude-dir=node_modules', '--exclude-dir=__pycache__', '--exclude-dir=.venv'];
    if (args.glob) grepArgs.push(`--include=${args.glob}`);
    grepArgs.push('--', pattern, target);
    res = await execProcess('grep', grepArgs, { cwd: workspaceDir, timeoutMs: 20000 });
    if (res.code === 1 && !res.stdout) return { ok: true, output: '(no matches)', mutated: false };
  }

  const lines = (res.stdout || '').split('\n').filter(Boolean).slice(0, maxResults);
  if (!lines.length) {
    return { ok: res.code <= 1, output: res.stderr ? `Error: ${res.stderr.trim()}` : '(no matches)', mutated: false };
  }
  return { ok: true, output: smartTruncate(lines.join('\n'), 14000), mutated: false };
}

function runListFiles(workspaceDir, args) {
  const root = resolvePath(workspaceDir, args.path);
  if (!existsSync(root)) return { ok: false, output: `Error: path not found: ${args.path}`, mutated: false };
  const maxDepth = Math.max(1, Math.min(6, Number(args.max_depth) || 3));
  const maxEntries = Math.max(10, Math.min(500, Number(args.max_entries) || 150));
  const out = [];
  let truncated = false;

  function walk(dir, depth) {
    if (depth > maxDepth || truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      if (out.length >= maxEntries) {
        truncated = true;
        return;
      }
      const full = join(dir, ent.name);
      const rel = relative(root, full) || ent.name;
      out.push(ent.isDirectory() ? `${rel}/` : rel);
      if (ent.isDirectory() && depth < maxDepth) walk(full, depth + 1);
    }
  }

  walk(root, 1);
  if (truncated) out.push(`... (truncated at ${maxEntries} entries; pass a narrower path)`);
  return { ok: true, output: out.join('\n') || '(empty directory)', mutated: false };
}

function runViewImage(workspaceDir, args) {
  const full = resolvePath(workspaceDir, args.path);
  if (!existsSync(full)) return { ok: false, output: `Error: image file not found: ${args.path}`, mutated: false };
  const st = statSync(full);
  if (st.isDirectory()) return { ok: false, output: `Error: path is a directory: ${args.path}`, mutated: false };
  if (st.size > 4 * 1024 * 1024) {
    return { ok: false, output: `Error: image is ${st.size} bytes (>4MB); downscale or combine crops into a compact PNG/JPEG with PIL or ffmpeg first.`, mutated: false };
  }
  const lower = full.toLowerCase();
  const mime = lower.endsWith('.jpg') || lower.endsWith('.jpeg')
    ? 'image/jpeg'
    : lower.endsWith('.webp')
      ? 'image/webp'
      : lower.endsWith('.gif')
        ? 'image/gif'
        : 'image/png';
  const b64 = readFileSync(full).toString('base64');
  const sizeHint = st.size > 1_200_000 ? ' (Tip: downscale or combine multiple frames into a single contact sheet to keep turns fast.)' : '';
  return {
    ok: true,
    output: `Loaded image ${args.path} (${st.size} bytes, ${mime}). Inspecting image directly.${sizeHint}`,
    imageUrl: `data:${mime};base64,${b64}`,
    imagePath: args.path,
    mutated: false,
  };
}

export async function executeTool(workspaceDir, name, rawArgs, opts = {}) {
  let args = rawArgs;
  if (typeof rawArgs === 'string') {
    try {
      args = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    } catch (err) {
      return { ok: false, output: `Error: invalid JSON arguments for ${name}: ${err.message}`, mutated: false };
    }
  }
  args = args && typeof args === 'object' ? args : {};

  switch (name) {
    case 'bash': return await runBash(workspaceDir, args, opts);
    case 'read_file': return runReadFile(workspaceDir, args);
    case 'edit_file': return runEditFile(workspaceDir, args);
    case 'write_file': return runWriteFile(workspaceDir, args);
    case 'grep_search': return await runGrepSearch(workspaceDir, args);
    case 'list_files': return runListFiles(workspaceDir, args);
    case 'view_image': return runViewImage(workspaceDir, args);
    default: return { ok: false, output: `Error: unknown tool "${name}"`, mutated: false };
  }
}
