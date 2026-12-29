#!/usr/bin/env node
/**
 * wrkl — The Anti-Slop Monorepo Software Factory CLI
 * Usage:
 *   wrkl init     Scaffold wrkl.config.json, .wrkl/registry/, and .env.example
 *   wrkl demo     Launch Studio Control Room in zero-key interactive demo mode
 *   wrkl up       Start wrkl MCP control plane + Studio UI for the current repo
 *   wrkl status   Check health and memory summary of a running wrkl server
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildDefaultConfig, loadConfig } from '../src/config.mjs';
import { startStudioServer } from '../src/studio/server.mjs';
import { startStdioMcpServer } from '../src/mcp/server.mjs';
import { runDiffMutationGate } from '../src/mcp/mutate.mjs';
import { wrklBlame, wrklStats, syncRepoRuleFiles } from '../src/kernel/index.mjs';
import { loadDecisions, loadPitfalls } from '../src/registry/compile.mjs';
import { runWrklExec } from '../src/exec/agent.mjs';

const args = process.argv.slice(2);
const cmd = args[0] || '--help';

function printHelp() {
  console.log(`wrkl — The Anti-Slop Monorepo Software Factory (https://useworkloom.com)

Usage:
  wrkl init [--dir <path>]     Scaffold wrkl.config.json + .wrkl/registry/ + .env.example + .gitignore
  wrkl demo [--port <4310>]    Launch wrkl v1.0 Studio with seeded wave, To-Dos & Pulses (zero keys)
  wrkl up   [--dir <path>]     Start wrkl MCP control plane (/mcp) + Studio UI
  wrkl mcp  [--dir <path>]     Run stdio MCP server sharing the exact same .wrkl/data/mcp store as wrkl up
  wrkl mutate [--base <sha>]   Run the fast diff-scoped Mutation Proof Gate to catch weak/theater tests
  wrkl blame <file>            Show line-level AI vs human attribution, model, mutation score & cost
  wrkl stats [--limit <200>]   Show repo-wide AI vs human commits, spend & mutation kill rate by model
  wrkl sync-rules              Sync .wrkl/registry decisions & pitfalls into AGENTS.md and CLAUDE.md
  wrkl exec --model <id>       Run standalone single-model coding agent with ATIF-v1.6 trajectory output
  wrkl share [--port <4310>]   Expose local Studio privately to tablets/phones (Tailscale or Cloudflare)
  wrkl status [--port <4310>]  Inspect running wrkl server health & telemetry
  wrkl --version               Print wrkl CLI version
`);
}

function getFlag(name, fallback = null) {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

function checkPrereqs(dir) {
  const checks = [];
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push({ name: 'node >= 22', ok: nodeMajor >= 22, detail: `v${process.versions.node}` });
  let gitVer = 'missing';
  try {
    gitVer = execFileSync('git', ['--version'], { encoding: 'utf8', timeout: 3000 }).trim();
  } catch { /* ignore */ }
  checks.push({ name: 'git', ok: gitVer !== 'missing', detail: gitVer });
  const isGitRepo = existsSync(join(dir, '.git'));
  checks.push({ name: 'git repository', ok: isGitRepo, detail: isGitRepo ? 'detected' : 'not initialized (run git init)' });
  return checks;
}

function scaffoldRegistry(regDir, projectName) {
  mkdirSync(regDir, { recursive: true });
  const prodPath = join(regDir, 'product.json');
  if (!existsSync(prodPath)) {
    writeFileSync(prodPath, JSON.stringify({
      schemaVersion: 1,
      product: projectName,
      updatedAt: new Date().toISOString().slice(0, 10),
      architecture: {
        invariants: [
          'Every change is verified by targeted tests and typechecks before Proof-of-Work submission.',
          'Independent non-author review is mandatory before Refinery merges to integration.',
        ],
      },
      testingPolicy: {
        duringFeatureDev: 'Run ONLY tests and typechecks for touched packages.',
        mergeGate: 'Refinery runs affected-only verification before finalizing --no-ff merge.',
      },
      modules: {},
    }, null, 2) + '\n');
  }
  const decPath = join(regDir, 'decisions.json');
  if (!existsSync(decPath)) {
    writeFileSync(decPath, JSON.stringify({
      schemaVersion: 1,
      decisions: [
        {
          id: 'dec-001',
          scope: 'global',
          title: 'Fix bugs at the root, never skip tests',
          decision: 'Never add .skip, .only, @ts-ignore, or eslint-disable to pass CI; fix the root cause.',
          rationale: 'Enforced deterministically by wrkl Diff Integrity Audit.',
          neverReverse: true,
          decidedBy: 'owner',
          decidedAt: new Date().toISOString(),
        },
      ],
    }, null, 2) + '\n');
  }
  const pitPath = join(regDir, 'pitfalls.json');
  if (!existsSync(pitPath)) {
    writeFileSync(pitPath, JSON.stringify({ schemaVersion: 1, pitfalls: [] }, null, 2) + '\n');
  }
}

