#!/usr/bin/env node
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RepoXrayConfigError,
  analyzeRepository,
  computeBlastRadius,
  exportGraphifyJson,
  exportMermaidDiagram,
  exportSarifReport,
  exportShieldsBadgeJson,
  exportStandaloneHtml,
  parseRepoXrayConfigStrict,
  renderArchitectureSvg,
} from './core/index.js';
import type {
  BlastRadiusReport,
  FileInput,
  HealthGrade,
  LanguageId,
  RepoXrayConfig,
  RepoXrayReport,
  SvgDetailMode,
  SvgThemeMode,
} from './core/types.js';
import {
  DEFAULT_MAX_COMMITS,
  DEFAULT_MAX_FILES,
  RestrictedPathError,
  assertSafeOutputPath,
  checkClaudePath,
  checkRedzonePath,
  detectRepoName,
  getChangedFiles,
  isResolvableRef,
  isSymbolicLinkOrJunction,
  readGitHistory,
  readRepoFilesAtRef,
  toPosixRelative,
  walkRepoFiles,
} from './node/index.js';
import {
  DEFAULT_MAX_FRAME_BYTES,
  startStdioMcpServer,
} from './mcp/server.js';

export interface CliOptions {
  targetPath: string;
  svg: string | null;
  json: string | null;
  mermaid: string | null;
  badge: string | null;
  sarif: string | null;
  html: string | null;
  exportGraphify: string | null;
  blastRadius: boolean;
  base: string | undefined;
  head: string;
  headExplicit: boolean;
  changed: string[] | undefined;
  configPath: string | undefined;
  theme: SvgThemeMode;
  detail: SvgDetailMode;
  out: string | undefined;
  includeTests: boolean | undefined;
  includeTypeCycles: boolean;
  includeIgnored: boolean;
  extraIgnore: string[];
  exclude: string[];
  maxFiles: number;
  maxCommits: number;
  failOnCycles: boolean;
  failOnRisk: number | undefined;
  failOnRules: boolean;
  quiet: boolean;
  help: boolean;
  version: boolean;
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export interface CliIo {
  cwd?: string;
  stdout?: (msg: string) => void;
  stderr?: (msg: string) => void;
  color?: boolean;
}

function isExistingDirectory(candidate: string, cwd: string): boolean {
  try {
    const resolved = path.resolve(cwd, candidate);
    return fs.existsSync(resolved) && fs.statSync(resolved).isDirectory();
  } catch {
    return false;
  }
}

function parsePositiveInt(raw: string, flagName: string, min = 1): number {
  if (!/^\d+$/.test(raw)) {
    throw new CliUsageError(`Invalid integer for ${flagName}: ${raw}`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) {
    throw new CliUsageError(`${flagName} must be >= ${min}, got ${raw}`);
  }
  return parsed;
}

function parseRiskThreshold(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 101) {
    throw new CliUsageError(`--fail-on-risk must be between 0 and 101, got ${raw}`);
  }
  return parsed;
}

function parseTheme(raw: string): SvgThemeMode {
  if (raw === 'auto' || raw === 'light' || raw === 'dark') {
    return raw;
  }
  throw new CliUsageError(`Invalid --theme "${raw}". Expected auto, light, or dark.`);
}

function parseDetail(raw: string): SvgDetailMode {
  if (raw === 'auto' || raw === 'clusters' || raw === 'files') {
    return raw;
  }
  throw new CliUsageError(`Invalid --detail "${raw}". Expected auto, clusters, or files.`);
}

export function parseCliArgs(argv: string[], cwd = process.cwd()): CliOptions {
  const opts: CliOptions = {
    targetPath: '.',
    svg: null,
    json: null,
    mermaid: null,
    badge: null,
    sarif: null,
    html: null,
    exportGraphify: null,
    blastRadius: false,
    base: undefined,
    head: 'HEAD',
    headExplicit: false,
    changed: undefined,
    configPath: undefined,
    theme: 'auto',
    detail: 'auto',
    out: undefined,
    includeTests: undefined,
    includeTypeCycles: false,
    includeIgnored: false,
    extraIgnore: [],
    exclude: [],
    maxFiles: DEFAULT_MAX_FILES,
    maxCommits: DEFAULT_MAX_COMMITS,
    failOnCycles: false,
    failOnRisk: undefined,
    failOnRules: false,
    quiet: false,
    help: false,
    version: false,
  };

  let positionalSet = false;

  const takeMandatoryValue = (
    flag: string,
    inlineVal: string | undefined,
    idx: number,
  ): { val: string; step: number } => {
    if (inlineVal !== undefined) {
      if (!inlineVal) throw new CliUsageError(`Missing value for ${flag}`);
      return { val: inlineVal, step: 0 };
    }
    const next = argv[idx + 1];
    if (next === undefined) {
      throw new CliUsageError(`Missing value for ${flag}`);
    }
    return { val: next, step: 1 };
  };

  const takeOptionalFile = (
    flag: string,
    defaultFilename: string,
    allowStdoutDash: boolean,
    inlineVal: string | undefined,
    idx: number,
    dirDefaultLeaf?: string,
  ): { val: string; step: number } => {
    const resolveDirLeaf = (raw: string): string => {
      if (
        dirDefaultLeaf &&
        (raw.endsWith('/') || raw.endsWith('\\') || isExistingDirectory(raw, cwd))
      ) {
        return path.join(raw, dirDefaultLeaf);
      }
      return raw;
    };
    if (inlineVal !== undefined) {
      if (!inlineVal) throw new CliUsageError(`Missing filename for ${flag}=`);
      return { val: resolveDirLeaf(inlineVal), step: 0 };
    }
    const next = argv[idx + 1];
    if (next !== undefined) {
      if (allowStdoutDash && next === '-') {
        return { val: next, step: 1 };
      }
      if (!next.startsWith('-')) {
        const nextIsDir = isExistingDirectory(next, cwd);
        if (!nextIsDir) {
          return { val: resolveDirLeaf(next), step: 1 };
        }
        // When targetPath is already set, an existing directory after `--export-graphify` is an output dir!
        if (dirDefaultLeaf && positionalSet) {
          return { val: path.join(next, dirDefaultLeaf), step: 1 };
        }
      }
    }
    return { val: defaultFilename, step: 0 };
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;

    if (token === '-h' || token === '--help') {
      opts.help = true;
      continue;
    }
    if (token === '-v' || token === '--version') {
      opts.version = true;
      continue;
    }
    if (token === '-q' || token === '--quiet') {
      opts.quiet = true;
      continue;
    }
    if (token === '--blast-radius') {
      opts.blastRadius = true;
      continue;
    }
    if (token === '--fail-on-cycles') {
      opts.failOnCycles = true;
      continue;
    }
    if (token === '--fail-on-rules') {
      opts.failOnRules = true;
      continue;
    }
    if (token === '--no-tests') {
      opts.includeTests = false;
      continue;
    }
    if (token === '--include-tests') {
      opts.includeTests = true;
      continue;
    }
    if (token === '--include-type-cycles') {
      opts.includeTypeCycles = true;
      continue;
    }
    if (token === '--include-ignored') {
      opts.includeIgnored = true;
      continue;
    }

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      switch (flag) {
        case '--svg': {
          const { val, step } = takeOptionalFile('--svg', 'repoxray.svg', false, inlineVal, i);
          opts.svg = val;
          i += step;
          break;
        }
        case '--json': {
          const { val, step } = takeOptionalFile('--json', 'repoxray.json', true, inlineVal, i);
          opts.json = val;
          i += step;
          break;
        }
        case '--mermaid': {
          const { val, step } = takeOptionalFile('--mermaid', 'repoxray.mmd', true, inlineVal, i);
          opts.mermaid = val;
          i += step;
          break;
        }
        case '--badge': {
          const { val, step } = takeOptionalFile('--badge', 'repoxray-badge.json', false, inlineVal, i);
          opts.badge = val;
          i += step;
          break;
        }
        case '--sarif': {
          const { val, step } = takeOptionalFile('--sarif', 'repoxray.sarif', false, inlineVal, i);
          opts.sarif = val;
          i += step;
          break;
        }
        case '--html': {
          const { val, step } = takeOptionalFile('--html', 'repoxray.html', false, inlineVal, i);
          opts.html = val;
          i += step;
          break;
        }
        case '--export-graphify': {
          const { val, step } = takeOptionalFile(
            '--export-graphify',
            'graphify-out/graph.json',
            true,
            inlineVal,
            i,
            'graph.json',
          );
          opts.exportGraphify = val;
          i += step;
          break;
        }
        case '--extra-ignore': {
          const { val, step } = takeMandatoryValue('--extra-ignore', inlineVal, i);
          const patterns = val
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
          opts.extraIgnore.push(...patterns);
          i += step;
          break;
        }
        case '--base': {
          const { val, step } = takeMandatoryValue('--base', inlineVal, i);
          opts.base = val;
          i += step;
          break;
        }
        case '--head': {
          const { val, step } = takeMandatoryValue('--head', inlineVal, i);
          opts.head = val;
          opts.headExplicit = true;
          i += step;
          break;
        }
        case '--config': {
          const { val, step } = takeMandatoryValue('--config', inlineVal, i);
          opts.configPath = val;
          i += step;
          break;
        }
        case '--changed': {
          const { val, step } = takeMandatoryValue('--changed', inlineVal, i);
          const items = val
            .split(',')
            .map((s) => toPosixRelative(s.trim()))
            .filter((s) => s.length > 0);
          opts.changed = [...(opts.changed ?? []), ...items];
          i += step;
          break;
        }
        case '--exclude': {
          const { val, step } = takeMandatoryValue('--exclude', inlineVal, i);
          const globs = val
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
          opts.exclude.push(...globs);
          i += step;
          break;
        }
        case '--theme': {
          const { val, step } = takeMandatoryValue('--theme', inlineVal, i);
          opts.theme = parseTheme(val);
          i += step;
          break;
        }
        case '--detail': {
          const { val, step } = takeMandatoryValue('--detail', inlineVal, i);
          opts.detail = parseDetail(val);
          i += step;
          break;
        }
        case '--out': {
          const { val, step } = takeMandatoryValue('--out', inlineVal, i);
          opts.out = val;
          i += step;
          break;
        }
        case '--max-files': {
          const { val, step } = takeMandatoryValue('--max-files', inlineVal, i);
          opts.maxFiles = parsePositiveInt(val, '--max-files', 1);
          i += step;
          break;
        }
        case '--max-commits': {
          const { val, step } = takeMandatoryValue('--max-commits', inlineVal, i);
          opts.maxCommits = parsePositiveInt(val, '--max-commits', 0);
          i += step;
          break;
        }
        case '--fail-on-risk': {
          const { val, step } = takeMandatoryValue('--fail-on-risk', inlineVal, i);
          opts.failOnRisk = parseRiskThreshold(val);
          // Automatically enable blast-radius analysis so --fail-on-risk never silently no-ops
          opts.blastRadius = true;
          i += step;
          break;
        }
        default:
          throw new CliUsageError(`Unknown option: ${flag}`);
      }
      continue;
    }

    if (token.startsWith('-') && token !== '-') {
      throw new CliUsageError(`Unknown option: ${token}`);
    }

    if (positionalSet) {
      throw new CliUsageError(`Unexpected extra positional argument: ${token}`);
    }
    opts.targetPath = token;
    positionalSet = true;
  }

