import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RepoXrayConfigError,
  analyzeRepository,
  computeBlastRadius,
  exportBlastMermaid,
  parseRepoXrayConfigStrict,
  renderArchitectureSvg,
} from '../core/index.js';
import type {
  BlastRadiusReport,
  CoChangePair,
  FileInput,
  RepoXrayConfig,
  RepoXrayReport,
  SvgThemeMode,
} from '../core/types.js';
import {
  DEFAULT_MAX_COMMITS,
  DEFAULT_MAX_FILES,
  detectRepoName,
  getChangedFiles,
  isResolvableRef,
  readGitHistory,
  readRepoFilesAtRef,
  toPosixRelative,
  walkRepoFiles,
} from '../node/index.js';

export const STICKY_COMMENT_MARKER = '<!-- repoxray-blast-radius -->';

export interface ActionGitHubEvent {
  repository?: {
    full_name?: string;
    name?: string;
  };
  pull_request?: {
    number?: number;
    base?: {
      ref?: string;
      sha?: string;
    };
    head?: {
      ref?: string;
      sha?: string;
    };
  };
  issue?: {
    number?: number;
  };
  before?: string;
  after?: string;
  commits?: Array<{
    added?: string[];
    modified?: string[];
    removed?: string[];
  }>;
}

export interface ActionRunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  logger?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
}

export interface CommentUpsertResult {
  status: 'created' | 'updated' | 'skipped_no_pr' | 'skipped_disabled' | 'skipped_forbidden' | 'failed';
  commentId?: number;
  httpStatus?: number;
}

export interface ActionRunResult {
  exitCode: number;
  report: RepoXrayReport;
  blast: BlastRadiusReport;
  svgPath: string;
  jsonPath: string;
  commentResult: CommentUpsertResult;
  markdown: string;
}

function getInput(
  env: Record<string, string | undefined>,
  name: string,
  fallback = '',
): string {
  const upperHyphen = `INPUT_${name.toUpperCase()}`;
  const upperUnderscore = `INPUT_${name.toUpperCase().replace(/-/g, '_')}`;
  const raw = env[upperHyphen] ?? env[upperUnderscore] ?? fallback;
  return raw.trim();
}

function parseBoolInput(raw: string, fallback: boolean): boolean {
  if (!raw) return fallback;
  const lower = raw.toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  return fallback;
}

function parseIntInput(raw: string, fallback: number, min = 0): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function parseThemeInput(raw: string): SvgThemeMode {
  if (raw === 'light' || raw === 'dark' || raw === 'auto') return raw;
  return 'auto';
}

