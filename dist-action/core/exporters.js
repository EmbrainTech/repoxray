import { basenamePosix, dirnamePosix } from './path_posix.js';
function sanitizeMermaidId(raw, index) {
    const clean = raw.replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+/, '');
    return `n${index}_${clean.slice(0, 28) || 'mod'}`;
}
function escapeMermaidLabel(text) {
    return text.replace(/"/g, "'").replace(/[\r\n]+/g, ' ');
}
function escapeHtml(text) {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
export function exportMermaidDiagram(report, options = {}) {
    const direction = options.direction ?? 'LR';
    const maxNodes = Math.max(4, options.maxNodes ?? 28);
    const useClusters = options.detail === 'clusters' ||
        (options.detail !== 'files' && report.nodes.length > maxNodes);
    const lines = [`flowchart ${direction}`];
    if (!useClusters) {
        const selectedNodes = [...report.nodes]
            .sort((a, b) => {
            const sa = (a.cycleId ? 1000 : 0) + (a.inDegree + a.outDegree) * 10;
            const sb = (b.cycleId ? 1000 : 0) + (b.inDegree + b.outDegree) * 10;
            if (sb !== sa)
                return sb - sa;
            return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
        })
            .slice(0, maxNodes)
            .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        const idMap = new Map();
        selectedNodes.forEach((n, idx) => {
            const id = sanitizeMermaidId(n.path, idx);
            idMap.set(n.path, id);
            const cls = n.cycleId ? ':::cycle' : '';
            lines.push(`  ${id}["${escapeMermaidLabel(n.path)}"]${cls}`);
        });
        const seen = new Set();
        const cycleLinkIndices = [];
        let linkIdx = 0;
        for (const e of report.edges) {
            const u = idMap.get(e.from);
            const v = idMap.get(e.to);
            if (!u || !v)
                continue;
            const key = `${u}->${v}`;
            if (seen.has(key))
                continue;
            seen.add(key);
            const arrow = e.isTypeOnly ? '-.->' : '-->';
            lines.push(`  ${u} ${arrow} ${v}`);
            if (e.inCycle)
                cycleLinkIndices.push(linkIdx);
            linkIdx++;
        }
        lines.push('  classDef cycle fill:#ffebe9,stroke:#cf222e,color:#cf222e,stroke-width:2px');
        for (const idx of cycleLinkIndices) {
            lines.push(`  linkStyle ${idx} stroke:#cf222e,stroke-width:2px`);
        }
        return lines.join('\n') + '\n';
    }
    // Clustered directory Mermaid view
    const dirAssign = new Map();
    for (const n of report.nodes) {
        dirAssign.set(n.path, n.directory || '(root)');
    }
    const uniqueDirs = () => Array.from(new Set(dirAssign.values())).sort();
    while (uniqueDirs().length > maxNodes) {
        const dirs = uniqueDirs().filter((d) => d !== '(root)' && d.includes('/'));
        if (dirs.length === 0)
            break;
        let maxDepth = 0;
        for (const d of dirs)
            maxDepth = Math.max(maxDepth, d.split('/').length);
        for (const [fp, dir] of dirAssign) {
            if (dir !== '(root)' && dir.split('/').length === maxDepth) {
                const parent = dirnamePosix(dir);
                dirAssign.set(fp, parent === '.' ? '(root)' : parent);
            }
        }
    }
    const groupStats = new Map();
    for (const n of report.nodes) {
        const g = dirAssign.get(n.path) ?? '(root)';
        const cur = groupStats.get(g) ?? { count: 0, inCycle: false };
        cur.count++;
        if (n.cycleId)
            cur.inCycle = true;
        groupStats.set(g, cur);
    }
    const sortedGroups = Array.from(groupStats.entries())
        .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1))
        .slice(0, maxNodes)
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const idMap = new Map();
    sortedGroups.forEach(([dir, st], idx) => {
        const id = sanitizeMermaidId(dir, idx);
        idMap.set(dir, id);
        const label = `${dir === '(root)' ? '(root)' : dir + '/'} (${st.count})`;
        lines.push(`  ${id}["${escapeMermaidLabel(label)}"]${st.inCycle ? ':::cycle' : ''}`);
    });
    const edgeAgg = new Map();
    for (const e of report.edges) {
        const gf = dirAssign.get(e.from);
        const gt = dirAssign.get(e.to);
        if (!gf || !gt || gf === gt || !idMap.has(gf) || !idMap.has(gt))
            continue;
        const key = `${gf}\0${gt}`;
        const cur = edgeAgg.get(key) ?? { from: gf, to: gt, weight: 0, inCycle: false };
        cur.weight++;
        if (e.inCycle)
            cur.inCycle = true;
        edgeAgg.set(key, cur);
    }
    const sortedEdges = Array.from(edgeAgg.values()).sort((a, b) => b.weight - a.weight || (a.from < b.from ? -1 : 1));
    const cycleLinkIndices = [];
    sortedEdges.slice(0, 60).forEach((ce, idx) => {
        const u = idMap.get(ce.from);
        const v = idMap.get(ce.to);
        const lbl = ce.weight > 1 ? `|${ce.weight}|` : '';
        lines.push(`  ${u} -->${lbl} ${v}`);
        if (ce.inCycle)
            cycleLinkIndices.push(idx);
    });
    lines.push('  classDef cycle fill:#ffebe9,stroke:#cf222e,color:#cf222e,stroke-width:2px');
    for (const idx of cycleLinkIndices) {
        lines.push(`  linkStyle ${idx} stroke:#cf222e,stroke-width:2px`);
    }
    return lines.join('\n') + '\n';
}
/**
 * Generates a compact GitHub-native Mermaid blast-radius graph capped to `maxNodes`
 * showing Changed -> Direct Dependents -> Transitive Dependents (+ cycle edges).
 */