async function cmdInit() {
  const dir = resolve(getFlag('--dir', process.cwd()));
  const checks = checkPrereqs(dir);
  console.log('Checking prerequisites:');
  for (const c of checks) {
    console.log(`  ${c.ok ? '[OK]' : '[WARN]'} ${c.name} (${c.detail})`);
  }
  const cfg = buildDefaultConfig(dir);
  const cfgPath = join(dir, 'wrkl.config.json');
  if (!existsSync(cfgPath)) {
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
    console.log(`Created ${cfgPath}`);
  } else {
    console.log(`Kept existing ${cfgPath}`);
  }

  const envExPath = join(dir, '.env.example');
  if (!existsSync(envExPath)) {
    writeFileSync(envExPath, [
      '# Cloud API backends (primary parallel engine — zero consumer account pooling)',
      'WRKL_AZURE_FOUNDRY_ENDPOINT=https://<your-foundry-resource>.services.ai.azure.com/openai/v1',
      '# Leave API key blank on Azure VMs using Managed Identity / Entra ID (recommended)',
      'WRKL_AZURE_FOUNDRY_API_KEY=',
      'OPENAI_API_KEY=',
      'ANTHROPIC_API_KEY=',
      'GEMINI_API_KEY=',
      '',
      '# Optional owner phone alerts',
      'WRKL_NTFY_URL=https://ntfy.sh',
      'WRKL_NTFY_TOPIC=',
      'WRKL_BETTERSTACK_URL=',
      '',
    ].join('\n'));
    console.log(`Created ${envExPath}`);
  }

  scaffoldRegistry(join(dir, '.wrkl', 'registry'), cfg.project.name);
  console.log(`Initialized .wrkl/registry/ (product.json, decisions.json, pitfalls.json)`);

  // Ensure runtime state & git worktrees are never accidentally staged/committed
  const giPath = join(dir, '.gitignore');
  const ignoreEntries = ['.wrkl/data/', '.wrkl/worktrees/', '.wrkl/artifacts/'];
  const existingGi = existsSync(giPath) ? readFileSync(giPath, 'utf8') : '';
  const missing = ignoreEntries.filter((e) => !existingGi.split(/\r?\n/).some((line) => line.trim() === e));
  if (missing.length) {
    const prefix = existingGi && !existingGi.endsWith('\n') ? '\n' : '';
    const block = `${prefix}${existingGi ? '\n' : ''}# wrkl runtime state & worktrees (keep .wrkl/registry/ tracked)\n${missing.join('\n')}\n`;
    writeFileSync(giPath, existingGi + block);
    console.log(`Updated ${giPath} (${missing.join(', ')})`);
  }

  console.log(`Detected verify command: ${cfg.refinery.verifyCommand}`);
  console.log(`\nNext step: run \`wrkl up\` (or \`wrkl demo\` to preview Studio immediately).`);
  console.log(`Connect Claude Code: claude mcp add --transport http wrkl http://127.0.0.1:4310/mcp`);
}

