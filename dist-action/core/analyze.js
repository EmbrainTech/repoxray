import { buildConfigIndex } from './configs.js';
import { findStronglyConnectedComponents } from './graph.js';
import { computeArchitectureHealth } from './health.js';
import { analyzeCommits } from './hotspot.js';
import { detectLanguage, isTestFile } from './lexer.js';
import { parseSourceFile } from './parsers/index.js';
import { dirnamePosix, normalizeRepoPath } from './path_posix.js';
import { resolveDependencies } from './resolver.js';
import { evaluateArchitectureRules, matchesAnyGlob, parseRepoXrayConfig, } from './rules.js';
function mergeConfigs(fileConfig, optConfig, optExclude) {
    if (!fileConfig && !optConfig && (!optExclude || optExclude.length === 0)) {
        return undefined;
    }
    const mergedExclude = [
        ...(fileConfig?.exclude ?? []),
        ...(optConfig?.exclude ?? []),
        ...(optExclude ?? []),
    ];
    return {
        ...fileConfig,
        ...optConfig,
        ...(mergedExclude.length > 0 ? { exclude: Array.from(new Set(mergedExclude)) } : {}),
    };
}
function extractTypeOnlyCycles(runtimeCycles, allCycles) {
    const runtimeSigs = new Set(runtimeCycles.map((c) => c.nodes.join('\0')));
    const runtimeNodeSets = runtimeCycles.map((c) => new Set(c.nodes));
    const typeOnly = [];
    for (const cycle of allCycles) {
        const sig = cycle.nodes.join('\0');
        if (runtimeSigs.has(sig))
            continue;
        // Skip if every node is already covered by an identical runtime cycle
        const fullyInsideSingleRuntime = runtimeNodeSets.some((rs) => rs.size === cycle.nodes.length && cycle.nodes.every((n) => rs.has(n)));
        if (!fullyInsideSingleRuntime) {
            typeOnly.push(cycle);
        }
    }
    return typeOnly;
}
/**
 * Detects Go inter-package dependency cycles across multi-file packages.
 * Because Go imports resolve to a canonical package representative file,
 * cycles like `a/helper.go -> b/main.go` and `b/helper.go -> a/main.go`
 * must be closed at the package-directory level without creating fake intra-package cycles.
 */
