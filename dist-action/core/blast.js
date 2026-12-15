import { computeCycleDelta } from './graph.js';
import { isTestFile } from './lexer.js';
import { normalizeRepoPath } from './path_posix.js';
export function riskTierFromScore(score) {
    if (score >= 75)
        return 'CRITICAL';
    if (score >= 50)
        return 'HIGH';
    if (score >= 25)
        return 'MEDIUM';
    return 'LOW';
}
export function computeBlastRadius(report, changedFiles, baseReport) {
    const normalizedChanged = Array.from(new Set(changedFiles.map(normalizeRepoPath).filter(Boolean))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const nodeByPath = new Map();
    const goNonTestByDir = new Map();
    for (const node of report.nodes) {
        nodeByPath.set(node.path, node);
        if (node.language === 'go' && !isTestFile(node.path, 'go')) {
            const list = goNonTestByDir.get(node.directory) ?? [];
            list.push(node.path);
            goNonTestByDir.set(node.directory, list);
        }
    }
    for (const list of goNonTestByDir.values()) {
        list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }
    const hotspotByPath = new Map();
    for (const h of report.hotspots.hotspots) {
        hotspotByPath.set(h.path, h);
    }
    for (const node of report.nodes) {
        if (node.hotspot && !hotspotByPath.has(node.path)) {
            hotspotByPath.set(node.path, node.hotspot);
        }
    }
    // Reverse dependency graph: if `from -> to`, changing `to` impacts `from`.
    const revAdj = new Map();
    for (const edge of report.edges) {
        let set = revAdj.get(edge.to);
        if (!set) {
            set = new Set();
            revAdj.set(edge.to, set);
        }
        set.add(edge.from);
    }
    const baseNodeByPath = new Map();
    const baseGoNonTestByDir = new Map();
    const baseRevAdj = new Map();
    const baseHotspotByPath = new Map();
    if (baseReport) {
        for (const node of baseReport.nodes) {
            baseNodeByPath.set(node.path, node);
            if (node.language === 'go' && !isTestFile(node.path, 'go')) {
                const list = baseGoNonTestByDir.get(node.directory) ?? [];
                list.push(node.path);
                baseGoNonTestByDir.set(node.directory, list);
            }
            if (node.hotspot) {
                baseHotspotByPath.set(node.path, node.hotspot);
            }
        }
        for (const h of baseReport.hotspots.hotspots) {
            if (!baseHotspotByPath.has(h.path)) {
                baseHotspotByPath.set(h.path, h);
            }
        }
        for (const edge of baseReport.edges) {
            let set = baseRevAdj.get(edge.to);
            if (!set) {
                set = new Set();
                baseRevAdj.set(edge.to, set);
            }
            set.add(edge.from);
        }
    }
    const visited = new Set(normalizedChanged);
    const queue = [];
    const transitiveDependents = [];
    const deletedChangedFiles = [];
    for (const cf of normalizedChanged) {
        if (nodeByPath.has(cf)) {
            queue.push({ path: cf, distance: 0, viaPath: [cf] });
        }
        else if (baseNodeByPath.has(cf)) {
            // Deleted module present in baseReport: seed reverse-BFS from its base importers & Go siblings!
            deletedChangedFiles.push(cf);
            const baseSeedNeighbors = new Set(baseRevAdj.get(cf) ?? []);
            const deletedBaseNode = baseNodeByPath.get(cf);
            if (deletedBaseNode.language === 'go' && !isTestFile(cf, 'go')) {
                for (const sib of baseGoNonTestByDir.get(deletedBaseNode.directory) ?? []) {
                    if (sib !== cf)
                        baseSeedNeighbors.add(sib);
                }
            }
            const sortedSeeds = Array.from(baseSeedNeighbors).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
            for (const seedPath of sortedSeeds) {
                if (visited.has(seedPath))
                    continue;
                if (!nodeByPath.has(seedPath))
                    continue;
                visited.add(seedPath);
                const viaPath = [cf, seedPath];
                const hotspot = hotspotByPath.get(seedPath) ?? baseHotspotByPath.get(seedPath);
                transitiveDependents.push({
                    path: seedPath,
                    distance: 1,
                    viaPath,
                    isHotspot: (hotspot?.hotspotScore ?? 0) >= 50,
                    busFactorRisk: hotspot?.busFactorRisk ?? false,
                });
                queue.push({ path: seedPath, distance: 1, viaPath });
            }
        }
    }
    let head = 0;
    while (head < queue.length) {
        const cur = queue[head++];
        const neighbors = new Set(revAdj.get(cur.path) ?? []);
        // Same-package Go sibling propagation without emitting fake intra-package cycles
        const curNode = nodeByPath.get(cur.path);
        if (curNode && curNode.language === 'go' && !isTestFile(curNode.path, 'go')) {
            const siblings = goNonTestByDir.get(curNode.directory) ?? [];
            for (const sib of siblings) {
                if (sib !== cur.path) {
                    neighbors.add(sib);
                }
            }
        }
        const sortedNeighbors = Array.from(neighbors).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
        for (const nextPath of sortedNeighbors) {
            if (visited.has(nextPath))
                continue;
            if (!nodeByPath.has(nextPath))
                continue;
            visited.add(nextPath);
            const nextDist = cur.distance + 1;
            const viaPath = [...cur.viaPath, nextPath];
            const hotspot = hotspotByPath.get(nextPath);
            transitiveDependents.push({
                path: nextPath,
                distance: nextDist,
                viaPath,
                isHotspot: (hotspot?.hotspotScore ?? 0) >= 50,
                busFactorRisk: hotspot?.busFactorRisk ?? false,
            });
            queue.push({ path: nextPath, distance: nextDist, viaPath });
        }
    }
    transitiveDependents.sort((a, b) => {
        if (a.distance !== b.distance)
            return a.distance - b.distance;
        return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
    const directDependents = transitiveDependents
        .filter((n) => n.distance === 1)
        .map((n) => n.path)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const existingChanged = normalizedChanged.filter((p) => nodeByPath.has(p) || baseNodeByPath.has(p));
    const uniqueImpacted = new Set([
        ...existingChanged,
        ...directDependents,
        ...transitiveDependents.map((n) => n.path),
    ]);
    const totalImpactedCount = uniqueImpacted.size;
    const totalFiles = Math.max(report.nodes.length, deletedChangedFiles.length > 0 ? report.nodes.length + deletedChangedFiles.length : 0);
    const impactedRatioPercent = totalFiles > 0
        ? Math.min(100, Math.round((totalImpactedCount / totalFiles) * 10000) / 100)
        : 0;
    const touchedHotspots = [];
    const busFactorAlerts = [];
    for (const p of Array.from(uniqueImpacted).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
        const h = hotspotByPath.get(p) ?? baseHotspotByPath.get(p);
        if (h && h.hotspotScore > 0) {
            touchedHotspots.push(h);
        }
        if (h && h.busFactorRisk) {
            busFactorAlerts.push(h);
        }
    }
    touchedHotspots.sort((a, b) => {
        if (b.hotspotScore !== a.hotspotScore)
            return b.hotspotScore - a.hotspotScore;
        return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
    busFactorAlerts.sort((a, b) => {
        if (b.commits !== a.commits)
            return b.commits - a.commits;
        return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
    const cycleDelta = baseReport
        ? computeCycleDelta(baseReport.cycles, report.cycles)
        : null;
    let touchedCycleFiles = 0;
    for (const cf of normalizedChanged) {
        const node = nodeByPath.get(cf);
        if (node && node.cycleId !== null) {
            touchedCycleFiles++;
        }
    }
    // Exact Section 4.1 deterministic risk formula
    const reachScore = Math.min(45, (impactedRatioPercent / 100) * 60 + Math.min(20, transitiveDependents.length * 1.5));
    const hotspotScore = Math.min(25, touchedHotspots.reduce((s, h) => s + h.hotspotScore * 0.25, 0));
    const cycleScore = Math.min(20, (cycleDelta ? cycleDelta.added.length * 10 : 0) + touchedCycleFiles * 4);
    const busFactorScore = Math.min(10, busFactorAlerts.length * 5);
    const riskScore = Math.round(Math.min(100, reachScore + hotspotScore + cycleScore + busFactorScore));
    const riskTier = riskTierFromScore(riskScore);
    const summaryLines = [
        `Risk Score: ${riskScore}/100 (${riskTier})`,
        `Changed files: ${normalizedChanged.length}${deletedChangedFiles.length > 0 ? ` (${deletedChangedFiles.length} deleted)` : ''} | Direct dependents: ${directDependents.length} | Transitive dependents: ${transitiveDependents.length} | Total impacted: ${totalImpactedCount}/${totalFiles} (${impactedRatioPercent}%)`,
    ];
    if (deletedChangedFiles.length > 0) {
        summaryLines.push(`Deleted modules traced from base snapshot: ${deletedChangedFiles.join(', ')}`);
    }
    if (cycleDelta) {
        summaryLines.push(`Cycle Delta: +${cycleDelta.added.length} added, -${cycleDelta.resolved.length} resolved, ${cycleDelta.persisting.length} persisting`);
    }
    else if (touchedCycleFiles > 0) {
        summaryLines.push(`Changed files inside dependency cycles: ${touchedCycleFiles}`);
    }
    if (touchedHotspots.length > 0) {
        summaryLines.push(`Touched hotspots: ${touchedHotspots.slice(0, 3).map((h) => `${h.path} (${h.hotspotScore})`).join(', ')}`);
    }
    if (busFactorAlerts.length > 0) {
        summaryLines.push(`Bus-factor warnings: ${busFactorAlerts.map((b) => `${b.path} (${b.topAuthor} ${Math.round(b.topAuthorShare * 100)}%)`).join(', ')}`);
    }
    return {
        changedFiles: normalizedChanged,
        directDependents,
        transitiveDependents,
        totalImpactedCount,
        impactedRatioPercent,
        touchedHotspots,
        busFactorAlerts,
        cycleDelta,
        riskScore,
        riskTier,
        summaryLines,
    };
}
