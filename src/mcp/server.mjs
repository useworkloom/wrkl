#!/usr/bin/env node
/**
 * wl-mcp — Universal Multi-Provider MCP Control Plane (JSON-RPC 2.0).
 * Connects Claude Code, Codex, Antigravity, Gemini CLI, OpenCode, and Cloud APIs to one shared
 * Central Context & Pitfall Registry, Task/Handoff Graph, Cross-Agent Mail,
 * and Deterministic Verification Planner — with ZERO permanent Lead Agent bottleneck.
 *
 * Transports:
 *   1. Local stdio:   node src/mcp/server.mjs
 *   2. Private HTTP:  mounted at POST /mcp on http://127.0.0.1:4310/mcp
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { DEPARTMENT_TOOLS, getUpstreamContextForTask, handleDepartmentTool } from '../departments/artifacts.mjs';
import { webSearch, webBrowse } from '../departments/web-search.mjs';
import { createAiBrain } from '../departments/brain.mjs';
import { createMeetBridge } from '../departments/meet-bridge.mjs';
import { CXO_TOOL_NAMES, handleCxoToolCall } from '../departments/cxo-tools.mjs';
import { TODO_TOOLS, TODO_TOOL_NAMES, createTodoStore, handleTodoToolCall } from '../departments/todos.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { addDecision, addPitfall, compileContextPack, loadDecisions, loadPitfalls, updateProductRegistry } from '../registry/compile.mjs';
import { computeCochangeHints } from './cochange.mjs';
import { planDiffMutants, runDiffMutationGate } from './mutate.mjs';
import { EngineeringKernel, syncRepoRuleFiles, wrklBlame, wrklStats } from '../kernel/index.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const DEFAULT_REG_DIR = resolve(HERE, '../registry');
const SHA_RE = /^[0-9a-f]{7,40}$/i;

export const MCP_TOOLS = [
  {
    name: 'wl_context_get',
    description: 'Get a bounded (<=4k token) Context Pack: Product Registry, matching Anti-Pitfall Memory, and active task/handoff state.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Optional calling agent ID for tailored context.' },
        scope: { type: 'string', description: 'Module or path scope (e.g. apps/api, packages/frame, src/auth).' },
        taskId: { type: 'string', description: 'Optional task ID to include full handoff/PoW state.' },
      },
    },
  },
  {
    name: 'wl_pitfall_add',
    description: 'Record a hard-won bug/pitfall so every other agent automatically receives the guardrail.',
    inputSchema: {
      type: 'object',
      required: ['scope', 'symptom', 'rule'],
      properties: {
        scope: { type: 'string' },
        symptom: { type: 'string' },
        rootCause: { type: 'string' },
        rule: { type: 'string' },
      },
    },
  },
  {
    name: 'wl_registry_update',
    description: 'Update a long-term product registry section (modules, testingPolicy, budgetPolicy, sovereignty).',
    inputSchema: {
      type: 'object',
      required: ['section', 'value'],
      properties: {
        section: { type: 'string', enum: ['modules', 'testingPolicy', 'budgetPolicy', 'sovereignty'] },
        value: { type: 'object' },
      },
    },
  },
  {
    name: 'wl_project_charter_update',
    description: 'Write or update the living Project Charter (thesis, goal/end-product vision, plan, nonGoals, and attached research/artifact docs). Automatically injected into wl_context_get so CTO, VP, and engineers stay grounded and never drift.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        updatedBy: { type: 'string' },
        thesis: { type: 'string' },
        goal: { type: 'string' },
        plan: { type: 'string' },
        nonGoals: { type: 'string' },
        artifacts: {
          type: 'array',
          items: {
            type: 'object',
            required: ['title'],
            properties: {
              title: { type: 'string' },
              path: { type: 'string' },
              summary: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'wl_story_create',
    description: 'Create a Story and its dependency-ordered tasks with scoped file paths, wave number, acceptance criteria, and projectId.',
    inputSchema: {
      type: 'object',
      required: ['title', 'why', 'tasks'],
      properties: {
        projectId: { type: 'string', description: 'Project ID (defaults to "default"). Always pass the active project ID when working in multi-project repos.' },
        title: { type: 'string' },
        why: { type: 'string', description: 'Customer problem / business outcome this story delivers.' },
        wave: { type: 'number', description: 'Optional wave number (e.g. 1, 2) for staged wave rollouts.' },
        lane: { type: 'string', enum: ['full_prd_design', 'fast_track'], description: 'Human-selected routing lane: full_prd_design (PRD + Design Pack) or fast_track (direct to Engineering).' },
        linkedArtifactIds: { type: 'array', items: { type: 'string' }, description: 'Optional approved PRD / Design Pack artifact IDs linked to this story.' },
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            required: ['title'],
            properties: {
              title: { type: 'string' },
              description: { type: 'string', description: 'Concrete implementation details and edge cases to handle.' },
              acceptanceCriteria: { type: 'array', items: { type: 'string' }, description: 'Measurable done criteria verified by tests.' },
              paths: { type: 'array', items: { type: 'string' }, description: 'Allowed file/directory path prefixes this task may modify.' },
              dependsOn: { type: 'array', items: { type: 'string' }, description: 'Task IDs or relative refs (e.g. "T1") that must close first.' },
              wave: { type: 'number', description: 'Optional per-task wave override.' },
              taskType: { type: 'string', enum: ['engineering', 'e2e_gate', 'visual_polish_critic'], description: 'Optional task type (defaults to engineering).' },
            },
          },
        },
      },
    },
  },
  {
    name: 'wl_task_next',
    description: 'Get the highest-priority unblocked task (prioritizing handed_off tasks from other agents/providers).',
    inputSchema: {
      type: 'object',
      required: ['agentId'],
      properties: {
        agentId: { type: 'string', description: 'Calling agent ID (e.g. cloud-builder-1, claude-local, codex-local).' },
      },
    },
  },
  {
    name: 'wl_task_claim',
    description: 'Claim an open or handed_off task and acquire exclusive path reservations so parallel agents never collide.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'agentId', 'branch'],
      properties: {
        taskId: { type: 'string' },
        urgent: { type: 'boolean', description: 'Set true for priority-5 owner escalation.' },
        agentId: { type: 'string' },
        branch: { type: 'string' },
      },
    },
  },
  {
    name: 'wl_task_handoff',
    description: 'Provider failover: checkpoint WIP commit + exact nextStep and release lock so another agent/provider can resume cleanly.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'agentId', 'commitSha', 'reason', 'nextStep'],
      properties: {
        taskId: { type: 'string' },
        agentId: { type: 'string' },
        commitSha: { type: 'string' },
        reason: { type: 'string', description: 'e.g. provider-rate-limit or context-cap' },
        nextStep: { type: 'string' },
      },
    },
  },
  {
    name: 'wl_task_submit_pow',
    description: 'Submit a structured Proof-of-Work receipt for independent non-author evaluation.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'agentId', 'commitSha', 'baseSha', 'checksSummary'],
      properties: {
        taskId: { type: 'string' },
        agentId: { type: 'string' },
        commitSha: { type: 'string', description: 'Full or short hex commit SHA of the completed work on your feature branch.' },
        baseSha: { type: 'string', description: 'Base trunk commit SHA before your branch changes (e.g. git merge-base HEAD main).' },
        checksSummary: { type: 'string', description: 'Concise summary of exact test/typecheck commands run and their pass counts.' },
        preferredReviewer: { type: 'string', description: 'Optional: pin a specific reviewer (e.g. reviewer-vp) for 5 minutes.' },
        allowShortcutWaiver: { type: 'boolean', description: 'VP-only waiver if a diff legitimately needs .skip/@ts-ignore.' },
        polishAuditPassedNoCodeChanges: { type: 'boolean', description: 'Visual Polish Critic only: set true if the wave UI passed 10/10 with zero code fixes needed.' },
        beforeAfter: {
          type: 'object',
          description: 'Before/After Visual Proof-of-Work for UI/UX tasks. Studio renders thumbnails side-by-side and auto-prunes 48h after merge.',
          properties: {
            route: { type: 'string', description: 'Route or component path (e.g. /mail, /people, SpaceHome).' },
            beforeImagePath: { type: 'string', description: 'Absolute path to local BEFORE PNG/WebP/JPG screenshot.' },
            afterImagePath: { type: 'string', description: 'Absolute path to local AFTER PNG/WebP/JPG screenshot.' },
            beforeNote: { type: 'string', description: '1-line summary of the broken/before state.' },
            afterNote: { type: 'string', description: '1-line summary of the fixed/after state.' },
          },
        },
      },
    },
  },
  {
    name: 'wl_mutate_diff',
    description: 'Run the fast diff-scoped AST/polyglot Mutation Proof Gate against a commit range (or taskId) inside an isolated temp worktree to catch weak/theater tests that pass even when newly added logic is sabotaged. Optionally attaches mutationReport to task.pow.diffAudit.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Optional taskId to read baseSha/commitSha from task.pow and attach the resulting mutationReport onto diffAudit.' },
        baseSha: { type: 'string', description: 'Base commit SHA (defaults to task.pow.baseSha or HEAD~1).' },
        commitSha: { type: 'string', description: 'Head commit SHA (defaults to task.pow.commitSha or HEAD).' },
        testFiles: { type: 'array', items: { type: 'string' }, description: 'Optional repo-relative test file paths to run.' },
        testCommand: { type: 'string', description: 'Optional explicit shell test command to run in the isolated worktree.' },
        maxMutants: { type: 'number', description: 'Max surgical diff mutants to evaluate (default 6, max 20).' },
        mutantTimeoutMs: { type: 'number', description: 'Per-mutant test timeout in ms (default 60000, max 180000).' },
      },
    },
  },
  {
    name: 'wl_kernel_repo_register',
    description: 'Register a repository (any language: TS, Python, Go, Rust) and its Ring-1/2/3 deploy connectors inside the wrkl v2 Multi-Repo Engineering OS.',
    inputSchema: {
      type: 'object',
      required: ['id', 'path'],
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        path: { type: 'string' },
        language: { type: 'string' },
        defaultBranch: { type: 'string' },
        verifyCommand: { type: 'string' },
        deploy: { type: 'object' },
      },
    },
  },
  {
    name: 'wl_kernel_team_size',
    description: 'CXO Sizing Tool: analyze an initiative across registered repos, recommend Small/Medium/Large team composition & empirical best model from the Fluid Pool.',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string' },
        repoIds: { type: 'array', items: { type: 'string' } },
        estimatedTasks: { type: 'number' },
        riskLevel: { type: 'string', enum: ['low', 'normal', 'high'] },
        budgetCapUsd: { type: 'number' },
      },
    },
  },
  {
    name: 'wl_kernel_team_spawn',
    description: 'Create a durable SQLite WAL Run and dynamically lease a team from the Fluid Resource Pool with an enforced per-run USD budget cap.',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        cxoId: { type: 'string' },
        initiative: { type: 'string' },
        title: { type: 'string' },
        repoIds: { type: 'array', items: { type: 'string' } },
        sizeTier: { type: 'string', enum: ['S', 'M', 'L'] },
        budgetCapUsd: { type: 'number' },
        estimatedTasks: { type: 'number' },
      },
    },
  },
  {
    name: 'wl_kernel_deploy',
    description: 'Trigger a Ring-gated CI/CD deploy for a registered repo (Ring 1 staging auto, Ring 2 canary auto + rollback on failed probe, Ring 3 production waits for human owner approval).',
    inputSchema: {
      type: 'object',
      required: ['runId', 'repoId', 'environment'],
      properties: {
        runId: { type: 'string' },
        repoId: { type: 'string' },
        environment: { type: 'string', enum: ['staging', 'canary', 'production'] },
        commitSha: { type: 'string' },
        requestedBy: { type: 'string' },
      },
    },
  },
  {
    name: 'wl_kernel_deploy_approve',
    description: 'Owner/Human-only 1-click approval to execute a pending Ring-3 production deploy.',
    inputSchema: {
      type: 'object',
      required: ['deployId', 'approver'],
      properties: {
        deployId: { type: 'string' },
        approver: { type: 'string' },
      },
    },
  },
  {
    name: 'wl_kernel_blame',
    description: 'Line-level AI vs human attribution (`git notes --ref=wrkl`) showing model, agent, reviewer, mutation kill rate, and USD cost.',
    inputSchema: {
      type: 'object',
      required: ['filePath'],
      properties: {
        repoId: { type: 'string' },
        filePath: { type: 'string' },
      },
    },
  },
  {
    name: 'wl_kernel_stats',
    description: 'Repo-wide AI vs human commit attribution, spend by model, and closed-loop Cost x Quality model routing recommendations.',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string' },
        language: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'wl_kernel_sync_rules',
    description: 'Sync .wrkl/registry decisions & recurring pitfalls cleanly into AGENTS.md and CLAUDE.md without overwriting user sections.',
    inputSchema: {
      type: 'object',
      properties: {
        targets: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'wl_task_review',
    description: 'Independent Evaluator review (rejects self-review). ACCEPT deterministically auto-closes the task and unblocks dependents.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'reviewerAgentId', 'verdict'],
      properties: {
        taskId: { type: 'string' },
        reviewerAgentId: { type: 'string' },
        verdict: { type: 'string', enum: ['ACCEPT', 'CHANGES_REQUESTED'] },
        notes: { type: 'string' },
      },
    },
  },
  {
    name: 'wl_task_lead_decide',
    description: 'VP/Lead triage decision on a needs_lead task: coach_retry (+1..2 retries + COACH mail), split (break into smaller subtasks), takeover (Lead claims it), or escalate_human (only after Lead cannot unblock).',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'leadAgentId', 'action', 'notes'],
      properties: {
        taskId: { type: 'string' },
        leadAgentId: { type: 'string' },
        action: { type: 'string', enum: ['coach_retry', 'split', 'takeover', 'skip_duplicate', 'escalate_human'] },
        notes: { type: 'string' },
        extraRetries: { type: 'number' },
        subtasks: {
          type: 'array',
          items: {
            type: 'object',
            required: ['title'],
            properties: {
              title: { type: 'string' },
              paths: { type: 'array', items: { type: 'string' } },
              dependsOn: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
  },
  {
    name: 'wl_mail_send',
    description: 'Send an async cross-agent message to another agent (notes/context only — never approvals).',
    inputSchema: {
      type: 'object',
      required: ['from', 'to', 'body'],
      properties: {
        from: { type: 'string' },
        to: { type: 'string' },
        projectId: { type: 'string', description: 'Optional project scope for the thread.' },
        threadId: { type: 'string', description: 'Optional thread ID to group related messages.' },
        subject: { type: 'string', description: 'Optional concise subject line.' },
        type: { type: 'string', description: 'Optional message category (e.g. HANDOFF, COACH_NOTE, QUESTION, STATUS).' },
        taskId: { type: 'string' },
        body: { type: 'string' },
      },
    },
  },
  {
    name: 'wl_mail_inbox',
    description: 'Read unread cross-agent messages for an agent (optionally acknowledging them).',
    inputSchema: {
      type: 'object',
      required: ['agentId'],
      properties: {
        agentId: { type: 'string' },
        ack: { type: 'boolean' },
      },
    },
  },
  {
    name: 'wl_verify_plan',
    description: 'Deterministic Stripe-style test selector: returns ONLY the feature-scoped dev test commands for a task (blocks full regression mid-feature).',
    inputSchema: {
      type: 'object',
      required: ['paths'],
      properties: {
        paths: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'wl_owner_alert',
    description: 'Send an immediate push/phone alert to the founder (ntfy loud alarm + automated phone call webhook on severity="urgent"). Use ONLY for urgent blockers, catastrophic infra bugs, wave completions, or VM downsize reminders.',
    inputSchema: {
      type: 'object',
      required: ['title', 'body'],
      properties: {
        severity: { type: 'string', enum: ['info', 'warn', 'urgent'] },
        title: { type: 'string' },
        body: { type: 'string' },
        key: { type: 'string' },
      },
    },
  },
  {
    name: 'wl_task_get',
    description: 'Read-only X-ray inspection of a single task by taskId (works for any status including in_progress, awaiting_review, needs_cto, needs_human, closed).',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: { taskId: { type: 'string' } },
    },
  },
  {
    name: 'wl_board_summary',
    description: 'Compact read-only board summary for a project grouped by status and wave, including needs_cto and needs_human tasks.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
    },
  },
  {
    name: 'wl_fleet_status',
    description: 'Live read-only fleet worker telemetry: agentId, role, model, state, enabled, activeTaskId, minutesElapsed, lastRunAt, lastLine.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
    },
  },
  {
    name: 'wl_refinery_status',
    description: 'Live read-only Refinery merge queue telemetry: branch, head, running, activeJob, mergeQueue[], recentMerges[].',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'wl_wave_metrics',
    description: 'Quantitative wave metrics: total, closed, merged, avgReviewRounds, reworkRateByWorker, topFailureReasons, avgMergeDurationSec.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, wave: { type: 'number' } },
    },
  },
  {
    name: 'wl_task_expand_paths',
    description: 'Allow CTO or VPs to add extra paths to an active task without splitting into a new story (checks active path collisions).',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'addPaths'],
      properties: {
        taskId: { type: 'string' },
        addPaths: { type: 'array', items: { type: 'string' } },
        actor: { type: 'string' },
      },
    },
  },
  {
    name: 'wl_task_requeue',
    description: 'Logged CTO/owner requeue for needs_cto, conflict, or operational needs_human tasks (hard-blocked on owner-authority projects/tasks like prod-release unless actor="owner").',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'reason'],
      properties: {
        taskId: { type: 'string' },
        reason: { type: 'string' },
        actor: { type: 'string' },
        preferredOwner: { type: ['string', 'null'] },
        preferredReviewer: { type: ['string', 'null'] },
      },
    },
  },
  {
    name: 'wl_decision_add',
    description: 'Record a permanent founder or architectural decision in the Decision Ledger (decisions.json) so future workers across all providers never reverse it.',
    inputSchema: {
      type: 'object',
      required: ['title', 'decision'],
      properties: {
        scope: { type: 'string', description: 'Package path or "global" (default "global").' },
        title: { type: 'string', description: 'Short decision title.' },
        decision: { type: 'string', description: 'The explicit ruling or rule to follow.' },
        rationale: { type: 'string', description: 'Why this decision was made.' },
        neverReverse: { type: 'boolean', description: 'True if agents must never reverse without owner approval.' },
        decidedBy: { type: 'string', description: 'Who made the decision (default "owner").' },
      },
    },
  },
  {
    name: 'wl_decisions_list',
    description: 'List recorded architectural & founder decisions from the Decision Ledger, optionally filtered by scope.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', description: 'Optional path/package filter.' },
      },
    },
  },
  {
    name: 'wl_baselines_get',
    description: 'Read learned operational timing baselines (rolling p50 median & p90 duration per stage/scope) and recurring pitfalls flagged for guardrail promotion.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'wl_refinery_fast_merge',
    description: 'CTO/owner-only: mark a task commitSha as pre-verified (e.g. after a VP proved full-monorepo typecheck on the exact merged tree) so Refinery merges --no-ff without repeating a 20m cold typecheck.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'verifiedBy', 'reason'],
      properties: {
        taskId: { type: 'string' },
        verifiedBy: { type: 'string', description: 'VP or agent who ran full verification (e.g. agy-vp-2).' },
        reason: { type: 'string', description: 'Verification proof summary (e.g. 60/60 cold typecheck green).' },
        commitSha: { type: 'string', description: 'Optional commitSha (defaults to task.pow.commitSha).' },
        agentId: { type: 'string', description: 'Caller identity (must be active CTO or owner).' },
      },
    },
  },
  {
    name: 'wl_project_create',
    description: 'CTO/owner-only: register a new isolated project in Workloom Studio so charters, stories, waves, and Focus Mode can target it.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Short slug ID (e.g. "my-project").' },
        name: { type: 'string', description: 'Human-readable project name.' },
        allowedPaths: { type: 'array', items: { type: 'string' }, description: 'Allowed path prefixes (defaults to ["*"] for full-repo Focus Mode projects).' },
        agentId: { type: 'string', description: 'Caller identity (must be antigravity, owner, or cto-*).' },
      },
      required: ['id'],
    },
  },
  {
    name: 'wl_fleet_mode',
    description: 'Get or set fleet operating mode (split vs focus) and strict wave gating (activeWave 1..N) for a project. In focus mode, 2 VPs (Option A: vp-1 Builder/Takeover, vp-2 Review/Refinery) + all Cloud API workers (default 6 concurrent, 2 hot-standby) dedicate full power to focusProjectId.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set'] },
        mode: { type: 'string', enum: ['split', 'focus'] },
        focusProjectId: { type: ['string', 'null'] },
        vpCount: { type: 'number' },
        sonnetCount: { type: 'number' },
        maxConcurrentWorkers: { type: 'number' },
        projectId: { type: 'string' },
        activeWave: { type: ['number', 'null'] },
        waveWindow: { type: 'number', description: 'Lookahead wave pipeline window (1 = strict single wave, 2 = allow disjoint unblocked Wave N+1 tasks when workers are idle, max 3).' },
        updatedBy: { type: 'string' },
      },
    },
  },
  {
    name: 'wl_task_update_deps',
    description: 'Update dependsOn list on a non-closed task (supports short T1..T99 refs auto-prefixed with storyId).',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        dependsOn: { type: 'array', items: { type: 'string' } },
        reason: { type: 'string' },
      },
      required: ['taskId', 'dependsOn'],
    },
  },
  {
    name: 'wl_worker_control',
    description: 'Start, stop, or list fleet workers via the Studio supervisor hook.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop', 'list'] },
        workerId: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['action'],
    },
  },
  ...DEPARTMENT_TOOLS,
  ...TODO_TOOLS,
];

export class ControlPlane {
  constructor({ dataDir, regDir, registryDir, repoDir = process.cwd(), powMediaDir = null, artifactsDir = null } = {}) {
    this.dataDir = dataDir || join(process.env.HOME || '/tmp', '.wl', 'mcp');
    this.regDir = registryDir || regDir || DEFAULT_REG_DIR;
    this.repoDir = repoDir;
    this.powMediaDir = powMediaDir || join(this.dataDir, "pow-media");
    this.artifactsDir = artifactsDir || join(this.dataDir, "artifacts");
    this.file = join(this.dataDir, 'control-plane.json');
    this.baselinesFile = join(this.dataDir, 'baselines.json');
    mkdirSync(this.dataDir, { recursive: true });
    if (!existsSync(this.file)) {
      this.save({ stories: [], tasks: [], mail: [] });
    }
  }

  reopenTask(taskId) {
    const state = this.load();
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`Unknown taskId: ${taskId}`);
    task.reviewRounds = 0;
    task.status = task.handoff ? 'handed_off' : 'open';
    task.owner = null;
    task.preferredOwner = null;
    task.preferredUntil = null;
    task.lastReviewer = null;
    task.updatedAt = new Date().toISOString();
    this.save(state);
    return task;
  }

  releaseAffinity(taskId) {
    const state = this.load();
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`Unknown taskId: ${taskId}`);
    task.preferredOwner = null;
    task.preferredUntil = null;
    task.updatedAt = new Date().toISOString();
    this.save(state);
    return task;
  }

  isAgentActive(state, agentId, nowMs = Date.now(), graceMs = 5 * 60_000) {
    if (!agentId) return false;
    if ((state.tasks || []).some((t) => t.status === 'in_progress' && t.owner === agentId)) {
      return true;
    }
    const seen = state.agentLastSeen?.[agentId];
    if (!seen) return false;
    const seenMs = Date.parse(seen);
    return Number.isFinite(seenMs) && (nowMs - seenMs) < graceMs;
  }

  isReservedForOther(state, task, callerAgentId, nowMs = Date.now(), graceMs = 5 * 60_000) {
    if (!['handed_off', 'open'].includes(task.status) || !task.preferredOwner) return false;
    if (callerAgentId && task.preferredOwner === callerAgentId) return false;
    if (task.preferredUntil) {
      const untilMs = Date.parse(task.preferredUntil);
      if (Number.isFinite(untilMs) && nowMs < untilMs) return true;
    }
    return this.isAgentActive(state, task.preferredOwner, nowMs, graceMs);
  }

  isReviewClaimedByOther(task, callerAgentId, nowMs = Date.now()) {
    if (task.status !== 'awaiting_review' || !task.reviewingBy) return false;
    if (callerAgentId && task.reviewingBy === callerAgentId) return false;
    const untilMs = Date.parse(task.reviewingUntil || '');
    return Number.isFinite(untilMs) && nowMs < untilMs;
  }

  canReviewTask(task, callerAgentId, nowMs = Date.now(), state = null) {
    if (task.status !== 'awaiting_review') return false;
    if (callerAgentId && (task.owner === callerAgentId || task.pow?.author === callerAgentId)) return false;
    if (task.preferredReviewer && callerAgentId && task.preferredReviewer !== callerAgentId) {
      const untilMs = Date.parse(task.preferredReviewerUntil || '');
      if (Number.isFinite(untilMs) && nowMs < untilMs) return false;
    }
    const fleet = state?.fleet;
    const prioPatterns = Array.isArray(fleet?.roles?.reviewPriorityPatterns) && fleet.roles.reviewPriorityPatterns.length ? fleet.roles.reviewPriorityPatterns : ['^agy-vp'];
    const criticId = fleet?.roles?.visualCriticAgentId || null;
    const isUiTask = (task.paths || []).some((p) => /^(apps\/web|packages\/ui|packages\/frame|app-packages\/)/.test(String(p)));
    const isVpCaller = Boolean(callerAgentId && (
      prioPatterns.some((pat) => { try { return new RegExp(pat, 'i').test(callerAgentId); } catch { return callerAgentId === pat; } })
      || (isUiTask && criticId && callerAgentId === criticId)
    ));
    if (fleet?.mode === 'focus' && Number(fleet.vpCount || 1) >= 2 && !isVpCaller) {
      const submittedMs = Date.parse(task.pow?.submittedAt || task.updatedAt || '');
      if (Number.isFinite(submittedMs) && (nowMs - submittedMs) < 45_000) return false;
    }
    return !this.isReviewClaimedByOther(task, callerAgentId, nowMs);
  }

  getWaveSummary(state, projectId = 'default') {
    const summary = {};
    for (const t of state.tasks || []) {
      if ((t.projectId || 'default') !== projectId) continue;
      const key = t.wave != null ? String(t.wave) : 'unassigned';
      if (!summary[key]) summary[key] = { total: 0, open: 0, in_progress: 0, awaiting_review: 0, handed_off: 0, needs_lead: 0, closed: 0 };
      summary[key].total += 1;
      if (summary[key][t.status] !== undefined) summary[key][t.status] += 1;
    }
    return summary;
  }

  canClaimTask(state, task, callerAgentId, nowMs = Date.now()) {
    if (task.status !== 'open' && task.status !== 'handed_off') return false;
    const taskProj = task.projectId || 'default';
    const fleet = state.fleet || {};
    if (fleet.mode === 'focus' && fleet.focusProjectId && taskProj !== fleet.focusProjectId) {
      return false;
    }
    const activeWave = fleet.activeWaveByProject?.[taskProj];
    const waveWindow = Math.max(1, Math.min(3, Number(fleet.waveWindow) || 1));
    if (Number.isInteger(activeWave) && activeWave > 0 && task.wave != null) {
      const maxAllowedWave = activeWave + waveWindow - 1;
      if (Number(task.wave) > maxAllowedWave) return false;
      if (Number(task.wave) > activeWave) {
        // Never auto-pull audit-only tasks from lookahead wave (N+1) ahead of an in-flight build wave
        const tPaths = Array.isArray(task.paths) ? task.paths : [];
        const isAuditOnly = String(task.taskType || '').toLowerCase() === 'audit'
          || (tPaths.length > 0 && tPaths.every((fp) => String(fp).startsWith('engineering/audits/')));
        if (isAuditOnly) return false;
        if (tPaths.length > 0) {
          const activePaths = new Set();
          for (const other of state.tasks || []) {
            if (other.id !== task.id && other.status === 'in_progress') {
              for (const fp of other.paths || []) activePaths.add(fp);
            }
          }
          if (tPaths.some((fp) => activePaths.has(fp))) return false;
        }
      }
    }
    if (!this.isUnblocked(state, task)) return false;
    if (this.isReservedForOther(state, task, callerAgentId, nowMs)) return false;
    if (task.avoidAgent && callerAgentId && task.avoidAgent === callerAgentId && task.preferredOwner !== callerAgentId) {
      const avoidUntilMs = Date.parse(task.avoidUntil || '');
      if (Number.isFinite(avoidUntilMs) && nowMs < avoidUntilMs) return false;
    }
    // Task-to-model routing guardrail: keep sweeper/scout workers (oc-deepseek-*) out of fresh flagship UI/feature builds for 3m so primary builders claim first
    if (callerAgentId && /^oc-deepseek-/i.test(callerAgentId) && task.preferredOwner !== callerAgentId) {
      const sweeperTypes = new Set(['sweep', 'playwright', 'spec_enrich', 'test', 'audit']);
      const isSweeperType = sweeperTypes.has(String(task.taskType || '').toLowerCase());
      const isMechPaths = (task.paths || []).length > 0 && (task.paths || []).every((p) => new RegExp('(^|/)test(/|$)|^apps/e2e(/|$)|^engineering/quality(/|$)|^docs/').test(String(p)));
      if (!isSweeperType && !isMechPaths) {
        const refMs = Date.parse(task.updatedAt || task.createdAt || '');
        if (Number.isFinite(refMs) && (nowMs - refMs) < 3 * 60_000) return false;
      }
    }
    // Never let the reviewer who just rejected the task claim the rework.
    if (task.status === 'handed_off' && task.lastReviewer && callerAgentId && task.lastReviewer === callerAgentId && task.preferredOwner !== callerAgentId) {
      return false;
    }
    return true;
  }

  load() {
    const data = JSON.parse(readFileSync(this.file, 'utf8'));
    if (!Array.isArray(data.projects) || !data.projects.length) {
      data.projects = [
        {
          id: 'default',
          name: 'Default Project',
          ctoAgentId: 'antigravity',
          vpAgentId: 'agy-vp',
          vpWorkerId: 'vp',
          integrationBranch: 'wrkl/integration',
          allowedPaths: ['*'],
          createdAt: '2026-12-16T00:00:00.000Z',
        },
      ];
    }
    if (!data.fleet || typeof data.fleet !== 'object') {
      data.fleet = {
        mode: 'split',
        focusProjectId: null,
        vpCount: 1,
        sonnetCount: 1,
        maxConcurrentWorkers: 6,
        activeWaveByProject: {},
        updatedAt: null,
        updatedBy: null,
      };
    }
    if (!data.fleet.roles || typeof data.fleet.roles !== 'object') {
      data.fleet.roles = {
        ctoAgentId: 'antigravity',
        vpReviewerAgentId: 'agy-vp-2',
        visualCriticAgentId: 'agy-sonnet-1',
        reviewPriorityPatterns: ['^agy-vp'],
        requireWaveVisualPolish: true,
        providers: {
          cto: 'antigravity',
          vp: 'antigravity',
          critic: 'antigravity-claude',
          workers: 'codex',
        },
      };
    } else {
      data.fleet.roles = {
        ctoAgentId: data.fleet.roles.ctoAgentId || 'antigravity',
        vpReviewerAgentId: data.fleet.roles.vpReviewerAgentId || 'agy-vp-2',
        visualCriticAgentId: data.fleet.roles.visualCriticAgentId !== undefined ? data.fleet.roles.visualCriticAgentId : 'agy-sonnet-1',
        reviewPriorityPatterns: Array.isArray(data.fleet.roles.reviewPriorityPatterns) && data.fleet.roles.reviewPriorityPatterns.length
          ? data.fleet.roles.reviewPriorityPatterns
          : ['^agy-vp'],
        requireWaveVisualPolish: data.fleet.roles.requireWaveVisualPolish !== false,
        providers: {
          cto: 'antigravity',
          vp: 'antigravity',
          critic: 'antigravity-claude',
          workers: 'codex',
          ...(data.fleet.roles.providers || {}),
        },
      };
    }
    if (!data.fleet.activeWaveByProject || typeof data.fleet.activeWaveByProject !== 'object') {
      data.fleet.activeWaveByProject = {};
    }
    if (data.fleet.sonnetCount === undefined) {
      data.fleet.sonnetCount = 1;
    }
    return data;
  }

  updateProjectCharter(projectId, patch = {}, actor = 'antigravity') {
    const state = this.load();
    const proj = (state.projects || []).find((p) => p.id === projectId);
    if (!proj) throw new Error(`Unknown projectId: ${projectId}`);
    const prev = proj.charter || { thesis: '', goal: '', plan: '', nonGoals: '', artifacts: [] };
    const next = {
      thesis: patch.thesis !== undefined ? String(patch.thesis).trim() : prev.thesis,
      goal: patch.goal !== undefined ? String(patch.goal).trim() : prev.goal,
      plan: patch.plan !== undefined ? String(patch.plan).trim() : prev.plan,
      nonGoals: patch.nonGoals !== undefined ? String(patch.nonGoals).trim() : prev.nonGoals,
      artifacts: Array.isArray(patch.artifacts)
        ? patch.artifacts.map((a) => ({
            title: String(a.title || '').trim(),
            path: String(a.path || '').trim(),
            summary: String(a.summary || '').trim(),
            addedAt: a.addedAt || new Date().toISOString(),
          })).filter((a) => a.title)
        : (prev.artifacts || []),
      updatedAt: new Date().toISOString(),
      updatedBy: actor || 'antigravity',
    };
    proj.charter = next;
    this.save(state);
    return proj;
  }

  createProject({ id, name, allowedPaths = [], ctoTmuxTarget = null, integrationBranch = null }) {
    const state = this.load();
    const slug = String(id || name || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
    if (!slug) throw new Error('Project id or name is required.');
    if (state.projects.some((p) => p.id === slug)) throw new Error(`Project '${slug}' already exists.`);
    const cleanPaths = (Array.isArray(allowedPaths) ? allowedPaths : String(allowedPaths || '').split(','))
      .map((s) => s.trim()).filter(Boolean);
    // Check path overlap against existing non-wildcard projects
    for (const existing of state.projects) {
      if (existing.allowedPaths?.includes('*')) continue;
      for (const p of cleanPaths) {
        if ((existing.allowedPaths || []).some((ep) => ep === p || ep.startsWith(p) || p.startsWith(ep))) {
          throw new Error(`Path '${p}' overlaps with project '${existing.id}' (${existing.name}). Keep projects isolated.`);
        }
      }
    }
    const proj = {
      id: slug,
      name: String(name || slug).trim(),
      ctoAgentId: `cto-${slug}`,
      vpAgentId: `agy-vp-${slug}`,
      vpWorkerId: `vp-${slug}`,
      ctoTmuxTarget: ctoTmuxTarget || null,
      integrationBranch: integrationBranch || (cleanPaths.includes('*') ? 'wrkl/integration' : `wrkl/${slug}`),
      allowedPaths: cleanPaths.length ? cleanPaths : [`projects/${slug}/`],
      createdAt: new Date().toISOString(),
    };
    state.projects.push(proj);
    this.save(state);
    return proj;
  }

  autoDistillPitfall({ task, source = 'review_reject', summary = '' }) {
    try {
      const clean = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 220);
      if (clean.length < 15) return null;
      const pitfallsFile = join(this.regDir, 'pitfalls.json');
      if (!existsSync(pitfallsFile)) return null;
      const raw = JSON.parse(readFileSync(pitfallsFile, 'utf8'));
      const list = Array.isArray(raw) ? raw : (Array.isArray(raw.pitfalls) ? raw.pitfalls : null);
      if (!list) return null;
      const norm = clean.toLowerCase().slice(0, 80);
      const existingPit = list.find((p) => String(p.rule || p.lesson || p.summary || '').toLowerCase().includes(norm));
      if (existingPit) {
        existingPit.occurrences = Number(existingPit.occurrences || 1) + 1;
        existingPit.lastSeenAt = new Date().toISOString();
        if (existingPit.occurrences >= 2) existingPit.promoteToGuardrail = true;
        const tmpDup = pitfallsFile + '.tmp';
        writeFileSync(tmpDup, JSON.stringify(raw, null, 2) + '\n');
        renameSync(tmpDup, pitfallsFile);
        return existingPit;
      }
      const scopes = [...new Set((task?.paths || []).map((p) => {
        const m = String(p).match(/^((?:packages|app-packages|capabilities|apps)\/[^/]+\/|engineering\/[^/]+\/)/);
        return m ? m[1] : p;
      }))].slice(0, 5);
      const scopeStr = (scopes[0] || 'global').replace(/\/$/, '');
      const entry = {
        id: 'pit-auto-' + randomBytes(3).toString('hex'),
        scope: scopeStr,
        area: scopeStr,
        paths: scopes,
        source,
        taskId: task?.id || null,
        symptom: `Auto-distilled from ${source} (${task?.id || 'task'})`,
        rootCause: clean,
        rule: `[${source}] ${clean}`,
        autoDistilled: true,
        occurrences: 1,
        promoteToGuardrail: false,
        addedAt: new Date().toISOString(),
      };
      list.push(entry);
      if (list.length > 120) list.splice(0, list.length - 120);
      const tmp = pitfallsFile + '.tmp';
      writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n');
      renameSync(tmp, pitfallsFile);
      return entry;
    } catch { return null; }
  }


  recordTimingBaseline({ stage, scope = 'general', durationSec, taskId = null }) {
    try {
      const dur = Number(durationSec);
      if (!Number.isFinite(dur) || dur <= 0 || dur > 7200) return null;
      const key = `${String(stage || 'build').toLowerCase()}:${String(scope || 'general').toLowerCase()}`;
      let data = { schemaVersion: 1, buckets: {} };
      if (existsSync(this.baselinesFile)) {
        try { data = JSON.parse(readFileSync(this.baselinesFile, 'utf8')); } catch {}
      }
      data.buckets = data.buckets || {};
      const samples = Array.isArray(data.buckets[key]?.samples) ? data.buckets[key].samples : [];
      samples.push({ sec: Math.round(dur), taskId, at: new Date().toISOString() });
      const trimmed = samples.slice(-30);
      const sorted = trimmed.map((x) => x.sec).sort((a, b) => a - b);
      const pct = (q) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))] || 0;
      data.buckets[key] = {
        count: trimmed.length,
        p50Sec: pct(0.5),
        p90Sec: pct(0.9),
        lastSec: Math.round(dur),
        updatedAt: new Date().toISOString(),
        samples: trimmed,
      };
      const tmp = this.baselinesFile + '.tmp';
      writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
      renameSync(tmp, this.baselinesFile);
      return data.buckets[key];
    } catch { return null; }
  }

  getTimingBaselines() {
    let data = { schemaVersion: 1, buckets: {} };
    if (existsSync(this.baselinesFile)) {
      try { data = JSON.parse(readFileSync(this.baselinesFile, 'utf8')); } catch {}
    }
    const summary = {};
    for (const [k, v] of Object.entries(data.buckets || {})) {
      summary[k] = { count: v.count || 0, p50Sec: v.p50Sec || 0, p90Sec: v.p90Sec || 0, lastSec: v.lastSec || 0, updatedAt: v.updatedAt || null };
    }
    return summary;
  }

  mutate(fn) {
    const lockDir = this.file + '.lock';
    const deadline = Date.now() + 5000;
    let locked = false;
    while (Date.now() < deadline) {
      try {
        mkdirSync(lockDir);
        locked = true;
        break;
      } catch {
        try {
          const st = statSync(lockDir);
          if (Date.now() - st.mtimeMs > 15000) rmdirSync(lockDir);
        } catch { /* ignore */ }
      }
    }
    try {
      const fresh = this.load();
      const out = fn(fresh);
      if (out !== false) this.save(fresh);
      return out;
    } finally {
      if (locked) {
        try { rmdirSync(lockDir); } catch { /* ignore */ }
      }
    }
  }

  save(state) {
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  resolveDep(state, depRef) {
    if (!depRef) return null;
    const raw = String(depRef).trim();
    const byId = state.tasks.find((t) => t.id === raw);
    if (byId) return byId;
    const lower = raw.toLowerCase();
    return state.tasks.find((t) => String(t.title || '').trim().toLowerCase() === lower) || null;
  }

  getBlockers(state, task) {
    if (!task.dependsOn?.length) return [];
    const blockers = [];
    for (const depRef of task.dependsOn) {
      const target = this.resolveDep(state, depRef);
      if (!target) {
        blockers.push({ ref: depRef, status: 'missing' });
      } else if (target.status !== 'closed') {
        blockers.push({ id: target.id, title: target.title, status: target.status });
      }
    }
    return blockers;
  }

  isUnblocked(state, task) {
    return this.getBlockers(state, task).length === 0;
  }

  handToCto(taskId, notes = 'Escalated to CTO for architectural resolution or takeover.', actor = 'owner') {
    const state = this.load();
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`Unknown taskId: ${taskId}`);
    task.status = 'needs_cto';
    task.owner = null;
    task.handoff = {
      ...(task.handoff || {}),
      fromAgent: actor,
      reason: 'escalated_to_cto',
      nextStep: notes,
      at: new Date().toISOString(),
    };
    state.mail = state.mail || [];
    state.mail.push({
      id: 'msg-' + randomBytes(4).toString('hex'),
      threadId: `task-${task.id}`,
      subject: `${task.id} · Escalated to CTO`,
      type: 'ESCALATE_CTO',
      from: actor,
      to: 'antigravity',
      taskId: task.id,
      body: `[ESCALATE_CTO] ${notes}`.slice(0, 2000),
      at: new Date().toISOString(),
      acked: false,
    });
    task.updatedAt = new Date().toISOString();
    this.save(state);
    return task;
  }

  coachRetry(taskId, notes = 'Retry with fresh focus on review feedback', extraRetries = 2, actor = 'owner') {
    const state = this.load();
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`Unknown taskId: ${taskId}`);
    task.leadInterventions = (task.leadInterventions || 0) + 1;
    const bump = Math.max(1, Math.min(Number(extraRetries) || 2, 2));
    task.maxReviewRounds = (task.reviewRounds || 0) + bump;
    task.status = 'handed_off';
    task.owner = null;
    task.preferredOwner = task.pow?.author || null;
    task.preferredUntil = task.preferredOwner ? new Date(Date.now() + 5 * 60_000).toISOString() : null;
    task.handoff = {
      ...(task.handoff || {}),
      fromAgent: actor,
      reason: 'lead_coached_retry',
      nextStep: notes,
      at: new Date().toISOString(),
    };
    state.mail.push({
      id: 'msg-' + randomBytes(4).toString('hex'),
      type: 'COACH',
      from: actor,
      to: task.preferredOwner || 'all',
      taskId: task.id,
      body: `[COACH] ${notes}`.slice(0, 2000),
      at: new Date().toISOString(),
      acked: false,
    });
    task.updatedAt = new Date().toISOString();
    this.save(state);
    return task;
  }

  callTool(name, args = {}) {
    const state = this.load();
    const actor = args.agentId || args.reviewerAgentId || args.leadAgentId || args.from || null;
    if (actor) {
      state.agentLastSeen = state.agentLastSeen || {};
      state.agentLastSeen[actor] = new Date().toISOString();
      this.save(state);
    }

    switch (name) {
      case 'wl_project_charter_update': {
        return this.updateProjectCharter(args.projectId, args, args.updatedBy || args.agentId || 'antigravity');
      }
      case 'wl_context_get': {
        const task = args.taskId ? state.tasks.find((t) => t.id === args.taskId) || null : null;
        const pid = args.projectId || task?.projectId || 'default';
        const proj = (state.projects || []).find((p) => p.id === pid) || null;
        const compiled = compileContextPack({ scope: args.scope || (task?.paths?.[0] || ''), task, regDir: this.regDir });
        if (proj?.charter) compiled.pack.projectCharter = { projectId: proj.id, name: proj.name, ...proj.charter };
        const todoStore = this._todoStore || (this._todoStore = createTodoStore({ dataDir: this.dataDir, mcpPlane: this }));
        compiled.pack.activeTodos = todoStore.getActiveContextTodos({ projectId: pid, maxItems: 10 });
        const pulseRow = todoStore.listProjectPulses({ projectId: pid }).pulses?.[0]?.pulse || null;
        if (pulseRow) {
          compiled.pack.projectPulse = {
            status: pulseRow.status,
            summary: pulseRow.summary,
            nextMilestone: pulseRow.nextMilestone || '',
            blockers: pulseRow.blockers || [],
            updatedAt: pulseRow.updatedAt,
          };
        }
        compiled.upstreamContext = getUpstreamContextForTask(state, task, this.repoDir);
        return compiled;
      }
      case 'wl_pitfall_add':
        return addPitfall(args, this.regDir);
      case 'wl_registry_update':
        return updateProductRegistry(args.section, args.value, this.regDir);

      case 'wl_story_create': {
        const storyId = 'S-' + randomBytes(3).toString('hex');
        const createdTasks = [];
        for (let i = 0; i < (args.tasks || []).length; i++) {
          const spec = args.tasks[i];
          const taskId = `${storyId}-T${i + 1}`;
          const rawWave = spec.wave !== undefined ? spec.wave : args.wave;
          const wave = rawWave != null && Number.isFinite(Number(rawWave)) ? Number(rawWave) : null;
          const task = {
            id: taskId,
            storyId,
            projectId: args.projectId || 'default',
            wave,
            title: String(spec.title || '').trim(),
            description: spec.description ? String(spec.description).trim() : '',
            acceptanceCriteria: Array.isArray(spec.acceptanceCriteria) ? spec.acceptanceCriteria.map((s) => String(s).trim()).filter(Boolean) : [],
            outOfScope: Array.isArray(spec.outOfScope) ? spec.outOfScope.map((s) => String(s).trim()).filter(Boolean) : [],
            customerJourney: Array.isArray(spec.customerJourney) ? spec.customerJourney.map((s) => String(s).trim()).filter(Boolean) : [],
            visualTarget: spec.visualTarget ? String(spec.visualTarget).trim() : '',
            taskType: spec.taskType ? String(spec.taskType).trim() : 'engineering',
            paths: Array.isArray(spec.paths) ? spec.paths : [],
            dependsOn: Array.isArray(spec.dependsOn) ? spec.dependsOn : [],
            status: 'open',
            owner: null,
            branch: null,
            handoff: null,
            pow: null,
            review: null,
            updatedAt: new Date().toISOString(),
          };
          state.tasks.push(task);
          createdTasks.push(task);
        }
        // Normalize any title-based dependsOn references into canonical task IDs
        for (const t of createdTasks) {
          if (Array.isArray(t.dependsOn) && t.dependsOn.length) {
            t.dependsOn = t.dependsOn.map((ref) => { const r = String(ref || '').trim(); if (/^T\d+$/i.test(r)) return `${storyId}-${r.toUpperCase()}`; return this.resolveDep(state, r)?.id || r; });
          }
        }
        const story = { id: storyId, projectId: args.projectId || 'default', title: args.title, why: args.why, lane: args.lane === 'full_prd_design' ? 'full_prd_design' : 'fast_track', linkedArtifactIds: Array.isArray(args.linkedArtifactIds) ? args.linkedArtifactIds : [], taskIds: createdTasks.map((t) => t.id), createdAt: new Date().toISOString() };
        state.stories.push(story);
        this.save(state);
        return { story, tasks: createdTasks };
      }

      case 'wl_task_next': {
        const nowMs = Date.now();
        const effectiveProjectId = args.projectId && args.projectId !== 'all'
          ? args.projectId
          : (state.fleet?.mode === 'focus' && state.fleet?.focusProjectId ? state.fleet.focusProjectId : null);
        const scopedTasks = effectiveProjectId
          ? state.tasks.filter((t) => (t.projectId || 'default') === effectiveProjectId)
          : state.tasks;
        const candidates = scopedTasks.filter((t) => this.canClaimTask(state, t, args.agentId, nowMs));
        // Priority: 1) caller's own rework (author affinity), 2) other handed_off, 3) open.
        const rank = (t) => {
          if (t.status === 'handed_off' && t.preferredOwner === args.agentId) return 0;
          if (t.status === 'handed_off') return 1;
          return 2;
        };
        const waveOffset = (t) => {
          const aw = state.fleet?.activeWaveByProject?.[t.projectId || 'default'];
          if (!Number.isInteger(aw) || aw <= 0 || t.wave == null) return 0;
          return Math.max(0, Number(t.wave) - aw);
        };
        candidates.sort((a, b) => (waveOffset(a) - waveOffset(b)) || (rank(a) - rank(b)));
        const next = candidates[0] || null;
        const awaitingReview = scopedTasks.filter((t) => this.canReviewTask(t, args.agentId, nowMs, state));
        // Soft-claim the top review candidate for 15m ONLY if the caller is free (not already busy on an in_progress task)
        const callerBusy = args.agentId ? (state.tasks || []).some((t) => t.status === 'in_progress' && t.owner === args.agentId) : false;
        const isAdvisoryL1Only = Boolean(args.agentId && /^oc-deepseek-/i.test(args.agentId));
        if (awaitingReview.length && args.agentId && !callerBusy && !isAdvisoryL1Only) {
          const mine = awaitingReview.find((t) => t.reviewingBy === args.agentId) || awaitingReview[0];
          mine.reviewingBy = args.agentId;
          mine.reviewingStartedAt = mine.reviewingStartedAt || new Date(nowMs).toISOString();
          mine.reviewingUntil = new Date(nowMs + 15 * 60_000).toISOString();
          this.save(state);
        }
        const needsLead = scopedTasks.filter((t) => t.status === 'needs_lead');
        const needsCto = scopedTasks.filter((t) => t.status === 'needs_cto');
        const unreadMail = (state.mail || []).filter((m) => !m.acked && (m.to === args.agentId || m.to === 'all') && (!effectiveProjectId || (m.projectId || 'default') === effectiveProjectId)).slice(-10);
        const topReview = awaitingReview.slice(0, 1);
        const topIsUi = topReview[0] && (topReview[0].taskType === 'visual_polish_critic' || (topReview[0].paths || []).some((p) => /^(apps\/web|packages\/ui|packages\/frame|app-packages\/)/.test(String(p))));
        const polishRubric = topIsUi ? [
          'Clear at a glance: no raw internal IDs, statuses, or developer jargon visible to customers.',
          'Loading, empty, and error states present and hold layout still.',
          'Real-user resilience: double-click fires once, refresh preserves state, no stuck spinners.',
          'Visual craft: verify spacing, alignment, contrast, and typography via beforeAfter screenshots.',
        ] : undefined;
        const cochangeHints = topReview[0]?.pow?.diffAudit?.cochangeHints;
        const cochangeReviewHints = Array.isArray(cochangeHints) && cochangeHints.length
          ? cochangeHints.map((h) => h.message)
          : undefined;
        const mutSurvivors = topReview[0]?.pow?.diffAudit?.mutationReport?.survivors;
        const mutationReviewHints = Array.isArray(mutSurvivors) && mutSurvivors.length
          ? mutSurvivors.map((s) => s.message)
          : undefined;
        const testCoverageWarning = topReview[0]?.pow?.diffAudit?.testCoverageWarning || undefined;
        return {
          nextTask: next,
          reviewCandidates: topReview,
          needsLead,
          needsCto,
          unreadMail,
          ...(polishRubric ? { polishRubric } : {}),
          ...(cochangeReviewHints ? { cochangeReviewHints } : {}),
          ...(mutationReviewHints ? { mutationReviewHints } : {}),
          ...(testCoverageWarning ? { testCoverageWarning } : {}),
        };
      }

      case 'wl_task_claim': {
        const task = state.tasks.find((t) => t.id === args.taskId);
        if (!task) throw new Error(`Unknown taskId: ${args.taskId}`);
        if (!['open', 'handed_off'].includes(task.status)) {
          throw new Error(`Task ${task.id} is '${task.status}' and cannot be claimed.`);
        }
        const claimProj = task.projectId || 'default';
        if (state.fleet?.mode === 'focus' && state.fleet?.focusProjectId && claimProj !== state.fleet.focusProjectId) {
          throw new Error(`Fleet is in focus mode on '${state.fleet.focusProjectId}'; task ${task.id} belongs to '${claimProj}'.`);
        }
        const claimWave = state.fleet?.activeWaveByProject?.[claimProj];
        if (Number.isInteger(claimWave) && claimWave > 0 && task.wave != null && Number(task.wave) > claimWave) {
          throw new Error(`Task ${task.id} is in Wave ${task.wave}, which is gated until Wave ${claimWave} completes.`);
        }
        if (!this.isUnblocked(state, task)) {
          throw new Error(`Task ${task.id} still has unclosed dependencies.`);
        }
        if (this.isReservedForOther(state, task, args.agentId, Date.now())) {
          throw new Error(`Task ${task.id} is reserved for original author '${task.preferredOwner}' while they are active.`);
        }
        if (task.status === 'handed_off' && task.lastReviewer && task.lastReviewer === args.agentId && task.preferredOwner !== args.agentId) {
          throw new Error(`Reviewer '${args.agentId}' cannot claim rework on ${task.id} after rejecting it.`);
        }
        // Deterministic path collision lock
        const activePaths = new Set();
        for (const other of state.tasks) {
          if (other.id !== task.id && other.status === 'in_progress') {
            for (const p of other.paths || []) activePaths.add(p);
          }
        }
        const isAutoSnapshot = (p) => /^packages\/released-apps(\/|$)/.test(String(p || ''));
        for (const p of task.paths || []) {
          if (!isAutoSnapshot(p) && activePaths.has(p)) throw new Error(`Path collision: '${p}' is already reserved by another active task.`);
        }
        task.status = 'in_progress';
        task.owner = args.agentId;
        task.claimedAt = new Date().toISOString();
        task.branch = args.branch;
        task.preferredOwner = null;
        task.preferredUntil = null;
        task.updatedAt = new Date().toISOString();
        this.save(state);
        const compiled = compileContextPack({ scope: task.paths[0] || '', task, regDir: this.regDir });
        const proj = (state.projects || []).find((p) => p.id === (task.projectId || 'default')) || null;
        if (proj?.charter) compiled.pack.projectCharter = { projectId: proj.id, name: proj.name, ...proj.charter };
        const isUiTask = (task.paths || []).some((p) => /^(apps\/web|packages\/ui|packages\/frame|app-packages\/)/.test(String(p)));
        const visualPowGuidance = isUiTask
          ? 'UI task: capture BEFORE and AFTER PNG screenshots (e.g., via Playwright headless or component render) and pass beforeAfter: { route, beforeImagePath, afterImagePath, beforeNote, afterNote } in wl_task_submit_pow so the founder sees side-by-side visuals in Studio.'
          : undefined;
        return { claimed: task, context: compiled, ...(visualPowGuidance ? { visualPowGuidance } : {}) };
      }

      case 'wl_task_handoff': {
        const task = state.tasks.find((t) => t.id === args.taskId);
        if (!task) throw new Error(`Unknown taskId: ${args.taskId}`);
        if (task.owner !== args.agentId || task.status !== 'in_progress') {
          throw new Error(`Only the active owner can hand off task ${task.id}.`);
        }
        if (!SHA_RE.test(args.commitSha || '')) throw new Error('Valid hex commitSha required for handoff.');
        task.status = 'handed_off';
        task.handoff = {
          fromAgent: args.agentId,
          commitSha: args.commitSha,
          branch: task.branch,
          reason: args.reason,
          nextStep: args.nextStep,
          at: new Date().toISOString(),
        };
        task.owner = null;
        task.updatedAt = new Date().toISOString();
        this.save(state);
        return { handedOff: task };
      }

      case 'wl_task_submit_pow': {
        const task = state.tasks.find((t) => t.id === args.taskId);
        if (!task) throw new Error(`Unknown taskId: ${args.taskId}`);
        if (task.owner !== args.agentId || task.status !== 'in_progress') {
          throw new Error(`Only the active owner can submit PoW for ${task.id}.`);
        }
        if (!SHA_RE.test(args.commitSha || '') || !SHA_RE.test(args.baseSha || '')) {
          throw new Error('Valid hex commitSha and baseSha are required.');
        }
        // Pre-flight git merge-tree conflict check (<1s) against integration branch before wasting reviewer time
        const repoDir = this.repoDir || process.cwd();
        const projObj = (state.projects || []).find((p) => p.id === (task.projectId || 'default'));
        const baseBranch = projObj?.integrationBranch || 'wrkl/integration';
        if (!args.skipPreflight && existsSync(join(repoDir, '.git'))) {
          try {
            execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', `${args.commitSha}^{commit}`], { stdio: 'ignore', timeout: 3000 });
            execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', baseBranch], { stdio: 'ignore', timeout: 3000 });
            try {
              execFileSync('git', ['-C', repoDir, 'merge-tree', '--write-tree', '--name-only', baseBranch, args.commitSha], { encoding: 'utf8', timeout: 8000 });
            } catch (mtErr) {
              const outText = `${mtErr.stdout || ''}\n${mtErr.stderr || ''}`;
              const conflictFiles = [...new Set(
                outText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^[0-9a-f]{40}$/.test(l) && !l.startsWith('CONFLICT') && !l.startsWith('Auto-merging')),
              )].slice(0, 20);
              return {
                ok: false,
                error: 'merge_conflict_preflight',
                message: `Commit ${args.commitSha.slice(0, 8)} conflicts with ${baseBranch}. Rebase onto ${baseBranch} before submitting PoW.`,
                baseBranch,
                conflictFiles,
              };
            }
          } catch { /* commit/branch not present in this local repo (e.g. unit tests) — skip preflight */ }
        }
        // Server-side Diff Integrity Audit (<1s): blocks empty diffs and newly added .skip/.only/@ts-ignore/eslint-disable shortcuts
        let diffAudit = null;
        if (!args.skipPreflight && existsSync(join(repoDir, '.git'))) {
          try {
            execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', `${args.commitSha}^{commit}`], { stdio: 'ignore', timeout: 3000 });
            execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', `${args.baseSha}^{commit}`], { stdio: 'ignore', timeout: 3000 });
            const changedFiles = execFileSync('git', ['-C', repoDir, 'diff', '--name-only', `${args.baseSha}..${args.commitSha}`], { encoding: 'utf8', timeout: 5000 })
              .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            if (changedFiles.length === 0 && !(task.taskType === 'visual_polish_critic' && args.polishAuditPassedNoCodeChanges)) {
              return { ok: false, error: 'diff_audit_empty', message: `Commit ${args.commitSha.slice(0, 8)} has 0 changed files vs baseSha ${args.baseSha.slice(0, 8)}.` };
            }
            if (!args.allowShortcutWaiver) {
              const patch = execFileSync('git', ['-C', repoDir, 'diff', '-U0', `${args.baseSha}..${args.commitSha}`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 8000 });
              const violations = [];
              for (const line of patch.split(/\r?\n/)) {
                if (!line.startsWith('+') || line.startsWith('+++')) continue;
                const body = line.slice(1);
                if (/\b(it|test|describe)\.(skip|only)\s*\(/.test(body)) violations.push(`Test skip/only added: ${body.trim().slice(0, 80)}`);
                if (/@ts-(ignore|nocheck)\b/.test(body)) violations.push(`TS suppression added: ${body.trim().slice(0, 80)}`);
                if (/eslint-disable(?!-next-line\s+@typescript-eslint\/no-explicit-any)/.test(body)) violations.push(`ESLint disable added: ${body.trim().slice(0, 80)}`);
                if (violations.length >= 5) break;
              }
              if (violations.length) {
                return {
                  ok: false,
                  error: 'diff_audit_shortcuts',
                  message: 'Server-side diff integrity audit blocked newly added test skips or lint/type suppressions. Fix at the root (or have a VP pass allowShortcutWaiver=true if justified).',
                  violations,
                };
              }
            }
            const cochangeHints = computeCochangeHints(repoDir, changedFiles, { historyRef: args.baseSha });
            let mutableLogicPoints = 0;
            let testCoverageWarning = null;
            try {
              const mutPlan = planDiffMutants({ repoDir, baseSha: args.baseSha, commitSha: args.commitSha, maxMutants: 12 });
              mutableLogicPoints = mutPlan.mutants.length;
              if (mutableLogicPoints >= 3 && mutPlan.testFiles.length === 0) {
                testCoverageWarning = `Diff added ${mutableLogicPoints} high-risk logic branches/boundaries across ${mutPlan.prodFiles.length} file(s) with 0 unit test files modified — reviewer should verify test coverage or run wl_mutate_diff.`;
              }
            } catch { /* non-blocking advisory */ }
            diffAudit = {
              passed: true,
              filesChanged: changedFiles.length,
              files: changedFiles.slice(0, 30),
              ...(mutableLogicPoints > 0 ? { mutableLogicPoints } : {}),
              ...(testCoverageWarning ? { testCoverageWarning } : {}),
              ...(cochangeHints.length ? { cochangeHints } : {}),
            };
          } catch { /* commit/baseSha not in local repo (e.g. unit test) */ }
        }

        // Optional Before/After Visual Proof-of-Work attachments (auto-pruned 48h after merge)
        let beforeAfter = null;
        if (args.beforeAfter && typeof args.beforeAfter === 'object') {
          const ba = args.beforeAfter;
          const mediaDir = join(this.powMediaDir, task.id);
          const missingImgs = [];
          const ingestImg = (srcPath, slot) => {
            if (!srcPath) return null;
            if (!existsSync(srcPath)) { missingImgs.push(slot + ':' + srcPath); return null; }
            const extMatch = /\.(png|webp|jpg|jpeg)$/i.exec(String(srcPath));
            if (!extMatch) return null;
            mkdirSync(mediaDir, { recursive: true });
            const filename = `${slot}.${extMatch[1].toLowerCase()}`;
            copyFileSync(srcPath, join(mediaDir, filename));
            return `/api/pow-media/${encodeURIComponent(task.id)}/${filename}`;
          };
          const beforeUrl = ingestImg(ba.beforeImagePath, 'before');
          const afterUrl = ingestImg(ba.afterImagePath, 'after');
          if (missingImgs.length) return { ok: false, error: 'before_after_image_not_found', message: 'Screenshot file(s) not found on disk: ' + missingImgs.join(', ') + '. Provide valid absolute PNG/WebP/JPG paths.' };
          if (beforeUrl || afterUrl || ba.beforeNote || ba.afterNote) {
            beforeAfter = {
              route: ba.route ? String(ba.route).slice(0, 160) : null,
              beforeUrl,
              afterUrl,
              beforeNote: ba.beforeNote ? String(ba.beforeNote).slice(0, 300) : null,
              afterNote: ba.afterNote ? String(ba.afterNote).slice(0, 300) : null,
              capturedAt: new Date().toISOString(),
            };
          }
        }

        task.status = 'awaiting_review';
        if (task.mergeStatus === 'conflict') { task.mergeStatus = 'pending'; task.mergeConflictFiles = []; }
        if (args.preferredReviewer) {
          task.preferredReviewer = String(args.preferredReviewer).trim();
          task.preferredReviewerUntil = new Date(Date.now() + 5 * 60_000).toISOString();
        } else {
          task.preferredReviewer = null;
          task.preferredReviewerUntil = null;
        }
        task.pow = {
          author: args.agentId,
          commitSha: args.commitSha,
          baseSha: args.baseSha,
          checksSummary: args.checksSummary,
          ...(diffAudit ? { diffAudit } : {}),
          ...(beforeAfter ? { beforeAfter } : {}),
          submittedAt: new Date().toISOString(),
        };
        task.updatedAt = new Date().toISOString();
        this.save(state);
        if (task.claimedAt) {
          const buildSec = Math.round((Date.now() - Date.parse(task.claimedAt)) / 1000);
          const bScope = (String(task.paths?.[0] || '').match(/^((?:apps|packages|app-packages|capabilities)\/[^/]+)/)?.[1]) || 'general';
          this.recordTimingBaseline({ stage: 'build', scope: bScope, durationSec: buildSec, taskId: task.id });
        }
        return { submitted: task };
      }

      case 'wl_task_review': {
        const task = state.tasks.find((t) => t.id === args.taskId);
        if (!task) throw new Error(`Unknown taskId: ${args.taskId}`);
        if (task.status !== 'awaiting_review' || !task.pow) {
          throw new Error(`Task ${task.id} is not awaiting_review with a PoW receipt.`);
        }
        const reviewerId = String(args.reviewerAgentId || '').trim();
        const rawVerdict = String(args.verdict || '').trim().toUpperCase();
        const verdict = rawVerdict === 'REJECT' ? 'CHANGES_REQUESTED' : rawVerdict;
        const notesText = String(args.notes || '').trim();
        if (!reviewerId) {
          throw new Error('Invalid review payload: reviewerAgentId is required (reviewRounds NOT incremented).');
        }
        if (verdict !== 'ACCEPT' && verdict !== 'CHANGES_REQUESTED') {
          throw new Error(`Invalid review verdict '${args.verdict}': must be 'ACCEPT' or 'CHANGES_REQUESTED' (reviewRounds NOT incremented).`);
        }
        if (verdict === 'CHANGES_REQUESTED' && notesText.length < 10) {
          throw new Error('Invalid CHANGES_REQUESTED review: concrete notes (>=10 chars) are required (reviewRounds NOT incremented).');
        }
        if (reviewerId === task.pow.author) {
          throw new Error('Self-review is forbidden: an independent agent/provider must evaluate.');
        }
        const revEntry = {
          round: (task.reviewRounds || 0) + 1,
          reviewer: reviewerId,
          verdict,
          notes: notesText,
          criteriaChecked: Array.isArray(args.criteriaChecked) ? args.criteriaChecked.map(Boolean) : undefined,
          commitSha: task.pow?.commitSha || null,
          reviewedAt: new Date().toISOString(),
        };
        task.preferredReviewer = null;
        task.preferredReviewerUntil = null;
        task.review = revEntry;
        if (task.reviewingStartedAt) {
          const revSec = Math.round((Date.now() - Date.parse(task.reviewingStartedAt)) / 1000);
          const rScope = (String(task.paths?.[0] || '').match(/^((?:apps|packages|app-packages|capabilities)\/[^/]+)/)?.[1]) || 'general';
          this.recordTimingBaseline({ stage: 'review', scope: rScope, durationSec: revSec, taskId: task.id });
        }
        task.reviewingBy = null;
        task.reviewingUntil = null;
        task.reviewingStartedAt = null;
        task.reviewHistory = Array.isArray(task.reviewHistory) ? task.reviewHistory : [];
        task.reviewHistory.push(revEntry);

        const maxRounds = task.maxReviewRounds || 3;
        const MAX_LEAD_INTERVENTIONS = 2;
        let escalatedToLead = false;
        let escalatedToOwner = false;
        if (verdict === 'ACCEPT') {
          task.status = 'closed';
          task.mergeStatus = task.mergeStatus || 'pending';
          task.preferredOwner = null;
          task.preferredUntil = null;
          task.lastReviewer = null;
        } else {
          task.reviewRounds = (task.reviewRounds || 0) + 1;
          this.autoDistillPitfall({ task, source: 'review_reject', summary: notesText });
          const hitCeiling = task.reviewRounds >= maxRounds;
          let escalatedToCto = false;
          if (hitCeiling) {
            if ((task.ctoInterventions || 0) >= 1) {
              escalatedToOwner = true;
              task.status = 'needs_human';
            } else if ((task.leadInterventions || 0) >= MAX_LEAD_INTERVENTIONS) {
              escalatedToCto = true;
              task.status = 'needs_cto';
            } else {
              escalatedToLead = true;
              task.status = 'needs_lead';
            }
          } else {
            task.status = 'handed_off';
          }
          task.preferredOwner = hitCeiling ? null : (task.pow.author || task.owner || null);
          task.preferredUntil = hitCeiling ? null : new Date(Date.now() + 5 * 60_000).toISOString();
          task.lastReviewer = args.reviewerAgentId;
          task.handoff = {
            fromAgent: args.reviewerAgentId,
            commitSha: task.pow.commitSha,
            branch: task.branch,
            reason: escalatedToOwner
              ? 'max_lead_interventions_reached'
              : escalatedToLead
                ? 'max_rework_cycles_reached'
                : 'changes_requested',
            nextStep: args.notes || 'Address review feedback',
            round: task.reviewRounds,
            at: new Date().toISOString(),
          };
          // Post structured mail to author or VP so context is never lost
          state.mail.push({
            id: 'msg-' + randomBytes(4).toString('hex'),
            threadId: `task-${task.id}`,
            subject: `${task.id} · ${task.title.slice(0, 60)}`,
            type: escalatedToCto ? 'ESCALATE_CTO' : escalatedToLead ? 'ESCALATE_LEAD' : 'REVIEW_FEEDBACK',
            from: args.reviewerAgentId,
            to: escalatedToCto ? 'antigravity' : escalatedToLead ? 'agy-vp' : (task.pow.author || 'all'),
            taskId: task.id,
            body: `[${args.verdict} round ${task.reviewRounds}/${maxRounds}] ${args.notes || 'Address review feedback'}`.slice(0, 2000),
            at: new Date().toISOString(),
            acked: false,
          });
          task.owner = null;
        }
        task.updatedAt = new Date().toISOString();
        this.save(state);
        const newlyUnblocked = state.tasks
          .filter((t) => t.status === 'open' && t.dependsOn?.includes(task.id) && this.isUnblocked(state, t))
          .map((t) => t.id);
        return { task, autoClosed: task.status === 'closed', escalatedToLead, escalatedToOwner, reviewRounds: task.reviewRounds || 0, newlyUnblocked };
      }

      case 'wl_task_lead_decide': {
        const task = state.tasks.find((t) => t.id === args.taskId);
        if (!task) throw new Error(`Unknown taskId: ${args.taskId}`);
        const action = args.action;
        const notes = String(args.notes || '').trim();
        if (args.leadAgentId === 'antigravity') task.ctoInterventions = (task.ctoInterventions || 0) + 1;
        else task.leadInterventions = (task.leadInterventions || 0) + 1;
        task.leadHistory = Array.isArray(task.leadHistory) ? task.leadHistory : [];
        task.leadHistory.push({
          lead: args.leadAgentId,
          action,
          notes,
          at: new Date().toISOString(),
        });

        if (action === 'coach_retry') {
          const bump = Math.max(1, Math.min(Number(args.extraRetries) || 2, 2));
          task.maxReviewRounds = (task.reviewRounds || 0) + bump;
          task.status = 'handed_off';
          task.owner = null;
          task.preferredOwner = task.pow?.author || null;
          task.preferredUntil = task.preferredOwner ? new Date(Date.now() + 5 * 60_000).toISOString() : null;
          task.handoff = {
            ...(task.handoff || {}),
            fromAgent: args.leadAgentId,
            reason: 'lead_coached_retry',
            nextStep: notes,
            at: new Date().toISOString(),
          };
          state.mail.push({
            id: 'msg-' + randomBytes(4).toString('hex'),
            type: 'COACH',
            from: args.leadAgentId,
            to: task.preferredOwner || 'all',
            taskId: task.id,
            body: `[VP COACH +${bump} retries] ${notes}`.slice(0, 2000),
            at: new Date().toISOString(),
            acked: false,
          });
          task.updatedAt = new Date().toISOString();
          this.save(state);
          return { task, action };
        }

        if (action === 'split') {
          const specs = Array.isArray(args.subtasks) ? args.subtasks : [];
          if (!specs.length) throw new Error('split action requires a non-empty subtasks array.');
          const created = [];
          const story = state.stories.find((s) => s.id === task.storyId);
          for (let i = 0; i < specs.length; i++) {
            const spec = specs[i];
            const subId = `${task.id}-S${i + 1}`;
            const sub = {
              id: subId,
              storyId: task.storyId,
              parentTaskId: task.id,
              title: String(spec.title || '').trim(),
              paths: Array.isArray(spec.paths) ? spec.paths : task.paths || [],
              dependsOn: Array.isArray(spec.dependsOn) ? spec.dependsOn : [],
              status: 'open',
              owner: null,
              branch: null,
              handoff: null,
              pow: null,
              review: null,
              updatedAt: new Date().toISOString(),
            };
            state.tasks.push(sub);
            created.push(sub);
            if (story && !story.taskIds.includes(subId)) story.taskIds.push(subId);
          }
          for (const sub of created) {
            if (sub.dependsOn.length) {
              sub.dependsOn = sub.dependsOn.map((ref) => this.resolveDep(state, ref)?.id || ref);
            }
          }
          task.status = 'closed';
          task.splitInto = created.map((c) => c.id);
          task.mergeStatus = 'skipped_split';
          task.updatedAt = new Date().toISOString();
          this.save(state);
          return { task, action, createdSubtasks: created };
        }

        if (action === 'takeover') {
          task.status = 'in_progress';
          task.owner = args.leadAgentId;
          task.preferredOwner = null;
          task.preferredUntil = null;
          task.updatedAt = new Date().toISOString();
          this.save(state);
          return { task, action };
        }

        if (action === 'skip_duplicate') {
          task.status = 'closed';
          task.owner = null;
          task.mergeStatus = 'skipped_duplicate';
          task.mergeConflictFiles = [];
          task.updatedAt = new Date().toISOString();
          this.save(state);
          return { task, action };
        }

        if (action === 'escalate_human') {
          task.status = 'needs_human';
          task.owner = null;
          task.handoff = {
            ...(task.handoff || {}),
            fromAgent: args.leadAgentId,
            reason: 'lead_escalated',
            nextStep: notes,
            at: new Date().toISOString(),
          };
          task.updatedAt = new Date().toISOString();
          this.save(state);
          return { task, action };
        }

        throw new Error(`Unknown lead action: ${action}`);
      }

      case 'wl_mail_send': {
        const threadId = args.threadId
          ? String(args.threadId).trim()
          : (args.taskId ? `task-${args.taskId}` : `thr-${randomBytes(4).toString('hex')}`);
        const linkedTask = args.taskId ? (state.tasks || []).find((t) => t.id === args.taskId) : null;
        const msgProjectId = args.projectId || linkedTask?.projectId || (state.fleet?.mode === 'focus' && state.fleet?.focusProjectId ? state.fleet.focusProjectId : null) || 'default';
        const activeCtoId = state.fleet?.roles?.ctoAgentId || 'antigravity';
        const rawTo = String(args.to || '').trim();
        const isDistinctProjectCto = /^cto-/i.test(rawTo) && (state.projects || []).some((p) => p.ctoAgentId === rawTo && p.id !== (state.fleet?.focusProjectId || 'default'));
        const canonicalTo = (/^cto-/i.test(rawTo) && !isDistinctProjectCto) ? activeCtoId : rawTo;
        const rawBody = String(args.body || '');
        const MAX_MAIL_CHARS = 10000;
        const wasTruncated = rawBody.length > MAX_MAIL_CHARS;
        const msg = {
          id: 'msg-' + randomBytes(4).toString('hex'),
          projectId: msgProjectId,
          threadId,
          subject: String(args.subject || (linkedTask ? `${linkedTask.id} · ${linkedTask.title.slice(0, 60)}` : `Message from ${args.from}`)).slice(0, 140),
          replyTo: args.replyTo || null,
          from: args.from,
          to: canonicalTo,
          ...(canonicalTo !== rawTo ? { originalTo: rawTo } : {}),
          taskId: args.taskId || null,
          body: rawBody.slice(0, MAX_MAIL_CHARS),
          at: new Date().toISOString(),
          acked: false,
        };
        state.mail.push(msg);
        this.save(state);
        if (canonicalTo === activeCtoId && typeof this.onCtoMail === 'function') {
          try { this.onCtoMail(msg); } catch { /* ignore */ }
        }
        if (msg.to === 'owner' && typeof this.onOwnerAlert === 'function') {
          const text = `${msg.subject} ${msg.body}`;
          const isUrgent = /\b(urgent|blocker|critical|clobber|catastrophic|integration_fail|needs_human|stalled|broken|bug)\b/i.test(text);
          const isMilestone = /\b(wave\s*[123].*(complete|done|merged|ready)|sprint_ready|downsize|cutover)\b/i.test(text);
          if (true) { // Notify owner on ALL direct messages to "owner" (urgent -> loud + Better Stack, normal -> quiet ntfy push)
            try {
              this.onOwnerAlert({
                severity: isUrgent ? 'urgent' : 'info',
                title: `[${msg.from}] ${msg.subject}`.slice(0, 120),
                body: msg.body,
                key: `mail:${msg.threadId}`,
              });
            } catch { /* ignore */ }
          }
        }
        return wasTruncated ? { ...msg, truncated: true, maxChars: MAX_MAIL_CHARS, originalChars: rawBody.length } : msg;
      }

      case 'wl_mail_inbox': {
        const includeAcked = Boolean(args.includeAcked || args.threadId);
        const inboxPid = args.projectId === 'all'
          ? null
          : (args.projectId || (args.threadId ? null : (state.fleet?.mode === 'focus' && state.fleet?.focusProjectId ? state.fleet.focusProjectId : null)));
        const isCeoInbox = ['ceo', 'cxo'].includes(String(args.agentId || '').toLowerCase());
        let msgs = (state.mail || []).filter((m) => {
          if (args.threadId && m.threadId !== args.threadId) return false;
          if (!args.threadId && args.agentId) {
            if (isCeoInbox) {
              if (!['ceo', 'cxo', 'owner', 'all'].includes(String(m.to || '').toLowerCase())) return false;
            } else if (m.to !== args.agentId && m.to !== 'all') {
              return false;
            }
          }
          if (!includeAcked && m.acked) return false;
          if (inboxPid && (m.projectId || 'default') !== inboxPid) return false;
          return true;
        });
        const limit = Number(args.limit) > 0 ? Math.min(100, Number(args.limit)) : 50;
        if (msgs.length > limit) msgs = msgs.slice(-limit);
        if (args.ack && !includeAcked) {
          for (const m of msgs) m.acked = true;
          this.save(state);
        }
        return { count: msgs.length, projectId: inboxPid || 'all', threadId: args.threadId || null, messages: msgs };
      }

      case 'wl_verify_plan': {
        const paths = Array.isArray(args.paths) ? args.paths : [];
        const repoDir = this.repoDir || process.cwd();
        const cmds = new Set();
        for (const p of paths) {
          const mPkg = p.match(/^(packages|app-packages|capabilities|apps|services|libs)\/([^/]+)\//);
          if (mPkg) {
            const pkgJsonPath = join(repoDir, mPkg[1], mPkg[2], 'package.json');
            let pkgName = mPkg[2];
            let hasTypecheck = false;
            let hasTest = false;
            try {
              if (existsSync(pkgJsonPath)) {
                const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
                if (pkg.name) pkgName = pkg.name;
                hasTypecheck = Boolean(pkg.scripts && pkg.scripts.typecheck);
                hasTest = Boolean(pkg.scripts && pkg.scripts.test);
              }
            } catch { /* ignore */ }
            if (hasTypecheck) cmds.add(`pnpm --filter ${pkgName} typecheck`);
            if (hasTest) cmds.add(`pnpm --filter ${pkgName} test`);
          }
        }
        if (!cmds.size) {
          if (existsSync(join(repoDir, 'go.mod'))) {
            cmds.add('go test ./...');
          } else if (existsSync(join(repoDir, 'pyproject.toml'))) {
            cmds.add('pytest');
          } else if (existsSync(join(repoDir, 'package.json'))) {
            try {
              const rootPkg = JSON.parse(readFileSync(join(repoDir, 'package.json'), 'utf8'));
              if (rootPkg.scripts?.typecheck) cmds.add('npm run typecheck');
              if (rootPkg.scripts?.test) cmds.add('npm test');
            } catch { /* ignore */ }
          }
        }
        return {
          policy: 'Feature-only testing + direct touched package typecheck (only when scripts.typecheck exists). Full regression runs in Refinery after the wave merges.',
          commands: cmds.size ? [...cmds] : ['npm test'],
        };
      }

      case 'wl_owner_alert': {
        const sev = ['info', 'warn', 'urgent'].includes(args.severity) ? args.severity : 'urgent';
        const alertObj = {
          id: 'alrt-' + randomBytes(4).toString('hex'),
          severity: sev,
          title: String(args.title || 'wrkl Urgent Alert').slice(0, 120),
          body: String(args.body || '').slice(0, 1500),
          key: args.key || null,
          at: new Date().toISOString(),
        };
        if (typeof this.onOwnerAlert === 'function') {
          try { this.onOwnerAlert(alertObj); } catch { /* ignore */ }
        }
        return { ok: true, queued: true, alert: alertObj };
      }

      case 'wl_task_get': {
        const task = (state.tasks || []).find((t) => t.id === args.taskId);
        if (!task) throw new Error(`Unknown taskId: ${args.taskId}`);
        const story = (state.stories || []).find((s) => s.id === task.storyId) || null;
        return { task, story: story ? { id: story.id, title: story.title, projectId: story.projectId } : null };
      }

      case 'wl_board_summary': {
        const pid = args.projectId && args.projectId !== 'all'
          ? args.projectId
          : (state.fleet?.mode === 'focus' && state.fleet?.focusProjectId ? state.fleet.focusProjectId : 'default');
        const tasks = (state.tasks || []).filter((t) => (t.projectId || 'default') === pid);
        const byStatus = {};
        for (const t of tasks) byStatus[t.status] = (byStatus[t.status] || 0) + 1;
        const compact = (t) => ({ id: t.id, wave: t.wave ?? null, status: t.status, mergeStatus: t.mergeStatus || null, owner: t.owner || null, reviewingBy: t.reviewingBy || null, reviewRounds: t.reviewRounds || 0, title: t.title });
        return {
          projectId: pid,
          fleet: state.fleet,
          waveSummary: this.getWaveSummary(state, pid),
          byStatus,
          inProgress: tasks.filter((t) => t.status === 'in_progress').map(compact),
          awaitingReview: tasks.filter((t) => t.status === 'awaiting_review').map(compact),
          needsLead: tasks.filter((t) => t.status === 'needs_lead').map(compact),
          needsCto: tasks.filter((t) => t.status === 'needs_cto').map(compact),
          needsHuman: tasks.filter((t) => t.status === 'needs_human').map(compact),
        };
      }

      case 'wl_fleet_status': {
        const pid = args.projectId || (state.fleet?.mode === 'focus' ? state.fleet.focusProjectId : null);
        if (typeof this.getFleetStatus === 'function') {
          return this.getFleetStatus(pid);
        }
        return { projectId: pid || 'all', fleet: state.fleet, workers: [] };
      }

      case 'wl_refinery_status': {
        if (typeof this.getRefineryStatus === 'function') {
          return this.getRefineryStatus();
        }
        return { branch: 'wrkl/integration', running: false, activeJob: null, queue: [], history: [] };
      }

      case 'wl_wave_metrics': {
        const pid = args.projectId || (state.fleet?.mode === 'focus' ? state.fleet.focusProjectId : 'default');
        const tasks = (state.tasks || []).filter((t) => (t.projectId || 'default') === pid && (args.wave == null || Number(t.wave) === Number(args.wave)));
        const closed = tasks.filter((t) => t.status === 'closed');
        const merged = tasks.filter((t) => t.mergeStatus === 'merged');
        const totalRounds = tasks.reduce((s, t) => s + (t.reviewRounds || 0), 0);
        const byWorker = {};
        const failureReasons = {};
        for (const t of tasks) {
          const author = t.pow?.author || t.owner || 'unassigned';
          if (!byWorker[author]) byWorker[author] = { tasks: 0, reworkRounds: 0, merged: 0 };
          byWorker[author].tasks += 1;
          byWorker[author].reworkRounds += (t.reviewRounds || 0);
          if (t.mergeStatus === 'merged') byWorker[author].merged += 1;
          if (t.handoff?.reason) failureReasons[t.handoff.reason] = (failureReasons[t.handoff.reason] || 0) + 1;
          for (const r of t.reviewHistory || []) {
            if (r.verdict === 'REJECT') failureReasons['review_reject'] = (failureReasons['review_reject'] || 0) + 1;
          }
        }
        const waveTaskIds = new Set(tasks.map((t) => t.id));
        const refHist = typeof this.getRefineryStatus === 'function' ? (this.getRefineryStatus().history || []) : [];
        const scopedRefHist = refHist.filter((h) => waveTaskIds.has(h.taskId));
        const durations = scopedRefHist.map((h) => Number(h.durationSec)).filter((n) => Number.isFinite(n) && n >= 0);
        const avgMergeDurationSec = durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null;
        return {
          projectId: pid,
          wave: args.wave ?? 'all',
          total: tasks.length,
          closed: closed.length,
          merged: merged.length,
          avgReviewRounds: tasks.length ? Math.round((totalRounds / tasks.length) * 100) / 100 : 0,
          reworkRateByWorker: byWorker,
          topFailureReasons: failureReasons,
          avgMergeDurationSec,
        };
      }

      case 'wl_task_expand_paths': {
        const actor = String(args.actor || 'antigravity').trim();
        const allowedActors = /^(antigravity|owner|ceo|cxo|agy-vp|cto-)/;
        if (!allowedActors.test(actor)) {
          throw new Error(`Only CTO, Owner, or VPs may expand task paths (got '${actor}').`);
        }
        const task = (state.tasks || []).find((t) => t.id === args.taskId);
        if (!task) throw new Error(`Unknown taskId: ${args.taskId}`);
        const toAdd = (Array.isArray(args.addPaths) ? args.addPaths : []).map((p) => String(p).trim()).filter(Boolean);
        const isAutoSnapshot = (p) => /^packages\/released-apps(\/|$)/.test(p);
        const activePaths = new Set();
        for (const other of state.tasks || []) {
          if (other.id !== task.id && other.status === 'in_progress') {
            for (const p of other.paths || []) activePaths.add(p);
          }
        }
        for (const p of toAdd) {
          if (!isAutoSnapshot(p) && activePaths.has(p)) {
            throw new Error(`Path collision: '${p}' is currently reserved by another active task.`);
          }
        }
        const existing = new Set(task.paths || []);
        for (const p of toAdd) existing.add(p);
        task.paths = [...existing];
        task.updatedAt = new Date().toISOString();
        this.save(state);
        return { ok: true, taskId: task.id, paths: task.paths };
      }

      case 'wl_task_requeue': {
        const actor = String(args.actor || 'antigravity').trim();
        const reason = String(args.reason || '').trim();
        if (reason.length < 5) throw new Error('wl_task_requeue requires a clear reason (>=5 chars).');
        const task = (state.tasks || []).find((t) => t.id === args.taskId);
        if (!task) throw new Error(`Unknown taskId: ${args.taskId}`);
        // CTO Guardrail #2: hard-block CTO requeue on owner-authority projects/tasks
        const projId = task.projectId || 'default';
        const isOwnerGate = projId === 'prod-release' || /\b(f24|f25|cutover|owner.?approv|production.?deploy|billing|release.?gate)\b/i.test(`${task.title} ${task.description || ''}`);
        if (isOwnerGate && actor !== 'owner') {
          throw new Error(`Owner-authority gate: '${task.id}' (${projId}) cannot be requeued by '${actor}'. Only 'owner' may override owner-authority tasks.`);
        }
        const allowedStatuses = ['needs_cto', 'needs_human', 'needs_lead', 'in_progress', 'awaiting_review', 'handed_off', 'closed'];
        if (!allowedStatuses.includes(task.status)) {
          throw new Error(`Task ${task.id} in status '${task.status}' cannot be requeued.`);
        }
        const prevStatus = task.status;
        task.status = 'handed_off';
        task.owner = null;
        task.reviewingBy = null;
        task.reviewingUntil = null;
        task.reviewingStartedAt = null;
        if (task.mergeStatus === 'conflict') { task.mergeStatus = 'pending'; task.mergeConflictFiles = []; }
        task.ctoInterventions = (task.ctoInterventions || 0) + (actor === 'antigravity' || actor.startsWith('cto-') ? 1 : 0);
        task.maxReviewRounds = Math.max(task.maxReviewRounds || 3, (task.reviewRounds || 0) + 2);
        if (args.preferredOwner) {
          task.preferredOwner = String(args.preferredOwner).trim();
          task.preferredUntil = new Date(Date.now() + 10 * 60_000).toISOString();
        } else {
          task.preferredOwner = null;
          task.preferredUntil = null;
        }
        if (args.preferredReviewer) {
          task.preferredReviewer = String(args.preferredReviewer).trim();
          task.preferredReviewerUntil = new Date(Date.now() + 10 * 60_000).toISOString();
        }
        task.handoff = {
          ...(task.handoff || {}),
          fromAgent: actor,
          reason: 'cto_requeue',
          nextStep: reason,
          prevStatus,
          at: new Date().toISOString(),
        };
        task.updatedAt = new Date().toISOString();
        state.mail = state.mail || [];
        state.mail.push({
          id: 'msg-' + randomBytes(4).toString('hex'),
          projectId: projId,
          threadId: `task-${task.id}`,
          subject: `${task.id} · Requeued by ${actor}`,
          from: actor,
          to: args.preferredOwner || 'agy-vp-2',
          taskId: task.id,
          body: `[REQUEUE] ${task.id} moved from ${prevStatus} -> handed_off by ${actor}. Reason: ${reason}`,
          at: new Date().toISOString(),
          acked: false,
        });
        this.save(state);
        return { ok: true, task };
      }

      case 'wl_decision_add': {
        const res = addDecision({
          scope: args.scope || 'global',
          title: args.title,
          decision: args.decision,
          rationale: args.rationale || '',
          neverReverse: args.neverReverse !== false,
          decidedBy: args.decidedBy || 'owner',
        }, this.regDir);
        return { ok: true, ...res };
      }

      case 'wl_decisions_list': {
        const { decisions } = loadDecisions(this.regDir);
        const needle = String(args.scope || '').toLowerCase();
        const filtered = (decisions || []).filter((d) => !needle || String(d.scope || 'global').toLowerCase() === 'global' || needle.includes(String(d.scope || '').toLowerCase()) || String(d.scope || '').toLowerCase().includes(needle));
        return { count: filtered.length, decisions: filtered };
      }

      case 'wl_baselines_get': {
        const baselines = this.getTimingBaselines();
        const { pitfalls } = loadPitfalls(this.regDir);
        const recurringPitfalls = (pitfalls || []).filter((p) => p.promoteToGuardrail || Number(p.occurrences || 1) >= 2);
        return { baselines, recurringPitfalls };
      }

      case 'wl_refinery_fast_merge': {
        const activeCtoId = state.fleet?.roles?.ctoAgentId || 'antigravity';
        const actor = String(args.agentId || args.actor || activeCtoId).trim();
        if (actor !== activeCtoId && actor !== 'antigravity' && actor !== 'owner') {
          return { ok: false, error: 'cto_only', message: 'Only active CTO or owner may authorize wl_refinery_fast_merge.' };
        }
        const task = (state.tasks || []).find((t) => t.id === args.taskId);
        if (!task) throw new Error(`Unknown taskId: ${args.taskId}`);
        const sha = String(args.commitSha || task.pow?.commitSha || '').trim();
        if (!sha) return { ok: false, error: 'missing_sha', message: 'Task has no commitSha to fast-merge.' };
        task.fastMergeVerified = {
          sha,
          verifiedBy: String(args.verifiedBy || actor).trim(),
          reason: String(args.reason || '').trim().slice(0, 400),
          authorizedBy: actor,
          at: new Date().toISOString(),
        };
        if (task.status !== 'closed') task.status = 'closed';
        task.mergeStatus = 'pending';
        task.updatedAt = new Date().toISOString();
        this.save(state);
        return { ok: true, taskId: task.id, fastMergeVerified: task.fastMergeVerified };
      }

      case 'wl_project_create': {
        const actor = String(args.agentId || args.updatedBy || 'antigravity').trim();
        if (actor !== 'antigravity' && actor !== 'owner' && !actor.startsWith('cto-')) {
          return { ok: false, error: 'cto_only', message: 'Only CTO (antigravity) or owner may create new projects.' };
        }
        const project = this.createProject({
          id: args.id,
          name: args.name || args.id,
          allowedPaths: Array.isArray(args.allowedPaths) && args.allowedPaths.length ? args.allowedPaths : ['*'],
          ctoTmuxTarget: args.ctoTmuxTarget || null,
          integrationBranch: args.integrationBranch || null,
        });
        return { ok: true, project };
      }

      case 'wl_fleet_mode': {
        const reqCap = args.maxConcurrentWorkers;
        const action = args.action || (args.mode !== undefined || args.activeWave !== undefined || args.waveWindow !== undefined || reqCap !== undefined || args.vpCount !== undefined || args.sonnetCount !== undefined || args.roles !== undefined || args.requireWaveVisualPolish !== undefined ? 'set' : 'get');
        if (action === 'set') {
          const fleet = state.fleet;
          if (args.mode === 'focus') {
            const targetProj = args.focusProjectId || args.projectId || fleet.focusProjectId || 'default';
            const exists = (state.projects || []).some((p) => p.id === targetProj);
            if (!exists) throw new Error(`Unknown focusProjectId: ${targetProj}`);
            fleet.mode = 'focus';
            fleet.focusProjectId = targetProj;
            fleet.vpCount = args.vpCount !== undefined ? Math.max(1, Math.min(4, Number(args.vpCount) || 2)) : 2;
            fleet.maxConcurrentWorkers = reqCap !== undefined ? Math.max(1, Math.min(8, Number(reqCap) || 6)) : 6;
          } else if (args.mode === 'split') {
            fleet.mode = 'split';
            fleet.focusProjectId = null;
            fleet.vpCount = 1;
            if (reqCap !== undefined) {
              fleet.maxConcurrentWorkers = Math.max(1, Math.min(8, Number(reqCap) || 6));
            }
          } else {
            if (args.vpCount !== undefined) fleet.vpCount = Math.max(1, Math.min(4, Number(args.vpCount) || 1));
            if (reqCap !== undefined) fleet.maxConcurrentWorkers = Math.max(1, Math.min(8, Number(reqCap) || 6));
          }
          if (args.sonnetCount !== undefined) {
            fleet.sonnetCount = Math.max(0, Math.min(2, Number(args.sonnetCount) || 0));
          }
          if (args.roles && typeof args.roles === 'object') {
            fleet.roles = {
              ...(fleet.roles || {}),
              ...(args.roles.ctoAgentId ? { ctoAgentId: String(args.roles.ctoAgentId).trim() } : {}),
              ...(args.roles.vpReviewerAgentId ? { vpReviewerAgentId: String(args.roles.vpReviewerAgentId).trim() } : {}),
              ...(args.roles.visualCriticAgentId !== undefined ? { visualCriticAgentId: args.roles.visualCriticAgentId ? String(args.roles.visualCriticAgentId).trim() : null } : {}),
              ...(Array.isArray(args.roles.reviewPriorityPatterns) ? { reviewPriorityPatterns: args.roles.reviewPriorityPatterns.map(String).filter(Boolean) } : {}),
              ...(args.roles.requireWaveVisualPolish !== undefined ? { requireWaveVisualPolish: Boolean(args.roles.requireWaveVisualPolish) } : {}),
              ...(args.roles.providers && typeof args.roles.providers === 'object' ? { providers: { ...(fleet.roles?.providers || {}), ...args.roles.providers } } : {}),
            };
          }
          if (args.requireWaveVisualPolish !== undefined) {
            fleet.roles = { ...(fleet.roles || {}), requireWaveVisualPolish: Boolean(args.requireWaveVisualPolish) };
          }
          if (args.waveWindow !== undefined) {
            fleet.waveWindow = Math.max(1, Math.min(3, Math.floor(Number(args.waveWindow) || 1)));
          }
          if (args.activeWave !== undefined) {
            const pid = args.projectId || args.focusProjectId || fleet.focusProjectId || 'default';
            if (args.activeWave === null || Number(args.activeWave) <= 0) {
              delete fleet.activeWaveByProject[pid];
            } else {
              fleet.activeWaveByProject[pid] = Math.floor(Number(args.activeWave));
            }
          }
          fleet.updatedAt = new Date().toISOString();
          fleet.updatedBy = args.updatedBy || args.agentId || 'antigravity';
          this.save(state);
        }
        const summaryProj = args.projectId || args.focusProjectId || state.fleet.focusProjectId || 'default';
        return {
          fleet: state.fleet,
          projectId: summaryProj,
          waveSummary: this.getWaveSummary(state, summaryProj),
        };
      }

      case 'wl_task_update_deps': {
        const task = (state.tasks || []).find((t) => t.id === args.taskId);
        if (!task) throw new Error(`Unknown taskId: ${args.taskId}`);
        if (task.status === 'closed') throw new Error(`Task ${task.id} is already closed; cannot edit dependsOn.`);
        const sid = task.storyId || '';
        const prev = Array.isArray(task.dependsOn) ? [...task.dependsOn] : [];
        const next = (Array.isArray(args.dependsOn) ? args.dependsOn : []).map((ref) => {
          const r = String(ref || '').trim();
          if (/^T\d+$/i.test(r) && sid) return `${sid}-${r.toUpperCase()}`;
          return r;
        }).filter(Boolean);
        task.dependsOn = [...new Set(next)];
        task.updatedAt = new Date().toISOString();
        this.save(state);
        return { ok: true, taskId: task.id, previousDependsOn: prev, dependsOn: task.dependsOn };
      }

      case 'wl_worker_control': {
        if (typeof this.onWorkerControl === 'function') {
          return this.onWorkerControl(args);
        }
        return { ok: true, action: args.action, workers: [], note: 'No worker supervisor attached in standalone MCP stdio mode.' };
      }

      default: {
        if (TODO_TOOL_NAMES.has(name)) {
          return handleTodoToolCall({ name, args, plane: this });
        }
        const deptOut = handleDepartmentTool(this, state, name, args);
        if (deptOut !== null) return deptOut;
        throw new Error(`Unknown MCP tool: ${name}`);
      }
    }
  }
}

