import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  buildDefaultConfig,
  validateConfig,
  detectVerifyCommand,
} from '../src/config.mjs';
import { ControlPlane } from '../src/mcp/server.mjs';
import { startStudioServer } from '../src/studio/server.mjs';

function makeTmpDir(prefix = 'wrkl-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('ToS guardrail: validateConfig rejects duplicate local CLI runners for same provider', () => {
  const dir = makeTmpDir();
  try {
    const cfg = buildDefaultConfig(dir);
    cfg.localRunners = [
      { id: 'codex-1', provider: 'codex', binary: 'codex', enabled: true },
      { id: 'codex-2', provider: 'codex', binary: 'codex', enabled: true },
    ];
    assert.throws(
      () => validateConfig(cfg, dir),
      /ToS guardrail|duplicate localRunner/i,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ToS guardrail: validateConfig allows 1 local runner per provider + multiple cloud API backends', () => {
  const dir = makeTmpDir();
  try {
    const cfg = buildDefaultConfig(dir);
    cfg.localRunners = [
      { id: 'claude-local', provider: 'claude', binary: 'claude', enabled: true },
      { id: 'codex-local', provider: 'codex', binary: 'codex', enabled: true },
      { id: 'agy-local', provider: 'agy', binary: 'agy', enabled: true },
    ];
    cfg.cloudBackends = [
      { id: 'azure-1', provider: 'azure-foundry', model: 'deepseek-v4.1-flash-1017', authMode: 'entra-id', enabled: true },
      { id: 'azure-2', provider: 'azure-foundry', model: 'kimi-k3.1-pro', authMode: 'entra-id', enabled: true },
      { id: 'openai-1', provider: 'openai-api', model: 'gpt-5', authMode: 'api-key', enabled: true },
    ];
    const validated = validateConfig(cfg, dir);
    assert.equal(validated.localRunners.length, 3);
    assert.equal(validated.cloudBackends.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectVerifyCommand auto-detects Turborepo, Go, and Python projects', () => {
  const turboDir = makeTmpDir('wrkl-turbo-');
  const goDir = makeTmpDir('wrkl-go-');
  const pyDir = makeTmpDir('wrkl-py-');
  try {
    fs.writeFileSync(path.join(turboDir, 'turbo.json'), '{}');
    fs.writeFileSync(path.join(turboDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0');
    assert.match(detectVerifyCommand(turboDir), /turbo run typecheck/);

    fs.writeFileSync(path.join(goDir, 'go.mod'), 'module example.com/test\n');
    assert.equal(detectVerifyCommand(goDir), 'go test ./...');

    fs.writeFileSync(path.join(pyDir, 'pyproject.toml'), '[project]\nname = "demo"\n');
    assert.equal(detectVerifyCommand(pyDir), 'pytest');
  } finally {
    fs.rmSync(turboDir, { recursive: true, force: true });
    fs.rmSync(goDir, { recursive: true, force: true });
    fs.rmSync(pyDir, { recursive: true, force: true });
  }
});

test('detectVerifyCommand and CLI init detect Elixir Mix projects', () => {
  const dir = makeTmpDir('wrkl-elixir-');
  try {
    fs.writeFileSync(path.join(dir, 'mix.exs'), 'defmodule Demo.MixProject do\n  use Mix.Project\nend\n');
    assert.equal(detectVerifyCommand(dir), 'mix test');

    // A Phoenix project may also have JavaScript test scripts.
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'echo js' } }));
    assert.equal(detectVerifyCommand(dir), 'mix test');

    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    const binPath = path.resolve(import.meta.dirname, '..', 'bin', 'wrkl.mjs');
    const out = execFileSync(process.execPath, [binPath, 'init', '--dir', dir], { encoding: 'utf8' });
    assert.match(out, /Detected verify command: mix test/);
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'wrkl.config.json'), 'utf8'));
    assert.equal(cfg.refinery.verifyCommand, 'mix test');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI `wrkl init` scaffolds wrkl.config.json, .env.example, and .wrkl/registry on a clean repo', () => {
  const dir = makeTmpDir('wrkl-init-');
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sample-app', scripts: { test: 'echo ok' } }));

    const binPath = path.resolve(import.meta.dirname, '..', 'bin', 'wrkl.mjs');
    const out = execFileSync(process.execPath, [binPath, 'init', '--dir', dir], { encoding: 'utf8' });
    assert.match(out, /Initialized \.wrkl\/registry/);

    const cfgPath = path.join(dir, 'wrkl.config.json');
    assert.ok(fs.existsSync(cfgPath), 'wrkl.config.json should exist');
    assert.ok(fs.existsSync(path.join(dir, '.env.example')), '.env.example should exist');
    assert.ok(fs.existsSync(path.join(dir, '.wrkl', 'registry', 'decisions.json')), 'decisions.json should exist');

    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const validated = validateConfig(parsed, dir);
    assert.equal(validated.project.integrationBranch, 'wrkl/integration');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ControlPlane: 3-layer memory (Decision Ledger cap, Pitfall promotion, Mail cto-* alias & 10k truncation)', () => {
  const dir = makeTmpDir('wrkl-mcp-');
  try {
    const stateFile = path.join(dir, 'state.json');
    const regDir = path.join(dir, 'registry');
    fs.mkdirSync(regDir, { recursive: true });
    fs.writeFileSync(path.join(regDir, 'product.json'), JSON.stringify({ name: 'test-repo', invariants: [] }));

    const plane = new ControlPlane({
      repoDir: dir,
      dataDir: dir,
      regDir,
    });

    // 1. Decision Ledger hard-capped at 20 active rules
    for (let i = 1; i <= 22; i++) {
      plane.callTool('wl_decision_add', {
        scope: 'global',
        title: `Rule #${i}`,
        decision: `Always keep diffs scoped to claimed file paths (#${i}).`,
        rationale: 'Prevent unrelated edits',
      });
    }
    const listRes = plane.callTool('wl_decisions_list', {});
    assert.ok(listRes.count <= 20, `Expected <= 20 active decisions, got ${listRes.count}`);

    // 2. Pitfall recurrence promotion
    plane.callTool('wl_pitfall_add', {
      agentId: 'vp-1',
      title: 'Missing package typecheck',
      symptom: 'Refinery fails tsc after unit tests pass',
      rule: 'Run package typecheck before PoW',
      paths: ['src/'],
    });
    const pit2 = plane.callTool('wl_pitfall_add', {
      agentId: 'vp-1',
      title: 'Missing package typecheck',
      symptom: 'Refinery fails tsc after unit tests pass',
      rule: 'Run package typecheck before PoW',
      paths: ['src/'],
    });
    assert.ok(pit2 && pit2.id, 'addPitfall should return saved pitfall entry');
    const baselines = plane.callTool('wl_baselines_get', {});
    assert.ok(baselines.recurringPitfalls.length >= 1, 'Repeated pitfall should appear in recurringPitfalls');

    // 3. Mail cto-* aliasing + 10k body cap warning
    const bigBody = 'A'.repeat(10500);
    const mailRes = plane.callTool('wl_mail_send', {
      from: 'vp-1',
      to: 'cto-my-project',
      subject: 'Long report',
      body: bigBody,
    });
    assert.ok(mailRes.id, 'wl_mail_send should return message id');
    assert.equal(mailRes.truncated, true);
    assert.equal(mailRes.to, 'antigravity');

    // 4. wl_registry_update matches schema (`budgetPolicy`)
    const regRes = plane.callTool('wl_registry_update', {
      section: 'budgetPolicy',
      value: { softAlertUsd: 100, hardCapUsd: 300 },
    });
    assert.equal(regRes.budgetPolicy.hardCapUsd, 300);

    // 5. wl_verify_plan returns generic commands without hardcoded org packages
    const plan = plane.callTool('wl_verify_plan', { paths: ['packages/core/src/index.ts'] });
    assert.ok(Array.isArray(plan.commands) && plan.commands.length > 0);
    assert.ok(!plan.commands.some((c) => /@workloom-|engineering\/mcp/.test(c)));

    // 6. wl_task_review accepts CHANGES_REQUESTED (matching MCP schema)
    const story = plane.callTool('wl_story_create', {
      title: 'Schema alignment test',
      why: 'Verify CHANGES_REQUESTED verdict works end-to-end',
      tasks: [{ title: 'Add helper', paths: ['src/helper.js'] }],
    });
    const taskId = story.tasks[0].id;
    plane.callTool('wl_task_claim', { taskId, agentId: 'cloud-builder-1' });
    // Seed a valid awaiting_review state to test verdict handling directly
    plane.mutate((st) => {
      const t = st.tasks.find((x) => x.id === taskId);
      t.status = 'awaiting_review';
      t.pow = { author: 'cloud-builder-1', commitSha: 'abc1234', summary: 'Implemented helper' };
    });
    const rev = plane.callTool('wl_task_review', {
      taskId,
      reviewerAgentId: 'reviewer-vp',
      verdict: 'CHANGES_REQUESTED',
      notes: 'Please add edge-case handling for empty input arrays.',
    });
    assert.equal(rev.task.review.verdict, 'CHANGES_REQUESTED');
    assert.equal(rev.task.reviewRounds, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Studio HTTP Server: demo mode serves /api/health, /api/memory, owner-locked /api/mail/send, and /v1/*', async () => {
  const dir = makeTmpDir('wrkl-srv-');
  try {
    const rawCfg = buildDefaultConfig(dir);
    rawCfg.studio.port = 0; // Ephemeral port
    const cfg = validateConfig(rawCfg, dir);
    const started = await startStudioServer({ config: cfg, demoMode: true });
    const addr = started.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.demoMode, true);
      assert.equal(health.pushNotifier?.mode, 'push-on-mail (0 tokens when idle)');

      const memRes = await fetch(`${baseUrl}/api/memory`);
      assert.equal(memRes.status, 200);
      const mem = await memRes.json();
      assert.ok(Array.isArray(mem.decisions));
      assert.ok(Array.isArray(mem.recurringPitfalls));

      // Owner-locked mail: spoofing `from: "vp-1"` must still send as `from: "owner"`
      const mailRes = await fetch(`${baseUrl}/api/mail/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'vp-1', to: 'antigravity', subject: 'Hello', body: 'Status?' }),
      });
      assert.equal(mailRes.status, 200);
      const mailJson = await mailRes.json();
      assert.equal(mailJson.ok, true);
      assert.equal(mailJson.message.from, 'owner');

      // Virtual key proxy endpoints
      const modelsRes = await fetch(`${baseUrl}/v1/models`);
      assert.equal(modelsRes.status, 200);

      const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(chatRes.status, 401);
    } finally {
      await started.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Multi-Department Core: Artifact ledger, human-selected lane, max-2 skeptic breaker, and upstream wl_context_get injection', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-dept-'));
  try {
    fs.writeFileSync(path.join(tmp, 'PRODUCT_BIBLE.md'), '# PRODUCT_BIBLE\nCustomer-first positioning.\n');
    fs.writeFileSync(path.join(tmp, 'DESIGN.md'), '# DESIGN\n--wl-action: #4450BE\n');
    fs.mkdirSync(path.join(tmp, 'reg'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'reg', 'product.json'), JSON.stringify({ name: 'demo', rules: [] }));
    const cp = new ControlPlane({ dataDir: path.join(tmp, 'mcp'), regDir: path.join(tmp, 'reg'), repoDir: tmp, artifactsDir: path.join(tmp, 'artifacts') });

    // 1. Upsert PRD with citations warning when empty, then add citations
    const prd1 = cp.callTool('wl_artifact_upsert', {
      kind: 'prd',
      title: 'Fast Import Flow',
      lane: 'full_prd_design',
      summary: 'Simplify CSV import to 2 steps.',
      body: '# PRD\nWHEN user uploads CSV, THE SYSTEM SHALL auto-map columns.',
    });
    assert.equal(prd1.ok, true);
    assert.equal(prd1.warnings.length, 1);
    assert.equal(prd1.artifact.lane, 'full_prd_design');

    // 2. Max-2 internal skeptic review cycles escalates cleanly to Owner (anti-ping-pong circuit breaker)
    const r1 = cp.callTool('wl_artifact_approve', { id: prd1.artifact.id, verdict: 'request_changes', actor: 'cpo_skeptic', notes: 'Cut scope' });
    assert.equal(r1.status, 'changes_requested');
    assert.equal(r1.escalatedToOwner, false);
    const r2 = cp.callTool('wl_artifact_approve', { id: prd1.artifact.id, verdict: 'request_changes', actor: 'cpo_skeptic', notes: 'Still bloated' });
    assert.equal(r2.escalatedToOwner, true);
    assert.equal(r2.status, 'in_review');

    // 3. Owner approves PRD -> automatically injected into wl_context_get for downstream Engineering
    const r3 = cp.callTool('wl_artifact_approve', { id: prd1.artifact.id, verdict: 'approve', actor: 'owner', notes: 'LGTM' });
    assert.equal(r3.status, 'approved');

    // 4. Human can also select fast_track even for a new feature story
    const st = cp.callTool('wl_story_create', {
      title: 'Quick Badge Feature',
      lane: 'fast_track',
      linkedArtifactIds: [prd1.artifact.id],
      tasks: [{ title: 'Build badge', paths: ['src/badge.ts'], verifyCmd: 'echo ok' }],
    });
    assert.equal(st.story.lane, 'fast_track');

    const ctx = cp.callTool('wl_context_get', { taskId: st.tasks[0].id });
    assert.ok(ctx.upstreamContext);
    assert.equal(ctx.upstreamContext.lane, 'fast_track');
    assert.ok(ctx.upstreamContext.contracts.productBible);
    assert.ok(ctx.upstreamContext.contracts.designSystem);
    assert.ok(ctx.upstreamContext.linkedArtifacts.some((a) => a.id === prd1.artifact.id));

    // 5. Phase 0 backport: waveWindow + audit-only lookahead guard
    const fm = cp.callTool('wl_fleet_mode', { activeWave: 1, waveWindow: 2 });
    assert.equal(fm.fleet.waveWindow, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Multi-Department HTTP Routes: DesignProvider (Stitch fallback + SVG sanitizer) & Unified LiveProvider (GPT-1.2 Live default + Gemini Duplex)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-dept-http-'));
  const cfg = validateConfig({
    ...buildDefaultConfig(tmp),
    studio: { host: '127.0.0.1', port: 0, dataDir: '.wrkl/data', registryDir: '.wrkl/registry', artifactsDir: '.wrkl/artifacts' },
  }, tmp);
  const srv = await startStudioServer({ config: cfg, demoMode: true });
  try {
    // 1. Departments status shows GPT-1.2 Live default + Stitch v1
    const st = await fetch(`${srv.url}/api/departments/status`).then((r) => r.json());
    assert.equal(st.ok, true);
    assert.equal(st.liveProvider.defaultProvider, 'openai-realtime');
    assert.equal(st.liveProvider.providers['openai-realtime'].model, 'gpt-live-1.2');
    assert.equal(st.liveProvider.providers['gemini-live'].model, 'gemini-live-duplex-1');
    assert.equal(st.designProvider.activeProvider, 'artboards');

    // 2. Artboard generation (falls back cleanly to DESIGN.md HTML when Stitch is requested without STITCH_API_KEY) + preview serves HTML
    const ab = await fetch(`${srv.url}/api/design/artboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Onboarding Screen', prompt: 'Clean 2-step setup', provider: 'stitch' }),
    }).then((r) => r.json());
    assert.equal(ab.ok, true);
    assert.ok(ab.artifact.htmlPreviewUrl);
    const previewHtml = await fetch(`${srv.url}${ab.artifact.htmlPreviewUrl}`).then((r) => r.text());
    assert.match(previewHtml, /Onboarding Screen/);

    // 3. SVG asset strips <script> & inline handlers
    const svgRes = await fetch(`${srv.url}/api/design/svg`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'empty-inbox', svg: '<svg viewBox="0 0 24 24" onclick="alert(1)"><script>evil()</script><circle cx="12" cy="12" r="8"/></svg>' }),
    }).then((r) => r.json());
    assert.equal(svgRes.ok, true);
    const servedSvg = await fetch(`${srv.url}${svgRes.asset.url}`).then((r) => r.text());
    assert.ok(!servedSvg.includes('<script>'));
    assert.ok(!servedSvg.includes('onclick='));

    // 4. Live Room DataChannel tool call executes cleanly into wl-mcp
    const tc = await fetch(`${srv.url}/api/live/tool-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'wl_artifact_upsert', args: { kind: 'prd', title: 'Live Room PRD', lane: 'full_prd_design', summary: 'Created via DataChannel' } }),
    }).then((r) => r.json());
    assert.equal(tc.ok, true);
    assert.equal(tc.result.ok, true);

    // 5. Org Chart & Virtual File System Explorer
    const og = await fetch(`${srv.url}/api/org/graph`).then((r) => r.json());
    assert.equal(og.ok, true);
    assert.equal(og.departments.length, 5);
    assert.ok(og.folders.length >= 6);
    const of = await fetch(`${srv.url}/api/org/file?ref=ledger:decisions`).then((r) => r.json());
    assert.equal(of.ok, true);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Build 1 & 2 & 3: Bi-Temporal AI Brain, Workloom Meet LiveKit Bridge, Dual-Brain Disagree & Commit, and Console v2.0 UI', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-v2-'));
  const cfg = validateConfig({
    ...buildDefaultConfig(tmp),
    studio: { host: '127.0.0.1', port: 0, dataDir: '.wrkl/data', registryDir: '.wrkl/registry', artifactsDir: '.wrkl/artifacts' },
  }, tmp);
  fs.writeFileSync(path.join(tmp, 'PRODUCT_BIBLE.md'), '# PRODUCT_BIBLE\nCustomer-first light-mode executive console.\n');
  fs.writeFileSync(path.join(tmp, 'DESIGN.md'), '# DESIGN\nGoogle AI Studio x Stripe x Apple light-first design system.\n');

  const srv = await startStudioServer({ config: cfg, demoMode: true });
  try {
    // 1. Seed 2 decisions, supersede the first, link graph edge, and verify Bi-Temporal filtering
    const d1 = await fetch(`${srv.url}/api/memory/decisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'architecture', title: 'Legacy Monolithic E2E Gate', decision: 'Run all Playwright specs in one monolithic VM process.' }),
    }).then((r) => r.json());
    assert.equal(d1.ok, true);
    const d2 = await fetch(`${srv.url}/api/memory/decisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'architecture', title: 'Sharded Per-Spec E2E Gate', decision: 'Run Playwright specs sharded with 8 workers and warm stack.' }),
    }).then((r) => r.json());
    assert.equal(d2.ok, true);

    const oldNodeId = `decision:${d1.entry.id}`;
    const newNodeId = `decision:${d2.entry.id}`;
    const sup = await fetch(`${srv.url}/api/brain/supersede`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldId: oldNodeId, newId: newNodeId, reason: 'Replaced by sharded E2E architecture' }),
    }).then((r) => r.json());
    assert.equal(sup.ok, true);

    const lnk = await fetch(`${srv.url}/api/brain/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fromId: newNodeId, toId: 'bible:design', relation: 'AFFECTS', note: 'Speeds up UI verification' }),
    }).then((r) => r.json());
    assert.equal(lnk.ok, true);

    // Active query excludes superseded node by default, includes it when includeSuperseded=true
    const qActive = await fetch(`${srv.url}/api/brain/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'Monolithic E2E Gate', topK: 8 }),
    }).then((r) => r.json());
    assert.equal(qActive.ok, true);
    assert.ok(!qActive.hits.some((h) => h.id === oldNodeId), 'Superseded node must be excluded from active Brain query');

    const qAll = await fetch(`${srv.url}/api/brain/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'Monolithic E2E Gate', includeSuperseded: true, topK: 8 }),
    }).then((r) => r.json());
    assert.ok(qAll.hits.some((h) => h.id === oldNodeId), 'Superseded node should be visible when includeSuperseded=true');

    const audit = await fetch(`${srv.url}/api/brain/status`).then((r) => r.json());
    assert.equal(audit.ok, true);
    assert.ok(audit.stats.supersededNodes >= 1);
    assert.ok(audit.stats.totalEdges >= 1);

    // 2. Proactive CEO Call Request + Dual-Brain Live Provider (Disagree & Commit + Active Interrogation)
    const callReq = await fetch(`${srv.url}/api/calls/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'cpo', topic: 'Reconcile PRD v2 with CTO Feasibility', urgency: 'high', agenda: ['Resolve staged delivery tradeoffs'] }),
    }).then((r) => r.json());
    assert.equal(callReq.ok, true);
    assert.ok(callReq.callRequest.id);

    const liveSt = await fetch(`${srv.url}/api/live/status`).then((r) => r.json());
    assert.equal(liveSt.ok, true);
    assert.equal(liveSt.dualBrainEnabled, true);
    assert.equal(liveSt.antiSycophancyProtocol, 'disagree-and-commit');
    assert.ok(liveSt.tools.includes('query_ai_brain'));
    assert.ok(liveSt.tools.includes('consult_deep_brain'));
    assert.ok(liveSt.tools.includes('log_ceo_override'));

    // DataChannel tool call: query_ai_brain + log_ceo_override
    const brainTc = await fetch(`${srv.url}/api/live/tool-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'query_ai_brain', args: { query: 'Sharded E2E Gate', topK: 5 } }),
    }).then((r) => r.json());
    assert.equal(brainTc.ok, true);
    assert.ok(brainTc.result.count >= 1);

    const ovTc = await fetch(`${srv.url}/api/live/tool-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'log_ceo_override',
        args: {
          agentRole: 'cpo',
          topic: 'Ship Console v2.0 in Wave 1',
          agentObjection: 'Prefer phased rollout over 2 weeks',
          ceoDecision: 'Ship Light-first Console v2.0 immediately',
        },
      }),
    }).then((r) => r.json());
    assert.equal(ovTc.ok, true);
    assert.equal(ovTc.result.ok, true);

    // 3. Workloom Meet LiveKit HS256 JWT minting works cleanly when configured
    const { mintLiveKitToken } = await import('../src/departments/meet-bridge.mjs');
    const tok = mintLiveKitToken({ apiKey: 'devkey', apiSecret: 'devsecret1234567890', roomName: 'exec-sync', identity: 'cpo-agent', name: 'CPO' });
    assert.equal(tok.split('.').length, 3);
    const payload = JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(payload.sub, 'cpo-agent');
    assert.equal(payload.video.room, 'exec-sync');

    // 4. Console v2.0 Light-first UI assets served cleanly
    const indexHtml = await fetch(`${srv.url}/`).then((r) => r.text());
    assert.match(indexHtml, /data-theme="light"/);
    assert.match(indexHtml, /\/console-v2\.css/);
    assert.match(indexHtml, /\/console-v2\.js/);
    assert.match(indexHtml, /id="view-brain"/);
    assert.equal((await fetch(`${srv.url}/console-v2.css`)).status, 200);
    assert.equal((await fetch(`${srv.url}/console-v2.js`)).status, 200);

    // 5. External Consultant Sandbox (Read-Only) + Joint Roundtable (CPO coral + CTO verse) + Memo Promotion
    assert.equal(liveSt.consultantSandboxEnabled, true);
    assert.equal(liveSt.jointRoundtableEnabled, true);
    assert.equal(liveSt.roleVoices.consultant_cpo, 'coral');
    assert.equal(liveSt.roleVoices.consultant_cto, 'verse');
    assert.ok(liveSt.consultantTools.includes('hand_off_floor'));
    assert.ok(liveSt.consultantTools.includes('save_consultation_note'));
    assert.ok(!liveSt.consultantTools.includes('wl_story_create'), 'Consultant sandbox must NOT expose write tools');

    // Sandbox server-side guardrail blocks write tools even if forced
    const blocked = await fetch(`${srv.url}/api/live/tool-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'wl_decision_add', sandbox: true, args: { title: 'Should fail', decision: 'Blocked' } }),
    }).then((r) => r.json());
    assert.equal(blocked.result.ok, false);
    assert.equal(blocked.result.sandboxBlocked, true);

    // Sandbox save_consultation_note & hand_off_floor succeed cleanly
    const noteRes = await fetch(`${srv.url}/api/live/tool-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'save_consultation_note', sandbox: true, args: { category: 'option', author: 'consultant_cpo', note: 'Use 3-door Home screen.' } }),
    }).then((r) => r.json());
    assert.equal(noteRes.result.ok, true);
    assert.equal(noteRes.result.sandboxOnly, true);

    const floorRes = await fetch(`${srv.url}/api/live/tool-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'hand_off_floor', sandbox: true, args: { to: 'consultant_cto', prompt: 'Is this feasible?' } }),
    }).then((r) => r.json());
    assert.equal(floorRes.result.floorAction, 'hand_off_floor');

    // LiveKit join-room endpoint returns zero developer env-var jargon
    const jr = await fetch(`${srv.url}/api/meet/join-room`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'consult', roles: ['consultant_cpo', 'consultant_cto'], goal: 'Simplify dashboard' }),
    }).then((r) => r.json());
    assert.equal(jr.ok, true);
    assert.equal(jr.roundtable, true);
    assert.ok(!String(jr.reason || '').includes('departments.env'), 'Must never leak internal env file jargon');

    // Private Consultation Memo -> Promote to Fast-Track Story -> Delete
    const memoRes = await fetch(`${srv.url}/api/consultations/memo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Dashboard Simplification Options',
        roles: ['consultant_cpo', 'consultant_cto'],
        goal: 'Make entry and exit obvious',
        notes: [{ category: 'recommendation', author: 'consultant_cpo', note: '3-Door Home + 5-item sidebar' }],
      }),
    }).then((r) => r.json());
    assert.equal(memoRes.ok, true);
    assert.equal(memoRes.memo.status, 'sandbox');

    const promRes = await fetch(`${srv.url}/api/consultations/${memoRes.memo.id}/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'fast_track_story' }),
    }).then((r) => r.json());
    assert.equal(promRes.ok, true);
    assert.equal(promRes.memo.status, 'promoted');

    // 6. MBB Consulting Firm: 7-Persona Roster, Late-2026 Frontier Model Picker (Astra/Neon/Helium/6.2 Sol/Kimi/DeepSeek Flash), Read-Only Code Diligence & SteerCo Q&A
    const roster = await fetch(`${srv.url}/api/consultancy/roster`).then((r) => r.json());
    assert.equal(roster.ok, true);
    assert.equal(roster.personas.length, 7);
    assert.ok(roster.catalog.some((m) => m.provider === 'azure-foundry' && m.model === 'gpt-6.3-astra'));
    assert.ok(roster.catalog.some((m) => m.provider === 'google-gemini' && m.model === 'gemini-4-neon'));
    assert.ok(roster.catalog.some((m) => m.provider === 'google-gemini' && m.model === 'gemini-4-helium'));
    assert.ok(roster.catalog.some((m) => m.provider === 'azure-foundry' && m.model === 'kimi-k3.1-pro'));
    assert.ok(roster.catalog.some((m) => m.provider === 'azure-foundry' && m.model === 'deepseek-v4.1-flash-1017'));
    assert.ok(!roster.catalog.some((m) => m.model === 'gpt-5.3-codex'), 'Deprecated 5.3 models must not appear in catalog');

    // Per-consultant model assignment & preset switching
    const modSave = await fetch(`${srv.url}/api/consultancy/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        preset: 'custom',
        assignments: {
          consultant_cpo: { provider: 'google-gemini', model: 'gemini-4-helium', enabled: true },
          consultant_cto: { provider: 'azure-foundry', model: 'gpt-6.3-astra', enabled: true },
        },
      }),
    }).then((r) => r.json());
    assert.equal(modSave.ok, true);
    assert.equal(modSave.assignments.consultant_cpo.model, 'gemini-4-helium');
    assert.equal(modSave.assignments.consultant_cto.model, 'gpt-6.3-astra');

    // Read-only codebase diligence finds real files without mutating anything
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'billing.ts'), 'export function calculateCredits(usd: number) { return usd * 300; }\n');
    const { inspectCodebaseReadOnly } = await import('../src/departments/consultancy.mjs');
    const dil = inspectCodebaseReadOnly(tmp, ['calculateCredits', 'billing']);
    assert.equal(dil.available, true);
    assert.ok(dil.matches.some((m) => m.path.includes('billing.ts')));

    // Start private MBB engagement (sandboxed) -> verify promotion & cleanup
    const engRes = await fetch(`${srv.url}/api/consultancy/engagements`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        problem: 'Optimize pricing tiers and billing onboarding conversion',
        selectedPersonas: ['managing_partner', 'consultant_cto'],
      }),
    }).then((r) => r.json());
    assert.equal(engRes.ok, true);
    assert.ok(engRes.engagement.id.startsWith('CASE-'));

    const engProm = await fetch(`${srv.url}/api/consultancy/engagements/${engRes.engagement.id}/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'lock_decision', selectedOption: 'Option A: Pragmatic 80/20' }),
    }).then((r) => r.json());
    assert.equal(engProm.ok, true);
    assert.equal(engProm.promotion.target, 'lock_decision');

    assert.equal((await fetch(`${srv.url}/consultancy.js`)).status, 200);

    // 7. Terminal-First CXO Control Plane via MCP (/mcp JSON-RPC): all 10 CXO tools + unified CEO inbox
    const mcpCall = async (method, params = {}) => {
      const r = await fetch(`${srv.url}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return r.json();
    };
    const tList = await mcpCall('tools/list');
    const tNames = (tList.result?.tools || []).map((t) => t.name);
    for (const reqTool of ['wl_projects_summary', 'wl_consult_start', 'wl_consult_list', 'wl_consult_get', 'wl_consult_ask', 'wl_consult_promote', 'wl_consult_rebake', 'wl_consult_approve', 'wl_call_create', 'wl_docs_sync']) {
      assert.ok(tNames.includes(reqTool), `Missing CXO MCP tool: ${reqTool}`);
    }
    // Live voice toolbelt includes deep_web_research, inspect_codebase & consult_case_context
    assert.ok(liveSt.consultantTools.includes('deep_web_research'));
    assert.ok(liveSt.consultantTools.includes('inspect_codebase'));
    assert.ok(liveSt.consultantTools.includes('consult_case_context'));
    const liveCodeTc = await fetch(`${srv.url}/api/live/tool-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'inspect_codebase', sandbox: true, args: { keywords: ['calculateCredits'] } }),
    }).then((r) => r.json());
    assert.equal(liveCodeTc.result.ok, true);
    assert.equal(liveCodeTc.result.readOnly, true);
    assert.ok(liveCodeTc.result.diligence.matches.some((m) => m.path.includes('billing.ts')));

    // Approve consulting brief via MCP + verify per-project scoping
    const appRes = await mcpCall('tools/call', {
      name: 'wl_consult_approve',
      arguments: { caseId: engRes.engagement.id, selectedOption: 'Option A: Pragmatic 80/20', notes: 'Approved for handoff' },
    });
    const appData = JSON.parse(appRes.result.content[0].text);
    assert.equal(appData.ok, true);
    assert.equal(appData.engagement.status, 'approved');
    const summaryRes = await mcpCall('tools/call', { name: 'wl_projects_summary', arguments: {} });
    const summaryData = JSON.parse(summaryRes.result.content[0].text);
    assert.equal(summaryData.ok, true);
    assert.ok(Array.isArray(summaryData.projects));
    assert.ok(Array.isArray(summaryData.recentConsultingCases));

    const callCreateRes = await mcpCall('tools/call', {
      name: 'wl_call_create',
      arguments: { mode: 'consult', roles: ['consultant_cpo', 'consultant_cto'], goal: 'Review CASE via terminal' },
    });
    const callData = JSON.parse(callCreateRes.result.content[0].text);
    assert.equal(callData.ok, true);
    assert.equal(callData.roundtable, true);
    assert.match(callData.studioCallUrl, /#live$/);

    // Unified CEO inbox receives messages addressed to both `owner` and `ceo`
    await mcpCall('tools/call', { name: 'wl_mail_send', arguments: { from: 'managing_partner', to: 'ceo', subject: 'Case ready', body: 'Board Memo ready.' } });
    const ceoInboxRes = await mcpCall('tools/call', { name: 'wl_mail_inbox', arguments: { agentId: 'ceo', projectId: 'all' } });
    const ceoInbox = JSON.parse(ceoInboxRes.result.content[0].text);
    assert.ok(ceoInbox.messages.some((m) => m.subject === 'Case ready'));
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Regression: consultancy.js prevents exponential poll storms & gpt-live-1.2 uses /openai/v1/live/sessions JSON + client delegation', async () => {
  // 1. Regression guard for Bug 1: consultancy.js must NOT use setInterval in renderCasesWorkspace (caused 2^n poll storm & ERR_INSUFFICIENT_RESOURCES)
  const consultSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'studio', 'public', 'consultancy.js'), 'utf8');
  assert.ok(!/setInterval\s*\(/.test(consultSrc), 'consultancy.js must use single-flight setTimeout, never setInterval');
  assert.match(consultSrc, /function renderCasesWorkspace\([^)]*\)\s*\{\s*stopPolling\(\);/);
  assert.match(consultSrc, /data-deck-url=/, 'Slide deck iframe must preserve identity across unchanged poll ticks');

  // 2. Regression guard for Bug 2: mock Azure Foundry enforcing real gpt-live-1.2 contract
  const http = await import('node:http');
  let capturedPath = null;
  let capturedBody = null;
  const mockFoundry = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      capturedPath = req.url;
      if (req.url.startsWith('/voice-live/realtime/calls') && req.url.includes('gpt-live-1.2')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'invalid_model', message: 'Model gpt-live-1.2 is a GPT Live model; connect to /voice-live/live/sessions instead.' } }));
        return;
      }
      if (req.method === 'POST' && req.url === '/openai/v1/live/sessions') {
        const body = JSON.parse(raw);
        capturedBody = body;
        // Enforce Azure Foundry strict schema (reject unknown session.voice / session.tools)
        if (body.session?.voice !== undefined || body.session?.tools !== undefined) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'unknown_parameter', message: 'Unknown parameter on session' } }));
          return;
        }
        assert.equal(body.session?.model, 'gpt-live-1.2');
        assert.equal(body.session?.audio?.output?.voice, 'coral');
        assert.equal(body.session?.delegation?.type, 'client');
        assert.equal(body.transport?.type, 'webrtc');
        assert.ok(String(body.transport?.sdp || '').startsWith('v=0'));
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          session: { id: 'live_mock_session_01' },
          transport: { type: 'webrtc', sdp: 'v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n' },
        }));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
  });

  await new Promise((r) => mockFoundry.listen(0, '127.0.0.1', r));
  const fPort = mockFoundry.address().port;
  const prevEp = process.env.AZURE_FOUNDRY_ENDPOINT;
  const prevKey = process.env.AZURE_FOUNDRY_API_KEY;
  process.env.AZURE_FOUNDRY_ENDPOINT = `http://127.0.0.1:${fPort}`;
  process.env.AZURE_FOUNDRY_API_KEY = 'test-key';

  const tmp = makeTmpDir('wrkl-live-reg-');
  try {
    const { createLiveProvider } = await import('../src/departments/live-provider.mjs');
    const lp = createLiveProvider({
      config: { liveProvider: { provider: 'azure-foundry', azureFoundry: { endpoint: `http://127.0.0.1:${fPort}`, authMode: 'api-key', model: 'gpt-live-1.2' } } },
      repoDir: tmp,
    });
    const out = await lp.proxyWebRtcOffer({
      sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n',
      role: 'consultant_cpo',
      goal: 'Audit onboarding',
      roundtable: true,
    });
    assert.equal(out.ok, true, `Expected ok:true, got ${JSON.stringify(out)}`);
    assert.equal(capturedPath, '/openai/v1/live/sessions');
    assert.equal(out.protocol, 'gpt-live');
    assert.equal(out.supportsNativeVideo, true);
    assert.equal(out.sessionId, 'live_mock_session_01');
    assert.match(out.sdpAnswer, /^v=0/);
    assert.equal(capturedBody.session.audio.output.voice, 'coral');

    // Delegation endpoint works cleanly even offline (local-brain-summary fallback)
    const del = await lp.handleLiveDelegation({ role: 'consultant_cpo', sandbox: true, goal: 'Audit onboarding', transcript: 'CEO: What is our pricing model?' });
    assert.equal(del.ok, true);
    assert.ok(typeof del.commentary === 'string' && del.commentary.length > 0);
  } finally {
    if (prevEp === undefined) delete process.env.AZURE_FOUNDRY_ENDPOINT; else process.env.AZURE_FOUNDRY_ENDPOINT = prevEp;
    if (prevKey === undefined) delete process.env.AZURE_FOUNDRY_API_KEY; else process.env.AZURE_FOUNDRY_API_KEY = prevKey;
    mockFoundry.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Workloom Meet Multi-Agent Orchestrator: room parsing, floor mutex intent commands, VAD gate, and full-screen /meet/:code + PDF routes', async () => {
  const { parseMeetRoomCode, detectFloorCommand, computePcm16Rms } = await import('../src/departments/meet-orchestrator.mjs');

  // 1. Workloom Meet URL & code parsing
  assert.equal(parseMeetRoomCode('https://meet.useworkloom.com/KITE-4827'), 'kite-4827');
  assert.equal(parseMeetRoomCode('https://meet.useworkloom.com/kite-4827/room'), 'kite-4827');
  assert.equal(parseMeetRoomCode('KITE-4827'), 'kite-4827');
  assert.match(parseMeetRoomCode(''), /^exec-[a-f0-9]{6}$/);

  // 2. Deterministic floor & anti-chaos commands
  const roles = ['consultant_cpo', 'consultant_cto'];
  assert.deepEqual(detectFloorCommand('Please stay quiet for a second', roles), { action: 'quiet_all' });
  assert.deepEqual(detectFloorCommand('I want the CPO to talk with the CTO', roles), { action: 'debate', first: 'consultant_cpo', second: 'consultant_cto' });
  assert.deepEqual(detectFloorCommand('Hey Verse, what about latency?', roles), { action: 'give_floor', role: 'consultant_cto' });
  assert.deepEqual(detectFloorCommand('Coral what is the UX issue?', roles), { action: 'give_floor', role: 'consultant_cpo' });
  assert.deepEqual(detectFloorCommand('Mute CTO please', roles), { action: 'mute_agent', role: 'consultant_cto' });
  assert.equal(detectFloorCommand('Give me a poll on these options', roles)?.tool, 'poll');
  assert.equal(detectFloorCommand('Share the PDF report', roles)?.tool, 'share_doc');
  assert.equal(detectFloorCommand('Create a breakout room for CTO', roles)?.tool, 'breakout');

  // 3. PCM16 RMS VAD gate separates silence from speech
  assert.equal(computePcm16Rms(new Int16Array(480)), 0);
  const loud = new Int16Array(480);
  loud.fill(2500);
  assert.ok(computePcm16Rms(loud) > 2000);

  // 4. Full-screen /meet/:code UI, /meet-room.js, orchestrator API, and printable PDF report
  const tmp = makeTmpDir('wrkl-meet-ui-');
  const cfg = validateConfig({
    ...buildDefaultConfig(tmp),
    studio: { host: '127.0.0.1', port: 0, dataDir: '.wrkl/data', registryDir: '.wrkl/registry', artifactsDir: '.wrkl/artifacts' },
  }, tmp);
  const srv = await startStudioServer({ config: cfg, demoMode: true });
  try {
    const meetHtmlRes = await fetch(`${srv.url}/meet/kite-4827`);
    assert.equal(meetHtmlRes.status, 200);
    const meetHtml = await meetHtmlRes.text();
    assert.match(meetHtml, /id="tiles-grid"/);
    assert.match(meetHtml, /id="btn-quiet-all"/);
    assert.match(meetHtml, /id="btn-debate"/);
    assert.match(meetHtml, /id="btn-quick-poll"/);
    assert.match(meetHtml, /id="btn-share-pdf"/);
    assert.equal((await fetch(`${srv.url}/meet-room.js`)).status, 200);

    const roomsRes = await fetch(`${srv.url}/api/meet/orchestrator/rooms`).then((r) => r.json());
    assert.equal(roomsRes.ok, true);
    assert.ok(Array.isArray(roomsRes.rooms));

    const briefRes = await fetch(`${srv.url}/api/meet/room/kite-4827/brief.html`);
    assert.equal(briefRes.status, 200);
    assert.match(await briefRes.text(), /Executive Call Brief/);

    const eng = await fetch(`${srv.url}/api/consultancy/engagements`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ problem: 'PDF export check unique-zebra-pricing-hypothesis', selectedPersonas: ['managing_partner'] }),
    }).then((r) => r.json());
    const pdfRes = await fetch(`${srv.url}/api/consultancy/engagements/${eng.engagement.id}/pdf`);
    assert.equal(pdfRes.status, 200);
    assert.match(await pdfRes.text(), /Download \/ Print PDF/);

    // 5. Anti-context-poisoning invariant: unapproved sandbox case is NOT in AI Brain; approved brief IS indexed!
    await fetch(`${srv.url}/api/brain/sync`, { method: 'POST' });
    const beforeBrain = await fetch(`${srv.url}/api/brain/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'unique-zebra-pricing-hypothesis', topK: 5 }),
    }).then((r) => r.json());
    assert.ok(!beforeBrain.hits.some((h) => h.id === `consult:${eng.engagement.id}`), 'Unapproved sandbox case must NEVER pollute AI Brain');

    await fetch(`${srv.url}/api/consultancy/engagements/${eng.engagement.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selectedOption: 'Option A: Zebra Pilot Tier', notes: 'Approved for pilot clients' }),
    });
    const afterBrain = await fetch(`${srv.url}/api/brain/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'unique-zebra-pricing-hypothesis', topK: 5 }),
    }).then((r) => r.json());
    assert.ok(afterBrain.hits.some((h) => h.id === `consult:${eng.engagement.id}` && h.kind === 'approved_brief'), 'Approved consulting brief must be indexed in AI Brain');
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3-Layer Progressive Codebase Diligence: covers app-packages & capabilities with diversity, focusPaths, outlines & slices', async () => {
  const { inspectCodebaseReadOnly, extractCodeOutline, readCodeSlice, searchRepoLines } = await import('../src/departments/consultancy.mjs');
  const tmp = makeTmpDir('wrkl-diligence-');
  try {
    // Seed 8 noisy files in apps/api/ PLUS deep target files in capabilities/ and app-packages/
    fs.mkdirSync(path.join(tmp, 'apps', 'api', 'src'), { recursive: true });
    for (let i = 1; i <= 8; i++) {
      fs.writeFileSync(path.join(tmp, 'apps', 'api', 'src', `route${i}.ts`), `export function route${i}() { return "channel mailbox workflow"; }\n`);
    }
    fs.mkdirSync(path.join(tmp, 'capabilities', 'mailbox', 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'capabilities', 'mailbox', 'src', 'account.ts'), 'export async function connectMailboxAccount(id: string) {\n  return { ok: true, id };\n}\n');
    fs.mkdirSync(path.join(tmp, 'app-packages', 'channels', 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'app-packages', 'channels', 'src', 'buy.ts'), 'export async function buyPhoneNumber(country: string) {\n  return { country, credits: 0 };\n}\n');
    fs.mkdirSync(path.join(tmp, 'app-packages', 'frontdesk', 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'app-packages', 'frontdesk', 'src', 'flow.ts'), 'export function runFrontdeskFlow() { return "channel routing"; }\n');

    const res = inspectCodebaseReadOnly(tmp, ['mailbox', 'channel', 'buyPhoneNumber', 'frontdesk'], {
      focusPaths: ['capabilities/mailbox/src/account.ts'],
      depth: 'standard',
    });
    assert.equal(res.available, true);
    const paths = res.matches.map((m) => m.path);
    assert.ok(paths.includes('capabilities/mailbox/src/account.ts'), 'Must include pinned focusPath inside capabilities/');
    assert.ok(paths.includes('app-packages/channels/src/buy.ts'), 'Must discover app-packages/channels/src/buy.ts');
    assert.ok(paths.includes('app-packages/frontdesk/src/flow.ts'), 'Must discover app-packages/frontdesk/src/flow.ts');
    // Per-package diversity cap prevents apps/api from eating all slots
    const apiCount = paths.filter((p) => p.startsWith('apps/api/')).length;
    assert.ok(apiCount <= 3, `Expected per-package diversity cap <= 3 for apps/api, got ${apiCount}`);

    // Outline & Slice & Search helpers work cleanly
    const out = extractCodeOutline(tmp, 'app-packages/channels/src/buy.ts');
    assert.ok(out.symbols.some((s) => s.includes('buyPhoneNumber')));
    const sl = readCodeSlice(tmp, 'capabilities/mailbox/src/account.ts', 1, 3);
    assert.match(sl.content, /connectMailboxAccount/);
    const hits = searchRepoLines(tmp, 'buyPhoneNumber', 'app-packages/channels');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].path, 'app-packages/channels/src/buy.ts');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('wrkl Capture v1: element pin, screenshot, PII redaction, CORS, 2-way MCP resolve & batch dispatch', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-cap-'));
  const cfg = validateConfig({
    ...buildDefaultConfig(tmp),
    studio: { host: '127.0.0.1', port: 0, dataDir: '.wrkl/data', registryDir: '.wrkl/registry', artifactsDir: '.wrkl/artifacts' },
  }, tmp);
  const srv = await startStudioServer({ config: cfg, demoMode: true });
  try {
    // 1. CORS preflight works for Chrome Extension & cross-origin staging apps
    const optRes = await fetch(`${srv.url}/api/captures`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    // 2. Drop a capture with 1x1 PNG screenshot + React Fiber + Bearer token that MUST be redacted
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const created = await fetch(`${srv.url}/api/captures`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        note: 'Save button fails silently with Bearer secret_token_1234567890',
        severity: 'p0',
        url: 'https://app.example.com/crm/deals',
        element: {
          selector: 'button.save-deal',
          reactComponent: 'DealEditorDrawer',
          reactTree: ['DealEditorDrawer', 'DealsScreen'],
          sourceFile: 'apps/web/src/crm/DealEditorDrawer.tsx',
          sourceLine: 142,
          rect: { x: 100, y: 200, width: 120, height: 36 },
        },
        consoleLogs: [{ level: 'error', message: 'TypeError: Cannot read properties of undefined' }],
        networkLogs: [{ method: 'POST', url: '/api/deals', status: 500, ok: false, durationMs: 412, responseSnippet: '{"error":"boom"}' }],
        breadcrumbs: [{ type: 'click', target: 'button.save-deal', text: 'Save Deal' }],
        screenshotDataUrl: tinyPng,
      }),
    }).then((r) => r.json());
    assert.equal(created.ok, true);
    assert.equal(created.capture.seq, 1);
    assert.ok(created.capture.id.startsWith('CAP-'));
    assert.ok(!created.capture.note.includes('secret_token_1234567890'), 'Must redact Bearer token');
    assert.ok(created.capture.screenshotUrl);

    // 3. Screenshot serves HTTP 200 PNG
    const imgRes = await fetch(`${srv.url}${created.capture.screenshotUrl}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');

    // 4. Native MCP tools: wl_capture_list -> wl_capture_get -> wl_capture_batch_send -> wl_capture_resolve
    const mcpCall = (name, args) => fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }).then((r) => r.json()).then((j) => JSON.parse(j.result.content[0].text));

    const listOut = await mcpCall('wl_capture_list', { status: 'open' });
    assert.equal(listOut.ok, true);
    assert.equal(listOut.counts.open, 1);
    assert.equal(listOut.captures[0].reactComponent, 'DealEditorDrawer');

    const getOut = await mcpCall('wl_capture_get', { id: created.capture.id });
    assert.equal(getOut.ok, true);
    assert.equal(getOut.capture.element.sourceFile, 'apps/web/src/crm/DealEditorDrawer.tsx');
    assert.equal(getOut.capture.networkLogs[0].status, 500);

    const batchOut = await mcpCall('wl_capture_batch_send', { note: 'Fix P0 before demo' });
    assert.equal(batchOut.ok, true);
    assert.equal(batchOut.count, 1);
    assert.ok(batchOut.batchId.startsWith('BATCH-'));

    const resOut = await mcpCall('wl_capture_resolve', { id: created.capture.id, status: 'resolved', commitSha: 'abc1234', notes: 'Fixed null guard' });
    assert.equal(resOut.ok, true);
    assert.equal(resOut.capture.status, 'resolved');
    assert.equal(resOut.capture.resolution.commitSha, 'abc1234');
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('wrkl Capture v2: video Range 206, 90s Instant Replay, HAR 1.2 + GraphQL + WS, Storage redaction, Pin Threads & Markdown', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-cap2-'));
  const cfg = validateConfig({
    ...buildDefaultConfig(tmp),
    studio: { host: '127.0.0.1', port: 0, dataDir: '.wrkl/data', registryDir: '.wrkl/registry', artifactsDir: '.wrkl/artifacts' },
  }, tmp);
  const srv = await startStudioServer({ config: cfg, demoMode: true });
  try {
    const fakeWebm = `data:video/webm;base64,${Buffer.from('1a45dfa3010000000000001f4286810142f78101', 'hex').toString('base64')}`;
    const t0 = Date.now() - 12000;
    const created = await fetch(`${srv.url}/api/captures`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        note: 'Checkout spinner freezes after UpdateCart mutation',
        severity: 'p0',
        kind: 'video_clip',
        url: 'https://app.example.com/billing',
        selectedText: 'Processing payment...',
        regionRect: { x: 20, y: 40, width: 320, height: 140 },
        videoDataUrl: fakeWebm,
        videoDurationMs: 12000,
        transcriptSegments: [{ tOffsetMs: 2500, text: 'I clicked pay and nothing happened' }],
        replayEvents: [
          { t: t0, type: 'snapshot', url: '/billing', w: 1280, h: 720, html: '<html><body><h1>Billing</h1></body></html>' },
          { t: t0 + 3000, type: 'click', x: 100, y: 200, target: 'button.pay', text: 'Pay Now' },
          { t: t0 + 4200, type: 'network_error', status: 502, method: 'POST', url: '/graphql' },
        ],
        networkLogs: [{
          method: 'POST',
          transport: 'xhr',
          url: 'https://app.example.com/graphql',
          status: 502,
          ok: false,
          durationMs: 620,
          tOffsetMs: 4200,
          graphqlOperation: 'UpdateCart',
          requestHeaders: { authorization: 'Bearer super_secret_xyz', 'content-type': 'application/json' },
          responseSnippet: '{"errors":[{"message":"upstream timeout"}]}',
        }],
        wsLogs: [{ type: 'error', url: 'wss://app.example.com/rt', payload: 'socket closed 1006' }],
        env: { platform: 'Linux', language: 'en-US', navTiming: { domContentLoadedMs: 410, loadMs: 820 } },
        storageSnapshot: { localStorage: { auth_token: 'secret_jwt_val', theme: 'light' }, cookieNames: ['sid'] },
      }),
    }).then((r) => r.json());
    assert.equal(created.ok, true);
    const id = created.capture.id;
    assert.ok(created.capture.videoUrl);
    assert.ok(created.capture.replayUrl);
    assert.equal(created.capture.storageSnapshot.localStorage.auth_token, '[REDACTED]');
    assert.equal(created.capture.storageSnapshot.localStorage.theme, 'light');
    assert.equal(created.capture.networkLogs[0].requestHeaders.authorization, '[REDACTED]');

    // 1. Video supports HTTP 206 Partial Content Range requests
    const vidRange = await fetch(`${srv.url}${created.capture.videoUrl}`, { headers: { Range: 'bytes=0-7' } });
    assert.equal(vidRange.status, 206);
    assert.equal(vidRange.headers.get('content-type'), 'video/webm');
    assert.match(vidRange.headers.get('content-range') || '', /^bytes 0-7\//);

    // 2. Instant Replay trace endpoint returns stored frames
    const repRes = await fetch(`${srv.url}/api/captures/${id}/replay`).then((r) => r.json());
    assert.equal(repRes.ok, true);
    assert.equal(repRes.events.length, 3);

    // 3. HAR 1.2 export includes GraphQL op and redacted header
    const har = await fetch(`${srv.url}/api/captures/${id}/har`).then((r) => r.json());
    assert.equal(har.log.version, '1.2');
    assert.equal(har.log.entries.length, 1);
    assert.equal(har.log.entries[0]._graphqlOperation, 'UpdateCart');

    // 4. 1-Click Copy Markdown endpoint
    const md = await fetch(`${srv.url}/api/captures/${id}/markdown`).then((r) => r.text());
    assert.match(md, /UpdateCart/);
    assert.match(md, /Processing payment\.\.\./);

    // 5. Two-way Pin Thread comment via HTTP + MCP wl_capture_comment
    const cmtHttp = await fetch(`${srv.url}/api/captures/${id}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ author: 'owner', text: 'Happens only on annual plan' }),
    }).then((r) => r.json());
    assert.equal(cmtHttp.ok, true);

    const mcpCall = (name, args) => fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }),
    }).then((r) => r.json()).then((j) => JSON.parse(j.result.content[0].text));

    const cmtMcp = await mcpCall('wl_capture_comment', { id, author: 'cto', text: 'Reproduced — patching timeout guard now.' });
    assert.equal(cmtMcp.ok, true);
    assert.equal(cmtMcp.capture.comments.length, 2);

    // 6. Delete cleans up all media files cleanly
    const delRes = await fetch(`${srv.url}/api/captures/${id}`, { method: 'DELETE' }).then((r) => r.json());
    assert.equal(delRes.ok, true);
    assert.equal(fs.existsSync(created.capture.videoPath), false);
    assert.equal(fs.existsSync(created.capture.replayPath), false);

    // 7. Multi-Step Journey (cross-page trigger -> 84s async wait -> bug -> blast radius) + storyboard Markdown + cleanup
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const jrn = await fetch(`${srv.url}/api/captures`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'journey',
        note: 'Campaign send stalls after 84s and leaves deals & inbox out of sync',
        severity: 'p0',
        journeySteps: [
          { role: 'trigger', url: 'https://app.example.com/campaigns', note: 'Clicked Launch Campaign', screenshotDataUrl: tinyPng },
          { role: 'wait', waitMs: 84000, url: 'https://app.example.com/campaigns', note: 'Waited 84s for batch worker', networkLogs: [{ method: 'POST', url: '/api/campaigns/send', status: 504, ok: false, durationMs: 60000 }] },
          { role: 'bug', url: 'https://app.example.com/campaigns', note: 'Job failed silently with 504', screenshotDataUrl: tinyPng },
          { role: 'blast_radius', url: 'https://app.example.com/deals', note: 'Deal stage stuck in Queued', screenshotDataUrl: tinyPng },
        ],
      }),
    }).then((r) => r.json());
    assert.equal(jrn.ok, true);
    assert.equal(jrn.capture.kind, 'journey');
    assert.equal(jrn.capture.journeySteps.length, 4);
    assert.equal(jrn.capture.journeyWaitMs, 84000);
    assert.equal(jrn.capture.networkLogs.length, 1);
    assert.match(jrn.markdown, /WAIT · 84s/);
    assert.match(jrn.markdown, /BLAST_RADIUS/);
    const stepPaths = jrn.capture.journeySteps.map((s) => s.screenshotPath).filter(Boolean);
    assert.equal(stepPaths.length, 3);
    const delJrn = await fetch(`${srv.url}/api/captures/${jrn.capture.id}`, { method: 'DELETE' }).then((r) => r.json());
    assert.equal(delJrn.ok, true);
    for (const p of stepPaths) assert.equal(fs.existsSync(p), false, 'All journey step screenshots must be deleted cleanly');

    // 8. Journey Step Video Staging (POST /api/captures/media-stage) + DesignProvider BYOK & Icon Hydration
    const stg = await fetch(`${srv.url}/api/captures/media-stage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoDataUrl: fakeWebm, videoDurationMs: 9000 }),
    }).then((r) => r.json());
    assert.equal(stg.ok, true);
    assert.ok(stg.videoFile && stg.videoUrl);
    const jrnVid = await fetch(`${srv.url}/api/captures`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'journey',
        note: 'Journey with embedded video step',
        journeySteps: [
          { role: 'video', url: 'https://app.example.com/inbox', note: 'Recorded 9s repro clip', videoFile: stg.videoFile, videoDurationMs: 9000 },
        ],
      }),
    }).then((r) => r.json());
    assert.equal(jrnVid.ok, true);
    assert.ok(jrnVid.capture.journeySteps[0].videoUrl);
    const vidStepRange = await fetch(`${srv.url}${jrnVid.capture.journeySteps[0].videoUrl}`, { headers: { Range: 'bytes=0-3' } });
    assert.equal(vidStepRange.status, 206);
    await fetch(`${srv.url}/api/captures/${jrnVid.capture.id}`, { method: 'DELETE' });

    // 9. DesignProvider BYOK switcher + inline SVG icon hydration on previews
    const dpCfgRes = await fetch(`${srv.url}/api/design/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'local-html' }),
    }).then((r) => r.json());
    assert.equal(dpCfgRes.ok, true);
    assert.equal(dpCfgRes.activeProvider, 'local-html');
    const artRes = await fetch(`${srv.url}/api/artifacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'design_pack',
        title: 'Icon Hydration Check',
        htmlPreview: '<!doctype html><html><body><span class="material-symbols-outlined">settings</span><i data-lucide="sparkles"></i></body></html>',
      }),
    }).then((r) => r.json());
    const prevHtml = await fetch(`${srv.url}/api/artifacts/${artRes.artifact.id}/preview`).then((r) => r.text());
    assert.match(prevHtml, /<svg[^>]+class="wrkl-ico/);
    assert.ok(!prevHtml.includes('material-symbols-outlined'), 'Material icon span must be hydrated to crisp inline SVG');

    // 10. wrkl Artboards (Standalone React + Tailwind + Lucide Multi-Screen Canvas, embeddable for CRM Builders!)
    const hcRes = await fetch(`${srv.url}/api/design/artboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Workloom Help Center Builder Preview',
        domain: 'help_center',
        provider: 'artboards',
        summary: 'Customer-facing help center with live search and article cards',
      }),
    }).then((r) => r.json());
    assert.equal(hcRes.ok, true);
    assert.equal(hcRes.generation.provider, 'artboards');
    const docGet = await fetch(`${srv.url}/api/artifacts/${hcRes.artifact.id}/artboard`).then((r) => r.json());
    assert.equal(docGet.ok, true);
    assert.equal(docGet.artboardDoc.domain, 'help_center');
    assert.equal(docGet.artboardDoc.screens.length, 3);
    const canvasHtml = await fetch(`${srv.url}/api/artifacts/${hcRes.artifact.id}/preview`).then((r) => r.text());
    assert.match(canvasHtml, /All Screens \(3\)/);
    assert.match(canvasHtml, /lucide/);
    const embedHtml = await fetch(`${srv.url}/api/artboards/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ artboardDoc: docGet.artboardDoc, embed: true }),
    }).then((r) => r.text());
    assert.match(embedHtml, /display:\s*none/);

    // 11. wrkl Docs Artboard (Standalone embeddable for Wren/CRM + Studio) + Zero-FOUC v4 Shell
    const wrenDocHtml = await fetch(`${srv.url}/api/doc-artboards/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embed: true,
        doc: {
          id: 'DOC-WREN-1',
          title: 'Wren Q1 Onboarding Plan',
          kind: 'wren_doc',
          verdict: 'Ship email warmup and calendar sync in Week 1.',
          markdown: '## 1. Plan\n\nCheck `apps/api/src/server.ts:42` for routing.\n\n| Step | Owner |\n|---|---|\n| Warmup | Wren |',
          citations: [{ label: 'apps/api/src/server.ts:42', kind: 'file' }],
        },
      }),
    }).then((r) => r.text());
    assert.match(wrenDocHtml, /Wren Q1 Onboarding Plan/);
    assert.match(wrenDocHtml, /wrkl-doc:update/);
    assert.match(wrenDocHtml, /@media print/);

    const artDocHtml = await fetch(`${srv.url}/api/artifacts/${hcRes.artifact.id}/doc`).then((r) => r.text());
    assert.match(artDocHtml, /Workloom Help Center Builder Preview/);
    assert.match(artDocHtml, /da-btn-print/);

    // Frame-0 Zero-FOUC v4 Studio Shell check (no legacy horizontal <nav class="tabs"> flash)
    const indexHtml = await fetch(`${srv.url}/`).then((r) => r.text());
    assert.ok(!indexHtml.includes('<nav class="tabs"'), 'Legacy horizontal tabs must not render on Frame 0');
    assert.match(indexHtml, /id="v2-left-rail"/);
    assert.match(indexHtml, /id="v4-workbench-drawer"/);
    assert.match(indexHtml, /id="v4-doc-backdrop"/);

    // 12. Exhaustive Codebase Diligence: Layer 0 Repo Truth Map + Read-Only Toolbelt + Security Guardrails
    const { buildRepoTruthMap, formatRepoTruthMap, executeRepoTool } = await import('../src/departments/repo-truth.mjs');
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const truthCacheDir = path.join(tmp, 'truth-cache');
    const tm1 = buildRepoTruthMap(repoRoot, { cacheDir: truthCacheDir });
    assert.equal(tm1.available, true);
    assert.ok(tm1.stats.totalFiles >= 20, `expected >=20 indexed files, got ${tm1.stats.totalFiles}`);
    assert.ok(tm1.apiRoutes.length >= 10, `expected >=10 API routes, got ${tm1.apiRoutes.length}`);
    assert.ok(tm1.mcpTools.length >= 5, `expected >=5 MCP tools, got ${tm1.mcpTools.length}`);
    const tm2 = buildRepoTruthMap(repoRoot, { cacheDir: truthCacheDir });
    assert.equal(tm2.builtAt, tm1.builtAt, 'Layer 0 Repo Truth Map should hit HEAD-keyed cache on second call');
    const formattedTm = formatRepoTruthMap(tm1);
    assert.match(formattedTm, /REPO TRUTH MAP/);

    const rgRes = executeRepoTool(repoRoot, { tool: 'rg_search', args: { query: 'renderDocArtboardHtml', dir: 'src' } });
    assert.equal(rgRes.ok, true);
    assert.ok(rgRes.hitCount >= 2);
    const listRes = executeRepoTool(repoRoot, { tool: 'list_files', args: { dir: 'src/artboards' } });
    assert.equal(listRes.ok, true);
    assert.ok(listRes.files.some((f) => f.includes('doc-artboard-runtime.mjs')));
    const outlineRes = executeRepoTool(repoRoot, { tool: 'read_outline', args: { path: 'src/artboards/doc-artboard-runtime.mjs' } });
    assert.equal(outlineRes.ok, true);
    assert.ok(outlineRes.symbols.some((s) => s.includes('renderDocArtboardHtml')));
    const linesRes = executeRepoTool(repoRoot, { tool: 'read_lines', args: { path: 'src/artboards/doc-artboard-runtime.mjs', startLine: 1, endLine: 20 } });
    assert.equal(linesRes.ok, true);
    assert.match(linesRes.content, /wrkl Docs Artboard/);
    // Security guardrails: block .env and path traversal
    const envBlock = executeRepoTool(repoRoot, { tool: 'read_lines', args: { path: '.env' } });
    assert.equal(envBlock.ok, false);
    const travBlock = executeRepoTool(repoRoot, { tool: 'read_lines', args: { path: '../../etc/passwd' } });
    assert.equal(travBlock.ok, false);

    // Depth-scaled 2-round web budgets check
    const { DEPTH_BUDGETS } = await import('../src/departments/consultancy.mjs');
    assert.equal(DEPTH_BUDGETS.quick.webQueriesRound1, 3);
    assert.equal(DEPTH_BUDGETS.standard.webQueriesRound1, 4);
    assert.equal(DEPTH_BUDGETS.deep.webQueriesRound1 + DEPTH_BUDGETS.deep.webQueriesRound2, 8);
    assert.equal(DEPTH_BUDGETS.exhaustive.webQueriesRound1 + DEPTH_BUDGETS.exhaustive.webQueriesRound2, 12);
    assert.equal(DEPTH_BUDGETS.exhaustive.webBrowsePages, 10);
    assert.equal(DEPTH_BUDGETS.exhaustive.maxCitations, 36);

    // 13. AI Narrated Walkthrough (Auto-Framed, Auto-Annotated, Editable Report + Competitor Reference + Dispatch)
    const wkTinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8bAAAAAASUVORK5CYII=';
    const wkSyn = await fetch(`${srv.url}/api/captures/walkthrough/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'auto',
        url: 'https://app.attio.com/records/people',
        transcriptSegments: [
          { tOffsetMs: 500, text: 'Look how clean Attio keeps the inline filter bar at the top of People.' },
          { tOffsetMs: 4200, text: 'When I hover the row actions, the quick-assign menu appears with zero jump.' },
        ],
        keyframes: [
          {
            id: 'kf-1',
            tOffsetMs: 400,
            url: 'https://app.attio.com/records/people',
            pathname: '/records/people',
            reason: 'start',
            viewport: { width: 1440, height: 900, dpr: 2 },
            screenshotDataUrl: wkTinyPng,
            target: {
              selector: '.filter-bar',
              tagName: 'div',
              textSnippet: 'Add filter',
              rect: { x: 120, y: 80, width: 320, height: 40 },
              computedStyles: { fontSize: '13px', color: 'rgb(17, 24, 39)', backgroundColor: 'rgb(255, 255, 255)', display: 'flex' },
            },
          },
          {
            id: 'kf-2',
            tOffsetMs: 4100,
            url: 'https://app.attio.com/records/people',
            pathname: '/records/people',
            reason: 'hover',
            viewport: { width: 1440, height: 900, dpr: 2 },
            screenshotDataUrl: wkTinyPng,
            target: {
              selector: '.row-quick-actions',
              tagName: 'button',
              textSnippet: 'Quick Assign',
              rect: { x: 960, y: 240, width: 140, height: 32 },
            },
          },
        ],
      }),
    }).then((r) => r.json());
    assert.equal(wkSyn.ok, true);
    assert.equal(wkSyn.capture.kind, 'walkthrough');
    assert.equal(wkSyn.capture.intent, 'reference');
    assert.equal(wkSyn.capture.sourceProduct, 'Attio');
    assert.ok(wkSyn.capture.screenshotUrl, 'Walkthrough cover screenshotUrl should be persisted');
    assert.ok(wkSyn.capture.walkthroughReport.frames.length >= 2);
    assert.ok(wkSyn.capture.walkthroughReport.frames[0].annotations.length >= 1);

    // Intent filter lists only references when ?intent=reference
    const refList = await fetch(`${srv.url}/api/captures?intent=reference`).then((r) => r.json());
    assert.equal(refList.ok, true);
    assert.ok(refList.captures.some((c) => c.id === wkSyn.capture.id));

    // Edit annotations + frame note via PATCH /api/captures/:id/walkthrough
    const editedReport = structuredClone(wkSyn.capture.walkthroughReport);
    editedReport.title = 'Attio Inline Filter + Hover Actions Blueprint';
    editedReport.frames[0].annotations.push({
      id: 'ann-custom-1',
      type: 'box',
      xPct: 12,
      yPct: 15,
      wPct: 24,
      hPct: 10,
      label: 'Adopt this exact spacing',
      color: '#0F6B48',
    });
    const wkPatch = await fetch(`${srv.url}/api/captures/${encodeURIComponent(wkSyn.capture.id)}/walkthrough`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ walkthroughReport: editedReport }),
    }).then((r) => r.json());
    assert.equal(wkPatch.ok, true);
    assert.equal(wkPatch.capture.title, 'Attio Inline Filter + Hover Actions Blueprint');
    assert.ok(wkPatch.capture.walkthroughReport.frames[0].annotations.some((a) => a.label === 'Adopt this exact spacing'));

    // Docs & PDF Artboard renders edited walkthrough report
    const wkDocHtml = await fetch(`${srv.url}/api/captures/${encodeURIComponent(wkSyn.capture.id)}/doc`).then((r) => r.text());
    assert.match(wkDocHtml, /Attio Inline Filter \+ Hover Actions Blueprint/);
    assert.match(wkDocHtml, /Adopt this exact spacing/);

    // 1-Click Dispatch to Coding Agent (CXO) & Product Planning (Competitor Dossier)
    const dispCxo = await fetch(`${srv.url}/api/captures/${encodeURIComponent(wkSyn.capture.id)}/dispatch-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'cxo' }),
    }).then((r) => r.json());
    assert.equal(dispCxo.ok, true);
    assert.equal(dispCxo.target, 'cxo');

    const dispPlan = await fetch(`${srv.url}/api/captures/${encodeURIComponent(wkSyn.capture.id)}/dispatch-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'planning' }),
    }).then((r) => r.json());
    assert.equal(dispPlan.ok, true);
    assert.equal(dispPlan.target, 'planning');
    assert.equal(dispPlan.artifact.kind, 'competitor_dossier');

    // Regression: Long 5-min multi-section walkthrough (22 workflow clicks + People + Companies + Files + Notes + trailing narration)
    // must NEVER drop later sections or late narration!
    const { selectStratifiedKeyframes } = await import('../src/departments/walkthrough-ai.mjs');
    const longKfs = [];
    for (let i = 0; i < 22; i++) {
      longKfs.push({
        id: `kf-wf-${i + 1}`,
        tOffsetMs: i * 3000,
        url: 'https://app.attio.com/nividh/workflows/c9a46321-8653-4779-a3fb-05842bfe0681/editor',
        pathname: '/nividh/workflows/c9a46321-8653-4779-a3fb-05842bfe0681/editor',
        reason: i === 0 ? 'start' : 'click',
        screenshotDataUrl: wkTinyPng,
      });
    }
    const laterRoutes = ['/nividh/people', '/nividh/companies', '/nividh/files', '/nividh/notes'];
    laterRoutes.forEach((p, idx) => {
      longKfs.push({
        id: `kf-sec-${idx + 1}`,
        tOffsetMs: 90_000 + idx * 30_000,
        url: `https://app.attio.com${p}`,
        pathname: p,
        reason: 'route',
        screenshotDataUrl: wkTinyPng,
      });
    });
    const sampled12 = selectStratifiedKeyframes(longKfs, 12);
    for (const p of laterRoutes) {
      assert.ok(sampled12.some((k) => k.pathname === p), `Stratified sampler must keep section ${p}`);
    }
    const multiSyn = await fetch(`${srv.url}/api/captures/walkthrough/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'reference',
        url: 'https://app.attio.com/nividh/workflows/c9a46321-8653-4779-a3fb-05842bfe0681/editor',
        transcriptSegments: [
          { tOffsetMs: 5000, text: 'Workflows canvas is smooth.' },
          { tOffsetMs: 92000, text: 'People table has inline filters.' },
          { tOffsetMs: 122000, text: 'Companies syncs automatically from Gmail.' },
          { tOffsetMs: 260000, text: 'Files folder association and team notes are super clean.' },
        ],
        keyframes: longKfs,
      }),
    }).then((r) => r.json());
    assert.equal(multiSyn.ok, true);
    const pathsCovered = new Set(multiSyn.capture.walkthroughReport.frames.map((f) => f.pathname));
    for (const p of laterRoutes) {
      assert.ok(pathsCovered.has(p), `Synthesized multi-section report dropped route ${p}`);
    }
    assert.ok(multiSyn.capture.walkthroughReport.frames.some((f) => f.badge === 'TAKEAWAY' && /Files folder/i.test(f.note)), 'Late narrated takeaway after last screenshot must be preserved');
    const resyn = await fetch(`${srv.url}/api/captures/${encodeURIComponent(multiSyn.capture.id)}/resynthesize`, { method: 'POST' }).then((r) => r.json());
    assert.equal(resyn.ok, true);

    // 14. Virtual-Key Proxy v2: Responses API cached-token metering + daily UTC hard cap + allowlist
    const { calcCostUsd, createVirtualKeyProxy } = await import('../src/studio/vkey-proxy.mjs');
    const cachedCost = calcCostUsd('gpt-6.2-sol', {
      input_tokens: 1_000_000,
      input_tokens_details: { cached_tokens: 900_000 },
      output_tokens: 10_000,
    });
    // 100k uncached * $2.50/M ($0.25) + 900k cached * $0.25/M ($0.225) + 10k out * $10/M ($0.10) = $0.575
    assert.ok(Math.abs(cachedCost - 0.575) < 0.0001, `expected ~$0.575 cached cost, got ${cachedCost}`);

    const vkTmp = path.join(tmp, 'vkey-test');
    const vkp = createVirtualKeyProxy({ dataDir: vkTmp, upstreamBaseUrl: 'http://127.0.0.1:1/v1' });
    const kDaily = vkp.ensureKey({ name: 'test-daily', dailyBudgetUsd: 1, allowedModels: ['gpt-6.2-sol'], rpmLimit: 60 });
    // Force spend >= daily cap in keys file and verify 429 workloom_daily_cap_exceeded
    const vkFile = path.join(vkTmp, 'virtual-keys.json');
    const vkJson = JSON.parse(fs.readFileSync(vkFile, 'utf8'));
    vkJson.keys[0].spentTodayUsd = 1.05;
    fs.writeFileSync(vkFile, JSON.stringify(vkJson, null, 2));
    const vkpReload = createVirtualKeyProxy({ dataDir: vkTmp, upstreamBaseUrl: 'http://127.0.0.1:1/v1' });
    let capStatus = 0;
    let capBody = '';
    const fakeRes = {
      writeHead: (st) => { capStatus = st; },
      end: (b) => { capBody = String(b || ''); },
    };
    await vkpReload.handleRequest(
      { method: 'POST', headers: { authorization: `Bearer ${kDaily.key}` } },
      fakeRes,
      '/v1/responses',
      async () => JSON.stringify({ model: 'gpt-6.2-sol', input: 'hi' }),
    );
    assert.equal(capStatus, 429);
    assert.match(capBody, /workloom_daily_cap_exceeded/);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('15. Linear-grade To-Dos, Triage, Notes, Anti-Rot Privacy & Project Health Pulses (HTTP + MCP + Auto-Close)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-todos-'));
  const regDir = path.join(tmp, '.wrkl', 'registry');
  fs.mkdirSync(regDir, { recursive: true });
  fs.writeFileSync(path.join(regDir, 'product.json'), JSON.stringify({ name: 'test-app', modules: {}, testingPolicy: {}, budgetPolicy: {} }));
  fs.writeFileSync(path.join(regDir, 'decisions.json'), JSON.stringify({ decisions: [] }));
  fs.writeFileSync(path.join(regDir, 'pitfalls.json'), JSON.stringify({ pitfalls: [] }));
  const cfg = validateConfig({
    ...buildDefaultConfig(tmp),
    studio: { host: '127.0.0.1', port: 0, dataDir: '.wrkl/data', registryDir: '.wrkl/registry', artifactsDir: '.wrkl/artifacts' },
  }, tmp);
  const srv = await startStudioServer({ config: cfg, demoMode: true });
  const base = srv.url;
  const mcpCall = async (name, args = {}) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }).then((r) => r.json());
    assert.ok(!res.result?.isError, `MCP tool ${name} failed: ${res.result?.content?.[0]?.text}`);
    return JSON.parse(res.result.content[0].text);
  };

  try {
    // 1. Founder creates a PRIVATE personal note via HTTP
    const privRes = await fetch(`${base}/api/todos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Private founder payroll & equity note',
        body: 'Strictly human-only personal thoughts.',
        bucket: 'personal',
      }),
    }).then((r) => r.json());
    assert.equal(privRes.ok, true);
    assert.equal(privRes.todo.visibility, 'private');

    // 2. Create 12 active 'now' todos (2 pinned) + 1 'later' todo + duplicate check
    const pinned1 = await mcpCall('wl_todo_add', {
      title: 'Fix Pilot Acme Stripe webhook retry',
      bucket: 'now',
      priority: 'p0',
      customer: 'Pilot · Acme Agency',
      pinnedToContext: true,
      checklist: ['Add idempotency key', 'Verify retry backoff'],
    });
    assert.equal(pinned1.ok, true);
    assert.equal(pinned1.todo.checklistTotal, 2);

    // Duplicate detection + dedupe flag
    const dupCheck = await mcpCall('wl_todo_add', {
      title: 'Fix Pilot Acme Stripe webhook retry',
      bucket: 'now',
      dedupe: true,
    });
    assert.equal(dupCheck.deduplicated, true);
    assert.equal(dupCheck.todo.id, pinned1.todo.id);

    for (let i = 0; i < 11; i++) {
      await mcpCall('wl_todo_add', {
        title: `Active focus task number ${i + 1}`,
        bucket: 'now',
        priority: 'p2',
      });
    }
    const laterItem = await mcpCall('wl_todo_add', {
      title: 'Explore multi-region read replicas next quarter',
      bucket: 'later',
      priority: 'p3',
    });
    assert.equal(laterItem.ok, true);

    // 3. Strict Privacy + Zero-Poisoning Cap (<=10) in wl_todo_list and wl_context_get
    const agentList = await mcpCall('wl_todo_list', { bucket: 'all', status: 'open' });
    assert.ok(!agentList.todos.some((t) => t.id === privRes.todo.id), 'Private personal note MUST NOT leak to AI agents');
    assert.ok(agentList.todos.some((t) => t.id === laterItem.todo.id), 'Later item MUST be searchable via wl_todo_list');

    const ctx = await mcpCall('wl_context_get', { scope: 'apps/api' });
    assert.ok(Array.isArray(ctx.pack.activeTodos), 'wl_context_get must include activeTodos');
    assert.equal(ctx.pack.activeTodos.length, 10, 'activeTodos must be hard-capped at 10 to prevent context bloat');
    assert.equal(ctx.pack.activeTodos[0].id, pinned1.todo.id, 'Pinned P0 item must be first in activeTodos');
    assert.ok(!ctx.pack.activeTodos.some((t) => t.id === privRes.todo.id), 'Private note must never inject into wl_context_get');
    assert.ok(!ctx.pack.activeTodos.some((t) => t.id === laterItem.todo.id), 'Later item must never auto-inject into wl_context_get');

    // 4. Snooze (next_wave + resurface) & Sub-checklist update
    const snz = await mcpCall('wl_todo_snooze', { id: pinned1.todo.id, preset: 'next_wave' });
    assert.equal(snz.todo.isSnoozed, true);
    const ctxWhileSnoozed = await mcpCall('wl_context_get', {});
    assert.ok(!ctxWhileSnoozed.pack.activeTodos.some((t) => t.id === pinned1.todo.id), 'Snoozed item must stay hidden from activeTodos');
    srv.mcpPlane._todoStore.resurfaceNextWave(null);
    const afterResurface = await mcpCall('wl_todo_list', { bucket: 'now', status: 'open' });
    assert.ok(afterResurface.todos.some((t) => t.id === pinned1.todo.id && !t.isSnoozed), 'Next-wave snoozed item must resurface');

    // 5. Promote to Story + Auto-Close on Refinery Merge
    const promoted = await mcpCall('wl_todo_promote', { id: pinned1.todo.id, target: 'story', paths: ['apps/api/src/webhooks.ts'] });
    assert.equal(promoted.ok, true);
    assert.ok(promoted.story?.id, 'Promote to story must create a story');
    assert.ok(promoted.todo.linkedTaskId, 'Promote to story must link taskId for auto-close');

    const autoClosed = srv.mcpPlane._todoStore.autoCloseByTask(promoted.todo.linkedTaskId, { commitSha: 'deadbeef1234' });
    assert.deepEqual(autoClosed.closedIds, [pinned1.todo.id]);
    const closedGet = await fetch(`${base}/api/todos/${encodeURIComponent(pinned1.todo.id)}`).then((r) => r.json());
    assert.equal(closedGet.todo.status, 'done');
    assert.equal(closedGet.todo.autoClosedByMerge, true);
    assert.equal(closedGet.todo.completedCommitSha, 'deadbeef1234');

    // 6. Docs Artboard render for rich Markdown note
    const docRes = await fetch(`${base}/api/todos/${encodeURIComponent(privRes.todo.id)}/doc`);
    assert.equal(docRes.status, 200);
    const docHtml = await docRes.text();
    assert.match(docHtml, /Private founder payroll/);

    // 7. Project Health Pulses (MCP + HTTP + wl_context_get)
    const pulseSet = await mcpCall('wl_project_pulse_set', {
      projectId: 'default',
      status: 'on_track',
      summary: 'Wave 1 & 2 merged cleanly; pilot rollout ready.',
      nextMilestone: 'Staging smoke pass',
      blockers: [],
    });
    assert.equal(pulseSet.ok, true);
    assert.equal(pulseSet.pulse.status, 'on_track');

    const pulseHttp = await fetch(`${base}/api/project-pulses`).then((r) => r.json());
    assert.equal(pulseHttp.ok, true);
    assert.ok(pulseHttp.pulses.some((p) => p.pulse?.status === 'on_track'));

    const ctxWithPulse = await mcpCall('wl_context_get', { projectId: 'default' });
    assert.equal(ctxWithPulse.pack.projectPulse?.status, 'on_track');
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('16. Studio v5: Embedded Terminal Sessions, Soft/Hard Budget Telemetry, Live Cap Edits & PoW Gallery', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-v5-'));
  const regDir = path.join(tmp, '.wrkl', 'registry');
  fs.mkdirSync(regDir, { recursive: true });
  fs.writeFileSync(path.join(regDir, 'product.json'), JSON.stringify({ name: 'test-app', modules: {}, testingPolicy: {}, budgetPolicy: {} }));
  fs.writeFileSync(path.join(regDir, 'decisions.json'), JSON.stringify({ decisions: [] }));
  fs.writeFileSync(path.join(regDir, 'pitfalls.json'), JSON.stringify({ pitfalls: [] }));
  const cfg = validateConfig({
    ...buildDefaultConfig(tmp),
    studio: { host: '127.0.0.1', port: 0, dataDir: '.wrkl/data', registryDir: '.wrkl/registry', artifactsDir: '.wrkl/artifacts' },
  }, tmp);
  const srv = await startStudioServer({ config: cfg, demoMode: true });
  try {
    // 1. Terminal sessions endpoint returns local shell fallback cleanly
    const sess = await fetch(`${srv.url}/api/terminal/sessions`).then((r) => r.json());
    assert.equal(sess.ok, true);
    assert.ok(sess.sessions.some((s) => s.id === '__shell__'));

    // 2. Virtual-key v3: soft limit alert + live PATCH update + model/worker telemetry
    const { createVirtualKeyProxy } = await import('../src/studio/vkey-proxy.mjs');
    let softAlertFired = null;
    const vkDir = path.join(tmp, 'vk-v5');
    const proxy = createVirtualKeyProxy({
      dataDir: vkDir,
      upstreamBaseUrl: 'http://127.0.0.1:1/v1',
      onSoftCapAlert: (a) => { softAlertFired = a; },
    });
    const k = proxy.ensureKey({ name: 'v5-harness', dailyBudgetUsd: 100, softBudgetUsd: 70, allowedModels: ['gpt-6.2-sol', 'gpt-6.3-astra'] });
    assert.equal(k.softBudgetUsd, 70);

    const upd = proxy.updateKey(k.id, { dailyBudgetUsd: 120, softBudgetUsd: 80, rpmLimit: 90 });
    assert.equal(upd.ok, true);
    assert.equal(upd.key.dailyBudgetUsd, 120);
    assert.equal(upd.key.softBudgetUsd, 80);

    // 3. System telemetry endpoint returns host RAM/CPU + proxy summary
    const tel = await fetch(`${srv.url}/api/system/telemetry`).then((r) => r.json());
    assert.equal(tel.ok, true);
    assert.ok(tel.host.totalMemGb > 0);
    assert.ok(Array.isArray(tel.proxy.keys));

    // 4. Visual PoW Gallery endpoint works cleanly
    const pow = await fetch(`${srv.url}/api/pow-gallery`).then((r) => r.json());
    assert.equal(pow.ok, true);
    assert.ok(Array.isArray(pow.items));

    // 5. Static vendor xterm bundle served cleanly
    const xtermRes = await fetch(`${srv.url}/vendor/xterm/xterm.min.js`);
    assert.equal(xtermRes.status, 200);
    assert.equal(softAlertFired, null);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('17. wrkl v1.0 OSS Readiness: Polyglot detection, Harness Config, Project-Key Mapping, Watchdog Telemetry, Extension Zip & CPO Removal', async () => {
  // 1. Polyglot verification auto-detection (Rust, Swift, Java, Ruby)
  const rustTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-rust-'));
  fs.writeFileSync(path.join(rustTmp, 'Cargo.toml'), '[package]\nname="demo"\n');
  assert.equal(detectVerifyCommand(rustTmp), 'cargo test');
  fs.rmSync(rustTmp, { recursive: true, force: true });

  const swiftTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-swift-'));
  fs.writeFileSync(path.join(swiftTmp, 'Package.swift'), '// swift-tools-version:6.0\n');
  assert.equal(detectVerifyCommand(swiftTmp), 'swift test');
  fs.rmSync(swiftTmp, { recursive: true, force: true });

  const javaTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-java-'));
  fs.writeFileSync(path.join(javaTmp, 'pom.xml'), '<project/>');
  assert.equal(detectVerifyCommand(javaTmp), 'mvn test');
  fs.rmSync(javaTmp, { recursive: true, force: true });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-v1oss-'));
  const regDir = path.join(tmp, '.wrkl', 'registry');
  fs.mkdirSync(regDir, { recursive: true });
  fs.writeFileSync(path.join(regDir, 'product.json'), JSON.stringify({ name: 'v1-oss', modules: {}, testingPolicy: {}, budgetPolicy: {} }));
  fs.writeFileSync(path.join(regDir, 'decisions.json'), JSON.stringify({ decisions: [] }));
  fs.writeFileSync(path.join(regDir, 'pitfalls.json'), JSON.stringify({ pitfalls: [] }));
  const cfg = validateConfig({
    ...buildDefaultConfig(tmp),
    studio: { host: '127.0.0.1', port: 0, dataDir: '.wrkl/data', registryDir: '.wrkl/registry', artifactsDir: '.wrkl/artifacts' },
  }, tmp);
  const srv = await startStudioServer({ config: cfg, demoMode: true });
  try {
    // 2. Dead CPO tools removed from MCP tools/list
    const toolsRes = await fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }).then((r) => r.json());
    const toolNames = new Set((toolsRes.result?.tools || []).map((t) => t.name));
    assert.equal(toolNames.has('wl_cpo_start'), false, 'Dead CPO waterfall tool should be removed');
    assert.equal(toolNames.has('wl_todo_list'), true, 'To-Do MCP tools must be exposed');

    // 3. Harness Config GET/PATCH persists module toggles & polyglot verifyCommand
    const patchCfg = await fetch(`${srv.url}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modules: { artboards: false, e2eGate: false }, refinery: { verifyCommand: 'cargo test' }, execution: { maxConcurrentAgents: 8 } }),
    }).then((r) => r.json());
    assert.equal(patchCfg.ok, true);
    assert.equal(patchCfg.config.modules.artboards, false);
    assert.equal(patchCfg.config.refinery.verifyCommand, 'cargo test');
    const getCfg = await fetch(`${srv.url}/api/config`).then((r) => r.json());
    assert.equal(getCfg.config.execution.maxConcurrentAgents, 8);

    // 4. Project -> Virtual Key mapping persists cleanly
    const mapRes = await fetch(`${srv.url}/api/system/project-vkeys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'demo-app', keyName: 'harness-project-1' }),
    }).then((r) => r.json());
    assert.equal(mapRes.ok, true);
    assert.equal(mapRes.mapping['demo-app'], 'harness-project-1');

    // 5. Enriched System Telemetry includes baselines, delivery, watchdog & projectVkeys
    const tel = await fetch(`${srv.url}/api/system/telemetry`).then((r) => r.json());
    assert.equal(tel.ok, true);
    assert.ok(tel.baselines && tel.delivery && tel.watchdog);
    assert.equal(tel.projectVkeys['demo-app'], 'harness-project-1');

    // 6. Browser extension .zip download serves valid PK archive
    const zipRes = await fetch(`${srv.url}/api/extensions/wrkl-capture.zip`);
    assert.equal(zipRes.status, 200);
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    assert.equal(zipBuf.subarray(0, 2).toString('utf8'), 'PK', 'Extension zip must be a valid PK archive');
    assert.ok(zipBuf.includes(Buffer.from('manifest.firefox.json')), 'Extension zip must include Firefox manifest');

    // 7. Agents & Queue worker log + task detail/coach/escalate endpoints return 200 (never 404)
    const workersSnap = await fetch(`${srv.url}/api/workers`).then((r) => r.json());
    assert.ok(Array.isArray(workersSnap.workers) && workersSnap.workers.length > 0);
    const firstWorkerId = workersSnap.workers[0].id;
    const logRes = await fetch(`${srv.url}/api/workers/${encodeURIComponent(firstWorkerId)}/log?lines=50`);
    assert.equal(logRes.status, 200);
    const logData = await logRes.json();
    assert.equal(logData.ok, true);
    assert.ok(Array.isArray(logData.lines) && logData.lines.length >= 1);

    const story = srv.mcpPlane.callTool('wl_story_create', {
      title: 'Test Agents & Queue detail route',
      tasks: [{ title: 'T1 inspect detail', allowedPaths: ['src/**'] }],
    });
    const tid = story.tasks[0].id;
    const detRes = await fetch(`${srv.url}/api/mcp/tasks/${encodeURIComponent(tid)}/detail`);
    assert.equal(detRes.status, 200);
    const detData = await detRes.json();
    assert.equal(detData.ok, true);
    assert.equal(detData.task.id, tid);

    const coachRes = await fetch(`${srv.url}/api/mcp/tasks/${encodeURIComponent(tid)}/coach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: 'Focus on edge cases' }),
    });
    assert.equal(coachRes.status, 200);
    const escRes = await fetch(`${srv.url}/api/mcp/tasks/${encodeURIComponent(tid)}/hand-cto`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: 'Need lead review' }),
    });
    assert.equal(escRes.status, 200);
    const detAfter = await fetch(`${srv.url}/api/mcp/tasks/${encodeURIComponent(tid)}/detail`).then((r) => r.json());
    assert.equal(detAfter.task.status, 'needs_lead');
    assert.ok(detAfter.mail.length >= 2);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('18. CTO P0 Fixes: Real Refinery git merge + polyglot verifyCommand + rollback, Deacon patrol/etime, MCP schemas & gitignore', async () => {
  const { createRefinery } = await import('../src/studio/refinery.mjs');
  const { createDeacon, parsePosixEtime } = await import('../src/studio/deacon.mjs');
  const { MCP_TOOLS, handleJsonRpc } = await import('../src/mcp/server.mjs');

  // 1. POSIX etime parser works across macOS BSD & Linux GNU ps formats
  assert.equal(parsePosixEtime('00:45'), 45);
  assert.equal(parsePosixEtime('12:30'), 750);
  assert.equal(parsePosixEtime('01:02:03'), 3723);
  assert.equal(parsePosixEtime('2-03:04:05'), 2 * 86400 + 3 * 3600 + 4 * 60 + 5);

  // 2. MCP tool schemas expose projectId/wave/lane/linkedArtifactIds/acceptanceCriteria on wl_story_create & threadId/subject on wl_mail_send
  const storySchema = MCP_TOOLS.find((t) => t.name === 'wl_story_create');
  assert.ok(storySchema.inputSchema.properties.projectId);
  assert.ok(storySchema.inputSchema.properties.wave);
  assert.ok(storySchema.inputSchema.properties.lane);
  assert.ok(storySchema.inputSchema.properties.linkedArtifactIds);
  assert.ok(storySchema.inputSchema.properties.tasks.items.properties.acceptanceCriteria);
  const charterSchema = MCP_TOOLS.find((t) => t.name === 'wl_project_charter_update');
  assert.equal(charterSchema.inputSchema.properties.artifacts.items.properties.lane, undefined);
  const mailSchema = MCP_TOOLS.find((t) => t.name === 'wl_mail_send');
  assert.ok(mailSchema.inputSchema.properties.threadId);
  assert.ok(mailSchema.inputSchema.properties.subject);

  // 3. initialize returns onboarding instructions
  const initRes = handleJsonRpc(null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.match(initRes.result.instructions, /wl_context_get/);
  assert.match(initRes.result.instructions, /wl_task_submit_pow/);

  // 4. wrkl init appends .wrkl runtime dirs to .gitignore
  const repoTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkl-p0-git-'));
  try {
    const git = (...a) => execFileSync('git', a, { cwd: repoTmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test User');
    fs.writeFileSync(path.join(repoTmp, 'README.md'), '# Sample Repo\n');
    git('add', 'README.md');
    git('commit', '-m', 'init', '-q');

    execFileSync(process.execPath, [path.resolve('bin/wrkl.mjs'), 'init', '--dir', repoTmp], { encoding: 'utf8' });
    const gi = fs.readFileSync(path.join(repoTmp, '.gitignore'), 'utf8');
    assert.ok(gi.includes('.wrkl/data/'), '.gitignore must ignore .wrkl/data/');
    assert.ok(gi.includes('.wrkl/worktrees/'), '.gitignore must ignore .wrkl/worktrees/');
    assert.ok(gi.includes('.wrkl/artifacts/'), '.gitignore must ignore .wrkl/artifacts/');

    // 5. Real wrkl up (demoMode=false) wires real Refinery, Deacon, wl_worker_control, and POST /api/mail/ack
    const cfg = validateConfig({
      ...buildDefaultConfig(repoTmp),
      studio: { host: '127.0.0.1', port: 0, dataDir: '.wrkl/data', registryDir: '.wrkl/registry', artifactsDir: '.wrkl/artifacts' },
      refinery: { verifyCommand: 'node -e "process.exit(0)"', timeoutMinutes: 5, rootPackageTimeoutMinutes: 5, rootPackagePatterns: [], requireWaveVisualPolish: false },
    }, repoTmp);
    const srv = await startStudioServer({ config: cfg, demoMode: false });
    try {
      // wl_worker_control is wired to real supervisor
      const wc = srv.mcpPlane.callTool('wl_worker_control', { action: 'list' });
      assert.equal(wc.ok, true);
      assert.ok(Array.isArray(wc.workers) && wc.workers.length > 0);
      assert.equal(wc.note, undefined);

      // POST /api/mail/ack genuinely acks messages
      const sent = await fetch(`${srv.url}/api/mail/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: 'cto', body: 'Check ack persistence' }),
      }).then((r) => r.json());
      const ackRes = await fetch(`${srv.url}/api/mail/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: sent.message.id }),
      }).then((r) => r.json());
      assert.equal(ackRes.ok, true);
      assert.equal(ackRes.ackedCount, 1);
      const savedMail = srv.mcpPlane.load().mail.find((m) => m.id === sent.message.id);
      assert.equal(savedMail.acked, true);

      // Real Deacon patrol() runs with zero ReferenceErrors
      await srv.deacon.patrol();
      assert.ok(srv.deacon.status().lastPatrolAt);

      // Real Refinery merges a feature branch commit using custom polyglot verifyCommand
      // Even when the feature branch is currently checked out, wrkl/integration must branch from main/master (not HEAD)
      const baseSha = git('rev-parse', 'HEAD');
      git('checkout', '-b', 'feat/t1', '-q');
      fs.writeFileSync(path.join(repoTmp, 'hello.txt'), 'hello wrkl\n');
      git('add', 'hello.txt');
      git('commit', '-m', 'feat: add hello', '-q');
      const goodSha = git('rev-parse', 'HEAD');

      const st = srv.mcpPlane.callTool('wl_story_create', {
        title: 'Refinery real merge test',
        why: 'Verify non-pnpm verifyCommand executes and merges',
        tasks: [{ title: 'Add hello.txt', paths: ['hello.txt'] }],
      });
      const t1 = st.tasks[0].id;
      assert.equal(st.tasks[0].taskType, 'engineering');
      srv.mcpPlane.callTool('wl_task_claim', { taskId: t1, agentId: 'builder-1' });
      srv.mcpPlane.callTool('wl_task_submit_pow', { taskId: t1, agentId: 'builder-1', commitSha: goodSha, baseSha, checksSummary: 'node check passed' });
      srv.mcpPlane.callTool('wl_task_review', { taskId: t1, reviewerAgentId: 'reviewer-1', verdict: 'accept', notes: 'Looks clean' });

      const tickRes = await fetch(`${srv.url}/api/refinery/tick`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.json());
      assert.equal(tickRes.ok, true);
      const mergedTask = srv.mcpPlane.load().tasks.find((x) => x.id === t1);
      assert.equal(mergedTask.mergeStatus, 'merged');
      assert.ok(mergedTask.mergedSha);
      // Confirm real --no-ff merge commit was created (not "Already on trunk")
      const mergeParents = git('rev-list', '--parents', '-n', '1', cfg.project.integrationBranch).split(' ');
      assert.equal(mergeParents.length, 3, 'Refinery must create a real 2-parent --no-ff merge commit even when feature branch was checked out');

      // Idle tick after queue drains must NEVER throw `tasks is not defined` — must run Sprint-Complete Auto-Verify Gate & emit SPRINT_READY
      const idleTick = await fetch(`${srv.url}/api/refinery/tick`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(idleTick.status, 200);
      const idleData = await idleTick.json();
      assert.equal(idleData.ok, true);
      assert.equal(idleData.refinery.verifyStatus, 'passed');
      assert.ok((srv.mcpPlane.load().mail || []).some((m) => m.type === 'SPRINT_READY'), 'Idle verify gate must post SPRINT_READY mail');

      git('checkout', '-', '-q');

      // Real Refinery rolls back cleanly when verifyCommand fails
      git('checkout', '-b', 'feat/t2-bad', '-q');
      fs.writeFileSync(path.join(repoTmp, 'bad.txt'), 'broken\n');
      git('add', 'bad.txt');
      git('commit', '-m', 'feat: bad change', '-q');
      const badSha = git('rev-parse', 'HEAD');
      git('checkout', '-', '-q');

      const failRefinery = createRefinery({
        mcpPlane: srv.mcpPlane,
        config: cfg,
        repoDir: repoTmp,
        worktreeDir: path.join(cfg.worktreesDir, 'refinery'),
        dataDir: cfg.dataDir,
        branchName: cfg.project.integrationBranch,
        verifyCommand: 'node -e "console.error(\'intentional failure\'); process.exit(1)"',
        startTimers: false,
      });
      const st2 = srv.mcpPlane.callTool('wl_story_create', {
        title: 'Refinery rollback test',
        why: 'Verify failing verifyCommand rolls back merge cleanly',
        tasks: [{ title: 'Bad change', paths: ['bad.txt'] }],
      });
      const t2 = st2.tasks[0].id;
      srv.mcpPlane.callTool('wl_task_claim', { taskId: t2, agentId: 'builder-1' });
      srv.mcpPlane.callTool('wl_task_submit_pow', { taskId: t2, agentId: 'builder-1', commitSha: badSha, baseSha, checksSummary: 'node check passed' });
      srv.mcpPlane.callTool('wl_task_review', { taskId: t2, reviewerAgentId: 'reviewer-1', verdict: 'accept', notes: 'Accepted to test gate' });
      await failRefinery.tick();
      const rolledTask = srv.mcpPlane.load().tasks.find((x) => x.id === t2);
      assert.equal(rolledTask.mergeStatus, 'conflict');
      assert.equal(rolledTask.status, 'needs_lead');
      assert.equal(fs.existsSync(path.join(cfg.worktreesDir, 'refinery', 'bad.txt')), false, 'Failing verifyCommand must roll back merged files');
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(repoTmp, { recursive: true, force: true });
  }
});
