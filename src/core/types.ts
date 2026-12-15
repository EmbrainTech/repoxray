export type LanguageId = 'typescript' | 'javascript' | 'python' | 'rust' | 'go';

export type SvgThemeMode = 'auto' | 'light' | 'dark';

export type SvgDetailMode = 'auto' | 'clusters' | 'files';

export type RiskTier = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type HealthGrade = 'A+' | 'A' | 'A-' | 'B+' | 'B' | 'C' | 'D' | 'F';

export interface FileInput {
  /** POSIX relative path from repo root, e.g. "src/core/analyze.ts" */
  path: string;
  /** UTF-8 source text */
  content: string;
  /** Optional raw byte size */
  sizeBytes?: number;
}

export interface ParsedImport {
  /** Raw specifier as written in source, e.g. "./types.js", "crate::graph", "fmt" */
  specifier: string;
  /** Import classification */
  kind: 'static' | 'dynamic' | 'reexport' | 'mod' | 'require' | 'use';
  /** 1-based line number in source file */
  line: number;
  /** Imported symbol names if explicitly listed */
  symbols: string[];
  /** True for TS `import type` / `export type`, inline type-only braces, or Python `if TYPE_CHECKING:` imports */
  isTypeOnly: boolean;
  /** Optional explicit file path override (e.g. Rust `#[path = "..."] mod foo;`) */
  modPathOverride?: string;
}

export interface ParsedFileResult {
  path: string;
  language: LanguageId;
  loc: number;
  codeLines: number;
  commentLines: number;
  complexity: number;
  imports: ParsedImport[];
  exports: string[];
  /** Package name for Go files (e.g. "main", "util") */
  packageName?: string;
}

export interface DependencyEdge {
  /** POSIX source file path */
  from: string;
  /** POSIX target file path */
  to: string;
  specifier: string;
  kind: ParsedImport['kind'];
  line: number;
  isTypeOnly: boolean;
  /** True if this edge participates in a strongly connected component cycle */
  inCycle: boolean;
}

export interface ModuleNode {
  path: string;
  language: LanguageId;
  directory: string;
  loc: number;
  codeLines: number;
  complexity: number;
  inDegree: number;
  outDegree: number;
  /** ID of SCC if part of a cycle, otherwise null */
  cycleId: string | null;
  externalImports: string[];
  exports: string[];
  hotspot?: FileHotspot;
}

export interface CycleGroup {
  id: string;
  /** Sorted canonical POSIX paths in this SCC */
  nodes: string[];
  /** Edges strictly internal to this SCC */
  edges: Array<{ from: string; to: string }>;
  isSelfLoop: boolean;
}

export interface CycleDelta {
  added: CycleGroup[];
  resolved: CycleGroup[];
  persisting: CycleGroup[];
}

export interface CommitRecord {
  sha: string;
  author: string;
  /** Unix epoch ms */
  timestampMs: number;
  files: Array<{
    path: string;
    added: number;
    deleted: number;
  }>;
}

export interface FileHotspot {
  path: string;
  commits: number;
  linesAdded: number;
  linesDeleted: number;
  churn: number;
  /** Recency-weighted normalized score 0..100 */
  hotspotScore: number;
  distinctAuthors: number;
  topAuthor: string;
  /** 0..1 fraction of commits by topAuthor */
  topAuthorShare: number;
  /** True when commits >= 3 && topAuthorShare >= 0.8 */
  busFactorRisk: boolean;
}

export interface CoChangePair {
  fileA: string;
  fileB: string;
  sharedCommits: number;
  /** sharedCommits / min(commitsA, commitsB) */
  coupling: number;
}

export interface HotspotReport {
  totalCommitsAnalyzed: number;
  historyStatus: 'complete' | 'shallow_or_empty' | 'unavailable';
  hotspots: FileHotspot[];
  coChanges: CoChangePair[];
  busFactorWarnings: FileHotspot[];
}

export interface BlastRadiusNode {
  path: string;
  distance: number;
  /** Shortest reverse-dependency path from a changed file to this impacted file */
  viaPath: string[];
  isHotspot: boolean;
  busFactorRisk: boolean;
}

