/**
 * wrkl exec — Standalone Single-Model Autonomous Coding Agent Engine.
 *
 * Embeds wrkl's empirically verified engineering discipline into a fast,
 * prompt-cache-first, zero-dependency single-model loop:
 *  1. Static byte-stable system prompt + 6 surgical tools (Study #1: rg/git-grep > AST bloat)
 *  2. Cache-preserving history compaction (targets >85% prompt cache hit rate)
 *  3. Reasoning-content preservation for DeepSeek / GLM / Kimi / OpenAI wire parity
 *  4. Deterministic loop/thrash breaker (stops identical failing retries cold)
 *  5. Deterministic pre-finish verification gate (prevents untested edits / Study #2 edge checks)
 *  6. Incremental Harbor ATIF-v1.6 trajectory & token/cost metering
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { TOOL_DEFINITIONS, executeTool, smartTruncate } from './tools.mjs';
import { AtifTrajectoryWriter } from './atif.mjs';

export const WRKL_EXEC_SYSTEM_PROMPT = `You are wrkl, a disciplined senior software and systems engineer working directly inside a Linux workspace.

Operating protocol:
1. Orient fast: inspect the directory layout and relevant files before changing anything. Read exact line ranges rather than dumping huge files.
2. Plan before editing: identify every requirement, file path, exact output format, permission, and edge case in the prompt before writing code.
3. Root-cause engineering: make clean, minimal, accurate changes. Never hardcode test outputs, never delete or weaken existing tests, and never search online for solutions or hidden tests.
4. Independent verification before finishing (mandatory):
   - After your final edit, run real end-to-end verification commands (build, unit tests, CLI execution, boundary/edge cases, exact output format checks).
   - Re-read the original task instructions line by line and verify EVERY literal constraint (exact file paths, exact syntax/prefixes/flags, formatting, exit codes, and edge cases like < vs <= or empty inputs).
   - Only stop and report completion once every requirement is directly verified by tool output.
5. Be concise and direct: avoid repeating failed commands verbatim; if something fails, diagnose the exact root cause before acting again.`;

/** Approximate list prices per 1M tokens (used for local cost estimation when proxy doesn't return cost). */
const MODEL_PRICING_PER_M = {
  'deepseek-v4.1-flash-1017': { in: 0.28, cached: 0.028, out: 0.42 },
  'deepseek-v4.1-flash': { in: 0.28, cached: 0.028, out: 0.42 },
  'deepseek-v4-pro': { in: 0.55, cached: 0.055, out: 2.19 },
  'gpt-6.3-astra': { in: 3.00, cached: 0.30, out: 12.00 },
  'gpt-6.2-sol': { in: 1.50, cached: 0.15, out: 6.00 },
  'gpt-6.1-sol': { in: 1.25, cached: 0.125, out: 5.00 },
};

export function estimateUsageCost(model, usage) {
  if (!usage) return 0;
  const key = Object.keys(MODEL_PRICING_PER_M).find((k) => String(model || '').toLowerCase().includes(k));
  const rate = key ? MODEL_PRICING_PER_M[key] : { in: 0.50, cached: 0.05, out: 1.50 };
  const promptTokens = Number(usage.prompt_tokens || 0);
  const cachedTokens = Number(
    usage.prompt_tokens_details?.cached_tokens ??
    usage.cached_tokens ??
    usage.prompt_cache_hit_tokens ??
    0,
  );
  const uncachedPrompt = Math.max(0, promptTokens - cachedTokens);
  const completionTokens = Number(usage.completion_tokens || 0);
  return ((uncachedPrompt * rate.in) + (cachedTokens * rate.cached) + (completionTokens * rate.out)) / 1_000_000;
}

function approxMessageChars(messages) {
  let n = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') n += m.content.length;
    if (typeof m.reasoning_content === 'string') n += m.reasoning_content.length;
    if (Array.isArray(m.tool_calls)) n += JSON.stringify(m.tool_calls).length;
  }
  return n;
}

