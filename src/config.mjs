/**
 * Schema-validated configuration loader & auto-detector for wrkl.config.json.
 * Enforces ToS-clean cross-provider routing AND defines the 80/20 Core + Adapter
 * contract shared by open-source wrkl and custom enterprise overlays:
 *  - At most ONE unmodified local CLI runner per provider (claude, codex, agy, opencode).
 *  - Unlimited configured Cloud API backends as the primary parallel engine.
 *  - Pluggable Department Providers:
 *      * liveProvider:   openai-realtime (default: gpt-live-1.2) | gemini-live (gemini-live-duplex-1) | custom
 *      * designProvider: stitch (Google Stitch MCP, v1) | figma (v2) | local-html (zero-key fallback)
 *      * qaProvider:     openai (default) | gemini | local-heuristic
 *      * hooks:          verifyCommand, preRefreshCommand, referenceRefreshCommand, e2eGateCommand
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

export const ALLOWED_LOCAL_PROVIDERS = new Set(['claude', 'codex', 'agy', 'opencode']);
export const ALLOWED_CLOUD_PROVIDERS = new Set(['azure-foundry', 'openai-api', 'anthropic-api', 'gemini-api', 'openai-compatible']);
export const ALLOWED_LIVE_PROVIDERS = new Set(['azure-foundry', 'openai-realtime', 'gemini-live', 'custom']);
export const ALLOWED_DESIGN_PROVIDERS = new Set(['artboards', 'stitch', 'figma', 'penpot', 'local-html']);
export const ALLOWED_QA_PROVIDERS = new Set(['azure-foundry', 'openai', 'gemini', 'local-heuristic']);

export function detectHasFrontend(repoDir) {
  const markers = ['next.config.js', 'next.config.mjs', 'next.config.ts', 'vite.config.ts', 'vite.config.js', 'index.html', 'apps/web', 'src/App.tsx', 'src/App.jsx'];
  if (markers.some((m) => existsSync(join(repoDir, m)))) return true;
  try {
    const pkg = JSON.parse(readFileSync(join(repoDir, 'package.json'), 'utf8'));
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    return Boolean(deps.react || deps.next || deps.vue || deps.svelte || deps['@angular/core'] || deps.astro);
  } catch { return false; }
}

export function detectVerifyCommand(repoDir) {
  if (existsSync(join(repoDir, 'turbo.json'))) {
    if (existsSync(join(repoDir, 'pnpm-lock.yaml'))) {
      return 'pnpm exec turbo run typecheck --filter=...[{{preMergeSha}}] --output-logs=errors-only';
    }
    return 'npx turbo run typecheck --filter=...[{{preMergeSha}}] --output-logs=errors-only';
  }
  if (existsSync(join(repoDir, 'nx.json'))) {
    return 'npx nx affected -t typecheck --base={{preMergeSha}}';
  }
  if (existsSync(join(repoDir, 'Cargo.toml'))) return 'cargo test';
  if (existsSync(join(repoDir, 'go.mod'))) return 'go test ./...';
  if (existsSync(join(repoDir, 'pyproject.toml')) || existsSync(join(repoDir, 'pytest.ini')) || existsSync(join(repoDir, 'requirements.txt'))) return 'pytest';
  if (existsSync(join(repoDir, 'Package.swift'))) return 'swift test';
  if (existsSync(join(repoDir, 'pom.xml'))) return 'mvn test';
  if (existsSync(join(repoDir, 'build.gradle')) || existsSync(join(repoDir, 'build.gradle.kts'))) return './gradlew test';
  if (existsSync(join(repoDir, 'Gemfile'))) return 'bundle exec rspec';
  if (existsSync(join(repoDir, 'mix.exs'))) return 'mix test';
  if (existsSync(join(repoDir, 'package.json'))) {
    try {
      const pkg = JSON.parse(readFileSync(join(repoDir, 'package.json'), 'utf8'));
      if (pkg.scripts?.typecheck) return 'npm run typecheck';
      if (pkg.scripts?.test) return 'npm test';
    } catch { /* ignore */ }
  }
  return 'echo "Configure refinery.verifyCommand in wrkl.config.json"';
}

