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
/**
 * Middle-truncation preserves both leading directory/module context and file extension
 * (e.g. `src/core/...ts`, never `...r_bundle.test.ts`).
 */
export function truncateMiddle(text, maxLen) {
    if (text.length <= maxLen)
        return text;
    if (maxLen <= 4)
        return text.slice(0, maxLen);
    const avail = maxLen - 3;
    const head = Math.ceil(avail * 0.58);
    const tail = avail - head;
    return `${text.slice(0, head)}...${text.slice(text.length - tail)}`;
}
function truncateTail(text, maxLen) {
    if (text.length <= maxLen)
        return text;
    if (maxLen <= 3)
        return text.slice(0, maxLen);
    return `${text.slice(0, maxLen - 3)}...`;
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
function healthPillClasses(grade) {
    if (grade === 'A+' || grade === 'A' || grade === 'A-') {
        return { rect: 'rx-pill-ok', text: 'rx-pill-ok-text' };
    }
    if (grade === 'B+' || grade === 'B' || grade === 'C') {
        return { rect: 'rx-pill-mid', text: 'rx-pill-mid-text' };
    }
    return { rect: 'rx-pill-warn', text: 'rx-pill-warn-text' };
}
function buildVisualGraph(report, maxVisibleNodes, detail, highlightSet, includeHotspots) {
    if (report.nodes.length === 0) {
        return { nodes: [], edges: [], clustered: false };
    }
    const autoClusterThreshold = Math.min(16, maxVisibleNodes);
    const shouldCluster = detail === 'clusters' ||
        (detail !== 'files' && report.nodes.length > autoClusterThreshold);
    if (!shouldCluster) {
        const fileLimit = Math.min(maxVisibleNodes, 25);
        let selected = report.nodes;
        if (selected.length > fileLimit) {
            selected = [...selected]
                .sort((a, b) => {
                const sa = (highlightSet.has(a.path) ? 5000 : 0) +
                    (a.cycleId ? 1000 : 0) +
                    (a.hotspot?.hotspotScore ?? 0) * 5 +
                    (a.inDegree + a.outDegree) * 10;
                const sb = (highlightSet.has(b.path) ? 5000 : 0) +
                    (b.cycleId ? 1000 : 0) +
                    (b.hotspot?.hotspotScore ?? 0) * 5 +
                    (b.inDegree + b.outDegree) * 10;
                if (sb !== sa)
                    return sb - sa;
                return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
            })
                .slice(0, fileLimit)
                .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        }
        const keptIds = new Set(selected.map((n) => n.path));
        const nodes = selected.map((n) => ({
            id: n.path,
            label: basenamePosix(n.path),
            sublabel: n.directory ? `${n.directory}/ · ${n.codeLines}L` : `root · ${n.codeLines}L`,
            language: n.language,
            inCycle: n.cycleId !== null,
            hotspotScore: includeHotspots ? (n.hotspot?.hotspotScore ?? 0) : 0,
            highlighted: highlightSet.has(n.path),
            isCluster: false,
            fileCount: 1,
            loc: n.loc,
        }));
        const edgeMap = new Map();
        for (const e of report.edges) {
            if (!keptIds.has(e.from) || !keptIds.has(e.to))
                continue;
            const key = `${e.from}\0${e.to}`;
            const existing = edgeMap.get(key);
            if (existing) {
                existing.weight++;
                if (e.inCycle)
                    existing.inCycle = true;
                if (!e.isTypeOnly)
                    existing.isTypeOnly = false;
            }
            else {
                edgeMap.set(key, {
                    from: e.from,
                    to: e.to,
                    weight: 1,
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
        return { nodes, edges, clustered: false };
    }
    // Clustered module view: collapse deepest directories until <= clusterLimit
    const clusterLimit = Math.max(4, Math.min(maxVisibleNodes, 15));
    const dirAssignments = new Map();
    for (const n of report.nodes) {
        dirAssignments.set(n.path, n.directory || '(root)');
    }
    const getUniqueDirs = () => Array.from(new Set(dirAssignments.values())).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    while (getUniqueDirs().length > clusterLimit) {
        const dirs = getUniqueDirs().filter((d) => d !== '(root)' && d.includes('/'));
        if (dirs.length === 0)
            break;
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
    const clusters = new Map();
    for (const n of report.nodes) {
        const cid = dirAssignments.get(n.path) ?? '(root)';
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
        const locK = info.loc >= 1000 ? `${(info.loc / 1000).toFixed(1)}k` : String(info.loc);
        return {
            id: cid,
            label: cid === '(root)' ? '(root)' : `${cid}/`,
            sublabel: `${info.files} file${info.files === 1 ? '' : 's'} · ${locK} LOC`,
            language: dominantLang,
            inCycle: info.inCycle,
            hotspotScore: info.maxHotspot,
            highlighted: info.highlighted,
            isCluster: true,
            fileCount: info.files,
            loc: info.loc,
        };
    });
    if (clusterNodes.length > clusterLimit) {
        clusterNodes.sort((a, b) => b.fileCount - a.fileCount || (a.id < b.id ? -1 : 1));
        clusterNodes = clusterNodes.slice(0, clusterLimit);
    }
    const keptIds = new Set(clusterNodes.map((n) => n.id));
    const edgeMap = new Map();
    for (const e of report.edges) {
        const cf = dirAssignments.get(e.from);
        const ct = dirAssignments.get(e.to);
        if (!cf || !ct || cf === ct)
            continue;
        if (!keptIds.has(cf) || !keptIds.has(ct))
            continue;
        const key = `${cf}\0${ct}`;
        const existing = edgeMap.get(key);
        if (existing) {
            existing.weight++;
            if (e.inCycle)
                existing.inCycle = true;
            if (!e.isTypeOnly)
                existing.isTypeOnly = false;
        }
        else {
            edgeMap.set(key, {
                from: cf,
                to: ct,
                weight: 1,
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
    // Compress excessively deep vertical chains (> 5 ranks) so landscape card stays compact
    const maxAllowedRanks = 5;
    if (maxRank + 1 > maxAllowedRanks) {
        for (const n of nodes) {
            const orig = nodeLayer.get(n.id) ?? 0;
            const compressed = Math.min(maxAllowedRanks - 1, Math.floor((orig * maxAllowedRanks) / (maxRank + 1)));
            nodeLayer.set(n.id, compressed);
        }
        maxRank = maxAllowedRanks - 1;
    }
    const layers = Array.from({ length: maxRank + 1 }, () => []);
    for (const n of nodes) {
        layers[nodeLayer.get(n.id)].push(n);
    }
    const nonEmptyLayers = layers.filter((l) => l.length > 0);
    nonEmptyLayers.forEach((layer, idx) => {
        layer.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        for (const n of layer)
            nodeLayer.set(n.id, idx);
    });
    // Barycenter heuristic (2 passes) to reduce crossings deterministically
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
        for (const layer of nonEmptyLayers) {
            layer.forEach((n, idx) => orderPos.set(n.id, idx));
        }
    };
    refreshPos();
    for (let pass = 0; pass < 2; pass++) {
        for (let r = 1; r < nonEmptyLayers.length; r++) {
            nonEmptyLayers[r].sort((a, b) => {
                const bary = (id) => {
                    const preds = (inNeighbors.get(id) ?? []).filter((p) => (nodeLayer.get(p) ?? -1) < r);
                    if (preds.length === 0)
                        return orderPos.get(id) ?? 0;
                    return preds.reduce((s, p) => s + (orderPos.get(p) ?? 0), 0) / preds.length;
                };
                const diff = bary(a.id) - bary(b.id);
                if (Math.abs(diff) > 1e-6)
                    return diff;
                return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
            });
            refreshPos();
        }
        for (let r = nonEmptyLayers.length - 2; r >= 0; r--) {
            nonEmptyLayers[r].sort((a, b) => {
                const bary = (id) => {
                    const succs = (outNeighbors.get(id) ?? []).filter((s) => (nodeLayer.get(s) ?? -1) > r);
                    if (succs.length === 0)
                        return orderPos.get(id) ?? 0;
                    return succs.reduce((s, p) => s + (orderPos.get(p) ?? 0), 0) / succs.length;
                };
                const diff = bary(a.id) - bary(b.id);
                if (Math.abs(diff) > 1e-6)
                    return diff;
                return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
            });
            refreshPos();
        }
    }
    return { layers: nonEmptyLayers, nodeLayer };
}
function buildThemeCss(theme) {
    const lightTokens = `
    .rx-bg { fill: #ffffff; stroke: #d0d7de; stroke-width: 1; }
    .rx-header-bg { fill: #f6f8fa; stroke: none; }
    .rx-divider { stroke: #d0d7de; stroke-width: 1; }
    .rx-title { fill: #1f2328; font-size: 16px; font-weight: 700; letter-spacing: -0.2px; }
    .rx-subtitle { fill: #59636e; font-size: 11px; font-weight: 500; }
    .rx-pill { fill: #eef2f6; stroke: #d0d7de; stroke-width: 1; }
    .rx-pill-text { fill: #1f2328; font-size: 11px; font-weight: 600; }
    .rx-pill-ok { fill: #dafbe1; stroke: #1a7f37; stroke-width: 1; }
    .rx-pill-ok-text { fill: #116329; font-size: 11px; font-weight: 700; }
    .rx-pill-mid { fill: #fff8c5; stroke: #9a6700; stroke-width: 1; }
    .rx-pill-mid-text { fill: #7d4e00; font-size: 11px; font-weight: 700; }
    .rx-pill-warn { fill: #ffebe9; stroke: #cf222e; stroke-width: 1; }
    .rx-pill-warn-text { fill: #cf222e; font-size: 11px; font-weight: 700; }
    .rx-node { fill: #ffffff; stroke: #b8c2cc; stroke-width: 1.25; }
    .rx-node-cluster { fill: #f8fafc; stroke: #94a3b8; stroke-width: 1.3; }
    .rx-node-hot { fill: #fffbeb; stroke: #d97706; stroke-width: 1.5; }
    .rx-node-cycle { fill: #fff5f5; stroke: #cf222e; stroke-width: 1.75; }
    .rx-node-highlight { fill: #ddf4ff; stroke: #0969da; stroke-width: 2; }
    .rx-node-title { fill: #1f2328; font-size: 12px; font-weight: 600; }
    .rx-node-sub { fill: #59636e; font-size: 10px; }
    .rx-edge { fill: none; stroke: #94a3b8; stroke-width: 1.3; opacity: 0.78; }
    .rx-edge-heavy { fill: none; stroke: #64748b; stroke-width: 2.1; opacity: 0.82; }
    .rx-edge-type { fill: none; stroke: #94a3b8; stroke-width: 1.1; stroke-dasharray: 4 3; opacity: 0.65; }
    .rx-edge-cycle { fill: none; stroke: #cf222e; stroke-width: 1.85; opacity: 0.92; }
    .rx-arrow-normal { fill: #64748b; }
    .rx-arrow-cycle { fill: #cf222e; }
    .rx-badge-hot { fill: #d97706; }
    .rx-badge-cycle { fill: #cf222e; }
    .rx-badge-text { fill: #ffffff; font-size: 8.5px; font-weight: 700; }
    .rx-legend-text { fill: #59636e; font-size: 10.5px; }
    .rx-lang-ts { fill: #3178c6; }
    .rx-lang-js { fill: #eab308; }
    .rx-lang-py { fill: #10b981; }
    .rx-lang-rs { fill: #ea580c; }
    .rx-lang-go { fill: #06b6d4; }
  `;
    const darkTokens = `
    .rx-bg { fill: #0d1117; stroke: #30363d; stroke-width: 1; }
    .rx-header-bg { fill: #161b22; stroke: none; }
    .rx-divider { stroke: #30363d; stroke-width: 1; }
    .rx-title { fill: #f0f6fc; font-size: 16px; font-weight: 700; letter-spacing: -0.2px; }
    .rx-subtitle { fill: #8b949e; font-size: 11px; font-weight: 500; }
    .rx-pill { fill: #21262d; stroke: #30363d; stroke-width: 1; }
    .rx-pill-text { fill: #e6edf3; font-size: 11px; font-weight: 600; }
    .rx-pill-ok { fill: #122d1b; stroke: #3fb950; stroke-width: 1; }
    .rx-pill-ok-text { fill: #56d364; font-size: 11px; font-weight: 700; }
    .rx-pill-mid { fill: #2e2411; stroke: #d29922; stroke-width: 1; }
    .rx-pill-mid-text { fill: #e3b341; font-size: 11px; font-weight: 700; }
    .rx-pill-warn { fill: #3b171b; stroke: #f85149; stroke-width: 1; }
    .rx-pill-warn-text { fill: #ff7b72; font-size: 11px; font-weight: 700; }
    .rx-node { fill: #161b22; stroke: #30363d; stroke-width: 1.25; }
    .rx-node-cluster { fill: #1b222c; stroke: #484f58; stroke-width: 1.3; }
    .rx-node-hot { fill: #261e10; stroke: #d29922; stroke-width: 1.5; }
    .rx-node-cycle { fill: #2b1417; stroke: #f85149; stroke-width: 1.75; }
    .rx-node-highlight { fill: #0c2d6b; stroke: #58a6ff; stroke-width: 2; }
    .rx-node-title { fill: #f0f6fc; font-size: 12px; font-weight: 600; }
    .rx-node-sub { fill: #8b949e; font-size: 10px; }
    .rx-edge { fill: none; stroke: #6e7681; stroke-width: 1.3; opacity: 0.8; }
    .rx-edge-heavy { fill: none; stroke: #8b949e; stroke-width: 2.1; opacity: 0.86; }
    .rx-edge-type { fill: none; stroke: #6e7681; stroke-width: 1.1; stroke-dasharray: 4 3; opacity: 0.68; }
    .rx-edge-cycle { fill: none; stroke: #f85149; stroke-width: 1.9; opacity: 0.95; }
    .rx-arrow-normal { fill: #8b949e; }
    .rx-arrow-cycle { fill: #f85149; }
    .rx-badge-hot { fill: #d29922; }
    .rx-badge-cycle { fill: #f85149; }
    .rx-badge-text { fill: #0d1117; font-size: 8.5px; font-weight: 700; }
    .rx-legend-text { fill: #8b949e; font-size: 10.5px; }
    .rx-lang-ts { fill: #58a6ff; }
    .rx-lang-js { fill: #facc15; }
    .rx-lang-py { fill: #34d399; }
    .rx-lang-rs { fill: #fb923c; }
    .rx-lang-go { fill: #22d3ee; }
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
function topRoundedHeaderPath(width, headerH, r = 12) {
    const x0 = 0.5;
    const y0 = 0.5;
    const x1 = width - 0.5;
    return `M ${x0 + r} ${y0} H ${x1 - r} A ${r} ${r} 0 0 1 ${x1} ${y0 + r} V ${headerH} H ${x0} V ${y0 + r} A ${r} ${r} 0 0 1 ${x0 + r} ${y0} Z`;
}
export function renderArchitectureSvg(report, options = {}) {
    const theme = options.theme ?? 'auto';
    const detail = options.detail ?? 'auto';
    const maxVisibleNodes = Math.max(4, options.maxVisibleNodes ?? 24);
    const includeHotspots = options.includeHotspots ?? true;
    const highlightSet = new Set(options.highlightPaths ?? []);
    const rawTitle = options.title ?? report.repoName;
    const { nodes, edges, clustered } = buildVisualGraph(report, maxVisibleNodes, detail, highlightSet, includeHotspots);
    const headerH = 66;
    const langBarH = 5;
    const footerH = 34;
    const padX = 48; // Leaves clean side-channels for long-span routing
    const padY = 26;
    const nodeW = 188;
    const nodeH = 52;
    const gapX = 24;
    const gapY = 48;
    const minWidth = Math.max(760, options.width ?? 1120);
    if (nodes.length === 0) {
        const emptyH = 220;
        const css = buildThemeCss(theme);
        return [
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${minWidth} ${emptyH}" width="${minWidth}" height="${emptyH}" role="img" aria-label="${escapeXml(rawTitle)}">`,
            `  <style>${css}</style>`,
            `  <rect class="rx-bg" x="0.5" y="0.5" width="${minWidth - 1}" height="${emptyH - 1}" rx="12" />`,
            `  <path class="rx-header-bg" d="${topRoundedHeaderPath(minWidth, headerH)}" />`,
            `  <line class="rx-divider" x1="0.5" y1="${headerH}" x2="${minWidth - 0.5}" y2="${headerH}" />`,
            `  <text class="rx-title" x="26" y="30">${escapeXml(truncateTail(rawTitle, 46))}</text>`,
            `  <text class="rx-subtitle" x="26" y="49">Deterministic Static Architecture Card · Zero AI</text>`,
            `  <text class="rx-node-title" x="${minWidth / 2}" y="142" text-anchor="middle">No supported source modules found in repository.</text>`,
            `</svg>`,
        ].join('\n');
    }
    const { layers } = computeLayeredLayout(nodes, edges);
    // Landscape packing: fit up to 5 nodes per row inside 1120px width
    const maxPerRow = Math.max(3, Math.min(5, Math.floor((minWidth - padX * 2 + gapX) / (nodeW + gapX))));
    const visualRows = [];
    for (const layer of layers) {
        for (let i = 0; i < layer.length; i += maxPerRow) {
            visualRows.push(layer.slice(i, i + maxPerRow));
        }
    }
    const maxRowCols = visualRows.reduce((m, r) => Math.max(m, r.length), 1);
    const contentWidth = maxRowCols * nodeW + Math.max(0, maxRowCols - 1) * gapX + padX * 2;
    const width = Math.max(minWidth, contentWidth);
    const graphTop = headerH + langBarH + padY;
    const height = graphTop +
        visualRows.length * nodeH +
        Math.max(0, visualRows.length - 1) * gapY +
        padY +
        footerH;
    const pos = new Map();
    visualRows.forEach((row, rIdx) => {
        const rowW = row.length * nodeW + Math.max(0, row.length - 1) * gapX;
        const startX = Math.round((width - rowW) / 2);
        const y = graphTop + rIdx * (nodeH + gapY);
        row.forEach((node, cIdx) => {
            const x = startX + cIdx * (nodeW + gapX);
            pos.set(node.id, {
                x,
                y,
                cx: x + nodeW / 2,
                cy: y + nodeH / 2,
                row: rIdx,
                col: cIdx,
            });
        });
    });
    // Build right-aligned header pills first so title/subtitle clamp cleanly with zero overlap
    const healthGrade = report.summary.healthGrade ?? 'A';
    const healthScore = report.summary.healthScore ?? 100;
    const hp = healthPillClasses(healthGrade);
    const pills = [
        {
            label: `Health ${healthGrade} · ${healthScore}`,
            rectClass: hp.rect,
            textClass: hp.text,
        },
        { label: `${report.summary.totalFiles} files`, rectClass: 'rx-pill', textClass: 'rx-pill-text' },
        {
            label: `${report.summary.totalInternalEdges} edges`,
            rectClass: 'rx-pill',
            textClass: 'rx-pill-text',
        },
        {
            label: `${report.summary.cycleCount} cycle${report.summary.cycleCount === 1 ? '' : 's'}`,
            rectClass: report.summary.cycleCount > 0 ? 'rx-pill-warn' : 'rx-pill-ok',
            textClass: report.summary.cycleCount > 0 ? 'rx-pill-warn-text' : 'rx-pill-ok-text',
        },
    ];
    const headerPadX = 24;
    let pillCursor = width - headerPadX;
    const placedPills = [];
    for (let i = pills.length - 1; i >= 0; i--) {
        const p = pills[i];
        const pw = Math.max(70, Math.round(p.label.length * 6.9 + 20));
        const px = pillCursor - pw;
        placedPills.push({
            x: px,
            y: 20,
            w: pw,
            label: p.label,
            rectClass: p.rectClass,
            textClass: p.textClass,
        });
        pillCursor = px - 8;
    }
    const availTitlePx = Math.max(160, pillCursor - headerPadX - 14);
    const maxTitleChars = Math.max(18, Math.floor(availTitlePx / 9.2));
    const maxSubChars = Math.max(24, Math.floor(availTitlePx / 6.4));
    const activeLangEntries = Object.entries(report.summary.languages)
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1]);
    const langText = activeLangEntries.map(([l, c]) => `${l}:${c}`).join(' · ');
    const typeCycleNote = (report.summary.typeOnlyCycleCount ?? 0) > 0
        ? ` · ${report.summary.typeOnlyCycleCount} type-only`
        : '';
    const rawSubtitle = clustered
        ? `Module cluster view (${nodes.length} groups / ${report.summary.totalFiles} files)${typeCycleNote} · ${langText}`
        : `${report.summary.totalFiles} modules · ${report.summary.totalCodeLines.toLocaleString()} code lines${typeCycleNote} · ${langText}`;
    const clampedTitle = truncateTail(rawTitle, maxTitleChars);
    const clampedSubtitle = truncateTail(rawSubtitle, maxSubChars);
    // Compute port-spreading tables for downward & upward edges so arrowheads NEVER stack on 1 pixel
    const outBottomGroups = new Map();
    const inTopGroups = new Map();
    const outTopGroups = new Map();
    const inBottomGroups = new Map();
    for (const e of edges) {
        const fp = pos.get(e.from);
        const tp = pos.get(e.to);
        if (!fp || !tp || e.from === e.to)
            continue;
        if (tp.row > fp.row) {
            const ob = outBottomGroups.get(e.from) ?? [];
            ob.push(e);
            outBottomGroups.set(e.from, ob);
            const it = inTopGroups.get(e.to) ?? [];
            it.push(e);
            inTopGroups.set(e.to, it);
        }
        else if (tp.row < fp.row) {
            const ot = outTopGroups.get(e.from) ?? [];
            ot.push(e);
            outTopGroups.set(e.from, ot);
            const ib = inBottomGroups.get(e.to) ?? [];
            ib.push(e);
            inBottomGroups.set(e.to, ib);
        }
    }
    // Sort ports by opposite endpoint X to minimize local crossings
    for (const list of outBottomGroups.values()) {
        list.sort((a, b) => (pos.get(a.to)?.cx ?? 0) - (pos.get(b.to)?.cx ?? 0));
    }
    for (const list of inTopGroups.values()) {
        list.sort((a, b) => (pos.get(a.from)?.cx ?? 0) - (pos.get(b.from)?.cx ?? 0));
    }
    for (const list of outTopGroups.values()) {
        list.sort((a, b) => (pos.get(a.to)?.cx ?? 0) - (pos.get(b.to)?.cx ?? 0));
    }
    for (const list of inBottomGroups.values()) {
        list.sort((a, b) => (pos.get(a.from)?.cx ?? 0) - (pos.get(b.from)?.cx ?? 0));
    }
    const spreadPortX = (nodeX, index, total) => {
        const margin = 22;
        const usable = nodeW - margin * 2;
        if (total <= 1)
            return nodeX + nodeW / 2;
        return Math.round((nodeX + margin + (usable * (index + 0.5)) / total) * 10) / 10;
    };
    const lines = [];
    lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(rawTitle)}">`);
    lines.push(`  <defs>`);
    lines.push(`    <marker id="rx-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">`);
    lines.push(`      <path class="rx-arrow-normal" d="M 0 1.5 L 8.5 5 L 0 8.5 z" />`);
    lines.push(`    </marker>`);
    lines.push(`    <marker id="rx-arrow-cycle" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">`);
    lines.push(`      <path class="rx-arrow-cycle" d="M 0 1.5 L 8.5 5 L 0 8.5 z" />`);
    lines.push(`    </marker>`);
    lines.push(`  </defs>`);
    lines.push(`  <style>${buildThemeCss(theme)}</style>`);
    // Outer frame + top-rounded header path (no bottom notches!)
    lines.push(`  <rect class="rx-bg" x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" />`);
    lines.push(`  <path class="rx-header-bg" d="${topRoundedHeaderPath(width, headerH)}" />`);
    lines.push(`  <line class="rx-divider" x1="0.5" y1="${headerH}" x2="${width - 0.5}" y2="${headerH}" />`);
    lines.push(`  <text class="rx-title" x="${headerPadX}" y="30">${escapeXml(clampedTitle)}</text>`);
    lines.push(`  <text class="rx-subtitle" x="${headerPadX}" y="49">${escapeXml(clampedSubtitle)}</text>`);
    // Executive header pills
    for (const p of placedPills) {
        lines.push(`  <rect class="${p.rectClass}" x="${p.x}" y="${p.y}" width="${p.w}" height="24" rx="12" />`);
        lines.push(`  <text class="${p.textClass} rx-mono" x="${p.x + p.w / 2}" y="${p.y + 15.5}" text-anchor="middle">${escapeXml(p.label)}</text>`);
    }
    // GitHub-style stacked language color bar directly under header
    const totalLangFiles = Math.max(1, report.summary.totalFiles);
    let barX = 1;
    const barFullW = width - 2;
    lines.push(`  <g class="rx-lang-bar">`);
    activeLangEntries.forEach(([lang, count], idx) => {
        const segW = idx === activeLangEntries.length - 1
            ? Math.max(0, width - 1 - barX)
            : Math.max(3, Math.round((count / totalLangFiles) * barFullW));
        if (segW > 0) {
            lines.push(`    <rect class="rx-lang-${langCssSuffix(lang)}" x="${barX}" y="${headerH}" width="${segW}" height="${langBarH}" />`);
            barX += segW;
        }
    });
    lines.push(`  </g>`);
    // Edges layer (drawn under nodes)
    let leftChannelSlot = 0;
    let rightChannelSlot = 0;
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
                : e.weight >= 4
                    ? 'rx-edge-heavy'
                    : 'rx-edge';
        const marker = e.inCycle ? 'url(#rx-arrow-cycle)' : 'url(#rx-arrow)';
        if (e.from === e.to) {
            const sx = fromPos.x + nodeW;
            const sy = fromPos.cy - 8;
            const d = `M ${sx} ${sy} C ${sx + 26} ${sy - 20}, ${sx + 26} ${sy + 24}, ${sx} ${sy + 14}`;
            lines.push(`    <path class="${edgeClass}" d="${d}" marker-end="${marker}" />`);
            continue;
        }
        const rowDelta = toPos.row - fromPos.row;
        if (rowDelta === 0) {
            const goRight = toPos.cx >= fromPos.cx;
            const adjNeighbor = Math.abs(toPos.col - fromPos.col) === 1;
            if (adjNeighbor) {
                const sx = goRight ? fromPos.x + nodeW : fromPos.x;
                const ex = goRight ? toPos.x - 2 : toPos.x + nodeW + 2;
                const sy = fromPos.cy + (goRight ? -5 : 5);
                const ey = toPos.cy + (goRight ? -5 : 5);
                const d = `M ${sx} ${sy} L ${ex} ${ey}`;
                lines.push(`    <path class="${edgeClass}" d="${d}" marker-end="${marker}" />`);
            }
            else {
                // Non-adjacent same-row hop: arc cleanly in the inter-row gutter above
                const sx = fromPos.cx + (goRight ? 18 : -18);
                const ex = toPos.cx + (goRight ? -18 : 18);
                const sy = fromPos.y;
                const ey = toPos.y - 2;
                const lift = Math.min(28, 16 + Math.abs(toPos.col - fromPos.col) * 4);
                const d = `M ${sx} ${sy} C ${sx} ${sy - lift}, ${ex} ${ey - lift}, ${ex} ${ey}`;
                lines.push(`    <path class="${edgeClass}" d="${d}" marker-end="${marker}" />`);
            }
            continue;
        }
        if (rowDelta === 1) {
            // Adjacent downward layer: smooth cubic Bezier with spread ports
            const ob = outBottomGroups.get(e.from) ?? [e];
            const it = inTopGroups.get(e.to) ?? [e];
            const sx = spreadPortX(fromPos.x, ob.indexOf(e), ob.length);
            const ex = spreadPortX(toPos.x, it.indexOf(e), it.length);
            const sy = fromPos.y + nodeH;
            const ey = toPos.y - 2;
            const midY = Math.round(((sy + ey) / 2) * 10) / 10;
            const d = `M ${sx} ${sy} C ${sx} ${midY}, ${ex} ${midY}, ${ex} ${ey}`;
            lines.push(`    <path class="${edgeClass}" d="${d}" marker-end="${marker}" />`);
            continue;
        }
        if (rowDelta >= 2) {
            // Long-span downward edge: route around outer side channel so it NEVER cuts across intermediate boxes
            const ob = outBottomGroups.get(e.from) ?? [e];
            const it = inTopGroups.get(e.to) ?? [e];
            const sx = spreadPortX(fromPos.x, ob.indexOf(e), ob.length);
            const ex = spreadPortX(toPos.x, it.indexOf(e), it.length);
            const sy = fromPos.y + nodeH;
            const ey = toPos.y - 2;
            const useRight = (sx + ex) / 2 >= width / 2;
            const chX = useRight
                ? width - 16 - (rightChannelSlot++ % 4) * 7
                : 16 + (leftChannelSlot++ % 4) * 7;
            const d = `M ${sx} ${sy} C ${sx} ${sy + 20}, ${chX} ${sy + 18}, ${chX} ${(sy + ey) / 2} S ${ex} ${ey - 22}, ${ex} ${ey}`;
            lines.push(`    <path class="${edgeClass}" d="${d}" marker-end="${marker}" />`);
            continue;
        }
        // Upward back-edge (cycle or reverse rank): route via crisp side channel / outer curve
        const ot = outTopGroups.get(e.from) ?? [e];
        const ib = inBottomGroups.get(e.to) ?? [e];
        const sx = spreadPortX(fromPos.x, ot.indexOf(e), ot.length);
        const ex = spreadPortX(toPos.x, ib.indexOf(e), ib.length);
        const sy = fromPos.y;
        const ey = toPos.y + nodeH + 2;
        const useRight = (sx + ex) / 2 >= width / 2;
        const chX = useRight
            ? width - 14 - (rightChannelSlot++ % 4) * 7
            : 14 + (leftChannelSlot++ % 4) * 7;
        const d = `M ${sx} ${sy} C ${sx} ${sy - 20}, ${chX} ${sy - 18}, ${chX} ${(sy + ey) / 2} S ${ex} ${ey + 20}, ${ex} ${ey}`;
        lines.push(`    <path class="${edgeClass}" d="${d}" marker-end="${marker}" />`);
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
        else if (node.hotspotScore >= 40)
            rectClass = 'rx-node-hot';
        else if (node.isCluster)
            rectClass = 'rx-node-cluster';
        const showHotBadge = !node.inCycle && node.hotspotScore >= 40;
        const showCycleBadge = node.inCycle;
        const hasBadge = showHotBadge || showCycleBadge;
        // Reserve right-side clearance whenever a badge is rendered so text NEVER collides with badges
        const titleMaxChars = hasBadge ? 15 : 21;
        const label = escapeXml(truncateMiddle(node.label, titleMaxChars));
        const sublabel = escapeXml(truncateMiddle(node.sublabel, 25));
        const langClass = `rx-lang-${langCssSuffix(node.language)}`;
        lines.push(`    <g>`);
        lines.push(`      <title>${escapeXml(`${node.id} (${node.language}, ${node.fileCount} file${node.fileCount === 1 ? '' : 's'}, ${node.loc} LOC)`)}</title>`);
        lines.push(`      <rect class="${rectClass}" x="${p.x}" y="${p.y}" width="${nodeW}" height="${nodeH}" rx="9" />`);
        lines.push(`      <circle class="${langClass}" cx="${p.x + 15}" cy="${p.y + 20}" r="4.5" />`);
        lines.push(`      <text class="rx-node-title" x="${p.x + 26}" y="${p.y + 24}">${label}</text>`);
        lines.push(`      <text class="rx-node-sub rx-mono" x="${p.x + 13}" y="${p.y + 41}">${sublabel}</text>`);
        if (showCycleBadge) {
            const bw = 38;
            const bx = p.x + nodeW - bw - 7;
            const by = p.y + 8;
            lines.push(`      <rect class="rx-badge-cycle" x="${bx}" y="${by}" width="${bw}" height="15" rx="7.5" />`);
            lines.push(`      <text class="rx-badge-text rx-mono" x="${bx + bw / 2}" y="${by + 10.5}" text-anchor="middle">CYCLE</text>`);
        }
        else if (showHotBadge) {
            const bw = 30;
            const bx = p.x + nodeW - bw - 7;
            const by = p.y + 8;
            lines.push(`      <rect class="rx-badge-hot" x="${bx}" y="${by}" width="${bw}" height="15" rx="7.5" />`);
            lines.push(`      <text class="rx-badge-text rx-mono" x="${bx + bw / 2}" y="${by + 10.5}" text-anchor="middle">H${Math.round(node.hotspotScore)}</text>`);
        }
        lines.push(`    </g>`);
    }
    lines.push(`  </g>`);
    // Footer legend + divider
    const footerDividerY = height - footerH;
    const fy = height - 13;
    lines.push(`  <line class="rx-divider" x1="0.5" y1="${footerDividerY}" x2="${width - 0.5}" y2="${footerDividerY}" />`);
    lines.push(`  <g class="rx-legend">`);
    lines.push(`    <circle class="rx-lang-ts" cx="${headerPadX + 4}" cy="${fy - 3.5}" r="3.5" /><text class="rx-legend-text" x="${headerPadX + 12}" y="${fy}">TS</text>`);
    lines.push(`    <circle class="rx-lang-js" cx="${headerPadX + 42}" cy="${fy - 3.5}" r="3.5" /><text class="rx-legend-text" x="${headerPadX + 50}" y="${fy}">JS</text>`);
    lines.push(`    <circle class="rx-lang-py" cx="${headerPadX + 80}" cy="${fy - 3.5}" r="3.5" /><text class="rx-legend-text" x="${headerPadX + 88}" y="${fy}">Py</text>`);
    lines.push(`    <circle class="rx-lang-rs" cx="${headerPadX + 118}" cy="${fy - 3.5}" r="3.5" /><text class="rx-legend-text" x="${headerPadX + 126}" y="${fy}">Rust</text>`);
    lines.push(`    <circle class="rx-lang-go" cx="${headerPadX + 166}" cy="${fy - 3.5}" r="3.5" /><text class="rx-legend-text" x="${headerPadX + 174}" y="${fy}">Go</text>`);
    lines.push(`    <line class="rx-edge-cycle" x1="${headerPadX + 210}" y1="${fy - 3.5}" x2="${headerPadX + 230}" y2="${fy - 3.5}" /><text class="rx-legend-text" x="${headerPadX + 236}" y="${fy}">Runtime Cycle</text>`);
    lines.push(`    <line class="rx-edge-type" x1="${headerPadX + 324}" y1="${fy - 3.5}" x2="${headerPadX + 344}" y2="${fy - 3.5}" /><text class="rx-legend-text" x="${headerPadX + 350}" y="${fy}">Type-Only</text>`);
    lines.push(`    <text class="rx-legend-text" x="${width - headerPadX}" y="${fy}" text-anchor="end">Generated by repoxray · Zero-AI Deterministic</text>`);
    lines.push(`  </g>`);
    lines.push(`</svg>`);
    return lines.join('\n');
}
export const renderSvgCard = renderArchitectureSvg;
