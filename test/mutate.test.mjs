import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ControlPlane, handleJsonRpcAsync } from '../src/mcp/server.mjs';
import { buildMutantSchemata, planDiffMutants, runDiffMutationGate } from '../src/mcp/mutate.mjs';

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-mutate-test-'));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@wrkl.dev');
  git('config', 'user.name', 'wrkl test');

  const commitFiles = (files, msg) => {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      git('add', rel);
    }
    git('commit', '-m', msg, '-q');
    return git('rev-parse', 'HEAD');
  };

  return { dir, git, commitFiles };
}

test('20. Diff-Scoped Mutation Proof Gate: catches weak theater tests, surfaces reviewer hints, and passes hardened tests', async () => {
  const { dir, git, commitFiles } = makeTempRepo();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-mutate-mcp-'));

  try {
    const baseSha = commitFiles({
      'package.json': JSON.stringify({ name: 'mutate-demo', type: 'module' }, null, 2),
      'src/access.mjs': 'export function ping() { return "ok"; }\n',
    }, 'chore: init');

    // Commit 1: Add real auth + boundary logic with a WEAK "theater" test (only tests happy path, ignores boundary & non-admin)
    git('checkout', '-b', 'feat/weak-test', '-q');
    const weakSha = commitFiles({
      'src/access.mjs': [
        'export function canApprove(role, amount) {',
        '  if (role !== "admin" && amount > 100) {',
        '    return false;',
        '  }',
        '  return true;',
        '}',
        '',
      ].join('\n'),
      'test/access.test.mjs': [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { canApprove } from "../src/access.mjs";',
        '',
        'test("admin can approve small amount", () => {',
        '  assert.equal(canApprove("admin", 50), true);',
        '});',
        '',
      ].join('\n'),
    }, 'feat: add canApprove with weak test');

    // Verify fast static planner detects mutable logic points cleanly
    const plan = planDiffMutants({ repoDir: dir, baseSha, commitSha: weakSha, maxMutants: 6 });
    assert.ok(plan.mutants.length >= 3, `Expected >=3 diff mutants, got ${plan.mutants.length}`);
    assert.deepEqual(plan.testFiles, ['test/access.test.mjs']);

    // Verify buildMutantSchemata produces valid single-compile instrumented source when AST spans exist
    const sampleSrc = 'export const ok = (a, b) => a === b && b > 10;\n';
    const schemata = buildMutantSchemata(sampleSrc, [
      { start: 30, end: 33, exprStart: 28, exprEnd: 35, schemaMutated: '(a !== b)' },
      { start: 41, end: 42, exprStart: 39, exprEnd: 45, schemaMutated: '(b >= 10)' },
    ]);
    assert.match(schemata.instrumentedText, /WRKL_MUTANT_ID==='1'/);
    assert.match(schemata.instrumentedText, /WRKL_MUTANT_ID==='2'/);

    // Wire through ControlPlane + MCP async wl_mutate_diff
    const regDir = path.join(dataDir, 'registry');
    fs.mkdirSync(regDir, { recursive: true });
    fs.writeFileSync(path.join(regDir, 'product.json'), JSON.stringify({ name: 'mutate-demo', invariants: [] }));
    const plane = new ControlPlane({ dataDir, regDir, repoDir: dir });

    const st = plane.callTool('wl_story_create', {
      title: 'Approval guard',
      why: 'Verify mutation proof gate catches weak AI tests',
      tasks: [{ title: 'Implement canApprove', paths: ['src/access.mjs', 'test/access.test.mjs'] }],
    });
    const taskId = st.tasks[0].id;
    plane.callTool('wl_task_claim', { taskId, agentId: 'builder-1' });
    const pow = plane.callTool('wl_task_submit_pow', {
      taskId,
      agentId: 'builder-1',
      commitSha: weakSha,
      baseSha,
      checksSummary: 'node --test passed (1/1)',
    });
    assert.ok(pow.submitted.pow.diffAudit.mutableLogicPoints >= 3);

    // Invoke wl_mutate_diff via MCP JSON-RPC async handler
    const rpcRes = await handleJsonRpcAsync(plane, {
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'wl_mutate_diff', arguments: { taskId, maxMutants: 6 } },
    });
    const report = JSON.parse(rpcRes.result.content[0].text);
    assert.equal(report.ok, true);
    assert.equal(report.runner, 'node-test');
    assert.ok(report.survived > 0, `Weak test must leave surviving mutants (got ${JSON.stringify(report)})`);
    assert.ok(report.killRate < 1);

    // Independent reviewer calls wl_task_next and immediately sees mutationReviewHints
    const revNext = plane.callTool('wl_task_next', { agentId: 'reviewer-1' });
    assert.equal(revNext.reviewCandidates[0].id, taskId);
    assert.ok(Array.isArray(revNext.mutationReviewHints) && revNext.mutationReviewHints.length > 0);
    assert.match(revNext.mutationReviewHints[0], /src\/access\.mjs/);

    // Commit 2: Harden the test suite to test boundary (100 vs 101) and non-admin vs admin -> 100% kill rate!
    const hardSha = commitFiles({
      'test/access.test.mjs': [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { canApprove } from "../src/access.mjs";',
        '',
        'test("canApprove enforces role and exact 100 boundary", () => {',
        '  assert.equal(canApprove("admin", 50), true);',
        '  assert.equal(canApprove("admin", 500), true);',
        '  assert.equal(canApprove("member", 100), true);',
        '  assert.equal(canApprove("member", 101), false);',
        '});',
        '',
      ].join('\n'),
    }, 'test: harden boundary and role tests');

    const hardReport = await runDiffMutationGate({ repoDir: dir, baseSha, commitSha: hardSha, maxMutants: 6 });
    assert.equal(hardReport.ok, true);
    assert.ok(hardReport.totalMutants >= 3);
    assert.equal(hardReport.survived, 0, `Hardened tests must kill all mutants, surviving: ${JSON.stringify(hardReport.survivors)}`);
    assert.equal(hardReport.killRate, 1);

    // Commit 3: Zero-test high-risk logic diff triggers testCoverageWarning in wl_task_submit_pow
    git('checkout', baseSha, '-q');
    git('checkout', '-b', 'feat/no-tests', '-q');
    const noTestSha = commitFiles({
      'src/no-test.mjs': [
        'export function guard(x, y) {',
        '  if (x === "root" && y > 5) return false;',
        '  return true;',
        '}',
        '',
      ].join('\n'),
    }, 'feat: logic with zero tests');
    const st2 = plane.callTool('wl_story_create', {
      title: 'Untested logic',
      why: 'Verify testCoverageWarning',
      tasks: [{ title: 'Guard', paths: ['src/no-test.mjs'] }],
    });
    plane.callTool('wl_task_claim', { taskId: st2.tasks[0].id, agentId: 'builder-2' });
    const pow2 = plane.callTool('wl_task_submit_pow', {
      taskId: st2.tasks[0].id,
      agentId: 'builder-2',
      commitSha: noTestSha,
      baseSha,
      checksSummary: 'no unit tests added',
    });
    assert.match(pow2.submitted.pow.diffAudit.testCoverageWarning, /0 unit test files modified/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
