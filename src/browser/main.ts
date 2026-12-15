import {
  analyzeRepository,
  computeArchitectureHealth,
  computeBlastRadius,
  exportMermaidDiagram,
  renderArchitectureSvg,
} from '../core/index.js';
import type {
  BlastRadiusReport,
  LanguageId,
  ModuleNode,
  RepoXrayReport,
  SvgThemeMode,
} from '../core/types.js';
import {
  DEMO_COMMITS,
  DEMO_FILES,
  DEMO_REPO_NAME,
  fetchGitHubRepoSnapshot,
} from './github_client.js';
import {
  GraphViewportController,
  type ExplorerViewMode,
  type ViewFilterState,
} from './renderer.js';

const ALL_LANGUAGES: LanguageId[] = ['typescript', 'javascript', 'python', 'rust', 'go'];
const LANG_DISPLAY: Record<LanguageId, string> = {
  typescript: 'TS',
  javascript: 'JS',
  python: 'Python',
  rust: 'Rust',
  go: 'Go',
};

const THEME_STORAGE_KEY = 'repoxray:theme';

const PRESET_SOURCES: Record<string, { label: string; url: string; githubRepo: string }> = {
  hono: { label: 'honojs/hono', url: './assets/presets/hono.json', githubRepo: 'honojs/hono' },
  flask: { label: 'pallets/flask', url: './assets/presets/flask.json', githubRepo: 'pallets/flask' },
  ripgrep: { label: 'BurntSushi/ripgrep', url: './assets/presets/ripgrep.json', githubRepo: 'BurntSushi/ripgrep' },
  gin: { label: 'gin-gonic/gin', url: './assets/presets/gin.json', githubRepo: 'gin-gonic/gin' },
  repoxray: { label: 'EmbrainTech/repoxray', url: './assets/presets/repoxray.json', githubRepo: 'EmbrainTech/repoxray' },
};

export function parseQueryRepoParam(search: string): string | null {
  try {
    const params = new URLSearchParams(search);
    const repo = params.get('repo') || params.get('url');
    return repo && repo.trim() ? repo.trim() : null;
  } catch {
    return null;
  }
}

export function parseQueryPresetParam(search: string): string | null {
  try {
    const params = new URLSearchParams(search);
    const preset = params.get('preset');
    return preset && preset.trim() ? preset.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

export function parseUploadedReportJson(rawText: string): RepoXrayReport {
  const parsed = JSON.parse(rawText) as Partial<RepoXrayReport>;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray(parsed.nodes) ||
    !Array.isArray(parsed.edges) ||
    !parsed.summary
  ) {
    throw new Error('Invalid repoxray.json file: missing summary, nodes, or edges.');
  }

  const cycles = Array.isArray(parsed.cycles) ? parsed.cycles : [];
  const typeOnlyCycles = Array.isArray(parsed.typeOnlyCycles) ? parsed.typeOnlyCycles : [];
  const ruleViolations = Array.isArray(parsed.ruleViolations) ? parsed.ruleViolations : [];
  const hotspots = parsed.hotspots || {
    totalCommitsAnalyzed: 0,
    historyStatus: 'unavailable' as const,
    hotspots: [],
    coChanges: [],
    busFactorWarnings: [],
  };
  const health =
    parsed.health ??
    computeArchitectureHealth({
      nodes: parsed.nodes,
      edges: parsed.edges,
      cycles,
      hotspots,
      ruleViolations,
    });

  const typeOnlyEdges = parsed.edges.filter((e) => e.isTypeOnly).length;
  const runtimeEdges = parsed.edges.length - typeOnlyEdges;

  return {
    schemaVersion: '1.0.0',
    repoName: parsed.repoName || 'uploaded-repo',
    generatedAt: parsed.generatedAt || new Date().toISOString(),
    truncated: Boolean(parsed.truncated),
    summary: {
      ...parsed.summary,
      runtimeEdges: parsed.summary.runtimeEdges ?? runtimeEdges,
      typeOnlyEdges: parsed.summary.typeOnlyEdges ?? typeOnlyEdges,
      typeOnlyCycleCount: parsed.summary.typeOnlyCycleCount ?? typeOnlyCycles.length,
      orphanCount: parsed.summary.orphanCount ?? health.orphanCount,
      healthScore: parsed.summary.healthScore ?? health.score,
      healthGrade: parsed.summary.healthGrade ?? health.grade,
      ruleViolationCount: parsed.summary.ruleViolationCount ?? ruleViolations.length,
    },
    health,
    nodes: parsed.nodes,
    edges: parsed.edges,
    cycles,
    typeOnlyCycles,
    ruleViolations,
    hotspots,
    externalDependencies: parsed.externalDependencies || {},
  };
}

export function deduplicateBlastItems(blast: BlastRadiusReport): {
  direct: string[];
  transitive: Array<{ path: string; distance: number }>;
} {
  const directSet = new Set(blast.directDependents);
  const seen = new Set<string>(directSet);
  const transitive: Array<{ path: string; distance: number }> = [];
  for (const t of blast.transitiveDependents) {
    if (t.distance < 2 || seen.has(t.path)) continue;
    seen.add(t.path);
    transitive.push({ path: t.path, distance: t.distance });
  }
  return {
    direct: Array.from(directSet),
    transitive,
  };
}

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`Missing required DOM element #${id}`);
  }
  return node as T;
}

function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function sanitizeFileSlug(repoName: string): string {
  return repoName.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'repoxray';
}