async function cmdDemo() {
  const port = Number(getFlag('--port', '4310')) || 4310;
  const demoDir = mkdtempSync(join(tmpdir(), 'wrkl-demo-'));
  const cfg = buildDefaultConfig(demoDir);
  cfg.project = { id: 'demo-app', name: 'Demo Monorepo (wrkl)', integrationBranch: 'wrkl/integration' };
  cfg.studio.port = port;
  const validated = loadConfig(demoDir);
  validated.port = port;
  validated.project = cfg.project;
  scaffoldRegistry(validated.registryDir, cfg.project.name);

  const running = await startStudioServer({ config: validated, demoMode: true });
  const cp = running.mcpPlane;
  cp.createProject({ id: 'demo-app', name: 'Demo Monorepo (wrkl)', allowedPaths: ['*'] });
  const sc = cp.callTool('wl_story_create', {
    title: 'Wave 1: Checkout Reliability & Mobile Polish',
    projectId: 'demo-app',
    wave: 1,
    tasks: [
      {
        title: 'Idempotent checkout submit (prevent double-charge on rapid double-click)',
        paths: ['apps/web/src/checkout/SubmitButton.tsx'],
        acceptanceCriteria: ['Rapid double-click fires exactly 1 payment request', 'Button shows working state and holds layout still'],
        customerJourney: ['Click Pay twice within 200ms, verify single POST /api/checkout'],
      },
      {
        title: 'Invoice list empty state & keyboard Escape exit on drawer',
        paths: ['apps/web/src/billing/InvoiceDrawer.tsx'],
        acceptanceCriteria: ['Pressing Escape closes drawer cleanly', 'Empty state shows clear next action with zero raw IDs'],
      },
      {
        title: 'API query index on workspace_events(workspace_id, created_at)',
        paths: ['apps/api/src/events/store.ts'],
        acceptanceCriteria: ['p95 query latency < 40ms under 50k rows', 'Zero breaking schema changes'],
      },
    ],
  });
  cp.mutate((st) => {
    const t0 = st.tasks.find((t) => t.id === sc.tasks[0].id);
    if (t0) {
      t0.status = 'closed';
      t0.owner = 'cloud-builder-1';
      t0.mergeStatus = 'merged';
      t0.mergedSha = 'a1b2c3d';
      t0.mergedAt = new Date().toISOString();
      t0.pow = {
        author: 'cloud-builder-1',
        summary: 'Added request-idempotency guard + disabled spinner state on SubmitButton.',
        beforeAfter: {
          route: '/checkout',
          beforeNote: 'Double-clicking Pay fired two concurrent POSTs and shifted button width.',
          afterNote: 'Single idempotent POST with locked width and clear "Processing..." label.',
          capturedAt: new Date().toISOString(),
        },
      };
    }
    const t1 = st.tasks.find((t) => t.id === sc.tasks[1].id);
    if (t1) {
      t1.status = 'awaiting_review';
      t1.owner = 'local-claude';
      t1.reviewingBy = 'cloud-reviewer-1';
    }
    st.mail = st.mail || [];
    st.mail.push({
      id: 'msg-demo-1',
      projectId: 'demo-app',
      threadId: 'thr-demo-welcome',
      subject: 'Welcome to wrkl v1.0 Studio (Interactive Demo)',
      type: 'OWNER_NOTE',
      from: 'antigravity',
      to: 'owner',
      body: 'Welcome to wrkl v1.0! Explore Agents & Queue (live logs + draggable Visual PoW), To-Dos & Notes, Lead Terminal, Deep Audits, Artboards & Specs, Knowledge Finder, and System Telemetry.',
      at: new Date().toISOString(),
      acked: false,
    });
  });

  // Seed Project Health Pulse + To-Dos for instant v1.0 showcase
  try {
    await fetch(`${running.url}/api/project-pulses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'demo-app', status: 'on_track', summary: 'Wave 1 checkout guard merged cleanly; mobile keyboard review in progress.', nextMilestone: 'v1.0 pilot rollout', author: 'Orchestrator' }),
    });
    await fetch(`${running.url}/api/todos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Verify checkout retry idempotency on mobile Safari', bucket: 'now', priority: 'p1', projectId: 'demo-app', customer: 'Pilot · Acme', pinnedToContext: true, checklist: ['Double-tap Pay button', 'Verify single POST'] }),
    });
    await fetch(`${running.url}/api/todos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Private founder launch notes (never shared with AI)', bucket: 'personal', body: 'This note stays invisible to all MCP tools unless you explicitly toggle visibility.' }),
    });
  } catch {}

  console.log(`\nwrkl v1.0 Studio Demo running at ${running.url}`);
  console.log(`MCP endpoint: ${running.url}/mcp`);
  console.log(`Press Ctrl+C to stop.\n`);
}

async function cmdShare() {
  const port = Number(getFlag('--port', '4310')) || 4310;
  let hasTailscale = false;
  let hasCloudflared = false;
  try { execFileSync('which', ['tailscale'], { stdio: 'ignore' }); hasTailscale = true; } catch {}
  try { execFileSync('which', ['cloudflared'], { stdio: 'ignore' }); hasCloudflared = true; } catch {}

  console.log(`\nwrkl v1.0 Remote Access Helper (port ${port})\n`);
  if (hasTailscale) {
    console.log(`Recommended (Private Tailnet — zero public exposure):`);
    console.log(`  tailscale serve --bg https / http://127.0.0.1:${port}\n`);
  }
  if (hasCloudflared) {
    console.log(`Alternative (Cloudflare Quick Tunnel):`);
    console.log(`  cloudflared tunnel --url http://127.0.0.1:${port}\n`);
  }
  if (!hasTailscale && !hasCloudflared) {
    console.log(`Install Tailscale (recommended, private tailnet) or cloudflared to access your local wrkl Studio from a tablet or phone:`);
    console.log(`  1. https://tailscale.com/download  ->  tailscale serve --bg https / http://127.0.0.1:${port}`);
    console.log(`  2. https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/\n`);
  }
}