export async function handleJsonRpcAsync(plane, msg) {
  const { id, method, params } = msg || {};
  const _asyncTools = new Set([
    'wl_web_search', 'wl_web_browse', 'wl_brain_query', 'wl_brain_supersede', 'wl_brain_link', 'wl_brain_audit',
    'wl_request_ceo_call', 'wl_mutate_diff',
    'wl_kernel_repo_register', 'wl_kernel_team_size', 'wl_kernel_team_spawn',
    'wl_kernel_deploy', 'wl_kernel_deploy_approve', 'wl_kernel_blame', 'wl_kernel_stats', 'wl_kernel_sync_rules',
  ]);
  if (method === 'tools/call' && CXO_TOOL_NAMES.has(params?.name)) {
    try {
      const out = await handleCxoToolCall({ name: params.name, args: params?.arguments || {}, plane });
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] } };
    } catch (err) {
      return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: err?.message || String(err) }] } };
    }
  }
  if (method === 'tools/call' && _asyncTools.has(params?.name)) {
    try {
      const a = params?.arguments || {};
      const _brain = plane._aiBrain || (plane._aiBrain = createAiBrain({ dataDir: plane.dataDir, mcpPlane: plane, repoDir: plane.repoDir }));
      const _meet = plane._meetBridge || (plane._meetBridge = createMeetBridge({ mcpPlane: plane }));
      let out;
      if (params.name === 'wl_web_search') out = await webSearch({ query: a.query, limit: a.limit, provider: a.provider });
      else if (params.name === 'wl_web_browse') out = await webBrowse({ url: a.url, screenshot: a.screenshot !== false, artifactsDir: plane.artifactsDir });
      else if (params.name === 'wl_brain_query') out = await _brain.queryBrain({ query: a.query, scope: a.scope, includeSuperseded: Boolean(a.includeSuperseded), topK: a.topK });
      else if (params.name === 'wl_brain_supersede') out = _brain.supersedeNode(a);
      else if (params.name === 'wl_brain_link') out = _brain.linkNodes(a);
      else if (params.name === 'wl_brain_audit') out = _brain.auditContradictions();
      else if (params.name === 'wl_request_ceo_call') out = _meet.createCallRequest(a);
      else if (params.name === 'wl_mutate_diff') {
        const st = plane.load();
        const task = a.taskId ? (st.tasks || []).find((t) => t.id === a.taskId) : null;
        if (a.taskId && !task) throw new Error(`Unknown taskId: ${a.taskId}`);
        const baseSha = a.baseSha || task?.pow?.baseSha || 'HEAD~1';
        const commitSha = a.commitSha || task?.pow?.commitSha || 'HEAD';
        const maxMutants = Math.max(1, Math.min(20, Number(a.maxMutants) || 6));
        const mutantTimeoutMs = Math.max(5000, Math.min(180_000, Number(a.mutantTimeoutMs) || 60_000));
        out = await runDiffMutationGate({
          repoDir: plane.repoDir || process.cwd(),
          baseSha,
          commitSha,
          testFiles: Array.isArray(a.testFiles) ? a.testFiles : null,
          testCommand: a.testCommand || null,
          maxMutants,
          timeoutMs: mutantTimeoutMs,
        });
        if (task) {
          const fresh = plane.load();
          const ft = (fresh.tasks || []).find((t) => t.id === task.id);
          if (ft && ft.pow) {
            ft.pow.diffAudit = { ...(ft.pow.diffAudit || { passed: true }), mutationReport: out };
            ft.updatedAt = new Date().toISOString();
            plane.save(fresh);
          }
        }
      } else if (params.name.startsWith('wl_kernel_')) {
        const _kernel = plane._kernel || (plane._kernel = new EngineeringKernel({ dataDir: join(plane.dataDir, 'kernel') }));
        if (params.name === 'wl_kernel_repo_register') out = _kernel.registerRepo(a);
        else if (params.name === 'wl_kernel_team_size') out = _kernel.sizeInitiative(a);
        else if (params.name === 'wl_kernel_team_spawn') out = _kernel.startInitiativeAndLeaseTeam(a);
        else if (params.name === 'wl_kernel_deploy') out = await _kernel.requestDeploy(a);
        else if (params.name === 'wl_kernel_deploy_approve') out = await _kernel.approveProductionDeploy(a);
        else if (params.name === 'wl_kernel_blame') out = a.repoId ? _kernel.blame(a.repoId, a.filePath) : wrklBlame(plane.repoDir || process.cwd(), a.filePath);
        else if (params.name === 'wl_kernel_stats') {
          const gitStats = a.repoId ? _kernel.stats(a.repoId, { limit: a.limit || 200 }) : wrklStats(plane.repoDir || process.cwd(), { limit: a.limit || 200 });
          const routing = _kernel.journal.recommendModel({ language: a.language || null });
          out = { ...gitStats, pool: _kernel.journal.poolStatus(_kernel.poolCapacity), modelRouting: routing };
        } else if (params.name === 'wl_kernel_sync_rules') {
          out = syncRepoRuleFiles({
            repoDir: plane.repoDir || process.cwd(),
            decisions: loadDecisions(plane.regDir),
            pitfalls: loadPitfalls(plane.regDir),
            targets: Array.isArray(a.targets) && a.targets.length ? a.targets : ['AGENTS.md', 'CLAUDE.md'],
          });
        }
      }
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] } };
    } catch (err) {
      return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: err?.message || String(err) }] } };
    }
  }
  if (false && (params?.name === 'wl_web_search' || params?.name === 'wl_web_browse')) {
    try {
      const a = params?.arguments || {};
      const out = params.name === 'wl_web_search'
        ? await webSearch({ query: a.query, limit: a.limit, provider: a.provider })
        : await webBrowse({ url: a.url, screenshot: a.screenshot !== false, artifactsDir: plane.artifactsDir });
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] } };
    } catch (err) {
      return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: err?.message || String(err) }] } };
    }
  }
  return handleJsonRpc(plane, msg);
}

