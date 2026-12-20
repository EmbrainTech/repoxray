import type {
  DependencyEdge,
  HealthGrade,
  LanguageId,
  ModuleNode,
  RepoXrayReport,
} from './types.js';

export interface GraphifyNode {
  id: string;
  label: string;
  community: number;
  community_name: string;
  file_type: 'code';
  norm_label: string;
  source_file: string;
  source_location: string;
  language: LanguageId;
  directory: string;
  loc: number;
  code_lines: number;
  complexity: number;
  in_degree: number;
  out_degree: number;
  degree: number;
  is_god_node: boolean;
  cycle_id: string | null;
  exports: string[];
}

export interface GraphifyLink {
  source: string;
  target: string;
  relation: 'imports' | 'reexports' | 'references';
  confidence: 'EXTRACTED';
  confidence_score: 1.0;
  source_file: string;
  source_location: string;
  weight: number;
  kind: DependencyEdge['kind'];
  specifier: string;
  is_type_only: boolean;
  in_cycle: boolean;
}

export interface GraphifyGodNode {
  id: string;
  label: string;
  source_file: string;
  community: number;
  community_name: string;
  in_degree: number;
  out_degree: number;
  degree: number;
  complexity: number;
}

export interface GraphifyCommunityInfo {
  id: number;
  name: string;
  node_count: number;
  internal_edges: number;
  external_edges: number;
  cohesion: number;
  nodes: string[];
}

export interface GraphifyCycleInfo {
  id: string;
  nodes: string[];
  node_ids: string[];
  is_self_loop: boolean;
  edges: Array<{
    source: string;
    target: string;
    from: string;
    to: string;
  }>;
}

export interface GraphifyHyperedge {
  id: string;
  label: string;
  nodes: string[];
  relation: 'participate_in';
  confidence: 'EXTRACTED';
  confidence_score: 1.0;
  source_file: string;
}

export interface GraphifyGraphPayload {
  directed: true;
  multigraph: false;
  graph: {
    schema_version: 1;
    generator: 'repoxray';
    generator_version: string;
    repo_name: string;
    generated_at: string;
    zero_token: true;
    llm_tokens: {
      input: 0;
      output: 0;
    };
    hyperedges: GraphifyHyperedge[];
    summary: {
      total_nodes: number;
      total_edges: number;
      total_communities: number;
      cycle_count: number;
      files_in_cycles: number;
      health_score: number;
      health_grade: HealthGrade;
    };
    communities: GraphifyCommunityInfo[];
    community_labels: Record<string, string>;
    god_nodes: GraphifyGodNode[];
    cycles: GraphifyCycleInfo[];
  };
  nodes: GraphifyNode[];
  links: GraphifyLink[];
  hyperedges: GraphifyHyperedge[];
}

export interface ExportGraphifyOptions {
  generatorVersion?: string;
  topGodNodes?: number;
}

function compareCodepoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function stripDiacritics(raw: string): string {
  return raw.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

function normalizeGraphifyLabel(raw: string): string {
  return stripDiacritics(raw)
    .replace(/[\x00-\x1f\x7f\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function edgeRelationPriority(isTypeOnly: boolean, kind: DependencyEdge['kind']): number {
  if (!isTypeOnly && kind === 'reexport') return 3;
  if (!isTypeOnly) return 2;
  if (kind === 'reexport') return 1;
  return 0;
}

/**
 * Deterministic Graphify-compatible node ID from POSIX relative path.
 * Mirrors graphify's lowercase NFKC + non-word underscore normalization.
 */
export function makeGraphifyNodeId(posixPath: string): string {
  const normalized = posixPath
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized || 'module';
}

function resolveCommunityName(node: ModuleNode): string {
  return node.directory && node.directory.length > 0 ? node.directory : '(root)';
}

function mapEdgeRelation(edge: DependencyEdge): GraphifyLink['relation'] {
  if (edge.kind === 'reexport') return 'reexports';
  if (edge.isTypeOnly) return 'references';
  return 'imports';
}

/**
 * Converts a RepoXrayReport into a 0-LLM-token Graphify v1 / NetworkX node-link
 * `graph.json` payload with directory communities, numeric cohesion, ranked god nodes,
 * and cycle metadata. Pure & browser-safe (zero Node.js dependencies).
 */
export function exportGraphifyJson(
  report: RepoXrayReport,
  options: ExportGraphifyOptions = {},
): GraphifyGraphPayload {
  const generatorVersion = options.generatorVersion ?? '1.0.0';
  const rawTopGod = options.topGodNodes;
  const topGodNodes =
    typeof rawTopGod === 'number' && Number.isFinite(rawTopGod)
      ? Math.max(1, Math.floor(rawTopGod))
      : 10;

  const sortedNodes = [...report.nodes].sort((a, b) => compareCodepoint(a.path, b.path));

  // 1. Assign unique deterministic Graphify node IDs
  const pathToId = new Map<string, string>();
  const usedIds = new Set<string>();
  for (const node of sortedNodes) {
    const baseId = makeGraphifyNodeId(node.path);
    let candidate = baseId;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `${baseId}_${suffix}`;
      suffix++;
    }
    usedIds.add(candidate);
    pathToId.set(node.path, candidate);
  }

  // 2. Deterministic directory community clustering
  const dirSet = new Set<string>();
  for (const node of sortedNodes) {
    dirSet.add(resolveCommunityName(node));
  }
  const sortedDirs = Array.from(dirSet).sort(compareCodepoint);
  const dirToCommunityId = new Map<string, number>();
  const communityLabels: Record<string, string> = {};
  sortedDirs.forEach((dir, idx) => {
    dirToCommunityId.set(dir, idx);
    communityLabels[String(idx)] = dir;
  });

  // 3. Deduplicate parallel edges into simple directed NetworkX links with aggregated weight
  const linkMap = new Map<string, GraphifyLink>();
  const sortedEdges = [...report.edges].sort((a, b) => {
    const c1 = compareCodepoint(a.from, b.from);
    if (c1 !== 0) return c1;
    const c2 = compareCodepoint(a.to, b.to);
    if (c2 !== 0) return c2;
    return a.line - b.line;
  });

  for (const edge of sortedEdges) {
    const sourceId = pathToId.get(edge.from);
    const targetId = pathToId.get(edge.to);
    if (!sourceId || !targetId) continue;

    const key = `${sourceId}\0${targetId}`;
    const existing = linkMap.get(key);
    if (!existing) {
      linkMap.set(key, {
        source: sourceId,
        target: targetId,
        relation: mapEdgeRelation(edge),
        confidence: 'EXTRACTED',
        confidence_score: 1.0,
        source_file: edge.from,
        source_location: `L${Math.max(1, edge.line)}`,
        weight: 1.0,
        kind: edge.kind,
        specifier: edge.specifier,
        is_type_only: edge.isTypeOnly,
        in_cycle: edge.inCycle,
      });
    } else {
      existing.weight += 1.0;
      if (edge.inCycle) existing.in_cycle = true;
      const newPrio = edgeRelationPriority(edge.isTypeOnly, edge.kind);
      const oldPrio = edgeRelationPriority(existing.is_type_only, existing.kind);
      if (newPrio > oldPrio) {
        existing.is_type_only = edge.isTypeOnly;
        existing.relation = mapEdgeRelation(edge);
        existing.kind = edge.kind;
        existing.source_location = `L${Math.max(1, edge.line)}`;
        existing.specifier = edge.specifier;
      }
    }
  }

  const links = Array.from(linkMap.values()).sort((a, b) => {
    const c1 = compareCodepoint(a.source, b.source);
    if (c1 !== 0) return c1;
    const c2 = compareCodepoint(a.target, b.target);
    if (c2 !== 0) return c2;
    return compareCodepoint(a.relation, b.relation);
  });

  // 4. Compute effective simple-graph in/out degree for exact NetworkX parity
  const inDeg = new Map<string, number>();
  const outDeg = new Map<string, number>();
  for (const link of links) {
    outDeg.set(link.source, (outDeg.get(link.source) ?? 0) + 1);
    inDeg.set(link.target, (inDeg.get(link.target) ?? 0) + 1);
  }

  // 5. Rank God Nodes (highest total degree, tie-break by in-degree, complexity, path)
  const rankedForGod = sortedNodes
    .map((node) => {
      const id = pathToId.get(node.path)!;
      const ind = inDeg.get(id) ?? 0;
      const outd = outDeg.get(id) ?? 0;
      const deg = ind + outd;
      const commName = resolveCommunityName(node);
      const commId = dirToCommunityId.get(commName) ?? 0;
      return {
        node,
        id,
        commId,
        commName,
        ind,
        outd,
        deg,
      };
    })
    .filter((entry) => entry.deg > 0)
    .sort((a, b) => {
      if (b.deg !== a.deg) return b.deg - a.deg;
      if (b.ind !== a.ind) return b.ind - a.ind;
      if (b.node.complexity !== a.node.complexity) return b.node.complexity - a.node.complexity;
      return compareCodepoint(a.node.path, b.node.path);
    });

  const godNodes: GraphifyGodNode[] = rankedForGod.slice(0, topGodNodes).map((entry) => ({
    id: entry.id,
    label: entry.node.path,
    source_file: entry.node.path,
    community: entry.commId,
    community_name: entry.commName,
    in_degree: entry.ind,
    out_degree: entry.outd,
    degree: entry.deg,
    complexity: entry.node.complexity,
  }));
  const godNodeIds = new Set(godNodes.map((g) => g.id));

  // 6. Build Graphify nodes list
  const nodeCommunityById = new Map<string, number>();
  const communityMembers = new Map<number, string[]>();
  const nodes: GraphifyNode[] = sortedNodes
    .map((node) => {
      const id = pathToId.get(node.path)!;
      const commName = resolveCommunityName(node);
      const commId = dirToCommunityId.get(commName) ?? 0;
      const ind = inDeg.get(id) ?? 0;
      const outd = outDeg.get(id) ?? 0;

      nodeCommunityById.set(id, commId);
      let members = communityMembers.get(commId);
      if (!members) {
        members = [];
        communityMembers.set(commId, members);
      }
      members.push(id);

      return {
        id,
        label: node.path,
        community: commId,
        community_name: commName,
        file_type: 'code' as const,
        norm_label: normalizeGraphifyLabel(node.path),
        source_file: node.path,
        source_location: 'L1',
        language: node.language,
        directory: node.directory,
        loc: node.loc,
        code_lines: node.codeLines,
        complexity: node.complexity,
        in_degree: ind,
        out_degree: outd,
        degree: ind + outd,
        is_god_node: godNodeIds.has(id),
        cycle_id: node.cycleId,
        exports: node.exports,
      };
    })
    .sort((a, b) => compareCodepoint(a.id, b.id));

  // 7. Compute community cohesion statistics
  const internalEdgesByComm = new Map<number, number>();
  const externalEdgesByComm = new Map<number, number>();
  for (const link of links) {
    const cs = nodeCommunityById.get(link.source);
    const ct = nodeCommunityById.get(link.target);
    if (cs === undefined || ct === undefined) continue;
    if (cs === ct) {
      internalEdgesByComm.set(cs, (internalEdgesByComm.get(cs) ?? 0) + 1);
    } else {
      externalEdgesByComm.set(cs, (externalEdgesByComm.get(cs) ?? 0) + 1);
      externalEdgesByComm.set(ct, (externalEdgesByComm.get(ct) ?? 0) + 1);
    }
  }

  const communities: GraphifyCommunityInfo[] = sortedDirs.map((dir, cid) => {
    const members = (communityMembers.get(cid) ?? []).sort(compareCodepoint);
    const internal = internalEdgesByComm.get(cid) ?? 0;
    const external = externalEdgesByComm.get(cid) ?? 0;
    const denom = internal + external;
    const cohesion =
      denom > 0
        ? Math.round((internal / denom) * 1000) / 1000
        : members.length <= 1
          ? 1.0
          : 0.0;
    return {
      id: cid,
      name: dir,
      node_count: members.length,
      internal_edges: internal,
      external_edges: external,
      cohesion,
      nodes: members,
    };
  });

  // 8. Cycles & cycle hyperedges
  const cycles: GraphifyCycleInfo[] = report.cycles.map((c) => {
    const nodeIds = c.nodes.map((p) => pathToId.get(p) ?? makeGraphifyNodeId(p));
    const cycleEdges = c.edges.map((e) => ({
      source: pathToId.get(e.from) ?? makeGraphifyNodeId(e.from),
      target: pathToId.get(e.to) ?? makeGraphifyNodeId(e.to),
      from: e.from,
      to: e.to,
    }));
    return {
      id: c.id,
      nodes: c.nodes,
      node_ids: nodeIds,
      is_self_loop: c.isSelfLoop,
      edges: cycleEdges,
    };
  });

  const hyperedges: GraphifyHyperedge[] = cycles
    .filter((c) => c.node_ids.length >= 2)
    .map((c, idx) => ({
      id: `cycle_${idx}_${makeGraphifyNodeId(c.nodes[0] ?? 'scc')}`,
      label: `Dependency cycle (${c.nodes.length} files): ${c.nodes.slice(0, 3).join(' <-> ')}${c.nodes.length > 3 ? ' ...' : ''}`,
      nodes: c.node_ids,
      relation: 'participate_in' as const,
      confidence: 'EXTRACTED' as const,
      confidence_score: 1.0 as const,
      source_file: c.nodes[0] ?? '',
    }));

  return {
    directed: true,
    multigraph: false,
    graph: {
      schema_version: 1,
      generator: 'repoxray',
      generator_version: generatorVersion,
      repo_name: report.repoName,
      generated_at: report.generatedAt,
      zero_token: true,
      llm_tokens: {
        input: 0,
        output: 0,
      },
      hyperedges,
      summary: {
        total_nodes: nodes.length,
        total_edges: links.length,
        total_communities: communities.length,
        cycle_count: cycles.length,
        files_in_cycles: report.summary.filesInCycles,
        health_score: report.summary.healthScore,
        health_grade: report.summary.healthGrade,
      },
      communities,
      community_labels: communityLabels,
      god_nodes: godNodes,
      cycles,
    },
    nodes,
    links,
    hyperedges,
  };
}
