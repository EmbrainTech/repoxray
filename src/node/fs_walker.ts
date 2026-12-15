import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileInput } from '../core/types.js';

export const MAX_FILE_BYTES = 1024 * 1024; // 1 MB
export const DEFAULT_MAX_FILES = 15000;

export const DEFAULT_IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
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
  '.turbo',
  '.cache',
]);

export const SUPPORTED_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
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
  '.pyw',
  '.rs',
  '.go',
]);

export const SUPPORTED_CONFIG_FILENAMES: ReadonlySet<string> = new Set([
  'tsconfig.json',
  'package.json',
  'go.mod',
  'go.work',
  'Cargo.toml',
  'pyproject.toml',
  '.repoxray.json',
]);

export function isSupportedSourceFile(posixPath: string): boolean {
  const base = posixBasename(posixPath);
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0) return false;
  const ext = base.slice(dotIdx).toLowerCase();
  return SUPPORTED_SOURCE_EXTENSIONS.has(ext);
}

export function isSupportedConfigFile(posixPath: string): boolean {
  const base = posixBasename(posixPath);
  if (SUPPORTED_CONFIG_FILENAMES.has(base)) return true;
  if (base.startsWith('tsconfig.') && base.endsWith('.json')) return true;
  return false;
}

export function isSupportedRepoFile(posixPath: string): boolean {
  return isSupportedSourceFile(posixPath) || isSupportedConfigFile(posixPath);
}

export function isDefaultIgnoredDirName(name: string): boolean {
  return DEFAULT_IGNORED_DIRS.has(name);
}

export function toPosixRelative(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return normalized;
}

function posixBasename(p: string): string {
  const idx = p.lastIndexOf('/');
  return idx >= 0 ? p.slice(idx + 1) : p;
}

function compareCodepoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

interface GitignoreRule {
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  baseDir: string;
  regex: RegExp;
  dirDescendantRegex: RegExp | null;
}

function globPatternToRegexSource(pattern: string): string {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i++;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i++;
      continue;
    }
    if (ch === '[') {
      const closeIdx = pattern.indexOf(']', i + 1);
      if (closeIdx > i + 1) {
        let cls = pattern.slice(i + 1, closeIdx);
        if (cls.startsWith('!')) {
          cls = '^' + cls.slice(1);
        }
        out += `[${cls}]`;
        i = closeIdx + 1;
        continue;
      }
    }
    if ('\\^$.|+(){}'.includes(ch)) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
    i++;
  }
  return out;
}

export function parseGitignore(content: string, baseDir = ''): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  const lines = content.split(/\r?\n/);

  for (let raw of lines) {
    // Strip unescaped trailing spaces
    while (raw.endsWith(' ') && !raw.endsWith('\\ ')) {
      raw = raw.slice(0, -1);
    }
    if (!raw || raw.startsWith('#')) continue;

    let negated = false;
    if (raw.startsWith('!')) {
      negated = true;
      raw = raw.slice(1);
    } else if (raw.startsWith('\\#') || raw.startsWith('\\!')) {
      raw = raw.slice(1);
    }

    raw = raw.replace(/\\ /g, ' ');
    if (!raw) continue;

    let dirOnly = false;
    if (raw.endsWith('/')) {
      dirOnly = true;
      raw = raw.slice(0, -1);
    }
    if (!raw) continue;

    let anchored = false;
    if (raw.startsWith('/')) {
      anchored = true;
      raw = raw.slice(1);
    } else if (raw.includes('/')) {
      anchored = true;
    }

    if (!raw) continue;

    const body = globPatternToRegexSource(raw);
    const regex = anchored
      ? new RegExp(`^${body}(?:/.*)?$`)
      : new RegExp(`(?:^|/)${body}(?:/.*)?$`);
    const dirDescendantRegex = dirOnly
      ? anchored
        ? new RegExp(`^${body}/.*$`)
        : new RegExp(`(?:^|/)${body}/.*$`)
      : null;

    rules.push({
      negated,
      dirOnly,
      anchored,
      baseDir: toPosixRelative(baseDir),
      regex,
      dirDescendantRegex,
    });
  }

  return rules;
}

export class GitignoreMatcher {
  private readonly rules: GitignoreRule[] = [];

  constructor(initialContent = '') {
    if (initialContent) {
      this.addRules(initialContent, '');
    }
  }

