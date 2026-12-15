import type { CommitRecord, FileInput } from '../core/types.js';

export interface ParsedGitHubRef {
  owner: string;
  repo: string;
  branch?: string;
}

export interface GitHubFetchOptions {
  token?: string;
  branch?: string;
  maxFiles?: number;
  fetchImpl?: typeof fetch;
  useCache?: boolean;
  onProgress?: (message: string) => void;
}

export interface GitHubRepoSnapshot {
  owner: string;
  repo: string;
  repoName: string;
  branch: string;
  treeSha: string;
  truncated: boolean;
  files: FileInput[];
  attemptedFiles: number;
  failedFiles: number;
  commits: CommitRecord[];
  commitCountMeta: number;
  hasFileChurnData: boolean;
  fromCache: boolean;
  apiCallsMade: number;
}

interface GitHubRepoMetaResponse {
  full_name?: string;
  default_branch?: string;
}

interface GitHubTreeItem {
  path?: string;
  type?: string;
  sha?: string;
  size?: number;
}

interface GitHubTreeResponse {
  sha?: string;
  truncated?: boolean;
  tree?: GitHubTreeItem[];
}

interface GitHubCommitApiItem {
  sha?: string;
  commit?: {
    author?: {
      name?: string;
      date?: string;
    };
  };
  author?: {
    login?: string;
  } | null;
  files?: Array<{
    filename?: string;
    additions?: number;
    deletions?: number;
  }>;
}

const DEFAULT_MAX_FILES = 450;
const MAX_BLOB_BYTES = 1_000_000;
const BLOB_CONCURRENCY = 8;

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-action',
  'dist-test',
  'build',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  'vendor',
  '.next',
  'coverage',
  '.cache',
]);

const SOURCE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.pyi',
  '.rs',
  '.go',
];

const CONFIG_BASENAMES = new Set([
  'tsconfig.json',
  'package.json',
  'go.mod',
  'go.work',
  'cargo.toml',
  'pyproject.toml',
  '.repoxray.json',
]);

const PRIORITY_SOURCE_PREFIXES = [
  'src/',
  'lib/',
  'pkg/',
  'crates/',
  'app/',
  'cmd/',
  'internal/',
  'core/',
  'packages/',
];

const LOW_PRIORITY_SEGMENTS = new Set([
  'test',
  'tests',
  '__tests__',
  'spec',
  'specs',
  'example',
  'examples',
  'benchmark',
  'benchmarks',
  'fixture',
  'fixtures',
  'runtime-tests',
  'e2e',
  'testdata',
  'docs',
  'perf-measures',
]);

export function filePriorityRank(filePath: string): number {
  if (isConfigFile(filePath)) return 0;
  const lower = filePath.toLowerCase();
  const base = lower.split('/').pop() ?? lower;
  const segs = lower.split('/');
  const isTestLike =
    segs.some((s) => LOW_PRIORITY_SEGMENTS.has(s)) ||
    base.includes('.test.') ||
    base.includes('.spec.') ||
    base.endsWith('_test.go') ||
    base.endsWith('_test.rs') ||
    base.startsWith('test_') ||
    base.endsWith('_test.py');
  if (isTestLike) return 3;
  if (PRIORITY_SOURCE_PREFIXES.some((p) => lower.startsWith(p))) return 1;
  return 2;
}

export function parseGitHubUrl(rawInput: string): ParsedGitHubRef {
  const trimmed = rawInput.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('Please enter a GitHub repository URL or owner/repo.');
  }

  // Handle shorthand "owner/repo" (and optional "@branch")
  const shorthandMatch = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:@([^\s#?]+))?$/.exec(trimmed);
  if (shorthandMatch && !trimmed.toLowerCase().startsWith('github.com/')) {
    const [, owner, repo, branch] = shorthandMatch;
    return branch ? { owner, repo, branch } : { owner, repo };
  }

  const withProtocol = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : trimmed.toLowerCase().startsWith('github.com/')
      ? `https://${trimmed}`
      : (() => {
          throw new Error(`Unsupported GitHub repository reference: "${rawInput}"`);
        })();

  let url: URL;
  try {
    url = new URL(withProtocol);
  } catch {
    throw new Error(`Invalid GitHub URL: "${rawInput}"`);
  }

  const host = url.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') {
    throw new Error(`Only github.com repositories are supported (received "${url.hostname}").`);
  }

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 2) {
    throw new Error(`Expected owner and repository name in URL: "${rawInput}"`);
  }

  const owner = decodeURIComponent(segments[0]);
  const repo = decodeURIComponent(segments[1]).replace(/\.git$/i, '');
  if (!owner || !repo) {
    throw new Error(`Invalid owner or repository name in URL: "${rawInput}"`);
  }

  // Support /tree/<branch-with-possible-slashes>
  if (segments.length >= 4 && segments[2] === 'tree') {
    const branch = segments.slice(3).map((s) => decodeURIComponent(s)).join('/');
    return { owner, repo, branch };
  }

  return { owner, repo };
}