export function buildDefaultConfig(repoDir) {
  const absRepo = resolve(repoDir);
  const name = basename(absRepo) || 'workspace';
  return {
    $schema: 'https://useworkloom.com/schemas/wrkl.config.v2.json',
    project: {
      id: name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'main',
      name,
      integrationBranch: 'wrkl/integration',
    },
    studio: {
      host: '127.0.0.1',
      port: 4310,
      dataDir: '.wrkl/data',
      registryDir: '.wrkl/registry',
      worktreesDir: '.wrkl/worktrees',
      artifactsDir: '.wrkl/artifacts',
    },
    modules: (() => {
      const hasUi = detectHasFrontend(absRepo);
      return {
        deepAudits: true,
        artboards: hasUi,
        capturesQa: hasUi,
        todosAndNotes: true,
        leadTerminal: true,
        visualPolishCritic: hasUi,
        e2eGate: hasUi,
      };
    })(),
    execution: {
      mode: 'local', // 'local' (macOS/Linux laptop) | 'remote_vm' (SSH / Tailscale dedicated VM)
      remoteHost: '',
      remoteStudioUrl: '',
      maxConcurrentAgents: 4,
      fleetMode: 'focus', // 'focus' | 'parallel'
      perProjectReviewLead: true,
      maxReviewRounds: 2,
    },
    integrations: {
      webhooks: {
        slackUrl: '',
        discordUrl: '',
        customUrl: '',
        events: ['wave_complete', 'soft_cap_hit', 'watchdog_alert'],
      },
    },
    contracts: {
      productBiblePath: 'PRODUCT_BIBLE.md',
      designSystemPath: 'DESIGN.md',
      componentReferencePaths: ['packages/ui/REFERENCE.md', 'packages/blocks/REFERENCE.md'],
    },
    departments: {
      defaultLane: 'human_choice', // Human chooses full_prd_design vs fast_track per initiative
      maxSkepticCycles: 2,
      product: { enabled: true, budgetCapUsd: 25, browserCapture: true },
      design: { enabled: true, budgetCapUsd: 25, provider: 'artboards' },
      graphics: { enabled: true, budgetCapUsd: 20, svgSanitize: true },
      productQa: { enabled: true, budgetCapUsd: 25, autoFileP0P1: true, generateReleaseDocs: true },
    },
    liveProvider: {
      provider: 'openai-realtime', // Default: GPT-1.2 Live; switch to "gemini-live" (1 line) whenever desired
      azureFoundry: {
        model: 'gpt-live-1.2',
        apiVersion: '2026-07-15',
        authMode: 'entra-id',
        endpointEnv: 'AZURE_FOUNDRY_ENDPOINT',
        apiKeyEnv: 'AZURE_FOUNDRY_API_KEY',
        voice: 'verse',
      },
      openaiRealtime: {
        model: 'gpt-live-1.2',
        fallbackModel: 'gpt-realtime-2.1',
        apiKeyEnv: 'OPENAI_API_KEY',
        endpoint: 'https://api.openai.com/v1/realtime/sessions',
        voice: 'verse',
      },
      geminiLive: {
        model: 'gemini-live-duplex-1',
        apiKeyEnv: 'GEMINI_API_KEY',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/interactions',
        voice: 'Aoede',
      },
      custom: {
        endpoint: '',
        apiKeyEnv: 'WRKL_LIVE_API_KEY',
        model: '',
      },
    },
    designProvider: {
      provider: 'artboards', // Default: zero-key wrkl Artboards v1; optional BYOK: stitch, figma, penpot
      stitch: {
        endpoint: 'https://stitch.googleapis.com/mcp',
        apiKeyEnv: 'STITCH_API_KEY',
        projectIdEnv: 'STITCH_PROJECT_ID',
      },
      figma: {
        endpoint: 'https://mcp.figma.com/mcp',
        apiKeyEnv: 'FIGMA_ACCESS_TOKEN',
      },
    },
    qaProvider: {
      provider: 'openai', // Uses OpenAI multimodal today; switch to "gemini" for native Gemini video
      openaiModel: 'gpt-4.1',
      geminiModel: 'gemini-2.5-pro',
      viewports: [
        { name: 'desktop', width: 1440, height: 900 },
        { name: 'mobile', width: 390, height: 844 },
      ],
    },
    hooks: {
      preRefreshCommand: null,
      referenceRefreshCommand: null,
      e2eGateCommand: null,
    },
    refinery: {
      verifyCommand: detectVerifyCommand(absRepo),
      timeoutMinutes: 15,
      rootPackageTimeoutMinutes: 25,
      rootPackagePatterns: ['packages/contracts/', 'packages/kernel/', 'packages/ui/'],
      requireWaveVisualPolish: true,
    },
    budget: {
      softAlertUsd: 100,
      hardCapUsd: 300,
      perRunTimeoutMinutes: 20,
    },
    roles: {
      ctoAgentId: 'cto',
      vpReviewerAgentId: 'reviewer-vp',
      visualCriticAgentId: 'visual-critic',
      productLeadAgentId: 'product-lead',
      designLeadAgentId: 'design-lead',
      productQaAgentId: 'product-qa',
      reviewPriorityPatterns: ['^reviewer-', '^vp-'],
    },
    cloudBackends: [
      {
        id: 'cloud-builder-1',
        label: 'Cloud API Builder 1',
        provider: 'azure-foundry',
        cli: 'opencode',
        model: 'deepseek-v4.1-flash-1017',
        authMode: 'entra-id',
        endpointEnv: 'WRKL_AZURE_FOUNDRY_ENDPOINT',
        apiKeyEnv: 'WRKL_AZURE_FOUNDRY_API_KEY',
        enabled: false,
      },
      {
        id: 'cloud-reviewer-1',
        label: 'Cloud API Reviewer 1',
        provider: 'anthropic-api',
        cli: 'opencode',
        model: 'claude-sonnet-4-5',
        authMode: 'api-key',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        enabled: false,
      },
    ],
    localRunners: [
      { id: 'local-claude', provider: 'claude', binary: 'claude', enabled: false },
      { id: 'local-codex', provider: 'codex', binary: 'codex', enabled: false },
      { id: 'local-agy', provider: 'agy', binary: 'agy', enabled: false },
      { id: 'local-opencode', provider: 'opencode', binary: 'opencode', enabled: false },
    ],
  };
}