  // Resolve --out interactions cleanly
  if (opts.out !== undefined) {
    const outLooksLikeDir =
      opts.out.endsWith('/') ||
      opts.out.endsWith('\\') ||
      isExistingDirectory(opts.out, cwd);

    const activeOutputs = [
      opts.svg !== null,
      opts.json !== null,
      opts.mermaid !== null,
      opts.badge !== null,
      opts.sarif !== null,
      opts.html !== null,
      opts.exportGraphify !== null,
    ].filter(Boolean).length;

    if (outLooksLikeDir || activeOutputs > 1) {
      if (opts.svg !== null) opts.svg = path.join(opts.out, opts.svg);
      if (opts.json !== null && opts.json !== '-') opts.json = path.join(opts.out, opts.json);
      if (opts.mermaid !== null && opts.mermaid !== '-') opts.mermaid = path.join(opts.out, opts.mermaid);
      if (opts.badge !== null) opts.badge = path.join(opts.out, opts.badge);
      if (opts.sarif !== null) opts.sarif = path.join(opts.out, opts.sarif);
      if (opts.html !== null) opts.html = path.join(opts.out, opts.html);
      if (opts.exportGraphify !== null && opts.exportGraphify !== '-') {
        opts.exportGraphify = path.join(opts.out, opts.exportGraphify);
      }
    } else if (activeOutputs === 1) {
      if (opts.svg !== null) opts.svg = opts.out;
      else if (opts.json !== null) opts.json = opts.out;
      else if (opts.mermaid !== null) opts.mermaid = opts.out;
      else if (opts.badge !== null) opts.badge = opts.out;
      else if (opts.sarif !== null) opts.sarif = opts.out;
      else if (opts.html !== null) opts.html = opts.out;
      else if (opts.exportGraphify !== null) opts.exportGraphify = opts.out;
    } else {
      const lower = opts.out.toLowerCase();
      if (lower.endsWith('.svg')) opts.svg = opts.out;
      else if (lower.endsWith('.json')) opts.json = opts.out;
      else if (lower.endsWith('.mmd') || lower.endsWith('.mermaid')) opts.mermaid = opts.out;
      else if (lower.endsWith('.sarif')) opts.sarif = opts.out;
      else if (lower.endsWith('.html')) opts.html = opts.out;
      else {
        throw new CliUsageError(
          '--out file path must end with .svg, .json, .mmd, .sarif, or .html when no format flag is specified',
        );
      }
    }
  }

