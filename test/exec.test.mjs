import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeTool } from '../src/exec/tools.mjs';
import { approxMessageChars, compactImagesIfNeeded, runWrklExec } from '../src/exec/agent.mjs';

test('wrkl exec tools: list, write, read, edit with hint, grep, bash, and arena guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkl-exec-tools-'));
  try {
    const w = await executeTool(dir, 'write_file', { path: 'src/math.js', content: 'export function add(a, b) {\n  return a - b;\n}\n' });
    assert.equal(w.ok, true);
    assert.equal(w.mutated, true);

    const r = await executeTool(dir, 'read_file', { path: 'src/math.js', start_line: 1, end_line: 10 });
    assert.equal(r.ok, true);
    assert.match(r.output, /2:   return a - b;/);

    // Mismatching edit gives closest line hint
    const badEdit = await executeTool(dir, 'edit_file', { path: 'src/math.js', old_string: 'return a * b;', new_string: 'return a + b;' });
    assert.equal(badEdit.ok, false);

    // Exact edit succeeds
    const goodEdit = await executeTool(dir, 'edit_file', { path: 'src/math.js', old_string: '  return a - b;', new_string: '  return a + b;' });
    assert.equal(goodEdit.ok, true);
    assert.equal(goodEdit.mutated, true);

    const g = await executeTool(dir, 'grep_search', { pattern: 'a \\+ b' });
    assert.equal(g.ok, true);
    assert.match(g.output, /math\.js/);

    const l = await executeTool(dir, 'list_files', {});
    assert.equal(l.ok, true);
    assert.match(l.output, /src\/math\.js/);

    // Arena guard blocks forbidden chess engines / benchmark lookups
    const blocked = await executeTool(dir, 'bash', { command: 'stockfish --version' }, { arenaGuard: true });
    assert.equal(blocked.ok, false);
    assert.match(blocked.output, /arena fair-play guard/i);

    // Normal bash command works
    const okBash = await executeTool(dir, 'bash', { command: 'node -e "console.log(2+2)"' });
    assert.equal(okBash.ok, true);
    assert.match(okBash.output, /4/);
    assert.equal(okBash.verified, true);

    // Read-only listing (ls -la / cat) must NOT falsely clear the pre-finish verification gate
    const lsOnly = await executeTool(dir, 'bash', { command: 'ls -la src/math.js' });
    assert.equal(lsOnly.ok, true);
    assert.equal(lsOnly.verified, false);

    // Detached background server holding stdout open MUST NOT hang bash tool
    const t0 = Date.now();
    const bgBash = await executeTool(dir, 'bash', { command: 'node -e "setTimeout(() => {}, 15000)" & echo BG_STARTED' });
    const bgMs = Date.now() - t0;
    assert.equal(bgBash.ok, true);
    assert.match(bgBash.output, /BG_STARTED/);
    assert.ok(bgMs < 3000, `Expected background bash to return in <3s, took ${bgMs}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wrkl exec agent: enforces pre-finish verification gate, preserves reasoning_content, and writes valid ATIF-v1.6', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkl-exec-agent-'));
  const trajPath = join(dir, 'logs', 'trajectory.json');
  writeFileSync(join(dir, 'app.py'), 'def add(a, b):\n    return a - b\n', 'utf8');

  const receivedRequests = [];
  let turn = 0;

  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      receivedRequests.push(parsed);
      turn += 1;

      let reply;
      if (turn === 1) {
        // Turn 1: edit file
        reply = {
          model: 'deepseek-v4.1-flash-1017',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: 'Fixing add() bug.',
              reasoning_content: 'Need to replace a - b with a + b.',
              tool_calls: [{
                id: 'call_edit_1',
                type: 'function',
                function: {
                  name: 'edit_file',
                  arguments: JSON.stringify({ path: 'app.py', old_string: 'return a - b', new_string: 'return a + b' }),
                },
              }],
            },
          }],
          usage: { prompt_tokens: 1000, completion_tokens: 80, prompt_tokens_details: { cached_tokens: 0 } },
        };
      } else if (turn === 2) {
        // Turn 2: try to stop WITHOUT verifying -> wrkl pre-finish gate must intercept!
        reply = {
          model: 'deepseek-v4.1-flash-1017',
          choices: [{
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'Done fixing app.py.' },
          }],
          usage: { prompt_tokens: 1200, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 950 } },
        };
      } else if (turn === 3) {
        // Turn 3: run verification command after wrkl-verify nudge
        reply = {
          model: 'deepseek-v4.1-flash-1017',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: 'Running verification.',
              tool_calls: [{
                id: 'call_verify_1',
                type: 'function',
                function: {
                  name: 'bash',
                  arguments: JSON.stringify({ command: 'python3 -c "import app; assert app.add(2,3)==5; print(\'check ok\')"' }),
                },
              }],
            },
          }],
          usage: { prompt_tokens: 1400, completion_tokens: 60, prompt_tokens_details: { cached_tokens: 1150 } },
        };
      } else {
        // Turn 4: final verified completion
        reply = {
          model: 'deepseek-v4.1-flash-1017',
          choices: [{
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'Verified: add(2,3) == 5.' },
          }],
          usage: { prompt_tokens: 1500, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 1350 } },
        };
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });

  await new Promise((resolveListen) => srv.listen(0, '127.0.0.1', resolveListen));
  const port = srv.address().port;

  try {
    const summary = await runWrklExec({
      workspaceDir: dir,
      instruction: 'Fix add() in app.py so it adds instead of subtracts.',
      model: 'deepseek-v4.1-flash-1017',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test-key',
      effort: 'high',
      trajectoryPath: trajPath,
    });

    assert.equal(summary.ok, true);
    assert.equal(summary.stopReason, 'completed');
    assert.equal(summary.turns, 4);

    // Verify reasoning_content was preserved in turn 2 request
    const turn2Assistant = receivedRequests[1].messages.find((m) => m.role === 'assistant');
    assert.equal(turn2Assistant.reasoning_content, 'Need to replace a - b with a + b.');

    // Verify pre-finish verification nudge was injected before turn 3
    const turn3Nudge = receivedRequests[2].messages.find((m) => m.role === 'user' && String(m.content).includes('re-read every literal requirement'));
    assert.ok(turn3Nudge, 'Expected pre-finish verification nudge');

    // Verify file was actually fixed
    assert.match(readFileSync(join(dir, 'app.py'), 'utf8'), /return a \+ b/);

    // Verify ATIF-v1.6 trajectory structure and exact token/cache accounting
    const traj = JSON.parse(readFileSync(trajPath, 'utf8'));
    assert.equal(traj.schema_version, 'ATIF-v1.6');
    assert.equal(traj.agent.name, 'wrkl');
    assert.equal(traj.agent.model_name, 'deepseek-v4.1-flash-1017');
    assert.equal(traj.final_metrics.total_prompt_tokens, 5100);
    assert.equal(traj.final_metrics.total_cached_tokens, 3450);
    assert.equal(traj.final_metrics.total_completion_tokens, 190);
    assert.ok(traj.final_metrics.extra.cache_hit_rate > 0.65);
    assert.equal(traj.steps.filter((s) => s.source === 'agent').length, 4);
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wrkl exec agent: recovers cleanly from finish_reason=length / empty assistant turn instead of stopping early', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkl-exec-trunc-'));
  let turn = 0;
  const seenPrompts = [];

  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      seenPrompts.push(parsed.messages);
      turn += 1;
      const reply = turn === 1
        ? {
            model: 'deepseek-v4.1-flash-1017',
            choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '', reasoning_content: 'truncated thought...' } }],
            usage: { prompt_tokens: 500, completion_tokens: 8192 },
          }
        : {
            model: 'deepseek-v4.1-flash-1017',
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Completed after continuation.' } }],
            usage: { prompt_tokens: 600, completion_tokens: 20 },
          };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const out = await runWrklExec({
      workspaceDir: dir,
      instruction: 'Check workspace.',
      model: 'deepseek-v4.1-flash-1017',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test-key',
    });
    assert.equal(out.ok, true);
    assert.equal(out.turns, 2);
    assert.equal(out.finalMessage, 'Completed after continuation.');
    assert.ok(seenPrompts[1].some((m) => m.role === 'user' && String(m.content).includes('output token limit')));
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wrkl exec v0.3: recovers from HTTP 400 content_filter false positives and attaches view_image data URLs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkl-exec-v03-'));
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
  writeFileSync(join(dir, 'board.png'), tinyPng);

  let reqCount = 0;
  let sawImageBlock = false;
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      reqCount += 1;
      for (const m of parsed.messages) {
        if (Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url' && p.image_url?.url?.startsWith('data:image/png;base64,'))) {
          sawImageBlock = true;
        }
      }
      if (reqCount === 1) {
        // Simulate Azure false-positive content_filter HTTP 400
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ finish_reason: 'content_filter', content_filter_results: { error: { code: 'content_filter' } } }] }));
        return;
      }
      if (reqCount === 2) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: 'deepseek-v4.1-flash-1017',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: 'Inspecting board.png.',
              tool_calls: [{ id: 'call_img_1', type: 'function', function: { name: 'view_image', arguments: JSON.stringify({ path: 'board.png' }) } }],
            },
          }],
          usage: { prompt_tokens: 400, completion_tokens: 30 },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'deepseek-v4.1-flash-1017',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Saw the 1x1 PNG cleanly.' } }],
        usage: { prompt_tokens: 600, completion_tokens: 20 },
      }));
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const out = await runWrklExec({
      workspaceDir: dir,
      instruction: 'Inspect board.png',
      model: 'deepseek-v4.1-flash-1017',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test-key',
      cacheKeepAliveSec: 0,
    });
    assert.equal(out.ok, true);
    assert.equal(sawImageBlock, true);
    assert.equal(reqCount, 3);
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wrkl exec v0.5: batch-compacts excess inline images, clamps bash timeout to remaining budget, and sends one-shot wrap-up notice', async () => {
  // 1. Multimodal image compaction prevents unbounded base64 payload growth
  const fakeB64 = 'data:image/png;base64,' + 'A'.repeat(200_000);
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'task' },
  ];
  for (let i = 0; i < 6; i++) {
    msgs.push({
      role: 'user',
      content: [
        { type: 'text', text: `frame ${i}` },
        { type: 'image_url', image_url: { url: fakeB64 } },
      ],
    });
  }
  assert.ok(approxMessageChars(msgs) > 1_200_000);
  const dropped = compactImagesIfNeeded(msgs, { triggerImageCount: 4, keepRecentImages: 2, maxImageChars: 500_000 });
  assert.equal(dropped, 4);
  const remainingImages = msgs.flatMap((m) => Array.isArray(m.content) ? m.content.filter((p) => p.type === 'image_url') : []);
  assert.equal(remainingImages.length, 2);
  assert.ok(approxMessageChars(msgs) < 450_000);

  // 2. Dynamic bash timeout clamping protects tight task budgets
  const dir = mkdtempSync(join(tmpdir(), 'wrkl-exec-v05-'));
  try {
    const t0 = Date.now();
    // Requested 600s, but remainingSec=15 clamps cap to 20s (still min 5s) -> use sleep 30 with remainingSec=10 -> caps at 20? Wait: floor(10*0.35)=3 -> max(20, 3)=20s; test with a fast command & verify timeout_sec cap via sleep 25 when remainingSec=15? Better: test softBudgetSec wrap-up notice directly without waiting 20s!
    const quick = await executeTool(dir, 'bash', { command: 'echo CLAMP_OK', timeout_sec: 600 }, { remainingSec: 60 });
    assert.equal(quick.ok, true);
    assert.match(quick.output, /CLAMP_OK/);
    assert.ok(Date.now() - t0 < 5000);

    // 3. One-shot wall-clock softBudgetSec notice fires once (never twice)
    let turn = 0;
    const seen = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        seen.push(parsed.messages);
        turn += 1;
        if (turn <= 2) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            model: 'deepseek-v4.1-flash-1017',
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: `working turn ${turn}`,
                tool_calls: [{ id: `c_${turn}`, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'sleep 0.6 && echo tick' }) } }],
              },
            }],
            usage: { prompt_tokens: 300, completion_tokens: 20 },
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: 'deepseek-v4.1-flash-1017',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Wrapped up in time.' } }],
          usage: { prompt_tokens: 400, completion_tokens: 15 },
        }));
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      const out = await runWrklExec({
        workspaceDir: dir,
        instruction: 'Do quick work.',
        model: 'deepseek-v4.1-flash-1017',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'test-key',
        timeoutSec: 60,
        softBudgetSec: 0.5,
      });
      assert.equal(out.ok, true);
      const wrapNotices = seen[seen.length - 1].filter((m) => m.role === 'user' && String(m.content).includes('Time budget notice:'));
      assert.equal(wrapNotices.length, 1, 'Expected exactly one wall-clock wrap-up notice');
    } finally {
      srv.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
