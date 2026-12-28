import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ControlPlane } from '../src/mcp/server.mjs';
import { computeCochangeHints, clearCochangeCache } from '../src/mcp/cochange.mjs';

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-cochange-'));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@wrkl.dev');
  git('config', 'user.name', 'wrkl test');

  const writeAndCommit = (files, msg) => {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      git('add', rel);
    }
    git('commit', '-m', msg, '-q');
    return git('rev-parse', 'HEAD');
  };

  return { dir, git, writeAndCommit };
}

test('19. Git Co-Change Coupling Hints: non-blocking PoW & reviewer advisory with zero Turn-1 bloat', () => {
  clearCochangeCache();
  const { dir, git, writeAndCommit } = makeTempRepo();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-cochange-mcp-'));

  try {
    // Build 4 historical commits co-changing core.ts + core.test.ts (100% coupling, count=4)
    // Plus a deleted legacy file that should never be suggested once removed
    writeAndCommit({
      'src/core.ts': 'export const v = 1;\n',
      'src/core.test.ts': 'assert(v === 1);\n',
      'src/deleted-old.ts': 'legacy 1\n',
    }, 'feat: v1');
    writeAndCommit({
      'src/core.ts': 'export const v = 2;\n',
      'src/core.test.ts': 'assert(v === 2);\n',
      'src/deleted-old.ts': 'legacy 2\n',
    }, 'feat: v2');
    writeAndCommit({
      'src/core.ts': 'export const v = 3;\n',
      'src/core.test.ts': 'assert(v === 3);\n',
      'src/deleted-old.ts': 'legacy 3\n',
    }, 'feat: v3');
    // Delete legacy file
    git('rm', '-q', 'src/deleted-old.ts');
    git('commit', '-m', 'chore: remove legacy file', '-q');

    // Add 3 bulk >25-file commits pairing src/bulk.ts with src/bulk-noise.ts (must be ignored!)
    for (let c = 1; c <= 3; c += 1) {
      const bulkFiles = { 'src/bulk.ts': `b=${c}\n`, 'src/bulk-noise.ts': `n=${c}\n` };
      for (let i = 1; i <= 26; i += 1) bulkFiles[`src/gen/f${i}.ts`] = `g=${c}-${i}\n`;
      writeAndCommit(bulkFiles, `chore: bulk reformat ${c}`);
    }

    // 4th clean co-change commit so baseSha has clean history
    const baseSha = writeAndCommit({
      'src/core.ts': 'export const v = 4;\n',
      'src/core.test.ts': 'assert(v === 4);\n',
    }, 'feat: v4');

    // Direct helper check: bulk commit (>25 files) produces ZERO hints
    assert.deepEqual(computeCochangeHints(dir, ['src/bulk.ts'], { historyRef: baseSha }), []);

    // Direct helper check: editing only src/core.ts flags src/core.test.ts and ignores deleted-old.ts
    const directHints = computeCochangeHints(dir, ['src/core.ts'], { historyRef: baseSha });
    assert.equal(directHints.length, 1);
    assert.equal(directHints[0].edited, 'src/core.ts');
    assert.equal(directHints[0].missing, 'src/core.test.ts');
    assert.equal(directHints[0].probability, 1);
    assert.equal(directHints[0].cochangeCount, 4);
    assert.match(directHints[0].message, /src\/core\.test\.ts/);

    // Direct helper check: editing BOTH src/core.ts and src/core.test.ts produces ZERO hints
    assert.deepEqual(computeCochangeHints(dir, ['src/core.ts', 'src/core.test.ts'], { historyRef: baseSha }), []);

    // Wire through full ControlPlane MCP flow
    const regDir = path.join(dataDir, 'registry');
    fs.mkdirSync(regDir, { recursive: true });
    fs.writeFileSync(path.join(regDir, 'product.json'), JSON.stringify({ name: 'test-repo', invariants: [] }));
    const plane = new ControlPlane({ dataDir, regDir, repoDir: dir });
    const st = plane.callTool('wl_story_create', {
      title: 'Co-change PoW advisory check',
      why: 'Verify non-blocking reviewer hint without Turn-1 bloat',
      tasks: [
        { title: 'Update core without test', paths: ['src/core.ts'] },
        { title: 'Update core with test', paths: ['src/core.ts', 'src/core.test.ts'] },
      ],
    });
    const [tForget, tComplete] = st.tasks;

    // Claim task 1: verify ZERO Turn-1 co-change injection on wl_context_get / wl_task_claim
    const claimRes = plane.callTool('wl_task_claim', { taskId: tForget.id, agentId: 'builder-1' });
    assert.equal(claimRes.cochangeHints, undefined);
    const ctxRes = plane.callTool('wl_context_get', { taskId: tForget.id, scope: 'src' });
    assert.equal(ctxRes.cochangeHints, undefined);

    // Commit editing ONLY src/core.ts (forgetting src/core.test.ts)
    git('checkout', '-b', 'feat/forget-test', '-q');
    const forgetSha = writeAndCommit({ 'src/core.ts': 'export const v = 5;\n' }, 'feat: v5 forgot test');

    // Submit PoW: MUST succeed (non-blocking) AND attach cochangeHints in diffAudit
    const pow1 = plane.callTool('wl_task_submit_pow', {
      taskId: tForget.id,
      agentId: 'builder-1',
      commitSha: forgetSha,
      baseSha,
      checksSummary: 'unit checks passed',
    });
    assert.equal(pow1.submitted.status, 'awaiting_review', 'Co-change hints must NEVER block PoW submission');
    assert.equal(pow1.submitted.pow.diffAudit.passed, true);
    assert.equal(pow1.submitted.pow.diffAudit.cochangeHints.length, 1);
    assert.equal(pow1.submitted.pow.diffAudit.cochangeHints[0].missing, 'src/core.test.ts');

    // Independent reviewer calls wl_task_next: receives top-level cochangeReviewHints
    const nextForReviewer = plane.callTool('wl_task_next', { agentId: 'reviewer-1' });
    assert.equal(nextForReviewer.reviewCandidates[0].id, tForget.id);
    assert.equal(nextForReviewer.cochangeReviewHints.length, 1);
    assert.match(nextForReviewer.cochangeReviewHints[0], /src\/core\.ts co-changed with src\/core\.test\.ts in 100% \(4\/4\)/);

    // Now test task 2: commit editing BOTH src/core.ts and src/core.test.ts -> ZERO hints
    git('checkout', baseSha, '-q');
    git('checkout', '-b', 'feat/with-test', '-q');
    const completeSha = writeAndCommit({
      'src/core.ts': 'export const v = 6;\n',
      'src/core.test.ts': 'assert(v === 6);\n',
    }, 'feat: v6 with test');

    plane.callTool('wl_task_claim', { taskId: tComplete.id, agentId: 'builder-2' });
    const pow2 = plane.callTool('wl_task_submit_pow', {
      taskId: tComplete.id,
      agentId: 'builder-2',
      commitSha: completeSha,
      baseSha,
      checksSummary: 'unit checks passed',
    });
    assert.equal(pow2.submitted.status, 'awaiting_review');
    assert.equal(pow2.submitted.pow.diffAudit.cochangeHints, undefined);
  } finally {
    clearCochangeCache();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