async function cmdUp() {
  const dir = resolve(getFlag('--dir', process.cwd()));
  const cfg = loadConfig(dir);
  const portOverride = getFlag('--port', null);
  if (portOverride) cfg.port = Number(portOverride) || cfg.port;
  scaffoldRegistry(cfg.registryDir, cfg.project?.name || 'workspace');
  const running = await startStudioServer({ config: cfg, demoMode: false });
  console.log(`wrkl Studio running at ${running.url}`);
  console.log(`MCP endpoint: ${running.url}/mcp`);
  console.log(`Repo: ${cfg.repoDir}`);
}

async function cmdMcp() {
  const dir = resolve(getFlag('--dir', process.cwd()));
  const cfg = loadConfig(dir);
  scaffoldRegistry(cfg.registryDir, cfg.project?.name || 'workspace');
  startStdioMcpServer({
    dataDir: join(cfg.dataDir, 'mcp'),
    regDir: cfg.registryDir,
    repoDir: cfg.repoDir,
    artifactsDir: cfg.artifactsDir,
  });
}

async function cmdStatus() {
  const port = Number(getFlag('--port', '4310')) || 4310;
  try {
    const [h, m] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json()),
      fetch(`http://127.0.0.1:${port}/api/memory`).then((r) => r.json()),
    ]);
    console.log(JSON.stringify({ health: h, decisions: m.decisions?.length ?? 0, baselineBuckets: Object.keys(m.baselines || {}).length }, null, 2));
  } catch {
    console.error(`wrkl is not running on http://127.0.0.1:${port}`);
    process.exit(1);
  }
}

async function cmdMutate() {
  const dir = resolve(getFlag('--dir', process.cwd()));
  const baseSha = getFlag('--base', 'HEAD~1');
  const commitSha = getFlag('--head', 'HEAD');
  const testCommand = getFlag('--test', null);
  const maxMutants = Math.max(1, Math.min(20, Number(getFlag('--max', '6')) || 6));
  const report = await runDiffMutationGate({ repoDir: dir, baseSha, commitSha, testCommand, maxMutants });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok || report.survived > 0) process.exit(1);
}

async function cmdBlame() {
  const dir = resolve(getFlag('--dir', process.cwd()));
  const filePath = args[1] && !args[1].startsWith('--') ? args[1] : getFlag('--file', null);
  if (!filePath) {
    console.error('Usage: wrkl blame <repo-relative-file>');
    process.exit(1);
  }
  const res = wrklBlame(dir, filePath);
  console.log(JSON.stringify(res, null, 2));
}

