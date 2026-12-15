/**
 * Iterative explicit-stack Tarjan Strongly Connected Components algorithm.
 * Handles 50,000+ nodes without call-stack overflow and produces canonical,
 * deterministically ordered CycleGroups.
 */
export function findStronglyConnectedComponents(nodePaths, edges) {
    const sortedNodes = Array.from(new Set(nodePaths)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    const n = sortedNodes.length;
    if (n === 0)
        return [];
    const pathToIdx = new Map();
    for (let i = 0; i < n; i++) {
        pathToIdx.set(sortedNodes[i], i);
    }
    const adjSets = Array.from({ length: n }, () => new Set());
    const selfLoops = new Uint8Array(n);
    for (const edge of edges) {
        const u = pathToIdx.get(edge.from);
        const v = pathToIdx.get(edge.to);
        if (u === undefined || v === undefined)
            continue;
        if (u === v) {
            selfLoops[u] = 1;
        }
        adjSets[u].add(v);
    }
    const adj = adjSets.map((s) => Array.from(s).sort((a, b) => a - b));
    const indices = new Int32Array(n).fill(-1);
    const lowlink = new Int32Array(n).fill(-1);
    const onStack = new Uint8Array(n);
    const tarjanStack = [];
    const dfsStack = [];
    let currentIndex = 0;
    const sccs = [];
    for (let root = 0; root < n; root++) {
        if (indices[root] !== -1)
            continue;
        indices[root] = currentIndex;
        lowlink[root] = currentIndex;
        currentIndex++;
        tarjanStack.push(root);
        onStack[root] = 1;
        dfsStack.push({ v: root, edgeIdx: 0, parent: -1 });
        while (dfsStack.length > 0) {
            const frame = dfsStack[dfsStack.length - 1];
            const u = frame.v;
            const neighbors = adj[u];
            if (frame.edgeIdx < neighbors.length) {
                const w = neighbors[frame.edgeIdx++];
                if (indices[w] === -1) {
                    indices[w] = currentIndex;
                    lowlink[w] = currentIndex;
                    currentIndex++;
                    tarjanStack.push(w);
                    onStack[w] = 1;
                    dfsStack.push({ v: w, edgeIdx: 0, parent: u });
                }
                else if (onStack[w] === 1) {
                    if (indices[w] < lowlink[u]) {
                        lowlink[u] = indices[w];
                    }
                }
            }
            else {
                dfsStack.pop();
                if (lowlink[u] === indices[u]) {
                    const component = [];
                    while (tarjanStack.length > 0) {
                        const w = tarjanStack.pop();
                        onStack[w] = 0;
                        component.push(w);
                        if (w === u)
                            break;
                    }
                    if (component.length >= 2 || (component.length === 1 && selfLoops[component[0]] === 1)) {
                        sccs.push(component);
                    }
                }
                if (frame.parent !== -1 && lowlink[u] < lowlink[frame.parent]) {
                    lowlink[frame.parent] = lowlink[u];
                }
            }
        }
    }
    const cycles = sccs.map((comp) => {
        const compSet = new Set(comp);
        const nodes = comp.map((idx) => sortedNodes[idx]).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
        const internalEdges = [];
        for (const u of comp) {
            for (const v of adj[u]) {
                if (compSet.has(v)) {
                    internalEdges.push({ from: sortedNodes[u], to: sortedNodes[v] });
                }
            }
        }
        internalEdges.sort((a, b) => {
            if (a.from !== b.from)
                return a.from < b.from ? -1 : 1;
            return a.to < b.to ? -1 : a.to > b.to ? 1 : 0;
        });
        return {
            id: `cycle:${nodes[0]}`,
            nodes,
            edges: internalEdges,
            isSelfLoop: nodes.length === 1,
        };
    });
    cycles.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return cycles;
}
function cycleSignature(cycle) {
    return cycle.nodes.join('\0');
}
export function computeCycleDelta(baseCycles, headCycles) {
    const baseBySig = new Map();
    for (const c of baseCycles) {
        baseBySig.set(cycleSignature(c), c);
    }
    const headBySig = new Map();
    for (const c of headCycles) {
        headBySig.set(cycleSignature(c), c);
    }
    const added = [];
    const persisting = [];
    const resolved = [];
    for (const [sig, c] of headBySig) {
        if (baseBySig.has(sig)) {
            persisting.push(c);
        }
        else {
            added.push(c);
        }
    }
    for (const [sig, c] of baseBySig) {
        if (!headBySig.has(sig)) {
            resolved.push(c);
        }
    }
    const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    added.sort(byId);
    resolved.sort(byId);
    persisting.sort(byId);
    return { added, resolved, persisting };
}
