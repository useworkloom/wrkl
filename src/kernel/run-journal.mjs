/**
 * wrkl v2 Kernel — Durable SQLite WAL Run Journal (zero npm dependencies).
 *
 * Restate-inspired fine-grained durable execution backed by Node 22's built-in `node:sqlite`:
 * - Every engineering initiative (`Run`), micro-step (`stepKey`), fluid team lease,
 *   per-run USD spend, Ring-1/2/3 deploy approval, and closed-loop Cost x Quality telemetry
 *   record is persisted atomically in SQLite WAL.
 * - Re-executing `journal.step(runId, stepKey, fn)` after a hard crash returns the persisted
 *   result without re-running side effects or double-spending LLM tokens.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

function uid(prefix) {
  return `${prefix}-${randomBytes(4).toString('hex')}`;
}

export class RunJournal {
  constructor(dbPath) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        cxo_id TEXT NOT NULL,
        initiative TEXT NOT NULL,
        title TEXT NOT NULL,
        size_tier TEXT NOT NULL DEFAULT 'M',
        status TEXT NOT NULL DEFAULT 'active',
        budget_cap_usd REAL DEFAULT 0,
        spent_usd REAL NOT NULL DEFAULT 0,
        repos_json TEXT NOT NULL DEFAULT '[]',
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS run_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        step_key TEXT,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        cost_usd REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(run_id, step_key)
      );

      CREATE TABLE IF NOT EXISTS team_leases (
        lease_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        model TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        leased_at TEXT NOT NULL,
        released_at TEXT
      );

      CREATE TABLE IF NOT EXISTS deploy_approvals (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        repo_id TEXT NOT NULL,
        environment TEXT NOT NULL,
        ring INTEGER NOT NULL,
        commit_sha TEXT NOT NULL,
        status TEXT NOT NULL,
        preflight_json TEXT NOT NULL DEFAULT '{}',
        requested_by TEXT NOT NULL,
        approved_by TEXT,
        output_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_telemetry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        language TEXT NOT NULL,
        model TEXT NOT NULL,
        run_id TEXT,
        task_id TEXT,
        cost_usd REAL NOT NULL DEFAULT 0,
        first_pass_accept INTEGER NOT NULL DEFAULT 1,
        mutation_kill_rate REAL,
        prod_incident INTEGER NOT NULL DEFAULT 0,
        recorded_at TEXT NOT NULL
      );
    `);
  }

  close() {
    this.db.close();
  }

  createRun({ id = uid('run'), cxoId = 'cxo-primary', initiative = 'default', title, sizeTier = 'M', budgetCapUsd = 0, repos = [], meta = {} }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO runs (id, cxo_id, initiative, title, size_tier, status, budget_cap_usd, spent_usd, repos_json, meta_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', ?, 0, ?, ?, ?, ?)
    `).run(id, cxoId, initiative, String(title || initiative), sizeTier, Number(budgetCapUsd || 0), JSON.stringify(repos), JSON.stringify(meta), now, now);
    this.appendEvent({ runId: id, stepKey: 'run:created', kind: 'run_created', actor: cxoId, payload: { title, sizeTier, budgetCapUsd, repos } });
    return this.getRun(id);
  }

  getRun(runId) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
    if (!row) return null;
    const events = this.db.prepare('SELECT * FROM run_events WHERE run_id = ? ORDER BY seq ASC').all(runId);
    const leases = this.db.prepare('SELECT * FROM team_leases WHERE run_id = ? ORDER BY leased_at ASC').all(runId);
    const deploys = this.db.prepare('SELECT * FROM deploy_approvals WHERE run_id = ? ORDER BY created_at ASC').all(runId);
    return {
      id: row.id,
      cxoId: row.cxo_id,
      initiative: row.initiative,
      title: row.title,
      sizeTier: row.size_tier,
      status: row.status,
      budgetCapUsd: row.budget_cap_usd,
      spentUsd: Math.round(row.spent_usd * 10000) / 10000,
      repos: JSON.parse(row.repos_json || '[]'),
      meta: JSON.parse(row.meta_json || '{}'),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      events: events.map((e) => ({
        seq: e.seq,
        stepKey: e.step_key,
        kind: e.kind,
        actor: e.actor,
        payload: JSON.parse(e.payload_json || '{}'),
        costUsd: e.cost_usd,
        at: e.created_at,
      })),
      leases: leases.map((l) => ({
        leaseId: l.lease_id,
        role: l.role,
        model: l.model,
        workerId: l.worker_id,
        status: l.status,
        leasedAt: l.leased_at,
        releasedAt: l.released_at,
      })),
      deploys: deploys.map((d) => ({
        id: d.id,
        repoId: d.repo_id,
        environment: d.environment,
        ring: d.ring,
        commitSha: d.commit_sha,
        status: d.status,
        preflight: JSON.parse(d.preflight_json || '{}'),
        requestedBy: d.requested_by,
        approvedBy: d.approved_by,
        output: d.output_json ? JSON.parse(d.output_json) : null,
        createdAt: d.created_at,
        updatedAt: d.updated_at,
      })),
    };
  }

  listRuns({ status = null, cxoId = null } = {}) {
    let sql = 'SELECT id FROM runs WHERE 1=1';
    const params = [];
    if (status) { sql += ' AND status = ?'; params.push(status); }
    if (cxoId) { sql += ' AND cxo_id = ?'; params.push(cxoId); }
    sql += ' ORDER BY created_at DESC LIMIT 100';
    return this.db.prepare(sql).all(...params).map((r) => this.getRun(r.id));
  }

  setRunStatus(runId, status, actor = 'kernel', note = '') {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?').run(status, now, runId);
    this.appendEvent({ runId, kind: 'run_status', actor, payload: { status, note } });
    if (['completed', 'aborted', 'failed'].includes(status)) {
      this.releaseTeam(runId, actor);
    }
    return this.getRun(runId);
  }

  appendEvent({ runId, stepKey = null, kind, actor = 'kernel', payload = {}, costUsd = 0 }) {
    const now = new Date().toISOString();
    const run = this.db.prepare('SELECT budget_cap_usd, spent_usd FROM runs WHERE id = ?').get(runId);
    if (!run) throw new Error(`Unknown runId: ${runId}`);
    const addCost = Number(costUsd || 0);
    if (run.budget_cap_usd > 0 && addCost > 0 && (run.spent_usd + addCost) > run.budget_cap_usd + 1e-9) {
      throw new Error(`Run ${runId} budget cap exceeded ($${(run.spent_usd + addCost).toFixed(4)} > $${run.budget_cap_usd.toFixed(2)}).`);
    }
    this.db.prepare(`
      INSERT INTO run_events (run_id, step_key, kind, actor, payload_json, cost_usd, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(runId, stepKey, kind, actor, JSON.stringify(payload), addCost, now);
    if (addCost > 0) {
      this.db.prepare('UPDATE runs SET spent_usd = spent_usd + ?, updated_at = ? WHERE id = ?').run(addCost, now, runId);
    }
  }

  /**
   * Durable idempotent step execution (Restate-style):
   * If `stepKey` was already completed before a crash, returns the journaled result
   * immediately without re-executing `fn` or double-charging `costUsd`.
   */
  async step(runId, stepKey, { actor = 'kernel', kind = 'step' } = {}, fn) {
    const existing = this.db.prepare('SELECT payload_json, cost_usd FROM run_events WHERE run_id = ? AND step_key = ?').get(runId, stepKey);
    if (existing) {
      return { replayed: true, value: JSON.parse(existing.payload_json || '{}'), costUsd: existing.cost_usd };
    }
    const out = await fn();
    const costUsd = typeof out?.costUsd === 'number' ? out.costUsd : 0;
    const value = out && typeof out === 'object' && 'value' in out ? out.value : out;
    this.appendEvent({ runId, stepKey, kind, actor, payload: value ?? {}, costUsd });
    return { replayed: false, value, costUsd };
  }

  leaseTeam({ runId, specs = [], poolCapacity = 12, actor = 'cxo' }) {
    const activeCount = this.db.prepare("SELECT COUNT(*) AS c FROM team_leases WHERE status = 'active'").get().c;
    if (activeCount + specs.length > poolCapacity) {
      throw new Error(`Fluid pool capacity exceeded (${activeCount} active + ${specs.length} requested > ${poolCapacity} max).`);
    }
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO team_leases (lease_id, run_id, role, model, worker_id, status, leased_at)
      VALUES (?, ?, ?, ?, ?, 'active', ?)
    `);
    const created = [];
    for (let i = 0; i < specs.length; i += 1) {
      const s = specs[i];
      const leaseId = uid('lease');
      const workerId = s.workerId || `${s.role}-${randomBytes(2).toString('hex')}`;
      stmt.run(leaseId, runId, s.role, s.model, workerId, now);
      created.push({ leaseId, runId, role: s.role, model: s.model, workerId, status: 'active', leasedAt: now });
    }
    this.appendEvent({ runId, kind: 'team_leased', actor, payload: { count: created.length, workers: created.map((c) => ({ workerId: c.workerId, role: c.role, model: c.model })) } });
    return created;
  }

  releaseTeam(runId, actor = 'kernel') {
    const now = new Date().toISOString();
    const res = this.db.prepare("UPDATE team_leases SET status = 'released', released_at = ? WHERE run_id = ? AND status = 'active'").run(now, runId);
    if (res.changes > 0) {
      this.appendEvent({ runId, kind: 'team_released', actor, payload: { released: res.changes } });
    }
    return { released: res.changes };
  }

  poolStatus(poolCapacity = 12) {
    const active = this.db.prepare("SELECT * FROM team_leases WHERE status = 'active' ORDER BY leased_at ASC").all();
    return {
      capacity: poolCapacity,
      leased: active.length,
      available: Math.max(0, poolCapacity - active.length),
      activeLeases: active.map((l) => ({
        leaseId: l.lease_id,
        runId: l.run_id,
        role: l.role,
        model: l.model,
        workerId: l.worker_id,
        leasedAt: l.leased_at,
      })),
    };
  }

  recordDeploy({ id = uid('dep'), runId, repoId, environment, ring, commitSha, status, preflight = {}, requestedBy = 'agent', approvedBy = null, output = null }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO deploy_approvals (id, run_id, repo_id, environment, ring, commit_sha, status, preflight_json, requested_by, approved_by, output_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, runId, repoId, environment, Number(ring), commitSha, status, JSON.stringify(preflight), requestedBy, approvedBy, output ? JSON.stringify(output) : null, now, now);
    this.appendEvent({ runId, kind: 'deploy_recorded', actor: requestedBy, payload: { deployId: id, repoId, environment, ring, commitSha, status } });
    return this.getDeploy(id);
  }

  getDeploy(id) {
    const d = this.db.prepare('SELECT * FROM deploy_approvals WHERE id = ?').get(id);
    if (!d) return null;
    return {
      id: d.id,
      runId: d.run_id,
      repoId: d.repo_id,
      environment: d.environment,
      ring: d.ring,
      commitSha: d.commit_sha,
      status: d.status,
      preflight: JSON.parse(d.preflight_json || '{}'),
      requestedBy: d.requested_by,
      approvedBy: d.approved_by,
      output: d.output_json ? JSON.parse(d.output_json) : null,
      createdAt: d.created_at,
      updatedAt: d.updated_at,
    };
  }

  updateDeploy(id, { status, approvedBy = undefined, output = undefined }) {
    const cur = this.getDeploy(id);
    if (!cur) throw new Error(`Unknown deployId: ${id}`);
    const now = new Date().toISOString();
    const nextApprovedBy = approvedBy !== undefined ? approvedBy : cur.approvedBy;
    const nextOutput = output !== undefined ? output : cur.output;
    this.db.prepare('UPDATE deploy_approvals SET status = ?, approved_by = ?, output_json = ?, updated_at = ? WHERE id = ?')
      .run(status, nextApprovedBy, nextOutput ? JSON.stringify(nextOutput) : null, now, id);
    this.appendEvent({ runId: cur.runId, kind: 'deploy_updated', actor: nextApprovedBy || 'kernel', payload: { deployId: id, status } });
    return this.getDeploy(id);
  }

  recordModelTelemetry({ language, model, runId = null, taskId = null, costUsd = 0, firstPassAccept = true, mutationKillRate = null, prodIncident = false }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO model_telemetry (language, model, run_id, task_id, cost_usd, first_pass_accept, mutation_kill_rate, prod_incident, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(String(language || 'unknown').toLowerCase(), model, runId, taskId, Number(costUsd || 0), firstPassAccept ? 1 : 0, mutationKillRate == null ? null : Number(mutationKillRate), prodIncident ? 1 : 0, now);
  }

  /**
   * Closed-loop Cost x Verified-Quality Model Routing recommender.
   * Ranks models empirically on YOUR real repo history by quality-adjusted cost per verified PR.
   */
  recommendModel({ language = null } = {}) {
    const rows = language
      ? this.db.prepare('SELECT * FROM model_telemetry WHERE language = ?').all(String(language).toLowerCase())
      : this.db.prepare('SELECT * FROM model_telemetry').all();
    const byModel = new Map();
    for (const r of rows) {
      if (!byModel.has(r.model)) {
        byModel.set(r.model, { model: r.model, samples: 0, totalUsd: 0, accepts: 0, killSum: 0, killCount: 0, incidents: 0 });
      }
      const b = byModel.get(r.model);
      b.samples += 1;
      b.totalUsd += r.cost_usd;
      b.accepts += r.first_pass_accept;
      if (typeof r.mutation_kill_rate === 'number') { b.killSum += r.mutation_kill_rate; b.killCount += 1; }
      b.incidents += r.prod_incident;
    }
    const ranked = [...byModel.values()].map((b) => {
      const avgCostUsd = b.samples ? Math.round((b.totalUsd / b.samples) * 10000) / 10000 : 0;
      const acceptRate = b.samples ? Math.round((b.accepts / b.samples) * 1000) / 1000 : 0;
      const avgMutationKill = b.killCount ? Math.round((b.killSum / b.killCount) * 1000) / 1000 : 1;
      const incidentPenalty = Math.max(0.2, 1 - (b.incidents / Math.max(1, b.samples)));
      const qualityScore = Math.round((acceptRate * 0.45 + avgMutationKill * 0.45 + incidentPenalty * 0.10) * 1000) / 1000;
      // Value index: higher quality per dollar wins (floor cost at $0.05 to avoid div-by-zero)
      const valueScore = Math.round((qualityScore / Math.max(0.05, avgCostUsd)) * 100) / 100;
      return {
        model: b.model,
        samples: b.samples,
        avgCostUsd,
        firstPassAcceptRate: acceptRate,
        avgMutationKillRate: b.killCount ? avgMutationKill : null,
        prodIncidents: b.incidents,
        qualityScore,
        valueScore,
      };
    }).sort((a, b) => (b.valueScore - a.valueScore) || (b.qualityScore - a.qualityScore));

    return {
      language: language || 'all',
      recommended: ranked[0] || null,
      leaderboard: ranked,
    };
  }
}