async function cmdStats() {
  const dir = resolve(getFlag('--dir', process.cwd()));
  const limit = Number(getFlag('--limit', '200')) || 200;
  console.log(JSON.stringify(wrklStats(dir, { limit }), null, 2));
}

async function cmdSyncRules() {
  const dir = resolve(getFlag('--dir', process.cwd()));
  const cfg = loadConfig(dir);
  const decisions = existsSync(join(cfg.registryDir, 'decisions.json')) ? loadDecisions(cfg.registryDir) : [];
  const pitfalls = existsSync(join(cfg.registryDir, 'pitfalls.json')) ? loadPitfalls(cfg.registryDir) : [];
  const out = syncRepoRuleFiles({ repoDir: dir, decisions, pitfalls });
  console.log(JSON.stringify(out, null, 2));
}

async function cmdExec() {
  const workspaceDir = resolve(getFlag('--workspace', getFlag('--dir', process.cwd())));
  const model = getFlag('--model', process.env.WRKL_MODEL || process.env.OPENAI_MODEL || '');
  const baseUrl = getFlag('--base-url', process.env.WRKL_BASE_URL || process.env.OPENAI_BASE_URL || process.env.OPENAI_API_BASE || 'https://api.openai.com/v1');
  const apiKeyEnv = getFlag('--api-key-env', 'OPENAI_API_KEY');
  const apiKey = getFlag('--api-key', process.env[apiKeyEnv] || process.env.WRKL_API_KEY || process.env.OPENAI_API_KEY || '');
  const effort = getFlag('--effort', process.env.WRKL_EFFORT || null);
  const maxSteps = Number(getFlag('--max-steps', '100')) || 100;
  const maxTokens = Number(getFlag('--max-tokens', '131072')) || 131072;
  const timeoutSec = Number(getFlag('--timeout-sec', '3500')) || 3500;
  const maxCostUsd = Number(getFlag('--max-cost-usd', '20')) || 20;
  const trajectoryPath = getFlag('--trajectory', null);
  const eventsPath = getFlag('--events', null);
  const arenaGuard = args.includes('--arena-guard') || process.env.FH_RULES === 'arena' || process.env.WRKL_ARENA_GUARD === '1';

  let instruction = getFlag('--prompt', null);
  const promptFile = getFlag('--prompt-file', null);
  if (!instruction && promptFile) {
    instruction = readFileSync(resolve(promptFile), 'utf8');
  }
  if (!instruction && !process.stdin.isTTY) {
    instruction = readFileSync(0, 'utf8');
  }
  if (!instruction || !instruction.trim()) {
    console.error('Usage: wrkl exec --model <id> [--base-url <url>] [--workspace <dir>] [--prompt <text> | --prompt-file <file> | < stdin]');
    process.exit(1);
  }
  if (!model) {
    console.error('Error: --model (or WRKL_MODEL / OPENAI_MODEL) is required');
    process.exit(1);
  }

  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const result = await runWrklExec({
    workspaceDir,
    instruction,
    model,
    baseUrl,
    apiKey,
    effort,
    maxSteps,
    maxTokens,
    timeoutSec,
    maxCostUsd,
    trajectoryPath: trajectoryPath ? resolve(trajectoryPath) : null,
    eventsPath: eventsPath ? resolve(eventsPath) : null,
    arenaGuard,
    agentVersion: pkg.version || '2.0.0',
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok && result.stopReason !== 'max_steps') process.exit(1);
}

function cmdVersion() {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  console.log(`wrkl ${pkg.version}`);
}

if (cmd === 'init') await cmdInit();
else if (cmd === 'demo') await cmdDemo();
else if (cmd === 'up') await cmdUp();
else if (cmd === 'mcp') await cmdMcp();
else if (cmd === 'mutate') await cmdMutate();
else if (cmd === 'blame') await cmdBlame();
else if (cmd === 'stats') await cmdStats();
else if (cmd === 'sync-rules') await cmdSyncRules();
else if (cmd === 'exec') await cmdExec();
else if (cmd === 'share') await cmdShare();
else if (cmd === 'status') await cmdStatus();
else if (cmd === '--version' || cmd === '-v' || cmd === 'version') cmdVersion();
else printHelp();
