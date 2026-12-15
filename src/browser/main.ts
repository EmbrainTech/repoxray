import { analyzeRepository, computeBlastRadius } from '../core/index.js';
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
  buildAdaptiveExportSvg,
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

export function parseQueryRepoParam(search: string): string | null {
  try {
    const params = new URLSearchParams(search);
    const repo = params.get('repo') || params.get('url');
    return repo && repo.trim() ? repo.trim() : null;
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
  return {
    schemaVersion: '1.0.0',
    repoName: parsed.repoName || 'uploaded-repo',
    generatedAt: parsed.generatedAt || new Date().toISOString(),
    truncated: Boolean(parsed.truncated),
    summary: parsed.summary,
    nodes: parsed.nodes,
    edges: parsed.edges,
    cycles: Array.isArray(parsed.cycles) ? parsed.cycles : [],
    hotspots: parsed.hotspots || {
      totalCommitsAnalyzed: 0,
      historyStatus: 'unavailable',
      hotspots: [],
      coChanges: [],
      busFactorWarnings: [],
    },
    externalDependencies: parsed.externalDependencies || {},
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

function sanitizeFileSlug(repoName: string): string {
  return repoName.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'repoxray';
}

class RepoXrayApp {
  private report: RepoXrayReport | null = null;
  private filterState: ViewFilterState = {
    cyclesOnly: false,
    showHotspots: true,
    languages: new Set<LanguageId>(),
    searchQuery: '',
    selectedPath: null,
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
  private readonly themeSelect = el<HTMLSelectElement>('theme-select');

  private readonly statusText = el<HTMLDivElement>('status-text');
  private readonly truncatedBanner = el<HTMLDivElement>('truncated-banner');
  private readonly kpiRepo = el<HTMLSpanElement>('kpi-repo');
  private readonly kpiFiles = el<HTMLSpanElement>('kpi-files');
  private readonly kpiLoc = el<HTMLSpanElement>('kpi-loc');
  private readonly kpiEdges = el<HTMLSpanElement>('kpi-edges');
  private readonly kpiCycles = el<HTMLSpanElement>('kpi-cycles');
  private readonly kpiCyclesCard = el<HTMLDivElement>('kpi-cycles-card');
  private readonly kpiComplexity = el<HTMLSpanElement>('kpi-complexity');
  private readonly kpiExternal = el<HTMLSpanElement>('kpi-external');

  private readonly searchInput = el<HTMLInputElement>('search-input');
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
    this.viewport = new GraphViewportController(svg, {
      onSelectNode: (path) => this.selectNode(path),
      onZoomChange: (scale) => {
        this.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
      },
    });
  }

  public init(): void {
    this.restoreTheme();
    this.bindControls();

    const queryRepo = parseQueryRepoParam(window.location.search);
    if (queryRepo) {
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
      if (!nextHidden) {
        this.patInput.focus();
      }
    });

    this.patClearBtn.addEventListener('click', () => {
      this.patInput.value = '';
    });

    this.demoBtn.addEventListener('click', () => {
      this.loadOfflineDemo();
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
      const svg = buildAdaptiveExportSvg(this.report, {
        theme: svgTheme,
        title: `${this.report.repoName} Architecture X-Ray`,
      });
      downloadTextFile(`${slug}.repoxray.svg`, svg, 'image/svg+xml');
      this.setStatus(`Exported Camo-safe adaptive SVG (${svgTheme} mode).`);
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
    this.setReport(
      report,
      'Offline polyglot demo loaded (TS + Python + Rust + Go, cycle + hotspot + bus-factor included).'
    );
  }

  private async loadGitHubRepo(input: string): Promise<void> {
    this.analyzeBtn.disabled = true;
    this.analyzeBtn.textContent = 'Analyzing...';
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

      const cacheNote = snapshot.fromCache ? 'session cache' : `${snapshot.apiCallsMade} API calls`;
      this.setReport(
        report,
        `Analyzed ${snapshot.repoName}@${snapshot.branch} (${snapshot.files.length} files, ${cacheNote}).`
      );

      try {
        const nextUrl = new URL(window.location.href);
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

  private setReport(report: RepoXrayReport, statusMsg: string): void {
    this.report = report;
    this.filterState.selectedPath = null;
    this.filterState.languages.clear();
    this.filterState.cyclesOnly = false;
    this.cyclesOnlyBtn.classList.remove('is-active');
    this.cyclesOnlyBtn.setAttribute('aria-pressed', 'false');

    this.renderKpis(report);
    this.renderLanguageChips(report);
    this.rerender(false);
    this.setStatus(statusMsg);
  }

  private renderKpis(report: RepoXrayReport): void {
    this.kpiRepo.textContent = report.repoName;
    this.kpiRepo.title = report.repoName;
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
          // Switching from "all active" to isolating this single language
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

  private selectNode(path: string | null): void {
    this.filterState.selectedPath = path;
    this.rerender(true);
  }

  private rerender(preserveTransform: boolean): void {
    if (!this.report) return;

    const blast =
      this.filterState.selectedPath
        ? computeBlastRadius(this.report, [this.filterState.selectedPath])
        : null;

    const layout = this.viewport.render(this.report, this.filterState, blast, preserveTransform);
    this.canvasEmpty.hidden = layout.nodes.length > 0;

    if (this.report.truncated || layout.truncatedToTop) {
      const reasons: string[] = [];
      if (this.report.truncated) {
        reasons.push('Repository tree/file limit reached (partial graph)');
      }
      if (layout.truncatedToTop) {
        reasons.push(`Showing top ${layout.nodes.length} of ${layout.totalMatchingNodes} modules by coupling & hotspots`);
      }
      this.truncatedBanner.textContent = reasons.join(' · ');
      this.truncatedBanner.hidden = false;
    } else {
      this.truncatedBanner.hidden = true;
    }

    this.renderInspector(this.report, this.filterState.selectedPath, blast);
  }

  private renderInspector(
    report: RepoXrayReport,
    selectedPath: string | null,
    blast: BlastRadiusReport | null
  ): void {
    this.inspectorEl.innerHTML = '';

    if (selectedPath && blast) {
      const node = report.nodes.find((n) => n.path === selectedPath);
      if (node) {
        this.renderNodeInspector(report, node, blast);
        return;
      }
    }
    this.renderOverviewInspector(report);
  }

  private renderOverviewInspector(report: RepoXrayReport): void {
    const cyclesSection = this.makeSection(
      `Dependency Cycles (${report.cycles.length})`,
      report.cycles.length === 0
        ? [this.makeEmpty('Zero circular dependencies detected.')]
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
              ul.appendChild(this.makePathListItem(p, 'inspect'));
            }
            box.appendChild(ul);
            return box;
          })
    );
    this.inspectorEl.appendChild(cyclesSection);

    const hotspotItems = report.hotspots.hotspots.slice(0, 8);
    const hotspotSection = this.makeSection(
      `Git Hotspots (${report.hotspots.totalCommitsAnalyzed} commits)`,
      hotspotItems.length === 0
        ? [
            this.makeEmpty(
              report.hotspots.historyStatus === 'unavailable'
                ? 'No file-level Git churn available in this snapshot.'
                : 'No hotspot churn recorded.'
            ),
          ]
        : [
            this.makePathList(
              hotspotItems.map((h) => ({
                path: h.path,
                meta: `score ${Math.round(h.hotspotScore)} · ${h.commits}c${h.busFactorRisk ? ' · BUS!' : ''}`,
              }))
            ),
          ]
    );
    this.inspectorEl.appendChild(hotspotSection);

    const busWarnings = report.hotspots.busFactorWarnings;
    if (busWarnings.length > 0) {
      this.inspectorEl.appendChild(
        this.makeSection(`Bus-Factor Risks (${busWarnings.length})`, [
          this.makePathList(
            busWarnings.map((b) => ({
              path: b.path,
              meta: `${b.topAuthor} (${Math.round(b.topAuthorShare * 100)}%)`,
            }))
          ),
        ])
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
          ]
    );
    this.inspectorEl.appendChild(extSection);
  }

  private renderNodeInspector(
    report: RepoXrayReport,
    node: ModuleNode,
    blast: BlastRadiusReport
  ): void {
    const topCard = document.createElement('section');
    topCard.className = 'insp-section';

    const heading = document.createElement('div');
    heading.className = 'insp-heading';
    const label = document.createElement('span');
    label.textContent = 'Selected Module';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'btn btn-secondary';
    backBtn.style.height = '24px';
    backBtn.style.fontSize = '11px';
    backBtn.textContent = 'Overview';
    backBtn.addEventListener('click', () => this.selectNode(null));
    heading.append(label, backBtn);

    const title = document.createElement('h2');
    title.className = 'insp-title';
    title.textContent = node.path;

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
          ? `${Math.round(node.hotspot.hotspotScore)} (${node.hotspot.commits} commits)`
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

    topCard.append(heading, title, grid);
    this.inspectorEl.appendChild(topCard);

    // What-if Blast Radius Simulation Section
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
      ['Direct / Trans.', `${blast.directDependents.length} / ${blast.transitiveDependents.length}`],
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

    if (blast.directDependents.length === 0 && blast.transitiveDependents.length === 0) {
      blastSection.appendChild(this.makeEmpty('Leaf/root boundary: zero downstream dependents.'));
    } else {
      const items = [
        ...blast.directDependents.map((p) => ({ path: p, meta: 'd=1 direct' })),
        ...blast.transitiveDependents.map((t) => ({
          path: t.path,
          meta: `d=${t.distance} transitive`,
        })),
      ];
      blastSection.appendChild(this.makePathList(items));
    }
    this.inspectorEl.appendChild(blastSection);

    // Outgoing & Incoming edges
    const outgoing = report.edges.filter((e) => e.from === node.path);
    const incoming = report.edges.filter((e) => e.to === node.path);

    this.inspectorEl.appendChild(
      this.makeSection(
        `Dependencies (${outgoing.length})`,
        outgoing.length === 0
          ? [this.makeEmpty('No internal dependencies.')]
          : [
              this.makePathList(
                outgoing.map((e) => ({
                  path: e.to,
                  meta: `L${e.line}${e.isTypeOnly ? ' type' : ''}`,
                }))
              ),
            ]
      )
    );

    this.inspectorEl.appendChild(
      this.makeSection(
        `Dependents (${incoming.length})`,
        incoming.length === 0
          ? [this.makeEmpty('No internal dependents.')]
          : [
              this.makePathList(
                incoming.map((e) => ({
                  path: e.from,
                  meta: `L${e.line}${e.inCycle ? ' cycle' : ''}`,
                }))
              ),
            ]
      )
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

  private makePathList(items: Array<{ path: string; meta?: string }>): HTMLElement {
    const ul = document.createElement('ul');
    ul.className = 'insp-list';
    for (const item of items) {
      ul.appendChild(this.makePathListItem(item.path, item.meta));
    }
    return ul;
  }

  private makePathListItem(filePath: string, meta?: string): HTMLLIElement {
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
    btn.addEventListener('click', () => this.selectNode(filePath));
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