/**
 * Cache-friendly context compaction:
 * Only runs when history grows past high-watermark. Replaces old tool result bodies
 * (leaving the system prompt, initial task prompt, and the most recent 10 messages intact)
 * so the model never blows the context window while keeping tool history coherent.
 */
export function compactHistoryIfNeeded(messages, maxChars = 280_000) {
  if (approxMessageChars(messages) <= maxChars) return false;
  const keepTail = 12;
  const cutoff = Math.max(2, messages.length - keepTail);
  let changed = false;
  for (let i = 2; i < cutoff; i++) {
    const m = messages[i];
    if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 600) {
      m.content = `${m.content.slice(0, 320)}\n... [compacted earlier tool output: ${m.content.length} chars] ...`;
      changed = true;
    } else if (m.role === 'assistant' && typeof m.reasoning_content === 'string' && m.reasoning_content.length > 0) {
      // Safe to drop reasoning_content from older turns
      delete m.reasoning_content;
      changed = true;
    }
  }
  return changed;
}

function hashCall(name, rawArgs) {
  return createHash('sha1').update(`${name}:${String(rawArgs || '')}`).digest('hex').slice(0, 12);
}

async function callChatCompletion({
  baseUrl,
  apiKey,
  model,
  messages,
  tools,
  effort,
  maxTokens,
  fetchImpl = fetch,
  timeoutMs = 180_000,
}) {
  const endpoint = baseUrl.replace(/\/+$/, '').endsWith('/chat/completions')
    ? baseUrl.replace(/\/+$/, '')
    : `${baseUrl.replace(/\/+$/, '')}/chat/completions`;

  const body = {
    model,
    messages,
    tools,
    tool_choice: 'auto',
    max_tokens: maxTokens,
  };
  if (effort && effort !== 'none' && effort !== 'default') {
    body.reasoning_effort = effort;
  }

  let lastErr = null;
  let droppedEffort = false;

  for (let attempt = 1; attempt <= 5; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      clearTimeout(timer);

      const text = await res.text();
      if (!res.ok) {
        // Some OpenAI-compatible servers reject `reasoning_effort` with HTTP 400
        if (res.status === 400 && body.reasoning_effort && !droppedEffort && /reasoning_effort|unknown|unrecognized|unsupported/i.test(text)) {
          delete body.reasoning_effort;
          droppedEffort = true;
          continue;
        }
        // Retry transient 429 / 5xx
        if (res.status === 429 || res.status >= 500) {
          lastErr = new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
          await new Promise((r) => setTimeout(r, Math.min(20000, 1000 * (2 ** (attempt - 1)))));
          continue;
        }
        throw new Error(`LLM API HTTP ${res.status}: ${text.slice(0, 500)}`);
      }

      const data = JSON.parse(text);
      const choice = data?.choices?.[0];
      if (!choice || !choice.message) {
        throw new Error(`Malformed completion response: ${text.slice(0, 400)}`);
      }
      return {
        message: choice.message,
        finishReason: choice.finish_reason || null,
        usage: data.usage || null,
        model: data.model || model,
      };
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < 5 && /abort|fetch failed|ECONNRESET|ETIMEDOUT|socket|HTTP (429|5\d\d)/i.test(String(err?.message || err))) {
        await new Promise((r) => setTimeout(r, Math.min(20000, 1000 * (2 ** (attempt - 1)))));
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error('LLM request failed after retries');
}

export async function runWrklExec({
  workspaceDir = process.cwd(),
  instruction,
  model,
  baseUrl,
  apiKey,
  effort = null,
  maxSteps = 80,
  maxTokens = 16384,
  timeoutSec = 1500,
  maxCostUsd = 20,
  trajectoryPath = null,
  eventsPath = null,
  arenaGuard = process.env.FH_RULES === 'arena' || process.env.WRKL_ARENA_GUARD === '1',
  agentVersion = '2.0.0',
  fetchImpl = fetch,
  shellEnv = {},
} = {}) {
  if (!instruction || !String(instruction).trim()) {
    throw new Error('instruction is required');
  }
  if (!model) throw new Error('model is required');
  if (!baseUrl) throw new Error('baseUrl is required');

  const absWorkspace = resolve(workspaceDir);
  const startedAt = Date.now();
  const deadlineMs = startedAt + (Math.max(30, Number(timeoutSec) || 1500) * 1000);

  const emitEvent = (evt) => {
    if (!eventsPath) return;
    mkdirSync(dirname(eventsPath), { recursive: true });
    appendFileSync(eventsPath, JSON.stringify({ ts: new Date().toISOString(), ...evt }) + '\n', 'utf8');
  };

  const atif = new AtifTrajectoryWriter({
    outputPath: trajectoryPath,
    agentName: 'wrkl',
    agentVersion,
    modelName: model,
    toolDefinitions: TOOL_DEFINITIONS,
    extra: {
      effort: effort || 'default',
      arena_guard: Boolean(arenaGuard),
    },
  });

  atif.addSystemStep(WRKL_EXEC_SYSTEM_PROMPT);
  atif.addUserStep(String(instruction).trim());

  const messages = [
    { role: 'system', content: WRKL_EXEC_SYSTEM_PROMPT },
    { role: 'user', content: String(instruction).trim() },
  ];

  // Deterministic discipline trackers (zero extra model calls)
  let hasMutatedSinceLastVerify = false;
  let verifyNudgeSent = false;
  let emptyRetries = 0;
  const recentFailures = new Map(); // callHash -> count
  let finalMessage = '';
  let stopReason = 'max_steps';
  let turns = 0;

  emitEvent({ type: 'start', model, workspaceDir: absWorkspace, maxSteps, timeoutSec });

  for (let step = 1; step <= maxSteps; step++) {
    if (Date.now() >= deadlineMs) {
      stopReason = 'timeout';
      break;
    }
    if (atif.totals.costUsd >= maxCostUsd) {
      stopReason = 'budget_cap';
      break;
    }

    compactHistoryIfNeeded(messages);

    turns += 1;
    const llm = await callChatCompletion({
      baseUrl,
      apiKey,
      model,
      messages,
      tools: TOOL_DEFINITIONS,
      effort,
      maxTokens,
      fetchImpl,
      timeoutMs: Math.min(180_000, Math.max(30_000, deadlineMs - Date.now())),
    });

    const msg = llm.message;
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const stepCost = estimateUsageCost(llm.model || model, llm.usage);

    // Preserve assistant message faithfully (including reasoning_content for DeepSeek/GLM/Kimi)
    const assistantRecord = {
      role: 'assistant',
      content: msg.content ?? '',
      ...(msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}),
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    };
    messages.push(assistantRecord);

    if (toolCalls.length === 0) {
      const textContent = String(msg.content ?? '').trim();

      // Guard against truncated reasoning (finish_reason === 'length') or empty non-tool reply:
      // NEVER treat a truncated or empty response as task completion.
      if ((llm.finishReason === 'length' || !textContent) && emptyRetries < 3 && step < maxSteps && (deadlineMs - Date.now()) > 30_000) {
        emptyRetries += 1;
        atif.addAgentStep({
          modelName: llm.model || model,
          reasoningEffort: effort,
          message: msg.content ?? '',
          reasoningContent: msg.reasoning_content || null,
          usage: llm.usage,
          costUsd: stepCost,
          extra: { finish_reason: llm.finishReason, wrkl_empty_or_truncated: true },
        });
        const cont = llm.finishReason === 'length'
          ? '[wrkl-continue] Your previous response hit max_tokens before emitting tool calls or a final answer. Keep reasoning concise and execute the next concrete tool call now.'
          : '[wrkl-continue] Your previous response was empty without calling any tools. Continue working and execute the required tool calls to complete and verify the task.';
        messages.push({ role: 'user', content: cont });
        atif.addUserStep(cont, { wrkl_gate: 'empty_or_length_continue' });
        emitEvent({ type: 'wrkl_gate', gate: 'empty_or_length_continue', step, finishReason: llm.finishReason });
        continue;
      }

      // One-shot deterministic pre-finish verification gate:
      // If the agent mutated files and tried to stop without running a check afterward, nudge ONCE.
      if (hasMutatedSinceLastVerify && !verifyNudgeSent && step < maxSteps && (deadlineMs - Date.now()) > 30_000) {
        verifyNudgeSent = true;
        atif.addAgentStep({
          modelName: llm.model || model,
          reasoningEffort: effort,
          message: msg.content ?? '',
          reasoningContent: msg.reasoning_content || null,
          usage: llm.usage,
          costUsd: stepCost,
        });
        const nudge = '[wrkl-verify] You modified files without running a verification check afterward. Re-read every literal requirement in the prompt (exact file paths, syntax, flags, output format) and run a concrete command now to verify your changes end-to-end, then summarize your verified result.';
        messages.push({ role: 'user', content: nudge });
        atif.addUserStep(nudge, { wrkl_gate: 'pre_finish_verify' });
        emitEvent({ type: 'wrkl_gate', gate: 'pre_finish_verify', step });
        continue;
      }

      atif.addAgentStep({
        modelName: llm.model || model,
        reasoningEffort: effort,
        message: msg.content ?? '',
        reasoningContent: msg.reasoning_content || null,
        usage: llm.usage,
        costUsd: stepCost,
      });
      finalMessage = textContent;
      stopReason = 'completed';
      emitEvent({ type: 'completed', step, costUsd: atif.totals.costUsd });
      break;
    }

    // Execute every tool call in order and record observations
    const observations = [];
    for (const tc of toolCalls) {
      const fnName = tc.function?.name || '';
      const fnArgs = tc.function?.arguments ?? '{}';
      const callId = tc.id || `call_${step}_${observations.length + 1}`;
      emitEvent({ type: 'tool_start', step, tool: fnName, callId });

      const res = await executeTool(absWorkspace, fnName, fnArgs, { arenaGuard, shellEnv });
      let content = String(res.output ?? '');

      if (res.mutated) {
        hasMutatedSinceLastVerify = true;
      }
      if (res.verified) {
        hasMutatedSinceLastVerify = false;
      }

      // Loop/thrash breaker on identical repeated failing commands
      if (!res.ok) {
        const key = hashCall(fnName, fnArgs);
        const count = (recentFailures.get(key) || 0) + 1;
        recentFailures.set(key, count);
        if (count >= 2) {
          content = smartTruncate(`${content}\n\n[wrkl-guard] Identical failing ${fnName} call repeated ${count}x. Do NOT repeat the same command; inspect the root cause or try a different diagnostic approach.`, 16500);
          emitEvent({ type: 'wrkl_gate', gate: 'loop_breaker', step, tool: fnName, count });
        }
      }

      observations.push({ source_call_id: callId, content });
      messages.push({ role: 'tool', tool_call_id: callId, content });
      emitEvent({ type: 'tool_end', step, tool: fnName, callId, ok: res.ok });
    }

    atif.addAgentStep({
      modelName: llm.model || model,
      reasoningEffort: effort,
      message: msg.content ?? '',
      reasoningContent: msg.reasoning_content || null,
      toolCalls,
      observations,
      usage: llm.usage,
      costUsd: stepCost,
    });
  }

  atif.flush(`stop_reason=${stopReason}`);
  const durationSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
  const summary = {
    ok: stopReason === 'completed',
    stopReason,
    turns,
    durationSec,
    model,
    finalMessage,
    metrics: atif.toJSON().final_metrics,
    trajectoryPath,
  };
  emitEvent({ type: 'done', ...summary });
  return summary;
}