export function handleJsonRpc(plane, msg) {
  const { id, method, params } = msg || {};
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'wl-mcp', version: '1.0.0' },
        instructions: [
          'wrkl MCP Control Plane — deterministic multi-agent software factory.',
          'Standard 5-step agent loop:',
          '1. Call wl_context_get(agentId) + wl_mail_inbox(agentId, ack=true) first to load repo architecture, active decisions, recurring pitfalls, and pinned Now To-Dos.',
          '2. Plan or pick work: call wl_story_create(projectId, title, why, tasks) to plan a feature, OR wl_task_next(agentId) to see reviewCandidates / nextTask.',
          '3. Claim & build: call wl_task_claim(taskId, agentId) (records ownership/branch metadata; create your local branch via git checkout -b) -> run targeted tests (never add .skip/.only/@ts-ignore) -> commit cleanly.',
          '4. Submit Proof-of-Work: call wl_task_submit_pow(taskId, agentId, commitSha, baseSha, checksSummary) with exact passing test output.',
          '5. Independent review & merge: a non-author reviewer calls wl_task_review(taskId, reviewerAgentId, verdict="ACCEPT"|"CHANGES_REQUESTED", notes). Accepted tasks are automatically merged and verified by Refinery.',
          'Memory tools: wl_decision_add (lock architectural decisions), wl_pitfall_add (record bugs/gotchas), wl_todo_add / wl_todo_list (anti-rot task & scratchpad memory).',
        ].join('\n'),
      },
    };
  }
  if (method === 'notifications/initialized') return null;
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }
  if (method === 'tools/call') {
    try {
      const out = plane.callTool(params?.name, params?.arguments || {});
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: err?.message || String(err) }] },
      };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

