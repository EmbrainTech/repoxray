#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeRepository,
  computeBlastRadius,
  renderArchitectureSvg,
} from './core/index.js';
import type {
  BlastRadiusReport,
  RepoXrayReport,
  SvgThemeMode,
} from './core/types.js';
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
} from './node/index.js';

export interface CliOptions {
  targetPath: string;
  svg: string | null;
  json: string | null;
  blastRadius: boolean;
  base: string | undefined;
  head: string;
  changed: string[] | undefined;
  theme: SvgThemeMode;
  out: string | undefined;
  maxFiles: number;
  maxCommits: number;
  failOnCycles: boolean;
  failOnRisk: number | undefined;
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

export function parseCliArgs(argv: string[], cwd = process.cwd()): CliOptions {
  const opts: CliOptions = {
    targetPath: '.',
    svg: null,
    json: null,
    blastRadius: false,
    base: undefined,
    head: 'HEAD',
    changed: undefined,
    theme: 'auto',
    out: undefined,
    maxFiles: DEFAULT_MAX_FILES,
    maxCommits: DEFAULT_MAX_COMMITS,
    failOnCycles: false,
    failOnRisk: undefined,
    quiet: false,
    help: false,
    version: false,
  };

  let positionalSet = false;

  const takeMandatoryValue = (flag: string, inlineVal: string | undefined, idx: number): { val: string; step: number } => {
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

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      switch (flag) {
        case '--svg': {
          if (inlineVal !== undefined) {
            if (!inlineVal) throw new CliUsageError('Missing filename for --svg=');
            opts.svg = inlineVal;
          } else {
            const next = argv[i + 1];
            if (
              next !== undefined &&
              !next.startsWith('-') &&
              !isExistingDirectory(next, cwd)
            ) {
              opts.svg = next;
              i++;
            } else {
              opts.svg = 'repoxray.svg';
            }
          }
          break;
        }
        case '--json': {
          if (inlineVal !== undefined) {
            if (!inlineVal) throw new CliUsageError('Missing filename for --json=');
            opts.json = inlineVal;
          } else {
            const next = argv[i + 1];
            if (
              next !== undefined &&
              (next === '-' || (!next.startsWith('-') && !isExistingDirectory(next, cwd)))
            ) {
              opts.json = next;
              i++;
            } else {
              opts.json = 'repoxray.json';
            }
          }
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
        case '--theme': {
          const { val, step } = takeMandatoryValue('--theme', inlineVal, i);
          opts.theme = parseTheme(val);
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

    if (outLooksLikeDir) {
      if (opts.svg !== null) {
        opts.svg = path.join(opts.out, opts.svg);
      }
      if (opts.json !== null && opts.json !== '-') {
        opts.json = path.join(opts.out, opts.json);
      }
    } else {
      if (opts.svg !== null && opts.json === null) {
        opts.svg = opts.out;
      } else if (opts.json !== null && opts.svg === null) {
        opts.json = opts.out;
      } else if (opts.svg === null && opts.json === null) {
        if (opts.out.toLowerCase().endsWith('.svg')) {
          opts.svg = opts.out;
        } else if (opts.out.toLowerCase().endsWith('.json')) {
          opts.json = opts.out;
        } else {
          throw new CliUsageError(
            '--out file path must end with .svg or .json when neither --svg nor --json is specified'
          );
        }
      } else {
        // Both --svg and --json with non-dir --out: treat --out as directory
        opts.svg = path.join(opts.out, opts.svg!);
        if (opts.json !== '-') {
          opts.json = path.join(opts.out, opts.json!);
        }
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
    '',
    'Options:',
    '  --svg [file]             Write adaptive Light/Dark README SVG card (default: repoxray.svg)',
    '  --json [file]            Write full JSON report (default: repoxray.json, or - for stdout)',
    '  --blast-radius           Compute PR/diff blast-radius & cycle delta',
    '  --base <ref>             Base git ref for blast-radius diff (default: HEAD~1)',
    '  --head <ref>             Head git ref for blast-radius diff (default: HEAD)',
    '  --changed <csv>          Explicit comma-separated changed file paths',
    '  --theme <auto|light|dark> SVG color theme mode (default: auto)',
    '  --out <path>             Output file path or directory',
    '  --max-files <n>          Maximum source files to scan (default: 15000)',
    '  --max-commits <n>        Maximum git commits to inspect (default: 500)',
    '  --fail-on-cycles         Exit 1 if cycles exist (or new cycles added in --blast-radius)',
    '  --fail-on-risk <n>       Exit 1 if blast-radius riskScore >= n',
    '  -q, --quiet              Suppress terminal summary',
    '  -h, --help               Show this help message',
    '  -v, --version            Show version',
  ].join('\n');
}

function readPackageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(here, '..', 'package.json');
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? '1.0.0';
  } catch {
    return '1.0.0';
  }
}

export function formatTerminalSummary(
  report: RepoXrayReport,
  blast?: BlastRadiusReport,
  artifacts: { svgPath?: string; jsonPath?: string } = {}
): string {
  const lines: string[] = [];
  const s = report.summary;

  lines.push(`RepoXray: ${report.repoName}`);
  lines.push(
    `Files: ${s.totalFiles} | Code Lines: ${s.totalCodeLines} (LOC: ${s.totalLoc}) | Internal Edges: ${s.totalInternalEdges} | External Pkgs: ${s.totalExternalPackages}`
  );
  lines.push(
    `Cycles: ${s.cycleCount} (${s.filesInCycles} files) | Avg Complexity: ${s.avgComplexity.toFixed(2)} | Git History: ${report.hotspots.historyStatus} (${report.hotspots.totalCommitsAnalyzed} commits)`
  );

  const langParts = Object.entries(s.languages)
    .filter(([, count]) => count > 0)
    .map(([lang, count]) => `${lang}:${count}`);
  if (langParts.length > 0) {
    lines.push(`Languages: ${langParts.join(', ')}`);
  }

  if (report.truncated) {
    lines.push('Warning: Repository file scan was truncated at max-files limit.');
  }

  if (report.cycles.length > 0) {
    lines.push('');
    lines.push('Dependency Cycles:');
    for (const cycle of report.cycles.slice(0, 10)) {
      lines.push(`  - [${cycle.id}] ${cycle.nodes.join(' <-> ')}`);
    }
    if (report.cycles.length > 10) {
      lines.push(`  ... and ${report.cycles.length - 10} more cycle(s)`);
    }
  }

  if (report.hotspots.hotspots.length > 0) {
    lines.push('');
    lines.push('Top Hotspots:');
    for (const hs of report.hotspots.hotspots.slice(0, 5)) {
      const bus = hs.busFactorRisk ? ` [BUS-FACTOR ${Math.round(hs.topAuthorShare * 100)}%]` : '';
      lines.push(
        `  - ${hs.path} (score ${hs.hotspotScore.toFixed(1)}, ${hs.commits} commits, churn ${hs.churn})${bus}`
      );
    }
  }

  if (blast) {
    lines.push('');
    lines.push(`Blast Radius: ${blast.riskTier} (${blast.riskScore}/100)`);
    lines.push(
      `  Changed: ${blast.changedFiles.length} | Direct Dependents: ${blast.directDependents.length} | Transitive: ${blast.transitiveDependents.length} | Total Impacted: ${blast.totalImpactedCount} (${blast.impactedRatioPercent}%)`
    );
    if (blast.cycleDelta) {
      lines.push(
        `  Cycle Delta: +${blast.cycleDelta.added.length} added, -${blast.cycleDelta.resolved.length} resolved, ${blast.cycleDelta.persisting.length} persisting`
      );
    } else {
      lines.push('  Cycle Delta: unavailable (no resolvable base snapshot)');
    }
    if (blast.busFactorAlerts.length > 0) {
      lines.push(
        `  Bus-Factor Alerts: ${blast.busFactorAlerts.map((b) => b.path).join(', ')}`
      );
    }
  }

  if (artifacts.svgPath) {
    lines.push(`SVG written to ${artifacts.svgPath}`);
  }
  if (artifacts.jsonPath) {
    lines.push(`JSON written to ${artifacts.jsonPath}`);
  }

  return lines.join('\n');
}

function writeFileEnsuringDir(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (dir && dir !== '.') {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, content, 'utf8');
}

export function runCli(argv: string[] = process.argv.slice(2), io: CliIo = {}): number {
  const cwd = io.cwd ?? process.cwd();
  const stdout = io.stdout ?? ((msg: string) => console.log(msg));
  const stderr = io.stderr ?? ((msg: string) => console.error(msg));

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
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    stderr(`Error: Target path is not an existing directory: ${opts.targetPath}`);
    return 2;
  }

  let walkRes;
  try {
    walkRes = walkRepoFiles(targetDir, { maxFiles: opts.maxFiles });
  } catch (err) {
    stderr(`Error scanning files: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  const gitRes = readGitHistory(targetDir, opts.maxCommits);
  const repoName = detectRepoName(targetDir);

  const report = analyzeRepository(walkRes.files, gitRes.commits, {
    repoName,
    truncated: walkRes.truncated,
  });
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
      } else if (!opts.quiet) {
        stderr(`Warning: ${diffRes.reason ?? 'Unable to compute git diff'}; treating changed files as empty.`);
      }
    }

    let baseReport: RepoXrayReport | undefined;
    if (effectiveBase !== undefined && isResolvableRef(targetDir, effectiveBase)) {
      const snap = readRepoFilesAtRef(targetDir, effectiveBase, opts.maxFiles);
      if (snap.ok) {
        baseReport = analyzeRepository(snap.files, [], {
          repoName,
          truncated: snap.truncated,
        });
      }
    }

    blast = computeBlastRadius(report, changedFiles, baseReport);
  }

  const writtenArtifacts: { svgPath?: string; jsonPath?: string } = {};

  try {
    if (opts.svg !== null) {
      const svgOutPath = path.resolve(cwd, opts.svg);
      const svgContent = renderArchitectureSvg(report, {
        theme: opts.theme,
        title: repoName,
        highlightPaths: blast ? blast.changedFiles : undefined,
      });
      writeFileEnsuringDir(svgOutPath, svgContent);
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
  } catch (err) {
    stderr(`Error writing output: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  if (!opts.quiet && opts.json !== '-') {
    stdout(formatTerminalSummary(report, blast, writtenArtifacts));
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