function buildGitHubFileUrl(repoName: string, filePath: string): string | null {
  const clean = repoName.trim();
  const atIdx = clean.indexOf('@');
  const slug = atIdx >= 0 ? clean.slice(0, atIdx) : clean;
  const branch = atIdx >= 0 ? clean.slice(atIdx + 1) : 'HEAD';
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(slug)) return null;
  if (slug === DEMO_REPO_NAME) return null;
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${slug}/blob/${encodeURIComponent(branch)}/${encodedPath}`;
}

export function formatHealthKpiDisplay(
  report: RepoXrayReport,
  failedFiles = 0,
): { text: string; tone: 'ok' | 'warn' | 'alert'; incomplete: boolean } {
  if (failedFiles > 0) {
    return { text: 'Incomplete', tone: 'warn', incomplete: true };
  }
  const grade = report.summary.healthGrade;
  const score = report.summary.healthScore;
  const tone =
    grade === 'A+' || grade === 'A' || grade === 'A-'
      ? 'ok'
      : grade === 'B+' || grade === 'B' || grade === 'C'
        ? 'warn'
        : 'alert';
  return { text: `${grade} · ${score}`, tone, incomplete: false };
}

class RepoXrayApp {
  private report: RepoXrayReport | null = null;
  private activePresetKey: string | null = 'demo';
  private downloadFailureCount = 0;
  private filterState: ViewFilterState = {
    viewMode: 'files',
    cyclesOnly: false,
    showHotspots: true,
    languages: new Set<LanguageId>(),
    searchQuery: '',
    selectedPaths: [],
    focusedCluster: null,
  };
  private currentTheme: 'system' | 'light' | 'dark' = 'system';
  private readonly viewport: GraphViewportController;

  private readonly repoForm = el<HTMLFormElement>('repo-form');
  private readonly repoInput = el<HTMLInputElement>('repo-input');
  private readonly patToggleBtn = el<HTMLButtonElement>('pat-toggle-btn');
  private readonly patDrawer = el<HTMLDivElement>('pat-drawer');
  private readonly patInput = el<HTMLInputElement>('pat-input');
  private readonly patClearBtn = el<HTMLButtonElement>('pat-clear-btn');
  private readonly analyzeBtn = el<HTMLButtonElement>('analyze-btn');
  private readonly demoBtn = el<HTMLButtonElement>('demo-btn');
  private readonly uploadInput = el<HTMLInputElement>('upload-json-input');
  private readonly exportSvgBtn = el<HTMLButtonElement>('export-svg-btn');
  private readonly exportJsonBtn = el<HTMLButtonElement>('export-json-btn');
  private readonly copyMdBtn = el<HTMLButtonElement>('copy-md-btn');
  private readonly copySvgBtn = el<HTMLButtonElement>('copy-svg-btn');
  private readonly copyMermaidBtn = el<HTMLButtonElement>('copy-mermaid-btn');
  private readonly copyShareBtn = el<HTMLButtonElement>('copy-share-btn');
  private readonly themeSelect = el<HTMLSelectElement>('theme-select');
  private readonly presetBar = el<HTMLDivElement>('preset-bar');

  private readonly statusText = el<HTMLDivElement>('status-text');
  private readonly truncatedBanner = el<HTMLDivElement>('truncated-banner');
  private readonly kpiRepo = el<HTMLSpanElement>('kpi-repo');
  private readonly kpiHealth = el<HTMLSpanElement>('kpi-health');
  private readonly kpiHealthCard = el<HTMLDivElement>('kpi-health-card');
  private readonly kpiFiles = el<HTMLSpanElement>('kpi-files');
  private readonly kpiLoc = el<HTMLSpanElement>('kpi-loc');
  private readonly kpiEdges = el<HTMLSpanElement>('kpi-edges');
  private readonly kpiCycles = el<HTMLSpanElement>('kpi-cycles');
  private readonly kpiCyclesCard = el<HTMLDivElement>('kpi-cycles-card');
  private readonly kpiComplexity = el<HTMLSpanElement>('kpi-complexity');
  private readonly kpiExternal = el<HTMLSpanElement>('kpi-external');

  private readonly searchInput = el<HTMLInputElement>('search-input');
  private readonly viewClustersBtn = el<HTMLButtonElement>('view-clusters-btn');
  private readonly viewFilesBtn = el<HTMLButtonElement>('view-files-btn');
  private readonly clusterResetBtn = el<HTMLButtonElement>('cluster-reset-btn');
  private readonly cyclesOnlyBtn = el<HTMLButtonElement>('cycles-only-btn');
  private readonly hotspotsBtn = el<HTMLButtonElement>('hotspots-btn');
  private readonly langFiltersEl = el<HTMLDivElement>('lang-filters');
  private readonly zoomInBtn = el<HTMLButtonElement>('zoom-in-btn');
  private readonly zoomOutBtn = el<HTMLButtonElement>('zoom-out-btn');
  private readonly zoomFitBtn = el<HTMLButtonElement>('zoom-fit-btn');
  private readonly zoomLabel = el<HTMLSpanElement>('zoom-label');

  private readonly canvasPane = el<HTMLDivElement>('canvas-pane');
  private readonly canvasEmpty = el<HTMLDivElement>('canvas-empty');
  private readonly dropOverlay = el<HTMLDivElement>('drop-overlay');
  private readonly inspectorEl = el<HTMLElement>('inspector');

  constructor() {
    const svg = document.getElementById('graph-svg') as unknown as SVGSVGElement;
    const minimapSvg = document.getElementById('minimap-svg') as unknown as SVGSVGElement | null;
    this.viewport = new GraphViewportController(
      svg,
      {
        onSelectNode: (path, shiftKey, isCluster) =>
          this.handleGraphClick(path, shiftKey, isCluster),
        onZoomChange: (scale) => {
          this.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
        },
      },
      minimapSvg,
    );
  }

  public init(): void {
    this.restoreTheme();
    this.bindControls();

    const queryPreset = parseQueryPresetParam(window.location.search);
    const queryRepo = parseQueryRepoParam(window.location.search);
    if (queryPreset && PRESET_SOURCES[queryPreset]) {
      void this.loadPreset(queryPreset);
    } else if (queryRepo) {
      this.repoInput.value = queryRepo;
      void this.loadGitHubRepo(queryRepo);
    } else {
      this.loadOfflineDemo();
    }
  }

  private restoreTheme(): void {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(THEME_STORAGE_KEY);
    } catch {
      saved = null;
    }
    const mode = saved === 'light' || saved === 'dark' || saved === 'system' ? saved : 'system';
    this.applyTheme(mode);
  }

  private applyTheme(mode: 'system' | 'light' | 'dark'): void {
    this.currentTheme = mode;
    document.documentElement.setAttribute('data-theme', mode);
    this.themeSelect.value = mode;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {
      // Ignore storage failures
    }
  }

  private setActivePresetButton(key: string | null): void {
    this.activePresetKey = key;
    const buttons = Array.from(this.presetBar.querySelectorAll<HTMLButtonElement>('[data-preset]'));
    for (const btn of buttons) {
      const active = btn.getAttribute('data-preset') === key;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  private setViewMode(mode: ExplorerViewMode, resetFocus = false): void {
    this.filterState.viewMode = mode;
    if (resetFocus || mode === 'clusters') {
      this.filterState.focusedCluster = null;
    }
    this.viewClustersBtn.classList.toggle('is-active', mode === 'clusters');
    this.viewClustersBtn.setAttribute('aria-pressed', String(mode === 'clusters'));
    this.viewFilesBtn.classList.toggle('is-active', mode === 'files');
    this.viewFilesBtn.setAttribute('aria-pressed', String(mode === 'files'));
    this.syncClusterResetBtn();
  }

  private syncClusterResetBtn(): void {
    if (this.filterState.focusedCluster && this.filterState.viewMode === 'files') {
      this.clusterResetBtn.textContent = `Cluster: ${this.filterState.focusedCluster}/ ×`;
      this.clusterResetBtn.hidden = false;
    } else {
      this.clusterResetBtn.hidden = true;
    }
  }

  private bindControls(): void {
    this.repoForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const target = this.repoInput.value.trim();
      if (!target) {
        this.setStatus('Enter a GitHub URL or owner/repo first.', true);
        return;
      }
      void this.loadGitHubRepo(target);
    });

    this.patToggleBtn.addEventListener('click', () => {
      const nextHidden = !this.patDrawer.hidden;
      this.patDrawer.hidden = nextHidden;
      this.patToggleBtn.setAttribute('aria-expanded', String(!nextHidden));
      if (!nextHidden) this.patInput.focus();
    });

    this.patClearBtn.addEventListener('click', () => {
      this.patInput.value = '';
    });

    this.demoBtn.addEventListener('click', () => this.loadOfflineDemo());

    this.presetBar.addEventListener('click', (ev) => {
      const btn = (ev.target as Element | null)?.closest?.<HTMLButtonElement>('[data-preset]');
      if (!btn) return;
      const key = btn.getAttribute('data-preset');
      if (!key) return;
      if (key === 'demo') {
        this.loadOfflineDemo();
      } else if (PRESET_SOURCES[key]) {
        void this.loadPreset(key);
      }
    });

    this.themeSelect.addEventListener('change', () => {
      const val = this.themeSelect.value;
      if (val === 'light' || val === 'dark' || val === 'system') {
        this.applyTheme(val);
      }
    });

    this.searchInput.addEventListener('input', () => {
      this.filterState.searchQuery = this.searchInput.value;
      this.rerender(true);
    });

    this.viewClustersBtn.addEventListener('click', () => {
      this.setViewMode('clusters', true);
      this.filterState.selectedPaths = [];
      this.rerender(false);
    });

    this.viewFilesBtn.addEventListener('click', () => {
      this.setViewMode('files', false);
      this.rerender(false);
    });

    this.clusterResetBtn.addEventListener('click', () => {
      this.filterState.focusedCluster = null;
      this.syncClusterResetBtn();
      this.rerender(false);
    });

    this.cyclesOnlyBtn.addEventListener('click', () => {
      this.filterState.cyclesOnly = !this.filterState.cyclesOnly;
      this.cyclesOnlyBtn.classList.toggle('is-active', this.filterState.cyclesOnly);
      this.cyclesOnlyBtn.setAttribute('aria-pressed', String(this.filterState.cyclesOnly));
      this.rerender(false);
    });

    this.hotspotsBtn.addEventListener('click', () => {
      this.filterState.showHotspots = !this.filterState.showHotspots;
      this.hotspotsBtn.classList.toggle('is-active', this.filterState.showHotspots);
      this.hotspotsBtn.setAttribute('aria-pressed', String(this.filterState.showHotspots));
      this.rerender(true);
    });

    this.zoomInBtn.addEventListener('click', () => this.viewport.zoomIn());
    this.zoomOutBtn.addEventListener('click', () => this.viewport.zoomOut());
    this.zoomFitBtn.addEventListener('click', () => this.viewport.fitToView());

    this.uploadInput.addEventListener('change', async () => {
      const file = this.uploadInput.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const report = parseUploadedReportJson(text);
        this.setActivePresetButton(null);
        this.setReport(report, `Loaded local report "${file.name}" (${report.nodes.length} modules).`);
      } catch (err) {
        this.setStatus(err instanceof Error ? err.message : 'Failed to parse JSON report.', true);
      } finally {
        this.uploadInput.value = '';
      }
    });

    this.exportJsonBtn.addEventListener('click', () => {
      if (!this.report) return;
      const slug = sanitizeFileSlug(this.report.repoName);
      downloadTextFile(`${slug}.repoxray.json`, JSON.stringify(this.report, null, 2), 'application/json');
      this.setStatus(`Exported ${slug}.repoxray.json`);
    });

    this.exportSvgBtn.addEventListener('click', () => {
      if (!this.report) return;
      const slug = sanitizeFileSlug(this.report.repoName);
      const svgTheme: SvgThemeMode = this.currentTheme === 'system' ? 'auto' : this.currentTheme;
      const svg = renderArchitectureSvg(this.report, {
        theme: svgTheme,
        title: `${this.report.repoName}`,
        detail: this.filterState.viewMode,
      });
      downloadTextFile(`${slug}.repoxray.svg`, svg, 'image/svg+xml');
      this.setStatus(`Exported Camo-safe adaptive SVG (${svgTheme} mode).`);
    });

    this.copySvgBtn.addEventListener('click', async () => {
      if (!this.report) return;
      const svgTheme: SvgThemeMode = this.currentTheme === 'system' ? 'auto' : this.currentTheme;
      const svg = renderArchitectureSvg(this.report, {
        theme: svgTheme,
        title: `${this.report.repoName}`,
        detail: this.filterState.viewMode,
      });
      const ok = await copyTextToClipboard(svg);
      this.setStatus(ok ? 'Copied Camo-safe SVG markup to clipboard.' : 'Clipboard copy unavailable.', !ok);
    });

    this.copyMermaidBtn.addEventListener('click', async () => {
      if (!this.report) return;
      const mmd = exportMermaidDiagram(this.report, { detail: this.filterState.viewMode });
      const ok = await copyTextToClipboard('```mermaid\n' + mmd.trimEnd() + '\n```');
      this.setStatus(ok ? 'Copied Mermaid diagram block to clipboard.' : 'Clipboard copy unavailable.', !ok);
    });

    this.copyMdBtn.addEventListener('click', async () => {
      if (!this.report) return;
      const slug = this.report.repoName.split('@')[0];
      const md = [
        `<!-- Generated with repoxray (https://github.com/EmbrainTech/repoxray) -->`,
        `[![Architecture Health](https://img.shields.io/badge/repoxray-${encodeURIComponent(this.report.summary.healthGrade + ' ' + this.report.summary.healthScore + '/100')}-brightgreen)](https://embraintech.github.io/repoxray/?repo=${encodeURIComponent(slug)})`,
        '',
        `<p align="center">`,
        `  <img src="./assets/repoxray.svg" alt="${slug} architecture X-ray" width="100%" />`,
        `</p>`,
      ].join('\n');
      const ok = await copyTextToClipboard(md);
      this.setStatus(ok ? 'Copied README Markdown snippet to clipboard.' : 'Clipboard copy unavailable.', !ok);
    });

    this.copyShareBtn.addEventListener('click', async () => {
      if (!this.report) return;
      const shareUrl = new URL(window.location.href);
      shareUrl.searchParams.delete('repo');
      shareUrl.searchParams.delete('preset');
      if (this.activePresetKey && PRESET_SOURCES[this.activePresetKey]) {
        shareUrl.searchParams.set('preset', this.activePresetKey);
      } else {
        const slug = this.report.repoName.split('@')[0];
        if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(slug) && slug !== DEMO_REPO_NAME) {
          shareUrl.searchParams.set('repo', slug);
        }
      }
      const ok = await copyTextToClipboard(shareUrl.toString());
      this.setStatus(ok ? `Copied share link: ${shareUrl.toString()}` : 'Clipboard copy unavailable.', !ok);
    });

    // Global keyboard shortcuts: / focuses search, Esc clears selection/blurs, f fits graph
    document.addEventListener('keydown', (ev) => {
      const target = ev.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');

      if (ev.key === '/' && !inInput) {
        ev.preventDefault();
        this.searchInput.focus();
        this.searchInput.select();
        return;
      }
      if (ev.key === 'Escape') {
        if (inInput) {
          (target as HTMLElement).blur();
        } else if (this.filterState.selectedPaths.length > 0) {
          this.selectNode(null, false, false);
        }
        return;
      }
      if ((ev.key === 'f' || ev.key === 'F') && !inInput && !ev.ctrlKey && !ev.metaKey) {
        ev.preventDefault();
        this.viewport.fitToView();
      }
    });

    // Drag & drop local repoxray.json support
    this.canvasPane.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      this.dropOverlay.hidden = false;
    });
    this.canvasPane.addEventListener('dragleave', (ev) => {
      if (ev.target === this.canvasPane || ev.target === this.dropOverlay) {
        this.dropOverlay.hidden = true;
      }
    });
    this.canvasPane.addEventListener('drop', async (ev) => {
      ev.preventDefault();
      this.dropOverlay.hidden = true;
      const file = ev.dataTransfer?.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const report = parseUploadedReportJson(text);
        this.setActivePresetButton(null);
        this.setReport(report, `Loaded dropped report "${file.name}".`);
      } catch (err) {
        this.setStatus(err instanceof Error ? err.message : 'Invalid dropped JSON file.', true);
      }
    });
  }

  private setStatus(message: string, isError = false): void {
    this.statusText.textContent = message;
    this.statusText.classList.toggle('is-error', isError);
  }

  private loadOfflineDemo(): void {
    const report = analyzeRepository(DEMO_FILES, DEMO_COMMITS, {
      repoName: DEMO_REPO_NAME,
      nowMs: 1_765_000_000_000,
    });
    this.repoInput.value = '';
    this.setActivePresetButton('demo');
    this.setReport(
      report,
      'Offline polyglot demo loaded (TS + Python + Rust + Go, cycle + hotspots + co-change included). Click any node or Shift+Click for multi-file PR blast.',
    );
  }

  private async loadPreset(presetKey: string): Promise<void> {
    const preset = PRESET_SOURCES[presetKey];
    if (!preset) return;
    this.setStatus(`Loading real OSS snapshot ${preset.label}...`);
    this.setActivePresetButton(presetKey);
    const t0 = performance.now();
    try {
      const res = await fetch(preset.url);
      if (!res.ok) throw new Error(`Preset HTTP ${res.status}`);
      const text = await res.text();
      const report = parseUploadedReportJson(text);
      const elapsed = Math.max(1, Math.round(performance.now() - t0));
      this.repoInput.value = preset.githubRepo;
      this.setReport(
        report,
        `Instant preset ${preset.label} loaded in ${elapsed}ms (${report.summary.totalFiles} modules, Health ${report.summary.healthGrade} · ${report.summary.healthScore}/100, 0 API calls).`,
      );
      try {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.delete('repo');
        nextUrl.searchParams.set('preset', presetKey);
        window.history.replaceState(null, '', nextUrl.toString());
      } catch {
        // Ignore history restrictions
      }
    } catch (err) {
      this.setStatus(
        `Failed to load preset ${preset.label}: ${err instanceof Error ? err.message : String(err)}`,
        true,
      );
    }
  }

  private async loadGitHubRepo(input: string): Promise<void> {
    this.analyzeBtn.disabled = true;
    this.analyzeBtn.textContent = 'Analyzing...';
    this.setActivePresetButton(null);
    this.setStatus(`Connecting to GitHub for ${input}...`);

    try {
      const token = this.patInput.value.trim() || undefined;
      const snapshot = await fetchGitHubRepoSnapshot(input, {
        token,
        onProgress: (msg) => this.setStatus(msg),
      });

      this.setStatus(`Running deterministic X-ray over ${snapshot.files.length} files...`);
      const report = analyzeRepository(snapshot.files, snapshot.commits, {
        repoName: `${snapshot.repoName}@${snapshot.branch}`,
        truncated: snapshot.truncated,
      });

      if (!snapshot.hasFileChurnData) {
        report.hotspots.historyStatus = 'unavailable';
      }

      const cacheNote = snapshot.fromCache ? 'session cache' : `${snapshot.apiCallsMade} API calls`;
      const churnNote = snapshot.hasFileChurnData
        ? `${snapshot.commits.length} detailed commits`
        : 'file churn unavailable (API summary only)';
      const failNote =
        snapshot.failedFiles > 0
          ? ` — WARNING: ${snapshot.failedFiles}/${snapshot.attemptedFiles} files failed to download`
          : '';
      this.setReport(
        report,
        `Analyzed ${snapshot.repoName}@${snapshot.branch} (${snapshot.files.length} files, ${cacheNote}, ${churnNote})${failNote}.`,
        snapshot.failedFiles,
      );

      try {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.delete('preset');
        nextUrl.searchParams.set('repo', `${snapshot.owner}/${snapshot.repo}`);
        window.history.replaceState(null, '', nextUrl.toString());
      } catch {
        // Ignore history restrictions
      }
    } catch (err) {
      this.setStatus(err instanceof Error ? err.message : 'Failed to analyze repository.', true);
    } finally {
      this.analyzeBtn.disabled = false;
      this.analyzeBtn.textContent = 'Analyze';
    }
  }

  private setReport(report: RepoXrayReport, statusMsg: string, failedFiles = 0): void {
    this.report = report;
    this.downloadFailureCount = failedFiles;
    this.filterState.selectedPaths = [];
    this.filterState.focusedCluster = null;
    this.filterState.languages.clear();
    this.filterState.cyclesOnly = false;
    this.cyclesOnlyBtn.classList.remove('is-active');
    this.cyclesOnlyBtn.setAttribute('aria-pressed', 'false');

    // Auto-select Module Clusters view on large repositories (> 50 files) for immediate clarity
    this.setViewMode(report.nodes.length > 50 ? 'clusters' : 'files', true);

    this.renderKpis(report);
    this.renderLanguageChips(report);
    this.rerender(false);
    this.setStatus(statusMsg, failedFiles > 0 && report.nodes.length === 0);
  }

  private renderKpis(report: RepoXrayReport): void {
    this.kpiRepo.textContent = report.repoName;
    this.kpiRepo.title = report.repoName;
    const hDisplay = formatHealthKpiDisplay(report, this.downloadFailureCount);
    this.kpiHealth.textContent = hDisplay.text;
    this.kpiHealthCard.classList.remove('kpi-ok', 'kpi-warn', 'kpi-alert');
    this.kpiHealthCard.classList.add(`kpi-${hDisplay.tone}`);

    this.kpiFiles.textContent = String(report.summary.totalFiles);
    this.kpiLoc.textContent = report.summary.totalCodeLines.toLocaleString();
    this.kpiEdges.textContent = String(report.summary.totalInternalEdges);
    this.kpiCycles.textContent = String(report.summary.cycleCount);
    this.kpiCyclesCard.classList.toggle('kpi-alert', report.summary.cycleCount > 0);
    this.kpiComplexity.textContent = String(report.summary.avgComplexity);
    this.kpiExternal.textContent = String(report.summary.totalExternalPackages);
  }

  private renderLanguageChips(report: RepoXrayReport): void {
    this.langFiltersEl.innerHTML = '';
    for (const lang of ALL_LANGUAGES) {
      const count = report.summary.languages[lang] ?? 0;
      if (count === 0) continue;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lang-chip is-active';
      btn.setAttribute('aria-pressed', 'true');

      const dot = document.createElement('span');
      dot.className = `dot lang-${lang}`;
      btn.appendChild(dot);

      const label = document.createElement('span');
      label.textContent = `${LANG_DISPLAY[lang]} (${count})`;
      btn.appendChild(label);

      btn.addEventListener('click', () => {
        if (this.filterState.languages.size === 0) {
          this.filterState.languages.add(lang);
        } else if (this.filterState.languages.has(lang)) {
          this.filterState.languages.delete(lang);
        } else {
          this.filterState.languages.add(lang);
        }
        this.syncLanguageChipStyles();
        this.rerender(false);
      });

      this.langFiltersEl.appendChild(btn);
    }
  }

  private syncLanguageChipStyles(): void {
    const buttons = Array.from(this.langFiltersEl.querySelectorAll<HTMLButtonElement>('.lang-chip'));
    const allActive = this.filterState.languages.size === 0;
    const presentLangs = ALL_LANGUAGES.filter((l) => (this.report?.summary.languages[l] ?? 0) > 0);

    buttons.forEach((btn, idx) => {
      const lang = presentLangs[idx];
      const active = allActive || this.filterState.languages.has(lang);
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  private handleGraphClick(path: string | null, shiftKey: boolean, isCluster: boolean): void {
    if (isCluster && path) {
      // Drill into clicked cluster in File Graph view!
      this.filterState.focusedCluster = path;
      this.filterState.selectedPaths = [];
      this.setViewMode('files', false);
      this.rerender(false);
      this.setStatus(`Focused cluster ${path}/ in File Graph view. Click "Cluster: ${path}/ ×" to show all files.`);
      return;
    }
    this.selectNode(path, shiftKey, false);
  }

  private selectNode(path: string | null, multiSelect = false, panToTarget = false): void {
    if (!path) {
      this.filterState.selectedPaths = [];
      this.rerender(true);
      return;
    }

    // If user clicks a file link from Overview while in Cluster view, switch to File Graph view seamlessly
    if (this.filterState.viewMode === 'clusters') {
      this.setViewMode('files', true);
    }

    if (multiSelect) {
      const idx = this.filterState.selectedPaths.indexOf(path);
      if (idx >= 0) {
        this.filterState.selectedPaths.splice(idx, 1);
      } else {
        this.filterState.selectedPaths.push(path);
      }
    } else {
      this.filterState.selectedPaths = [path];
    }

    this.rerender(true);
    if (panToTarget) {
      this.viewport.panToNode(path);
    }
  }

  private rerender(preserveTransform: boolean): void {
    if (!this.report) return;

    const blast =
      this.filterState.selectedPaths.length > 0 && this.filterState.viewMode === 'files'
        ? computeBlastRadius(this.report, this.filterState.selectedPaths)
        : null;

    const layout = this.viewport.render(this.report, this.filterState, blast, preserveTransform);
    this.canvasEmpty.hidden = layout.nodes.length > 0;

    if (this.report.truncated || layout.truncatedToTop || this.downloadFailureCount > 0) {
      const reasons: string[] = [];
      if (this.downloadFailureCount > 0) {
        reasons.push(
          `Incomplete snapshot: ${this.downloadFailureCount} source file(s) failed to download — Health Grade withheld`,
        );
      } else if (this.report.truncated) {
        reasons.push('Repository file limit reached (priority-weighted core graph)');
      }
      if (layout.truncatedToTop) {
        reasons.push(
          `Showing top ${layout.nodes.length} of ${layout.totalMatchingNodes} files — switch to Module Clusters for full overview`,
        );
      }
      this.truncatedBanner.textContent = reasons.join(' · ');
      this.truncatedBanner.hidden = false;
    } else {
      this.truncatedBanner.hidden = true;
    }

    this.renderInspector(this.report, this.filterState.selectedPaths, blast);
  }

  private renderInspector(
    report: RepoXrayReport,
    selectedPaths: string[],
    blast: BlastRadiusReport | null,
  ): void {
    this.inspectorEl.innerHTML = '';

    if (selectedPaths.length > 0 && blast) {
      const primary = report.nodes.find((n) => n.path === selectedPaths[selectedPaths.length - 1]);
      if (primary) {
        this.renderNodeInspector(report, primary, selectedPaths, blast);
        return;
      }
    }
    this.renderOverviewInspector(report);
  }

  private renderOverviewInspector(report: RepoXrayReport): void {
    // Health & Smells summary
    const healthSummary = document.createElement('div');
    healthSummary.className = 'insp-grid';
    healthSummary.style.marginBottom = '8px';
    const hDisplay = formatHealthKpiDisplay(report, this.downloadFailureCount);
    const hPairs: Array<[string, string]> = [
      [
        'Health Grade',
        hDisplay.incomplete
          ? 'Incomplete (download failures)'
          : `${report.summary.healthGrade} (${report.summary.healthScore}/100)`,
      ],
      ['Runtime / Type', `${report.summary.runtimeEdges} / ${report.summary.typeOnlyEdges} edges`],
      ['Orphan Modules', `${report.health.orphanCount} (${Math.round(report.health.orphanRatio * 100)}%)`],
      ['Max In / Out', `${report.health.maxFanIn} / ${report.health.maxFanOut}`],
    ];
    for (const [k, v] of hPairs) {
      const item = document.createElement('div');
      item.innerHTML = `<span class="insp-stat-label"></span><span class="insp-stat-val"></span>`;
      item.children[0].textContent = `${k}: `;
      item.children[1].textContent = v;
      healthSummary.appendChild(item);
    }

    const smellNodes: HTMLElement[] = [healthSummary];
    if (hDisplay.incomplete) {
      smellNodes.push(
        this.makeEmpty(
          `Health grade withheld: ${this.downloadFailureCount} source file(s) failed to download. Retry or supply a GitHub PAT.`,
        ),
      );
    } else if (report.health.smells.length === 0) {
      smellNodes.push(this.makeEmpty('Clean architecture — zero smells detected.'));
    } else {
      const ul = document.createElement('ul');
      ul.className = 'insp-list';
      for (const sm of report.health.smells.slice(0, 6)) {
        const li = document.createElement('li');
        li.className = 'insp-smell-row';
        const pill = document.createElement('span');
        pill.className = `smell-tag smell-${sm.severity}`;
        pill.textContent = sm.category.toUpperCase();
        const msg = document.createElement('span');
        msg.textContent = sm.message;
        li.append(pill, msg);
        ul.appendChild(li);
      }
      smellNodes.push(ul);
    }
    this.inspectorEl.appendChild(
      this.makeSection(
        `Architecture Health (${hDisplay.incomplete ? 'Incomplete' : report.summary.healthGrade})`,
        smellNodes,
      ),
    );

    const typeNote =
      report.typeOnlyCycles.length > 0 ? ` · +${report.typeOnlyCycles.length} type-only` : '';
    const cyclesSection = this.makeSection(
      `Runtime Cycles (${report.cycles.length}${typeNote})`,
      report.cycles.length === 0
        ? [this.makeEmpty('Zero runtime circular dependencies detected.')]
        : report.cycles.map((cycle) => {
            const box = document.createElement('div');
            box.style.marginBottom = '8px';
            const header = document.createElement('div');
            header.style.fontSize = '11.5px';
            header.style.fontWeight = '700';
            header.style.marginBottom = '4px';
            header.textContent = `${cycle.id} · ${cycle.nodes.length} modules${cycle.isSelfLoop ? ' (self-loop)' : ''}`;
            box.appendChild(header);

            const ul = document.createElement('ul');
            ul.className = 'insp-list';
            for (const p of cycle.nodes) {
              ul.appendChild(this.makePathListItem(p, 'inspect', true));
            }
            box.appendChild(ul);
            return box;
          }),
    );
    this.inspectorEl.appendChild(cyclesSection);

    // Hotspots
    const hotspotItems = report.hotspots.hotspots.slice(0, 8);
    const hotspotSection = this.makeSection(
      `Git Hotspots (${report.hotspots.totalCommitsAnalyzed} commits)`,
      hotspotItems.length === 0
        ? [
            this.makeEmpty(
              report.hotspots.historyStatus === 'unavailable'
                ? 'File-level Git churn unavailable in this snapshot (provide PAT or upload local repoxray.json for full Git history).'
                : 'No hotspot churn recorded.',
            ),
          ]
        : [
            this.makePathList(
              hotspotItems.map((h) => ({
                path: h.path,
                meta: `H:${Math.round(h.hotspotScore)} · ${h.commits}c${h.busFactorRisk ? ' · BUS!' : ''}`,
              })),
              true,
            ),
          ],
    );
    this.inspectorEl.appendChild(hotspotSection);

    // Hidden Co-Change Coupling
    const directPairs = new Set<string>();
    for (const e of report.edges) {
      directPairs.add(`${e.from}\0${e.to}`);
      directPairs.add(`${e.to}\0${e.from}`);
    }
    const coChanges = report.hotspots.coChanges.slice(0, 6);
    if (coChanges.length > 0) {
      const ul = document.createElement('ul');
      ul.className = 'insp-list';
      for (const pair of coChanges) {
        const isHidden = !directPairs.has(`${pair.fileA}\0${pair.fileB}`);
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'insp-link-btn';
        const span = document.createElement('span');
        span.textContent = `${pair.fileA.split('/').pop()} ↔ ${pair.fileB.split('/').pop()}`;
        span.title = `${pair.fileA} ↔ ${pair.fileB}`;
        const pill = document.createElement('span');
        pill.className = 'insp-meta-pill';
        pill.textContent = `${Math.round(pair.coupling * 100)}% (${pair.sharedCommits}c)${isHidden ? ' hidden' : ''}`;
        btn.append(span, pill);
        btn.addEventListener('click', () => this.selectNode(pair.fileA, false, true));
        li.appendChild(btn);
        ul.appendChild(li);
      }
      this.inspectorEl.appendChild(
        this.makeSection(`Co-Change Coupling (${report.hotspots.coChanges.length})`, [ul]),
      );
    }

    const busWarnings = report.hotspots.busFactorWarnings;
    if (busWarnings.length > 0) {
      this.inspectorEl.appendChild(
        this.makeSection(`Bus-Factor Risks (${busWarnings.length})`, [
          this.makePathList(
            busWarnings.map((b) => ({
              path: b.path,
              meta: `${b.topAuthor} (${Math.round(b.topAuthorShare * 100)}%)`,
            })),
            true,
          ),
        ]),
      );
    }

    const extEntries = Object.entries(report.externalDependencies).slice(0, 12);
    const extSection = this.makeSection(
      `External Packages (${Object.keys(report.externalDependencies).length})`,
      extEntries.length === 0
        ? [this.makeEmpty('No external packages detected.')]
        : [
            (() => {
              const ul = document.createElement('ul');
              ul.className = 'insp-list';
              for (const [pkg, users] of extEntries) {
                const li = document.createElement('li');
                li.className = 'insp-link-btn';
                li.style.cursor = 'default';
                const name = document.createElement('span');
                name.textContent = pkg;
                const count = document.createElement('span');
                count.className = 'insp-meta-pill';
                count.textContent = `${users.length} file${users.length === 1 ? '' : 's'}`;
                li.append(name, count);
                ul.appendChild(li);
              }
              return ul;
            })(),
          ],
    );
    this.inspectorEl.appendChild(extSection);
  }

  private renderNodeInspector(
    report: RepoXrayReport,
    node: ModuleNode,
    selectedPaths: string[],
    blast: BlastRadiusReport,
  ): void {
    const topCard = document.createElement('section');
    topCard.className = 'insp-section';

    const heading = document.createElement('div');
    heading.className = 'insp-heading';
    const label = document.createElement('span');
    label.textContent =
      selectedPaths.length > 1
        ? `PR Blast Simulation (${selectedPaths.length} files)`
        : 'Selected Module';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'btn btn-secondary btn-xs';
    backBtn.textContent = 'Overview';
    backBtn.addEventListener('click', () => this.selectNode(null));
    heading.append(label, backBtn);

    const title = document.createElement('h2');
    title.className = 'insp-title';
    title.textContent = node.path;

    topCard.append(heading, title);

    // GitHub source link if public GitHub repo
    const ghUrl = buildGitHubFileUrl(report.repoName, node.path);
    if (ghUrl) {
      const link = document.createElement('a');
      link.className = 'insp-ext-link';
      link.href = ghUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'View source on GitHub ↗';
      topCard.appendChild(link);
    }

    // Multi-file selection chips (Shift+Click)
    if (selectedPaths.length > 1) {
      const chipsWrap = document.createElement('div');
      chipsWrap.className = 'multi-chips';
      for (const sp of selectedPaths) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'multi-chip';
        chip.title = `Remove ${sp} from PR blast set`;
        chip.textContent = `${sp.split('/').pop()} ×`;
        chip.addEventListener('click', () => this.selectNode(sp, true, false));
        chipsWrap.appendChild(chip);
      }
      topCard.appendChild(chipsWrap);
    } else {
      const hint = document.createElement('div');
      hint.className = 'insp-hint';
      hint.textContent = 'Tip: Shift+Click more nodes to simulate a multi-file PR blast radius.';
      topCard.appendChild(hint);
    }

    const grid = document.createElement('div');
    grid.className = 'insp-grid';
    const stats: Array<[string, string]> = [
      ['Language', node.language],
      ['Code / LOC', `${node.codeLines} / ${node.loc}`],
      ['Complexity', String(node.complexity)],
      ['In / Out', `${node.inDegree} / ${node.outDegree}`],
      ['Cycle SCC', node.cycleId ?? 'None'],
      [
        'Hotspot',
        node.hotspot
          ? `${Math.round(node.hotspot.hotspotScore)} (${node.hotspot.commits}c)`
          : 'N/A',
      ],
    ];
    for (const [k, v] of stats) {
      const item = document.createElement('div');
      const lbl = document.createElement('span');
      lbl.className = 'insp-stat-label';
      lbl.textContent = `${k}: `;
      const val = document.createElement('span');
      val.className = 'insp-stat-val';
      val.textContent = v;
      item.append(lbl, val);
      grid.appendChild(item);
    }

    topCard.appendChild(grid);
    this.inspectorEl.appendChild(topCard);

    // What-if Blast Radius Simulation Section (STRICTLY DEDUPLICATED: direct d=1 vs transitive d>=2)
    const deduped = deduplicateBlastItems(blast);
    const blastHeader = document.createElement('div');
    blastHeader.className = 'insp-heading';
    const blastTitle = document.createElement('span');
    blastTitle.textContent = 'What-If Blast Radius';
    const tierBadge = document.createElement('span');
    tierBadge.className = `tier-badge tier-${blast.riskTier}`;
    tierBadge.textContent = `${blast.riskTier} · ${blast.riskScore}/100`;
    blastHeader.append(blastTitle, tierBadge);

    const blastSection = document.createElement('section');
    blastSection.className = 'insp-section';
    blastSection.appendChild(blastHeader);

    const blastStats = document.createElement('div');
    blastStats.className = 'insp-grid';
    blastStats.style.marginBottom = '8px';
    const bPairs: Array<[string, string]> = [
      ['Impacted', `${blast.totalImpactedCount} (${blast.impactedRatioPercent}%)`],
      ['Direct / Trans.', `${deduped.direct.length} / ${deduped.transitive.length}`],
    ];
    for (const [k, v] of bPairs) {
      const item = document.createElement('div');
      const lbl = document.createElement('span');
      lbl.className = 'insp-stat-label';
      lbl.textContent = `${k}: `;
      const val = document.createElement('span');
      val.className = 'insp-stat-val';
      val.textContent = v;
      item.append(lbl, val);
      blastStats.appendChild(item);
    }
    blastSection.appendChild(blastStats);

    if (deduped.direct.length === 0 && deduped.transitive.length === 0) {
      blastSection.appendChild(this.makeEmpty('Leaf/root boundary: zero downstream dependents.'));
    } else {
      const items = [
        ...deduped.direct.map((p) => ({ path: p, meta: 'd=1 direct' })),
        ...deduped.transitive.map((t) => ({ path: t.path, meta: `d=${t.distance} transitive` })),
      ];
      blastSection.appendChild(this.makePathList(items, true));
    }
    this.inspectorEl.appendChild(blastSection);

    // Co-Change Companions for selected module
    const relatedCoChanges = report.hotspots.coChanges
      .filter((c) => c.fileA === node.path || c.fileB === node.path)
      .slice(0, 6);
    if (relatedCoChanges.length > 0) {
      this.inspectorEl.appendChild(
        this.makeSection(
          `Co-Change Companions (${relatedCoChanges.length})`,
          [
            this.makePathList(
              relatedCoChanges.map((c) => {
                const other = c.fileA === node.path ? c.fileB : c.fileA;
                return {
                  path: other,
                  meta: `${Math.round(c.coupling * 100)}% (${c.sharedCommits}c)`,
                };
              }),
              true,
            ),
          ],
        ),
      );
    }

    // Outgoing (Upstream Dependencies) & Incoming (Direct Dependents)
    const outgoing = report.edges.filter((e) => e.from === node.path);
    const incoming = report.edges.filter((e) => e.to === node.path);

    this.inspectorEl.appendChild(
      this.makeSection(
        `Upstream Dependencies (${outgoing.length})`,
        outgoing.length === 0
          ? [this.makeEmpty('No internal dependencies.')]
          : [
              this.makePathList(
                outgoing.map((e) => ({
                  path: e.to,
                  meta: `L${e.line}${e.isTypeOnly ? ' type' : ''}`,
                })),
                true,
              ),
            ],
      ),
    );

    this.inspectorEl.appendChild(
      this.makeSection(
        `Downstream Dependents (${incoming.length})`,
        incoming.length === 0
          ? [this.makeEmpty('No internal dependents.')]
          : [
              this.makePathList(
                incoming.map((e) => ({
                  path: e.from,
                  meta: `L${e.line}${e.inCycle ? ' cycle' : ''}`,
                })),
                true,
              ),
            ],
      ),
    );
  }

  private makeSection(headingText: string, children: HTMLElement[]): HTMLElement {
    const sec = document.createElement('section');
    sec.className = 'insp-section';
    const h = document.createElement('div');
    h.className = 'insp-heading';
    h.textContent = headingText;
    sec.appendChild(h);
    for (const c of children) sec.appendChild(c);
    return sec;
  }

  private makeEmpty(text: string): HTMLElement {
    const p = document.createElement('p');
    p.className = 'insp-empty';
    p.textContent = text;
    return p;
  }

  private makePathList(
    items: Array<{ path: string; meta?: string }>,
    panOnClick = false,
  ): HTMLElement {
    const ul = document.createElement('ul');
    ul.className = 'insp-list';
    for (const item of items) {
      ul.appendChild(this.makePathListItem(item.path, item.meta, panOnClick));
    }
    return ul;
  }

  private makePathListItem(
    filePath: string,
    meta?: string,
    panOnClick = false,
  ): HTMLLIElement {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'insp-link-btn';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = filePath;
    btn.appendChild(nameSpan);
    if (meta) {
      const metaSpan = document.createElement('span');
      metaSpan.className = 'insp-meta-pill';
      metaSpan.textContent = meta;
      btn.appendChild(metaSpan);
    }
    btn.addEventListener('click', (ev) => this.selectNode(filePath, ev.shiftKey, panOnClick));
    li.appendChild(btn);
    return li;
  }
}

if (typeof document !== 'undefined') {
  const start = () => {
    const app = new RepoXrayApp();
    app.init();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
}
