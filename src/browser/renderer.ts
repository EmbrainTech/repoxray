import type {
  BlastRadiusReport,
  DependencyEdge,
  LanguageId,
  ModuleNode,
  RepoXrayReport,
  SvgRenderOptions,
} from '../core/types.js';

export interface ViewFilterState {
  cyclesOnly: boolean;
  showHotspots: boolean;
  languages: Set<LanguageId>;
  searchQuery: string;
  selectedPath: string | null;
}

export interface PositionedNode {
  node: ModuleNode;
  layer: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PositionedEdge {
  edge: DependencyEdge;
  pathD: string;
  isBackEdge: boolean;
}

export interface GraphLayout {
  nodes: PositionedNode[];
  edges: PositionedEdge[];
  width: number;
  height: number;
  truncatedToTop: boolean;
  totalMatchingNodes: number;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_INTERACTIVE_NODES = 160;
const NODE_W = 224;
const NODE_H = 56;
const COL_GAP = 104;
const ROW_GAP = 18;
const PAD_X = 48;
const PAD_Y = 48;

const LANG_LABELS: Record<LanguageId, string> = {
  typescript: 'TS',
  javascript: 'JS',
  python: 'PY',
  rust: 'RS',
  go: 'GO',
};

export function filterGraphForView(
  report: RepoXrayReport,
  state: ViewFilterState
): {
  nodes: ModuleNode[];
  edges: DependencyEdge[];
  matchingPaths: Set<string>;
  truncatedToTop: boolean;
  totalMatchingNodes: number;
} {
  const query = state.searchQuery.trim().toLowerCase();

  let candidateNodes = report.nodes.filter((n) => {
    if (state.languages.size > 0 && !state.languages.has(n.language)) {
      return false;
    }
    if (state.cyclesOnly && n.cycleId === null) {
      return false;
    }
    return true;
  });

  const matchingPaths = new Set<string>();
  if (query) {
    for (const n of candidateNodes) {
      if (
        n.path.toLowerCase().includes(query) ||
        n.directory.toLowerCase().includes(query) ||
        n.exports.some((e) => e.toLowerCase().includes(query))
      ) {
        matchingPaths.add(n.path);
      }
    }
  }

  const totalMatchingNodes = candidateNodes.length;
  let truncatedToTop = false;

  if (candidateNodes.length > MAX_INTERACTIVE_NODES) {
    truncatedToTop = true;
    candidateNodes = [...candidateNodes]
      .sort((a, b) => {
        const scoreA =
          (matchingPaths.has(a.path) ? 100_000 : 0) +
          (state.selectedPath === a.path ? 200_000 : 0) +
          (a.cycleId ? 1_000 : 0) +
          (a.hotspot?.hotspotScore ?? 0) * 5 +
          (a.inDegree + a.outDegree) * 10;
        const scoreB =
          (matchingPaths.has(b.path) ? 100_000 : 0) +
          (state.selectedPath === b.path ? 200_000 : 0) +
          (b.cycleId ? 1_000 : 0) +
          (b.hotspot?.hotspotScore ?? 0) * 5 +
          (b.inDegree + b.outDegree) * 10;
        if (scoreB !== scoreA) return scoreB - scoreA;
        return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
      })
      .slice(0, MAX_INTERACTIVE_NODES)
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  const visibleSet = new Set(candidateNodes.map((n) => n.path));
  const edges = report.edges.filter((e) => {
    if (!visibleSet.has(e.from) || !visibleSet.has(e.to)) return false;
    if (state.cyclesOnly && !e.inCycle) return false;
    return true;
  });

  return {
    nodes: candidateNodes,
    edges,
    matchingPaths,
    truncatedToTop,
    totalMatchingNodes,
  };
}

export function computeLayeredLayout(
  nodes: ModuleNode[],
  edges: DependencyEdge[],
  truncatedToTop = false,
  totalMatchingNodes = nodes.length
): GraphLayout {
  if (nodes.length === 0) {
    return {
      nodes: [],
      edges: [],
      width: 640,
      height: 320,
      truncatedToTop,
      totalMatchingNodes,
    };
  }

  const sortedNodes = [...nodes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const nodeIndex = new Map<string, number>();
  sortedNodes.forEach((n, idx) => nodeIndex.set(n.path, idx));

  const outAdj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const n of sortedNodes) {
    outAdj.set(n.path, []);
    inDegree.set(n.path, 0);
  }

  // Deduplicate directed edges for layout ranking
  const seenPairs = new Set<string>();
  for (const e of edges) {
    if (e.from === e.to) continue;
    const key = `${e.from}->${e.to}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    outAdj.get(e.from)?.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  // Iterative Kahn-style longest-path layering with deterministic cycle breaking
  const layerMap = new Map<string, number>();
  for (const n of sortedNodes) layerMap.set(n.path, 0);

  const remIn = new Map(inDegree);
  const visited = new Set<string>();
  const topoOrder: string[] = [];

  while (visited.size < sortedNodes.length) {
    const ready: string[] = [];
    for (const n of sortedNodes) {
      if (!visited.has(n.path) && (remIn.get(n.path) ?? 0) <= 0) {
        ready.push(n.path);
      }
    }

    let next: string;
    if (ready.length > 0) {
      next = ready[0];
    } else {
      // Break cycle deterministically by picking unvisited node with lowest remaining in-degree, then path
      let best: string | null = null;
      let bestDeg = Number.POSITIVE_INFINITY;
      for (const n of sortedNodes) {
        if (visited.has(n.path)) continue;
        const d = remIn.get(n.path) ?? 0;
        if (d < bestDeg) {
          bestDeg = d;
          best = n.path;
        }
      }
      next = best!;
    }

    visited.add(next);
    topoOrder.push(next);

    const curLayer = layerMap.get(next) ?? 0;
    for (const target of outAdj.get(next) ?? []) {
      if (!visited.has(target)) {
        const nextLayer = Math.max(layerMap.get(target) ?? 0, curLayer + 1);
        layerMap.set(target, nextLayer);
        remIn.set(target, Math.max(0, (remIn.get(target) ?? 1) - 1));
      }
    }
  }

  // Group into columns by layer
  let maxLayer = 0;
  for (const l of layerMap.values()) {
    if (l > maxLayer) maxLayer = l;
  }

  const columns: ModuleNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
  const nodeByPath = new Map(sortedNodes.map((n) => [n.path, n]));
  for (const p of topoOrder) {
    const n = nodeByPath.get(p);
    if (n) {
      columns[layerMap.get(p) ?? 0].push(n);
    }
  }

  // Initial sort by directory + path within each column
  for (const col of columns) {
    col.sort((a, b) => {
      if (a.directory !== b.directory) return a.directory < b.directory ? -1 : 1;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
  }

  // Two-pass barycenter ordering to reduce edge crossings
  const inAdj = new Map<string, string[]>();
  for (const n of sortedNodes) inAdj.set(n.path, []);
  for (const e of edges) {
    if (e.from !== e.to) inAdj.get(e.to)?.push(e.from);
  }

  for (let pass = 0; pass < 2; pass++) {
    const rowPos = new Map<string, number>();
    columns.forEach((col) => col.forEach((n, idx) => rowPos.set(n.path, idx)));

    for (let c = 1; c < columns.length; c++) {
      columns[c].sort((a, b) => {
        const baryA = computeBarycenter(inAdj.get(a.path) ?? [], rowPos);
        const baryB = computeBarycenter(inAdj.get(b.path) ?? [], rowPos);
        if (Math.abs(baryA - baryB) > 0.01) return baryA - baryB;
        return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
      });
    }
  }

  const maxRows = columns.reduce((m, c) => Math.max(m, c.length), 1);
  const contentHeight = maxRows * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP;
  const totalWidth = Math.max(680, PAD_X * 2 + columns.length * NODE_W + Math.max(0, columns.length - 1) * COL_GAP);
  const totalHeight = Math.max(360, PAD_Y * 2 + contentHeight);

  const posMap = new Map<string, PositionedNode>();
  const positionedNodes: PositionedNode[] = [];

  columns.forEach((col, colIdx) => {
    const colHeight = col.length * NODE_H + Math.max(0, col.length - 1) * ROW_GAP;
    const offsetY = PAD_Y + (contentHeight - colHeight) / 2;
    const x = PAD_X + colIdx * (NODE_W + COL_GAP);

    col.forEach((node, rowIdx) => {
      const y = offsetY + rowIdx * (NODE_H + ROW_GAP);
      const pn: PositionedNode = {
        node,
        layer: colIdx,
        x,
        y,
        width: NODE_W,
        height: NODE_H,
      };
      posMap.set(node.path, pn);
      positionedNodes.push(pn);
    });
  });

  const positionedEdges: PositionedEdge[] = [];
  for (const edge of edges) {
    const src = posMap.get(edge.from);
    const dst = posMap.get(edge.to);
    if (!src || !dst) continue;

    if (edge.from === edge.to) {
      const sx = src.x + src.width * 0.72;
      const sy = src.y;
      const pathD = `M ${sx} ${sy} C ${sx} ${sy - 34}, ${sx + 42} ${sy - 34}, ${sx + 30} ${sy}`;
      positionedEdges.push({ edge, pathD, isBackEdge: true });
      continue;
    }

    const isBackEdge = dst.layer <= src.layer;
    if (!isBackEdge) {
      const x1 = src.x + src.width;
      const y1 = src.y + src.height / 2;
      const x2 = dst.x;
      const y2 = dst.y + dst.height / 2;
      const dx = Math.max(36, (x2 - x1) * 0.48);
      const pathD = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      positionedEdges.push({ edge, pathD, isBackEdge: false });
    } else {
      // Back-edge: route smoothly via top/bottom arc so cycle edges stand out cleanly
      const x1 = src.x + src.width / 2;
      const y1 = src.y;
      const x2 = dst.x + dst.width / 2;
      const y2 = dst.y;
      const arcLift = Math.min(src.y, dst.y) - (36 + Math.abs(src.layer - dst.layer) * 14);
      const pathD = `M ${x1} ${y1} C ${x1} ${arcLift}, ${x2} ${arcLift}, ${x2} ${y2}`;
      positionedEdges.push({ edge, pathD, isBackEdge: true });
    }
  }

  return {
    nodes: positionedNodes,
    edges: positionedEdges,
    width: totalWidth,
    height: totalHeight,
    truncatedToTop,
    totalMatchingNodes,
  };
}

function computeBarycenter(neighbors: string[], rowPos: Map<string, number>): number {
  let sum = 0;
  let count = 0;
  for (const nb of neighbors) {
    const p = rowPos.get(nb);
    if (p !== undefined) {
      sum += p;
      count += 1;
    }
  }
  return count > 0 ? sum / count : 9999;
}

function formatShortName(filePath: string): { base: string; dir: string } {
  const idx = filePath.lastIndexOf('/');
  if (idx === -1) return { base: filePath, dir: '.' };
  return {
    base: filePath.slice(idx + 1),
    dir: filePath.slice(0, idx),
  };
}

function truncateMiddle(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const keep = Math.max(4, Math.floor((maxLen - 3) / 2));
  return `${text.slice(0, keep)}...${text.slice(text.length - keep)}`;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Produces a standalone, Camo-safe adaptive Light/Dark SVG export directly from the layout.
 * Zero <script>, zero foreignObject, zero inline presentation fill/stroke on themed elements.
 */
export function buildAdaptiveExportSvg(
  report: RepoXrayReport,
  options: SvgRenderOptions = {}
): string {
  const theme = options.theme ?? 'auto';
  const maxVisibleNodes = options.maxVisibleNodes ?? 48;
  const title = options.title ?? `${report.repoName} Architecture X-Ray`;

  const ranked = [...report.nodes]
    .sort((a, b) => {
      const sa = (a.cycleId ? 1000 : 0) + (a.hotspot?.hotspotScore ?? 0) * 5 + (a.inDegree + a.outDegree) * 10;
      const sb = (b.cycleId ? 1000 : 0) + (b.hotspot?.hotspotScore ?? 0) * 5 + (b.inDegree + b.outDegree) * 10;
      if (sb !== sa) return sb - sa;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    })
    .slice(0, maxVisibleNodes)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const visibleSet = new Set(ranked.map((n) => n.path));
  const edges = report.edges.filter((e) => visibleSet.has(e.from) && visibleSet.has(e.to));
  const layout = computeLayeredLayout(ranked, edges, report.nodes.length > ranked.length, report.nodes.length);

  const headerH = 56;
  const svgW = Math.max(options.width ?? layout.width, layout.width);
  const svgH = layout.height + headerH;

  const darkRules = `
  .rx-bg { fill: #0d1117; }
  .rx-header { fill: #161b22; stroke: #30363d; }
  .rx-title { fill: #f0f6fc; }
  .rx-subtitle { fill: #8b949e; }
  .rx-node-box { fill: #161b22; stroke: #30363d; }
  .rx-node-cycle { fill: #2b1418; stroke: #f85149; }
  .rx-node-hotspot { stroke: #d29922; }
  .rx-node-title { fill: #f0f6fc; }
  .rx-node-meta { fill: #8b949e; }
  .rx-edge { stroke: #58a6ff; stroke-opacity: 0.45; }
  .rx-edge-cycle { stroke: #f85149; stroke-opacity: 0.9; }
  .rx-arrow { fill: #58a6ff; }
  .rx-arrow-cycle { fill: #f85149; }
  `;

  const lightRules = `
  .rx-bg { fill: #ffffff; }
  .rx-header { fill: #f6f8fa; stroke: #d0d7de; }
  .rx-title { fill: #1f2328; }
  .rx-subtitle { fill: #57606a; }
  .rx-node-box { fill: #ffffff; stroke: #d0d7de; }
  .rx-node-cycle { fill: #fff5f5; stroke: #cf222e; }
  .rx-node-hotspot { stroke: #bf8700; }
  .rx-node-title { fill: #1f2328; }
  .rx-node-meta { fill: #57606a; }
  .rx-edge { stroke: #0969da; stroke-opacity: 0.42; }
  .rx-edge-cycle { stroke: #cf222e; stroke-opacity: 0.88; }
  .rx-arrow { fill: #0969da; }
  .rx-arrow-cycle { fill: #cf222e; }
  `;

  const themeCss =
    theme === 'dark'
      ? darkRules
      : theme === 'light'
        ? lightRules
        : `${lightRules}\n@media (prefers-color-scheme: dark) {${darkRules}}`;

  const edgeLines = layout.edges
    .map((pe) => {
      const cls = pe.edge.inCycle ? 'rx-edge-cycle' : 'rx-edge';
      const marker = pe.edge.inCycle ? 'url(#rx-arrow-cycle)' : 'url(#rx-arrow)';
      return `<path class="${cls}" d="${pe.pathD}" marker-end="${marker}" />`;
    })
    .join('\n');

  const nodeLines = layout.nodes
    .map((pn) => {
      const { base, dir } = formatShortName(pn.node.path);
      const classes = ['rx-node-box'];
      if (pn.node.cycleId) classes.push('rx-node-cycle');
      else if (options.includeHotspots !== false && (pn.node.hotspot?.hotspotScore ?? 0) >= 60) {
        classes.push('rx-node-hotspot');
      }
      const x = pn.x;
      const y = pn.y + headerH;
      const lang = LANG_LABELS[pn.node.language];
      const meta = `${lang} · ${pn.node.codeLines}L · in:${pn.node.inDegree} out:${pn.node.outDegree}`;
      return [
        `<g transform="translate(${x}, ${y})">`,
        `  <rect class="${classes.join(' ')}" width="${pn.width}" height="${pn.height}" rx="8" stroke-width="1.5" />`,
        `  <text class="rx-node-title" x="12" y="23" font-size="12.5" font-weight="600">${escapeXml(truncateMiddle(base, 24))}</text>`,
        `  <text class="rx-node-meta" x="12" y="41" font-size="10.5">${escapeXml(truncateMiddle(dir, 14))} · ${escapeXml(meta)}</text>`,
        `</g>`,
      ].join('\n');
    })
    .join('\n');

  const subtitle = `${report.summary.totalFiles} files · ${report.summary.totalInternalEdges} edges · ${report.summary.cycleCount} cycles · ${report.summary.totalCodeLines} code lines`;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" role="img" aria-label="${escapeXml(title)}">`,
    `<style>`,
    `  text { font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }`,
    `  .rx-header { stroke-width: 1; }`,
    `  .rx-edge { fill: none; stroke-width: 1.4; }`,
    `  .rx-edge-cycle { fill: none; stroke-width: 2; }`,
    themeCss,
    `</style>`,
    `<defs>`,
    `  <marker id="rx-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">`,
    `    <path class="rx-arrow" d="M 0 1.5 L 8.5 5 L 0 8.5 z" />`,
    `  </marker>`,
    `  <marker id="rx-arrow-cycle" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">`,
    `    <path class="rx-arrow-cycle" d="M 0 1.5 L 8.5 5 L 0 8.5 z" />`,
    `  </marker>`,
    `</defs>`,
    `<rect class="rx-bg" x="0" y="0" width="${svgW}" height="${svgH}" rx="10" />`,
    `<rect class="rx-header" x="12" y="10" width="${svgW - 24}" height="42" rx="8" />`,
    `<text class="rx-title" x="26" y="31" font-size="14" font-weight="700">${escapeXml(title)}</text>`,
    `<text class="rx-subtitle" x="26" y="45" font-size="11">${escapeXml(subtitle)}</text>`,
    `<g transform="translate(0, ${headerH})">`,
    edgeLines,
    `</g>`,
    nodeLines,
    `</svg>`,
  ].join('\n');
}

export interface ViewportCallbacks {
  onSelectNode: (path: string | null) => void;
  onZoomChange?: (scale: number) => void;
}

export class GraphViewportController {
  private readonly svg: SVGSVGElement;
  private readonly callbacks: ViewportCallbacks;
  private worldGroup: SVGGElement | null = null;
  private layout: GraphLayout | null = null;

  private tx = 0;
  private ty = 0;
  private scale = 1;

  private isDragging = false;
  private dragMoved = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private originTx = 0;
  private originTy = 0;

  constructor(svg: SVGSVGElement, callbacks: ViewportCallbacks) {
    this.svg = svg;
    this.callbacks = callbacks;
    this.bindEvents();
  }

  private bindEvents(): void {
    this.svg.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      this.isDragging = true;
      this.dragMoved = false;
      this.dragStartX = ev.clientX;
      this.dragStartY = ev.clientY;
      this.originTx = this.tx;
      this.originTy = this.ty;
      this.svg.setPointerCapture?.(ev.pointerId);
    });

    this.svg.addEventListener('pointermove', (ev) => {
      if (!this.isDragging) return;
      const dx = ev.clientX - this.dragStartX;
      const dy = ev.clientY - this.dragStartY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
        this.dragMoved = true;
      }
      if (this.dragMoved) {
        this.tx = this.originTx + dx;
        this.ty = this.originTy + dy;
        this.applyTransform();
      }
    });

    this.svg.addEventListener('pointerup', (ev) => {
      if (!this.isDragging) return;
      this.isDragging = false;
      this.svg.releasePointerCapture?.(ev.pointerId);

      if (!this.dragMoved) {
        const target = ev.target as Element | null;
        const nodeEl = target?.closest?.('[data-node-path]');
        if (nodeEl) {
          const path = nodeEl.getAttribute('data-node-path');
          if (path) {
            this.callbacks.onSelectNode(path);
            return;
          }
        }
        this.callbacks.onSelectNode(null);
      }
    });

    this.svg.addEventListener('pointercancel', () => {
      this.isDragging = false;
    });

    this.svg.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const target = ev.target as Element | null;
      const path = target?.getAttribute?.('data-node-path');
      if (path) {
        ev.preventDefault();
        this.callbacks.onSelectNode(path);
      }
    });

    this.svg.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault();
        const rect = this.svg.getBoundingClientRect();
        const px = ev.clientX - rect.left;
        const py = ev.clientY - rect.top;
        const factor = ev.deltaY < 0 ? 1.12 : 0.89;
        this.zoomAt(px, py, factor);
      },
      { passive: false }
    );
  }

  public render(
    report: RepoXrayReport,
    state: ViewFilterState,
    blast: BlastRadiusReport | null,
    preserveTransform = true
  ): GraphLayout {
    const filtered = filterGraphForView(report, state);
    const layout = computeLayeredLayout(
      filtered.nodes,
      filtered.edges,
      filtered.truncatedToTop,
      filtered.totalMatchingNodes
    );
    this.layout = layout;

    while (this.svg.firstChild) {
      this.svg.removeChild(this.svg.firstChild);
    }

    const defs = document.createElementNS(SVG_NS, 'defs');
    defs.appendChild(this.makeMarker('rx-vp-arrow', 'rx-vp-arrow-fill'));
    defs.appendChild(this.makeMarker('rx-vp-arrow-cycle', 'rx-vp-arrow-cycle-fill'));
    defs.appendChild(this.makeMarker('rx-vp-arrow-blast', 'rx-vp-arrow-blast-fill'));
    this.svg.appendChild(defs);

    const world = document.createElementNS(SVG_NS, 'g');
    world.setAttribute('class', 'rx-world');
    this.worldGroup = world;
    this.svg.appendChild(world);

    const directSet = new Set(blast?.directDependents ?? []);
    const transitiveSet = new Set((blast?.transitiveDependents ?? []).map((t) => t.path));
    const hasBlast = Boolean(state.selectedPath && blast);
    const hasSearch = state.searchQuery.trim().length > 0;

    // Edges layer
    const edgesGroup = document.createElementNS(SVG_NS, 'g');
    edgesGroup.setAttribute('class', 'rx-edges-layer');
    for (const pe of layout.edges) {
      const pathEl = document.createElementNS(SVG_NS, 'path');
      const classes = ['rx-vp-edge'];
      let markerId = 'url(#rx-vp-arrow)';

      if (pe.edge.inCycle) {
        classes.push('is-cycle');
        markerId = 'url(#rx-vp-arrow-cycle)';
      }

      if (hasBlast && state.selectedPath) {
        const involvesImpact =
          (pe.edge.to === state.selectedPath && directSet.has(pe.edge.from)) ||
          (directSet.has(pe.edge.to) && transitiveSet.has(pe.edge.from)) ||
          (transitiveSet.has(pe.edge.to) && transitiveSet.has(pe.edge.from)) ||
          pe.edge.from === state.selectedPath;
        if (involvesImpact) {
          classes.push('is-blast');
          markerId = 'url(#rx-vp-arrow-blast)';
        } else {
          classes.push('is-dimmed');
        }
      } else if (hasSearch) {
        if (!filtered.matchingPaths.has(pe.edge.from) && !filtered.matchingPaths.has(pe.edge.to)) {
          classes.push('is-dimmed');
        }
      }

      pathEl.setAttribute('class', classes.join(' '));
      pathEl.setAttribute('d', pe.pathD);
      pathEl.setAttribute('marker-end', markerId);

      const titleEl = document.createElementNS(SVG_NS, 'title');
      titleEl.textContent = `${pe.edge.from} -> ${pe.edge.to} (${pe.edge.specifier}, line ${pe.edge.line})`;
      pathEl.appendChild(titleEl);
      edgesGroup.appendChild(pathEl);
    }
    world.appendChild(edgesGroup);

    // Nodes layer
    const nodesGroup = document.createElementNS(SVG_NS, 'g');
    nodesGroup.setAttribute('class', 'rx-nodes-layer');

    for (const pn of layout.nodes) {
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('transform', `translate(${pn.x}, ${pn.y})`);
      g.setAttribute('data-node-path', pn.node.path);
      g.setAttribute('tabindex', '0');

      const classes = ['rx-vp-node', `lang-${pn.node.language}`];
      if (pn.node.cycleId) classes.push('is-cycle');
      if (state.showHotspots && (pn.node.hotspot?.hotspotScore ?? 0) >= 45) classes.push('is-hotspot');
      if (pn.node.hotspot?.busFactorRisk) classes.push('is-bus-risk');

      if (state.selectedPath === pn.node.path) {
        classes.push('is-selected');
      } else if (hasBlast) {
        if (directSet.has(pn.node.path)) classes.push('is-blast-direct');
        else if (transitiveSet.has(pn.node.path)) classes.push('is-blast-transitive');
        else classes.push('is-dimmed');
      } else if (hasSearch) {
        if (filtered.matchingPaths.has(pn.node.path)) classes.push('is-match');
        else classes.push('is-dimmed');
      }

      g.setAttribute('class', classes.join(' '));

      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('class', 'rx-vp-node-rect');
      rect.setAttribute('width', String(pn.width));
      rect.setAttribute('height', String(pn.height));
      rect.setAttribute('rx', '8');
      g.appendChild(rect);

      // Left language indicator bar (3px crisp stripe inside rounded card)
      const langDot = document.createElementNS(SVG_NS, 'circle');
      langDot.setAttribute('class', `rx-lang-dot lang-${pn.node.language}`);
      langDot.setAttribute('cx', '14');
      langDot.setAttribute('cy', '20');
      langDot.setAttribute('r', '4');
      g.appendChild(langDot);

      const { base, dir } = formatShortName(pn.node.path);
      const titleText = document.createElementNS(SVG_NS, 'text');
      titleText.setAttribute('class', 'rx-vp-node-title');
      titleText.setAttribute('x', '25');
      titleText.setAttribute('y', '24');
      titleText.textContent = truncateMiddle(base, 21);
      g.appendChild(titleText);

      const metaText = document.createElementNS(SVG_NS, 'text');
      metaText.setAttribute('class', 'rx-vp-node-meta');
      metaText.setAttribute('x', '12');
      metaText.setAttribute('y', '42');
      const hotInfo =
        state.showHotspots && pn.node.hotspot
          ? ` · H:${Math.round(pn.node.hotspot.hotspotScore)}`
          : '';
      metaText.textContent = `${truncateMiddle(dir, 14)} · in:${pn.node.inDegree} out:${pn.node.outDegree}${hotInfo}`;
      g.appendChild(metaText);

      // Optional badge (Cycle / Bus Factor)
      if (pn.node.cycleId || (state.showHotspots && pn.node.hotspot?.busFactorRisk)) {
        const badgeText = document.createElementNS(SVG_NS, 'text');
        badgeText.setAttribute('class', pn.node.cycleId ? 'rx-vp-badge-cycle' : 'rx-vp-badge-warn');
        badgeText.setAttribute('x', String(pn.width - 10));
        badgeText.setAttribute('y', '22');
        badgeText.setAttribute('text-anchor', 'end');
        badgeText.textContent = pn.node.cycleId ? 'CYCLE' : 'BUS!';
        g.appendChild(badgeText);
      }

      const tip = document.createElementNS(SVG_NS, 'title');
      tip.textContent = [
        pn.node.path,
        `Language: ${pn.node.language}`,
        `Code Lines: ${pn.node.codeLines} | Complexity: ${pn.node.complexity}`,
        `In-Degree: ${pn.node.inDegree} | Out-Degree: ${pn.node.outDegree}`,
        pn.node.hotspot ? `Hotspot: ${pn.node.hotspot.hotspotScore} (${pn.node.hotspot.commits} commits)` : '',
      ]
        .filter(Boolean)
        .join('\n');
      g.appendChild(tip);

      nodesGroup.appendChild(g);
    }
    world.appendChild(nodesGroup);

    if (!preserveTransform) {
      this.fitToView();
    } else {
      this.applyTransform();
    }

    return layout;
  }

  public fitToView(): void {
    if (!this.layout) return;
    const rect = this.svg.getBoundingClientRect();
    const viewW = Math.max(320, rect.width || 900);
    const viewH = Math.max(240, rect.height || 560);

    const sx = viewW / this.layout.width;
    const sy = viewH / this.layout.height;
    this.scale = Math.max(0.2, Math.min(1.15, Math.min(sx, sy) * 0.94));
    this.tx = (viewW - this.layout.width * this.scale) / 2;
    this.ty = (viewH - this.layout.height * this.scale) / 2;
    this.applyTransform();
  }

  public zoomIn(): void {
    const rect = this.svg.getBoundingClientRect();
    this.zoomAt(rect.width / 2 || 400, rect.height / 2 || 280, 1.2);
  }

  public zoomOut(): void {
    const rect = this.svg.getBoundingClientRect();
    this.zoomAt(rect.width / 2 || 400, rect.height / 2 || 280, 0.83);
  }

  private zoomAt(px: number, py: number, factor: number): void {
    const nextScale = Math.max(0.15, Math.min(3.5, this.scale * factor));
    const ratio = nextScale / this.scale;
    this.tx = px - (px - this.tx) * ratio;
    this.ty = py - (py - this.ty) * ratio;
    this.scale = nextScale;
    this.applyTransform();
  }

  private applyTransform(): void {
    if (this.worldGroup) {
      this.worldGroup.setAttribute(
        'transform',
        `translate(${this.tx.toFixed(2)}, ${this.ty.toFixed(2)}) scale(${this.scale.toFixed(4)})`
      );
    }
    this.callbacks.onZoomChange?.(this.scale);
  }

  private makeMarker(id: string, className: string): SVGMarkerElement {
    const marker = document.createElementNS(SVG_NS, 'marker');
    marker.setAttribute('id', id);
    marker.setAttribute('viewBox', '0 0 10 10');
    marker.setAttribute('refX', '9');
    marker.setAttribute('refY', '5');
    marker.setAttribute('markerWidth', '6');
    marker.setAttribute('markerHeight', '6');
    marker.setAttribute('orient', 'auto-start-reverse');
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('class', className);
    p.setAttribute('d', 'M 0 1.5 L 9 5 L 0 8.5 z');
    marker.appendChild(p);
    return marker;
  }
}
