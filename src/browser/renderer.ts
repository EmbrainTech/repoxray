import { renderArchitectureSvg } from '../core/index.js';
import type {
  BlastRadiusReport,
  DependencyEdge,
  LanguageId,
  ModuleNode,
  RepoXrayReport,
} from '../core/types.js';
import { dirnamePosix } from '../core/path_posix.js';

// Unified SVG export: always delegates directly to core Camo-safe renderer (zero duplicate code)
export { renderArchitectureSvg as buildAdaptiveExportSvg };

export type ExplorerViewMode = 'clusters' | 'files';

export interface ViewFilterState {
  viewMode: ExplorerViewMode;
  cyclesOnly: boolean;
  showHotspots: boolean;
  languages: Set<LanguageId>;
  searchQuery: string;
  selectedPaths: string[];
  focusedCluster: string | null;
}

export interface PositionedNode {
  node: ModuleNode;
  layer: number;
  x: number;
  y: number;
  width: number;
  height: number;
  isCluster?: boolean;
  clusterFileCount?: number;
}

export interface PositionedEdge {
  edge: DependencyEdge;
  pathD: string;
  isBackEdge: boolean;
  weight?: number;
}

export interface GraphLayout {
  nodes: PositionedNode[];
  edges: PositionedEdge[];
  width: number;
  height: number;
  truncatedToTop: boolean;
  totalMatchingNodes: number;
  isClustered: boolean;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_INTERACTIVE_NODES = 160;
const NODE_W = 220;
const NODE_H = 56;
const COL_GAP = 92;
const ROW_GAP = 16;
const PAD_X = 24;
const PAD_Y = 24;

export function classifyBlastEdge(
  edge: Pick<DependencyEdge, 'from' | 'to'>,
  selectedSet: Set<string>,
  directSet: Set<string>,
  downstreamAllSet: Set<string>,
): 'blast' | 'upstream' | 'other' {
  // Remember: `edge.from` imports `edge.to`.
  // Changing `edge.to` impacts `edge.from` (DOWNSTREAM blast radius).
  // Meanwhile, `edge.from in selectedSet` pointing to a non-impacted `edge.to` is an UPSTREAM dependency!
  const toInImpactChain = selectedSet.has(edge.to) || downstreamAllSet.has(edge.to);
  const fromIsDownstream = directSet.has(edge.from) || downstreamAllSet.has(edge.from);
  if (toInImpactChain && fromIsDownstream) {
    return 'blast';
  }
  if (selectedSet.has(edge.from) && !downstreamAllSet.has(edge.to)) {
    return 'upstream';
  }
  return 'other';
}

function buildClusteredReportView(
  nodes: ModuleNode[],
  edges: DependencyEdge[],
  maxClusters = 32,
): { nodes: ModuleNode[]; edges: DependencyEdge[]; clusterCounts: Map<string, number> } {
  const dirAssign = new Map<string, string>();
  for (const n of nodes) {
    dirAssign.set(n.path, n.directory || '(root)');
  }
  const getUnique = () => Array.from(new Set(dirAssign.values())).sort();
  while (getUnique().length > maxClusters) {
    const dirs = getUnique().filter((d) => d !== '(root)' && d.includes('/'));
    if (dirs.length === 0) break;
    let maxDepth = 0;
    for (const d of dirs) maxDepth = Math.max(maxDepth, d.split('/').length);
    for (const [fp, d] of dirAssign) {
      if (d !== '(root)' && d.split('/').length === maxDepth) {
        const parent = dirnamePosix(d);
        dirAssign.set(fp, parent === '.' ? '(root)' : parent);
      }
    }
  }

  const groups = new Map<
    string,
    {
      files: ModuleNode[];
      loc: number;
      codeLines: number;
      complexity: number;
      inCycle: boolean;
      maxHotspot: ModuleNode['hotspot'];
      langCounts: Map<LanguageId, number>;
    }
  >();

  for (const n of nodes) {
    const cid = dirAssign.get(n.path) ?? '(root)';
    let g = groups.get(cid);
    if (!g) {
      g = {
        files: [],
        loc: 0,
        codeLines: 0,
        complexity: 0,
        inCycle: false,
        maxHotspot: undefined,
        langCounts: new Map(),
      };
      groups.set(cid, g);
    }
    g.files.push(n);
    g.loc += n.loc;
    g.codeLines += n.codeLines;
    g.complexity += n.complexity;
    if (n.cycleId !== null) g.inCycle = true;
    if (n.hotspot && (!g.maxHotspot || n.hotspot.hotspotScore > g.maxHotspot.hotspotScore)) {
      g.maxHotspot = n.hotspot;
    }
    g.langCounts.set(n.language, (g.langCounts.get(n.language) ?? 0) + 1);
  }

  const edgeMap = new Map<string, DependencyEdge & { _w: number }>();
  for (const e of edges) {
    const cf = dirAssign.get(e.from);
    const ct = dirAssign.get(e.to);
    if (!cf || !ct || cf === ct) continue;
    const key = `${cf}\0${ct}`;
    const existing = edgeMap.get(key);
    if (existing) {
      existing._w++;
      if (e.inCycle) existing.inCycle = true;
      if (!e.isTypeOnly) existing.isTypeOnly = false;
    } else {
      edgeMap.set(key, {
        from: cf,
        to: ct,
        specifier: `${cf} -> ${ct}`,
        kind: 'static',
        line: 1,
        isTypeOnly: e.isTypeOnly,
        inCycle: e.inCycle,
        _w: 1,
      });
    }
  }

  const inDeg = new Map<string, number>();
  const outDeg = new Map<string, number>();
  for (const ce of edgeMap.values()) {
    outDeg.set(ce.from, (outDeg.get(ce.from) ?? 0) + ce._w);
    inDeg.set(ce.to, (inDeg.get(ce.to) ?? 0) + ce._w);
  }

  const clusterCounts = new Map<string, number>();
  const clusterNodes: ModuleNode[] = Array.from(groups.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([cid, g]) => {
      let dominantLang: LanguageId = 'typescript';
      let bestCnt = -1;
      for (const [l, cnt] of g.langCounts) {
        if (cnt > bestCnt) {
          bestCnt = cnt;
          dominantLang = l;
        }
      }
      clusterCounts.set(cid, g.files.length);
      return {
        path: cid,
        language: dominantLang,
        directory: cid,
        loc: g.loc,
        codeLines: g.codeLines,
        complexity: Math.round((g.complexity / Math.max(1, g.files.length)) * 10) / 10,
        inDegree: inDeg.get(cid) ?? 0,
        outDegree: outDeg.get(cid) ?? 0,
        cycleId: g.inCycle ? `cluster:${cid}` : null,
        externalImports: [],
        exports: [],
        ...(g.maxHotspot ? { hotspot: g.maxHotspot } : {}),
      };
    });

  const clusterEdges = Array.from(edgeMap.values()).sort((a, b) => {
    if (a.from !== b.from) return a.from < b.from ? -1 : 1;
    return a.to < b.to ? -1 : a.to > b.to ? 1 : 0;
  });

  return { nodes: clusterNodes, edges: clusterEdges, clusterCounts };
}

export function filterGraphForView(
  report: RepoXrayReport,
  state: ViewFilterState,
): {
  nodes: ModuleNode[];
  edges: DependencyEdge[];
  matchingPaths: Set<string>;
  truncatedToTop: boolean;
  totalMatchingNodes: number;
  isClustered: boolean;
  clusterCounts: Map<string, number>;
} {
  const query = state.searchQuery.trim().toLowerCase();
  const selectedSet = new Set(state.selectedPaths);

  let candidateNodes = report.nodes.filter((n) => {
    if (state.languages.size > 0 && !state.languages.has(n.language)) {
      return false;
    }
    if (state.cyclesOnly && n.cycleId === null) {
      return false;
    }
    if (state.focusedCluster && state.viewMode === 'files') {
      const dir = n.directory || '(root)';
      if (dir !== state.focusedCluster && !dir.startsWith(state.focusedCluster + '/')) {
        return false;
      }
    }
    return true;
  });

  const visibleRawSet = new Set(candidateNodes.map((n) => n.path));
  const rawEdges = report.edges.filter((e) => {
    if (!visibleRawSet.has(e.from) || !visibleRawSet.has(e.to)) return false;
    if (state.cyclesOnly && !e.inCycle) return false;
    return true;
  });

  if (state.viewMode === 'clusters' && candidateNodes.length > 0) {
    const clustered = buildClusteredReportView(candidateNodes, rawEdges, 36);
    const matchingPaths = new Set<string>();
    if (query) {
      for (const cn of clustered.nodes) {
        if (cn.path.toLowerCase().includes(query)) {
          matchingPaths.add(cn.path);
        }
      }
    }
    return {
      nodes: clustered.nodes,
      edges: clustered.edges,
      matchingPaths,
      truncatedToTop: false,
      totalMatchingNodes: candidateNodes.length,
      isClustered: true,
      clusterCounts: clustered.clusterCounts,
    };
  }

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
          (selectedSet.has(a.path) ? 200_000 : 0) +
          (a.cycleId ? 1_000 : 0) +
          (a.hotspot?.hotspotScore ?? 0) * 5 +
          (a.inDegree + a.outDegree) * 10;
        const scoreB =
          (matchingPaths.has(b.path) ? 100_000 : 0) +
          (selectedSet.has(b.path) ? 200_000 : 0) +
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
  const edges = rawEdges.filter((e) => visibleSet.has(e.from) && visibleSet.has(e.to));

  return {
    nodes: candidateNodes,
    edges,
    matchingPaths,
    truncatedToTop,
    totalMatchingNodes,
    isClustered: false,
    clusterCounts: new Map(),
  };
}

export function computeLayeredLayout(
  nodes: ModuleNode[],
  edges: DependencyEdge[],
  truncatedToTop = false,
  totalMatchingNodes = nodes.length,
  isClustered = false,
  clusterCounts: Map<string, number> = new Map(),
): GraphLayout {
  if (nodes.length === 0) {
    return {
      nodes: [],
      edges: [],
      width: 640,
      height: 320,
      truncatedToTop,
      totalMatchingNodes,
      isClustered,
    };
  }

  const sortedNodes = [...nodes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const outAdj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const n of sortedNodes) {
    outAdj.set(n.path, []);
    inDegree.set(n.path, 0);
  }

  const seenPairs = new Set<string>();
  for (const e of edges) {
    if (e.from === e.to) continue;
    const key = `${e.from}->${e.to}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    outAdj.get(e.from)?.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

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

  let maxLayer = 0;
  for (const l of layerMap.values()) {
    if (l > maxLayer) maxLayer = l;
  }

  const columns: ModuleNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
  const nodeByPath = new Map(sortedNodes.map((n) => [n.path, n]));
  for (const p of topoOrder) {
    const n = nodeByPath.get(p);
    if (n) columns[layerMap.get(p) ?? 0].push(n);
  }

  for (const col of columns) {
    col.sort((a, b) => {
      if (a.directory !== b.directory) return a.directory < b.directory ? -1 : 1;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
  }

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
  const totalWidth = Math.max(
    520,
    PAD_X * 2 + columns.length * NODE_W + Math.max(0, columns.length - 1) * COL_GAP,
  );
  const totalHeight = Math.max(280, PAD_Y * 2 + contentHeight);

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
        isCluster: isClustered,
        clusterFileCount: clusterCounts.get(node.path),
      };
      posMap.set(node.path, pn);
      positionedNodes.push(pn);
    });
  });

  // Spread forward-edge ports vertically along right/left edges so arrows never pile onto 1 pixel
  const outRightMap = new Map<string, DependencyEdge[]>();
  const inLeftMap = new Map<string, DependencyEdge[]>();
  for (const edge of edges) {
    const src = posMap.get(edge.from);
    const dst = posMap.get(edge.to);
    if (!src || !dst || edge.from === edge.to) continue;
    if (dst.layer > src.layer) {
      const o = outRightMap.get(edge.from) ?? [];
      o.push(edge);
      outRightMap.set(edge.from, o);
      const i = inLeftMap.get(edge.to) ?? [];
      i.push(edge);
      inLeftMap.set(edge.to, i);
    }
  }
  for (const list of outRightMap.values()) {
    list.sort((a, b) => (posMap.get(a.to)?.y ?? 0) - (posMap.get(b.to)?.y ?? 0));
  }
  for (const list of inLeftMap.values()) {
    list.sort((a, b) => (posMap.get(a.from)?.y ?? 0) - (posMap.get(b.from)?.y ?? 0));
  }
  const spreadY = (y: number, h: number, idx: number, total: number): number => {
    if (total <= 1) return y + h / 2;
    const m = 10;
    return y + m + ((h - m * 2) * (idx + 0.5)) / total;
  };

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
      const outList = outRightMap.get(edge.from) ?? [edge];
      const inList = inLeftMap.get(edge.to) ?? [edge];
      const x1 = src.x + src.width;
      const y1 = spreadY(src.y, src.height, outList.indexOf(edge), outList.length);
      const x2 = dst.x;
      const y2 = spreadY(dst.y, dst.height, inList.indexOf(edge), inList.length);
      const dx = Math.max(34, (x2 - x1) * 0.45);
      const pathD = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      positionedEdges.push({ edge, pathD, isBackEdge: false });
    } else {
      const x1 = src.x + src.width / 2;
      const y1 = src.y;
      const x2 = dst.x + dst.width / 2;
      const y2 = dst.y;
      const arcLift = Math.min(src.y, dst.y) - (32 + Math.abs(src.layer - dst.layer) * 14);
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
    isClustered,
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

export interface ViewportCallbacks {
  onSelectNode: (path: string | null, shiftKey: boolean, isCluster: boolean) => void;
  onZoomChange?: (scale: number) => void;
}

export class GraphViewportController {
  private readonly svg: SVGSVGElement;
  private readonly minimapSvg: SVGSVGElement | null;
  private readonly callbacks: ViewportCallbacks;
  private worldGroup: SVGGElement | null = null;
  private minimapViewportRect: SVGRectElement | null = null;
  private layout: GraphLayout | null = null;
  private minimapScale = 1;
  private minimapOffsetX = 0;
  private minimapOffsetY = 0;

  private tx = 0;
  private ty = 0;
  private scale = 1;

  private isDragging = false;
  private dragMoved = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private originTx = 0;
  private originTy = 0;
  private pointerDownNodePath: string | null = null;
  private pointerDownIsCluster = false;

  constructor(
    svg: SVGSVGElement,
    callbacks: ViewportCallbacks,
    minimapSvg: SVGSVGElement | null = null,
  ) {
    this.svg = svg;
    this.minimapSvg = minimapSvg;
    this.callbacks = callbacks;
    this.bindEvents();
  }

  private bindEvents(): void {
    this.svg.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      // Record target node BEFORE any pointer capture (setPointerCapture retargets pointerup to this.svg!)
      const target = ev.target as Element | null;
      const nodeEl = target?.closest?.('[data-node-path]');
      this.pointerDownNodePath = nodeEl?.getAttribute('data-node-path') ?? null;
      this.pointerDownIsCluster = nodeEl?.getAttribute('data-is-cluster') === 'true';

      this.isDragging = true;
      this.dragMoved = false;
      this.dragStartX = ev.clientX;
      this.dragStartY = ev.clientY;
      this.originTx = this.tx;
      this.originTy = this.ty;
    });

    this.svg.addEventListener('pointermove', (ev) => {
      if (!this.isDragging) return;
      const dx = ev.clientX - this.dragStartX;
      const dy = ev.clientY - this.dragStartY;
      if (!this.dragMoved && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
        this.dragMoved = true;
        this.svg.setPointerCapture?.(ev.pointerId);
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
      if (this.dragMoved) {
        try {
          this.svg.releasePointerCapture?.(ev.pointerId);
        } catch {
          // Ignore release mismatch
        }
      } else {
        let clickedPath = this.pointerDownNodePath;
        let clickedCluster = this.pointerDownIsCluster;
        if (!clickedPath) {
          const target = ev.target as Element | null;
          const nodeEl = target?.closest?.('[data-node-path]');
          clickedPath = nodeEl?.getAttribute('data-node-path') ?? null;
          clickedCluster = nodeEl?.getAttribute('data-is-cluster') === 'true';
        }
        this.callbacks.onSelectNode(clickedPath, ev.shiftKey, clickedCluster);
      }
      this.pointerDownNodePath = null;
      this.pointerDownIsCluster = false;
    });

    this.svg.addEventListener('pointercancel', () => {
      this.isDragging = false;
      this.pointerDownNodePath = null;
    });

    this.svg.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const target = ev.target as Element | null;
      const path = target?.getAttribute?.('data-node-path');
      const isCluster = target?.getAttribute?.('data-is-cluster') === 'true';
      if (path) {
        ev.preventDefault();
        this.callbacks.onSelectNode(path, ev.shiftKey, isCluster);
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
      { passive: false },
    );

    if (this.minimapSvg) {
      this.minimapSvg.addEventListener('pointerdown', (ev) => {
        if (!this.layout) return;
        const mmRect = this.minimapSvg!.getBoundingClientRect();
        const mx = ev.clientX - mmRect.left;
        const my = ev.clientY - mmRect.top;
        const worldX = (mx - this.minimapOffsetX) / this.minimapScale;
        const worldY = (my - this.minimapOffsetY) / this.minimapScale;
        const viewRect = this.svg.getBoundingClientRect();
        this.tx = viewRect.width / 2 - worldX * this.scale;
        this.ty = viewRect.height / 2 - worldY * this.scale;
        this.applyTransform();
      });
    }
  }

  public render(
    report: RepoXrayReport,
    state: ViewFilterState,
    blast: BlastRadiusReport | null,
    preserveTransform = true,
  ): GraphLayout {
    const filtered = filterGraphForView(report, state);
    const layout = computeLayeredLayout(
      filtered.nodes,
      filtered.edges,
      filtered.truncatedToTop,
      filtered.totalMatchingNodes,
      filtered.isClustered,
      filtered.clusterCounts,
    );
    this.layout = layout;

    while (this.svg.firstChild) {
      this.svg.removeChild(this.svg.firstChild);
    }

    const defs = document.createElementNS(SVG_NS, 'defs');
    defs.appendChild(this.makeMarker('rx-vp-arrow', 'rx-vp-arrow-fill'));
    defs.appendChild(this.makeMarker('rx-vp-arrow-cycle', 'rx-vp-arrow-cycle-fill'));
    defs.appendChild(this.makeMarker('rx-vp-arrow-blast', 'rx-vp-arrow-blast-fill'));
    defs.appendChild(this.makeMarker('rx-vp-arrow-upstream', 'rx-vp-arrow-upstream-fill'));
    this.svg.appendChild(defs);

    const world = document.createElementNS(SVG_NS, 'g');
    world.setAttribute('class', 'rx-world');
    this.worldGroup = world;
    this.svg.appendChild(world);

    const selectedSet = new Set(state.selectedPaths);
    const directSet = new Set(blast?.directDependents ?? []);
    const transitiveOnlySet = new Set(
      (blast?.transitiveDependents ?? [])
        .filter((t) => t.distance >= 2 && !directSet.has(t.path))
        .map((t) => t.path),
    );
    const downstreamAllSet = new Set<string>([...directSet, ...transitiveOnlySet]);
    const hasBlast = Boolean(!layout.isClustered && selectedSet.size > 0 && blast);
    const hasSearch = state.searchQuery.trim().length > 0;

    // Identify upstream dependency nodes of selected paths (distinct from downstream blast!)
    const upstreamNodeSet = new Set<string>();
    if (hasBlast) {
      for (const pe of layout.edges) {
        if (selectedSet.has(pe.edge.from) && !selectedSet.has(pe.edge.to) && !downstreamAllSet.has(pe.edge.to)) {
          upstreamNodeSet.add(pe.edge.to);
        }
      }
    }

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
      } else if (pe.edge.isTypeOnly) {
        classes.push('is-type-only');
      }

      if (hasBlast) {
        const edgeRole = classifyBlastEdge(pe.edge, selectedSet, directSet, downstreamAllSet);
        if (edgeRole === 'blast') {
          classes.push('is-blast');
          markerId = 'url(#rx-vp-arrow-blast)';
        } else if (edgeRole === 'upstream') {
          classes.push('is-upstream');
          markerId = 'url(#rx-vp-arrow-upstream)';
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
      titleEl.textContent = `${pe.edge.from} -> ${pe.edge.to}${pe.edge.isTypeOnly ? ' [type-only]' : ''}${pe.edge.inCycle ? ' [cycle]' : ''}`;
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
      g.setAttribute('data-is-cluster', String(Boolean(pn.isCluster)));
      g.setAttribute('tabindex', '0');

      const classes = ['rx-vp-node', `lang-${pn.node.language}`];
      if (pn.isCluster) classes.push('is-cluster');
      if (pn.node.cycleId) classes.push('is-cycle');
      if (state.showHotspots && (pn.node.hotspot?.hotspotScore ?? 0) >= 25) {
        classes.push('is-hotspot');
      }
      if (pn.node.hotspot?.busFactorRisk) classes.push('is-bus-risk');

      if (!pn.isCluster && selectedSet.has(pn.node.path)) {
        classes.push('is-selected');
      } else if (hasBlast) {
        if (directSet.has(pn.node.path)) classes.push('is-blast-direct');
        else if (transitiveOnlySet.has(pn.node.path)) classes.push('is-blast-transitive');
        else if (upstreamNodeSet.has(pn.node.path)) classes.push('is-upstream-node');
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

      const langDot = document.createElementNS(SVG_NS, 'circle');
      langDot.setAttribute('class', `rx-lang-dot lang-${pn.node.language}`);
      langDot.setAttribute('cx', '14');
      langDot.setAttribute('cy', '20');
      langDot.setAttribute('r', '4');
      g.appendChild(langDot);

      const hasBadge =
        Boolean(pn.node.cycleId) ||
        (state.showHotspots && (pn.node.hotspot?.hotspotScore ?? 0) >= 25);
      const maxTitleLen = hasBadge ? 17 : 22;

      const titleText = document.createElementNS(SVG_NS, 'text');
      titleText.setAttribute('class', 'rx-vp-node-title');
      titleText.setAttribute('x', '25');
      titleText.setAttribute('y', '24');
      if (pn.isCluster) {
        const label = pn.node.path === '(root)' ? '(root)' : `${pn.node.path}/`;
        titleText.textContent = truncateMiddle(label, maxTitleLen);
      } else {
        const { base } = formatShortName(pn.node.path);
        titleText.textContent = truncateMiddle(base, maxTitleLen);
      }
      g.appendChild(titleText);

      const metaText = document.createElementNS(SVG_NS, 'text');
      metaText.setAttribute('class', 'rx-vp-node-meta');
      metaText.setAttribute('x', '12');
      metaText.setAttribute('y', '42');
      if (pn.isCluster) {
        const count = pn.clusterFileCount ?? 1;
        metaText.textContent = `${count} file${count === 1 ? '' : 's'} · ${pn.node.codeLines.toLocaleString()}L · in:${pn.node.inDegree} out:${pn.node.outDegree}`;
      } else {
        const { dir } = formatShortName(pn.node.path);
        const hotInfo =
          state.showHotspots && pn.node.hotspot && pn.node.hotspot.hotspotScore >= 10
            ? ` · H:${Math.round(pn.node.hotspot.hotspotScore)}`
            : '';
        metaText.textContent = `${truncateMiddle(dir, 14)} · in:${pn.node.inDegree} out:${pn.node.outDegree}${hotInfo}`;
      }
      g.appendChild(metaText);

      if (pn.node.cycleId) {
        const badgeText = document.createElementNS(SVG_NS, 'text');
        badgeText.setAttribute('class', 'rx-vp-badge-cycle');
        badgeText.setAttribute('x', String(pn.width - 10));
        badgeText.setAttribute('y', '22');
        badgeText.setAttribute('text-anchor', 'end');
        badgeText.textContent = 'CYCLE';
        g.appendChild(badgeText);
      } else if (state.showHotspots && (pn.node.hotspot?.hotspotScore ?? 0) >= 25) {
        const badgeText = document.createElementNS(SVG_NS, 'text');
        badgeText.setAttribute('class', 'rx-vp-badge-warn');
        badgeText.setAttribute('x', String(pn.width - 10));
        badgeText.setAttribute('y', '22');
        badgeText.setAttribute('text-anchor', 'end');
        badgeText.textContent = pn.node.hotspot?.busFactorRisk
          ? 'BUS!'
          : `H${Math.round(pn.node.hotspot?.hotspotScore ?? 0)}`;
        g.appendChild(badgeText);
      }

      const tip = document.createElementNS(SVG_NS, 'title');
      tip.textContent = pn.isCluster
        ? `${pn.node.path} (${pn.clusterFileCount ?? 1} files, click to inspect/drill into module)`
        : [
            pn.node.path,
            `Language: ${pn.node.language}`,
            `Code Lines: ${pn.node.codeLines} | Complexity: ${pn.node.complexity}`,
            `In-Degree: ${pn.node.inDegree} | Out-Degree: ${pn.node.outDegree}`,
            pn.node.hotspot
              ? `Hotspot: ${pn.node.hotspot.hotspotScore} (${pn.node.hotspot.commits} commits)`
              : '',
            'Tip: Shift+Click to simulate multi-file PR blast radius',
          ]
            .filter(Boolean)
            .join('\n');
      g.appendChild(tip);

      nodesGroup.appendChild(g);
    }
    world.appendChild(nodesGroup);

    this.renderMinimap(layout, selectedSet, downstreamAllSet);

    if (!preserveTransform) {
      this.fitToView();
    } else {
      this.applyTransform();
    }

    return layout;
  }

  private renderMinimap(
    layout: GraphLayout,
    selectedSet: Set<string>,
    downstreamAllSet: Set<string>,
  ): void {
    if (!this.minimapSvg) return;
    while (this.minimapSvg.firstChild) {
      this.minimapSvg.removeChild(this.minimapSvg.firstChild);
    }
    if (layout.nodes.length === 0) {
      this.minimapViewportRect = null;
      return;
    }

    const mmW = 164;
    const mmH = 104;
    const pad = 6;
    const sx = (mmW - pad * 2) / Math.max(1, layout.width);
    const sy = (mmH - pad * 2) / Math.max(1, layout.height);
    this.minimapScale = Math.min(sx, sy);
    this.minimapOffsetX = (mmW - layout.width * this.minimapScale) / 2;
    this.minimapOffsetY = (mmH - layout.height * this.minimapScale) / 2;

    for (const pn of layout.nodes) {
      const r = document.createElementNS(SVG_NS, 'rect');
      r.setAttribute('x', String(this.minimapOffsetX + pn.x * this.minimapScale));
      r.setAttribute('y', String(this.minimapOffsetY + pn.y * this.minimapScale));
      r.setAttribute('width', String(Math.max(2, pn.width * this.minimapScale)));
      r.setAttribute('height', String(Math.max(1.5, pn.height * this.minimapScale)));
      r.setAttribute('rx', '1');
      let cls = 'mm-node';
      if (selectedSet.has(pn.node.path)) cls = 'mm-node is-selected';
      else if (downstreamAllSet.has(pn.node.path)) cls = 'mm-node is-blast';
      else if (pn.node.cycleId) cls = 'mm-node is-cycle';
      r.setAttribute('class', cls);
      this.minimapSvg.appendChild(r);
    }

    const vp = document.createElementNS(SVG_NS, 'rect');
    vp.setAttribute('class', 'mm-viewport');
    vp.setAttribute('rx', '2');
    this.minimapSvg.appendChild(vp);
    this.minimapViewportRect = vp;
  }

  private updateMinimapViewport(): void {
    if (!this.minimapViewportRect || !this.layout) return;
    const rect = this.svg.getBoundingClientRect();
    const viewW = Math.max(1, rect.width || 900);
    const viewH = Math.max(1, rect.height || 560);
    const wx = -this.tx / this.scale;
    const wy = -this.ty / this.scale;
    const ww = viewW / this.scale;
    const wh = viewH / this.scale;

    this.minimapViewportRect.setAttribute(
      'x',
      String(this.minimapOffsetX + wx * this.minimapScale),
    );
    this.minimapViewportRect.setAttribute(
      'y',
      String(this.minimapOffsetY + wy * this.minimapScale),
    );
    this.minimapViewportRect.setAttribute('width', String(Math.max(8, ww * this.minimapScale)));
    this.minimapViewportRect.setAttribute('height', String(Math.max(6, wh * this.minimapScale)));
  }

  public panToNode(nodePath: string): void {
    if (!this.layout) return;
    const pn = this.layout.nodes.find((n) => n.node.path === nodePath);
    if (!pn) return;
    const rect = this.svg.getBoundingClientRect();
    const viewW = Math.max(320, rect.width || 900);
    const viewH = Math.max(240, rect.height || 560);
    const targetScale = Math.max(this.scale, 0.85);
    this.scale = Math.min(1.6, targetScale);
    const cx = pn.x + pn.width / 2;
    const cy = pn.y + pn.height / 2;
    this.tx = viewW / 2 - cx * this.scale;
    this.ty = viewH / 2 - cy * this.scale;
    this.applyTransform();
  }

  public fitToView(): void {
    if (!this.layout) return;
    const rect = this.svg.getBoundingClientRect();
    const viewW = Math.max(320, rect.width || 900);
    const viewH = Math.max(240, rect.height || 560);

    const sx = viewW / this.layout.width;
    const sy = viewH / this.layout.height;
    this.scale = Math.max(0.18, Math.min(1.45, Math.min(sx, sy) * 0.96));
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
    this.zoomAt(rect.width / 2 || 400, rect.height / 2 || 280, 0.82);
  }

  private zoomAt(px: number, py: number, factor: number): void {
    const nextScale = Math.max(0.15, Math.min(3, this.scale * factor));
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
        `translate(${this.tx.toFixed(1)}, ${this.ty.toFixed(1)}) scale(${this.scale.toFixed(3)})`,
      );
    }
    this.callbacks.onZoomChange?.(this.scale);
    this.updateMinimapViewport();
  }

  private makeMarker(id: string, fillClass: string): SVGMarkerElement {
    const marker = document.createElementNS(SVG_NS, 'marker');
    marker.setAttribute('id', id);
    marker.setAttribute('viewBox', '0 0 10 10');
    marker.setAttribute('refX', '8.5');
    marker.setAttribute('refY', '5');
    marker.setAttribute('markerWidth', '6');
    marker.setAttribute('markerHeight', '6');
    marker.setAttribute('orient', 'auto-start-reverse');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('class', fillClass);
    path.setAttribute('d', 'M 0 1.5 L 8.5 5 L 0 8.5 z');
    marker.appendChild(path);
    return marker;
  }
}