  return opts;
}

export function getHelpText(): string {
  return [
    'repoxray - Zero-AI deterministic multi-language codebase architecture X-ray',
    '',
    'Usage:',
    '  repoxray [path] [options]',
    '  repoxray mcp [options]',
    '',
    'Subcommands:',
    '  mcp                        Start zero-dependency Stdio MCP Server (JSON-RPC 2.0, Content-Length & NDJSON)',
    '',
    'Output Formats:',
    '  --svg [file]               Write landscape Camo-safe Light/Dark SVG card (default: repoxray.svg)',
    '  --json [file]              Write full JSON report (default: repoxray.json, or - for stdout)',
    '  --mermaid [file]           Write Mermaid flowchart (default: repoxray.mmd, or - for stdout)',
    '  --badge [file]             Write Shields.io endpoint JSON badge (default: repoxray-badge.json)',
    '  --sarif [file]             Write SARIF 2.1.0 report for cycles & rule violations (default: repoxray.sarif)',
    '  --html [file]              Write single self-contained offline HTML report (default: repoxray.html)',
    '  --export-graphify [file]   Write 0-LLM-token Graphify v1 graph.json (default: graphify-out/graph.json, or - for stdout)',
    '  --theme <auto|light|dark>  SVG color theme mode (default: auto)',
    '  --detail <auto|clusters|files> SVG & Mermaid grouping detail level (default: auto)',
    '  --out <path>               Output file path or directory',
    '',
    'Analysis & Filtering:',
    '  --config <file>            Path to .repoxray.json architectural boundary rules',
    '  --no-tests                 Exclude test files from dependency graph & hero SVG',
    '  --include-tests            Include test files (default: true)',
    '  --include-type-cycles      Include type-only imports when computing dependency cycles',
    '  --include-ignored          Scan default-ignored directories & .gitignore paths (never bypasses anti-Claude guard)',
    '  --extra-ignore <pattern>   Additional directory/glob patterns to ignore during scanning (repeatable or CSV)',
    '  --exclude <glob>           Exclude matching POSIX globs (repeatable or comma-separated)',
    '  --blast-radius             Compute PR/diff blast-radius & cycle delta',
    '  --base <ref>               Base git ref for blast-radius diff (default: HEAD~1)',
    '  --head <ref>               Head git ref to analyze & diff (default: working tree / HEAD)',
    '  --changed <csv>            Explicit comma-separated changed file paths',
    '  --max-files <n>            Maximum source files to scan (default: 15000)',
    '  --max-commits <n>          Maximum git commits to inspect (default: 500)',
    '',
    'CI Policy Gates:',
    '  --fail-on-cycles           Exit 1 if runtime cycles exist (or new cycles added in --blast-radius)',
    '  --fail-on-risk <n>         Auto-enables --blast-radius; exit 1 if riskScore >= n',
    '  --fail-on-rules            Exit 1 if .repoxray.json architectural boundary rules are violated',
    '',
    'General:',
    '  -q, --quiet                Suppress terminal summary',
    '  -h, --help                 Show this help message',
    '  -v, --version              Show version',
  ].join('\n');
}

function readPackageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(here, '..', 'package.json');
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? '1.1.0';
  } catch {
    return '1.1.0';
  }
}

export interface McpCliOptions {
  help: boolean;
  maxFrameBytes: number;
}

export function getMcpHelpText(): string {
  return [
    'repoxray mcp - Zero-dependency Stdio MCP Server (JSON-RPC 2.0)',
    '',
    'Usage:',
    '  repoxray mcp [options]',
    '',
    'Options:',
    `  --max-frame-bytes <n>      Maximum incoming JSON-RPC frame size in bytes (default: ${DEFAULT_MAX_FRAME_BYTES})`,
    '  -h, --help                 Show MCP server help',
    '',
    'Tools exposed over Stdio (no HTTP ports opened):',
    '  repoxray_scan              Health Grade/score, file & edge stats, languages, hotspots & structure summary',
    '  repoxray_blast_radius      Reverse-dependency blast radius, impacted modules & risk tier before editing',
    '  repoxray_cycles            Separate runtime dependency cycles from type-only cycles with zero false positives',
    '  repoxray_check_rules       Evaluate .repoxray.json boundary rules, maxCycles & maxFileComplexity gates',
  ].join('\n');
}

export function parseMcpCliArgs(argv: string[]): McpCliOptions {
  const opts: McpCliOptions = {
    help: false,
    maxFrameBytes: DEFAULT_MAX_FRAME_BYTES,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '-h' || token === '--help') {
      opts.help = true;
      continue;
    }
    if (token === '--max-frame-bytes' || token.startsWith('--max-frame-bytes=')) {
      const eqIdx = token.indexOf('=');
      let rawVal: string | undefined;
      if (eqIdx >= 0) {
        rawVal = token.slice(eqIdx + 1);
      } else {
        rawVal = argv[i + 1];
        i += 1;
      }
      if (!rawVal) {
        throw new CliUsageError('Missing value for --max-frame-bytes');
      }
      opts.maxFrameBytes = parsePositiveInt(rawVal, '--max-frame-bytes', 64);
      continue;
    }
    throw new CliUsageError(`Unknown option for "repoxray mcp": ${token}`);
  }

  return opts;
}

function shouldUseColor(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.FORCE_COLOR === '0') return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0') return true;
  return Boolean(process.stdout.isTTY);
}

interface Palette {
  bold: (s: string) => string;
  dim: (s: string) => string;
  red: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  cyan: (s: string) => string;
  magenta: (s: string) => string;
}

function makePalette(enabled: boolean): Palette {
  if (!enabled) {
    const id = (s: string) => s;
    return { bold: id, dim: id, red: id, green: id, yellow: id, cyan: id, magenta: id };
  }
  const wrap = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    red: wrap('31'),
    green: wrap('32'),
    yellow: wrap('33'),
    cyan: wrap('36'),
    magenta: wrap('35'),
  };
}

function colorGrade(grade: HealthGrade, p: Palette): string {
  if (grade === 'A+' || grade === 'A' || grade === 'A-') return p.green(p.bold(grade));
  if (grade === 'B+' || grade === 'B') return p.cyan(p.bold(grade));
  if (grade === 'C') return p.yellow(p.bold(grade));
  return p.red(p.bold(grade));
}

function formatLanguageBar(languages: Record<LanguageId, number>, totalFiles: number, p: Palette): string {
  const entries = (Object.entries(languages) as Array<[LanguageId, number]>)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]);
  if (entries.length === 0 || totalFiles <= 0) return '';

  const barWidth = 24;
  let remaining = barWidth;
  const barChunks: string[] = [];
  const labelParts: string[] = [];
  const colorByLang: Record<LanguageId, (s: string) => string> = {
    typescript: p.cyan,
    javascript: p.yellow,
    python: p.green,
    rust: p.red,
    go: p.magenta,
  };

  entries.forEach(([lang, count], idx) => {
    const pct = Math.round((count / totalFiles) * 100);
    const segLen =
      idx === entries.length - 1
        ? Math.max(0, remaining)
        : Math.max(1, Math.round((count / totalFiles) * barWidth));
    const actual = Math.min(remaining, segLen);
    remaining -= actual;
    if (actual > 0) {
      barChunks.push(colorByLang[lang]('█'.repeat(actual)));
    }
    labelParts.push(`${lang}:${count} (${pct}%)`);
  });

  return `[${barChunks.join('')}] ${labelParts.join(' · ')}`;
}