export function exportBlastMermaid(report, blast, maxNodes = 20) {
    const knownPaths = new Set(report.nodes.map((n) => n.path));
    const changed = blast.changedFiles.filter((p) => knownPaths.has(p));
    if (changed.length === 0)
        return null;
    const direct = blast.directDependents.filter((p) => !changed.includes(p));
    const transitive = blast.transitiveDependents
        .filter((t) => t.distance >= 2 && !changed.includes(t.path) && !direct.includes(t.path))
        .map((t) => t.path);
    const selected = [];
    const pushBounded = (list) => {
        for (const p of list) {
            if (selected.length >= maxNodes)
                break;
            if (!selected.includes(p))
                selected.push(p);
        }
    };
    pushBounded(changed);
    pushBounded(direct);
    pushBounded(transitive);
    const changedSet = new Set(changed);
    const directSet = new Set(direct);
    const selectedSet = new Set(selected);
    const idMap = new Map();
    const lines = ['flowchart LR'];
    selected.forEach((p, idx) => {
        const id = sanitizeMermaidId(basenamePosix(p), idx);
        idMap.set(p, id);
        const cls = changedSet.has(p)
            ? ':::changed'
            : directSet.has(p)
                ? ':::direct'
                : ':::trans';
        lines.push(`  ${id}["${escapeMermaidLabel(p)}"]${cls}`);
    });
    // Render reverse impact links: target (changed/upstream) --> dependent (downstream)
    const seen = new Set();
    const cycleLinkIndices = [];
    let linkIdx = 0;
    for (const e of report.edges) {
        if (!selectedSet.has(e.from) || !selectedSet.has(e.to))
            continue;
        if (e.from === e.to)
            continue;
        // Show impact propagation from modified/depended target -> dependent consumer
        const fromId = idMap.get(e.to);
        const toId = idMap.get(e.from);
        const key = `${fromId}->${toId}`;
        if (seen.has(key))
            continue;
        seen.add(key);
        lines.push(`  ${fromId} --> ${toId}`);
        if (e.inCycle)
            cycleLinkIndices.push(linkIdx);
        linkIdx++;
    }
    lines.push('  classDef changed fill:#fff8c5,stroke:#9a6700,color:#1f2328,stroke-width:2px');
    lines.push('  classDef direct fill:#fbefff,stroke:#8250df,color:#1f2328,stroke-width:2px');
    lines.push('  classDef trans fill:#ddf4ff,stroke:#0969da,color:#1f2328,stroke-width:1.5px');
    for (const idx of cycleLinkIndices) {
        lines.push(`  linkStyle ${idx} stroke:#cf222e,stroke-width:2px`);
    }
    return lines.join('\n');
}
function badgeColorForGrade(grade) {
    switch (grade) {
        case 'A+':
        case 'A':
            return 'brightgreen';
        case 'A-':
        case 'B+':
            return 'green';
        case 'B':
            return 'yellowgreen';
        case 'C':
            return 'yellow';
        case 'D':
            return 'orange';
        case 'F':
            return 'red';
    }
}
export function exportShieldsBadgeJson(report) {
    const grade = report.summary.healthGrade;
    const score = report.summary.healthScore;
    const cycles = report.summary.cycleCount;
    return {
        schemaVersion: 1,
        label: 'repoxray',
        message: `${grade} (${score}/100) · ${cycles} cycle${cycles === 1 ? '' : 's'}`,
        color: badgeColorForGrade(grade),
    };
}
export function exportSarifReport(report, version = '1.0.0') {
    const results = [];
    // Runtime dependency cycles
    for (const cycle of report.cycles) {
        const primaryFile = cycle.nodes[0] ?? 'repository';
        const matchingEdge = report.edges.find((e) => e.inCycle && e.from === primaryFile && cycle.nodes.includes(e.to));
        results.push({
            ruleId: 'RX001',
            level: 'error',
            message: {
                text: `Runtime dependency cycle (${cycle.id}): ${cycle.nodes.join(' <-> ')}`,
            },
            locations: [
                {
                    physicalLocation: {
                        artifactLocation: { uri: primaryFile },
                        ...(matchingEdge ? { region: { startLine: Math.max(1, matchingEdge.line) } } : {}),
                    },
                },
            ],
        });
    }
    // .repoxray.json architectural rule violations
    for (const v of report.ruleViolations) {
        const sarifRuleId = v.kind === 'forbid'
            ? 'RX002'
            : v.kind === 'allowOnly'
                ? 'RX003'
                : v.kind === 'maxCycles'
                    ? 'RX004'
                    : 'RX005';
        results.push({
            ruleId: sarifRuleId,
            level: v.severity === 'error' ? 'error' : 'warning',
            message: { text: `[${v.ruleId}] ${v.message}` },
            locations: [
                {
                    physicalLocation: {
                        artifactLocation: { uri: v.from ?? '.repoxray.json' },
                        ...(v.line ? { region: { startLine: Math.max(1, v.line) } } : {}),
                    },
                },
            ],
        });
    }
    return {
        $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
        version: '2.1.0',
        runs: [
            {
                tool: {
                    driver: {
                        name: 'repoxray',
                        version,
                        informationUri: 'https://github.com/EmbrainTech/repoxray',
                        rules: [
                            {
                                id: 'RX001',
                                name: 'RuntimeDependencyCycle',
                                shortDescription: { text: 'Runtime circular dependency detected via Tarjan SCC' },
                                defaultConfiguration: { level: 'error' },
                            },
                            {
                                id: 'RX002',
                                name: 'ForbiddenDependency',
                                shortDescription: { text: 'Dependency violates .repoxray.json forbid boundary rule' },
                                defaultConfiguration: { level: 'error' },
                            },
                            {
                                id: 'RX003',
                                name: 'DisallowedDependency',
                                shortDescription: { text: 'Dependency violates .repoxray.json allowOnly boundary rule' },
                                defaultConfiguration: { level: 'error' },
                            },
                            {
                                id: 'RX004',
                                name: 'MaxCyclesExceeded',
                                shortDescription: { text: 'Total runtime cycles exceed .repoxray.json maxCycles budget' },
                                defaultConfiguration: { level: 'error' },
                            },
                            {
                                id: 'RX005',
                                name: 'MaxFileComplexityExceeded',
                                shortDescription: { text: 'File complexity exceeds .repoxray.json maxFileComplexity threshold' },
                                defaultConfiguration: { level: 'warning' },
                            },
                        ],
                    },
                },
                results,
            },
        ],
    };
}
const LANG_COLORS = {
    typescript: '#3178c6',
    javascript: '#eab308',
    python: '#10b981',
    rust: '#ea580c',
    go: '#06b6d4',
};
const LANG_NAMES = {
    typescript: 'TypeScript',
    javascript: 'JavaScript',
    python: 'Python',
    rust: 'Rust',
    go: 'Go',
};
/**
 * Generates a single self-contained offline interactive HTML report with zero external CDN dependencies.
 */
