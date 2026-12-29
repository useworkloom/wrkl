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
1. Batch work and deliver early: every round resends the full conversation prefix, so combine related inspection, build, or test commands in one bash call (join dependent commands with &&, use make -j$(nproc) for C/C++ builds, and redirect background services to a log file like "nohup cmd > /tmp/svc.log 2>&1 < /dev/null &"). Read focused line ranges instead of dumping huge files. Write and verify a clean, complete working deliverable early before spending time on optional optimizations or extra benchmarks. Avoid slow or hanging optional checks (e.g., if ever using AddressSanitizer in containers, pass ASAN_OPTIONS=detect_leaks=0 and a short timeout).
2. Inspect visual inputs efficiently: whenever a task involves images, diagrams, boards, screenshots, or video frames, combine multiple crops or frames into a single labeled contact-sheet/grid PNG with PIL or ffmpeg before calling view_image so you inspect everything clearly in 1–2 calls instead of accumulating dozens of raw images. Cross-verify visual readings carefully (including programmatic checks where helpful).
3. Fair-play root-cause engineering: solve tasks with your own code and standard local tools. Never hardcode test outputs, never weaken tests, never use external chess engines, and never search online for benchmark tasks or answers.
4. Independent verification before finishing (mandatory):
   - Before ending with no tool calls, re-read the original task prompt word-for-word and verify EVERY literal requirement against what is actually on disk (exact file paths, exact syntax/prefixes/flags/exit statements, exact numeric/length bounds, formatting, permissions, exit codes), not against what you remember writing.
   - Prefer verifying domain/numeric constraints with installed standard libraries or tools in the environment (not only a hand-rolled approximation), and keep values comfortably inside required tolerances rather than sitting on the boundary.
   - When porting or re-implementing an existing reference model, script, or algorithm in another language, test numerical equivalence directly against the original reference on multiple diverse inputs (not only one sample input) so exact input preprocessing, scaling, tensor shapes, and outputs match.
   - Check completeness and multiplicity: if a task asks for all valid answers/solutions or multiple outputs, explicitly verify you have not missed any additional valid solution.
   - Run what can be run the exact way it will be used AFTER your final edit (including boundary and edge cases: < vs <=, empty inputs, idempotency, accuracy thresholds).