export function escapeMarkdownInline(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/([<>[\]()*_~`|!#])/g, '\\$1')
    .trim();
}

export function createSafeActionOutputDir(
  env: Record<string, string | undefined>,
): string {
  const baseTmp = env.RUNNER_TEMP?.trim() || os.tmpdir();
  fs.mkdirSync(baseTmp, { recursive: true });
  return fs.mkdtempSync(path.join(baseTmp, 'repoxray-action-'));
}

export function writeFileNoSymlink(filePath: string, content: string, expectedDir: string): void {
  const realDir = fs.realpathSync(expectedDir);
  const absTarget = path.resolve(realDir, path.basename(filePath));
  if (path.dirname(absTarget) !== realDir) {
    throw new Error(`Refusing to write outside runner output directory: ${filePath}`);
  }
  if (fs.existsSync(absTarget)) {
    const st = fs.lstatSync(absTarget);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symbolic link: ${absTarget}`);
    }
  }
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_TRUNC |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
  const fd = fs.openSync(absTarget, flags, 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function findPrCoChangeReminders(
  report: RepoXrayReport,
  changedFiles: string[],
): Array<{ changed: string; companion: string; pair: CoChangePair }> {
  const changedSet = new Set(changedFiles);
  const reminders: Array<{ changed: string; companion: string; pair: CoChangePair }> = [];
  const seenCompanion = new Set<string>();

  for (const pair of report.hotspots.coChanges) {
    if (pair.sharedCommits < 2 || pair.coupling < 0.5) continue;
    if (changedSet.has(pair.fileA) && !changedSet.has(pair.fileB)) {
      const key = `${pair.fileA}\0${pair.fileB}`;
      if (!seenCompanion.has(key)) {
        seenCompanion.add(key);
        reminders.push({ changed: pair.fileA, companion: pair.fileB, pair });
      }
    } else if (changedSet.has(pair.fileB) && !changedSet.has(pair.fileA)) {
      const key = `${pair.fileB}\0${pair.fileA}`;
      if (!seenCompanion.has(key)) {
        seenCompanion.add(key);
        reminders.push({ changed: pair.fileB, companion: pair.fileA, pair });
      }
    }
  }

  return reminders.slice(0, 8);
}

export function formatStickyPrComment(
  report: RepoXrayReport,
  blast: BlastRadiusReport,
  notes: string[] = [],
): string {
  const lines: string[] = [STICKY_COMMENT_MARKER];
  lines.push(
    `## RepoXray Blast Radius: **${blast.riskTier}** (${blast.riskScore}/100) · Health **${report.summary.healthGrade}** (${report.summary.healthScore}/100)`,
  );
  lines.push('');

  const cycleDeltaLabel = blast.cycleDelta
    ? `+${blast.cycleDelta.added.length} new / -${blast.cycleDelta.resolved.length} resolved`
    : 'unavailable (shallow clone or missing base ref)';

  const strictlyTransitive = blast.transitiveDependents.filter((t) => t.distance >= 2);

  lines.push('| Metric | Value |');
  lines.push('| :--- | :--- |');
  lines.push(`| **Risk Score / Tier** | **${blast.riskScore}/100** (\`${blast.riskTier}\`) |`);
  lines.push(
    `| **Architecture Health** | **${report.summary.healthGrade}** (${report.summary.healthScore}/100) |`,
  );
  lines.push(
    `| **Total Impacted Files** | ${blast.totalImpactedCount} / ${report.summary.totalFiles} (${blast.impactedRatioPercent}%) |`,
  );
  lines.push(`| **Changed Files** | ${blast.changedFiles.length} |`);
  lines.push(`| **Direct Dependents (d=1)** | ${blast.directDependents.length} |`);
  lines.push(`| **Transitive Dependents (d>=2)** | ${strictlyTransitive.length} |`);
  lines.push(`| **Cycle Delta** | ${cycleDeltaLabel} |`);
  lines.push(
    `| **Runtime Cycles** | ${report.cycles.length}${report.typeOnlyCycles.length > 0 ? ` (+${report.typeOnlyCycles.length} type-only)` : ''} |`,
  );
  if (report.ruleViolations.length > 0) {
    lines.push(`| **Rule Violations** | **${report.ruleViolations.length}** |`);
  }
  lines.push('');

  // Embedded native GitHub Mermaid blast-radius diagram
  const blastMermaid = exportBlastMermaid(report, blast, 20);
  if (blastMermaid) {
    lines.push('### Blast Radius Map');
    lines.push('');
    lines.push('```mermaid');
    lines.push(blastMermaid);
    lines.push('```');
    lines.push('');
  }

  if (blast.changedFiles.length > 0) {
    lines.push('### Changed Files');
    for (const f of blast.changedFiles.slice(0, 20)) {
      lines.push(`- \`${f}\``);
    }
    if (blast.changedFiles.length > 20) {
      lines.push(`- ... and ${blast.changedFiles.length - 20} more`);
    }
    lines.push('');
  }

  if (blast.transitiveDependents.length > 0) {
    lines.push('### Impacted Dependents');
    for (const dep of blast.transitiveDependents.slice(0, 20)) {
      const badges: string[] = [dep.distance === 1 ? 'direct' : `hop ${dep.distance}`];
      if (dep.isHotspot) badges.push('hotspot');
      if (dep.busFactorRisk) badges.push('bus-factor');
      lines.push(
        `- \`${dep.path}\` _(${badges.join(', ')})_ — via \`${dep.viaPath.join(' -> ')}\``,
      );
    }
    if (blast.transitiveDependents.length > 20) {
      lines.push(`- ... and ${blast.transitiveDependents.length - 20} more impacted files`);
    }
    lines.push('');
  }

  if (report.ruleViolations.length > 0) {
    lines.push('### Architectural Rule Violations (`.repoxray.json`)');
    for (const v of report.ruleViolations.slice(0, 12)) {
      const safeId = escapeMarkdownInline(v.ruleId);
      const safeMsg = escapeMarkdownInline(v.message);
      const loc = v.from
        ? `\`${v.from.replace(/`/g, '')}${v.line ? `:${v.line}` : ''}\``
        : '`.repoxray.json`';
      lines.push(`- **[${safeId}]** ${loc}: ${safeMsg}`);
    }
    if (report.ruleViolations.length > 12) {
      lines.push(`- ... and ${report.ruleViolations.length - 12} more violations`);
    }
    lines.push('');
  }

  const coChangeReminders = findPrCoChangeReminders(report, blast.changedFiles);
  if (coChangeReminders.length > 0) {
    lines.push('### Hidden Co-Change Reminders');
    lines.push(
      '_Files that historically change together with your PR edits but were not touched in this diff:_',
    );
    for (const rem of coChangeReminders) {
      lines.push(
        `- \`${rem.companion}\` — changed with \`${rem.changed}\` in **${rem.pair.sharedCommits} commits** (${Math.round(rem.pair.coupling * 100)}% coupling)`,
      );
    }
    lines.push('');
  }

  if (
    blast.cycleDelta &&
    (blast.cycleDelta.added.length > 0 || blast.cycleDelta.resolved.length > 0)
  ) {
    lines.push('### Cycle Delta');
    for (const c of blast.cycleDelta.added) {
      lines.push(`- Added cycle \`${c.id}\`: ${c.nodes.map((n) => `\`${n}\``).join(' <-> ')}`);
    }
    for (const c of blast.cycleDelta.resolved) {
      lines.push(`- Resolved cycle \`${c.id}\`: ${c.nodes.map((n) => `\`${n}\``).join(' <-> ')}`);
    }
    lines.push('');
  }

  if (blast.busFactorAlerts.length > 0) {
    lines.push('### Bus-Factor Warnings');
    for (const b of blast.busFactorAlerts.slice(0, 10)) {
      lines.push(
        `- \`${b.path}\` — ${Math.round(b.topAuthorShare * 100)}% of ${b.commits} commits by \`${b.topAuthor}\``,
      );
    }
    lines.push('');
  }

  // Concise repo-level snapshot in collapsible details (ZERO duplicate blast-radius table!)
  lines.push('<details>');
  lines.push('<summary>Repository Architecture Snapshot</summary>');
  lines.push('');
  lines.push('| Stat | Count |');
  lines.push('| :--- | ---: |');
  lines.push(`| Analyzed Modules | ${report.summary.totalFiles} |`);
  lines.push(`| Code Lines / LOC | ${report.summary.totalCodeLines.toLocaleString()} / ${report.summary.totalLoc.toLocaleString()} |`);
  lines.push(
    `| Internal Edges | ${report.summary.totalInternalEdges} (${report.summary.runtimeEdges} runtime, ${report.summary.typeOnlyEdges} type-only) |`,
  );
  lines.push(`| External Packages | ${report.summary.totalExternalPackages} |`);
  lines.push(`| Avg Complexity | ${report.summary.avgComplexity} |`);
  lines.push(`| Orphan Modules | ${report.summary.orphanCount} |`);
  lines.push('');
  if (report.hotspots.hotspots.length > 0) {
    lines.push('**Top Churn Hotspots:**');
    for (const h of report.hotspots.hotspots.slice(0, 5)) {
      lines.push(
        `- \`${h.path}\` — score **${h.hotspotScore}** (${h.commits} commits, ${h.churn} churn, top author \`${h.topAuthor}\`)`,
      );
    }
    lines.push('');
  }
  lines.push('</details>');
  lines.push('');

  if (notes.length > 0) {
    for (const note of notes) {
      lines.push(`> **Note**: ${escapeMarkdownInline(note)}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

async function fetchPrChangedFilesFromApi(
  apiUrl: string,
  repo: string,
  prNumber: number,
  token: string,
  fetchFn: typeof fetch,
): Promise<string[] | null> {
  const files: string[] = [];
  for (let page = 1; page <= 5; page++) {
    const url = `${apiUrl}/repos/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`;
    try {
      const res = await fetchFn(url, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'repoxray-action',
        },
      });
      if (!res.ok) return null;
      const items = (await res.json()) as Array<{ filename?: string }>;
      if (!Array.isArray(items)) return null;
      for (const item of items) {
        if (item.filename) {
          files.push(toPosixRelative(item.filename));
        }
      }
      if (items.length < 100) break;
    } catch {
      return null;
    }
  }
  return Array.from(new Set(files)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

interface GitHubIssueComment {
  id?: number;
  body?: string;
  user?: {
    login?: string;
    type?: string;
  } | null;
}

function isOwnedStickyComment(
  comment: GitHubIssueComment,
  allowedLogins: Set<string>,
): boolean {
  if (typeof comment.id !== 'number' || typeof comment.body !== 'string') return false;
  if (!comment.body.includes(STICKY_COMMENT_MARKER)) return false;
  // When GitHub API returns comment.user, verify it belongs to a Bot (e.g. github-actions[bot])
  // or the authenticated token owner so an untrusted user cannot hijack the sticky comment.
  if (comment.user && typeof comment.user === 'object') {
    const login = (comment.user.login ?? '').toLowerCase();
    const userType = comment.user.type ?? '';
    if (userType === 'Bot' || login.endsWith('[bot]')) return true;
    if (login && allowedLogins.has(login)) return true;
    return false;
  }
  // Legacy synthetic fixtures without a `user` object
  return comment.user === undefined;
}

export async function upsertPrComment(params: {
  apiUrl: string;
  repo: string;
  prNumber: number;
  token: string;
  body: string;
  allowedCommentAuthors?: string[];
  fetchFn?: typeof fetch;
  warn?: (msg: string) => void;
}): Promise<CommentUpsertResult> {
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  const warn = params.warn ?? ((m: string) => console.warn(m));
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${params.token}`,
    'Content-Type': 'application/json',
    'User-Agent': 'repoxray-action',
  };

  const allowedLogins = new Set<string>(
    ['github-actions[bot]', ...(params.allowedCommentAuthors ?? [])].map((s) => s.toLowerCase()),
  );
  let resolvedCurrentUser = false;

  const ensureCurrentUserResolved = async (): Promise<void> => {
    if (resolvedCurrentUser) return;
    resolvedCurrentUser = true;
    try {
      const meRes = await fetchFn(`${params.apiUrl}/user`, { method: 'GET', headers });
      if (meRes.ok) {
        const me = (await meRes.json()) as { login?: string };
        if (me?.login) allowedLogins.add(me.login.toLowerCase());
      }
    } catch {
      // GITHUB_TOKEN installation tokens cannot call /user; Bot check already handles them
    }
  };

  let existingId: number | undefined;

  // Paginated PR comment lookup (up to 10 pages / 1000 comments) with strict author ownership check
  try {
    for (let page = 1; page <= 10; page++) {
      const listUrl = `${params.apiUrl}/repos/${params.repo}/issues/${params.prNumber}/comments?per_page=100&page=${page}`;
      const listRes = await fetchFn(listUrl, { method: 'GET', headers });
      if (listRes.status === 403 || listRes.status === 401) {
        warn(
          `RepoXray: unable to read PR comments (HTTP ${listRes.status}, likely fork PR read-only token); skipping comment.`,
        );
        return { status: 'skipped_forbidden', httpStatus: listRes.status };
      }
      if (!listRes.ok) {
        warn(`RepoXray: failed to list PR comments (HTTP ${listRes.status}); skipping comment.`);
        return { status: 'failed', httpStatus: listRes.status };
      }

      const comments = (await listRes.json()) as GitHubIssueComment[];
      if (!Array.isArray(comments)) break;
      const markerCandidates = comments.filter(
        (c) =>
          typeof c.id === 'number' &&
          typeof c.body === 'string' &&
          c.body.includes(STICKY_COMMENT_MARKER),
      );
      for (const candidate of markerCandidates) {
        if (isOwnedStickyComment(candidate, allowedLogins)) {
          existingId = candidate.id;
          break;
        }
        // Only check /user if a non-bot user posted the marker (could be a PAT user)
        if (candidate.user && candidate.user.type !== 'Bot') {
          await ensureCurrentUserResolved();
          if (isOwnedStickyComment(candidate, allowedLogins)) {
            existingId = candidate.id;
            break;
          }
        }
      }
      if (existingId !== undefined) break;
      if (comments.length < 100) break;
    }
  } catch (err) {
    warn(`RepoXray: error listing PR comments: ${err instanceof Error ? err.message : String(err)}`);
    return { status: 'failed' };
  }

  try {
    if (existingId !== undefined) {
      const patchUrl = `${params.apiUrl}/repos/${params.repo}/issues/comments/${existingId}`;
      const patchRes = await fetchFn(patchUrl, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ body: params.body }),
      });
      if (patchRes.status === 403 || patchRes.status === 401) {
        warn(
          `RepoXray: unable to update PR comment (HTTP ${patchRes.status}, likely fork PR read-only token); continuing.`,
        );
        return { status: 'skipped_forbidden', httpStatus: patchRes.status };
      }
      if (!patchRes.ok) {
        warn(`RepoXray: failed to update PR comment (HTTP ${patchRes.status}).`);
        return { status: 'failed', httpStatus: patchRes.status };
      }
      return { status: 'updated', commentId: existingId, httpStatus: patchRes.status };
    }

    const postUrl = `${params.apiUrl}/repos/${params.repo}/issues/${params.prNumber}/comments`;
    const postRes = await fetchFn(postUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ body: params.body }),
    });
    if (postRes.status === 403 || postRes.status === 401) {
      warn(
        `RepoXray: unable to create PR comment (HTTP ${postRes.status}, likely fork PR read-only token); continuing.`,
      );
      return { status: 'skipped_forbidden', httpStatus: postRes.status };
    }
    if (!postRes.ok) {
      warn(`RepoXray: failed to create PR comment (HTTP ${postRes.status}).`);
      return { status: 'failed', httpStatus: postRes.status };
    }
    const created = (await postRes.json()) as { id?: number };
    return { status: 'created', commentId: created?.id, httpStatus: postRes.status };
  } catch (err) {
    warn(`RepoXray: error writing PR comment: ${err instanceof Error ? err.message : String(err)}`);
    return { status: 'failed' };
  }
}

