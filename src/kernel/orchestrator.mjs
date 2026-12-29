/**
 * wrkl v2 Kernel — Multi-Repo Engineering OS Orchestrator.
 *
 * Unifies:
 * 1. Multi-Repo + Multi-Language Registry (TS monorepo + Python scraper + Go/Rust services in ONE brain)
 * 2. Fluid Resource Pool + Dynamic Team Sizing & Spawning (`sizeInitiative` + `spawnTeam` + `releaseTeam`)
 * 3. Ring-Gated CI/CD & Production Deploy Controller:
 *    - Ring 1 (staging): auto-executes deploy + health probe
 *    - Ring 2 (canary): executes canary + health probe + automatic rollback on failure
 *    - Ring 3 (production): hard human approval gate (agents cannot self-approve!)
 * 4. Standard Repo Rule Sync (`AGENTS.md` / `CLAUDE.md` synced cleanly from `.wrkl/registry`)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { RunJournal } from './run-journal.mjs';
import { stampProofNote, traceStackToProof, wrklBlame, wrklStats } from './proof-ledger.mjs';
import { attemptOptimisticMerge, checkCrossRepoContracts } from './steward.mjs';
import { createTransactionalWorkspace } from './workspace.mjs';

function execShell(cmd, cwd, timeoutMs = 60_000, extraEnv = {}) {
  return new Promise((resolveExec) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const child = spawn('sh', ['-lc', cmd], {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...extraEnv },
    });
    const finish = (ok, code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveExec({ ok, code, stdout: stdout.trim().slice(-2000), stderr: stderr.trim().slice(-2000) });
    };
    const timer = setTimeout(() => {
      if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      finish(false, 'ETIMEDOUT');
    }, timeoutMs);
    child.stdout?.on('data', (b) => { stdout += b.toString('utf8'); });
    child.stderr?.on('data', (b) => { stderr += b.toString('utf8'); });
    child.on('error', (err) => finish(false, err?.code || 1));
    child.on('close', (code) => finish(code === 0, code ?? 1));
  });
}

function detectLanguage(repoPath) {
  if (existsSync(join(repoPath, 'tsconfig.json'))) return 'typescript';
  if (existsSync(join(repoPath, 'pyproject.toml')) || existsSync(join(repoPath, 'requirements.txt'))) return 'python';
  if (existsSync(join(repoPath, 'go.mod'))) return 'go';
  if (existsSync(join(repoPath, 'Cargo.toml'))) return 'rust';
  if (existsSync(join(repoPath, 'package.json'))) return 'javascript';
  return 'unknown';
}

export class EngineeringKernel {
  constructor({ dataDir, poolCapacity = 12, defaultModels = null } = {}) {
    this.dataDir = resolve(dataDir);
    mkdirSync(this.dataDir, { recursive: true });
    this.reposFile = join(this.dataDir, 'repos.json');
    this.poolCapacity = poolCapacity;
    this.defaultModels = {
      vp: defaultModels?.vp || 'gemini-neon-high',
      architect: defaultModels?.architect || 'gpt-6.3-astra',
      builder: defaultModels?.builder || 'gpt-6.2-sol',
      reviewer: defaultModels?.reviewer || 'deepseek-v4-pro',
    };
    this.journal = new RunJournal(join(this.dataDir, 'kernel.sqlite'));
  }

  close() {
    this.journal.close();
  }

  // --- 1. Multi-Repo Registry ---

  loadRepos() {
    if (!existsSync(this.reposFile)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.reposFile, 'utf8'));
      return Array.isArray(parsed.repos) ? parsed.repos : [];
    } catch {
      return [];
    }
  }

  saveRepos(repos) {
    writeFileSync(this.reposFile, JSON.stringify({ schemaVersion: 1, repos }, null, 2) + '\n');
  }

  registerRepo({ id, name = null, path: repoPath, language = null, defaultBranch = 'main', verifyCommand = null, deploy = {} }) {
    if (!id || !repoPath) throw new Error('registerRepo requires `id` and `path`.');
    const absPath = resolve(repoPath);
    const repos = this.loadRepos();
    const entry = {
      id: String(id).trim(),
      name: name || id,
      path: absPath,
      language: language || detectLanguage(absPath),
      defaultBranch,
      verifyCommand,
      deploy: {
        staging: deploy.staging || null,       // Ring 1: { command, healthCheck }
        canary: deploy.canary || null,         // Ring 2: { command, healthCheck, rollbackCommand }
        production: deploy.production || null, // Ring 3: { command, healthCheck, rollbackCommand }
      },
      registeredAt: new Date().toISOString(),
    };
    const idx = repos.findIndex((r) => r.id === entry.id);
    if (idx >= 0) repos[idx] = entry;
    else repos.push(entry);
    this.saveRepos(repos);
    return entry;
  }

  getRepo(repoId) {
    const r = this.loadRepos().find((x) => x.id === repoId);
    if (!r) throw new Error(`Unknown repoId: ${repoId}`);
    return r;
  }

  // --- 2. Dynamic Sizing & Fluid Team Provisioning ---

  sizeInitiative({ title, repoIds = [], estimatedTasks = 3, riskLevel = 'normal', budgetCapUsd = 0 } = {}) {
    const pool = this.journal.poolStatus(this.poolCapacity);
    const multiRepo = repoIds.length > 1;
    let sizeTier = 'S';
    if (estimatedTasks >= 7 || riskLevel === 'high' || repoIds.length >= 3) sizeTier = 'L';
    else if (estimatedTasks >= 3 || multiRepo) sizeTier = 'M';

    // Pull empirical best builder model if we have telemetry on the primary repo language
    let primaryLang = null;
    if (repoIds.length) {
      try { primaryLang = this.getRepo(repoIds[0]).language; } catch {}
    }
    const empirical = this.journal.recommendModel({ language: primaryLang });
    const builderModel = empirical.recommended?.model || this.defaultModels.builder;

    const specs = [];
    if (sizeTier === 'S') {
      specs.push({ role: 'builder', model: builderModel });
      specs.push({ role: 'reviewer', model: this.defaultModels.reviewer });
    } else if (sizeTier === 'M') {
      specs.push({ role: 'vp', model: this.defaultModels.vp });
      specs.push({ role: 'builder', model: builderModel });
      specs.push({ role: 'builder', model: builderModel });
      specs.push({ role: 'reviewer', model: this.defaultModels.reviewer });
    } else {
      specs.push({ role: 'vp', model: this.defaultModels.vp });
      specs.push({ role: 'architect', model: this.defaultModels.architect });
      specs.push({ role: 'builder', model: builderModel });
      specs.push({ role: 'builder', model: builderModel });
      specs.push({ role: 'builder', model: builderModel });
      specs.push({ role: 'reviewer', model: this.defaultModels.reviewer });
    }

    const estUsd = sizeTier === 'S' ? 4 : sizeTier === 'M' ? 15 : 40;
    return {
      title,
      sizeTier,
      repos: repoIds,
      recommendedTeam: specs,
      estimatedCostUsd: estUsd,
      suggestedBudgetCapUsd: budgetCapUsd || Math.round(estUsd * 1.5),
      empiricalModelUsed: Boolean(empirical.recommended),
      poolAvailable: pool.available,
      canFitNow: pool.available >= specs.length,
    };
  }

  startInitiativeAndLeaseTeam({ cxoId = 'cxo-primary', initiative, title, repoIds = [], sizeTier = null, teamSpecs = null, budgetCapUsd = 0, estimatedTasks = 3 } = {}) {
    const sized = this.sizeInitiative({ title, repoIds, estimatedTasks, budgetCapUsd });
    const chosenTier = sizeTier || sized.sizeTier;
    const specs = Array.isArray(teamSpecs) && teamSpecs.length ? teamSpecs : sized.recommendedTeam;
    const run = this.journal.createRun({
      cxoId,
      initiative: initiative || title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32),
      title,
      sizeTier: chosenTier,
      budgetCapUsd: Number(budgetCapUsd || 0),
      repos: repoIds,
    });
    const leases = this.journal.leaseTeam({ runId: run.id, specs, poolCapacity: this.poolCapacity, actor: cxoId });
    return { run: this.journal.getRun(run.id), leases, pool: this.journal.poolStatus(this.poolCapacity) };
  }

  // --- 3. Transactional Workspace & Optimistic Merge with Proof Stamping ---

  async openWorkspace({ runId, repoId, workerId = 'worker-1', ref = 'HEAD', proxyUrl = 'http://127.0.0.1:4311/v1' }) {
    const repo = this.getRepo(repoId);
    const ws = await createTransactionalWorkspace({
      repoDir: repo.path,
      ref,
      runId,
      workerId,
      proxyUrl,
    });
    this.journal.appendEvent({
      runId,
      kind: 'workspace_opened',
      actor: workerId,
      payload: { repoId, strategy: ws.strategy, createMs: ws.createMs, ports: ws.ports, strippedSecretsCount: ws.strippedSecretsCount },
    });
    return ws;
  }

  async mergeAndStamp({
    runId,
    repoId,
    commitSha,
    targetBranch = null,
    author = 'builder',
    model = 'gpt-6.2-sol',
    reviewer = 'reviewer',
    usdCost = 0,
    mutationKillRate = null,
    mutantsTested = 0,
    resolveConflict = null,
    checksSummary = '',
    dryRun = false,
  }) {
    const repo = this.getRepo(repoId);
    const branch = targetBranch || repo.defaultBranch || 'main';
    const mergeRes = await attemptOptimisticMerge({
      repoDir: repo.path,
      targetBranch: branch,
      commitSha,
      verifyCommand: repo.verifyCommand,
      resolveConflict,
      dryRun,
    });
    if (!mergeRes.ok) {
      this.journal.appendEvent({ runId, kind: 'merge_blocked', actor: 'steward', payload: { repoId, ...mergeRes } });
      return mergeRes;
    }

    // Check Cross-Repo Contract Firewall against all other registered repos!
    const companions = this.loadRepos().filter((r) => r.id !== repoId);
    const contractCheck = checkCrossRepoContracts({
      sourceRepoDir: repo.path,
      baseSha: mergeRes.preMergeSha,
      commitSha: mergeRes.mergedSha,
      companionRepos: companions,
    });

    // Stamp cryptographic proof receipt onto git notes (`refs/notes/wrkl`)
    const proof = stampProofNote({
      repoDir: repo.path,
      commitSha: mergeRes.mergedSha,
      runId,
      author,
      model,
      reviewer,
      usdCost,
      mutationKillRate,
      mutantsTested,
      checksSummary,
    });

    // Record closed-loop Cost x Quality telemetry for future dynamic model routing
    this.journal.recordModelTelemetry({
      language: repo.language,
      model,
      runId,
      costUsd: usdCost,
      firstPassAccept: true,
      mutationKillRate,
      prodIncident: false,
    });

    this.journal.appendEvent({
      runId,
      kind: 'merge_stamped',
      actor: 'steward',
      costUsd: usdCost,
      payload: {
        repoId,
        mergedSha: mergeRes.mergedSha,
        resolutionMode: mergeRes.resolutionMode,
        proofSha256: proof.sha256,
        contractImpacts: contractCheck.impacts.length,
      },
    });

    return { ...mergeRes, proof, contractCheck };
  }

  // --- 4. Ring-Gated CI/CD Deploy Controller (Ring 1 Staging / Ring 2 Canary / Ring 3 Prod) ---

  async requestDeploy({ runId, repoId, environment = 'staging', commitSha = 'HEAD', requestedBy = 'agent', preflight = {} }) {
    const repo = this.getRepo(repoId);
    const envName = String(environment).toLowerCase();
    const ring = envName === 'production' || envName === 'prod' ? 3 : envName === 'canary' ? 2 : 1;
    const cfg = repo.deploy?.[envName === 'prod' ? 'production' : envName];
    if (!cfg || !cfg.command) {
      throw new Error(`No deploy.${envName} command configured for repo '${repoId}'.`);
    }

    // Ring 3 (Production): NEVER auto-executes — hard human approval gate!
    if (ring === 3) {
      const pending = this.journal.recordDeploy({
        runId,
        repoId,
        environment: 'production',
        ring: 3,
        commitSha,
        status: 'awaiting_approval',
        preflight,
        requestedBy,
      });
      return { ok: true, awaitingHumanApproval: true, deploy: pending };
    }

    // Ring 1 (Staging) or Ring 2 (Canary): execute immediately with health probe (+ Ring 2 auto-rollback!)
    const rec = this.journal.recordDeploy({
      runId,
      repoId,
      environment: envName,
      ring,
      commitSha,
      status: 'running',
      preflight,
      requestedBy,
      approvedBy: 'auto-ring-' + ring,
    });
    return this._executeDeployPipeline(rec, repo, cfg);
  }

  async approveProductionDeploy({ deployId, approver }) {
    if (!approver || !/^(?:owner|founder|human)/i.test(String(approver))) {
      throw new Error(`Ring-3 production deploy approval requires a human owner/founder identity (got '${approver}').`);
    }
    const rec = this.journal.getDeploy(deployId);
    if (!rec) throw new Error(`Unknown deployId: ${deployId}`);
    if (rec.status !== 'awaiting_approval') {
      throw new Error(`Deploy ${deployId} is '${rec.status}', not awaiting_approval.`);
    }
    const repo = this.getRepo(rec.repoId);
    const cfg = repo.deploy?.production;
    if (!cfg?.command) throw new Error(`No deploy.production command configured for '${rec.repoId}'.`);
    this.journal.updateDeploy(deployId, { status: 'running', approvedBy: approver });
    return this._executeDeployPipeline(this.journal.getDeploy(deployId), repo, cfg);
  }

  async _executeDeployPipeline(rec, repo, cfg) {
    const depRes = await execShell(cfg.command, repo.path, 120_000, {
      WRKL_DEPLOY_ID: rec.id,
      WRKL_RUN_ID: rec.runId,
      WRKL_COMMIT_SHA: rec.commitSha,
      WRKL_DEPLOY_ENV: rec.environment,
    });
    if (!depRes.ok) {
      const failed = this.journal.updateDeploy(rec.id, { status: 'failed', output: { deploy: depRes } });
      return { ok: false, deploy: failed };
    }

    if (cfg.healthCheck) {
      const hcRes = await execShell(cfg.healthCheck, repo.path, 30_000, { WRKL_DEPLOY_ENV: rec.environment });
      if (!hcRes.ok) {
        let rbRes = null;
        if (cfg.rollbackCommand) {
          rbRes = await execShell(cfg.rollbackCommand, repo.path, 60_000, { WRKL_DEPLOY_ENV: rec.environment });
        }
        const rolled = this.journal.updateDeploy(rec.id, {
          status: cfg.rollbackCommand ? 'rolled_back' : 'health_failed',
          output: { deploy: depRes, healthCheck: hcRes, rollback: rbRes },
        });
        return { ok: false, autoRolledBack: Boolean(cfg.rollbackCommand && rbRes?.ok), deploy: rolled };
      }
      const okRec = this.journal.updateDeploy(rec.id, { status: 'deployed', output: { deploy: depRes, healthCheck: hcRes } });
      return { ok: true, deploy: okRec };
    }

    const okRec = this.journal.updateDeploy(rec.id, { status: 'deployed', output: { deploy: depRes } });
    return { ok: true, deploy: okRec };
  }

  // --- 5. Production Error Self-Healing Triage (Stack Trace -> wrkl blame -> Telemetry Penalty) ---

  ingestProdIncident({ repoId, stackTrace, errorSummary = '' }) {
    const repo = this.getRepo(repoId);
    const trace = traceStackToProof(repo.path, stackTrace);
    if (trace.matched && trace.attribution?.model && trace.attribution.model !== 'human') {
      this.journal.recordModelTelemetry({
        language: repo.language,
        model: trace.attribution.model,
        runId: trace.attribution.runId,
        costUsd: 0,
        firstPassAccept: false,
        mutationKillRate: trace.attribution.mutationKillRate,
        prodIncident: true,
      });
    }
    return {
      repoId,
      errorSummary,
      trace,
      triageAction: trace.matched
        ? `Traced to ${trace.file}:${trace.line} (commit ${trace.attribution.commitSha}, model ${trace.attribution.model}, run ${trace.attribution.runId || 'n/a'}).`
        : 'No in-repo stack frame matched.',
    };
  }

  blame(repoId, filePath) {
    return wrklBlame(this.getRepo(repoId).path, filePath);
  }

  stats(repoId, opts = {}) {
    return wrklStats(this.getRepo(repoId).path, opts);
  }
}

/**
 * Sync `.wrkl/registry` decisions & recurring pitfalls cleanly into `AGENTS.md` / `CLAUDE.md`
 * inside a bounded HTML comment block so user-authored sections are never overwritten.
 */