export function isAnalyzableTreePath(path: string): boolean {
  if (!path || path.startsWith('/')) return false;
  const segments = path.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    if (IGNORED_DIRS.has(segments[i])) return false;
  }

  const base = segments[segments.length - 1].toLowerCase();
  if (base.endsWith('.min.js') || base.endsWith('.min.mjs') || base.endsWith('.bundle.js')) {
    return false;
  }
  if (CONFIG_BASENAMES.has(base)) return true;
  if (/^tsconfig\.[a-z0-9._-]+\.json$/i.test(base)) return true;

  for (const ext of SOURCE_EXTENSIONS) {
    if (base.endsWith(ext)) return true;
  }
  return false;
}

export function buildRawFileUrl(owner: string, repo: string, branch: string, filePath: string): string {
  const encodedBranch = branch.split('/').map(encodeURIComponent).join('/');
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  return `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodedBranch}/${encodedPath}`;
}

export function buildBlobApiUrl(owner: string, repo: string, sha: string): string {
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(sha)}`;
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workerCount = Math.min(limit, items.length);
  const runners: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i++) {
    runners.push(runWorker());
  }
  await Promise.all(runners);
  return results;
}

function getCacheStorage(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && 'sessionStorage' in globalThis && globalThis.sessionStorage) {
      return globalThis.sessionStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function makeCacheKey(owner: string, repo: string, refOrSha: string): string {
  return `repoxray:v1:${owner.toLowerCase()}/${repo.toLowerCase()}@${refOrSha}`;
}

function decodeBase64Utf8(base64: string): string {
  const cleaned = base64.replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function buildApiHeaders(token?: string, accept = 'application/vnd.github+json'): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
  };
  if (token && token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

async function fetchJsonWithMeta<T>(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
): Promise<{ data: T; rateLimitRemaining: number | null }> {
  const res = await fetchFn(url, { headers });
  if (!res.ok) {
    const remaining = res.headers.get('x-ratelimit-remaining');
    if (res.status === 403 && remaining === '0') {
      throw new Error('GitHub API rate limit exceeded. Supply a Personal Access Token (PAT) or upload a local repoxray.json.');
    }
    if (res.status === 404) {
      throw new Error(`Repository or branch not found (${url}). If it is private, supply a GitHub PAT.`);
    }
    throw new Error(`GitHub API request failed (${res.status} ${res.statusText}) for ${url}`);
  }
  const remHeader = res.headers.get('x-ratelimit-remaining');
  const parsedRem = remHeader !== null && /^\d+$/.test(remHeader) ? Number.parseInt(remHeader, 10) : null;
  return { data: (await res.json()) as T, rateLimitRemaining: parsedRem };
}

async function fetchJson<T>(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
): Promise<T> {
  const { data } = await fetchJsonWithMeta<T>(fetchFn, url, headers);
  return data;
}

async function fetchBlobContent(
  fetchFn: typeof fetch,
  owner: string,
  repo: string,
  branch: string,
  item: { path: string; sha: string },
  token?: string
): Promise<string | null> {
  const cleanToken = token?.trim();

  if (cleanToken) {
    // Authenticated mode: NEVER send Authorization to raw.githubusercontent.com (CORS preflight failure).
    // Fetch directly via git/blobs/{sha} with raw accept header.
    const blobUrl = buildBlobApiUrl(owner, repo, item.sha);
    const res = await fetchFn(blobUrl, {
      headers: buildApiHeaders(cleanToken, 'application/vnd.github.raw+json'),
    });
    if (!res.ok) return null;

    const contentType = res.headers.get('content-type') ?? '';
    const text = await res.text();
    if (contentType.includes('application/json') && text.trimStart().startsWith('{')) {
      try {
        const parsed = JSON.parse(text) as { content?: string; encoding?: string };
        if (typeof parsed.content === 'string' && parsed.encoding === 'base64') {
          return decodeBase64Utf8(parsed.content);
        }
      } catch {
        // Return raw text if not a base64 wrapper JSON (e.g. an actual package.json/tsconfig.json!)
      }
    }
    return text;
  }

  // Unauthenticated public mode: fetch from raw.githubusercontent.com (0 REST API quota used)
  const rawUrl = buildRawFileUrl(owner, repo, branch, item.path);
  const res = await fetchFn(rawUrl);
  if (!res.ok) return null;
  return await res.text();
}

export async function fetchGitHubRepoSnapshot(
  rawInput: string,
  options: GitHubFetchOptions = {}
): Promise<GitHubRepoSnapshot> {
  const parsed = parseGitHubUrl(rawInput);
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const token = options.token?.trim() || undefined;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const useCache = options.useCache !== false;
  let apiCallsMade = 0;

  options.onProgress?.(`Resolving metadata for ${parsed.owner}/${parsed.repo}...`);

  // Call 1: Repository metadata
  const repoUrl = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`;
  apiCallsMade += 1;
  const meta = await fetchJson<GitHubRepoMetaResponse>(fetchFn, repoUrl, buildApiHeaders(token));

  const branch = options.branch?.trim() || parsed.branch || meta.default_branch || 'main';
  const repoName = meta.full_name || `${parsed.owner}/${parsed.repo}`;

  const storage = useCache ? getCacheStorage() : null;
  const branchCacheKey = makeCacheKey(parsed.owner, parsed.repo, branch);

  // Check branch-level cached treeSha pointer if available
  if (storage && !token) {
    try {
      const cachedRaw = storage.getItem(branchCacheKey);
      if (cachedRaw) {
        const cached = JSON.parse(cachedRaw) as GitHubRepoSnapshot;
        if (cached && Array.isArray(cached.files)) {
          return { ...cached, fromCache: true, apiCallsMade };
        }
      }
    } catch {
      // Ignore corrupt cache entries
    }
  }

  // Call 2: Recursive Git tree
  options.onProgress?.(`Fetching file tree (${branch})...`);
  const encodedBranch = branch.split('/').map(encodeURIComponent).join('/');
  const treeUrl = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/trees/${encodedBranch}?recursive=1`;
  apiCallsMade += 1;
  const treeRes = await fetchJson<GitHubTreeResponse>(fetchFn, treeUrl, buildApiHeaders(token));
  const treeSha = treeRes.sha || branch;

  if (storage && treeRes.sha) {
    try {
      const shaCached = storage.getItem(makeCacheKey(parsed.owner, parsed.repo, treeRes.sha));
      if (shaCached) {
        const parsedCache = JSON.parse(shaCached) as GitHubRepoSnapshot;
        if (parsedCache && Array.isArray(parsedCache.files)) {
          return { ...parsedCache, fromCache: true, apiCallsMade };
        }
      }
    } catch {
      // Ignore cache miss/corruption
    }
  }

  const allEntries = Array.isArray(treeRes.tree) ? treeRes.tree : [];
  const eligible = allEntries.filter(
    (entry): entry is { path: string; type: string; sha: string; size?: number } =>
      entry.type === 'blob' &&
      typeof entry.path === 'string' &&
      typeof entry.sha === 'string' &&
      (entry.size === undefined || entry.size <= MAX_BLOB_BYTES) &&
      isAnalyzableTreePath(entry.path)
  );

  // Priority-weighted truncation: configs -> src/lib/pkg/crates/app -> other sources -> tests/examples
  eligible.sort((a, b) => {
    const pa = filePriorityRank(a.path);
    const pb = filePriorityRank(b.path);
    if (pa !== pb) return pa - pb;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  const capped = eligible.slice(0, maxFiles);
  const truncated = Boolean(treeRes.truncated) || eligible.length > maxFiles;

  // Call 3 (optional): Recent commits + rate-limit-aware per-commit churn hydration
  let commits: CommitRecord[] = [];
  let commitCountMeta = 0;
  let hasFileChurnData = false;
  try {
    options.onProgress?.(`Fetching recent commits & downloading ${capped.length} files...`);
    const commitsUrl = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits?sha=${encodeURIComponent(branch)}&per_page=40`;
    apiCallsMade += 1;
    const { data: commitItems, rateLimitRemaining } = await fetchJsonWithMeta<GitHubCommitApiItem[]>(
      fetchFn,
      commitsUrl,
      buildApiHeaders(token),
    );
    if (Array.isArray(commitItems)) {
      commitCountMeta = commitItems.length;
      const baseCommits = commitItems
        .filter((c): c is GitHubCommitApiItem & { sha: string } => typeof c.sha === 'string')
        .map((c) => ({
          sha: c.sha,
          author: c.commit?.author?.name || c.author?.login || 'unknown',
          timestampMs: c.commit?.author?.date ? Date.parse(c.commit.author.date) || 0 : 0,
          files: Array.isArray(c.files)
            ? c.files
                .filter((f): f is { filename: string; additions?: number; deletions?: number } => typeof f.filename === 'string')
                .map((f) => ({
                  path: f.filename,
                  added: f.additions ?? 0,
                  deleted: f.deletions ?? 0,
                }))
            : [],
        }));

      hasFileChurnData = baseCommits.some((c) => c.files.length > 0);

      // GitHub's list-commits endpoint omits per-file numstat; hydrate top commits only when rate-limit safely permits
      if (!hasFileChurnData && baseCommits.length > 0) {
        const detailBudget = token
          ? Math.min(10, baseCommits.length)
          : rateLimitRemaining !== null && rateLimitRemaining >= 22
            ? Math.min(8, baseCommits.length)
            : 0;

        if (detailBudget > 0) {
          options.onProgress?.(`Hydrating file churn for ${detailBudget} recent commits...`);
          const targetShas = baseCommits.slice(0, detailBudget);
          const detailed = await runWithConcurrency(targetShas, 4, async (item) => {
            try {
              const detailUrl = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits/${encodeURIComponent(item.sha)}`;
              apiCallsMade += 1;
              const d = await fetchJson<GitHubCommitApiItem>(fetchFn, detailUrl, buildApiHeaders(token));
              const files = Array.isArray(d.files)
                ? d.files
                    .filter((f): f is { filename: string; additions?: number; deletions?: number } => typeof f.filename === 'string')
                    .map((f) => ({
                      path: f.filename,
                      added: f.additions ?? 0,
                      deleted: f.deletions ?? 0,
                    }))
                : [];
              return { ...item, files };
            } catch {
              return item;
            }
          });
          hasFileChurnData = detailed.some((c) => c.files.length > 0);
          if (hasFileChurnData) {
            commits = detailed;
          }
        }
      } else if (hasFileChurnData) {
        commits = baseCommits;
      }
    }
  } catch {
    // Non-fatal: continue with unavailable commit churn if commits endpoint fails
  }

  let completed = 0;
  let failedFiles = 0;
  const downloaded = await runWithConcurrency(capped, BLOB_CONCURRENCY, async (entry) => {
    let content: string | null = null;
    try {
      content = await fetchBlobContent(fetchFn, parsed.owner, parsed.repo, branch, entry, token);
    } catch {
      content = null;
    }
    completed += 1;
    if (completed % 25 === 0 || completed === capped.length) {
      options.onProgress?.(`Downloaded ${completed}/${capped.length} source files...`);
    }
    if (content === null) {
      failedFiles += 1;
      return null;
    }
    const fileInput: FileInput = {
      path: entry.path,
      content,
      sizeBytes: entry.size ?? content.length,
    };
    return fileInput;
  });

  const files = downloaded.filter((f): f is FileInput => f !== null);
  const effectiveTruncated = truncated || failedFiles > 0;

  const snapshot: GitHubRepoSnapshot = {
    owner: parsed.owner,
    repo: parsed.repo,
    repoName,
    branch,
    treeSha,
    truncated: effectiveTruncated,
    files,
    attemptedFiles: capped.length,
    failedFiles,
    commits,
    commitCountMeta,
    hasFileChurnData,
    fromCache: false,
    apiCallsMade,
  };

  if (storage && !token && failedFiles === 0) {
    try {
      const serialized = JSON.stringify(snapshot);
      storage.setItem(makeCacheKey(parsed.owner, parsed.repo, treeSha), serialized);
      storage.setItem(branchCacheKey, serialized);
    } catch {
      // Ignore sessionStorage quota overflow
    }
  }

  return snapshot;
}

function isConfigFile(path: string): boolean {
  const base = path.split('/').pop()?.toLowerCase() ?? '';
  return CONFIG_BASENAMES.has(base) || /^tsconfig\.[a-z0-9._-]+\.json$/i.test(base);
}

// ============================================================================
// Offline Self-Contained Polyglot Demo Dataset (TS + Python + Rust + Go)
// Includes an intentional cycle + hotspot + bus-factor risk for instant X-Ray.
// ============================================================================

export const DEMO_REPO_NAME = 'EmbrainTech/polyglot-nexus-demo';

export const DEMO_FILES: FileInput[] = [
  {
    path: 'tsconfig.json',
    content: JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          baseUrl: '.',
          paths: {
            '@nexus/*': ['src/*'],
          },
        },
      },
      null,
      2
    ),
  },
  {
    path: 'src/types.ts',
    content: [
      'export interface TelemetryEvent {',
      '  id: string;',
      '  service: string;',
      '  latencyMs: number;',
      '  ok: boolean;',
      '}',
      '',
      'export interface RouteRule {',
      '  prefix: string;',
      '  target: string;',
      '}',
    ].join('\n'),
  },
  {
    path: 'src/config.ts',
    content: [
      "import type { RouteRule } from './types.js';",
      '',
      'export const DEFAULT_ROUTES: RouteRule[] = [',
      "  { prefix: '/ingest', target: 'collector' },",
      "  { prefix: '/score', target: 'engine' },",
      '];',
    ].join('\n'),
  },
  {
    path: 'src/scheduler.ts',
    content: [
      "import type { TelemetryEvent } from './types.js';",
      "import { dispatchBatch } from './dispatcher.js';",
      '',
      'export function scheduleEvent(evt: TelemetryEvent): number {',
      '  if (!evt.ok) {',
      '    return dispatchBatch([evt]);',
      '  }',
      '  return evt.latencyMs;',
      '}',
    ].join('\n'),
  },
  {
    path: 'src/dispatcher.ts',
    content: [
      "import type { TelemetryEvent } from './types.js';",
      "import { DEFAULT_ROUTES } from './config.js';",
      "import { scheduleEvent } from './scheduler.js';",
      '',
      'export function dispatchBatch(events: TelemetryEvent[]): number {',
      '  let total = 0;',
      '  for (const evt of events) {',
      '    total += evt.latencyMs > 500 ? scheduleEvent(evt) : DEFAULT_ROUTES.length;',
      '  }',
      '  return total;',
      '}',
    ].join('\n'),
  },
  {
    path: 'src/gateway.ts',
    content: [
      "import type { TelemetryEvent } from '@nexus/types.js';",
      "import { DEFAULT_ROUTES } from './config.js';",
      "import { dispatchBatch } from './dispatcher.js';",
      '',
      'export function handleRequest(events: TelemetryEvent[]): number {',
      '  if (DEFAULT_ROUTES.length === 0) return 0;',
      '  return dispatchBatch(events);',
      '}',
    ].join('\n'),
  },
  {
    path: 'ml/pyproject.toml',
    content: ['[project]', 'name = "nexus-ml"', 'version = "0.1.0"'].join('\n'),
  },
  {
    path: 'ml/nexus_ml/__init__.py',
    content: 'from .features import build_vector\n',
  },
  {
    path: 'ml/nexus_ml/features.py',
    content: [
      'def build_vector(latency: float, errors: int) -> list[float]:',
      '    if errors > 0:',
      '        return [latency, float(errors), 1.0]',
      '    return [latency, 0.0, 0.0]',
    ].join('\n'),
  },
  {
    path: 'ml/nexus_ml/scorer.py',
    content: [
      'from .features import build_vector',
      '',
      'def score_batch(samples: list[tuple[float, int]]) -> float:',
      '    total = 0.0',
      '    for latency, errors in samples:',
      '        vec = build_vector(latency, errors)',
      '        total += vec[0] * (1.0 + vec[1])',
      '    return total',
    ].join('\n'),
  },
  {
    path: 'engine/Cargo.toml',
    content: ['[package]', 'name = "nexus-engine"', 'version = "0.1.0"', 'edition = "2021"'].join('\n'),
  },
  {
    path: 'engine/src/lib.rs',
    content: [
      'pub mod graph;',
      'pub mod metrics;',
      '',
      'pub fn evaluate_health(nodes: usize) -> usize {',
      '    metrics::weighted_score(graph::edge_budget(nodes))',
      '}',
    ].join('\n'),
  },
  {
    path: 'engine/src/graph.rs',
    content: [
      'pub fn edge_budget(nodes: usize) -> usize {',
      '    if nodes == 0 { 0 } else { nodes * 2 }',
      '}',
    ].join('\n'),
  },
  {
    path: 'engine/src/metrics.rs',
    content: [
      'use crate::graph::edge_budget;',
      '',
      'pub fn weighted_score(val: usize) -> usize {',
      '    if val > 10 { edge_budget(val) } else { val }',
      '}',
    ].join('\n'),
  },
  {
    path: 'collector/go.mod',
    content: ['module github.com/EmbrainTech/polyglot-nexus/collector', '', 'go 1.23'].join('\n'),
  },
  {
    path: 'collector/pkg/ring/buffer.go',
    content: [
      'package ring',
      '',
      'func Capacity(n int) int {',
      '    if n <= 0 { return 64 }',
      '    return n * 2',
      '}',
    ].join('\n'),
  },
  {
    path: 'collector/cmd/agent/main.go',
    content: [
      'package main',
      '',
      'import "github.com/EmbrainTech/polyglot-nexus/collector/pkg/ring"',
      '',
      'func main() {',
      '    _ = ring.Capacity(128)',
      '}',
    ].join('\n'),
  },
];

const DEMO_NOW_MS = 1_765_000_000_000;
const DAY_MS = 86_400_000;

export const DEMO_COMMITS: CommitRecord[] = [
  {
    sha: 'a100001',
    author: 'alex-dev',
    timestampMs: DEMO_NOW_MS - 1 * DAY_MS,
    files: [
      { path: 'src/dispatcher.ts', added: 42, deleted: 18 },
      { path: 'src/scheduler.ts', added: 19, deleted: 7 },
    ],
  },
  {
    sha: 'a100002',
    author: 'alex-dev',
    timestampMs: DEMO_NOW_MS - 2 * DAY_MS,
    files: [
      { path: 'src/dispatcher.ts', added: 35, deleted: 12 },
      { path: 'src/gateway.ts', added: 14, deleted: 4 },
    ],
  },
  {
    sha: 'a100003',
    author: 'alex-dev',
    timestampMs: DEMO_NOW_MS - 4 * DAY_MS,
    files: [
      { path: 'src/dispatcher.ts', added: 28, deleted: 9 },
      { path: 'src/scheduler.ts', added: 12, deleted: 5 },
    ],
  },
  {
    sha: 'a100004',
    author: 'alex-dev',
    timestampMs: DEMO_NOW_MS - 6 * DAY_MS,
    files: [
      { path: 'src/dispatcher.ts', added: 55, deleted: 20 },
      { path: 'src/config.ts', added: 8, deleted: 2 },
    ],
  },
  {
    sha: 'a100005',
    author: 'sam-ops',
    timestampMs: DEMO_NOW_MS - 8 * DAY_MS,
    files: [
      { path: 'collector/cmd/agent/main.go', added: 22, deleted: 6 },
      { path: 'collector/pkg/ring/buffer.go', added: 16, deleted: 4 },
    ],
  },
  {
    sha: 'a100006',
    author: 'kai-core',
    timestampMs: DEMO_NOW_MS - 10 * DAY_MS,
    files: [
      { path: 'engine/src/metrics.rs', added: 31, deleted: 11 },
      { path: 'engine/src/graph.rs', added: 10, deleted: 3 },
    ],
  },
  {
    sha: 'a100007',
    author: 'lin-arch',
    timestampMs: DEMO_NOW_MS - 12 * DAY_MS,
    files: [
      { path: 'ml/nexus_ml/scorer.py', added: 24, deleted: 8 },
      { path: 'ml/nexus_ml/features.py', added: 15, deleted: 5 },
    ],
  },
  {
    sha: 'a100008',
    author: 'kai-core',
    timestampMs: DEMO_NOW_MS - 3 * DAY_MS,
    files: [
      { path: 'engine/src/metrics.rs', added: 48, deleted: 16 },
      { path: 'src/gateway.ts', added: 38, deleted: 14 },
    ],
  },
  {
    sha: 'a100009',
    author: 'kai-core',
    timestampMs: DEMO_NOW_MS - 5 * DAY_MS,
    files: [
      { path: 'engine/src/metrics.rs', added: 36, deleted: 12 },
      { path: 'src/gateway.ts', added: 30, deleted: 10 },
    ],
  },
  {
    sha: 'a100010',
    author: 'sam-ops',
    timestampMs: DEMO_NOW_MS - 7 * DAY_MS,
    files: [
      { path: 'src/gateway.ts', added: 28, deleted: 11 },
      { path: 'ml/nexus_ml/scorer.py', added: 26, deleted: 9 },
    ],
  },
];
