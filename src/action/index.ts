import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeRepository,
  computeBlastRadius,
  formatMarkdownSummary,
  renderArchitectureSvg,
} from '../core/index.js';
import type {
  BlastRadiusReport,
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
  fallback = ''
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

export function formatStickyPrComment(
  report: RepoXrayReport,
  blast: BlastRadiusReport,
  notes: string[] = []
): string {
  const lines: string[] = [STICKY_COMMENT_MARKER];
  lines.push(`## RepoXray Blast Radius: **${blast.riskTier}** (${blast.riskScore}/100)`);
  lines.push('');

  const cycleDeltaLabel = blast.cycleDelta
    ? `+${blast.cycleDelta.added.length} new / -${blast.cycleDelta.resolved.length} resolved`
    : 'unavailable (shallow clone or missing base ref)';

  lines.push('| Metric | Value |');
  lines.push('| :--- | :--- |');
  lines.push(`| **Risk Score / Tier** | **${blast.riskScore}/100** (\`${blast.riskTier}\`) |`);
  lines.push(
    `| **Total Impacted Files** | ${blast.totalImpactedCount} / ${report.summary.totalFiles} (${blast.impactedRatioPercent}%) |`
  );
  lines.push(`| **Changed Files** | ${blast.changedFiles.length} |`);
  lines.push(`| **Direct Dependents** | ${blast.directDependents.length} |`);
  lines.push(`| **Transitive Dependents** | ${blast.transitiveDependents.length} |`);
  lines.push(`| **Cycle Delta** | ${cycleDeltaLabel} |`);
  lines.push(`| **Repo Cycles** | ${report.cycles.length} |`);
  lines.push('');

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
    lines.push('### Transitive Blast Radius');
    for (const dep of blast.transitiveDependents.slice(0, 20)) {
      const badges: string[] = [];
      if (dep.isHotspot) badges.push('hotspot');
      if (dep.busFactorRisk) badges.push('bus-factor');
      const badgeText = badges.length > 0 ? ` _(${badges.join(', ')})_` : '';
      lines.push(`- \`${dep.path}\` (depth ${dep.distance}, via \`${dep.viaPath.join(' -> ')}\`)${badgeText}`);
    }
    if (blast.transitiveDependents.length > 20) {
      lines.push(`- ... and ${blast.transitiveDependents.length - 20} more impacted files`);
    }
    lines.push('');
  }

  if (blast.cycleDelta && (blast.cycleDelta.added.length > 0 || blast.cycleDelta.resolved.length > 0)) {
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
        `- \`${b.path}\` — ${Math.round(b.topAuthorShare * 100)}% of ${b.commits} commits by \`${b.topAuthor}\``
      );
    }
    lines.push('');
  }

  const coreSummary = formatMarkdownSummary(report, blast);
  if (coreSummary.trim()) {
    lines.push('<details>');
    lines.push('<summary>Full Architecture X-Ray Summary</summary>');
    lines.push('');
    lines.push(coreSummary.trim());
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }

  if (notes.length > 0) {
    for (const note of notes) {
      lines.push(`> **Note**: ${note}`);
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
  fetchFn: typeof fetch
): Promise<string[] | null> {
  const files: string[] = [];
  for (let page = 1; page <= 3; page++) {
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

export async function upsertPrComment(params: {
  apiUrl: string;
  repo: string;
  prNumber: number;
  token: string;
  body: string;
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

  const listUrl = `${params.apiUrl}/repos/${params.repo}/issues/${params.prNumber}/comments?per_page=100`;
  let existingId: number | undefined;

  try {
    const listRes = await fetchFn(listUrl, { method: 'GET', headers });
    if (listRes.status === 403 || listRes.status === 401) {
      warn(
        `RepoXray: unable to read PR comments (HTTP ${listRes.status}, likely fork PR read-only token); skipping comment.`
      );
      return { status: 'skipped_forbidden', httpStatus: listRes.status };
    }
    if (!listRes.ok) {
      warn(`RepoXray: failed to list PR comments (HTTP ${listRes.status}); skipping comment.`);
      return { status: 'failed', httpStatus: listRes.status };
    }

    const comments = (await listRes.json()) as Array<{ id?: number; body?: string }>;
    if (Array.isArray(comments)) {
      const match = comments.find(
        (c) => typeof c.id === 'number' && typeof c.body === 'string' && c.body.includes(STICKY_COMMENT_MARKER)
      );
      if (match) {
        existingId = match.id;
      }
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
          `RepoXray: unable to update PR comment (HTTP ${patchRes.status}, likely fork PR read-only token); continuing.`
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
        `RepoXray: unable to create PR comment (HTTP ${postRes.status}, likely fork PR read-only token); continuing.`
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
  outputs: Record<string, string>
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
  markdown: string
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
      logger.warn(`RepoXray: failed to parse GITHUB_EVENT_PATH: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const inputBase = getInput(env, 'base-ref');
  const inputHead = getInput(env, 'head-ref');
  const token = getInput(env, 'github-token') || env.GITHUB_TOKEN || '';
  const failOnCycles = parseBoolInput(getInput(env, 'fail-on-cycles', 'false'), false);
  const failOnRisk = parseIntInput(getInput(env, 'fail-on-risk', '101'), 101, 0);
  const commentPr = parseBoolInput(getInput(env, 'comment-pr', 'true'), true);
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
        'HEAD~1'
      );
  const headRef = inputHead
    ? pickRef(cwd, [inputHead], inputHead)
    : pickRef(
        cwd,
        [
          event.pull_request?.head?.sha,
          event.pull_request?.head?.ref,
          event.after,
        ],
        'HEAD'
      );

  const walkRes = walkRepoFiles(cwd, { maxFiles });
  const gitRes = readGitHistory(cwd, maxCommits);

  const report = analyzeRepository(walkRes.files, gitRes.commits, {
    repoName: repoFullName,
    truncated: walkRes.truncated,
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
      baseReport = analyzeRepository(snap.files, [], {
        repoName: repoFullName,
        truncated: snap.truncated,
      });
    }
  } else {
    logger.warn(
      `RepoXray: ${diffRes.reason ?? 'base ref unavailable locally'} — degrading cycleDelta to null (shallow-clone fallback).`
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

  const svgFilename = 'repoxray-blast.svg';
  const jsonFilename = 'repoxray-blast.json';
  const svgAbsPath = path.resolve(cwd, svgFilename);
  const jsonAbsPath = path.resolve(cwd, jsonFilename);

  const svgContent = renderArchitectureSvg(report, {
    theme,
    title: `${repoFullName} — Blast Radius`,
    highlightPaths: blast.changedFiles,
  });
  fs.writeFileSync(svgAbsPath, svgContent, 'utf8');
  fs.writeFileSync(jsonAbsPath, JSON.stringify({ ...report, blastRadius: blast }, null, 2) + '\n', 'utf8');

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
    'cycle-count': String(report.cycles.length),
    'cycle-delta': cycleDeltaOutput,
    'affected-count': String(blast.totalImpactedCount),
    'svg-path': svgFilename,
    'json-path': jsonFilename,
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
      `RepoXray policy gate failed: risk score ${blast.riskScore} >= threshold ${failOnRisk}.`
    );
    exitCode = 1;
  }

  return {
    exitCode,
    report,
    blast,
    svgPath: svgFilename,
    jsonPath: jsonFilename,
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
