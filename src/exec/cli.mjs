#!/usr/bin/env node
/**
 * Standalone container-friendly CLI entrypoint for `wrkl exec`.
 * Zero imports outside `src/exec/*` so it ships as a tiny self-contained bundle
 * for Harbor, Runta (FrontierHarness Arena), Hugging Face Harness-Hub, and tbench.ai.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runWrklExec } from './agent.mjs';

const args = process.argv.slice(2);

function getFlag(name, fallback = null) {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

if (args.includes('--version') || args.includes('-v')) {
  let ver = '2.0.0';
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    if (pkg.version) ver = pkg.version;
  } catch { /* ignore */ }
  console.log(`wrkl ${ver}`);
  process.exit(0);
}

const workspaceDir = resolve(getFlag('--workspace', getFlag('--dir', process.cwd())));
const model = getFlag('--model', process.env.WRKL_MODEL || process.env.OPENAI_MODEL || '');
const baseUrl = getFlag('--base-url', process.env.WRKL_BASE_URL || process.env.OPENAI_BASE_URL || process.env.OPENAI_API_BASE || 'https://api.openai.com/v1');
const apiKeyEnv = getFlag('--api-key-env', 'OPENAI_API_KEY');
const apiKey = getFlag('--api-key', process.env[apiKeyEnv] || process.env.WRKL_API_KEY || process.env.OPENAI_API_KEY || '');
const effort = getFlag('--effort', process.env.WRKL_EFFORT || null);
const maxSteps = Number(getFlag('--max-steps', '100')) || 100;
const maxTokens = Number(getFlag('--max-tokens', '131072')) || 131072;
const timeoutSec = Number(getFlag('--timeout-sec', '3500')) || 3500;
const softBudgetFlag = getFlag('--soft-budget-sec', null);
const softBudgetSec = softBudgetFlag !== null ? Number(softBudgetFlag) : null;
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

if (!instruction || !instruction.trim() || !model) {
  console.error('Usage: wrkl-exec --model <id> --base-url <url> [--workspace <dir>] [--prompt <text> | --prompt-file <file> | < stdin]');
  process.exit(1);
}

let agentVersion = '2.0.0';
try {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  if (pkg.version) agentVersion = pkg.version;
} catch { /* ignore */ }

const summary = await runWrklExec({
  workspaceDir,
  instruction,
  model,
  baseUrl,
  apiKey,
  effort,
  maxSteps,
  maxTokens,
  timeoutSec,
  softBudgetSec,
  maxCostUsd,
  trajectoryPath: trajectoryPath ? resolve(trajectoryPath) : null,
  eventsPath: eventsPath ? resolve(eventsPath) : null,
  arenaGuard,
  agentVersion,
});

console.log(JSON.stringify(summary, null, 2));
process.exit(!summary.ok && summary.stopReason !== 'max_steps' ? 1 : 0);