function writeGitHubOutputs(
  outputFile: string | undefined,
  outputs: Record<string, string>,
): void {
  if (!outputFile) return;
  const dir = path.dirname(outputFile);
  if (dir && dir !== '.') {
    fs.mkdirSync(dir, { recursive: true });
  }
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v.replace(/[\r\n]+/g, ' ')}`);
  fs.appendFileSync(outputFile, lines.join('\n') + '\n', 'utf8');
}

function writeGitHubStepSummary(
  summaryFile: string | undefined,
  markdown: string,
): void {
  if (!summaryFile) return;
  const dir = path.dirname(summaryFile);
  if (dir && dir !== '.') {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.appendFileSync(summaryFile, markdown + '\n', 'utf8');
}

function pickRef(cwd: string, candidates: Array<string | undefined>, fallback: string): string {
  const validCandidates = candidates
    .map((c) => c?.trim() ?? '')
    .filter((c) => c.length > 0 && !/^0+$/.test(c));

  for (const candidate of validCandidates) {
    if (isResolvableRef(cwd, candidate)) return candidate;
    const originPrefixed = `origin/${candidate}`;
    if (!candidate.startsWith('origin/') && isResolvableRef(cwd, originPrefixed)) {
      return originPrefixed;
    }
  }
  return validCandidates[0] ?? fallback;
}

export async function runAction(options: ActionRunOptions = {}): Promise<ActionRunResult> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? env.GITHUB_WORKSPACE ?? process.cwd();
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const logger = options.logger ?? {
    info: (m: string) => console.log(m),
    warn: (m: string) => console.warn(m),
    error: (m: string) => console.error(m),
  };

  const eventPath = env.GITHUB_EVENT_PATH;
  let event: ActionGitHubEvent = {};
  if (eventPath && fs.existsSync(eventPath)) {
    try {
      event = JSON.parse(fs.readFileSync(eventPath, 'utf8')) as ActionGitHubEvent;
    } catch (err) {
      logger.warn(
        `RepoXray: failed to parse GITHUB_EVENT_PATH: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const inputBase = getInput(env, 'base-ref');
  const inputHead = getInput(env, 'head-ref');
  const token = getInput(env, 'github-token') || env.GITHUB_TOKEN || '';
  const failOnCycles = parseBoolInput(getInput(env, 'fail-on-cycles', 'false'), false);
  const failOnRules = parseBoolInput(getInput(env, 'fail-on-rules', 'false'), false);
  const failOnRisk = parseIntInput(getInput(env, 'fail-on-risk', '101'), 101, 0);
  const commentPr = parseBoolInput(getInput(env, 'comment-pr', 'true'), true);
  const includeTestsRaw = getInput(env, 'include-tests');
  const includeTests = includeTestsRaw ? parseBoolInput(includeTestsRaw, true) : undefined;
  const theme = parseThemeInput(getInput(env, 'theme', 'auto'));
  const maxFiles = parseIntInput(getInput(env, 'max-files', String(DEFAULT_MAX_FILES)), DEFAULT_MAX_FILES, 1);
  const maxCommits = parseIntInput(getInput(env, 'max-commits', String(DEFAULT_MAX_COMMITS)), DEFAULT_MAX_COMMITS, 0);

  const repoFullName =
    event.repository?.full_name || env.GITHUB_REPOSITORY || detectRepoName(cwd);
  const apiUrl = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const prNumber = event.pull_request?.number ?? event.issue?.number;

  const baseRef = inputBase
    ? pickRef(cwd, [inputBase], inputBase)
    : pickRef(
        cwd,
        [
          event.pull_request?.base?.sha,
          event.pull_request?.base?.ref,
          event.before,
        ],
        'HEAD~1',
      );
  // Align headRef with checked-out workspace HEAD by default (actions/checkout checks out the PR merge commit at HEAD).
  // When explicit `head-ref` input is provided, analyze files directly at that exact git ref!
  const headRef = inputHead
    ? pickRef(cwd, [inputHead], inputHead)
    : isResolvableRef(cwd, 'HEAD')
      ? 'HEAD'
      : pickRef(
          cwd,
          [
            event.pull_request?.head?.sha,
            event.pull_request?.head?.ref,
            event.after,
          ],
          'HEAD',
        );

  let inputFiles: FileInput[];
  let scanTruncated = false;
  if (inputHead) {
    const headSnap = readRepoFilesAtRef(cwd, headRef, maxFiles);
    if (!headSnap.ok) {
      throw new Error(
        `RepoXray Action: unable to read repository at explicit head-ref '${headRef}': ${headSnap.reason ?? 'unresolvable ref'}`,
      );
    }
    inputFiles = headSnap.files;
    scanTruncated = headSnap.truncated;
  } else {
    const walkRes = walkRepoFiles(cwd, { maxFiles });
    inputFiles = walkRes.files;
    scanTruncated = walkRes.truncated;
  }

  // Strictly validate `.repoxray.json` so malformed config fails CI instead of silently disabling rules
  let parsedCfg: RepoXrayConfig | undefined;
  const snapshotCfg = inputFiles.find((f) => f.path.toLowerCase() === '.repoxray.json');
  try {
    if (snapshotCfg) {
      parsedCfg = parseRepoXrayConfigStrict(snapshotCfg.content, snapshotCfg.path);
    } else if (!inputHead) {
      const diskCfg = path.join(cwd, '.repoxray.json');
      if (fs.existsSync(diskCfg) && fs.statSync(diskCfg).isFile()) {
        parsedCfg = parseRepoXrayConfigStrict(fs.readFileSync(diskCfg, 'utf8'), '.repoxray.json');
      }
    }
  } catch (err) {
    const msg = err instanceof RepoXrayConfigError ? err.message : String(err);
    logger.error(`RepoXray configuration error: ${msg}`);
    throw err;
  }

  const gitRes = readGitHistory(cwd, maxCommits, inputHead ? headRef : 'HEAD');

  const report = analyzeRepository(inputFiles, gitRes.commits, {
    repoName: repoFullName,
    truncated: scanTruncated,
    ...(parsedCfg ? { config: parsedCfg } : {}),
    ...(includeTests !== undefined ? { includeTests } : {}),
  });
  report.hotspots.historyStatus = gitRes.historyStatus;

  const notes: string[] = [];
  let changedFiles: string[] = [];
  let baseReport: RepoXrayReport | undefined;

  const diffRes = getChangedFiles(cwd, baseRef, headRef);
  if (diffRes.ok) {
    changedFiles = diffRes.files;
    const snap = readRepoFilesAtRef(cwd, baseRef, maxFiles);
    if (snap.ok) {
      try {
        baseReport = analyzeRepository(snap.files, [], {
          repoName: repoFullName,
          truncated: snap.truncated,
          ...(parsedCfg ? { config: parsedCfg } : {}),
          ...(includeTests !== undefined ? { includeTests } : {}),
        });
      } catch {
        baseReport = analyzeRepository(
          snap.files.filter((f) => f.path.toLowerCase() !== '.repoxray.json'),
          [],
          {
            repoName: repoFullName,
            truncated: snap.truncated,
            ...(includeTests !== undefined ? { includeTests } : {}),
          },
        );
      }
    }
  } else {
    logger.warn(
      `RepoXray: ${diffRes.reason ?? 'base ref unavailable locally'} — degrading cycleDelta to null (shallow-clone fallback).`,
    );
    notes.push('Shallow clone or missing base ref: `cycleDelta` could not be computed locally.');

    if (prNumber && repoFullName && token) {
      const apiFiles = await fetchPrChangedFilesFromApi(apiUrl, repoFullName, prNumber, token, fetchFn);
      if (apiFiles) {
        changedFiles = apiFiles;
      }
    }

    if (changedFiles.length === 0 && Array.isArray(event.commits)) {
      const fromEvent = new Set<string>();
      for (const c of event.commits) {
        for (const f of [...(c.added ?? []), ...(c.modified ?? []), ...(c.removed ?? [])]) {
          const clean = toPosixRelative(f);
          if (clean) fromEvent.add(clean);
        }
      }
      changedFiles = Array.from(fromEvent).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }
  }

  const blast = computeBlastRadius(report, changedFiles, baseReport);

  // Write artifacts inside a runner-owned unique temp directory (prevents PR checkout symlink write escapes!)
  const safeOutDir = createSafeActionOutputDir(env);
  const svgAbsPath = path.join(safeOutDir, 'repoxray-blast.svg');
  const jsonAbsPath = path.join(safeOutDir, 'repoxray-blast.json');

  const svgContent = renderArchitectureSvg(report, {
    theme,
    title: `${repoFullName} — Blast Radius`,
    highlightPaths: blast.changedFiles,
  });
  writeFileNoSymlink(svgAbsPath, svgContent, safeOutDir);
  writeFileNoSymlink(
    jsonAbsPath,
    JSON.stringify({ ...report, blastRadius: blast }, null, 2) + '\n',
    safeOutDir,
  );

  const markdown = formatStickyPrComment(report, blast, notes);

  let commentResult: CommentUpsertResult = { status: 'skipped_no_pr' };
  if (!commentPr) {
    commentResult = { status: 'skipped_disabled' };
  } else if (prNumber && repoFullName && token) {
    commentResult = await upsertPrComment({
      apiUrl,
      repo: repoFullName,
      prNumber,
      token,
      body: markdown,
      fetchFn,
      warn: logger.warn,
    });
  }

  const cycleDeltaOutput = blast.cycleDelta
    ? `+${blast.cycleDelta.added.length}/-${blast.cycleDelta.resolved.length}`
    : 'unavailable';

  writeGitHubOutputs(env.GITHUB_OUTPUT, {
    'risk-score': String(blast.riskScore),
    'risk-tier': blast.riskTier,
    'health-score': String(report.summary.healthScore),
    'health-grade': report.summary.healthGrade,
    'cycle-count': String(report.cycles.length),
    'cycle-delta': cycleDeltaOutput,
    'rule-violations': String(report.ruleViolations.length),
    'affected-count': String(blast.totalImpactedCount),
    'svg-path': svgAbsPath,
    'json-path': jsonAbsPath,
  });

  writeGitHubStepSummary(env.GITHUB_STEP_SUMMARY, markdown);

  let exitCode = 0;
  if (failOnCycles) {
    const hasCycles = blast.cycleDelta
      ? blast.cycleDelta.added.length > 0
      : report.cycles.length > 0;
    if (hasCycles) {
      logger.error('RepoXray policy gate failed: dependency cycle check triggered (--fail-on-cycles).');
      exitCode = 1;
    }
  }
  if (blast.riskScore >= failOnRisk) {
    logger.error(
      `RepoXray policy gate failed: risk score ${blast.riskScore} >= threshold ${failOnRisk}.`,
    );
    exitCode = 1;
  }
  const enforceRules = failOnRules || Boolean(parsedCfg?.failOnRuleViolation);
  if (enforceRules && report.ruleViolations.some((v) => v.severity === 'error')) {
    logger.error(
      `RepoXray policy gate failed: ${report.ruleViolations.length} architectural rule violation(s).`,
    );
    exitCode = 1;
  }

  return {
    exitCode,
    report,
    blast,
    svgPath: svgAbsPath,
    jsonPath: jsonAbsPath,
    commentResult,
    markdown,
  };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runAction()
    .then((res) => {
      if (res.exitCode !== 0) {
        process.exitCode = res.exitCode;
      }
    })
    .catch((err) => {
      console.error(`RepoXray Action error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