export function startStdioMcpServer({ dataDir, regDir, repoDir = process.cwd(), artifactsDir = null } = {}) {
  const resolvedRepo = repoDir || process.cwd();
  const repoLocalMcp = join(resolvedRepo, '.wrkl', 'data', 'mcp');
  const repoLocalReg = join(resolvedRepo, '.wrkl', 'registry');
  const effectiveDataDir = dataDir || process.env.WL_MCP_DATA_DIR || (existsSync(join(resolvedRepo, 'wrkl.config.json')) || existsSync(join(resolvedRepo, '.wrkl')) ? repoLocalMcp : join(process.env.HOME || '/tmp', '.wl', 'mcp'));
  const effectiveRegDir = regDir || process.env.WL_MCP_REG_DIR || (existsSync(repoLocalReg) ? repoLocalReg : DEFAULT_REG_DIR);
  const plane = new ControlPlane({
    dataDir: effectiveDataDir,
    regDir: effectiveRegDir,
    repoDir: resolvedRepo,
    artifactsDir: artifactsDir || join(resolvedRepo, '.wrkl', 'artifacts'),
  });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed);
      Promise.resolve(handleJsonRpcAsync(plane, req)).then((res) => {
        if (res) process.stdout.write(JSON.stringify(res) + '\n');
      }).catch((err) => {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req?.id ?? null, error: { code: -32603, message: err.message } }) + '\n');
      });
    } catch (err) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: err.message } }) + '\n');
    }
  });
  return { plane, rl };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStdioMcpServer({ repoDir: process.cwd() });
}
