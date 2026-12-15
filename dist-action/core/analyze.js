import { buildConfigIndex } from './configs.js';
import { findStronglyConnectedComponents } from './graph.js';
import { analyzeCommits } from './hotspot.js';
import { detectLanguage, isTestFile } from './lexer.js';
import { parseSourceFile } from './parsers/index.js';
import { dirnamePosix, normalizeRepoPath } from './path_posix.js';
import { resolveDependencies } from './resolver.js';
export function analyzeRepository(files, commits = [], options = {}) {
    const normalizedFiles = files
        .map((f) => ({
        ...f,
        path: normalizeRepoPath(f.path),
    }))
        .filter((f) => f.path.length > 0)
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const configs = buildConfigIndex(normalizedFiles);
    const includeTests = options.includeTests ?? true;
    const parsedFiles = [];
    for (const file of normalizedFiles) {
        const lang = detectLanguage(file.path);
        if (!lang)
            continue;
        if (!includeTests && isTestFile(file.path, lang))
            continue;
        const parsed = parseSourceFile(file);
        if (parsed) {
            parsedFiles.push(parsed);
        }
    }
    const activePaths = parsedFiles.map((p) => p.path);
    const { edges, externalByFile } = resolveDependencies(parsedFiles, activePaths, configs);
    const cycles = findStronglyConnectedComponents(activePaths, edges);
    const cycleIdByNode = new Map();
    for (const cycle of cycles) {
        for (const nodePath of cycle.nodes) {
            cycleIdByNode.set(nodePath, cycle.id);
        }
    }
    const inDegree = new Map();
    const outDegree = new Map();
    for (const edge of edges) {
        outDegree.set(edge.from, (outDegree.get(edge.from) ?? 0) + 1);
        inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
        const cFrom = cycleIdByNode.get(edge.from);
        const cTo = cycleIdByNode.get(edge.to);
        if (cFrom && cTo && cFrom === cTo) {
            edge.inCycle = true;
        }
    }
    const hotspots = analyzeCommits(commits, activePaths, options.nowMs);
    const hotspotByPath = new Map();
    for (const h of hotspots.hotspots) {
        hotspotByPath.set(h.path, h);
    }
    const languages = {
        typescript: 0,
        javascript: 0,
        python: 0,
        rust: 0,
        go: 0,
    };
    let totalLoc = 0;
    let totalCodeLines = 0;
    let totalComplexity = 0;
    let filesInCycles = 0;
    const extDepMap = new Map();
    const nodes = parsedFiles.map((pf) => {
        const dir = dirnamePosix(pf.path);
        const directory = dir === '.' ? '' : dir;
        const cycleId = cycleIdByNode.get(pf.path) ?? null;
        const exts = externalByFile.get(pf.path) ?? [];
        const hotspot = hotspotByPath.get(pf.path);
        languages[pf.language]++;
        totalLoc += pf.loc;
        totalCodeLines += pf.codeLines;
        totalComplexity += pf.complexity;
        if (cycleId !== null)
            filesInCycles++;
        for (const pkg of exts) {
            let importers = extDepMap.get(pkg);
            if (!importers) {
                importers = new Set();
                extDepMap.set(pkg, importers);
            }
            importers.add(pf.path);
        }
        return {
            path: pf.path,
            language: pf.language,
            directory,
            loc: pf.loc,
            codeLines: pf.codeLines,
            complexity: pf.complexity,
            inDegree: inDegree.get(pf.path) ?? 0,
            outDegree: outDegree.get(pf.path) ?? 0,
            cycleId,
            externalImports: exts,
            exports: pf.exports,
            ...(hotspot ? { hotspot } : {}),
        };
    });
    nodes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const externalDependencies = {};
    for (const pkg of Array.from(extDepMap.keys()).sort((a, b) => a < b ? -1 : a > b ? 1 : 0)) {
        externalDependencies[pkg] = Array.from(extDepMap.get(pkg)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    }
    return {
        schemaVersion: '1.0.0',
        repoName: options.repoName ?? 'repository',
        generatedAt: options.nowMs !== undefined
            ? new Date(options.nowMs).toISOString()
            : new Date().toISOString(),
        truncated: Boolean(options.truncated),
        summary: {
            totalFiles: nodes.length,
            totalLoc,
            totalCodeLines,
            totalInternalEdges: edges.length,
            totalExternalPackages: Object.keys(externalDependencies).length,
            cycleCount: cycles.length,
            filesInCycles,
            languages,
            avgComplexity: nodes.length > 0
                ? Math.round((totalComplexity / nodes.length) * 100) / 100
                : 0,
        },
        nodes,
        edges,
        cycles,
        hotspots,
        externalDependencies,
    };
}
export function formatMarkdownSummary(report, blast) {
    const lines = [];
    lines.push(`## RepoXray Architecture Report — \`${report.repoName}\``);
    lines.push('');
    if (blast) {
        lines.push(`### Blast Radius: **${blast.riskScore}/100 (${blast.riskTier})**`);
        lines.push('');
        lines.push(`| Metric | Value |`);
        lines.push(`| :--- | :--- |`);
        lines.push(`| Changed Files | ${blast.changedFiles.length} |`);
        lines.push(`| Direct Dependents | ${blast.directDependents.length} |`);
        lines.push(`| Transitive Dependents | ${blast.transitiveDependents.length} |`);
        lines.push(`| Total Impacted | ${blast.totalImpactedCount}/${report.summary.totalFiles} (${blast.impactedRatioPercent}%) |`);
        if (blast.cycleDelta) {
            lines.push(`| Cycle Delta | +${blast.cycleDelta.added.length} new / -${blast.cycleDelta.resolved.length} resolved / ${blast.cycleDelta.persisting.length} persisting |`);
        }
        else {
            lines.push(`| Cycle Delta | unavailable (no base snapshot) |`);
        }
        lines.push('');
        if (blast.transitiveDependents.length > 0) {
            lines.push('#### Impacted Dependents');
            for (const dep of blast.transitiveDependents.slice(0, 20)) {
                const flags = [];
                if (dep.isHotspot)
                    flags.push('hotspot');
                if (dep.busFactorRisk)
                    flags.push('bus-factor');
                const suffix = flags.length > 0 ? ` [${flags.join(', ')}]` : '';
                lines.push(`- \`${dep.path}\` (hop ${dep.distance}, via \`${dep.viaPath.join(' -> ')}\`)${suffix}`);
            }
            if (blast.transitiveDependents.length > 20) {
                lines.push(`- ... and ${blast.transitiveDependents.length - 20} more impacted modules`);
            }
            lines.push('');
        }
        if (blast.busFactorAlerts.length > 0) {
            lines.push('#### Bus-Factor Warnings');
            for (const bf of blast.busFactorAlerts) {
                lines.push(`- \`${bf.path}\`: ${Math.round(bf.topAuthorShare * 100)}% of ${bf.commits} commits by \`${bf.topAuthor}\``);
            }
            lines.push('');
        }
    }
    lines.push('### Repository Summary');
    lines.push('');
    lines.push(`| Stat | Count |`);
    lines.push(`| :--- | ---: |`);
    lines.push(`| Analyzed Modules | ${report.summary.totalFiles} |`);
    lines.push(`| Total LOC | ${report.summary.totalLoc} |`);
    lines.push(`| Internal Edges | ${report.summary.totalInternalEdges} |`);
    lines.push(`| External Packages | ${report.summary.totalExternalPackages} |`);
    lines.push(`| Dependency Cycles | ${report.summary.cycleCount} |`);
    lines.push(`| Avg Complexity | ${report.summary.avgComplexity} |`);
    lines.push('');
    if (report.cycles.length > 0) {
        lines.push('### Dependency Cycles');
        for (const c of report.cycles.slice(0, 10)) {
            lines.push(`- **${c.id}**: ${c.nodes.map((n) => `\`${n}\``).join(' <-> ')}`);
        }
        if (report.cycles.length > 10) {
            lines.push(`- ... and ${report.cycles.length - 10} more cycles`);
        }
        lines.push('');
    }
    if (report.hotspots.hotspots.length > 0) {
        lines.push('### Top Churn Hotspots');
        for (const h of report.hotspots.hotspots.slice(0, 5)) {
            lines.push(`- \`${h.path}\` — score **${h.hotspotScore}** (${h.commits} commits, ${h.churn} churn, top author \`${h.topAuthor}\`)`);
        }
        lines.push('');
    }
    return lines.join('\n');
}
