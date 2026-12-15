import { isTestFile } from './lexer.js';
import { basenamePosix } from './path_posix.js';
export function healthGradeFromScore(score) {
    if (score >= 95)
        return 'A+';
    if (score >= 88)
        return 'A';
    if (score >= 80)
        return 'A-';
    if (score >= 72)
        return 'B+';
    if (score >= 64)
        return 'B';
    if (score >= 52)
        return 'C';
    if (score >= 40)
        return 'D';
    return 'F';
}
function isLikelyEntrypointOrConfig(filePath) {
    const base = basenamePosix(filePath).toLowerCase();
    if (base === 'index.ts' ||
        base === 'index.tsx' ||
        base === 'index.js' ||
        base === 'main.ts' ||
        base === 'main.js' ||
        base === 'main.py' ||
        base === 'main.rs' ||
        base === 'main.go' ||
        base === 'lib.rs' ||
        base === 'build.rs' ||
        base === 'cli.ts' ||
        base === 'cli.js' ||
        base === 'app.ts' ||
        base === 'app.py' ||
        base === '__init__.py' ||
        base === '__main__.py' ||
        base === 'conftest.py' ||
        base === 'setup.py' ||
        base === 'doc.go') {
        return true;
    }
    return base.includes('.config.') || base.endsWith('_config.py');
}
function round2(n) {
    return Math.round(n * 100) / 100;
}
export function computeArchitectureHealth(params) {
    const { nodes, edges, cycles, hotspots, ruleViolations } = params;
    const totalFiles = nodes.length;
    if (totalFiles === 0) {
        return {
            score: 100,
            grade: 'A+',
            orphanCount: 0,
            orphanRatio: 0,
            maxFanIn: 0,
            maxFanOut: 0,
            hiddenCoChangeCount: 0,
            breakdown: {
                cyclePenalty: 0,
                couplingPenalty: 0,
                hotspotRiskPenalty: 0,
                busFactorPenalty: 0,
                orphanPenalty: 0,
                coChangePenalty: 0,
            },
            smells: [],
        };
    }
    const smells = [];
    // 1. Runtime cycles penalty (max 35)
    const filesInCycles = nodes.filter((n) => n.cycleId !== null).length;
    const cycleFileRatio = filesInCycles / totalFiles;
    const cyclePenalty = Math.min(35, cycles.length * 4 + cycleFileRatio * 45);
    for (const cycle of cycles.slice(0, 5)) {
        smells.push({
            id: `smell:cycle:${cycle.id}`,
            severity: 'error',
            category: 'cycle',
            message: `Runtime dependency cycle across ${cycle.nodes.length} module(s): ${cycle.nodes.slice(0, 4).join(' <-> ')}${cycle.nodes.length > 4 ? ' ...' : ''}`,
            files: cycle.nodes.slice(0, 8),
        });
    }
    // 2. Coupling & hub concentration penalty (max 18)
    let maxFanIn = 0;
    let maxFanOut = 0;
    const highOutHubs = [];
    for (const n of nodes) {
        if (n.inDegree > maxFanIn)
            maxFanIn = n.inDegree;
        if (n.outDegree > maxFanOut)
            maxFanOut = n.outDegree;
        if (n.outDegree >= 15 || (n.inDegree + n.outDegree >= 28 && n.complexity >= 25)) {
            highOutHubs.push(n);
        }
    }
    const avgDegree = edges.length / totalFiles;
    const couplingPenalty = Math.min(18, highOutHubs.length * 3 + Math.max(0, avgDegree - 3.5) * 2.5 + (maxFanOut >= 20 ? 4 : 0));
    highOutHubs
        .sort((a, b) => b.outDegree + b.inDegree - (a.outDegree + a.inDegree) || (a.path < b.path ? -1 : 1))
        .slice(0, 3)
        .forEach((hub) => {
        smells.push({
            id: `smell:hub:${hub.path}`,
            severity: 'warning',
            category: 'coupling',
            message: `High-coupling hub (${hub.inDegree} in / ${hub.outDegree} out, complexity ${hub.complexity})`,
            files: [hub.path],
        });
    });
    // 3. Hotspot x complexity risk penalty (max 18)
    const riskyHotspots = nodes
        .filter((n) => {
        const score = n.hotspot?.hotspotScore ?? 0;
        return (score >= 40 && n.complexity >= 20) || (score >= 60 && n.complexity >= 12);
    })
        .sort((a, b) => (b.hotspot?.hotspotScore ?? 0) * b.complexity -
        (a.hotspot?.hotspotScore ?? 0) * a.complexity);
    const hotspotRiskPenalty = Math.min(18, riskyHotspots.length * 3.5);
    for (const rh of riskyHotspots.slice(0, 3)) {
        smells.push({
            id: `smell:hotspot:${rh.path}`,
            severity: 'warning',
            category: 'hotspot',
            message: `Complex churn hotspot (hotspot ${Math.round(rh.hotspot?.hotspotScore ?? 0)}, complexity ${rh.complexity}, ${rh.hotspot?.commits ?? 0} commits)`,
            files: [rh.path],
        });
    }
    // 4. Bus-factor exposure penalty (max 12)
    const busCount = hotspots.busFactorWarnings.length;
    const busFactorPenalty = Math.min(12, Math.min(4, busCount) * 3);
    const criticalBus = hotspots.busFactorWarnings
        .filter((b) => {
        const node = nodes.find((n) => n.path === b.path);
        return (node?.inDegree ?? 0) >= 2 || b.hotspotScore >= 35;
    })
        .slice(0, 3);
    for (const bf of criticalBus) {
        smells.push({
            id: `smell:bus:${bf.path}`,
            severity: 'warning',
            category: 'bus-factor',
            message: `Single-author bus-factor risk: ${Math.round(bf.topAuthorShare * 100)}% of ${bf.commits} commits by ${bf.topAuthor}`,
            files: [bf.path],
        });
    }
    // 5. Orphan ratio penalty (max 9)
    const orphanNodes = nodes.filter((n) => n.inDegree === 0 && n.outDegree === 0);
    const orphanCount = orphanNodes.length;
    const orphanRatio = round2(orphanCount / totalFiles);
    const nonEntryOrphans = orphanNodes.filter((n) => !isTestFile(n.path, n.language) && !isLikelyEntrypointOrConfig(n.path));
    const penalizedOrphanRatio = totalFiles > 3 ? nonEntryOrphans.length / totalFiles : 0;
    const orphanPenalty = Math.min(9, Math.max(0, penalizedOrphanRatio - 0.15) * 18);
    if (nonEntryOrphans.length >= 3 && penalizedOrphanRatio >= 0.25) {
        smells.push({
            id: 'smell:orphans',
            severity: 'info',
            category: 'orphan',
            message: `${nonEntryOrphans.length} isolated non-test modules have zero static internal edges`,
            files: nonEntryOrphans.slice(0, 6).map((n) => n.path),
        });
    }
    // 6. Hidden co-change coupling penalty (max 8)
    const directPairs = new Set();
    for (const e of edges) {
        directPairs.add(`${e.from}\0${e.to}`);
        directPairs.add(`${e.to}\0${e.from}`);
    }
    const hiddenCoChanges = hotspots.coChanges.filter((pair) => pair.sharedCommits >= 3 &&
        pair.coupling >= 0.6 &&
        !directPairs.has(`${pair.fileA}\0${pair.fileB}`));
    const coChangePenalty = Math.min(8, hiddenCoChanges.length * 2);
    for (const hc of hiddenCoChanges.slice(0, 3)) {
        smells.push({
            id: `smell:cochange:${hc.fileA}:${hc.fileB}`,
            severity: 'info',
            category: 'co-change',
            message: `Hidden co-change coupling (${Math.round(hc.coupling * 100)}% across ${hc.sharedCommits} shared commits) with no static import edge`,
            files: [hc.fileA, hc.fileB],
        });
    }
    // 7. Surface rule violations as smells (bounded small penalty so rule failures show in grade)
    const ruleErrorCount = ruleViolations.filter((v) => v.severity === 'error').length;
    for (const v of ruleViolations.slice(0, 5)) {
        smells.push({
            id: `smell:rule:${v.ruleId}:${v.from ?? ''}:${v.to ?? ''}`,
            severity: v.severity,
            category: 'rule',
            message: `[${v.ruleId}] ${v.message}`,
            files: [v.from, v.to].filter((x) => Boolean(x)),
        });
    }
    const totalPenalty = cyclePenalty +
        couplingPenalty +
        hotspotRiskPenalty +
        busFactorPenalty +
        orphanPenalty +
        coChangePenalty +
        Math.min(10, ruleErrorCount * 2);
    const score = Math.max(0, Math.min(100, Math.round(100 - totalPenalty)));
    const grade = healthGradeFromScore(score);
    return {
        score,
        grade,
        orphanCount,
        orphanRatio,
        maxFanIn,
        maxFanOut,
        hiddenCoChangeCount: hiddenCoChanges.length,
        breakdown: {
            cyclePenalty: round2(cyclePenalty),
            couplingPenalty: round2(couplingPenalty),
            hotspotRiskPenalty: round2(hotspotRiskPenalty),
            busFactorPenalty: round2(busFactorPenalty),
            orphanPenalty: round2(orphanPenalty),
            coChangePenalty: round2(coChangePenalty),
        },
        smells,
    };
}