export function exportStandaloneHtml(report, svgMarkup) {
    const s = report.summary;
    const totalFiles = Math.max(1, s.totalFiles);
    const langSegments = Object.entries(s.languages)
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1]);
    const langBarHtml = langSegments
        .map(([lang, count]) => {
        const pct = ((count / totalFiles) * 100).toFixed(1);
        return `<div class="lang-seg" style="width:${pct}%;background:${LANG_COLORS[lang]}" title="${LANG_NAMES[lang]}: ${count} files (${pct}%)"></div>`;
    })
        .join('');
    const langLegendHtml = langSegments
        .map(([lang, count]) => {
        const pct = ((count / totalFiles) * 100).toFixed(1);
        return `<span class="lang-item"><i style="background:${LANG_COLORS[lang]}"></i>${LANG_NAMES[lang]} <b>${count}</b> (${pct}%)</span>`;
    })
        .join('');
    const smellsHtml = report.health.smells.length === 0
        ? '<p class="muted">Zero architectural smells detected.</p>'
        : `<ul class="smell-list">${report.health.smells
            .map((sm) => `<li class="smell-${sm.severity}"><span class="badge badge-${sm.severity}">${escapeHtml(sm.category.toUpperCase())}</span> ${escapeHtml(sm.message)}</li>`)
            .join('')}</ul>`;
    const cyclesHtml = report.cycles.length === 0
        ? '<p class="muted">Zero runtime dependency cycles detected.</p>'
        : `<ul class="mono-list">${report.cycles
            .map((c) => `<li><b>${escapeHtml(c.id)}</b> (${c.nodes.length} modules): ${c.nodes.map((n) => `<code>${escapeHtml(n)}</code>`).join(' &harr; ')}</li>`)
            .join('')}</ul>`;
    const moduleRowsHtml = [...report.nodes]
        .sort((a, b) => (b.hotspot?.hotspotScore ?? 0) - (a.hotspot?.hotspotScore ?? 0) ||
        b.inDegree + b.outDegree - (a.inDegree + a.outDegree) ||
        (a.path < b.path ? -1 : 1))
        .map((n) => `<tr data-search="${escapeHtml(`${n.path} ${n.language}`.toLowerCase())}">` +
        `<td class="mono">${escapeHtml(n.path)}</td>` +
        `<td>${escapeHtml(LANG_NAMES[n.language])}</td>` +
        `<td class="num">${n.codeLines}</td>` +
        `<td class="num">${n.complexity}</td>` +
        `<td class="num">${n.inDegree}</td>` +
        `<td class="num">${n.outDegree}</td>` +
        `<td class="num">${n.hotspot ? n.hotspot.hotspotScore.toFixed(1) : '-'}</td>` +
        `<td>${n.cycleId ? '<span class="badge badge-error">CYCLE</span>' : '<span class="muted">OK</span>'}</td>` +
        `</tr>`)
        .join('\n');
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>RepoXray Report — ${escapeHtml(report.repoName)}</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f8fa; --card:#fff; --border:#d0d7de; --text:#1f2328; --muted:#59636e; --accent:#0969da; --err:#cf222e; --warn:#9a6700; --ok:#1a7f37; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0d1117; --card:#161b22; --border:#30363d; --text:#e6edf3; --muted:#8b949e; --accent:#58a6ff; --err:#f85149; --warn:#d29922; --ok:#3fb950; }
  }
  * { box-sizing: border-box; }
  body { margin:0; padding:24px; background:var(--bg); color:var(--text); font:14px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif; }
  .wrap { max-width:1200px; margin:0 auto; display:flex; flex-direction:column; gap:18px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:18px; }
  h1,h2 { margin:0 0 10px 0; }
  .top { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; }
  .grade { display:inline-flex; align-items:center; gap:8px; padding:6px 14px; border-radius:999px; border:1px solid var(--accent); font-weight:700; font-size:15px; }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(130px,1fr)); gap:10px; margin-top:12px; }
  .kpi { border:1px solid var(--border); border-radius:8px; padding:10px 12px; background:var(--bg); }
  .kpi small { display:block; color:var(--muted); text-transform:uppercase; font-size:11px; }
  .kpi b { font-size:18px; font-variant-numeric:tabular-nums; }
  .lang-bar { height:10px; border-radius:6px; overflow:hidden; display:flex; background:var(--border); margin:12px 0 8px; }
  .lang-legend { display:flex; flex-wrap:wrap; gap:14px; font-size:12px; color:var(--muted); }
  .lang-item i { display:inline-block; width:9px; height:9px; border-radius:50%; margin-right:5px; }
  .svg-box { overflow-x:auto; text-align:center; }
  .svg-box svg { max-width:100%; height:auto; }
  .badge { display:inline-block; padding:1px 7px; border-radius:4px; font-size:11px; font-weight:700; }
  .badge-error { background:rgba(207,34,46,.14); color:var(--err); }
  .badge-warning { background:rgba(210,153,34,.18); color:var(--warn); }
  .badge-info { background:rgba(9,105,218,.14); color:var(--accent); }
  .muted { color:var(--muted); }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:12.5px; }
  .num { text-align:right; font-variant-numeric:tabular-nums; }
  input[type=search] { width:100%; max-width:340px; padding:7px 10px; border-radius:6px; border:1px solid var(--border); background:var(--bg); color:var(--text); margin-bottom:10px; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th,td { padding:7px 8px; border-bottom:1px solid var(--border); text-align:left; }
  th { color:var(--muted); font-size:11.5px; text-transform:uppercase; }
  .smell-list,.mono-list { margin:0; padding-left:18px; display:flex; flex-direction:column; gap:6px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <div class="top">
      <div>
        <h1>${escapeHtml(report.repoName)}</h1>
        <div class="muted">Deterministic Static Architecture X-Ray · Zero AI · Generated ${escapeHtml(report.generatedAt)}</div>
      </div>
      <div class="grade">Health ${escapeHtml(s.healthGrade)} · ${s.healthScore}/100</div>
    </div>
    <div class="kpis">
      <div class="kpi"><small>Modules</small><b>${s.totalFiles}</b></div>
      <div class="kpi"><small>Code Lines</small><b>${s.totalCodeLines.toLocaleString()}</b></div>
      <div class="kpi"><small>Runtime Edges</small><b>${s.runtimeEdges}</b></div>
      <div class="kpi"><small>Type-Only Edges</small><b>${s.typeOnlyEdges}</b></div>
      <div class="kpi"><small>Runtime Cycles</small><b>${s.cycleCount}</b></div>
      <div class="kpi"><small>Rule Violations</small><b>${s.ruleViolationCount}</b></div>
      <div class="kpi"><small>Avg Complexity</small><b>${s.avgComplexity}</b></div>
    </div>
    <div class="lang-bar">${langBarHtml}</div>
    <div class="lang-legend">${langLegendHtml}</div>
  </div>
  <div class="card svg-box">${svgMarkup}</div>
  <div class="card">
    <h2>Architecture Smells (${report.health.smells.length})</h2>
    ${smellsHtml}
  </div>
  <div class="card">
    <h2>Runtime Dependency Cycles (${report.cycles.length}${report.typeOnlyCycles.length > 0 ? ` · +${report.typeOnlyCycles.length} type-only` : ''})</h2>
    ${cyclesHtml}
  </div>
  <div class="card">
    <h2>Modules (${report.nodes.length})</h2>
    <input id="mod-filter" type="search" placeholder="Filter modules by path or language..." />
    <table>
      <thead><tr><th>Path</th><th>Lang</th><th class="num">Code</th><th class="num">Cx</th><th class="num">In</th><th class="num">Out</th><th class="num">Hotspot</th><th>Status</th></tr></thead>
      <tbody id="mod-tbody">${moduleRowsHtml}</tbody>
    </table>
  </div>
</div>
<script>
  const inp = document.getElementById('mod-filter');
  const rows = Array.from(document.querySelectorAll('#mod-tbody tr'));
  inp && inp.addEventListener('input', () => {
    const q = inp.value.trim().toLowerCase();
    for (const r of rows) {
      r.style.display = !q || (r.getAttribute('data-search') || '').includes(q) ? '' : 'none';
    }
  });
</script>
</body>
</html>
`;
}
