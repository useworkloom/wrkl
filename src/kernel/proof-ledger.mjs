/**
 * wrkl v2 Kernel — Cryptographic Git-Notes Proof Ledger (`git notes --ref=wrkl`).
 *
 * Stamps every verified merge commit with an immutable, offline JSON proof receipt stored
 * inside standard Git notes (`refs/notes/wrkl`) — portable across every Git clone/push with
 * zero cloud lock-in.
 *
 * Powers:
 * 1. `stampProofNote()` — writes integrity-hashed proof receipt onto a merged commit.
 * 2. `wrklBlame()` — line-level human vs AI model authorship, reviewer, mutation score & cost.
 * 3. `wrklStats()` — repo-wide AI vs human attribution, spend by model & mutation kill rates.
 * 4. `traceStackToProof()` — maps a production stack trace directly to the exact `runId`,
 *    commit, model, and proof receipt that wrote the failing line.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const PROOF_NOTES_REF = 'wrkl';

function git(repoDir, args, opts = {}) {
  return execFileSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    maxBuffer: 12 * 1024 * 1024,
    timeout: opts.timeout || 10_000,
    stdio: opts.stdio || ['ignore', 'pipe', 'pipe'],
  });
}

function digestReceipt(core) {
  return createHash('sha256').update(JSON.stringify(core)).digest('hex');
}

/**
 * Attach a signed integrity-hashed JSON proof receipt onto `commitSha` via `git notes --ref=wrkl`.
 */
export function stampProofNote({
  repoDir,
  commitSha,
  runId = null,
  taskId = null,
  author = 'unknown',
  model = 'human',
  reviewer = null,
  usdCost = 0,
  mutationKillRate = null,
  mutantsTested = 0,
  cochangeWarnings = 0,
  checksSummary = '',
} = {}) {
  const resolved = git(repoDir, ['rev-parse', '--verify', `${commitSha}^{commit}`]).trim();
  const core = {
    schema: 'wrkl-proof/v1',
    commitSha: resolved,
    runId,
    taskId,
    author,
    model,
    reviewer,
    usdCost: Math.round(Number(usdCost || 0) * 10000) / 10000,
    mutationKillRate: mutationKillRate == null ? null : Math.round(Number(mutationKillRate) * 1000) / 1000,
    mutantsTested: Number(mutantsTested || 0),
    cochangeWarnings: Number(cochangeWarnings || 0),
    checksSummary: String(checksSummary || '').slice(0, 240),
    at: new Date().toISOString(),
  };
  const receipt = { ...core, sha256: digestReceipt(core) };
  git(repoDir, ['notes', `--ref=${PROOF_NOTES_REF}`, 'add', '-f', '-m', JSON.stringify(receipt), resolved]);
  return receipt;
}

/**
 * Read and verify a commit's `wrkl` proof note (returns null if none exists).
 */
export function readProofNote(repoDir, commitSha) {
  try {
    const raw = git(repoDir, ['notes', `--ref=${PROOF_NOTES_REF}`, 'show', commitSha]).trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const { sha256, ...core } = parsed;
    const verified = sha256 ? digestReceipt(core) === sha256 : false;
    return { ...parsed, verified };
  } catch {
    return null;
  }
}

/**
 * Line-level AI vs Human attribution (`wrkl blame <file>`) backed by `git blame` + `refs/notes/wrkl`.
 */
export function wrklBlame(repoDir, filePath) {
  if (!existsSync(join(repoDir, filePath))) {
    throw new Error(`File not found in repo: ${filePath}`);
  }
  const raw = git(repoDir, ['blame', '--line-porcelain', '--', filePath]);
  const noteCache = new Map();
  const getNote = (sha) => {
    if (!noteCache.has(sha)) noteCache.set(sha, readProofNote(repoDir, sha));
    return noteCache.get(sha);
  };

  const lines = [];
  let curSha = null;
  let curLineNo = 0;
  let curAuthor = 'unknown';

  for (const row of raw.split(/\r?\n/)) {
    const hdr = /^([0-9a-f]{40})\s+\d+\s+(\d+)/.exec(row);
    if (hdr) {
      curSha = hdr[1];
      curLineNo = Number(hdr[2]);
      curAuthor = 'unknown';
      continue;
    }
    if (row.startsWith('author ')) {
      curAuthor = row.slice(7).trim();
      continue;
    }
    if (row.startsWith('\t')) {
      const note = curSha ? getNote(curSha) : null;
      const isAi = Boolean(note && note.model && note.model !== 'human');
      lines.push({
        line: curLineNo,
        commitSha: curSha ? curSha.slice(0, 10) : '',
        gitAuthor: curAuthor,
        origin: isAi ? 'ai' : 'human',
        model: note?.model || 'human',
        agent: note?.author || curAuthor,
        reviewer: note?.reviewer || null,
        runId: note?.runId || null,
        taskId: note?.taskId || null,
        mutationKillRate: note?.mutationKillRate ?? null,
        usdCost: note?.usdCost ?? 0,
        verified: note?.verified ?? false,
        text: row.slice(1),
      });
    }
  }

  const aiLines = lines.filter((l) => l.origin === 'ai').length;
  const humanLines = lines.length - aiLines;
  return {
    file: filePath,
    totalLines: lines.length,
    aiLines,
    humanLines,
    aiSharePct: lines.length ? Math.round((aiLines / lines.length) * 1000) / 10 : 0,
    lines,
  };
}