export function syncRepoRuleFiles({ repoDir, decisions = [], pitfalls = [], targets = ['AGENTS.md', 'CLAUDE.md'] } = {}) {
  const START = '<!-- wrkl:sync:start -->';
  const END = '<!-- wrkl:sync:end -->';
  const lines = [
    START,
    '## wrkl Synchronized Engineering Guardrails (auto-managed)',
    '',
  ];
  if (decisions.length) {
    lines.push('### Locked Decisions');
    for (const d of decisions.slice(0, 20)) {
      lines.push(`- **[${d.scope || 'global'}] ${d.title}:** ${d.decision}`);
    }
    lines.push('');
  }
  if (pitfalls.length) {
    lines.push('### Recurring Pitfalls (Never Repeat)');
    for (const p of pitfalls.slice(0, 20)) {
      lines.push(`- **[${p.scope || 'global'}] ${p.symptom}:** ${p.rule}`);
    }
    lines.push('');
  }
  lines.push(END);
  const block = lines.join('\n');

  const updated = [];
  for (const rel of targets) {
    const abs = join(resolve(repoDir), rel);
    if (existsSync(abs)) {
      const prev = readFileSync(abs, 'utf8');
      const re = new RegExp(`${START}[\\s\\S]*?${END}`, 'm');
      const next = re.test(prev) ? prev.replace(re, block) : `${prev.trimEnd()}\n\n${block}\n`;
      writeFileSync(abs, next, 'utf8');
    } else {
      writeFileSync(abs, `# Engineering Rules\n\n${block}\n`, 'utf8');
    }
    updated.push(rel);
  }
  return { updated, decisionsSynced: decisions.length, pitfallsSynced: pitfalls.length };
}