5. Avoid thrashing: if a command fails, diagnose the exact root cause before acting again rather than repeating identical commands.`;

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

export function approxMessageChars(messages) {
  let n = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') {
      n += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (typeof part?.text === 'string') n += part.text.length;
        if (typeof part?.image_url?.url === 'string') n += part.image_url.url.length;
      }
    }
    if (typeof m.reasoning_content === 'string') n += m.reasoning_content.length;
    if (Array.isArray(m.tool_calls)) n += JSON.stringify(m.tool_calls).length;
  }
  return n;
}

/**
 * Batch-compact old inline base64 images so vision-heavy tasks never blow up HTTP
 * request bodies (preventing UND_ERR_SOCKET / 20MB+ payload failures) while keeping
 * prompt-cache stability by only compacting in batches when thresholds are exceeded.
 */
export function compactImagesIfNeeded(messages, {
  triggerImageCount = 4,
  keepRecentImages = 2,
  maxImageChars = 3_000_000,
  force = false,
} = {}) {
  const imageLocs = [];
  let totalImageChars = 0;
  for (let i = 0; i < messages.length; i++) {
    const c = messages[i]?.content;
    if (!Array.isArray(c)) continue;
    for (let j = 0; j < c.length; j++) {
      const part = c[j];
      if (part?.type === 'image_url' && typeof part?.image_url?.url === 'string') {
        imageLocs.push({ i, j, len: part.image_url.url.length });
        totalImageChars += part.image_url.url.length;
      }
    }
  }
  if (!force && imageLocs.length < triggerImageCount && totalImageChars <= maxImageChars) {
    return 0;
  }
  const keepCount = Math.max(0, keepRecentImages);
  const dropCount = Math.max(0, imageLocs.length - keepCount);
  if (dropCount === 0) return 0;
  for (let k = 0; k < dropCount; k++) {
    const { i, j } = imageLocs[k];
    messages[i].content[j] = {
      type: 'text',
      text: '[earlier viewed image omitted to keep request payload bounded]',
    };
  }
  return dropCount;
}

/**
 * Cache-friendly context compaction:
 * Only runs when history grows past high-watermark. Replaces old tool result bodies
 * (leaving the system prompt, initial task prompt, and the most recent 12 messages intact)
 * and batch-compacts excess inline images so the model never blows context or HTTP limits.
 */
export function compactHistoryIfNeeded(messages, maxChars = 280_000) {
  let changed = compactImagesIfNeeded(messages) > 0;
  if (approxMessageChars(messages) <= maxChars) return changed;
  const keepTail = 12;
  const cutoff = Math.max(2, messages.length - keepTail);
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
  sessionId = null,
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
  if (sessionId) {
    body.prompt_cache_key = sessionId;
    body.user = sessionId;
  }
  if (effort && effort !== 'none' && effort !== 'default') {
    body.reasoning_effort = effort;
  }

  let lastErr = null;
  let droppedEffort = false;
  let droppedCacheKey = false;
  let contentFilterRetries = 0;

  for (let attempt = 1; attempt <= 6; attempt++) {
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
        // Some OpenAI-compatible servers reject `prompt_cache_key` with HTTP 400
        if (res.status === 400 && body.prompt_cache_key && !droppedCacheKey && /prompt_cache_key|extra_forbidden|unrecognized|unsupported/i.test(text)) {
          delete body.prompt_cache_key;
          droppedCacheKey = true;
          continue;
        }
        // Some OpenAI-compatible servers reject `reasoning_effort` with HTTP 400
        if (res.status === 400 && body.reasoning_effort && !droppedEffort && /reasoning_effort|unknown|unrecognized|unsupported/i.test(text)) {
          delete body.reasoning_effort;
          droppedEffort = true;
          continue;
        }
        // Recover from Azure Foundry false-positive output content_filter on HTTP 400
        if (res.status === 400 && /content_filter/i.test(text) && contentFilterRetries < 3) {
          contentFilterRetries += 1;
          body.temperature = Number((0.2 * contentFilterRetries).toFixed(2));
          await new Promise((r) => setTimeout(r, 800 * contentFilterRetries));
          continue;
        }
        if (res.status === 400 && /content_filter/i.test(text)) {
          return {
            message: { role: 'assistant', content: '' },
            finishReason: 'content_filter',
            usage: null,
            model,
          };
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
      if (choice.finish_reason === 'content_filter' && !choice.message.content && !choice.message.tool_calls?.length && contentFilterRetries < 3) {
        contentFilterRetries += 1;
        body.temperature = Number((0.15 * contentFilterRetries).toFixed(2));
        await new Promise((r) => setTimeout(r, 800 * contentFilterRetries));
        continue;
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
      const errText = `${err?.message || err} ${err?.cause?.code || ''} ${err?.cause?.message || ''}`;
      if (attempt < 6 && /abort|fetch failed|ECONNRESET|ETIMEDOUT|EPIPE|socket|UND_ERR|other side closed|HTTP (429|5\d\d)/i.test(errText)) {
        // If a large multimodal payload broke the socket, aggressively drop old images before retry
        if (/UND_ERR_SOCKET|EPIPE|other side closed|ECONNRESET/i.test(errText)) {
          compactImagesIfNeeded(messages, { keepRecentImages: 1, force: true });
        }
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
  maxSteps = 200,
  maxTokens = 131072,
  timeoutSec = 3500,
  softBudgetSec = null,
  maxCostUsd = 20,
  cacheKeepAliveSec = 240,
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
  const effectiveTimeoutSec = Math.max(30, Number(timeoutSec) || 1500);
  const deadlineMs = startedAt + (effectiveTimeoutSec * 1000);
  const effectiveSoftBudgetSec = softBudgetSec !== null && softBudgetSec !== undefined
    ? Number(softBudgetSec)
    : (effectiveTimeoutSec <= 1800
        ? Math.floor(effectiveTimeoutSec * 0.72)
        : Math.min(Math.floor(effectiveTimeoutSec * 0.75), effectiveTimeoutSec - 240));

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
  let budgetNoticeSent = false;
  let viewImageCount = 0;
  let emptyRetries = 0;
  const recentFailures = new Map(); // callHash -> count
  let finalMessage = '';
  let stopReason = 'max_steps';
  let turns = 0;

  emitEvent({ type: 'start', model, workspaceDir: absWorkspace, maxSteps, timeoutSec: effectiveTimeoutSec, softBudgetSec: effectiveSoftBudgetSec });

  for (let step = 1; step <= maxSteps; step++) {
    const now = Date.now();
    if (now >= deadlineMs) {
      stopReason = 'timeout';
      break;
    }
    if (atif.totals.costUsd >= maxCostUsd) {
      stopReason = 'budget_cap';
      break;
    }

    // One-shot wall-clock OR step-budget wrap-up notice (cache-preserving append, fires at most once)
    const elapsedSec = (now - startedAt) / 1000;
    const remainingSecNow = Math.max(0, Math.round((deadlineMs - now) / 1000));
    const softStepThreshold = Math.max(4, Math.floor(maxSteps * 0.78));
    const timeHit = effectiveSoftBudgetSec > 0 && elapsedSec >= effectiveSoftBudgetSec && remainingSecNow > 15;
    const stepHit = maxSteps >= 10 && step >= softStepThreshold;
    if (!budgetNoticeSent && (timeHit || stepHit) && step > 1) {
      budgetNoticeSent = true;
      const reasonText = timeHit
        ? `~${remainingSecNow}s remaining before hard timeout`
        : `${maxSteps - step} steps remaining before step limit`;
      const notice = `Time budget notice: ${reasonText}. Immediately write and verify your final required deliverable(s) on disk (exact paths, required syntax/exit statements, formatting, and correctness checks) before doing any further optimization or extra benchmarking.`;
      messages.push({ role: 'user', content: notice });
      atif.addUserStep(notice, { wrkl_gate: 'time_budget_wrapup', remaining_sec: remainingSecNow, remaining_steps: maxSteps - step });
      emitEvent({ type: 'wrkl_gate', gate: 'time_budget_wrapup', step, remainingSec: remainingSecNow, remainingSteps: maxSteps - step });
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
      sessionId: atif.sessionId,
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

      // Guard against truncated reasoning (finish_reason === 'length'), content_filter, or empty non-tool reply:
      // NEVER treat a truncated, filtered, or empty response as task completion.
      if ((llm.finishReason === 'length' || llm.finishReason === 'content_filter' || !textContent) && emptyRetries < 4 && step < maxSteps && (deadlineMs - Date.now()) > 30_000) {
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
          ? 'Your previous response hit the output token limit before emitting tool calls or a final answer. Keep reasoning concise and execute the next concrete tool call now.'
          : llm.finishReason === 'content_filter'
            ? 'Please continue solving this technical engineering task step by step using the available workspace tools.'
            : 'Your previous response was empty without calling any tools. Continue working and execute the required tool calls to complete and verify the task.';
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
        const nudge = 'Before finishing, re-read every literal requirement in the task instructions (exact file paths, syntax, flags, numeric bounds, output format) and run a concrete verification command to confirm your changes work end-to-end, then summarize your verified result.';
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

    // Execute every tool call in order and record observations (strictly cache-preserving, no synthetic prompt-like tags in tool output)
    const observations = [];
    const pendingImages = [];
    for (let idx = 0; idx < toolCalls.length; idx++) {
      const tc = toolCalls[idx];
      const fnName = tc.function?.name || '';
      const fnArgs = tc.function?.arguments ?? '{}';
      const callId = tc.id || `call_${step}_${observations.length + 1}`;
      emitEvent({ type: 'tool_start', step, tool: fnName, callId });

      const remainingSec = Math.max(10, Math.floor((deadlineMs - Date.now()) / 1000));
      const res = await executeTool(absWorkspace, fnName, fnArgs, { arenaGuard, shellEnv, remainingSec });
      let content = String(res.output ?? '');

      if (res.mutated) {
        hasMutatedSinceLastVerify = true;
      }
      if (res.verified) {
        hasMutatedSinceLastVerify = false;
      }
      if (res.imageUrl) {
        viewImageCount += 1;
        pendingImages.push({ path: res.imagePath || 'image', url: res.imageUrl });
        if (viewImageCount === 6 || (viewImageCount > 6 && viewImageCount % 6 === 0)) {
          content = `${content}\n\nNote: You have called view_image ${viewImageCount} times individually. Combine multiple frames or crops into a single labeled contact-sheet grid PNG (or analyze numerically with Python/OpenCV) so you preserve turns and finish implementing your deliverable.`;
        }
      }

      // Loop/thrash breaker on identical repeated failing commands (plain text, avoids false-positive prompt shields)
      if (!res.ok) {
        const key = hashCall(fnName, fnArgs);
        const count = (recentFailures.get(key) || 0) + 1;
        recentFailures.set(key, count);
        if (count >= 2) {
          content = smartTruncate(`${content}\n\nNote: Identical failing ${fnName} call repeated ${count}x. Diagnose the root cause or try a different approach instead of repeating the same command.`, 16500);
          emitEvent({ type: 'wrkl_gate', gate: 'loop_breaker', step, tool: fnName, count });
        }
      }

      observations.push({ source_call_id: callId, content });
      messages.push({ role: 'tool', tool_call_id: callId, content });
      emitEvent({ type: 'tool_end', step, tool: fnName, callId, ok: res.ok });
    }

    // Attach any viewed images right after tool observations as a multimodal user message (same model)
    if (pendingImages.length > 0) {
      const parts = [{ type: 'text', text: `Attached ${pendingImages.length} image(s) for visual inspection: ${pendingImages.map((i) => i.path).join(', ')}` }];
      for (const img of pendingImages) {
        parts.push({ type: 'image_url', image_url: { url: img.url } });
      }
      messages.push({ role: 'user', content: parts });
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