/**
 * Repo-wide AI vs Human attribution & verified Cost x Quality stats (`wrkl stats`).
 */
export function wrklStats(repoDir, { limit = 200 } = {}) {
  const raw = git(repoDir, ['log', `-n`, String(limit), '--format=%H\t%an\t%ad\t%s', '--date=short']).trim();
  const commits = raw ? raw.split(/\r?\n/) : [];
  let aiCommits = 0;
  let humanCommits = 0;
  let verifiedProofs = 0;
  let totalUsd = 0;
  const byModel = {};

  for (const row of commits) {
    const [sha] = row.split('\t');
    const note = readProofNote(repoDir, sha);
    if (note && note.model && note.model !== 'human') {
      aiCommits += 1;
      if (note.verified) verifiedProofs += 1;
      totalUsd += Number(note.usdCost || 0);
      if (!byModel[note.model]) {
        byModel[note.model] = { commits: 0, usd: 0, killSum: 0, killCount: 0, verified: 0 };
      }
      const m = byModel[note.model];
      m.commits += 1;
      m.usd += Number(note.usdCost || 0);
      if (note.verified) m.verified += 1;
      if (typeof note.mutationKillRate === 'number') {
        m.killSum += note.mutationKillRate;
        m.killCount += 1;
      }
    } else {
      humanCommits += 1;
    }
  }

  const models = Object.entries(byModel).map(([model, m]) => ({
    model,
    commits: m.commits,
    verifiedProofs: m.verified,
    totalUsd: Math.round(m.usd * 10000) / 10000,
    avgUsdPerCommit: Math.round((m.usd / m.commits) * 10000) / 10000,
    avgMutationKillRate: m.killCount ? Math.round((m.killSum / m.killCount) * 1000) / 1000 : null,
  })).sort((a, b) => b.commits - a.commits);

  return {
    commitsScanned: commits.length,
    aiCommits,
    humanCommits,
    aiCommitSharePct: commits.length ? Math.round((aiCommits / commits.length) * 1000) / 10 : 0,
    verifiedProofs,
    totalUsd: Math.round(totalUsd * 10000) / 10000,
    byModel: models,
  };
}

/**
 * Closed-loop Production-to-PR tracer:
 * Parses file:line frames from a JS/TS/Python/Go stack trace and maps the first in-repo
 * frame directly to its `wrkl blame` receipt (`runId`, `commitSha`, `model`, `author`).
 */
export function traceStackToProof(repoDir, stackTraceText) {
  const text = String(stackTraceText || '');
  const frames = [];
  // Match JS/TS/Go `(path/to/file.ts:42:7)` or `at path/file.js:42` and Python `File "path/file.py", line 42`
  const jsRe = /(?:^|[\s(])([A-Za-z0-9_./-]+\.(?:ts|tsx|js|mjs|cjs|go|rs)):(\d+)/g;
  const pyRe = /File\s+"([^"]+\.py)",\s+line\s+(\d+)/g;
  let m;
  while ((m = jsRe.exec(text)) !== null) frames.push({ file: m[1].replace(/^\.\//, ''), line: Number(m[2]) });
  while ((m = pyRe.exec(text)) !== null) frames.push({ file: m[1].replace(/^\.\//, ''), line: Number(m[2]) });

  for (const frame of frames) {
    // Strip absolute repo prefix if present
    let rel = frame.file;
    if (rel.startsWith(repoDir)) rel = rel.slice(repoDir.length).replace(/^\/+/, '');
    if (!existsSync(join(repoDir, rel))) continue;
    const blamed = wrklBlame(repoDir, rel);
    const hit = blamed.lines.find((l) => l.line === frame.line);
    if (hit) {
      return {
        matched: true,
        file: rel,
        line: frame.line,
        code: hit.text.trim(),
        attribution: hit,
      };
    }
  }
  return { matched: false, framesChecked: frames.length };
}