export interface BlastRadiusReport {
  changedFiles: string[];
  directDependents: string[];
  transitiveDependents: BlastRadiusNode[];
  /** Total unique impacted files (changed + direct + transitive) */
  totalImpactedCount: number;
  /** Percentage of total analyzed files impacted (0..100) */
  impactedRatioPercent: number;
  touchedHotspots: FileHotspot[];
  busFactorAlerts: FileHotspot[];
  cycleDelta: CycleDelta | null;
  /** Deterministic 0..100 score */
  riskScore: number;
  riskTier: RiskTier;
  summaryLines: string[];
}

export interface ForbidRule {
  name?: string;
  from: string;
  to: string;
  reason?: string;
}

export interface AllowOnlyRule {
  name?: string;
  from: string;
  allow: string[];
  reason?: string;
}

export interface RepoXrayConfig {
  forbid?: ForbidRule[];
  allowOnly?: AllowOnlyRule[];
  exclude?: string[];
  includeTests?: boolean;
  includeTypeCycles?: boolean;
  maxCycles?: number;
  maxFileComplexity?: number;
  failOnRuleViolation?: boolean;
}

export interface RuleViolation {
  ruleId: string;
  kind: 'forbid' | 'allowOnly' | 'maxCycles' | 'maxFileComplexity';
  severity: 'warning' | 'error';
  from?: string;
  to?: string;
  line?: number;
  message: string;
}

export interface ArchitectureSmell {
  id: string;
  severity: 'info' | 'warning' | 'error';
  category:
    | 'cycle'
    | 'coupling'
    | 'hotspot'
    | 'bus-factor'
    | 'orphan'
    | 'co-change'
    | 'complexity'
    | 'rule';
  message: string;
  files: string[];
}

export interface HealthBreakdown {
  cyclePenalty: number;
  couplingPenalty: number;
  hotspotRiskPenalty: number;
  busFactorPenalty: number;
  orphanPenalty: number;
  coChangePenalty: number;
}

export interface ArchitectureHealth {
  score: number;
  grade: HealthGrade;
  orphanCount: number;
  orphanRatio: number;
  maxFanIn: number;
  maxFanOut: number;
  hiddenCoChangeCount: number;
  breakdown: HealthBreakdown;
  smells: ArchitectureSmell[];
}

export interface AnalysisOptions {
  /** Optional repo display name (e.g. "EmbrainTech/repoxray") */
  repoName?: string;
  /** Include test files in dependency graph (default: true) */
  includeTests?: boolean;
  /** Include type-only edges when computing primary cycles (default: false; runtime cycles only) */
  includeTypeCycles?: boolean;
  /** Glob patterns to exclude from analysis */
  exclude?: string[];
  /** Explicit .repoxray.json architectural rules config */
  config?: RepoXrayConfig;
  /** Max files metadata cap notice */
  truncated?: boolean;
  /** Optional explicit reference timestamp (ms) for deterministic hotspot decay tests */
  nowMs?: number;
}

export interface RepoSummaryStats {
  totalFiles: number;
  totalLoc: number;
  totalCodeLines: number;
  totalInternalEdges: number;
  runtimeEdges: number;
  typeOnlyEdges: number;
  totalExternalPackages: number;
  cycleCount: number;
  typeOnlyCycleCount: number;
  filesInCycles: number;
  orphanCount: number;
  languages: Record<LanguageId, number>;
  avgComplexity: number;
  healthScore: number;
  healthGrade: HealthGrade;
  ruleViolationCount: number;
}

export interface RepoXrayReport {
  schemaVersion: '1.0.0';
  repoName: string;
  generatedAt: string;
  truncated: boolean;
  summary: RepoSummaryStats;
  health: ArchitectureHealth;
  nodes: ModuleNode[];
  edges: DependencyEdge[];
  cycles: CycleGroup[];
  typeOnlyCycles: CycleGroup[];
  ruleViolations: RuleViolation[];
  hotspots: HotspotReport;
  externalDependencies: Record<string, string[]>;
}

export interface SvgRenderOptions {
  theme?: SvgThemeMode;
  title?: string;
  width?: number;
  maxVisibleNodes?: number;
  highlightPaths?: string[];
  includeHotspots?: boolean;
  detail?: SvgDetailMode;
}
