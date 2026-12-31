/**
 * Refinery — deterministic serialized merge queue + Sprint-Complete Verification Gate.
 * 1. Merges accepted (`closed`) tasks with a PoW commitSha one at a time onto the integration branch.
 * 2. Runs the repo's configured `refinery.verifyCommand` (polyglot: TS/JS, Rust, Go, Python, Java, Swift, Ruby, Elixir)
 *    and rolls back cleanly to `preMergeSha` on failure so trunk stays 100% green.
 * 3. On merge conflict: aborts cleanly, routes task to `needs_lead`, and posts MERGE_CONFLICT mail.
 * 4. When all coding/review/triage work is done and conflicts === 0: automatically runs the configured
 *    verification gate on the integration branch and posts `SPRINT_READY` or `INTEGRATION_FAIL` mail.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { totalmem } from 'node:os';
import { createTodoStore } from '../departments/todos.mjs';

function runCmd(cmd, args, cwd, timeout = 45_000, extraEnv = {}, onLine = null) {
  return new Promise((resolve) => {
    const MAX_BUF = 4 * 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const child = spawn(cmd, args, {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...extraEnv },
    });
    const finish = (ok, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok,
        code,
        stdout: stdout.trim(),
        stderr: (timedOut ? `[TIMEOUT after ${Math.round(timeout / 1000)}s]\n` : '') + stderr.trim(),
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
      }
      finish(false, 'ETIMEDOUT');
    }, timeout);
    const pushLines = (chunk) => {
      if (typeof onLine !== 'function') return;
      const lines = chunk.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (lines.length) onLine(lines[lines.length - 1].slice(0, 160));
    };
    child.stdout?.on('data', (b) => { const s = b.toString('utf8'); if (stdout.length < MAX_BUF) stdout += s; pushLines(s); });
    child.stderr?.on('data', (b) => { const s = b.toString('utf8'); if (stderr.length < MAX_BUF) stderr += s; pushLines(s); });
    child.on('error', (err) => finish(false, err?.code ?? 1));
    child.on('close', (code) => finish(!timedOut && code === 0, code ?? 1));
  });
}

function runGit(cwd, args, timeout = 45_000) {
  return runCmd('git', args, cwd, timeout);
}

export function createRefinery({
  mcpPlane,
  config = null,
  home = process.env.HOME || '$HOME',
  verifyCommand = null,
  repoDir: customRepoDir = null,
  worktreeDir: customWorktreeDir = null,
  dataDir: customDataDir = null,
  branchName: customBranchName = null,
  rootPackagePatterns: customRootPatterns = null,
  roles: customRoles = null,
  startTimers = true,
} = {}) {
  const repoDir = customRepoDir || config?.repoDir || process.cwd();
  const worktreeDir = customWorktreeDir || join(config?.worktreesDir || join(repoDir, '.wrkl', 'worktrees'), 'refinery');
  const stateDir = customDataDir || config?.dataDir || join(repoDir, '.wrkl', 'data');
  const stateFile = join(stateDir, 'refinery-state.json');
  const branchName = customBranchName || config?.project?.integrationBranch || 'wrkl/integration';
  const configuredVerifyCmd = verifyCommand !== null && verifyCommand !== undefined
    ? verifyCommand
    : (config?.refinery?.verifyCommand ?? process.env.WRKL_VERIFY_COMMAND ?? null);
  const rootPackagePatterns = Array.isArray(customRootPatterns)
    ? customRootPatterns
    : (Array.isArray(config?.refinery?.rootPackagePatterns) ? config.refinery.rootPackagePatterns : ['packages/contracts/', 'packages/kernel/']);
  const roles = {
    ctoAgentId: customRoles?.ctoAgentId || config?.roles?.ctoAgentId || 'cto',
    vpAgentId: customRoles?.vpAgentId || config?.roles?.vpAgentId || 'lead',
    vpReviewerAgentId: customRoles?.vpReviewerAgentId || config?.roles?.vpReviewerAgentId || customRoles?.vpAgentId || config?.roles?.vpAgentId || 'lead',
  };

  function resolveVerifyCommand(template, { preMergeSha = '' } = {}) {
    const raw = String(template || '').trim();
    if (!raw) return null;
    return raw
      .replace(/\{\{preMergeSha\}\}/g, preMergeSha)
      .replace(/\{\{branch\}\}/g, branchName);
  }

  function runVerifyShell(shellCmd, timeoutMs, extraEnv = {}, onLine = null) {
    if (!shellCmd) {
      return Promise.resolve({ ok: true, code: 0, stdout: 'No verifyCommand configured — skipped.', stderr: '' });
    }
    const useSystemd = process.platform === 'linux' && existsSync('/usr/bin/systemd-run') && Boolean(process.env.XDG_RUNTIME_DIR);
    const hostGb = Math.floor(totalmem() / (1024 ** 3));
    const refHigh = process.env.WRKL_REFINERY_MEM_HIGH || (hostGb >= 64 ? '28G' : hostGb >= 32 ? '16G' : '8G');
    const refMax = process.env.WRKL_REFINERY_MEM_MAX || (hostGb >= 64 ? '36G' : hostGb >= 32 ? '20G' : '12G');
    const refCpu = process.env.WRKL_REFINERY_CPU_QUOTA || (hostGb >= 64 ? '600%' : '350%');
    const cmd = useSystemd ? 'systemd-run' : 'sh';
    const args = useSystemd
      ? ['--user', '--scope', '--quiet', '-p', `MemoryHigh=${refHigh}`, '-p', `MemoryMax=${refMax}`, '-p', 'MemorySwapMax=0', '-p', `CPUQuota=${refCpu}`, '--', 'sh', '-lc', shellCmd]
      : ['-lc', shellCmd];
    return runCmd(cmd, args, worktreeDir, timeoutMs, {
      HOME: home,
      PATH: `${join(home, '.local', 'bin')}:${process.env.PATH || '/usr/bin:/bin'}`,
      ...extraEnv,
    }, onLine);
  }

  mkdirSync(stateDir, { recursive: true });

  let persisted = {
    verifiedHead: null,
    verifyStatus: 'idle', // idle | running | passed | failed
    lastVerifyAt: null,
    lastVerifySummary: '',
    fixTaskCreatedForHead: null,
    history: [],
    completedWavesNotified: {},
  };
  try {
    if (existsSync(stateFile)) {
      persisted = { ...persisted, ...JSON.parse(readFileSync(stateFile, 'utf8')) };
      if (persisted.verifyStatus === 'running') persisted.verifyStatus = 'idle';
    }
  } catch { /* ignore corrupt state */ }

  function saveState() {
    const tmp = stateFile + '.tmp';
    writeFileSync(tmp, JSON.stringify(persisted, null, 2) + '\n');
    renameSync(tmp, stateFile);
  }

  let running = false;
  let activeJob = null;

  function recordHistory(entry) {
    persisted.history = Array.isArray(persisted.history) ? persisted.history : [];
    persisted.history.unshift({ at: new Date().toISOString(), ...entry });
    persisted.history = persisted.history.slice(0, 12);
    saveState();
  }
  let lastRunAt = null;
  let lastMessage = 'Idle — watching for accepted tasks to integrate.';
  let integrationHead = null;

  async function resolveDefaultBaseRef() {
    const sym = await runGit(repoDir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    if (sym.ok && sym.stdout) {
      const candidate = sym.stdout.replace(/^origin\//, '');
      const check = await runGit(repoDir, ['rev-parse', '--verify', candidate]);
      if (check.ok) return candidate;
    }
    for (const candidate of ['main', 'master']) {
      const check = await runGit(repoDir, ['rev-parse', '--verify', `refs/heads/${candidate}`]);
      if (check.ok) return candidate;
    }
    return 'HEAD';
  }

  async function ensureWorktree() {
    if (!existsSync(repoDir)) return false;
    const hasBranch = await runGit(repoDir, ['rev-parse', '--verify', branchName]);
    if (!hasBranch.ok) {
      const baseRef = await resolveDefaultBaseRef();
      const mk = await runGit(repoDir, ['branch', branchName, baseRef]);
      if (!mk.ok) return false;
    }
    if (!existsSync(join(worktreeDir, '.git'))) {
      const add = await runGit(repoDir, ['worktree', 'add', worktreeDir, branchName]);
      if (!add.ok) return false;
    }
    const head = await runGit(worktreeDir, ['rev-parse', '--short', 'HEAD']);
    if (head.ok) integrationHead = head.stdout;
    return true;
  }

  async function runIntegrationVerify(state) {
    if (!integrationHead || persisted.verifyStatus === 'running') return;
    persisted.verifyStatus = 'running';
    persisted.lastVerifyAt = new Date().toISOString();
    const verifyShellCmd = resolveVerifyCommand(configuredVerifyCmd, { preMergeSha: persisted.verifiedHead || 'HEAD~1' });
    persisted.lastVerifySummary = `Running verify (${verifyShellCmd || 'none'}) on ${branchName} @ ${integrationHead}…`;
    saveState();
    lastMessage = persisted.lastVerifySummary;

    const sharedTurboCache = process.env.TURBO_CACHE_DIR || join(worktreeDir, '..', '.turbo-cache');
    mkdirSync(sharedTurboCache, { recursive: true });

    const res = await runVerifyShell(verifyShellCmd, 15 * 60_000, {
      TURBO_CACHE_DIR: sharedTurboCache,
      VITEST_MAX_WORKERS: '2',
      UV_THREADPOOL_SIZE: '2',
    });

    const freshState = mcpPlane.load();
    freshState.mail = freshState.mail || [];
    const now = new Date().toISOString();
    const mergedCount = (freshState.tasks || []).filter((t) => t.mergeStatus === 'merged').length;
    const ctoTarget = freshState.fleet?.roles?.ctoAgentId || roles.ctoAgentId;
    const vpTarget = freshState.fleet?.roles?.vpAgentId || roles.vpAgentId;

    if (res.ok) {
      persisted.verifyStatus = 'passed';
      persisted.verifiedHead = integrationHead;
      persisted.lastVerifyAt = now;
      persisted.lastVerifySummary = `VERIFIED GREEN on ${branchName} @ ${integrationHead} (${mergedCount} merged tasks). Ready for Lead review & release.`;
      saveState();
      lastMessage = persisted.lastVerifySummary;

      freshState.mail.push({
        id: 'msg-' + randomBytes(4).toString('hex'),
        type: 'SPRINT_READY',
        from: 'refinery',
        to: ctoTarget,
        taskId: null,
        body: `[SPRINT_READY] All tasks merged and verify (${verifyShellCmd || 'default'}) PASSED on ${branchName} @ ${integrationHead} (${mergedCount} merged tasks). Ready for Lead review and release.`.slice(0, 2000),
        at: now,
        acked: false,
      });
      mcpPlane.save(freshState);
    } else {
      const tail = `${res.stdout}\n${res.stderr}`.trim().split(/\r?\n/).slice(-25).join('\n');
      persisted.verifyStatus = 'failed';
      persisted.lastVerifyAt = now;
      persisted.lastVerifySummary = `Integration verify FAILED on ${branchName} @ ${integrationHead}: ${tail.split('\n').slice(-2).join(' | ').slice(0, 180)}`;
      saveState();
      lastMessage = persisted.lastVerifySummary;

      // Auto-create at most one integration-fix task per failing SHA so the crew fixes it automatically
      if (persisted.fixTaskCreatedForHead !== integrationHead) {
        persisted.fixTaskCreatedForHead = integrationHead;
        saveState();
        let story = (freshState.stories || []).find((s) => s.id === 'S-refinery-gate');
        if (!story) {
          story = { id: 'S-refinery-gate', title: 'Refinery Integration Verification Gate', why: `Keep ${branchName} 100% green before release.`, taskIds: [], createdAt: now };
          freshState.stories = freshState.stories || [];
          freshState.stories.push(story);
        }
        const taskId = `S-refinery-${integrationHead}`;
        if (!(freshState.tasks || []).some((t) => t.id === taskId)) {
          const fixTask = {
            id: taskId,
            storyId: story.id,
            title: `Fix integration verify failure on ${branchName} @ ${integrationHead}`,
            paths: [],
            dependsOn: [],
            status: 'needs_lead',
            owner: null,
            branch: null,
            handoff: {
              fromAgent: 'refinery',
              branch: branchName,
              reason: 'integration_verify_failed',
              nextStep: tail.slice(0, 1400),
              at: now,
            },
            pow: null,
            review: null,
            updatedAt: now,
          };
          freshState.tasks.push(fixTask);
          story.taskIds.push(taskId);
        }
        freshState.mail.push({
          id: 'msg-' + randomBytes(4).toString('hex'),
          type: 'INTEGRATION_FAIL',
          from: 'refinery',
          to: vpTarget,
          taskId,
          body: `[INTEGRATION_FAIL] verify (${verifyShellCmd || 'default'}) failed on ${branchName} @ ${integrationHead}. Opened ${taskId}. Tail:\n${tail.slice(0, 1200)}`.slice(0, 2000),
          at: now,
          acked: false,
        });
        mcpPlane.save(freshState);
      }
    }
  }

  async function tick({ forceVerify = false } = {}) {
    if (running) return;
    running = true;
    try {
      const ready = await ensureWorktree();
      if (!ready) {
        lastMessage = 'Waiting for repo worktree setup.';
        return;
      }

      const snap = mcpPlane.load();
      const pending = (snap.tasks || []).filter(
        (t) =>
          t.status === 'closed' &&
          t.pow?.commitSha &&
          !['merged', 'skipped_split', 'skipped_duplicate', 'conflict', 'missing_commit'].includes(t.mergeStatus || ''),
      );

      if (pending.length) {
        const taskId = pending[0].id;
        const taskTitle = pending[0].title || '';
        const sha = pending[0].pow.commitSha;
        const jobStart = Date.now();
        activeJob = { taskId, title: taskTitle, sha: sha.slice(0, 8), phase: 'checking', startedAt: new Date(jobStart).toISOString(), lastOutputLine: 'Verifying commit in git…' };
        const check = await runGit(worktreeDir, ['rev-parse', '--verify', `${sha}^{commit}`]);
        if (!check.ok) {
          mcpPlane.mutate((fresh) => {
            const t = (fresh.tasks || []).find((x) => x.id === taskId);
            if (!t) return false;
            t.mergeStatus = 'missing_commit';
            t.updatedAt = new Date().toISOString();
          });
          lastMessage = `Skipped ${taskId}: commit ${sha.slice(0, 8)} not found in local git.`;
          return;
        }

        const isAnc = await runGit(worktreeDir, ['merge-base', '--is-ancestor', sha, 'HEAD']);
        if (isAnc.ok) {
          const head = await runGit(worktreeDir, ['rev-parse', '--short', 'HEAD']);
          const mergedSha = head.stdout || sha.slice(0, 8);
          mcpPlane.mutate((fresh) => {
            const t = (fresh.tasks || []).find((x) => x.id === taskId);
            if (!t) return false;
            t.mergeStatus = 'merged';
            t.mergedSha = mergedSha;
            t.mergedAt = new Date().toISOString();
            t.updatedAt = t.mergedAt;
          });
          integrationHead = mergedSha;
          try {
            const ts = mcpPlane._todoStore || (mcpPlane._todoStore = createTodoStore({ dataDir: mcpPlane.dataDir, mcpPlane }));
            ts.autoCloseByTask(taskId, { commitSha: mergedSha });
          } catch {}
          lastMessage = `${taskId} already in ${branchName} (${integrationHead}).`;
          recordHistory({ taskId, title: taskTitle, sha: mergedSha, outcome: 'merged', durationSec: Math.round((Date.now() - jobStart) / 1000), summary: 'Already on trunk' });
          return;
        }

        activeJob = { ...activeJob, phase: 'merging', lastOutputLine: `Merging ${sha.slice(0, 8)} onto ${branchName}…` };
        const preMergeSha = (await runGit(worktreeDir, ['rev-parse', 'HEAD'])).stdout;
        const merge = await runGit(worktreeDir, [
          'merge',
          '--no-ff',
          '--no-edit',
          '-m',
          `refinery: integrate ${taskId} (${sha.slice(0, 8)})`,
          sha,
        ]);

        if (merge.ok) {
          const latestTask = (mcpPlane.load().tasks || []).find((x) => x.id === taskId);
          const changedRes = await runGit(worktreeDir, ['diff', '--name-only', `${preMergeSha}..HEAD`]);
          const changedFiles = (changedRes.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          const rootTouched = changedFiles.some((f) => rootPackagePatterns.some((pat) => f.startsWith(pat)));
          const isFastMerged = Boolean(latestTask?.fastMergeVerified?.sha && latestTask.fastMergeVerified.sha === sha);
          const tcTimeoutMs = rootTouched ? 25 * 60_000 : 18 * 60_000;
          const perMergeCmd = resolveVerifyCommand(configuredVerifyCmd, { preMergeSha });
          let aff;
          if (isFastMerged) {
            activeJob = { ...activeJob, phase: 'fast_merge', lastOutputLine: `Fast-merge pre-verified by ${latestTask.fastMergeVerified.verifiedBy}` };
            aff = { ok: true, stdout: '', stderr: '' };
          } else if (perMergeCmd) {
            activeJob = { ...activeJob, phase: 'verifying', lastOutputLine: `Running per-merge verify: ${perMergeCmd.slice(0, 110)}` };
            aff = await runVerifyShell(
              perMergeCmd,
              tcTimeoutMs,
              {
                NODE_OPTIONS: '--max-old-space-size=8192',
                TURBO_CACHE_DIR: process.env.TURBO_CACHE_DIR || join(worktreeDir, '..', '.turbo-cache'),
              },
              (line) => { if (activeJob) activeJob.lastOutputLine = line; },
            );
          } else {
            aff = { ok: true, stdout: '', stderr: '' };
          }

          if (!aff.ok) {
            const errTail = `${aff.stdout}\n${aff.stderr}`.trim().split(/\r?\n/).slice(-20).join('\n');
            await runGit(worktreeDir, ['reset', '--hard', preMergeSha]);
            mcpPlane.mutate((fresh) => {
              const t = (fresh.tasks || []).find((x) => x.id === taskId);
              if (!t) return false;
              const now = new Date().toISOString();
              const vpTarget = fresh.fleet?.roles?.vpReviewerAgentId || fresh.fleet?.roles?.vpAgentId || roles.vpReviewerAgentId;
              t.mergeStatus = 'conflict';
              t.status = (t.leadInterventions || 0) >= 2 ? 'needs_cto' : 'needs_lead';
              t.owner = null;
              t.handoff = {
                ...(t.handoff || {}),
                fromAgent: 'refinery',
                commitSha: sha,
                branch: t.branch,
                reason: 'per_merge_verify_failed',
                nextStep: `Per-merge verify (${perMergeCmd}) failed on ${branchName}; merge rolled back so trunk stays green. Fix:\n${errTail.slice(-1400)}`,
                at: now,
              };
              t.updatedAt = now;
              fresh.mail = fresh.mail || [];
              if (typeof mcpPlane.autoDistillPitfall === 'function') {
                mcpPlane.autoDistillPitfall({ task: t, source: 'refinery_rollback', summary: errTail.split('\n').slice(-3).join(' | ') });
              }
              fresh.mail.push({
                id: 'msg-' + randomBytes(4).toString('hex'),
                projectId: t.projectId || 'default',
                threadId: `task-${t.id}`,
                subject: `${t.id} · Per-Merge Verify Failed`,
                type: 'MERGE_CONFLICT',
                from: 'refinery',
                to: t.pow?.author || vpTarget,
                taskId: t.id,
                body: `[VERIFY_GATE_FAIL] ${t.id} merged cleanly in git but failed verify (${perMergeCmd}) on ${branchName} (rolled back to keep trunk green). Errors:\n${errTail.slice(-1400)}`.slice(0, 2000),
                at: now,
                acked: false,
              });
            });
            lastMessage = `Rolled back ${taskId}: failed per-merge verify (trunk stays green).`;
            recordHistory({ taskId, title: taskTitle, sha: sha.slice(0, 8), outcome: 'rolled_back', durationSec: Math.round((Date.now() - jobStart) / 1000), summary: 'Per-merge verify failed (rolled back)' });
          } else {
            const head = await runGit(worktreeDir, ['rev-parse', '--short', 'HEAD']);
            const mergedSha = head.stdout || sha.slice(0, 8);
            mcpPlane.mutate((fresh) => {
              const t = (fresh.tasks || []).find((x) => x.id === taskId);
              if (!t) return false;
              t.mergeStatus = 'merged';
              t.mergedSha = mergedSha;
              t.mergedAt = new Date().toISOString();
              t.mergeConflictFiles = [];
              t.updatedAt = t.mergedAt;
            });
            integrationHead = mergedSha;
            try {
              const ts = mcpPlane._todoStore || (mcpPlane._todoStore = createTodoStore({ dataDir: mcpPlane.dataDir, mcpPlane }));
              ts.autoCloseByTask(taskId, { commitSha: mergedSha });
            } catch {}
            lastMessage = `Integrated ${taskId} (verify passed) → ${branchName} @ ${integrationHead}.`;
            const mergeDurSec = Math.round((Date.now() - jobStart) / 1000);
            recordHistory({ taskId, title: taskTitle, sha: integrationHead, outcome: 'merged', durationSec: mergeDurSec, summary: isFastMerged ? 'Fast-merged (Lead pre-verified)' : 'Merged & verify passed' });
            if (typeof mcpPlane.recordTimingBaseline === 'function') {
              const scopeKey = rootTouched ? 'root-packages' : ((changedFiles[0] || '').match(/^((?:apps|packages|src|crates|cmd)\/[^/]+)/)?.[1] || 'general');
              mcpPlane.recordTimingBaseline({ stage: 'refinery', scope: scopeKey, durationSec: mergeDurSec, taskId });
            }
            // Instant WAVE_COMPLETE push event the moment activeWave reaches 100% closed & merged
            mcpPlane.mutate((fresh) => {
              const t = (fresh.tasks || []).find((x) => x.id === taskId);
              if (!t || t.wave == null) return false;
              const pid = t.projectId || 'default';
              const wNum = Number(t.wave);
              const waveKey = `${pid}:W${wNum}`;
              persisted.completedWavesNotified = persisted.completedWavesNotified || {};
              if (persisted.completedWavesNotified[waveKey]) return false;
              const waveTasks = (fresh.tasks || []).filter((x) => (x.projectId || 'default') === pid && Number(x.wave) === wNum);
              const allDone = waveTasks.length > 0 && waveTasks.every((x) => x.status === 'closed' && ['merged', 'skipped_duplicate', 'skipped_split'].includes(x.mergeStatus || ''));
              if (!allDone) return false;

              const activeCtoId = fresh.fleet?.roles?.ctoAgentId || roles.ctoAgentId;
              const requirePolish = fresh.fleet?.roles?.requireWaveVisualPolish !== false;
              const isUiPath = (p) => /^(apps\/web|packages\/ui|packages\/frame|app-packages\/)/.test(String(p || ''));
              const uiWaveTasks = waveTasks.filter((x) => x.taskType !== 'visual_polish_critic' && (x.paths || []).some(isUiPath));
              const hasPolishTask = waveTasks.some((x) => x.taskType === 'visual_polish_critic');

              // Automatic Provider-Agnostic Visual Polish Critic Pass for every UI wave!
              if (requirePolish && uiWaveTasks.length > 0 && !hasPolishTask) {
                const nowIso = new Date().toISOString();
                const criticId = fresh.fleet?.roles?.visualCriticAgentId || fresh.fleet?.roles?.vpReviewerAgentId || null;
                const touchedUiPaths = [...new Set(uiWaveTasks.flatMap((x) => (x.paths || []).filter(isUiPath)))].slice(0, 12);
                const visualRefs = uiWaveTasks
                  .filter((x) => x.pow?.beforeAfter)
                  .map((x) => `${x.id} (${x.pow.beforeAfter.route || 'UI'}): ${x.pow.beforeAfter.afterNote || 'see screenshot'}`)
                  .slice(0, 8);
                const polishTaskId = `${t.storyId || ('W' + wNum)}-POLISH`;
                const polishTask = {
                  id: polishTaskId,
                  storyId: t.storyId,
                  projectId: pid,
                  wave: wNum,
                  taskType: 'visual_polish_critic',
                  title: `Wave ${wNum} Visual Polish Critic — Last-20% Customer UX Audit (${uiWaveTasks.length} UI tasks)`,
                  description: `Inspect the merged Wave ${wNum} UI on ${branchName} @ ${integrationHead} as a non-technical customer. Drive real Playwright interactions on every touched route (clicks, Escape/Cmd+K keyboard shortcuts, scroll, double-click, refresh, desktop + mobile viewports — NEVER static screenshots only), capture Before/After PNGs, fix any spacing/alignment/copy/loading/empty-state/double-click polish gaps in one clean commit, and attach beforeAfter screenshots via wl_task_submit_pow. If already 10/10 with zero fixes needed, attach After screenshots and pass polishAuditPassedNoCodeChanges=true.` + (visualRefs.length ? `\nPrior task visuals: ${visualRefs.join('; ')}` : ''),
                  acceptanceCriteria: [
                    'Every touched UI route is clear at a glance with zero raw internal IDs or developer jargon.',
                    'Loading, empty, and error states hold layout still and recover cleanly.',
                    'Double-click, refresh, and mobile viewport widths behave cleanly.',
                    'Before/After Playwright screenshots attached via beforeAfter on wl_task_submit_pow.',
                  ],
                  outOfScope: ['New backend features or unrelated apps outside Wave ' + wNum],
                  customerJourney: ['Open each Wave ' + wNum + ' touched route in real browser, test hover/click/double-click/refresh, verify visual craft'],
                  visualTarget: 'Apple/Google-grade calm light-theme polish with zero visual rough edges',
                  paths: touchedUiPaths.length ? touchedUiPaths : ['apps/web/src/'],
                  dependsOn: [],
                  status: 'open',
                  maxReviewRounds: 2,
                  owner: null,
                  preferredOwner: criticId,
                  preferredUntil: criticId ? new Date(Date.now() + 5 * 60_000).toISOString() : null,
                  branch: null,
                  handoff: null,
                  pow: null,
                  review: null,
                  updatedAt: nowIso,
                };
                fresh.tasks.push(polishTask);
                fresh.mail = fresh.mail || [];
                fresh.mail.push({
                  id: 'msg-' + randomBytes(4).toString('hex'),
                  projectId: pid,
                  threadId: `wave-${pid}-w${wNum}`,
                  subject: `WAVE_POLISH_READY: Wave ${wNum} functional merge complete — Visual Polish Critic spawned (${polishTaskId})`,
                  from: 'refinery',
                  to: criticId || activeCtoId,
                  taskId: polishTaskId,
                  body: `All ${waveTasks.length} functional tasks in Wave ${wNum} (${pid}) merged on ${branchName} @ ${integrationHead}. Spawned ${polishTaskId} (reserved 5m for ${criticId || 'any free VP/worker'}) to run the Last-20% Customer UX & Visual Polish pass before WAVE_COMPLETE fires.`,
                  at: nowIso,
                  acked: false,
                });
                return;
              }

              persisted.completedWavesNotified[waveKey] = new Date().toISOString();
              saveState();
              const nowIso = new Date().toISOString();
              fresh.mail = fresh.mail || [];
              fresh.mail.push({
                id: 'msg-' + randomBytes(4).toString('hex'),
                projectId: pid,
                threadId: `wave-${pid}-w${wNum}`,
                subject: `WAVE_COMPLETE: Wave ${wNum} (${waveTasks.length}/${waveTasks.length}) 100% merged on ${branchName}`,
                from: 'refinery',
                to: activeCtoId,
                taskId: null,
                body: `[WAVE_COMPLETE] Wave ${wNum} for ${pid} reached ${waveTasks.length}/${waveTasks.length} closed & merged (including Visual Polish Critic where applicable) on ${branchName} @ ${integrationHead}. Safe to open Wave ${wNum + 1} via wl_fleet_mode.`,
                at: nowIso,
                acked: false,
              });
              if (typeof mcpPlane.onCtoMail === 'function') {
                try { mcpPlane.onCtoMail(); } catch {}
              }
              if (typeof mcpPlane.onOwnerAlert === 'function') {
                try {
                  mcpPlane.onOwnerAlert({
                    severity: 'info',
                    title: `Wave ${wNum} Complete (${waveTasks.length}/${waveTasks.length} merged)`,
                    body: `All ${waveTasks.length} tasks in Wave ${wNum} (${pid}) are merged onto ${branchName} @ ${integrationHead}. CTO notified automatically.`,
                    key: `wave_complete:${waveKey}`,
                  });
                } catch { /* ignore */ }
              }
              try {
                const ts = mcpPlane._todoStore || (mcpPlane._todoStore = createTodoStore({ dataDir: mcpPlane.dataDir, mcpPlane }));
                ts.resurfaceNextWave(pid);
              } catch {}
            });
          }
        } else {
          const diff = await runGit(worktreeDir, ['diff', '--name-only', '--diff-filter=U']);
          const conflictFiles = diff.stdout ? diff.stdout.split(/\r?\n/).filter(Boolean) : [];
          await runGit(worktreeDir, ['merge', '--abort']);
          mcpPlane.mutate((fresh) => {
            const t = (fresh.tasks || []).find((x) => x.id === taskId);
            if (!t) return false;
            const now = new Date().toISOString();
            const vpTarget = fresh.fleet?.roles?.vpReviewerAgentId || fresh.fleet?.roles?.vpAgentId || roles.vpReviewerAgentId;
            t.mergeStatus = 'conflict';
            t.mergeConflictFiles = conflictFiles;
            t.status = (t.leadInterventions || 0) >= 2 ? 'needs_cto' : 'needs_lead';
            t.owner = null;
            t.handoff = {
              ...(t.handoff || {}),
              fromAgent: 'refinery',
              commitSha: sha,
              branch: t.branch,
              reason: 'merge_conflict',
              nextStep: `Merge conflict on ${branchName}. Files: ${conflictFiles.join(', ')}. If already covered by another merged task, call wl_task_lead_decide(action="skip_duplicate"); otherwise coach_retry or takeover to rebase onto ${branchName}.`,
              at: now,
            };
            t.updatedAt = now;
            fresh.mail = fresh.mail || [];
            fresh.mail.push({
              id: 'msg-' + randomBytes(4).toString('hex'),
              projectId: t.projectId || 'default',
              type: 'MERGE_CONFLICT',
              from: 'refinery',
              to: vpTarget,
              taskId: t.id,
              body: `[MERGE_CONFLICT] ${t.id} (${sha.slice(0, 8)}) conflicted on ${branchName} (${conflictFiles.join(', ')}). Routed to needs_lead: call wl_task_lead_decide(action="skip_duplicate") if already merged under another task, or takeover/coach_retry to rebase onto ${branchName}.`.slice(0, 2000),
              at: now,
              acked: false,
            });
          });
          lastMessage = `Conflict on ${taskId} (${conflictFiles.length} files) — routed to needs_lead for VP.`;
          recordHistory({ taskId, title: taskTitle, sha: sha.slice(0, 8), outcome: 'conflict', durationSec: Math.round((Date.now() - jobStart) / 1000), summary: `Merge conflict (${conflictFiles.length} files)` });
        }
        lastRunAt = new Date().toISOString();
        return;
      }

      // Sprint-Complete Auto-Verify Gate: when no active coding/review/triage work or conflicts remain
      const tasks = snap.tasks || [];
      const activeWork = tasks.filter((t) => ['open', 'in_progress', 'awaiting_review', 'handed_off', 'needs_lead'].includes(t.status));
      const unresolvedConflicts = tasks.filter((t) => t.mergeStatus === 'conflict');
      const shouldVerify =
        forceVerify ||
        (activeWork.length === 0 &&
          unresolvedConflicts.length === 0 &&
          integrationHead &&
          integrationHead !== persisted.verifiedHead &&
          persisted.fixTaskCreatedForHead !== integrationHead);

      if (shouldVerify) {
        await runIntegrationVerify(snap);
      }
      lastRunAt = new Date().toISOString();
    } finally {
      running = false;
      activeJob = null;
    }
  }

  let timer = null;
  let initTimer = null;
  if (startTimers) {
    timer = setInterval(() => { tick().catch(() => {}); }, 45_000);
    timer.unref?.();
    initTimer = setTimeout(() => { tick().catch(() => {}); }, 5_000);
    initTimer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    if (initTimer) clearTimeout(initTimer);
    timer = null;
    initTimer = null;
  }

  function status() {
    const state = mcpPlane.load();
    const tasks = state.tasks || [];
    const pendingTasks = tasks.filter((t) => t.status === 'closed' && t.pow?.commitSha && !['merged', 'skipped_split', 'skipped_duplicate', 'conflict', 'missing_commit'].includes(t.mergeStatus || ''));
    return {
      branch: branchName,
      head: integrationHead,
      running,
      activeJob: activeJob ? { ...activeJob, elapsedSec: Math.max(0, Math.round((Date.now() - Date.parse(activeJob.startedAt)) / 1000)) } : null,
      queue: pendingTasks.map((t) => ({
        id: t.id,
        title: t.title,
        projectId: t.projectId || 'default',
        sha: (t.pow?.commitSha || '').slice(0, 8),
        author: t.pow?.author || t.owner || 'unknown',
      })),
      history: (persisted.history || []).slice(0, 8),
      lastRunAt,
      lastMessage,
      merged: tasks.filter((t) => t.mergeStatus === 'merged').length,
      pending: pendingTasks.length,
      conflicts: tasks.filter((t) => t.mergeStatus === 'conflict').length,
      verifyStatus: persisted.verifyStatus,
      verifiedHead: persisted.verifiedHead,
      lastVerifyAt: persisted.lastVerifyAt,
      lastVerifySummary: persisted.lastVerifySummary,
    };
  }

  return { tick, status, stop };
}