export interface WrittenArtifacts {
  svgPath?: string;
  jsonPath?: string;
  mermaidPath?: string;
  badgePath?: string;
  sarifPath?: string;
  htmlPath?: string;
  graphifyPath?: string;
}

export function formatTerminalSummary(
  report: RepoXrayReport,
  blast?: BlastRadiusReport,
  artifacts: WrittenArtifacts = {},
  useColor?: boolean,
): string {
  const p = makePalette(shouldUseColor(useColor));
  const lines: string[] = [];
  const s = report.summary;

  lines.push(
    `${p.bold('RepoXray')}: ${p.cyan(report.repoName)}   Health: ${colorGrade(s.healthGrade, p)} ${p.dim(`(${s.healthScore}/100)`)}`,
  );
  lines.push(
    `Files: ${p.bold(String(s.totalFiles))} | Code Lines: ${s.totalCodeLines.toLocaleString()} (LOC: ${s.totalLoc.toLocaleString()}) | Edges: ${s.totalInternalEdges} (${s.runtimeEdges} runtime, ${s.typeOnlyEdges} type) | External Pkgs: ${s.totalExternalPackages}`,
  );
  const cycleText =
    s.cycleCount > 0
      ? p.red(`${s.cycleCount} runtime (${s.filesInCycles} files)`)
      : p.green('0 runtime');
  const typeCycSuffix = s.typeOnlyCycleCount > 0 ? ` + ${s.typeOnlyCycleCount} type-only` : '';
  lines.push(
    `Cycles: ${cycleText}${typeCycSuffix} | Avg Complexity: ${s.avgComplexity.toFixed(2)} | Orphans: ${s.orphanCount} | Git: ${report.hotspots.historyStatus} (${report.hotspots.totalCommitsAnalyzed} commits)`,
  );

  const langBar = formatLanguageBar(s.languages, s.totalFiles, p);
  if (langBar) {
    lines.push(`Languages: ${langBar}`);
  }

  if (report.truncated) {
    lines.push(p.yellow('Warning: Repository file scan was truncated at max-files limit.'));
  }

  if (report.ruleViolations.length > 0) {
    lines.push('');
    lines.push(p.red(p.bold(`Rule Violations (${report.ruleViolations.length}):`)));
    for (const v of report.ruleViolations.slice(0, 10)) {
      const loc = v.from ? `${v.from}${v.line ? `:${v.line}` : ''}` : '.repoxray.json';
      lines.push(`  - [${v.ruleId}] ${loc}: ${v.message}`);
    }
    if (report.ruleViolations.length > 10) {
      lines.push(`  ... and ${report.ruleViolations.length - 10} more violation(s)`);
    }
  }

  if (report.cycles.length > 0) {
    lines.push('');
    lines.push(p.red(p.bold(`Runtime Dependency Cycles (${report.cycles.length}):`)));
    for (const cycle of report.cycles.slice(0, 10)) {
      lines.push(`  - [${cycle.id}] ${cycle.nodes.join(' <-> ')}`);
    }
    if (report.cycles.length > 10) {
      lines.push(`  ... and ${report.cycles.length - 10} more cycle(s)`);
    }
  }

  if (report.health.smells.length > 0) {
    const nonCycleSmells = report.health.smells.filter(
      (sm) => sm.category !== 'cycle' && sm.category !== 'rule',
    );
    if (nonCycleSmells.length > 0) {
      lines.push('');
      lines.push(p.yellow(p.bold('Top Architecture Smells:')));
      for (const sm of nonCycleSmells.slice(0, 5)) {
        const tag = sm.severity === 'error' ? p.red(`[${sm.category}]`) : p.yellow(`[${sm.category}]`);
        lines.push(`  - ${tag} ${sm.message}${sm.files.length > 0 ? p.dim(` (${sm.files.slice(0, 2).join(', ')})`) : ''}`);
      }
    }
  }

  if (report.hotspots.hotspots.length > 0) {
    lines.push('');
    lines.push(p.bold('Top Hotspots:'));
    for (const hs of report.hotspots.hotspots.slice(0, 5)) {
      const bus = hs.busFactorRisk
        ? p.yellow(` [BUS-FACTOR ${Math.round(hs.topAuthorShare * 100)}%]`)
        : '';
      lines.push(
        `  - ${hs.path} (score ${hs.hotspotScore.toFixed(1)}, ${hs.commits} commits, churn ${hs.churn})${bus}`,
      );
    }
  }

  if (report.hotspots.coChanges.length > 0) {
    lines.push('');
    lines.push(p.bold('Top Co-Change Pairs:'));
    for (const pair of report.hotspots.coChanges.slice(0, 4)) {
      lines.push(
        `  - ${pair.fileA} <-> ${pair.fileB} (${Math.round(pair.coupling * 100)}% coupling, ${pair.sharedCommits} shared commits)`,
      );
    }
  }

  if (blast) {
    lines.push('');
    const tierColor =
      blast.riskTier === 'CRITICAL' || blast.riskTier === 'HIGH'
        ? p.red
        : blast.riskTier === 'MEDIUM'
          ? p.yellow
          : p.green;
    lines.push(`Blast Radius: ${tierColor(`${blast.riskTier} (${blast.riskScore}/100)`)}`);
    const strictlyTransitive = blast.transitiveDependents.filter((t) => t.distance >= 2).length;
    lines.push(
      `  Changed: ${blast.changedFiles.length} | Direct Dependents: ${blast.directDependents.length} | Transitive (d>=2): ${strictlyTransitive} | Total Impacted: ${blast.totalImpactedCount} (${blast.impactedRatioPercent}%)`,
    );
    if (blast.cycleDelta) {
      lines.push(
        `  Cycle Delta: +${blast.cycleDelta.added.length} added, -${blast.cycleDelta.resolved.length} resolved, ${blast.cycleDelta.persisting.length} persisting`,
      );
    } else {
      lines.push('  Cycle Delta: unavailable (no resolvable base snapshot)');
    }
    if (blast.busFactorAlerts.length > 0) {
      lines.push(
        `  Bus-Factor Alerts: ${blast.busFactorAlerts.map((b) => b.path).join(', ')}`,
      );
    }
  }

  if (artifacts.svgPath) lines.push(p.green(`SVG written to ${artifacts.svgPath}`));
  if (artifacts.jsonPath) lines.push(p.green(`JSON written to ${artifacts.jsonPath}`));
  if (artifacts.mermaidPath) lines.push(p.green(`Mermaid written to ${artifacts.mermaidPath}`));
  if (artifacts.badgePath) lines.push(p.green(`Badge JSON written to ${artifacts.badgePath}`));
  if (artifacts.sarifPath) lines.push(p.green(`SARIF written to ${artifacts.sarifPath}`));
  if (artifacts.htmlPath) lines.push(p.green(`HTML report written to ${artifacts.htmlPath}`));
  if (artifacts.graphifyPath) {
    lines.push(p.green(`Graphify graph.json written to ${artifacts.graphifyPath}`));
  }

  return lines.join('\n');
}

