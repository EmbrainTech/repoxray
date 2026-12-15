import { findStronglyConnectedComponents } from './graph.js';
import { basenamePosix, dirnamePosix } from './path_posix.js';
export function escapeXml(input) {
    return input
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}
function truncateLabel(text, maxLen) {
    if (text.length <= maxLen)
        return text;
    if (maxLen <= 3)
        return text.slice(0, maxLen);
    return '...' + text.slice(text.length - (maxLen - 3));
}
function langCssSuffix(lang) {
    switch (lang) {
        case 'typescript':
            return 'ts';
        case 'javascript':
            return 'js';
        case 'python':
            return 'py';
        case 'rust':
            return 'rs';
        case 'go':
            return 'go';
    }
}
function buildVisualGraph(report, maxVisibleNodes, highlightSet, includeHotspots) {
    if (report.nodes.length === 0) {
        return { nodes: [], edges: [], clustered: false };
    }
    if (report.nodes.length <= maxVisibleNodes) {
        const nodes = report.nodes.map((n) => ({
            id: n.path,
            label: basenamePosix(n.path),
            sublabel: n.directory ? `${n.directory}/` : 'root',
            language: n.language,
            inCycle: n.cycleId !== null,
            hotspotScore: includeHotspots ? (n.hotspot?.hotspotScore ?? 0) : 0,
            highlighted: highlightSet.has(n.path),
            isCluster: false,
            fileCount: 1,
            loc: n.loc,
        }));
        const seenEdge = new Set();
        const edges = [];
        for (const e of report.edges) {
            const key = `${e.from}\0${e.to}`;
            if (seenEdge.has(key))
                continue;
            seenEdge.add(key);
            edges.push({
                from: e.from,
                to: e.to,
                inCycle: e.inCycle,
                isTypeOnly: e.isTypeOnly,
            });
        }
        return { nodes, edges, clustered: false };
    }
    // Aggregate by directory, collapsing deepest directories until <= maxVisibleNodes
    const nodeClusterMap = new Map();
    const dirAssignments = new Map();
    for (const n of report.nodes) {
        const dir = n.directory || '(root)';
        dirAssignments.set(n.path, dir);
    }
    const getUniqueDirs = () => Array.from(new Set(dirAssignments.values())).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    while (getUniqueDirs().length > maxVisibleNodes) {
        const dirs = getUniqueDirs().filter((d) => d !== '(root)' && d.includes('/'));
        if (dirs.length === 0)
            break;
        // Merge deepest directories into their parent
        let maxDepth = 0;
        for (const d of dirs) {
            const depth = d.split('/').length;
            if (depth > maxDepth)
                maxDepth = depth;
        }
        for (const [filePath, dir] of dirAssignments) {
            if (dir !== '(root)' && dir.split('/').length === maxDepth) {
                const parent = dirnamePosix(dir);
                dirAssignments.set(filePath, parent === '.' ? '(root)' : parent);
            }
        }
    }
    for (const [filePath, dir] of dirAssignments) {
        nodeClusterMap.set(filePath, dir);
    }
    // Group stats per cluster
    const clusters = new Map();
    for (const n of report.nodes) {
        const cid = nodeClusterMap.get(n.path) ?? '(root)';
        let c = clusters.get(cid);
        if (!c) {
            c = {
                files: 0,
                loc: 0,
                inCycle: false,
                maxHotspot: 0,
                highlighted: false,
                langCounts: new Map(),
            };
            clusters.set(cid, c);
        }
        c.files++;
        c.loc += n.loc;
        if (n.cycleId !== null)
            c.inCycle = true;
        if (includeHotspots && (n.hotspot?.hotspotScore ?? 0) > c.maxHotspot) {
            c.maxHotspot = n.hotspot?.hotspotScore ?? 0;
        }
        if (highlightSet.has(n.path))
            c.highlighted = true;
        c.langCounts.set(n.language, (c.langCounts.get(n.language) ?? 0) + 1);
    }
    let clusterNodes = Array.from(clusters.entries())
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([cid, info]) => {
        let dominantLang = 'typescript';
        let bestCount = -1;
        for (const [lang, cnt] of info.langCounts) {
            if (cnt > bestCount) {
                bestCount = cnt;
                dominantLang = lang;
            }
        }
        return {
            id: cid,
            label: cid === '(root)' ? '(root)' : `${cid}/`,
            sublabel: `${info.files} files · ${info.loc} LOC`,
            language: dominantLang,
            inCycle: info.inCycle,
            hotspotScore: info.maxHotspot,
            highlighted: info.highlighted,
            isCluster: true,
            fileCount: info.files,
            loc: info.loc,
        };
    });
    if (clusterNodes.length > maxVisibleNodes) {
        clusterNodes.sort((a, b) => b.fileCount - a.fileCount || (a.id < b.id ? -1 : 1));
        clusterNodes = clusterNodes.slice(0, maxVisibleNodes);
    }
    const keptIds = new Set(clusterNodes.map((n) => n.id));
    const edgeMap = new Map();
    for (const e of report.edges) {
        const cf = nodeClusterMap.get(e.from);
        const ct = nodeClusterMap.get(e.to);
        if (!cf || !ct || cf === ct)
            continue;
        if (!keptIds.has(cf) || !keptIds.has(ct))
            continue;
        const key = `${cf}\0${ct}`;
        const existing = edgeMap.get(key);
        if (existing) {
            if (e.inCycle)
                existing.inCycle = true;
            if (!e.isTypeOnly)
                existing.isTypeOnly = false;
        }
        else {
            edgeMap.set(key, {
                from: cf,
                to: ct,
                inCycle: e.inCycle,
                isTypeOnly: e.isTypeOnly,
            });
        }
    }
    const edges = Array.from(edgeMap.values()).sort((a, b) => {
        if (a.from !== b.from)
            return a.from < b.from ? -1 : 1;
        return a.to < b.to ? -1 : a.to > b.to ? 1 : 0;
    });
    return { nodes: clusterNodes, edges, clustered: true };
}
function computeLayeredLayout(nodes, edges) {
    if (nodes.length === 0) {
        return { layers: [], nodeLayer: new Map() };
    }
    const nodeIds = nodes.map((n) => n.id);
    const sccs = findStronglyConnectedComponents(nodeIds, edges);
    const nodeToScc = new Map();
    for (const scc of sccs) {
        for (const id of scc.nodes) {
            nodeToScc.set(id, scc.id);
        }
    }
    for (const id of nodeIds) {
        if (!nodeToScc.has(id)) {
            nodeToScc.set(id, `singleton:${id}`);
        }
    }
    const compIds = Array.from(new Set(nodeToScc.values())).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    const compAdj = new Map();
    const inDeg = new Map();
    for (const c of compIds) {
        compAdj.set(c, new Set());
        inDeg.set(c, 0);
    }
    for (const e of edges) {
        const cu = nodeToScc.get(e.from);
        const cv = nodeToScc.get(e.to);
        if (!cu || !cv || cu === cv)
            continue;
        const set = compAdj.get(cu);
        if (!set.has(cv)) {
            set.add(cv);
            inDeg.set(cv, (inDeg.get(cv) ?? 0) + 1);
        }
    }
    // Kahn topological longest-path layering
    const queue = [];
    const compRank = new Map();
    for (const c of compIds) {
        compRank.set(c, 0);
        if ((inDeg.get(c) ?? 0) === 0) {
            queue.push(c);
        }
    }
    let head = 0;
    while (head < queue.length) {
        const u = queue[head++];
        const uRank = compRank.get(u) ?? 0;
        const neighbors = Array.from(compAdj.get(u) ?? []).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
        for (const v of neighbors) {
            if ((compRank.get(v) ?? 0) < uRank + 1) {
                compRank.set(v, uRank + 1);
            }
            const nextIn = (inDeg.get(v) ?? 1) - 1;
            inDeg.set(v, nextIn);
            if (nextIn === 0) {
                queue.push(v);
            }
        }
    }
    let maxRank = 0;
    const nodeLayer = new Map();
    for (const n of nodes) {
        const rank = compRank.get(nodeToScc.get(n.id)) ?? 0;
        nodeLayer.set(n.id, rank);
        if (rank > maxRank)
            maxRank = rank;
    }
    const layers = Array.from({ length: maxRank + 1 }, () => []);
    for (const n of nodes) {
        layers[nodeLayer.get(n.id)].push(n);
    }
    for (const layer of layers) {
        layer.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    // Barycenter heuristic (2 passes) to reduce edge crossings deterministically
    const outNeighbors = new Map();
    const inNeighbors = new Map();
    for (const n of nodes) {
        outNeighbors.set(n.id, []);
        inNeighbors.set(n.id, []);
    }
    for (const e of edges) {
        if (e.from !== e.to) {
            outNeighbors.get(e.from)?.push(e.to);
            inNeighbors.get(e.to)?.push(e.from);
        }
    }
    const orderPos = new Map();
    const refreshPos = () => {
        for (const layer of layers) {
            layer.forEach((n, idx) => orderPos.set(n.id, idx));
        }
    };
    refreshPos();
    for (let pass = 0; pass < 2; pass++) {
        for (let r = 1; r < layers.length; r++) {
            layers[r].sort((a, b) => {
                const bary = (id) => {
                    const preds = (inNeighbors.get(id) ?? []).filter((p) => (nodeLayer.get(p) ?? -1) < r);
                    if (preds.length === 0)
                        return orderPos.get(id) ?? 0;
                    const sum = preds.reduce((s, p) => s + (orderPos.get(p) ?? 0), 0);
                    return sum / preds.length;
                };
                const diff = bary(a.id) - bary(b.id);
                if (Math.abs(diff) > 1e-6)
                    return diff;
                return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
            });
            refreshPos();
        }
        for (let r = layers.length - 2; r >= 0; r--) {
            layers[r].sort((a, b) => {
                const bary = (id) => {
                    const succs = (outNeighbors.get(id) ?? []).filter((s) => (nodeLayer.get(s) ?? -1) > r);
                    if (succs.length === 0)
                        return orderPos.get(id) ?? 0;
                    const sum = succs.reduce((s, p) => s + (orderPos.get(p) ?? 0), 0);
                    return sum / succs.length;
                };
                const diff = bary(a.id) - bary(b.id);
                if (Math.abs(diff) > 1e-6)
                    return diff;
                return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
            });
            refreshPos();
        }
    }
    return { layers, nodeLayer };
}
function buildThemeCss(theme) {
    const lightTokens = `
    .rx-bg { fill: #ffffff; stroke: #d0d7de; stroke-width: 1; }
    .rx-header-bg { fill: #f6f8fa; stroke: #d0d7de; stroke-width: 1; }
    .rx-title { fill: #1f2328; font-size: 16px; font-weight: 700; }
    .rx-subtitle { fill: #59636e; font-size: 11px; font-weight: 500; }
    .rx-pill { fill: #eef2f6; stroke: #d0d7de; stroke-width: 1; }
    .rx-pill-warn { fill: #fff1f0; stroke: #cf222e; stroke-width: 1; }
    .rx-pill-text { fill: #1f2328; font-size: 11px; font-weight: 600; }
    .rx-pill-warn-text { fill: #cf222e; font-size: 11px; font-weight: 600; }
    .rx-node { fill: #ffffff; stroke: #afb8c1; stroke-width: 1.25; }
    .rx-node-cluster { fill: #f6f8fa; stroke: #8c959f; stroke-width: 1.25; stroke-dasharray: 4 2; }
    .rx-node-cycle { fill: #fff8f7; stroke: #cf222e; stroke-width: 1.75; }
    .rx-node-highlight { fill: #ddf4ff; stroke: #0969da; stroke-width: 2; }
    .rx-node-title { fill: #1f2328; font-size: 12px; font-weight: 600; }
    .rx-node-sub { fill: #59636e; font-size: 10px; }
    .rx-edge { fill: none; stroke: #8c959f; stroke-width: 1.25; opacity: 0.72; }
    .rx-edge-type { fill: none; stroke: #8c959f; stroke-width: 1.1; stroke-dasharray: 4 3; opacity: 0.65; }
    .rx-edge-cycle { fill: none; stroke: #cf222e; stroke-width: 1.75; opacity: 0.9; }
    .rx-arrow-normal { fill: #8c959f; }
    .rx-arrow-cycle { fill: #cf222e; }
    .rx-badge-hot { fill: #bf8700; }
    .rx-badge-text { fill: #ffffff; font-size: 9px; font-weight: 700; }
    .rx-legend-text { fill: #59636e; font-size: 10.5px; }
    .rx-lang-ts { fill: #3178c6; }
    .rx-lang-js { fill: #d4a72c; }
    .rx-lang-py { fill: #3572a5; }
    .rx-lang-rs { fill: #dea584; }
    .rx-lang-go { fill: #00add8; }
  `;
    const darkTokens = `
    .rx-bg { fill: #0d1117; stroke: #30363d; stroke-width: 1; }
    .rx-header-bg { fill: #161b22; stroke: #30363d; stroke-width: 1; }
    .rx-title { fill: #e6edf3; font-size: 16px; font-weight: 700; }
    .rx-subtitle { fill: #8b949e; font-size: 11px; font-weight: 500; }
    .rx-pill { fill: #21262d; stroke: #30363d; stroke-width: 1; }
    .rx-pill-warn { fill: #3b171b; stroke: #f85149; stroke-width: 1; }
    .rx-pill-text { fill: #e6edf3; font-size: 11px; font-weight: 600; }
    .rx-pill-warn-text { fill: #ff7b72; font-size: 11px; font-weight: 600; }
    .rx-node { fill: #161b22; stroke: #30363d; stroke-width: 1.25; }
    .rx-node-cluster { fill: #1c2128; stroke: #484f58; stroke-width: 1.25; stroke-dasharray: 4 2; }
    .rx-node-cycle { fill: #2b1417; stroke: #f85149; stroke-width: 1.75; }
    .rx-node-highlight { fill: #0c2d6b; stroke: #58a6ff; stroke-width: 2; }
    .rx-node-title { fill: #e6edf3; font-size: 12px; font-weight: 600; }
    .rx-node-sub { fill: #8b949e; font-size: 10px; }
    .rx-edge { fill: none; stroke: #6e7681; stroke-width: 1.25; opacity: 0.78; }
    .rx-edge-type { fill: none; stroke: #6e7681; stroke-width: 1.1; stroke-dasharray: 4 3; opacity: 0.7; }
    .rx-edge-cycle { fill: none; stroke: #f85149; stroke-width: 1.85; opacity: 0.95; }
    .rx-arrow-normal { fill: #6e7681; }
    .rx-arrow-cycle { fill: #f85149; }
    .rx-badge-hot { fill: #d29922; }
    .rx-badge-text { fill: #0d1117; font-size: 9px; font-weight: 700; }
    .rx-legend-text { fill: #8b949e; font-size: 10.5px; }
    .rx-lang-ts { fill: #58a6ff; }
    .rx-lang-js { fill: #e3b341; }
    .rx-lang-py { fill: #4b8bbe; }
    .rx-lang-rs { fill: #f0883e; }
    .rx-lang-go { fill: #39c5cf; }
  `;
    const baseTypography = `
    text { font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }
    .rx-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
  `;
    if (theme === 'light') {
        return `${baseTypography}\n${lightTokens}`;
    }
    if (theme === 'dark') {
        return `${baseTypography}\n${darkTokens}`;
    }
    return `${baseTypography}\n${lightTokens}\n@media (prefers-color-scheme: dark) {\n${darkTokens}\n}`;
}
export function renderArchitectureSvg(report, options = {}) {
    const theme = options.theme ?? 'auto';
    const maxVisibleNodes = Math.max(4, options.maxVisibleNodes ?? 36);
    const includeHotspots = options.includeHotspots ?? true;
    const highlightSet = new Set(options.highlightPaths ?? []);
    const titleText = options.title ?? `${report.repoName} · Architecture X-Ray`;
    const { nodes, edges, clustered } = buildVisualGraph(report, maxVisibleNodes, highlightSet, includeHotspots);
    const headerH = 68;
    const footerH = 34;
    const padX = 28;
    const padY = 22;
    const nodeW = 166;
    const nodeH = 48;
    const gapX = 26;
    const gapY = 44;
    const minWidth = Math.max(640, options.width ?? 960);
    if (nodes.length === 0) {
        const emptyH = 220;
        const css = buildThemeCss(theme);
        return [
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${minWidth} ${emptyH}" width="${minWidth}" height="${emptyH}" role="img" aria-label="${escapeXml(titleText)}">`,
            `  <style>${css}</style>`,
            `  <rect class="rx-bg" x="0.5" y="0.5" width="${minWidth - 1}" height="${emptyH - 1}" rx="12" />`,
            `  <rect class="rx-header-bg" x="0.5" y="0.5" width="${minWidth - 1}" height="${headerH}" rx="12" />`,
            `  <text class="rx-title" x="${padX}" y="30">${escapeXml(titleText)}</text>`,
            `  <text class="rx-subtitle" x="${padX}" y="50">Deterministic Static Architecture Card · Zero AI</text>`,
            `  <text class="rx-node-title" x="${minWidth / 2}" y="142" text-anchor="middle">No supported source modules found in repository.</text>`,
            `</svg>`,
        ].join('\n');
    }
    const { layers } = computeLayeredLayout(nodes, edges);
    // Wrap overly wide layers into rows of at most `maxPerRow` nodes
    const maxPerRow = Math.max(3, Math.floor((minWidth - padX * 2 + gapX) / (nodeW + gapX)));
    const visualRows = [];
    for (const layer of layers) {
        for (let i = 0; i < layer.length; i += maxPerRow) {
            visualRows.push(layer.slice(i, i + maxPerRow));
        }
    }
    const maxRowCols = visualRows.reduce((m, r) => Math.max(m, r.length), 1);
    const contentWidth = maxRowCols * nodeW + Math.max(0, maxRowCols - 1) * gapX + padX * 2;
    const width = Math.max(minWidth, contentWidth);
    const height = headerH +
        padY +
        visualRows.length * nodeH +
        Math.max(0, visualRows.length - 1) * gapY +
        padY +
        footerH;
    const pos = new Map();
    visualRows.forEach((row, rIdx) => {
        const rowW = row.length * nodeW + Math.max(0, row.length - 1) * gapX;
        const startX = (width - rowW) / 2;
        const y = headerH + padY + rIdx * (nodeH + gapY);
        row.forEach((node, cIdx) => {
            const x = startX + cIdx * (nodeW + gapX);
            pos.set(node.id, {
                x,
                y,
                cx: x + nodeW / 2,
                cy: y + nodeH / 2,
            });
        });
    });
    const activeLangs = Object.entries(report.summary.languages)
        .filter(([, count]) => count > 0)
        .map(([lang, count]) => `${lang}:${count}`)
        .join(' · ');
    const subtitle = clustered
        ? `Clustered view (${nodes.length} groups / ${report.summary.totalFiles} files) · ${activeLangs}`
        : `${report.summary.totalFiles} modules · ${report.summary.totalInternalEdges} edges · ${activeLangs}`;
    const pills = [
        { label: `${report.summary.totalFiles} files`, warn: false },
        { label: `${report.summary.totalLoc} LOC`, warn: false },
        { label: `${report.summary.totalInternalEdges} edges`, warn: false },
        {
            label: `${report.summary.cycleCount} cycles`,
            warn: report.summary.cycleCount > 0,
        },
    ];
    const lines = [];
    lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(titleText)}">`);
    lines.push(`  <defs>`);
    lines.push(`    <marker id="rx-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">`);
    lines.push(`      <path class="rx-arrow-normal" d="M 0 1.5 L 8 5 L 0 8.5 z" />`);
    lines.push(`    </marker>`);
    lines.push(`    <marker id="rx-arrow-cycle" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">`);
    lines.push(`      <path class="rx-arrow-cycle" d="M 0 1.5 L 8 5 L 0 8.5 z" />`);
    lines.push(`    </marker>`);
    lines.push(`  </defs>`);
    lines.push(`  <style>${buildThemeCss(theme)}</style>`);
    // Outer card + header
    lines.push(`  <rect class="rx-bg" x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" />`);
    lines.push(`  <rect class="rx-header-bg" x="0.5" y="0.5" width="${width - 1}" height="${headerH}" rx="12" />`);
    lines.push(`  <text class="rx-title" x="${padX}" y="30">${escapeXml(titleText)}</text>`);
    lines.push(`  <text class="rx-subtitle" x="${padX}" y="50">${escapeXml(subtitle)}</text>`);
    // Header stat pills right-aligned
    let pillRight = width - padX;
    for (let i = pills.length - 1; i >= 0; i--) {
        const p = pills[i];
        const pw = Math.max(72, p.label.length * 7 + 20);
        const px = pillRight - pw;
        const py = 21;
        lines.push(`  <rect class="${p.warn ? 'rx-pill-warn' : 'rx-pill'}" x="${px}" y="${py}" width="${pw}" height="24" rx="12" />`);
        lines.push(`  <text class="${p.warn ? 'rx-pill-warn-text' : 'rx-pill-text'} rx-mono" x="${px + pw / 2}" y="${py + 16}" text-anchor="middle">${escapeXml(p.label)}</text>`);
        pillRight = px - 8;
    }
    // Edges layer (drawn under nodes)
    lines.push(`  <g class="rx-edges">`);
    for (const e of edges) {
        const fromPos = pos.get(e.from);
        const toPos = pos.get(e.to);
        if (!fromPos || !toPos)
            continue;
        const edgeClass = e.inCycle
            ? 'rx-edge-cycle'
            : e.isTypeOnly
                ? 'rx-edge-type'
                : 'rx-edge';
        const marker = e.inCycle ? 'url(#rx-arrow-cycle)' : 'url(#rx-arrow)';
        if (e.from === e.to) {
            const sx = fromPos.x + nodeW;
            const sy = fromPos.cy - 8;
            const d = `M ${sx} ${sy} C ${sx + 28} ${sy - 20}, ${sx + 28} ${sy + 24}, ${sx} ${sy + 14}`;
            lines.push(`    <path class="${edgeClass}" d="${d}" marker-end="${marker}" />`);
            continue;
        }
        const downward = toPos.y > fromPos.y;
        const sameRow = Math.abs(toPos.y - fromPos.y) < 1;
        if (sameRow) {
            const goRight = toPos.cx >= fromPos.cx;
            const sx = goRight ? fromPos.x + nodeW : fromPos.x;
            const ex = goRight ? toPos.x : toPos.x + nodeW;
            const sy = fromPos.cy;
            const ey = toPos.cy;
            const arcLift = Math.min(34, Math.max(16, Math.abs(ex - sx) * 0.14));
            const d = `M ${sx} ${sy} C ${(sx + ex) / 2} ${sy - arcLift}, ${(sx + ex) / 2} ${ey - arcLift}, ${ex} ${ey}`;
            lines.push(`    <path class="${edgeClass}" d="${d}" marker-end="${marker}" />`);
        }
        else if (downward) {
            const sx = fromPos.cx;
            const sy = fromPos.y + nodeH;
            const ex = toPos.cx;
            const ey = toPos.y - 2;
            const midY = (sy + ey) / 2;
            const d = `M ${sx} ${sy} C ${sx} ${midY}, ${ex} ${midY}, ${ex} ${ey}`;
            lines.push(`    <path class="${edgeClass}" d="${d}" marker-end="${marker}" />`);
        }
        else {
            // Upward back-edge (cycle or reverse rank)
            const sx = fromPos.cx + 18;
            const sy = fromPos.y;
            const ex = toPos.cx + 18;
            const ey = toPos.y + nodeH + 2;
            const curveOffset = 34;
            const d = `M ${sx} ${sy} C ${sx + curveOffset} ${(sy + ey) / 2}, ${ex + curveOffset} ${(sy + ey) / 2}, ${ex} ${ey}`;
            lines.push(`    <path class="${edgeClass}" d="${d}" marker-end="${marker}" />`);
        }
    }
    lines.push(`  </g>`);
    // Nodes layer
    lines.push(`  <g class="rx-nodes">`);
    for (const node of nodes) {
        const p = pos.get(node.id);
        if (!p)
            continue;
        let rectClass = 'rx-node';
        if (node.highlighted)
            rectClass = 'rx-node-highlight';
        else if (node.inCycle)
            rectClass = 'rx-node-cycle';
        else if (node.isCluster)
            rectClass = 'rx-node-cluster';
        const label = escapeXml(truncateLabel(node.label, 19));
        const sublabel = escapeXml(truncateLabel(node.sublabel, 23));
        const langClass = `rx-lang-${langCssSuffix(node.language)}`;
        lines.push(`    <g>`);
        lines.push(`      <title>${escapeXml(`${node.id} (${node.language}, ${node.loc} LOC)`)}</title>`);
        lines.push(`      <rect class="${rectClass}" x="${p.x}" y="${p.y}" width="${nodeW}" height="${nodeH}" rx="8" />`);
        lines.push(`      <circle class="${langClass}" cx="${p.x + 14}" cy="${p.y + 18}" r="4.5" />`);
        lines.push(`      <text class="rx-node-title" x="${p.x + 25}" y="${p.y + 21}">${label}</text>`);
        lines.push(`      <text class="rx-node-sub rx-mono" x="${p.x + 12}" y="${p.y + 37}">${sublabel}</text>`);
        if (node.hotspotScore >= 50) {
            const bx = p.x + nodeW - 28;
            const by = p.y + 6;
            lines.push(`      <rect class="rx-badge-hot" x="${bx}" y="${by}" width="22" height="14" rx="7" />`);
            lines.push(`      <text class="rx-badge-text rx-mono" x="${bx + 11}" y="${by + 10}" text-anchor="middle">${Math.round(node.hotspotScore)}</text>`);
        }
        lines.push(`    </g>`);
    }
    lines.push(`  </g>`);
    // Footer legend
    const fy = height - 13;
    lines.push(`  <g class="rx-legend">`);
    lines.push(`    <circle class="rx-lang-ts" cx="${padX + 4}" cy="${fy - 3.5}" r="3.5" /><text class="rx-legend-text" x="${padX + 12}" y="${fy}">TS</text>`);
    lines.push(`    <circle class="rx-lang-js" cx="${padX + 42}" cy="${fy - 3.5}" r="3.5" /><text class="rx-legend-text" x="${padX + 50}" y="${fy}">JS</text>`);
    lines.push(`    <circle class="rx-lang-py" cx="${padX + 80}" cy="${fy - 3.5}" r="3.5" /><text class="rx-legend-text" x="${padX + 88}" y="${fy}">Py</text>`);
    lines.push(`    <circle class="rx-lang-rs" cx="${padX + 118}" cy="${fy - 3.5}" r="3.5" /><text class="rx-legend-text" x="${padX + 126}" y="${fy}">Rust</text>`);
    lines.push(`    <circle class="rx-lang-go" cx="${padX + 166}" cy="${fy - 3.5}" r="3.5" /><text class="rx-legend-text" x="${padX + 174}" y="${fy}">Go</text>`);
    lines.push(`    <line class="rx-edge-cycle" x1="${padX + 210}" y1="${fy - 3.5}" x2="${padX + 230}" y2="${fy - 3.5}" /><text class="rx-legend-text" x="${padX + 236}" y="${fy}">Cycle</text>`);
    lines.push(`    <text class="rx-legend-text" x="${width - padX}" y="${fy}" text-anchor="end">Generated by repoxray (zero-AI deterministic)</text>`);
    lines.push(`  </g>`);
    lines.push(`</svg>`);
    return lines.join('\n');
}
export const renderSvgCard = renderArchitectureSvg;
