/**
 * Lightweight Git Co-Change Coupling Hints (zero dependencies, <1ms cached lookup).
 *
 * Used strictly as a NON-BLOCKING advisory during `wl_task_submit_pow` and independent
 * code review (`wl_task_next` reviewCandidates) — NEVER injected into Turn-1 builder prompts.
 *
 * Empirically calibrated: mines recent non-merge commits (ignoring >25-file bulk commits and
 * lock/generated files) and flags strongly coupled partner files (P(missing|edited) >= 0.60,
 * co-changed >= 3 times) that still exist on disk but were omitted from the submitted diff.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const IGNORE_RE = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|poetry\.lock|go\.sum|CHANGELOG\.md|NOW\.md)$|(?:^|\/)(?:\.wrkl|dist|\.next|coverage|node_modules|docs\/journal)\//i;
const TEST_FILE_RE = /(?:\.test\.|\.spec\.|_test\.|\/__tests__\/)/i;

// Small in-memory LRU cache keyed by `${repoDir}::${resolvedSha}::${maxCommits}::${maxCommitFiles}`
const MAX_CACHE_ENTRIES = 8;
const _graphCache = new Map();

function isIgnoredPath(filePath) {
  return !filePath || IGNORE_RE.test(filePath);
}

function getCochangeStats(repoDir, historyRef, maxCommits, maxCommitFiles) {
  const resolvedSha = execFileSync(
    'git',
    ['-C', repoDir, 'rev-parse', '--verify', `${historyRef}^{commit}`],
    { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim();

  const cacheKey = `${repoDir}::${resolvedSha}::${maxCommits}::${maxCommitFiles}`;
  if (_graphCache.has(cacheKey)) {
    const hit = _graphCache.get(cacheKey);
    // Refresh LRU order
    _graphCache.delete(cacheKey);
    _graphCache.set(cacheKey, hit);
    return hit;
  }

  const raw = execFileSync(
    'git',
    ['-C', repoDir, 'log', resolvedSha, '--no-merges', `-n`, String(maxCommits), '--pretty=format:@@@', '--name-only'],
    { encoding: 'utf8', maxBuffer: 12 * 1024 * 1024, timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] },
  );

  const fileCounts = new Map(); // file -> commit count
  const pairCounts = new Map(); // file -> Map(partner -> count)

  for (const block of raw.split('@@@')) {
    const files = [...new Set(
      block
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((f) => f && !isIgnoredPath(f)),
    )];
    if (files.length < 2 || files.length > maxCommitFiles) continue;

    for (let i = 0; i < files.length; i += 1) {
      const a = files[i];
      fileCounts.set(a, (fileCounts.get(a) || 0) + 1);
      let partners = pairCounts.get(a);
      if (!partners) {
        partners = new Map();
        pairCounts.set(a, partners);
      }
      for (let j = 0; j < files.length; j += 1) {
        if (i === j) continue;
        const b = files[j];
        partners.set(b, (partners.get(b) || 0) + 1);
      }
    }
  }

  const stats = { fileCounts, pairCounts };
  if (_graphCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = _graphCache.keys().next().value;
    if (oldestKey) _graphCache.delete(oldestKey);
  }
  _graphCache.set(cacheKey, stats);
  return stats;
}

export function computeCochangeHints(repoDir, changedFiles, opts = {}) {
  try {
    if (!repoDir || !Array.isArray(changedFiles) || changedFiles.length === 0) return [];
    if (!existsSync(join(repoDir, '.git'))) return [];

    const maxCommits = Number.isInteger(opts.maxCommits) ? opts.maxCommits : 500;
    const maxCommitFiles = Number.isInteger(opts.maxCommitFiles) ? opts.maxCommitFiles : 25;
    const minCount = Number.isInteger(opts.minCount) ? opts.minCount : 3;
    const minProbability = typeof opts.minProbability === 'number' ? opts.minProbability : 0.6;
    const maxHints = Number.isInteger(opts.maxHints) ? opts.maxHints : 5;
    const historyRef = opts.historyRef || 'HEAD';

    const { fileCounts, pairCounts } = getCochangeStats(repoDir, historyRef, maxCommits, maxCommitFiles);
    const touchedSet = new Set(changedFiles.map((f) => String(f).trim()).filter(Boolean));
    const bestByMissing = new Map();

    for (const edited of touchedSet) {
      if (isIgnoredPath(edited)) continue;
      const editedCount = fileCounts.get(edited) || 0;
      if (editedCount < minCount) continue;
      const partners = pairCounts.get(edited);
      if (!partners) continue;

      for (const [missing, cochangeCount] of partners.entries()) {
        if (touchedSet.has(missing) || isIgnoredPath(missing)) continue;
        if (cochangeCount < minCount) continue;
        const probability = cochangeCount / editedCount;
        if (probability < minProbability) continue;
        // Skip deleted or renamed files no longer present in the repo
        if (!existsSync(join(repoDir, missing))) continue;

        const prev = bestByMissing.get(missing);
        if (!prev || probability > prev.probability || (probability === prev.probability && cochangeCount > prev.cochangeCount)) {
          const pct = Math.round(probability * 100);
          bestByMissing.set(missing, {
            edited,
            missing,
            probability: Math.round(probability * 100) / 100,
            cochangeCount,
            editedCount,
            message: `${edited} co-changed with ${missing} in ${pct}% (${cochangeCount}/${editedCount}) of recent commits — verify it does not need an update.`,
          });
        }
      }
    }

    return [...bestByMissing.values()]
      .sort((a, b) =>
        (b.probability - a.probability)
        || (b.cochangeCount - a.cochangeCount)
        || (Number(TEST_FILE_RE.test(b.missing)) - Number(TEST_FILE_RE.test(a.missing)))
        || a.missing.localeCompare(b.missing),
      )
      .slice(0, maxHints);
  } catch {
    // Strictly non-blocking advisory: never fail or slow down PoW submission
    return [];
  }
}

export function clearCochangeCache() {
  _graphCache.clear();
}