  addRules(content: string, baseDir = ''): void {
    const parsed = parseGitignore(content, baseDir);
    this.rules.push(...parsed);
  }

  clone(): GitignoreMatcher {
    const copy = new GitignoreMatcher();
    copy.rules.push(...this.rules);
    return copy;
  }

  isIgnored(posixRelPath: string, isDir: boolean): boolean {
    const clean = toPosixRelative(posixRelPath);
    if (!clean) return false;

    let ignored = false;
    for (const rule of this.rules) {
      const sub = rule.baseDir
        ? clean.startsWith(rule.baseDir + '/')
          ? clean.slice(rule.baseDir.length + 1)
          : null
        : clean;
      if (sub === null) continue;

      if (rule.dirOnly && !isDir) {
        if (rule.dirDescendantRegex && rule.dirDescendantRegex.test(sub)) {
          ignored = !rule.negated;
        }
        continue;
      }

      if (rule.regex.test(sub)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  }
}

export interface WalkRepoOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  respectGitignore?: boolean;
}

export interface WalkRepoResult {
  files: FileInput[];
  truncated: boolean;
  totalSourceDiscovered: number;
  skippedTooLarge: number;
  skippedBinary: number;
}

export function walkRepoFiles(rootDir: string, options: WalkRepoOptions = {}): WalkRepoResult {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot)) {
    throw new Error(`Path does not exist: ${rootDir}`);
  }
  const rootStat = fs.statSync(absRoot);
  if (!rootStat.isDirectory()) {
    throw new Error(`Path is not a directory: ${rootDir}`);
  }

  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const respectGitignore = options.respectGitignore ?? true;

  const sourceFiles: FileInput[] = [];
  const configFiles: FileInput[] = [];
  let truncated = false;
  let totalSourceDiscovered = 0;
  let skippedTooLarge = 0;
  let skippedBinary = 0;

  const rootMatcher = new GitignoreMatcher();

  const walkDir = (absDir: string, relDir: string, matcher: GitignoreMatcher): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => compareCodepoint(a.name, b.name));

    let currentMatcher = matcher;
    if (respectGitignore) {
      const hasGitignore = entries.some((e) => e.isFile() && e.name === '.gitignore');
      if (hasGitignore) {
        try {
          const giPath = path.join(absDir, '.gitignore');
          const giContent = fs.readFileSync(giPath, 'utf8');
          currentMatcher = matcher.clone();
          currentMatcher.addRules(giContent, relDir);
        } catch {
          // Ignore unreadable .gitignore
        }
      }
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;

      const relPosix = relDir ? `${relDir}/${entry.name}` : entry.name;
      const absEntry = path.join(absDir, entry.name);

      if (entry.isDirectory()) {
        if (isDefaultIgnoredDirName(entry.name)) continue;
        if (respectGitignore && currentMatcher.isIgnored(relPosix, true)) continue;
        walkDir(absEntry, relPosix, currentMatcher);
        continue;
      }

      if (!entry.isFile()) continue;

      const isSource = isSupportedSourceFile(relPosix);
      const isConfig = !isSource && isSupportedConfigFile(relPosix);
      if (!isSource && !isConfig) continue;

      if (respectGitignore && currentMatcher.isIgnored(relPosix, false)) continue;

      if (isSource) {
        totalSourceDiscovered++;
        if (sourceFiles.length >= maxFiles) {
          truncated = true;
          continue;
        }
      }

      let stat: fs.Stats;
      try {
        stat = fs.statSync(absEntry);
      } catch {
        continue;
      }
      if (stat.size > maxFileBytes) {
        skippedTooLarge++;
        continue;
      }

      let buf: Buffer;
      try {
        buf = fs.readFileSync(absEntry);
      } catch {
        continue;
      }
      if (isBinaryBuffer(buf)) {
        skippedBinary++;
        continue;
      }

      const fileInput: FileInput = {
        path: relPosix,
        content: buf.toString('utf8'),
        sizeBytes: stat.size,
      };

      if (isSource) {
        sourceFiles.push(fileInput);
      } else {
        configFiles.push(fileInput);
      }
    }
  };

  walkDir(absRoot, '', rootMatcher);

  const files = [...configFiles, ...sourceFiles].sort((a, b) => compareCodepoint(a.path, b.path));

  return {
    files,
    truncated,
    totalSourceDiscovered,
    skippedTooLarge,
    skippedBinary,
  };
}