export function validateConfig(cfg, repoDir) {
  if (!cfg || typeof cfg !== 'object') throw new Error('wrkl.config.json must be a JSON object.');
  const seenLocalProviders = new Set();
  for (const runner of cfg.localRunners || []) {
    const prov = String(runner.provider || '').toLowerCase();
    if (!ALLOWED_LOCAL_PROVIDERS.has(prov)) {
      throw new Error(`Unsupported localRunner provider '${prov}'. Allowed: ${[...ALLOWED_LOCAL_PROVIDERS].join(', ')}`);
    }
    if (seenLocalProviders.has(prov)) {
      throw new Error(`ToS guardrail: duplicate localRunner for provider '${prov}'. wrkl allows at most ONE local CLI runner per provider; use cloudBackends for parallel scale.`);
    }
    seenLocalProviders.add(prov);
  }
  for (const cb of cfg.cloudBackends || []) {
    const prov = String(cb.provider || '').toLowerCase();
    if (!ALLOWED_CLOUD_PROVIDERS.has(prov)) {
      throw new Error(`Unsupported cloudBackend provider '${prov}'. Allowed: ${[...ALLOWED_CLOUD_PROVIDERS].join(', ')}`);
    }
    if (!cb.id || !cb.model) {
      throw new Error('Each cloudBackend entry requires id and model.');
    }
  }
  const liveProv = String(cfg.liveProvider?.provider || 'openai-realtime').toLowerCase();
  if (!ALLOWED_LIVE_PROVIDERS.has(liveProv)) {
    throw new Error(`Unsupported liveProvider '${liveProv}'. Allowed: ${[...ALLOWED_LIVE_PROVIDERS].join(', ')}`);
  }
  const designProv = String(cfg.designProvider?.provider || 'stitch').toLowerCase();
  if (!ALLOWED_DESIGN_PROVIDERS.has(designProv)) {
    throw new Error(`Unsupported designProvider '${designProv}'. Allowed: ${[...ALLOWED_DESIGN_PROVIDERS].join(', ')}`);
  }
  const qaProv = String(cfg.qaProvider?.provider || 'openai').toLowerCase();
  if (!ALLOWED_QA_PROVIDERS.has(qaProv)) {
    throw new Error(`Unsupported qaProvider '${qaProv}'. Allowed: ${[...ALLOWED_QA_PROVIDERS].join(', ')}`);
  }
  const absRepo = resolve(repoDir || process.cwd());
  const studio = cfg.studio || {};
  const defaults = buildDefaultConfig(absRepo);
  return {
    ...cfg,
    repoDir: absRepo,
    host: studio.host || '127.0.0.1',
    port: (studio.port !== undefined ? Number(studio.port) : (cfg.port !== undefined ? Number(cfg.port) : 4310)),
    dataDir: resolve(absRepo, studio.dataDir || '.wrkl/data'),
    registryDir: resolve(absRepo, studio.registryDir || '.wrkl/registry'),
    worktreesDir: resolve(absRepo, studio.worktreesDir || '.wrkl/worktrees'),
    artifactsDir: resolve(absRepo, studio.artifactsDir || '.wrkl/artifacts'),
    contracts: {
      ...defaults.contracts,
      ...(cfg.contracts || {}),
    },
    departments: {
      ...defaults.departments,
      ...(cfg.departments || {}),
      maxSkepticCycles: Math.max(1, Math.min(4, Number(cfg.departments?.maxSkepticCycles || 2))),
    },
    liveProvider: {
      ...defaults.liveProvider,
      ...(cfg.liveProvider || {}),
      provider: liveProv,
      azureFoundry: { ...defaults.liveProvider.azureFoundry, ...(cfg.liveProvider?.azureFoundry || {}) },
      openaiRealtime: { ...defaults.liveProvider.openaiRealtime, ...(cfg.liveProvider?.openaiRealtime || {}) },
      geminiLive: { ...defaults.liveProvider.geminiLive, ...(cfg.liveProvider?.geminiLive || {}) },
      custom: { ...defaults.liveProvider.custom, ...(cfg.liveProvider?.custom || {}) },
    },
    designProvider: {
      ...defaults.designProvider,
      ...(cfg.designProvider || {}),
      provider: designProv,
      stitch: { ...defaults.designProvider.stitch, ...(cfg.designProvider?.stitch || {}) },
      figma: { ...defaults.designProvider.figma, ...(cfg.designProvider?.figma || {}) },
    },
    qaProvider: {
      ...defaults.qaProvider,
      ...(cfg.qaProvider || {}),
      provider: qaProv,
    },
    hooks: {
      ...defaults.hooks,
      ...(cfg.hooks || {}),
    },
  };
}

export function loadConfig(repoDir = process.cwd(), explicitPath = null) {
  const absRepo = resolve(repoDir);
  const cfgPath = explicitPath ? resolve(explicitPath) : join(absRepo, 'wrkl.config.json');
  if (!existsSync(cfgPath)) {
    return validateConfig(buildDefaultConfig(absRepo), absRepo);
  }
  const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
  return validateConfig(raw, absRepo);
}