function findGoPackageCycles(parsedFiles, edges, existingCycles) {
    const goDirByFile = new Map();
    const goDirs = new Set();
    for (const pf of parsedFiles) {
        if (pf.language === 'go' && !isTestFile(pf.path, 'go')) {
            const rawDir = dirnamePosix(pf.path);
            const dir = rawDir === '.' ? '' : rawDir;
            goDirByFile.set(pf.path, dir);
            goDirs.add(dir);
        }
    }
    if (goDirs.size < 2)
        return [];
    const pkgKey = (dir) => `go-pkg:${dir}`;
    const pkgNodes = Array.from(goDirs).map(pkgKey);
    const pkgEdges = [];
    const crossPkgGoEdges = [];
    for (const edge of edges) {
        const df = goDirByFile.get(edge.from);
        const dt = goDirByFile.get(edge.to);
        if (df === undefined || dt === undefined || df === dt)
            continue;
        pkgEdges.push({ from: pkgKey(df), to: pkgKey(dt) });
        crossPkgGoEdges.push(edge);
    }
    if (pkgEdges.length === 0)
        return [];
    const pkgSccs = findStronglyConnectedComponents(pkgNodes, pkgEdges).filter((scc) => scc.nodes.length >= 2);
    if (pkgSccs.length === 0)
        return [];
    const existingFileSet = new Set();
    for (const c of existingCycles) {
        for (const n of c.nodes)
            existingFileSet.add(n);
    }
    const goCycles = [];
    for (const scc of pkgSccs) {
        const sccDirSet = new Set(scc.nodes.map((k) => k.slice('go-pkg:'.length)));
        const involvedFiles = new Set();
        const internalEdges = [];
        const seenEdgeKey = new Set();
        for (const edge of crossPkgGoEdges) {
            const df = goDirByFile.get(edge.from);
            const dt = goDirByFile.get(edge.to);
            if (sccDirSet.has(df) && sccDirSet.has(dt)) {
                involvedFiles.add(edge.from);
                involvedFiles.add(edge.to);
                const ek = `${edge.from}\0${edge.to}`;
                if (!seenEdgeKey.has(ek)) {
                    seenEdgeKey.add(ek);
                    internalEdges.push({ from: edge.from, to: edge.to });
                }
            }
        }
        const sortedFiles = Array.from(involvedFiles).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        if (sortedFiles.length < 2)
            continue;
        // Skip if file-level Tarjan already captured the exact same cycle files
        if (sortedFiles.every((f) => existingFileSet.has(f)))
            continue;
        internalEdges.sort((a, b) => {
            if (a.from !== b.from)
                return a.from < b.from ? -1 : 1;
            return a.to < b.to ? -1 : a.to > b.to ? 1 : 0;
        });
        goCycles.push({
            id: `cycle:${sortedFiles[0]}`,
            nodes: sortedFiles,
            edges: internalEdges,
            isSelfLoop: false,
        });
    }
    return goCycles;
}
function mergeCycleGroups(primary, extra) {
    if (extra.length === 0)
        return primary;
    const bySig = new Map();
    for (const c of [...primary, ...extra]) {
        bySig.set(c.nodes.join('\0'), c);
    }
    return Array.from(bySig.values()).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
export function analyzeRepository(files, commits = [], options = {}) {
    const normalizedFiles = files
        .map((f) => ({
        ...f,
        path: normalizeRepoPath(f.path),
    }))
        .filter((f) => f.path.length > 0)
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    // Auto-discover root `.repoxray.json` when present in input files (strictly validated!)
    let discoveredConfig = null;
    const cfgFile = normalizedFiles.find((f) => f.path === '.repoxray.json' || f.path.toLowerCase() === '.repoxray.json');
    if (cfgFile && !options.config) {
        discoveredConfig = parseRepoXrayConfig(cfgFile.content, cfgFile.path);
    }
    else if (cfgFile && options.config) {
        discoveredConfig = parseRepoXrayConfig(cfgFile.content, cfgFile.path);
    }
    const effectiveConfig = mergeConfigs(discoveredConfig, options.config, options.exclude);
    const configs = buildConfigIndex(normalizedFiles);
    const includeTests = options.includeTests ?? effectiveConfig?.includeTests ?? true;
    const includeTypeCycles = options.includeTypeCycles ?? effectiveConfig?.includeTypeCycles ?? false;
    const excludeGlobs = effectiveConfig?.exclude;
    const parsedFiles = [];
    for (const file of normalizedFiles) {
        const lang = detectLanguage(file.path);
        if (!lang)
            continue;
        if (matchesAnyGlob(file.path, excludeGlobs))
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
    const runtimeEdges = edges.filter((e) => !e.isTypeOnly);
    const typeOnlyEdgeCount = edges.length - runtimeEdges.length;
    const rawRuntimeCycles = findStronglyConnectedComponents(activePaths, runtimeEdges);
    const goPkgRuntimeCycles = findGoPackageCycles(parsedFiles, runtimeEdges, rawRuntimeCycles);
    const runtimeCycles = mergeCycleGroups(rawRuntimeCycles, goPkgRuntimeCycles);
    const rawAllCycles = typeOnlyEdgeCount > 0 ? findStronglyConnectedComponents(activePaths, edges) : rawRuntimeCycles;
    const allCycles = typeOnlyEdgeCount > 0
        ? mergeCycleGroups(rawAllCycles, findGoPackageCycles(parsedFiles, edges, rawAllCycles))
        : runtimeCycles;
    const typeOnlyCycles = typeOnlyEdgeCount > 0 ? extractTypeOnlyCycles(runtimeCycles, allCycles) : [];
    const cycles = includeTypeCycles ? allCycles : runtimeCycles;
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
        if (cFrom && cTo && cFrom === cTo && (includeTypeCycles || !edge.isTypeOnly)) {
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
    const ruleViolations = evaluateArchitectureRules(nodes, edges, cycles, effectiveConfig);
    const health = computeArchitectureHealth({
        nodes,
        edges,
        cycles,
        hotspots,
        ruleViolations,
    });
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
            runtimeEdges: runtimeEdges.length,
            typeOnlyEdges: typeOnlyEdgeCount,
            totalExternalPackages: Object.keys(externalDependencies).length,
            cycleCount: cycles.length,
            typeOnlyCycleCount: typeOnlyCycles.length,
            filesInCycles,
            orphanCount: health.orphanCount,
            languages,
            avgComplexity: nodes.length > 0
                ? Math.round((totalComplexity / nodes.length) * 100) / 100
                : 0,
            healthScore: health.score,
            healthGrade: health.grade,
            ruleViolationCount: ruleViolations.length,
        },
        health,
        nodes,
        edges,
        cycles,
        typeOnlyCycles,
        ruleViolations,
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
    lines.push(`| Architecture Health | **${report.summary.healthGrade}** (${report.summary.healthScore}/100) |`);
    lines.push(`| Analyzed Modules | ${report.summary.totalFiles} |`);
    lines.push(`| Total LOC | ${report.summary.totalLoc} |`);
    lines.push(`| Internal Edges | ${report.summary.totalInternalEdges} (${report.summary.runtimeEdges} runtime, ${report.summary.typeOnlyEdges} type-only) |`);
    lines.push(`| External Packages | ${report.summary.totalExternalPackages} |`);
    lines.push(`| Runtime Cycles | ${report.summary.cycleCount}${report.summary.typeOnlyCycleCount > 0 ? ` (+${report.summary.typeOnlyCycleCount} type-only)` : ''} |`);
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
