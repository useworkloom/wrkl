import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  EngineeringKernel,
  RunJournal,
  attemptOptimisticMerge,
  buildZeroSecretEnv,
  checkCrossRepoContracts,
  createTransactionalWorkspace,
  readProofNote,
  stampProofNote,
  syncRepoRuleFiles,
  traceStackToProof,
  wrklBlame,
  wrklStats,
} from '../src/kernel/index.mjs';
import { ControlPlane, handleJsonRpcAsync } from '../src/mcp/server.mjs';

function makeGitRepo(prefix = 'wrkl-v2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'dev@wrkl.dev');
  git('config', 'user.name', 'wrkl dev');
  const commit = (files, msg) => {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
      git('add', rel);
    }
    git('commit', '-m', msg, '-q');
    return git('rev-parse', 'HEAD');
  };
  return { dir, git, commit };
}

test('21. wrkl v2 Transactional Kernel: durable SQLite replay, CoW zero-secret workspace, optimistic steward, multi-repo firewall, Ring-1/2/3 deploys & git-notes blame', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-kernel-suite-'));
  const apiRepo = makeGitRepo('wrkl-v2-api-');
  const pyRepo = makeGitRepo('wrkl-v2-py-');

  try {
    // 1. Durable SQLite WAL Run Journal: crash recovery & idempotent step replay + hard budget cap
    const dbPath = path.join(tmpRoot, 'durable.sqlite');
    let journal = new RunJournal(dbPath);
    const run = journal.createRun({ cxoId: 'cxo-product', initiative: 'vault-v2', title: 'Vault Sync', sizeTier: 'M', budgetCapUsd: 10.0, repos: ['api', 'scraper'] });

    let step1ExecCount = 0;
    const s1 = await journal.step(run.id, 'plan:spec', { actor: 'cxo-product' }, async () => {
      step1ExecCount += 1;
      return { value: { tasks: 4 }, costUsd: 1.5 };
    });
    assert.equal(s1.replayed, false);
    assert.equal(step1ExecCount, 1);

    // Simulate hard process crash & restart (close + reopen SQLite WAL)
    journal.close();
    journal = new RunJournal(dbPath);

    const s1Replay = await journal.step(run.id, 'plan:spec', { actor: 'cxo-product' }, async () => {
      step1ExecCount += 1;
      return { value: { tasks: 999 }, costUsd: 5.0 };
    });
    assert.equal(s1Replay.replayed, true, 'Crashed step must replay from SQLite WAL without re-executing');
    assert.equal(step1ExecCount, 1, 'Side-effect function must NEVER execute twice');
    assert.equal(s1Replay.value.tasks, 4);
    assert.equal(journal.getRun(run.id).spentUsd, 1.5);

    // Hard budget cap enforcement
    await assert.rejects(
      () => journal.step(run.id, 'overspend', { actor: 'builder' }, async () => ({ value: {}, costUsd: 9.0 })),
      /budget cap exceeded/,
    );
    journal.close();

    // 2. Transactional CoW Workspace + Auto Port Isolation + Zero-Secret Wire Env
    apiRepo.commit({
      'package.json': JSON.stringify({ name: 'api', type: 'module' }),
      'tsconfig.json': '{}',
      'src/app.ts': [
        'import { health } from "./health";',
        '',
        'export function registerRoutes(app: any) {',
        '  app.get("/api/health", health);',
        '}',
        '',
      ].join('\n'),
    }, 'chore: init api');

    pyRepo.commit({
      'requirements.txt': 'httpx==0.27.0\n',
      'vault_client.py': [
        'ENDPOINT = "/api/console/vault/sync"',
        'HEADER = "x-vault-hmac"',
        'def fetch_keys():',
        '    return ENDPOINT, HEADER',
        '',
      ].join('\n'),
    }, 'chore: init python scraper');

    // Inject fake host secrets to prove buildZeroSecretEnv strips EVERY real credential!
    const fakeHostEnv = {
      PATH: process.env.PATH,
      OPENAI_API_KEY: 'sk-real-super-secret',
      ANTHROPIC_API_KEY: 'sk-ant-real-secret',
      AZURE_OPENAI_API_KEY: 'azure-real-key',
      GITHUB_TOKEN: 'ghp_realtoken123456',
      STRIPE_SECRET_KEY: 'sk_live_secret',
    };
    const zeroSec = buildZeroSecretEnv({ baseEnv: fakeHostEnv, runId: 'run-sec', workerId: 'w1' });
    assert.ok(zeroSec.strippedKeys.includes('OPENAI_API_KEY'));
    assert.ok(zeroSec.strippedKeys.includes('GITHUB_TOKEN'));
    assert.equal(zeroSec.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(zeroSec.env.GITHUB_TOKEN, undefined);
    assert.match(zeroSec.env.OPENAI_API_KEY, /^wrkl_stub_run-sec_/);
    assert.equal(zeroSec.env.WRKL_SANDBOX_ZERO_SECRET, '1');

    // Open 2 parallel transactional workspaces -> verify distinct ports + clean rollback
    const [wsA, wsB] = await Promise.all([
      createTransactionalWorkspace({ repoDir: apiRepo.dir, runId: 'run-1', workerId: 'agent-a' }),
      createTransactionalWorkspace({ repoDir: apiRepo.dir, runId: 'run-1', workerId: 'agent-b' }),
    ]);
    try {
      const allPorts = new Set([wsA.ports.web, wsA.ports.api, wsA.ports.db, wsB.ports.web, wsB.ports.api, wsB.ports.db]);
      assert.equal(allPorts.size, 6, 'Parallel workspaces must get 6 strictly distinct ports');
      fs.writeFileSync(path.join(wsA.workDir, 'dirty.tmp'), 'bad edit');
      wsA.rollback();
      assert.equal(fs.existsSync(path.join(wsA.workDir, 'dirty.tmp')), false);
    } finally {
      wsA.destroy();
      wsB.destroy();
    }

    // 3. Optimistic Concurrency:
    //    (a) 0-token Deterministic Additive Resolver handles 2 parallel agents appending imports & routes to src/app.ts!
    const baseSha = apiRepo.git('rev-parse', 'main');
    apiRepo.git('checkout', '-b', 'feat/vault', '-q');
    const vaultSha = apiRepo.commit({
      'src/app.ts': [
        'import { health } from "./health";',
        'import { vaultSync } from "./vault";',
        '',
        'export function registerRoutes(app: any) {',
        '  app.get("/api/health", health);',
        '  app.post("/api/console/vault/sync", vaultSync);',
        '}',
        '',
      ].join('\n'),
    }, 'feat: add vault sync route');

    apiRepo.git('checkout', baseSha, '-q');
    apiRepo.git('checkout', '-b', 'feat/forms', '-q');
    const formsSha = apiRepo.commit({
      'src/app.ts': [
        'import { health } from "./health";',
        'import { formsBeacon } from "./forms";',
        '',
        'export function registerRoutes(app: any) {',
        '  app.get("/api/health", health);',
        '  app.post("/api/forms/beacon", formsBeacon);',
        '}',
        '',
      ].join('\n'),
    }, 'feat: add forms beacon route');
    apiRepo.git('checkout', 'main', '-q');

    // Merge feat/vault cleanly first, then optimistically merge conflicting feat/forms on top!
    const m1 = await attemptOptimisticMerge({ repoDir: apiRepo.dir, targetBranch: 'main', commitSha: vaultSha });
    assert.equal(m1.ok, true);
    assert.equal(m1.resolutionMode, 'clean_git_merge');

    const m2 = await attemptOptimisticMerge({ repoDir: apiRepo.dir, targetBranch: 'main', commitSha: formsSha });
    assert.equal(m2.ok, true, `Additive conflict should auto-resolve with 0 LLM tokens: ${JSON.stringify(m2)}`);
    assert.equal(m2.hadConflict, true);
    assert.equal(m2.resolutionMode, 'deterministic_additive');
    const mergedAppTs = apiRepo.git('show', 'main:src/app.ts');
    assert.match(mergedAppTs, /vaultSync/);
    assert.match(mergedAppTs, /formsBeacon/);

    //    (b) True semantic conflict invokes AI Steward callback + verifies before advancing main (and rolls back on verify fail!)
    const semBase = apiRepo.commit({ 'src/price.ts': 'export const FEE = 10;\n' }, 'feat: price base');
    apiRepo.git('checkout', '-b', 'feat/price-a', '-q');
    const pA = apiRepo.commit({ 'src/price.ts': 'export const FEE = 15;\n' }, 'feat: bump fee 15');
    apiRepo.git('checkout', semBase, '-q');
    apiRepo.git('checkout', '-b', 'feat/price-b', '-q');
    const pB = apiRepo.commit({ 'src/price.ts': 'export const FEE = 20;\n' }, 'feat: bump fee 20');
    apiRepo.git('checkout', 'main', '-q');
    await attemptOptimisticMerge({ repoDir: apiRepo.dir, targetBranch: 'main', commitSha: pA });

    // Failing verify must roll back and leave main untouched!
    const badVerify = await attemptOptimisticMerge({
      repoDir: apiRepo.dir,
      targetBranch: 'main',
      commitSha: pB,
      resolveConflict: async () => 'export const FEE = 25;\n',
      verifyCommand: 'exit 1',
    });
    assert.equal(badVerify.ok, false);
    assert.equal(badVerify.status, 'verify_failed_rolled_back');
    assert.equal(apiRepo.git('show', 'main:src/price.ts').trim(), 'export const FEE = 15;');

    // Passing verify with AI Steward commits & advances main!
    const goodSteward = await attemptOptimisticMerge({
      repoDir: apiRepo.dir,
      targetBranch: 'main',
      commitSha: pB,
      resolveConflict: async ({ hunks }) => {
        assert.equal(hunks.length, 1);
        return 'export const FEE = 20;\n';
      },
      verifyCommand: 'node -e "process.exit(0)"',
    });
    assert.equal(goodSteward.ok, true);
    assert.equal(goodSteward.resolutionMode, 'ai_steward');
    assert.equal(apiRepo.git('show', 'main:src/price.ts').trim(), 'export const FEE = 20;');

    // 4. Full EngineeringKernel: Multi-Repo + Fluid Team Pool + Cross-Repo Contract Firewall + Ring-1/2/3 Deploys + Proof Ledger + Prod Trace!
    const kernel = new EngineeringKernel({ dataDir: path.join(tmpRoot, 'kernel-data'), poolCapacity: 6 });
    try {
      const rApi = kernel.registerRepo({
        id: 'api',
        path: apiRepo.dir,
        defaultBranch: 'main',
        deploy: {
          staging: { command: 'echo "staging deployed"', healthCheck: 'echo "ok"' },
          canary: { command: 'echo "canary deployed"', healthCheck: 'exit 1', rollbackCommand: 'echo "canary rolled back"' },
          production: { command: 'echo "prod deployed"', healthCheck: 'echo "prod ok"' },
        },
      });
      const rPy = kernel.registerRepo({ id: 'scraper', path: pyRepo.dir, defaultBranch: 'main' });
      assert.equal(rApi.language, 'typescript');
      assert.equal(rPy.language, 'python');

      // Multi-CXO Fluid Team Spawning & Pool Accounting
      const init1 = kernel.startInitiativeAndLeaseTeam({
        cxoId: 'cxo-product',
        title: 'Vault + Scraper Sync',
        repoIds: ['api', 'scraper'],
        estimatedTasks: 4,
        budgetCapUsd: 25,
      });
      assert.equal(init1.run.sizeTier, 'M');
      assert.equal(init1.leases.length, 4);
      assert.equal(init1.pool.available, 2);

      // Second concurrent CXO leases remaining 2 slots cleanly!
      const init2 = kernel.startInitiativeAndLeaseTeam({
        cxoId: 'cxo-growth',
        title: 'Quick Hotfix',
        repoIds: ['scraper'],
        estimatedTasks: 1,
        budgetCapUsd: 5,
      });
      assert.equal(init2.run.sizeTier, 'S');
      assert.equal(init2.pool.available, 0);

      // Third CXO blocked cleanly until pool slots release
      assert.throws(() => kernel.startInitiativeAndLeaseTeam({ cxoId: 'cxo-3', title: 'Too Many', repoIds: ['api'], estimatedTasks: 1 }), /pool capacity exceeded/);

      // Completing run 2 returns its 2 slots back to the Fluid Pool!
      kernel.journal.setRunStatus(init2.run.id, 'completed', 'cxo-growth');
      assert.equal(kernel.journal.poolStatus(6).available, 2);

      // Merge a contract-changing commit in `api` -> Cross-Repo Firewall flags `scraper/vault_client.py` AND stamps `git notes --ref=wrkl`!
      const curMain = apiRepo.git('rev-parse', 'main');
      apiRepo.git('checkout', '-b', 'feat/vault-hmac', '-q');
      const hmacSha = apiRepo.commit({
        'src/vault-auth.ts': [
          'export const SYNC_PATH = "/api/console/vault/sync";',
          'export const HMAC_HEADER = "x-vault-hmac";',
          'export function verifyVault() { return true; }',
          '',
        ].join('\n'),
      }, 'feat: add vault hmac auth');
      apiRepo.git('checkout', 'main', '-q');

      const merged = await kernel.mergeAndStamp({
        runId: init1.run.id,
        repoId: 'api',
        commitSha: hmacSha,
        author: 'codex-hotel',
        model: 'gpt-6.2-sol',
        reviewer: 'agy-vp-2',
        usdCost: 0.72,
        mutationKillRate: 0.95,
        mutantsTested: 6,
      });
      assert.equal(merged.ok, true);
      assert.equal(merged.proof.verified !== false, true);
      assert.equal(merged.contractCheck.impacts.length, 1, 'Cross-Repo Contract Firewall must flag python scraper');
      assert.equal(merged.contractCheck.impacts[0].repoId, 'scraper');

      // Checkout main working tree to merged commit so blame reads working file cleanly
      apiRepo.git('reset', '--hard', 'main', '-q');

      // Verify `git notes --ref=wrkl` integrity + `wrkl blame` + `wrkl stats`
      const note = readProofNote(apiRepo.dir, merged.mergedSha);
      assert.equal(note.verified, true);
      assert.equal(note.model, 'gpt-6.2-sol');
      assert.equal(note.mutationKillRate, 0.95);

      // Stamp the leaf commit too so blame on src/vault-auth.ts sees exact AI attribution
      stampProofNote({ repoDir: apiRepo.dir, commitSha: hmacSha, runId: init1.run.id, author: 'codex-hotel', model: 'gpt-6.2-sol', reviewer: 'agy-vp-2', usdCost: 0.72, mutationKillRate: 0.95, mutantsTested: 6 });
      const blamed = wrklBlame(apiRepo.dir, 'src/vault-auth.ts');
      assert.equal(blamed.aiLines, 3);
      assert.equal(blamed.lines[0].model, 'gpt-6.2-sol');
      assert.equal(blamed.lines[0].verified, true);

      const stats = wrklStats(apiRepo.dir);
      assert.ok(stats.aiCommits >= 1);
      assert.equal(stats.byModel[0].model, 'gpt-6.2-sol');

      // Closed-loop Production Error -> Stack Trace -> wrkl blame -> Model Telemetry
      const inc = kernel.ingestProdIncident({
        repoId: 'api',
        errorSummary: 'TypeError in verifyVault',
        stackTrace: 'TypeError: boom\n    at verifyVault (src/vault-auth.ts:3:10)',
      });
      assert.equal(inc.trace.matched, true);
      assert.equal(inc.trace.attribution.model, 'gpt-6.2-sol');
      assert.equal(inc.trace.attribution.runId, init1.run.id);

      // Closed-loop Cost x Quality Model Routing Recommender
      kernel.journal.recordModelTelemetry({ language: 'python', model: 'gpt-6.2-sol', costUsd: 0.65, firstPassAccept: true, mutationKillRate: 0.92 });
      kernel.journal.recordModelTelemetry({ language: 'python', model: 'gpt-6.3-astra', costUsd: 3.80, firstPassAccept: true, mutationKillRate: 0.88 });
      const rec = kernel.journal.recommendModel({ language: 'python' });
      assert.equal(rec.recommended.model, 'gpt-6.2-sol', 'Empirical Cost x Quality recommender must prefer higher quality-per-dollar model');

      // Ring 1 (Staging auto) + Ring 2 (Canary auto-rollback on failed probe) + Ring 3 (Prod hard human gate)
      const r1 = await kernel.requestDeploy({ runId: init1.run.id, repoId: 'api', environment: 'staging', commitSha: merged.mergedSha, requestedBy: 'codex-hotel' });
      assert.equal(r1.ok, true);
      assert.equal(r1.deploy.status, 'deployed');

      const r2 = await kernel.requestDeploy({ runId: init1.run.id, repoId: 'api', environment: 'canary', commitSha: merged.mergedSha, requestedBy: 'codex-hotel' });
      assert.equal(r2.ok, false);
      assert.equal(r2.autoRolledBack, true);
      assert.equal(r2.deploy.status, 'rolled_back');

      const r3 = await kernel.requestDeploy({ runId: init1.run.id, repoId: 'api', environment: 'production', commitSha: merged.mergedSha, requestedBy: 'codex-hotel' });
      assert.equal(r3.awaitingHumanApproval, true);
      assert.equal(r3.deploy.status, 'awaiting_approval');

      // Agent self-approval MUST fail; owner approval succeeds!
      await assert.rejects(() => kernel.approveProductionDeploy({ deployId: r3.deploy.id, approver: 'codex-hotel' }), /human owner\/founder/);
      const r3Done = await kernel.approveProductionDeploy({ deployId: r3.deploy.id, approver: 'owner' });
      assert.equal(r3Done.ok, true);
      assert.equal(r3Done.deploy.status, 'deployed');

      // 5. AGENTS.md / CLAUDE.md Non-Destructive Rule Sync
      fs.writeFileSync(path.join(apiRepo.dir, 'AGENTS.md'), '# Custom User Rules\nKeep me intact.\n');
      const synced = syncRepoRuleFiles({
        repoDir: apiRepo.dir,
        decisions: [{ scope: 'api', title: 'Use vault', decision: 'Always load keys from Vault.' }],
        pitfalls: [{ scope: 'global', symptom: 'Weak boundary test', rule: 'Run wrkl mutate on boundary checks.' }],
      });
      assert.deepEqual(synced.updated, ['AGENTS.md', 'CLAUDE.md']);
      const agentsMd = fs.readFileSync(path.join(apiRepo.dir, 'AGENTS.md'), 'utf8');
      assert.match(agentsMd, /Keep me intact\./);
      assert.match(agentsMd, /Always load keys from Vault\./);

      // 6. Verify MCP JSON-RPC exposure of `wl_kernel_*` tools
      const regDir = path.join(tmpRoot, 'reg');
      fs.mkdirSync(regDir, { recursive: true });
      fs.writeFileSync(path.join(regDir, 'product.json'), JSON.stringify({ name: 'test', invariants: [] }));
      const plane = new ControlPlane({ dataDir: path.join(tmpRoot, 'mcp-data'), regDir, repoDir: apiRepo.dir });
      const rpcReg = await handleJsonRpcAsync(plane, {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'wl_kernel_repo_register', arguments: { id: 'api', path: apiRepo.dir } },
      });
      assert.equal(JSON.parse(rpcReg.result.content[0].text).language, 'typescript');
      const rpcBlame = await handleJsonRpcAsync(plane, {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'wl_kernel_blame', arguments: { filePath: 'src/vault-auth.ts' } },
      });
      assert.equal(JSON.parse(rpcBlame.result.content[0].text).aiLines, 3);
      if (plane._kernel) plane._kernel.close();
    } finally {
      kernel.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(apiRepo.dir, { recursive: true, force: true });
    fs.rmSync(pyRepo.dir, { recursive: true, force: true });
  }
});