function writeFileEnsuringDir(filePath: string, content: string, label = 'output file'): void {
  assertSafeOutputPath(filePath, label);
  const absTarget = path.resolve(filePath);
  const dir = path.dirname(absTarget);
  if (dir && dir !== '.') {
    fs.mkdirSync(dir, { recursive: true });
  }
  // Re-verify post-mkdir (guards against TOCTOU symlink/junction races)
  assertSafeOutputPath(absTarget, label);
  if (isSymbolicLinkOrJunction(dir) || isSymbolicLinkOrJunction(absTarget)) {
    throw new RestrictedPathError(
      `Refusing to write ${label} through symlink or junction: ${filePath}`,
      'symlink_or_junction',
      absTarget,
    );
  }
  if (fs.existsSync(absTarget) && fs.lstatSync(absTarget).isDirectory()) {
    throw new RestrictedPathError(
      `Refusing to overwrite directory as ${label}: ${filePath}`,
      'target_is_directory',
      absTarget,
    );
  }

  const tmpName = `.${path.basename(absTarget)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    if (isSymbolicLinkOrJunction(absTarget)) {
      throw new RestrictedPathError(
        `Refusing to replace symlink or junction as ${label}: ${filePath}`,
        'symlink_or_junction',
        absTarget,
      );
    }
    fs.renameSync(tmpPath, absTarget);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort cleanup
    }
    throw err;
  }
}

export function runCli(argv: string[] = process.argv.slice(2), io: CliIo = {}): number {
  const cwd = io.cwd ?? process.cwd();
  const stdout = io.stdout ?? ((msg: string) => console.log(msg));
  const stderr = io.stderr ?? ((msg: string) => console.error(msg));

  if (argv[0] === 'mcp') {
    let mcpOpts: McpCliOptions;
    try {
      mcpOpts = parseMcpCliArgs(argv.slice(1));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      stderr(`Error: ${msg}`);
      return 2;
    }
    if (mcpOpts.help) {
      stdout(getMcpHelpText());
      return 0;
    }
    startStdioMcpServer({
      cwd,
      serverVersion: readPackageVersion(),
      maxFrameBytes: mcpOpts.maxFrameBytes,
    });
    return 0;
  }

  let opts: CliOptions;
  try {
    opts = parseCliArgs(argv, cwd);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderr(`Error: ${msg}`);
    return 2;
  }

  if (opts.help) {
    stdout(getHelpText());
    return 0;
  }

  if (opts.version) {
    stdout(`repoxray v${readPackageVersion()}`);
    return 0;
  }

  const targetDir = path.resolve(cwd, opts.targetPath);
  const targetClaude = checkClaudePath(targetDir);
  if (targetClaude.blocked) {
    stderr(
      `Error: Refusing to scan restricted Claude path (${targetClaude.reason}): ${opts.targetPath}`,
    );
    return 2;
  }
  const targetRedzone = checkRedzonePath(targetDir);
  if (targetRedzone.blocked) {
    stderr(
      `Error: Refusing to scan restricted redzone path (${targetRedzone.reason}): ${opts.targetPath}`,
    );
    return 2;
  }
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    stderr(`Error: Target path is not an existing directory: ${opts.targetPath}`);
    return 2;
  }

  // Load files either from explicit `--head <ref>` snapshot or local working tree
  let inputFiles: FileInput[];
  let scanTruncated = false;
  if (opts.headExplicit) {
    const headSnap = readRepoFilesAtRef(targetDir, opts.head, opts.maxFiles, {
      includeIgnored: opts.includeIgnored,
      extraIgnore: opts.extraIgnore,
    });
    if (!headSnap.ok) {
      stderr(
        `Error reading repository at --head '${opts.head}': ${headSnap.reason ?? 'unresolvable git ref'}`,
      );
      return 2;
    }
    inputFiles = headSnap.files;
    scanTruncated = headSnap.truncated;
  } else {
    try {
      const walkRes = walkRepoFiles(targetDir, {
        maxFiles: opts.maxFiles,
        includeIgnored: opts.includeIgnored,
        extraIgnore: opts.extraIgnore,
      });
      inputFiles = walkRes.files;
      scanTruncated = walkRes.truncated;
    } catch (err) {
      stderr(`Error scanning files: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
  }

  // Strictly validate explicit `--config` or root `.repoxray.json` so malformed config NEVER silently disables rules!
  let parsedCfg: RepoXrayConfig | undefined;
  try {
    if (opts.configPath) {
      const absCfg = path.resolve(cwd, opts.configPath);
      const cfgClaude = checkClaudePath(absCfg);
      if (cfgClaude.blocked) {
        stderr(
          `Error: Refusing to read --config from restricted Claude path (${cfgClaude.reason}): ${opts.configPath}`,
        );
        return 2;
      }
      const cfgRedzone = checkRedzonePath(absCfg);
      if (cfgRedzone.blocked) {
        stderr(
          `Error: Refusing to read --config from restricted redzone path (${cfgRedzone.reason}): ${opts.configPath}`,
        );
        return 2;
      }
      if (isSymbolicLinkOrJunction(absCfg)) {
        stderr(
          `Error: Refusing to read --config through symlink or junction: ${opts.configPath}`,
        );
        return 2;
      }
      if (!fs.existsSync(absCfg) || !fs.lstatSync(absCfg).isFile()) {
        stderr(`Error: Config file not found: ${opts.configPath}`);
        return 2;
      }
      parsedCfg = parseRepoXrayConfigStrict(fs.readFileSync(absCfg, 'utf8'), opts.configPath);
    } else {
      const snapshotCfg = inputFiles.find((f) => f.path.toLowerCase() === '.repoxray.json');
      if (snapshotCfg) {
        parsedCfg = parseRepoXrayConfigStrict(snapshotCfg.content, snapshotCfg.path);
      } else if (!opts.headExplicit) {
        const diskCfg = path.join(targetDir, '.repoxray.json');
        let diskCfgStat: fs.Stats | null = null;
        try {
          diskCfgStat = fs.lstatSync(diskCfg);
        } catch {
          diskCfgStat = null;
        }
        if (diskCfgStat !== null) {
          const diskClaude = checkClaudePath(diskCfg);
          if (diskClaude.blocked) {
            throw new RestrictedPathError(
              `Refusing to read .repoxray.json from restricted Claude path (${diskClaude.reason})`,
              diskClaude.reason,
              diskCfg,
            );
          }
          const diskRedzone = checkRedzonePath(diskCfg);
          if (diskRedzone.blocked) {
            throw new RestrictedPathError(
              `Refusing to read .repoxray.json from restricted redzone path (${diskRedzone.reason})`,
              diskRedzone.reason,
              diskCfg,
            );
          }
          // Never penetrate symlinks or NTFS junctions on disk config fallback
          if (!diskCfgStat.isSymbolicLink() && !isSymbolicLinkOrJunction(diskCfg) && diskCfgStat.isFile()) {
            parsedCfg = parseRepoXrayConfigStrict(fs.readFileSync(diskCfg, 'utf8'), '.repoxray.json');
          }
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderr(`Error: ${msg}`);
    return 2;
  }

  const gitRes = readGitHistory(targetDir, opts.maxCommits, opts.headExplicit ? opts.head : 'HEAD');
  const repoName = detectRepoName(targetDir);

  const analysisOpts = {
    repoName,
    truncated: scanTruncated,
    ...(parsedCfg ? { config: parsedCfg } : {}),
    ...(opts.includeTests !== undefined ? { includeTests: opts.includeTests } : {}),
    ...(opts.includeTypeCycles ? { includeTypeCycles: true } : {}),
    ...(opts.exclude.length > 0 ? { exclude: opts.exclude } : {}),
  };

  let report: RepoXrayReport;
  try {
    report = analyzeRepository(inputFiles, gitRes.commits, analysisOpts);
  } catch (err) {
    if (err instanceof RepoXrayConfigError) {
      stderr(`Error: ${err.message}`);
      return 2;
    }
    stderr(`Error analyzing repository: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  report.hotspots.historyStatus = gitRes.historyStatus;

  let blast: BlastRadiusReport | undefined;
  if (opts.blastRadius) {
    const effectiveBase = opts.base ?? (opts.changed === undefined ? 'HEAD~1' : undefined);
    let changedFiles: string[] = [];

    if (opts.changed !== undefined) {
      changedFiles = opts.changed;
    } else if (effectiveBase !== undefined) {
      const diffRes = getChangedFiles(targetDir, effectiveBase, opts.head);
      if (diffRes.ok) {
        changedFiles = diffRes.files;
      } else if (opts.failOnRisk !== undefined) {
        stderr(
          `Error: Cannot evaluate --fail-on-risk: ${diffRes.reason ?? 'unable to compute git diff'}. Supply --changed or a resolvable --base ref.`,
        );
        return 2;
      } else if (!opts.quiet) {
        stderr(
          `Warning: ${diffRes.reason ?? 'Unable to compute git diff'}; treating changed files as empty.`,
        );
      }
    } else if (opts.failOnRisk !== undefined) {
      stderr('Error: --fail-on-risk requires --changed or a resolvable --base git ref.');
      return 2;
    }

    let baseReport: RepoXrayReport | undefined;
    if (effectiveBase !== undefined && isResolvableRef(targetDir, effectiveBase)) {
      const snap = readRepoFilesAtRef(targetDir, effectiveBase, opts.maxFiles, {
        includeIgnored: opts.includeIgnored,
        extraIgnore: opts.extraIgnore,
      });
      if (snap.ok) {
        try {
          baseReport = analyzeRepository(snap.files, [], {
            ...analysisOpts,
            config: parsedCfg,
            truncated: snap.truncated,
          });
        } catch {
          // Ignore invalid historical .repoxray.json on base snapshot
          baseReport = analyzeRepository(
            snap.files.filter((f) => f.path.toLowerCase() !== '.repoxray.json'),
            [],
            { ...analysisOpts, config: undefined, truncated: snap.truncated },
          );
        }
      }
    }

    blast = computeBlastRadius(report, changedFiles, baseReport);
  }

  const writtenArtifacts: WrittenArtifacts = {};
  let cachedSvg: string | null = null;
  const getSvg = (): string => {
    if (cachedSvg === null) {
      cachedSvg = renderArchitectureSvg(report, {
        theme: opts.theme,
        title: repoName,
        detail: opts.detail,
        highlightPaths: blast ? blast.changedFiles : undefined,
      });
    }
    return cachedSvg;
  };

  try {
    if (opts.svg !== null) {
      const svgOutPath = path.resolve(cwd, opts.svg);
      writeFileEnsuringDir(svgOutPath, getSvg());
      writtenArtifacts.svgPath = opts.svg;
    }

    if (opts.json !== null) {
      const jsonPayload = blast ? { ...report, blastRadius: blast } : report;
      const serialized = JSON.stringify(jsonPayload, null, 2);
      if (opts.json === '-') {
        stdout(serialized);
      } else {
        const jsonOutPath = path.resolve(cwd, opts.json);
        writeFileEnsuringDir(jsonOutPath, serialized + '\n');
        writtenArtifacts.jsonPath = opts.json;
      }
    }

    if (opts.mermaid !== null) {
      const mmd = exportMermaidDiagram(report, { detail: opts.detail });
      if (opts.mermaid === '-') {
        stdout(mmd.trimEnd());
      } else {
        const mmdOutPath = path.resolve(cwd, opts.mermaid);
        writeFileEnsuringDir(mmdOutPath, mmd);
        writtenArtifacts.mermaidPath = opts.mermaid;
      }
    }

    if (opts.badge !== null) {
      const badgeOutPath = path.resolve(cwd, opts.badge);
      const badgeJson = JSON.stringify(exportShieldsBadgeJson(report), null, 2) + '\n';
      writeFileEnsuringDir(badgeOutPath, badgeJson);
      writtenArtifacts.badgePath = opts.badge;
    }

    if (opts.sarif !== null) {
      const sarifOutPath = path.resolve(cwd, opts.sarif);
      const sarifJson =
        JSON.stringify(exportSarifReport(report, readPackageVersion()), null, 2) + '\n';
      writeFileEnsuringDir(sarifOutPath, sarifJson);
      writtenArtifacts.sarifPath = opts.sarif;
    }

    if (opts.html !== null) {
      const htmlOutPath = path.resolve(cwd, opts.html);
      const htmlContent = exportStandaloneHtml(report, getSvg());
      writeFileEnsuringDir(htmlOutPath, htmlContent, '--html');
      writtenArtifacts.htmlPath = opts.html;
    }

    if (opts.exportGraphify !== null) {
      const graphifyPayload = exportGraphifyJson(report, {
        generatorVersion: readPackageVersion(),
      });
      const serialized = JSON.stringify(graphifyPayload, null, 2);
      if (opts.exportGraphify === '-') {
        stdout(serialized);
      } else {
        const graphifyOutPath = path.resolve(cwd, opts.exportGraphify);
        writeFileEnsuringDir(graphifyOutPath, serialized + '\n', '--export-graphify');
        writtenArtifacts.graphifyPath = opts.exportGraphify;
      }
    }
  } catch (err) {
    stderr(`Error writing output: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  const writingStdoutPayload =
    opts.json === '-' || opts.mermaid === '-' || opts.exportGraphify === '-';
  if (!opts.quiet && !writingStdoutPayload) {
    stdout(formatTerminalSummary(report, blast, writtenArtifacts, io.color));
  }

  // Evaluate policy gates
  if (opts.failOnCycles) {
    const hasFailingCycles = blast
      ? blast.cycleDelta !== null
        ? blast.cycleDelta.added.length > 0
        : report.cycles.length > 0
      : report.cycles.length > 0;
    if (hasFailingCycles) {
      return 1;
    }
  }

  if (opts.failOnRisk !== undefined && blast && blast.riskScore >= opts.failOnRisk) {
    return 1;
  }

  const shouldFailOnRules = opts.failOnRules || Boolean(parsedCfg?.failOnRuleViolation);
  if (
    shouldFailOnRules &&
    report.ruleViolations.some((v) => v.severity === 'error')
  ) {
    return 1;
  }

  return 0;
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
  const code = runCli();
  if (code !== 0) {
    process.exitCode = code;
  }
}
