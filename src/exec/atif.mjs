/**
 * wrkl exec — Native Harbor ATIF-v1.6 Trajectory Builder & Incremental Writer.
 *
 * Conforms strictly to `harbor.models.trajectories.Trajectory` (ATIF-v1.6)
 * so every run is immediately valid on FrontierHarness Arena, Hugging Face
 * Harness Leaderboard (harness-hub), and Terminal-Bench (tbench.ai).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export class AtifTrajectoryWriter {
  constructor({
    outputPath = null,
    agentName = 'wrkl',
    agentVersion = '2.0.0',
    modelName = null,
    toolDefinitions = null,
    sessionId = null,
    extra = null,
  } = {}) {
    this.outputPath = outputPath;
    this.sessionId = sessionId || randomUUID();
    this.agent = {
      name: agentName,
      version: agentVersion,
      ...(modelName ? { model_name: modelName } : {}),
      ...(toolDefinitions ? { tool_definitions: toolDefinitions } : {}),
      ...(extra ? { extra } : {}),
    };
    this.steps = [];
    this.totals = {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      costUsd: 0,
      llmCalls: 0,
    };
  }

  addSystemStep(message) {
    this.steps.push({
      step_id: this.steps.length + 1,
      timestamp: new Date().toISOString(),
      source: 'system',
      message: String(message ?? ''),
    });
    this.flush();
  }

  addUserStep(message, extra = null) {
    const step = {
      step_id: this.steps.length + 1,
      timestamp: new Date().toISOString(),
      source: 'user',
      message: String(message ?? ''),
    };
    if (extra) step.extra = extra;
    this.steps.push(step);
    this.flush();
  }

  addAgentStep({
    modelName,
    reasoningEffort = null,
    message = '',
    reasoningContent = null,
    toolCalls = null,
    observations = null,
    usage = null,
    costUsd = null,
    extra = null,
  }) {
    const step = {
      step_id: this.steps.length + 1,
      timestamp: new Date().toISOString(),
      source: 'agent',
      message: String(message ?? ''),
    };
    if (modelName) step.model_name = modelName;
    if (reasoningEffort) step.reasoning_effort = reasoningEffort;
    if (reasoningContent) step.reasoning_content = reasoningContent;
    if (Array.isArray(toolCalls) && toolCalls.length > 0) {
      step.tool_calls = toolCalls.map((tc) => ({
        tool_call_id: String(tc.id || tc.tool_call_id || `call_${this.steps.length + 1}`),
        function_name: String(tc.function_name || tc.function?.name || ''),
        arguments: normalizeArguments(tc.arguments ?? tc.function?.arguments),
      }));
    }
    if (Array.isArray(observations) && observations.length > 0) {
      step.observation = {
        results: observations.map((obs) => ({
          ...(obs.source_call_id ? { source_call_id: String(obs.source_call_id) } : {}),
          content: String(obs.content ?? ''),
        })),
      };
    }

    if (usage) {
      const promptTokens = Number(usage.prompt_tokens || 0);
      const completionTokens = Number(usage.completion_tokens || 0);
      const cachedTokens = Number(
        usage.prompt_tokens_details?.cached_tokens ??
        usage.cached_tokens ??
        usage.prompt_cache_hit_tokens ??
        0,
      );
      const reasoningTokens = Number(
        usage.completion_tokens_details?.reasoning_tokens ??
        usage.reasoning_tokens ??
        0,
      );
      this.totals.promptTokens += promptTokens;
      this.totals.completionTokens += completionTokens;
      this.totals.cachedTokens += cachedTokens;
      this.totals.reasoningTokens += reasoningTokens;
      this.totals.llmCalls += 1;
      if (typeof costUsd === 'number' && Number.isFinite(costUsd)) {
        this.totals.costUsd += costUsd;
      }

      step.metrics = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        cached_tokens: cachedTokens,
        ...(typeof costUsd === 'number' && Number.isFinite(costUsd) ? { cost_usd: Number(costUsd.toFixed(6)) } : {}),
        ...(reasoningTokens > 0 ? { extra: { reasoning_tokens: reasoningTokens } } : {}),
      };
    }

    if (extra) step.extra = extra;
    this.steps.push(step);
    this.flush();
    return step;
  }

  toJSON(notes = null) {
    const cacheHitRate = this.totals.promptTokens > 0
      ? Number((this.totals.cachedTokens / this.totals.promptTokens).toFixed(4))
      : 0;
    return {
      schema_version: 'ATIF-v1.6',
      session_id: this.sessionId,
      agent: this.agent,
      steps: this.steps,
      ...(notes ? { notes } : {}),
      final_metrics: {
        total_prompt_tokens: this.totals.promptTokens,
        total_completion_tokens: this.totals.completionTokens,
        total_cached_tokens: this.totals.cachedTokens,
        total_cost_usd: Number(this.totals.costUsd.toFixed(6)),
        total_steps: this.steps.length,
        extra: {
          llm_calls: this.totals.llmCalls,
          reasoning_tokens: this.totals.reasoningTokens,
          cache_hit_rate: cacheHitRate,
        },
      },
    };
  }

  flush(notes = null) {
    if (!this.outputPath) return;
    mkdirSync(dirname(this.outputPath), { recursive: true });
    writeFileSync(this.outputPath, JSON.stringify(this.toJSON(notes), null, 2) + '\n', 'utf8');
  }
}

function normalizeArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      return { raw };
    } catch {
      return { raw };
    }
  }
  return {};
}
