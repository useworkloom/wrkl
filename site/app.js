(() => {
  'use strict';

  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  document.documentElement.classList.add('js-ready');

  /* ---------- Toast feedback ---------- */
  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2100);
  }

  function copyText(text, label = 'Copied to clipboard') {
    navigator.clipboard?.writeText(text).catch(() => {});
    showToast(label);
  }

  /* ---------- Hero load choreography (< 1.0s, never hides content if script off) ---------- */
  requestAnimationFrame(() => {
    document.querySelectorAll('.line-inner.will-rise').forEach((el) => el.classList.add('is-in'));
  });

  /* ---------- Scroll progress Fold ribbon & choreographed section reveals ---------- */
  const ribbon = document.getElementById('scroll-ribbon');
  function updateScrollRibbon() {
    if (!ribbon) return;
    const h = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    const p = Math.max(0, Math.min(1, window.scrollY / h));
    ribbon.style.transform = `scaleX(${p.toFixed(4)})`;
  }
  window.addEventListener('scroll', updateScrollRibbon, { passive: true });
  updateScrollRibbon();

  const revEls = document.querySelectorAll('.reveal, .shutter-reveal');
  if ('IntersectionObserver' in window && !reducedMotion) {
    const io = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-in');
          io.unobserve(entry.target);
        }
      });
    }, { threshold: 0.01, rootMargin: '0px 0px 12% 0px' });
    revEls.forEach((el) => io.observe(el));
    const sweepReveals = () => {
      const lim = window.innerHeight * 1.15;
      revEls.forEach((el) => {
        if (!el.classList.contains('is-in') && el.getBoundingClientRect().top <= lim) {
          el.classList.add('is-in');
          io.unobserve(el);
        }
      });
    };
    window.addEventListener('scroll', sweepReveals, { passive: true });
    sweepReveals();
  } else {
    revEls.forEach((el) => el.classList.add('is-in'));
  }

  /* ---------- Hero CLI copy ---------- */
  const heroCopyBtn = document.getElementById('hero-copy-cli');
  heroCopyBtn?.addEventListener('click', () => {
    const txt = heroCopyBtn.dataset.copy || 'npx github:useworkloom/wrkl demo';
    copyText(txt, 'Copied: npx github:useworkloom/wrkl demo');
    const st = document.getElementById('hero-copy-state');
    if (st) {
      st.textContent = 'Copied';
      setTimeout(() => { st.textContent = 'Copy'; }, 1400);
    }
  });

  /* ==========================================================================
   * 1. MONUMENTAL INTERACTIVE WORKLOOM FOLD COMMIT-FLOW CANVAS (HERO)
   * Renders the 4 diagonal 14.5° ribbons of the canonical Workloom Fold reacting
   * with spring physics to pointer movement + live animated commit packets traveling
   * down 4 parallel agent lanes into one single green wrkl/integration trunk!
   * ========================================================================== */
  const heroStage = document.getElementById('hero-canvas-stage');
  const heroCanvas = document.getElementById('hero-fold-canvas');
  const heroCountEl = document.getElementById('hero-merge-count');
  let mergedCounter = 332;

  if (heroCanvas && heroStage) {
    const ctx = heroCanvas.getContext('2d');
    let w = 600, h = 540, dpr = Math.min(2, window.devicePixelRatio || 1);
    const pointer = { x: 0.5, y: 0.5, tx: 0.5, ty: 0.5 };
    const lanes = [
      { name: 'claude-code', x0: 0.14, x1: 0.34, color: '#4450BE' },
      { name: 'codex-cli',   x0: 0.35, x1: 0.50, color: '#6E77CC' },
      { name: 'cursor-mcp',  x0: 0.54, x1: 0.68, color: '#4450BE' },
      { name: 'antigravity', x0: 0.74, x1: 0.88, color: '#6E77CC' },
    ];
    const packets = [];
    const bursts = [];

    function spawnPacket(laneIdx = Math.floor(Math.random() * 4)) {
      packets.push({
        lane: laneIdx,
        t: 0,
        speed: 0.0055 + Math.random() * 0.0035,
        sha: Math.floor(0x1000000 + Math.random() * 0xeffffff).toString(16),
      });
    }
    for (let i = 0; i < 4; i++) {
      packets.push({ lane: i, t: i * 0.24, speed: 0.0062, sha: (0x9c86f10 + i * 17).toString(16) });
    }

    function resizeHero() {
      const r = heroStage.getBoundingClientRect();
      w = Math.max(260, Math.round(r.width));
      h = Math.max(220, Math.round(r.height));
      dpr = Math.min(2, window.devicePixelRatio || 1);
      heroCanvas.width = w * dpr;
      heroCanvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    resizeHero();
    window.addEventListener('resize', resizeHero, { passive: true });

    heroStage.addEventListener('pointermove', (e) => {
      const r = heroStage.getBoundingClientRect();
      pointer.tx = (e.clientX - r.left) / r.width;
      pointer.ty = (e.clientY - r.top) / r.height;
    });
    heroStage.addEventListener('pointerleave', () => { pointer.tx = 0.5; pointer.ty = 0.5; });
    heroStage.addEventListener('click', () => {
      spawnPacket(Math.floor(Math.random() * 4));
      spawnPacket(Math.floor(Math.random() * 4));
      showToast('Dispatched 2 parallel agent commits to Refinery');
    });

    // Exact canonical Workloom Fold normalized coordinates (viewBox 1.75 8 60.5 48)
    const FOLD_POLYS = [
      { fill: '#6E77CC', pts: [[51.75, 8], [62.25, 8], [49.75, 56], [39.25, 56]], depth: 1.0 },
      { fill: '#4450BE', pts: [[26.75, 8], [37.25, 8], [49.75, 56], [39.25, 56]], depth: 0.6 },
      { fill: '#6E77CC', pts: [[26.75, 8], [37.25, 8], [24.75, 56], [14.25, 56]], depth: 0.85 },
      { fill: '#4450BE', pts: [[1.75, 8], [12.25, 8], [24.75, 56], [14.25, 56]], depth: 0.45 },
    ];

    function drawHero() {
      pointer.x += (pointer.tx - pointer.x) * 0.08;
      pointer.y += (pointer.ty - pointer.y) * 0.08;
      const dx = (pointer.x - 0.5) * 24;
      const dy = (pointer.y - 0.5) * 16;

      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#131829';
      ctx.fillRect(0, 0, w, h);

      // Subtle architectural coordinate ticks along bottom trunk
      const trunkY = h < 300 ? h * 0.74 : h * 0.80;
      ctx.fillStyle = '#1D2540';
      ctx.fillRect(0, trunkY - 2, w, 4);

      // Map canonical Fold SVG to centered hero region
      const scale = Math.min((w * 0.78) / 60.5, (h * 0.56) / 48.0);
      const ox = (w - 60.5 * scale) / 2 - 1.75 * scale;
      const oy = h * 0.14 - 8 * scale;

      for (const poly of FOLD_POLYS) {
        ctx.beginPath();
        poly.pts.forEach(([px, py], idx) => {
          const sx = ox + px * scale + dx * poly.depth;
          const sy = oy + py * scale + dy * poly.depth;
          if (idx === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        });
        ctx.closePath();
        ctx.fillStyle = poly.fill;
        ctx.fill();
      }

      // Lane labels evenly distributed so they never collide on 390px mobile
      ctx.font = w < 440 ? '600 10px "Libre Franklin", sans-serif' : '600 11px "Libre Franklin", sans-serif';
      ctx.textAlign = 'center';
      const shortNames = ['claude', 'codex', 'cursor', 'agy'];
      lanes.forEach((ln, idx) => {
        const lx = w * (0.14 + idx * 0.24) + dx * 0.35;
        const ly = Math.max(24, oy + 2 * scale);
        ctx.fillStyle = '#9AA3BC';
        ctx.fillText(w < 440 ? shortNames[idx] : ln.name, lx, ly);
      });

      // Animate commit packets folding along the 4 ribbons into green trunk
      const ribbonPaths = [
        { x0: 7, y0: 8, x1: 19.5, y1: 56 },
        { x0: 32, y0: 8, x1: 19.5, y1: 56 },
        { x0: 32, y0: 8, x1: 44.5, y1: 56 },
        { x0: 57, y0: 8, x1: 44.5, y1: 56 },
      ];

      for (let i = packets.length - 1; i >= 0; i--) {
        const p = packets[i];
        if (!reducedMotion) p.t += p.speed;
        const rp = ribbonPaths[p.lane];
        const px = ox + (rp.x0 + (rp.x1 - rp.x0) * Math.min(1, p.t)) * scale + dx * 0.7;
        const py = oy + (rp.y0 + (rp.y1 - rp.y0) * Math.min(1, p.t)) * scale + dy * 0.7;

        // Sheared commit packet parallelogram
        ctx.save();
        ctx.translate(px, py);
        ctx.fillStyle = p.t > 0.82 ? '#4EC98A' : '#F4F6FB';
        ctx.beginPath();
        ctx.moveTo(-6, -5);
        ctx.lineTo(8, -5);
        ctx.lineTo(6, 5);
        ctx.lineTo(-8, 5);
        ctx.closePath();
        ctx.fill();
        ctx.restore();

        if (p.t >= 1) {
          bursts.push({ x: px, y: trunkY, r: 4, alpha: 0.95, sha: p.sha.slice(0, 7) });
          mergedCounter++;
          if (heroCountEl) heroCountEl.textContent = `${mergedCounter} merged green`;
          packets.splice(i, 1);
          spawnPacket(p.lane);
        }
      }

      // Green trunk line + merge flash rings
      ctx.fillStyle = '#4EC98A';
      ctx.fillRect(w * 0.12, trunkY - 2, w * 0.76, 4);

      for (let i = bursts.length - 1; i >= 0; i--) {
        const b = bursts[i];
        b.r += 1.6;
        b.alpha -= 0.035;
        if (b.alpha <= 0) { bursts.splice(i, 1); continue; }
        ctx.strokeStyle = `rgba(78, 201, 138, ${b.alpha.toFixed(2)})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = `rgba(244, 246, 251, ${b.alpha.toFixed(2)})`;
        ctx.font = '600 11px "IBM Plex Mono", monospace';
        ctx.fillText(b.sha, b.x, b.y + 18);
      }

      if (!reducedMotion) requestAnimationFrame(drawHero);
    }
    drawHero();
  }

  /* ==========================================================================
   * 2. LIVE REFINERY & DIFF INTEGRITY AUDIT SIMULATOR
   * ========================================================================== */
  const REFINERY_SCENARIOS = {
    clean: {
      dot: '#4EC98A',
      title: 'Refinery · wrkl/integration @ 9c86f1c · 2-parent --no-ff merge',
      verdict: 'MERGED GREEN',
      vClass: 'verdict-pill verdict-ok',
      dag: `<svg viewBox="0 0 420 64" fill="none">
        <path d="M24 44 L396 44" stroke="#4EC98A" stroke-width="3"/>
        <path d="M110 44 C145 44 155 18 190 18 L270 18 C305 18 310 44 345 44" stroke="#6E77CC" stroke-width="3"/>
        <rect x="104" y="38" width="12" height="12" fill="#9AA3BC"/>
        <rect x="224" y="12" width="12" height="12" fill="#6E77CC"/>
        <rect x="339" y="38" width="14" height="14" fill="#4EC98A"/>
        <text x="86" y="61" fill="#9AA3BC" font-family="IBM Plex Mono" font-size="10">76d9524 master</text>
        <text x="195" y="10" fill="#6E77CC" font-family="IBM Plex Mono" font-size="10">153df45 feat/clamp</text>
        <text x="312" y="61" fill="#4EC98A" font-family="IBM Plex Mono" font-size="10">9c86f1c --no-ff</text>
      </svg>`,
      gates: [
        ['Diff Integrity Audit', '0 .skip / @ts-ignore', 'c-ok'],
        ['Independent Review', 'ACCEPT (non-author)', 'c-ok'],
        ['git merge --no-ff', '9c86f1c (2 parents)', 'c-ok'],
        ['Polyglot verifyCommand', 'npm test (6/6 pass)', 'c-ok'],
        ['Sprint-Complete Gate', 'SPRINT_READY emitted', 'c-acc'],
      ],
      log: `<span class="c-dim">$ claude mcp add --transport http wrkl http://127.0.0.1:4310/mcp</span>
<span class="c-acc">→ wl_task_submit_pow</span> { taskId: "S-f97224-T1", commitSha: "153df45", baseSha: "76d9524" }
<span class="c-ok">[PASS] diffAudit.passed = true</span> (2 files within scope, 0 forbidden shortcuts)
<span class="c-acc">→ wl_task_review</span> { reviewerAgentId: "sonnet-reviewer", verdict: "ACCEPT" }
<span class="c-acc">→ POST /api/refinery/tick</span>
  git rev-list --parents -n 1 wrkl/integration
  <span class="c-ok">9c86f1c</span> 76d9524 153df45  <span class="c-dim"># 2-parent --no-ff merge commit</span>
  verifyCommand (npm test): <span class="c-ok">PASS (6/6 in 118ms)</span>
<span class="c-ok">[OK] SPRINT_READY</span> -> Lead notified · linked To-Dos auto-closed`,
    },
    skip: {
      dot: '#E86A6A',
      title: 'Diff Integrity Audit · Blocked before review queue',
      verdict: 'REJECTED AT POW',
      vClass: 'verdict-pill verdict-err',
      dag: `<svg viewBox="0 0 420 64" fill="none">
        <path d="M24 44 L396 44" stroke="#4EC98A" stroke-width="3"/>
        <path d="M110 44 C145 44 155 18 190 18 L270 18" stroke="#E86A6A" stroke-width="3" stroke-dasharray="6 4"/>
        <rect x="104" y="38" width="12" height="12" fill="#4EC98A"/>
        <rect x="264" y="12" width="12" height="12" fill="#E86A6A"/>
        <text x="86" y="61" fill="#4EC98A" font-family="IBM Plex Mono" font-size="10">wrkl/integration untouched</text>
        <text x="200" y="10" fill="#E86A6A" font-family="IBM Plex Mono" font-size="10">b41e902 BLOCKED (.skip)</text>
      </svg>`,
      gates: [
        ['Diff Integrity Audit', 'BLOCKED: it.skip()', 'c-err'],
        ['Independent Review', 'Skipped (failed PoW)', 'c-acc'],
        ['git merge --no-ff', 'Trunk untouched', 'c-ok'],
        ['Pitfall Memory', 'Guardrail recorded', 'c-acc'],
        ['Task State', 'Returned to author', 'c-err'],
      ],
      log: `<span class="c-acc">→ wl_task_submit_pow</span> { taskId: "S-841c0a-T2", commitSha: "b41e902", baseSha: "9c86f1c" }
<span class="c-dim">  scanning git diff 9c86f1c..b41e902 for forbidden shortcuts...</span>
<span class="c-err">[BLOCKED] DIFF_INTEGRITY_REJECTED</span>
  test/auth.test.ts:+42: <span class="c-err">it.skip('retries OAuth token refresh on concurrent 401')</span>
  Rule dec-001: Never add .skip, .only, @ts-ignore, or eslint-disable to pass CI.
<span class="c-acc">→ task.status = "in_progress"</span> (returned with exact file + line number)
<span class="c-ok">[OK] Zero broken tests reached review or trunk</span>`,
    },
    fail: {
      dot: '#6E77CC',
      title: 'Refinery · Atomic preMergeSha rollback · Trunk stays 100% green',
      verdict: 'ROLLED BACK',
      vClass: 'verdict-pill verdict-fold',
      dag: `<svg viewBox="0 0 420 64" fill="none">
        <path d="M24 44 L396 44" stroke="#4EC98A" stroke-width="3"/>
        <path d="M110 44 C145 44 155 18 190 18 L270 18 C300 18 308 44 334 44" stroke="#6E77CC" stroke-width="3" stroke-dasharray="5 4"/>
        <rect x="104" y="38" width="12" height="12" fill="#4EC98A"/>
        <rect x="224" y="12" width="12" height="12" fill="#E86A6A"/>
        <rect x="330" y="38" width="12" height="12" fill="#4EC98A"/>
        <text x="80" y="61" fill="#4EC98A" font-family="IBM Plex Mono" font-size="10">preMergeSha 9c86f1c</text>
        <text x="190" y="10" fill="#E86A6A" font-family="IBM Plex Mono" font-size="10">d82c11f cargo test FAIL</text>
        <text x="292" y="61" fill="#4EC98A" font-family="IBM Plex Mono" font-size="10">reset --hard 9c86f1c</text>
      </svg>`,
      gates: [
        ['Diff Integrity Audit', 'Passed (0 shortcuts)', 'c-ok'],
        ['git merge --no-ff', 'Merged in worktree', 'c-ok'],
        ['Polyglot verifyCommand', 'cargo test FAILED', 'c-err'],
        ['Atomic git reset --hard', 'Restored preMergeSha', 'c-ok'],
        ['Auto-Distill Pitfall', 'Saved to pitfalls.json', 'c-acc'],
      ],
      log: `<span class="c-acc">→ refinery.tick()</span> merging d82c11f onto wrkl/integration (preMergeSha=9c86f1c)
  running verifyCommand: <span class="c-acc">cargo test</span>
  <span class="c-err">test ledger::tests::rejects_negative_cap ... FAILED</span>
<span class="c-acc">→ git reset --hard 9c86f1c</span>  <span class="c-ok"># atomic rollback in isolated worktree</span>
<span class="c-acc">→ autoDistillPitfall()</span> appended assertion signature to .wrkl/registry/pitfalls.json
<span class="c-acc">→ wl_mail_send</span> [VERIFY_GATE_FAIL] → builder + lead with last 20 stderr lines
<span class="c-ok">[OK] wrkl/integration remains 100% green at 9c86f1c</span>`,
    },
  };

  function setRefineryScenario(key) {
    const s = REFINERY_SCENARIOS[key];
    if (!s) return;
    document.getElementById('ref-dot').style.background = s.dot;
    document.getElementById('ref-title').textContent = s.title;
    const v = document.getElementById('ref-verdict');
    v.textContent = s.verdict;
    v.className = s.vClass;
    document.getElementById('ref-dag').innerHTML = s.dag;
    document.getElementById('ref-gates').innerHTML = s.gates.map(([k, val, cls]) =>
      `<li class="gate-row"><strong>${k}</strong><code class="${cls}">${val}</code></li>`
    ).join('');
    document.getElementById('ref-log').innerHTML = s.log;
    document.querySelectorAll('.scenario-tabs .sc-tab').forEach((b) => {
      const on = b.dataset.sc === key;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
  }
  document.querySelectorAll('.scenario-tabs .sc-tab').forEach((b) =>
    b.addEventListener('click', () => setRefineryScenario(b.dataset.sc))
  );
  setRefineryScenario('clean');

  /* ==========================================================================
   * 3. 4-STAGE FOLD TOPOLOGY SCRUBBER
   * ========================================================================== */
  const TOPO_STAGES = {
    plan: {
      desc: 'Every agent starts with one bounded wl_context_get call: architecture invariants, locked decisions, recurring pitfalls, and top 10 non-private Now To-Dos, never raw 400k-token transcripts.',
      code: `→ wl_context_get({ agentId: "claude-lead" })
  tokens: 244 · decisions: 12 · pitfalls: 4 · pinnedTodos: 3
→ wl_story_create({ projectId: "api", wave: 1, tasks: [T1, T2, T3] })`,
      metrics: [['244 tok', 'Bounded context pack'], ['100%', 'Private notes isolated'], ['3-layer', 'Decisions · Pitfalls · Baselines']],
    },
    build: {
      desc: 'Agents claim non-overlapping file path scopes in isolated git worktrees. Deacon Watchdog monitors POSIX process trees on macOS and Linux, reaping wedged tests and rotating logs outside the LLM loop.',
      code: `→ wl_task_claim({ taskId: "S-f97224-T1", agentId: "builder-1" })
  worktree: .wrkl/worktrees/worker-1 · branch: feat/clamp
  virtual-key proxy: $4.12 / $100.00 daily hard cap (97% cache hit)`,
      metrics: [['15.9m', 'Median build time'], ['97.0%', 'Prompt cache hit rate'], ['macOS+Linux', 'POSIX Watchdog']],
    },
    review: {
      desc: 'Before any reviewer sees a PR, Diff Integrity Audit scans the git diff and rejects .skip, .only, @ts-ignore, or suppressed lint rules. Independent non-author review is mandatory.',
      code: `→ wl_task_submit_pow({ commitSha: "153df45", baseSha: "76d9524", checksSummary: "6/6 pass" })
  diffAudit.passed: true (0 shortcuts, 2 files within scope)
→ wl_task_review({ reviewerAgentId: "reviewer-1", verdict: "ACCEPT" })`,
      metrics: [['3.8m', 'Median review time'], ['0 skips', 'Deterministic diff gate'], ['2-way', 'Visual Before/After PoW']],
    },
    merge: {
      desc: 'Refinery serializes --no-ff merges onto wrkl/integration, executes your repo verifyCommand (Turbo, Cargo, Go, Pytest, Swift), rolls back to preMergeSha on failure, and emits SPRINT_READY on green.',
      code: `→ POST /api/refinery/tick
  git merge --no-ff 153df45 → 9c86f1c (2 parents: master + feat/clamp)
  verifyCommand (npm test): PASS · status: SPRINT_READY`,
      metrics: [['2.7m', 'Median merge queue'], ['Atomic', 'preMergeSha rollback'], ['Polyglot', 'TS · Rust · Go · Py · Swift']],
    },
  };

  function setTopoStage(key) {
    const s = TOPO_STAGES[key];
    const descEl = document.getElementById('topo-desc');
    const codeEl = document.getElementById('topo-code');
    const metEl = document.getElementById('topo-metrics');
    if (!s || !descEl || !codeEl || !metEl) return;
    descEl.textContent = s.desc;
    codeEl.textContent = s.code;
    metEl.innerHTML = s.metrics.map(([n, l]) =>
      `<div class="metric-slab"><span><span class="fold-bullet"></span>${l}</span><strong>${n}</strong></div>`
    ).join('');
    document.querySelectorAll('.topo-tabs .sc-tab').forEach((b) =>
      b.classList.toggle('active', b.dataset.stage === key)
    );
  }
  document.querySelectorAll('.topo-tabs .sc-tab').forEach((b) =>
    b.addEventListener('click', () => setTopoStage(b.dataset.stage))
  );
  setTopoStage('plan');

  /* ==========================================================================
   * 4. REAL STUDIO V1.0 VISUAL SHOWCASE (4 Real 2x Retina Screenshots)
   * ========================================================================== */
  const STUDIO_SHOTS = {
    overview: {
      src: './assets/studio-overview.png',
      alt: 'wrkl workspace Overview showing active tasks, completion speed, and daily spend',
      title: 'Project Overview',
      desc: 'See every active batch, how fast tasks are finishing, and how much you have spent today across all your repositories.',
      points: [
        'Instant switching across 1 to 100+ local repositories',
        'Live progress bar showing Done, In Review, Active, and Queued tasks',
        'One-click jump into your lead terminal, repo audits, or running agents',
      ],
    },
    agents: {
      src: './assets/studio-agents.png',
      alt: 'wrkl Agents and Merge Queue view with live logs',
      title: 'Live Agents & Merge Queue',
      desc: 'Watch every running agent in real time, open live logs straight from any task, inspect before-and-after screenshots, and step in if someone gets stuck.',
      points: [
        'Active-first worker view with confirmation prompts on write actions',
        'Inline live logs and full-screen before/after visual diff viewer',
        'Built-in inbox for handoffs, review feedback, and escalations',
      ],
    },
    todos: {
      src: './assets/studio-todos.png',
      alt: 'wrkl Shared To-Dos and Private Notes view',
      title: 'Shared To-Dos & Private Notes',
      desc: 'Keep active priorities where every fresh agent session can see them. Linked to-dos close automatically when code merges, while your private notes stay invisible to AI.',
      points: [
        'Four simple lists: Inbox, Now, Later, and Private Notes',
        'Active priorities sync automatically into new agent sessions',
        'Open any spec or note in a clean reader with one click',
      ],
    },
    system: {
      src: './assets/studio-system.png',
      alt: 'wrkl Usage, Recovery and Budget Caps screen',
      title: 'Usage, Recovery & Budget Caps',
      desc: 'Track build and review times, automatically recover stuck test runs, switch models per role, and enforce hard daily spending limits.',
      points: [
        'Hard and soft daily spending caps enforced at the local proxy',
        'Toggle modules or change test commands without restarting',
        'One-click Chrome and Firefox capture extension download',
      ],
    },
  };

  function setStudioShot(key) {
    const s = STUDIO_SHOTS[key];
    if (!s) return;
    const img = document.getElementById('studio-main-img');
    if (img) {
      img.style.opacity = '0.35';
      setTimeout(() => {
        img.src = s.src;
        img.alt = s.alt;
        img.style.opacity = '1';
      }, 110);
    }
    document.getElementById('studio-cap-title').textContent = s.title;
    document.getElementById('studio-cap-desc').textContent = s.desc;
    document.getElementById('studio-cap-points').innerHTML = s.points.map((p) =>
      `<li><span class="fold-bullet"></span>${p}</li>`
    ).join('');
    document.querySelectorAll('.thumb-btn').forEach((b) => {
      const on = b.dataset.shot === key;
      b.classList.toggle('active', on);
      const tag = b.querySelector('.thumb-meta span:last-child');
      if (tag) tag.textContent = on ? 'Active' : 'View';
    });
  }
  document.querySelectorAll('.thumb-btn').forEach((b) =>
    b.addEventListener('click', () => setStudioShot(b.dataset.shot))
  );
  setStudioShot('overview');

  /* ==========================================================================
   * 5. POLYGLOT & MULTI-AGENT MCP CONFIGURATOR
   * ========================================================================== */
  const LANG_CONFIGS = {
    ts: `# Auto-detected package.json + turbo.json
$ npx github:useworkloom/wrkl init
Created  wrkl.config.json · .env.example · .wrkl/registry/
Updated  .gitignore (.wrkl/data/, .wrkl/worktrees/, .wrkl/artifacts/)
Verify   "pnpm exec turbo run typecheck test --filter=...[{{preMergeSha}}]"`,
    rust: `# Auto-detected Cargo.toml
$ npx github:useworkloom/wrkl init
Created  wrkl.config.json · .env.example · .wrkl/registry/
Updated  .gitignore (.wrkl/data/, .wrkl/worktrees/, .wrkl/artifacts/)
Verify   "cargo test"`,
    go: `# Auto-detected go.mod
$ npx github:useworkloom/wrkl init
Created  wrkl.config.json · .env.example · .wrkl/registry/
Updated  .gitignore (.wrkl/data/, .wrkl/worktrees/, .wrkl/artifacts/)
Verify   "go test ./..."`,
    py: `# Auto-detected pyproject.toml
$ npx github:useworkloom/wrkl init
Created  wrkl.config.json · .env.example · .wrkl/registry/
Updated  .gitignore (.wrkl/data/, .wrkl/worktrees/, .wrkl/artifacts/)
Verify   "pytest"`,
    java: `# Auto-detected pom.xml / build.gradle
$ npx github:useworkloom/wrkl init
Created  wrkl.config.json · .env.example · .wrkl/registry/
Updated  .gitignore (.wrkl/data/, .wrkl/worktrees/, .wrkl/artifacts/)
Verify   "./gradlew test"  # or "mvn -q test"`,
    swift: `# Auto-detected Package.swift
$ npx github:useworkloom/wrkl init
Created  wrkl.config.json · .env.example · .wrkl/registry/
Updated  .gitignore (.wrkl/data/, .wrkl/worktrees/, .wrkl/artifacts/)
Verify   "swift test"`,
    ruby: `# Auto-detected Gemfile
$ npx github:useworkloom/wrkl init
Created  wrkl.config.json · .env.example · .wrkl/registry/
Updated  .gitignore (.wrkl/data/, .wrkl/worktrees/, .wrkl/artifacts/)
Verify   "bundle exec rspec"`,
  };

  const CLIENT_CONFIGS = {
    claude: `# Live Studio + HTTP MCP (recommended)
claude mcp add --transport http wrkl http://127.0.0.1:4310/mcp

# Or standalone stdio MCP (shares .wrkl/data/mcp with wrkl up)
claude mcp add wrkl -- npx -y github:useworkloom/wrkl mcp --dir .`,
    codex: `# ~/.codex/config.toml
[mcp_servers.wrkl]
url = "http://127.0.0.1:4310/mcp"`,
    cursor: `// .cursor/mcp.json
{
  "mcpServers": {
    "wrkl": { "url": "http://127.0.0.1:4310/mcp" }
  }
}`,
    agy: `# Antigravity CLI (stdio or HTTP)
agy mcp add wrkl -- npx -y github:useworkloom/wrkl mcp --dir .
# Or live HTTP:
agy mcp add wrkl http://127.0.0.1:4310/mcp`,
    windsurf: `// ~/.codeium/windsurf/mcp_config.json
{
  "mcpServers": {
    "wrkl": { "serverUrl": "http://127.0.0.1:4310/mcp" }
  }
}
// Or stdio: { "wrkl": { "command": "npx", "args": ["-y", "github:useworkloom/wrkl", "mcp", "--dir", "."] } }`,
    zed: `// Zed settings.json
{
  "context_servers": {
    "wrkl": { "url": "http://127.0.0.1:4310/mcp" }
  }
}
// Or stdio: { "wrkl": { "command": { "path": "npx", "args": ["-y", "github:useworkloom/wrkl", "mcp", "--dir", "."] } } }`,
    opencode: `// opencode.json
{
  "mcp": {
    "wrkl": { "type": "remote", "url": "http://127.0.0.1:4310/mcp" }
  }
}`,
  };

  let curLang = 'ts', curClient = 'claude';
  function setLang(k) {
    curLang = k;
    document.getElementById('lang-code').textContent = LANG_CONFIGS[k];
    document.querySelectorAll('#lang-chips .chip-btn').forEach((b) => b.classList.toggle('active', b.dataset.lang === k));
  }
  function setClient(k) {
    curClient = k;
    document.getElementById('client-code').textContent = CLIENT_CONFIGS[k];
    document.querySelectorAll('#client-chips .chip-btn').forEach((b) => b.classList.toggle('active', b.dataset.client === k));
  }
  document.querySelectorAll('#lang-chips .chip-btn').forEach((b) => b.addEventListener('click', () => setLang(b.dataset.lang)));
  document.querySelectorAll('#client-chips .chip-btn').forEach((b) => b.addEventListener('click', () => setClient(b.dataset.client)));
  document.getElementById('copy-lang')?.addEventListener('click', () => copyText(LANG_CONFIGS[curLang], 'Copied stack init snippet'));
  document.getElementById('copy-client')?.addEventListener('click', () => copyText(CLIENT_CONFIGS[curClient], 'Copied MCP client config'));
  setLang('ts');
  setClient('claude');

  /* ==========================================================================
   * 6. AUDITED 10-ACTIVE-DAY VELOCITY CHART (321 Refinery + 11 fast-merged = 332)
   * ========================================================================== */
  const DAILY_PRS = [
    { day: 'D1', prs: 20, note: '20 merges · MCP + Registry' },
    { day: 'D2', prs: 17, note: '17 merges · Refinery queue' },
    { day: 'D3', prs: 40, note: '40 merges · Diff Integrity Audit' },
    { day: 'D4', prs: 45, note: '45 merges · Parallel worktrees' },
    { day: 'D5', prs: 56, note: '56 merges · Peak daily throughput', peak: true },
    { day: 'D6', prs: 8,  note: '8 merges · E2E pilot hardening' },
    { day: 'D7', prs: 47, note: '47 merges · Parallel waves' },
    { day: 'D8', prs: 50, note: '50 merges · API proxy cutover' },
    { day: 'D9', prs: 10, note: '10 merges · Studio v5 upgrade' },
    { day: 'D10', prs: 28, note: '28 merges · v1.0 OSS release' },
  ];
  const velChart = document.getElementById('vel-chart');
  const velReadout = document.getElementById('vel-readout');
  if (velChart) {
    velChart.style.gridTemplateColumns = `repeat(${DAILY_PRS.length}, 1fr)`;
    const maxPr = 56;
    velChart.innerHTML = DAILY_PRS.map((d, idx) => {
      const pct = Math.max(12, Math.round((d.prs / maxPr) * 100));
      return `<div class="day-col ${d.peak ? 'peak active' : ''}" data-idx="${idx}" tabindex="0">
        <div class="day-bar" style="height:${pct}%"></div>
        <span class="day-lbl">${d.day}</span>
      </div>`;
    }).join('');
    velChart.querySelectorAll('.day-col').forEach((col) => {
      const show = () => {
        const d = DAILY_PRS[Number(col.dataset.idx)];
        velChart.querySelectorAll('.day-col').forEach((c) => c.classList.remove('active'));
        col.classList.add('active');
        if (velReadout) velReadout.textContent = `${d.day} · ${d.note}`;
      };
      col.addEventListener('mouseenter', show);
      col.addEventListener('focus', show);
      col.addEventListener('click', show);
    });
  }

  /* ==========================================================================
   * 6B. UNIT ECONOMICS & LATEST-GEN MODEL ROUTING SIMULATOR
   * ========================================================================== */
  const ECON_PROFILES = {
    flagship: {
      name: 'GPT-6.3 Astra · Claude Opus 5.5 · Gemini 4 Neon',
      price: '$6.12 / PR',
      summary: 'Measured across 63 API-metered PRs ($385.87 total across 8,505 requests at 97.4% cache hit). Best for hard architecture changes and multi-package migrations.',
      rows: [
        ['Lead / Architect', 'GPT-6.3 Astra · Claude Opus 5.5 · Gemini 4 Neon', '$0.16 / req', '~$3.60'],
        ['Parallel Builders', 'GPT-6.2 Sol · Claude Sonnet 5.5 · Gemini 4 Helium', '$0.03 / req', '~$2.45'],
        ['First-Pass Review', 'DeepSeek v4.1 Flash · Kimi K3.1 Pro', '$0.005 / req', '~$0.07'],
      ],
    },
    balanced: {
      name: 'GPT-6.2 Sol · Claude Sonnet 5.5 · Gemini 4 Helium',
      price: '$2.40 / PR',
      summary: 'Sends 85% of feature, API, UI, and test tasks to balanced models (98% cache hit, 5x cheaper per request than flagship), keeping flagship models only for hard escalations.',
      rows: [
        ['Parallel Builders', 'GPT-6.2 Sol · Claude Sonnet 5.5 · Gemini 4 Helium', '$0.03 / req', '~$2.05'],
        ['Hard Escalations', 'GPT-6.3 Astra · Claude Opus 5.5 · Gemini 4 Neon', '$0.16 / req', '~$0.28'],
        ['First-Pass Review', 'DeepSeek v4.1 Flash', '$0.005 / req', '~$0.07'],
      ],
    },
    economy: {
      name: 'DeepSeek v4.1 Flash · Kimi K3.1 Pro · GPT-6.2 Sol',
      price: '$0.65 / PR',
      summary: 'High-volume bug fixes, test coverage waves, and focused tasks routed through fast models behind hard daily dollar caps.',
      rows: [
        ['Focused Builders', 'Kimi K3.1 Pro · DeepSeek v4.1 Flash', '$0.008 / req', '~$0.52'],
        ['First-Pass Review', 'DeepSeek v4.1 Flash', '$0.005 / req', '~$0.05'],
        ['Merge & Checks', 'Local Git + test runner', '$0.00 / req', '$0.00'],
      ],
    },
  };
  function setEcon(key) {
    const p = ECON_PROFILES[key];
    if (!p) return;
    const nameEl = document.getElementById('econ-profile-name');
    const priceEl = document.getElementById('econ-price');
    const sumEl = document.getElementById('econ-summary');
    const tbody = document.getElementById('econ-tbody');
    if (nameEl) nameEl.textContent = p.name;
    if (priceEl) priceEl.textContent = p.price;
    if (sumEl) sumEl.textContent = p.summary;
    if (tbody) {
      tbody.innerHTML = p.rows.map(([role, tier, rate, share]) =>
        `<tr><td><strong>${role}</strong></td><td>${tier}</td><td>${rate}</td><td class="num">${share}</td></tr>`
      ).join('');
    }
    document.querySelectorAll('[data-econ]').forEach((b) => b.classList.toggle('active', b.dataset.econ === key));
  }
  document.querySelectorAll('[data-econ]').forEach((b) => b.addEventListener('click', () => setEcon(b.dataset.econ)));
  setEcon('flagship');

  /* ==========================================================================
   * 7. ULTRA-INTERACTIVE MECHANICAL SPLIT-FLAP DEPARTURE FOOTER (OPTION 1)
   * Supports 4 live boards, per-row click cascade scramble, per-tile click flip,
   * live custom message dispatch, and monumental wrkl wordmark cascade!
   * ========================================================================== */
  const SOLARI_GLYPHS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/.$- ';
  const SOLARI_BOARDS = {
    factory: [
      ['AGENTS',   'CLAUDE · CODEX · CURSOR', 'CONNECTED'],
      ['REVIEW',   'SEPARATE AGENT PER PR',   'NO .SKIP'],
      ['QUEUE',    'AUTO ROLLBACK ON RED',    'GREEN MAIN'],
      ['RUNTIME',  'NODE 22 · ZERO DEPS',     'MIT LOCAL'],
    ],
    models: [
      ['FLAGSHIP', '6.3 ASTRA · OPUS 5.5',    '$6.12 / PR'],
      ['FRONTIER', 'GEMINI 4 NEON · HELIUM',  '97.4% CACHE'],
      ['BALANCED', '6.2 SOL · SONNET 5.5',    '$2.40 / PR'],
      ['ECONOMY',  'DEEPSEEK V4.1 FLASH',     '$0.65 / PR'],
    ],
    workflow: [
      ['STEP 1',   'AUDIT REPO READ-ONLY',    'REAL CODE'],
      ['STEP 2',   'PREVIEW UI ARTBOARDS',    'APPROVED'],
      ['STEP 3',   'PARALLEL CODE + REVIEW',  'ONE QUEUE'],
      ['SLEEP',    'ZERO-TOKEN WAKEUPS',      'TMUX READY'],
    ],
    cli: [
      ['DEMO',     'NPX GITHUB:USEWORKLOOM/WRKL', 'ZERO KEYS'],
      ['INIT',     'WRKL INIT (7 STACKS)',    'AUTO DETECT'],
      ['START',    'WRKL UP ON :4310',        'LOCALHOST'],
      ['CONNECT',  'HTTP /MCP + STDIO',       'ANY AGENT'],
    ],
  };

  const flapBoard = document.getElementById('flap-board');
  let activeBoardKey = 'factory';
  let customRowText = null;

  function flipTileTo(tile, targetChar, delayMs = 0, cycles = 3) {
    const finalCh = targetChar === ' ' ? '\u00A0' : targetChar;
    if (reducedMotion) { tile.textContent = finalCh; return; }
    setTimeout(() => {
      let step = 0;
      const run = () => {
        tile.classList.add('flip');
        setTimeout(() => {
          if (step < cycles) {
            tile.textContent = SOLARI_GLYPHS[Math.floor(Math.random() * (SOLARI_GLYPHS.length - 1))];
            tile.classList.remove('flip');
            step++;
            setTimeout(run, 48);
          } else {
            tile.textContent = finalCh;
            tile.classList.remove('flip');
          }
        }, 55);
      };
      run();
    }, delayMs);
  }

  function renderSolariBoard(key, animate = true) {
    if (!flapBoard) return;
    activeBoardKey = key;
    const rows = SOLARI_BOARDS[key].map((r) => [...r]);
    if (customRowText) rows[0] = ['DISPATCH', customRowText, 'LIVE'];
    const maxCols = window.innerWidth < 680 ? 15 : 24;

    flapBoard.innerHTML = rows.map(([label, text, right], rIdx) => {
      const padded = text.toUpperCase().padEnd(maxCols, ' ').slice(0, maxCols);
      const cells = padded.split('').map((ch, cIdx) =>
        `<span class="flap-char" data-row="${rIdx}" data-col="${cIdx}" data-target="${ch === '"' ? '' : ch}">${animate ? ' ' : (ch === ' ' ? '&nbsp;' : ch)}</span>`
      ).join('');
      return `<div class="flap-row" data-row="${rIdx}">
        <div class="flap-field">${label}</div>
        <div class="flap-cells">${cells}</div>
        <div class="flap-right">${right}</div>
      </div>`;
    }).join('');

    if (animate) {
      flapBoard.querySelectorAll('.flap-char').forEach((tile) => {
        const r = Number(tile.dataset.row);
        const c = Number(tile.dataset.col);
        flipTileTo(tile, tile.dataset.target || ' ', r * 55 + c * 18, 2);
      });
    }

    flapBoard.querySelectorAll('.flap-char').forEach((tile) => {
      tile.addEventListener('click', (e) => {
        e.stopPropagation();
        const cur = tile.textContent.trim() || 'A';
        const nextIdx = (SOLARI_GLYPHS.indexOf(cur) + 1) % (SOLARI_GLYPHS.length - 1);
        flipTileTo(tile, SOLARI_GLYPHS[nextIdx], 0, 2);
      });
    });

    flapBoard.querySelectorAll('.flap-row').forEach((rowEl) => {
      rowEl.addEventListener('click', () => {
        rowEl.querySelectorAll('.flap-char').forEach((tile, idx) => {
          flipTileTo(tile, tile.dataset.target || ' ', idx * 16, 3);
        });
      });
    });

    document.querySelectorAll('[data-board]').forEach((b) =>
      b.classList.toggle('active', b.dataset.board === key)
    );
  }

  document.querySelectorAll('[data-board]').forEach((b) =>
    b.addEventListener('click', () => { customRowText = null; renderSolariBoard(b.dataset.board, true); })
  );
  document.getElementById('solari-shuffle')?.addEventListener('click', () => {
    const keys = Object.keys(SOLARI_BOARDS);
    const next = keys[(keys.indexOf(activeBoardKey) + 1) % keys.length];
    customRowText = null;
    renderSolariBoard(next, true);
  });
  document.getElementById('solari-wordmark')?.addEventListener('click', () => {
    renderSolariBoard(activeBoardKey, true);
  });
  document.getElementById('solari-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = document.getElementById('solari-input');
    const txt = String(inp?.value || '').trim().toUpperCase().replace(/[^A-Z0-9 /.$-]/g, '');
    if (!txt) return;
    customRowText = txt;
    renderSolariBoard(activeBoardKey, true);
    if (inp) inp.value = '';
    showToast(`Dispatched "${txt}" to board`);
  });
  renderSolariBoard('factory', false);

  const btnXray = document.getElementById('btn-xray');
  function toggleXray() {
    const on = document.documentElement.classList.toggle('xray');
    btnXray?.classList.toggle('active', on);
    showToast(on ? 'X-Ray Wireframe ON (Alt+X)' : 'X-Ray Wireframe OFF');
  }
  btnXray?.addEventListener('click', toggleXray);

  function fireFooterBurst() {
    renderSolariBoard(activeBoardKey, true);
  }

  /* ==========================================================================
   * 10. INSTANT ⌘K COMMAND PALETTE + GLOBAL SHORTCUTS (Alt+X, Konami Code)
   * ========================================================================== */
  const cmdkBackdrop = document.getElementById('cmdk-backdrop');
  const cmdkInput = document.getElementById('cmdk-input');
  const cmdkList = document.getElementById('cmdk-list');
  const ACTIONS = [
    { label: 'Open Documentation (/docs.html)', hint: 'Docs', run: () => { window.location.href = './docs.html'; } },
    { label: 'Copy: npx github:useworkloom/wrkl demo', hint: 'CLI', run: () => copyText('npx github:useworkloom/wrkl demo', 'Copied demo command') },
    { label: 'Copy: claude mcp add --transport http wrkl ...', hint: 'MCP', run: () => copyText('claude mcp add --transport http wrkl http://127.0.0.1:4310/mcp', 'Copied Claude Code MCP command') },
    { label: 'Jump to Problems & Solutions', hint: '#story', run: () => document.getElementById('story')?.scrollIntoView() },
    { label: 'Jump to How wrkl Works (3 Steps)', hint: '#workflow', run: () => document.getElementById('workflow')?.scrollIntoView() },
    { label: 'Jump to Merge Queue Demo', hint: '#refinery', run: () => document.getElementById('refinery')?.scrollIntoView() },
    { label: 'Jump to Local Studio & Navigation Guide', hint: '#studio', run: () => document.getElementById('studio')?.scrollIntoView() },
    { label: 'Jump to Chrome & Firefox Capture Extension', hint: '#extension', run: () => document.getElementById('extension')?.scrollIntoView() },
    { label: 'Download Chrome Extension (.zip)', hint: 'v1.0.0', run: () => { window.location.href = 'https://github.com/useworkloom/wrkl/releases/download/v1.0.0/wrkl-capture-chrome-v1.0.0.zip'; } },
    { label: 'Jump to 11-Day Benchmark', hint: '#benchmarks', run: () => document.getElementById('benchmarks')?.scrollIntoView() },
    { label: 'Jump to Cost Per PR', hint: '#economics', run: () => document.getElementById('economics')?.scrollIntoView() },
    { label: 'Flip Split-Flap Departure Board', hint: 'Footer', run: () => { document.getElementById('terminal-footer')?.scrollIntoView(); setTimeout(() => renderSolariBoard(activeBoardKey, true), 250); } },
    { label: 'Toggle X-Ray Wireframe Mode', hint: 'Alt+X', run: toggleXray },
    { label: 'Open github.com/useworkloom/wrkl', hint: 'GitHub', run: () => window.open('https://github.com/useworkloom/wrkl', '_blank', 'noopener') },
    { label: 'Visit Workloom (useworkloom.com)', hint: 'Workloom', run: () => window.open('https://useworkloom.com', '_blank', 'noopener') },
  ];
  let cmdkSel = 0;

  function renderCmdk(q = '') {
    const query = q.trim().toLowerCase();
    const list = ACTIONS.filter((a) => !query || a.label.toLowerCase().includes(query) || a.hint.toLowerCase().includes(query));
    cmdkSel = Math.max(0, Math.min(cmdkSel, list.length - 1));
    cmdkList.innerHTML = list.map((a, idx) =>
      `<li><button type="button" class="cmdk-item ${idx === cmdkSel ? 'selected' : ''}" data-idx="${idx}"><span>${a.label}</span><span class="k">${a.hint}</span></button></li>`
    ).join('');
    cmdkList.querySelectorAll('.cmdk-item').forEach((btn, idx) => {
      btn.addEventListener('click', () => { closeCmdk(); list[idx].run(); });
    });
    cmdkList._filtered = list;
  }

  function openCmdk() {
    cmdkBackdrop?.classList.add('open');
    cmdkSel = 0;
    if (cmdkInput) { cmdkInput.value = ''; cmdkInput.focus(); }
    renderCmdk('');
  }
  function closeCmdk() { cmdkBackdrop?.classList.remove('open'); }

  document.getElementById('open-cmdk')?.addEventListener('click', openCmdk);
  document.getElementById('btn-footer-cmdk')?.addEventListener('click', openCmdk);
  cmdkBackdrop?.addEventListener('click', (e) => { if (e.target === cmdkBackdrop) closeCmdk(); });
  cmdkInput?.addEventListener('input', () => { cmdkSel = 0; renderCmdk(cmdkInput.value); });
  cmdkInput?.addEventListener('keydown', (e) => {
    const list = cmdkList._filtered || [];
    if (e.key === 'ArrowDown') { e.preventDefault(); cmdkSel = (cmdkSel + 1) % Math.max(1, list.length); renderCmdk(cmdkInput.value); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); cmdkSel = (cmdkSel - 1 + Math.max(1, list.length)) % Math.max(1, list.length); renderCmdk(cmdkInput.value); }
    else if (e.key === 'Enter' && list[cmdkSel]) { e.preventDefault(); closeCmdk(); list[cmdkSel].run(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeCmdk(); }
  });

  // Global keyboard shortcuts: Cmd/Ctrl+K, Alt+X, and Konami Code!
  const KONAMI = ['ArrowUp','ArrowUp','ArrowDown','ArrowDown','ArrowLeft','ArrowRight','ArrowLeft','ArrowRight','b','a'];
  let konamiPos = 0;
  window.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (cmdkBackdrop?.classList.contains('open')) closeCmdk();
      else openCmdk();
      return;
    }
    if (e.altKey && e.key.toLowerCase() === 'x') {
      e.preventDefault();
      toggleXray();
      return;
    }
    if (e.key === 'Escape' && cmdkBackdrop?.classList.contains('open')) {
      closeCmdk();
      return;
    }
    if (e.key === KONAMI[konamiPos] || e.key.toLowerCase() === KONAMI[konamiPos]) {
      konamiPos++;
      if (konamiPos === KONAMI.length) {
        konamiPos = 0;
        fireFooterBurst(36);
        showToast('KONAMI UNLOCKED: 36 green --no-ff sparks fired!');
      }
    } else {
      konamiPos = 0;
    }
  });
})();
