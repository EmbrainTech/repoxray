import type { FileInput } from './types.js';
import {
  ancestorDirsPosix,
  dirnamePosix,
  joinPosix,
  normalizeRepoPath,
} from './path_posix.js';

export interface TsConfigData {
  dir: string;
  filePath: string;
  extendsTargets: string[];
  baseUrl?: string;
  paths: Record<string, string[]>;
}

export interface GoModReplace {
  oldPath: string;
  newPath: string;
  isLocalPath: boolean;
}

export interface GoModData {
  dir: string;
  modulePath: string;
  replaces: GoModReplace[];
}

export interface CargoTomlData {
  dir: string;
  packageName?: string;
  libPath?: string;
  workspaceMembers: string[];
}

export interface PyprojectData {
  dir: string;
  packageName?: string;
  srcLayout: boolean;
  whereDirs: string[];
}

export interface PackageJsonData {
  dir: string;
  name?: string;
  entryCandidates: string[];
}

export interface ConfigIndex {
  tsConfigsByFile: Map<string, TsConfigData>;
  tsConfigsByDir: Map<string, TsConfigData>;
  goModsByDir: Map<string, GoModData>;
  cargoTomlsByDir: Map<string, CargoTomlData>;
  pyprojectsByDir: Map<string, PyprojectData>;
  packageJsonsByDir: Map<string, PackageJsonData>;
  workspacePackagesByName: Map<string, PackageJsonData>;
}

/**
 * Clean-room JSONC comment + trailing-comma stripper.
 */
export function stripJsonc(rawText: string): string {
  const text =
    rawText.length > 0 && rawText.charCodeAt(0) === 0xfeff
      ? rawText.slice(1)
      : rawText;
  const n = text.length;
  const noComments: string[] = [];
  let i = 0;

  while (i < n) {
    const ch = text[i];
    if (ch === '"') {
      noComments.push(ch);
      i++;
      while (i < n) {
        const sc = text[i];
        noComments.push(sc);
        if (sc === '\\' && i + 1 < n) {
          noComments.push(text[i + 1]);
          i += 2;
          continue;
        }
        if (sc === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') noComments.push('\n');
        i++;
      }
      if (i < n) i += 2;
      continue;
    }
    noComments.push(ch);
    i++;
  }

  // Strip trailing commas before `}` or `]` outside strings
  const s = noComments.join('');
  const out: string[] = [];
  let inString = false;
  for (let j = 0; j < s.length; j++) {
    const c = s[j];
    if (c === '"') {
      let backslashes = 0;
      let k = j - 1;
      while (k >= 0 && s[k] === '\\') {
        backslashes++;
        k--;
      }
      if (backslashes % 2 === 0) {
        inString = !inString;
      }
      out.push(c);
      continue;
    }
    if (!inString && c === ',') {
      let probe = j + 1;
      while (probe < s.length && (s[probe] === ' ' || s[probe] === '\t' || s[probe] === '\n' || s[probe] === '\r')) {
        probe++;
      }
      if (probe < s.length && (s[probe] === '}' || s[probe] === ']')) {
        continue;
      }
    }
    out.push(c);
  }
  return out.join('');
}

export function parseJsoncSafe(text: string): Record<string, unknown> | null {
  try {
    const stripped = stripJsonc(text);
    const parsed: unknown = JSON.parse(stripped);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseTsConfig(filePath: string, content: string): TsConfigData {
  const normPath = normalizeRepoPath(filePath);
  const rawDir = dirnamePosix(normPath);
  const dir = rawDir === '.' ? '' : rawDir;
  const obj = parseJsoncSafe(content);
  const extendsTargets: string[] = [];
  const paths: Record<string, string[]> = {};
  let baseUrl: string | undefined;

  if (obj) {
    if (typeof obj.extends === 'string') {
      extendsTargets.push(obj.extends);
    } else if (Array.isArray(obj.extends)) {
      for (const item of obj.extends) {
        if (typeof item === 'string') extendsTargets.push(item);
      }
    }

    const co = obj.compilerOptions;
    if (co && typeof co === 'object' && !Array.isArray(co)) {
      const coRec = co as Record<string, unknown>;
      if (typeof coRec.baseUrl === 'string') {
        baseUrl = coRec.baseUrl;
      }
      if (coRec.paths && typeof coRec.paths === 'object' && !Array.isArray(coRec.paths)) {
        for (const [k, v] of Object.entries(coRec.paths as Record<string, unknown>)) {
          if (Array.isArray(v)) {
            const arr = v.filter((x): x is string => typeof x === 'string');
            if (arr.length > 0) {
              paths[k] = arr;
            }
          }
        }
      }
    }
  }

  return {
    dir,
    filePath: normPath,
    extendsTargets,
    baseUrl,
    paths,
  };
}

export function resolveEffectiveTsConfig(
  tsConfig: TsConfigData,
  tsConfigsByFile: Map<string, TsConfigData>,
  visited: Set<string> = new Set(),
): { baseDir: string; baseUrlDir?: string; paths: Record<string, string[]> } {
  if (visited.has(tsConfig.filePath)) {
    return { baseDir: tsConfig.dir, paths: {} };
  }
  visited.add(tsConfig.filePath);

  let mergedBaseUrlDir: string | undefined;
  const mergedPaths: Record<string, string[]> = {};

  for (const ext of tsConfig.extendsTargets) {
    // External package extends (e.g. "@tsconfig/node22/tsconfig.json") are gracefully ignored if absent
    if (!ext.startsWith('.') && !ext.startsWith('/')) {
      const candidate = normalizeRepoPath(ext.endsWith('.json') ? ext : `${ext}.json`);
      const found = tsConfigsByFile.get(candidate);
      if (!found) continue;
      const parentEff = resolveEffectiveTsConfig(found, tsConfigsByFile, visited);
      if (parentEff.baseUrlDir !== undefined) mergedBaseUrlDir = parentEff.baseUrlDir;
      for (const [k, targets] of Object.entries(parentEff.paths)) {
        mergedPaths[k] = targets;
      }
      continue;
    }

    const joined = normalizeRepoPath(joinPosix(tsConfig.dir || '.', ext));
    const candidates = joined.endsWith('.json')
      ? [joined]
      : [joined, `${joined}.json`, joinPosix(joined, 'tsconfig.json')];
    let found: TsConfigData | undefined;
    for (const c of candidates) {
      found = tsConfigsByFile.get(normalizeRepoPath(c));
      if (found) break;
    }
    if (!found) continue;
    const parentEff = resolveEffectiveTsConfig(found, tsConfigsByFile, visited);
    if (parentEff.baseUrlDir !== undefined) mergedBaseUrlDir = parentEff.baseUrlDir;
    for (const [k, targets] of Object.entries(parentEff.paths)) {
      mergedPaths[k] = targets;
    }
  }

  if (tsConfig.baseUrl !== undefined) {
    const baseJoined = normalizeRepoPath(joinPosix(tsConfig.dir || '.', tsConfig.baseUrl));
    mergedBaseUrlDir = baseJoined;
  }

  const pathsBase = mergedBaseUrlDir ?? tsConfig.dir;
  for (const [pattern, rawTargets] of Object.entries(tsConfig.paths)) {
    mergedPaths[pattern] = rawTargets.map((t) =>
      normalizeRepoPath(joinPosix(pathsBase || '.', t)),
    );
  }

  return {
    baseDir: tsConfig.dir,
    baseUrlDir: mergedBaseUrlDir,
    paths: mergedPaths,
  };
}

export function parseGoMod(filePath: string, content: string): GoModData {
  const norm = normalizeRepoPath(filePath);
  const rawDir = dirnamePosix(norm);
  const dir = rawDir === '.' ? '' : rawDir;
  let modulePath = '';
  const replaces: GoModReplace[] = [];

  const lines = content.split(/\r?\n/);
  let inReplaceBlock = false;

  const parseReplaceExpr = (stmt: string): void => {
    const arrowIdx = stmt.indexOf('=>');
    if (arrowIdx < 0) return;
    const leftTokens = stmt.slice(0, arrowIdx).trim().split(/\s+/);
    const rightTokens = stmt.slice(arrowIdx + 2).trim().split(/\s+/);
    if (leftTokens.length === 0 || rightTokens.length === 0) return;
    const oldPath = leftTokens[0];
    const newPath = rightTokens[0];
    if (!oldPath || !newPath) return;
    const isLocalPath =
      newPath.startsWith('./') ||
      newPath.startsWith('../') ||
      newPath.startsWith('/') ||
      (!newPath.includes('.') && !newPath.includes('@'));
    replaces.push({ oldPath, newPath, isLocalPath });
  };

  for (const rawLine of lines) {
    const commentIdx = rawLine.indexOf('//');
    const line = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (!line) continue;

    if (inReplaceBlock) {
      if (line.startsWith(')')) {
        inReplaceBlock = false;
        continue;
      }
      parseReplaceExpr(line);
      continue;
    }

    if (line.startsWith('module ')) {
      const rest = line.slice(7).trim().replace(/^["`]|["`]$/g, '');
      if (rest) modulePath = rest;
      continue;
    }

    if (line === 'replace (' || line.startsWith('replace (')) {
      inReplaceBlock = true;
      const afterParen = line.slice(line.indexOf('(') + 1).trim();
      if (afterParen && !afterParen.startsWith(')')) {
        parseReplaceExpr(afterParen);
      }
      if (line.includes(')')) {
        inReplaceBlock = false;
      }
      continue;
    }

    if (line.startsWith('replace ')) {
      parseReplaceExpr(line.slice(8).trim());
    }
  }

  return { dir, modulePath, replaces };
}

function stripTomlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function extractTomlStringValue(rhs: string): string | undefined {
  const trimmed = rhs.trim();
  const match = trimmed.match(/^["']([^"']*)["']/);
  return match ? match[1] : undefined;
}

function extractTomlStringArray(rhs: string): string[] {
  const results: string[] = [];
  const regex = /["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(rhs)) !== null) {
    results.push(m[1]);
  }
  return results;
}

export function parseCargoToml(filePath: string, content: string): CargoTomlData {
  const norm = normalizeRepoPath(filePath);
  const rawDir = dirnamePosix(norm);
  const dir = rawDir === '.' ? '' : rawDir;
  let packageName: string | undefined;
  let libPath: string | undefined;
  const workspaceMembers: string[] = [];

  let section = '';
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = stripTomlComment(lines[i]).trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim();
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let rhs = line.slice(eq + 1).trim();

    if (rhs.startsWith('[') && !rhs.includes(']')) {
      while (i + 1 < lines.length && !rhs.includes(']')) {
        i++;
        rhs += ' ' + stripTomlComment(lines[i]).trim();
      }
    }

    if (section === 'package' && key === 'name') {
      packageName = extractTomlStringValue(rhs);
    } else if (section === 'lib' && key === 'path') {
      libPath = extractTomlStringValue(rhs);
    } else if (section === 'workspace' && key === 'members') {
      workspaceMembers.push(...extractTomlStringArray(rhs));
    }
  }

  return { dir, packageName, libPath, workspaceMembers };
}

export function parsePyprojectToml(filePath: string, content: string): PyprojectData {
  const norm = normalizeRepoPath(filePath);
  const rawDir = dirnamePosix(norm);
  const dir = rawDir === '.' ? '' : rawDir;
  let packageName: string | undefined;
  let srcLayout = false;
  const whereDirs: string[] = [];

  let section = '';
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = stripTomlComment(lines[i]).trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim();
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let rhs = line.slice(eq + 1).trim();
    if (rhs.startsWith('[') && !rhs.includes(']')) {
      while (i + 1 < lines.length && !rhs.includes(']')) {
        i++;
        rhs += ' ' + stripTomlComment(lines[i]).trim();
      }
    }

    if ((section === 'project' || section === 'tool.poetry') && key === 'name') {
      packageName = extractTomlStringValue(rhs);
    } else if (key === 'where' && section.includes('setuptools')) {
      const dirs = extractTomlStringArray(rhs);
      for (const d of dirs) {
        whereDirs.push(d);
        if (d === 'src' || d === './src') srcLayout = true;
      }
    } else if (section === 'tool.setuptools.package-dir' || key === 'package-dir') {
      if (rhs.includes('"src"') || rhs.includes("'src'")) {
        srcLayout = true;
        whereDirs.push('src');
      }
    }
  }

  return { dir, packageName, srcLayout, whereDirs };
}

export function parsePackageJson(filePath: string, content: string): PackageJsonData {
  const norm = normalizeRepoPath(filePath);
  const rawDir = dirnamePosix(norm);
  const dir = rawDir === '.' ? '' : rawDir;
  const entryCandidates: string[] = [];
  let name: string | undefined;

  try {
    const obj = JSON.parse(content) as Record<string, unknown>;
    if (typeof obj.name === 'string') {
      name = obj.name;
    }
    for (const field of ['source', 'module', 'main', 'types', 'typings']) {
      const val = obj[field];
      if (typeof val === 'string' && val.length > 0) {
        entryCandidates.push(normalizeRepoPath(joinPosix(dir || '.', val)));
      }
    }
    entryCandidates.push(
      normalizeRepoPath(joinPosix(dir || '.', 'src/index.ts')),
      normalizeRepoPath(joinPosix(dir || '.', 'src/index.tsx')),
      normalizeRepoPath(joinPosix(dir || '.', 'src/index.js')),
      normalizeRepoPath(joinPosix(dir || '.', 'index.ts')),
      normalizeRepoPath(joinPosix(dir || '.', 'index.js')),
    );
  } catch {
    // Ignore malformed package.json
  }

  return { dir, name, entryCandidates };
}

export function buildConfigIndex(files: FileInput[]): ConfigIndex {
  const tsConfigsByFile = new Map<string, TsConfigData>();
  const tsConfigsByDir = new Map<string, TsConfigData>();
  const goModsByDir = new Map<string, GoModData>();
  const cargoTomlsByDir = new Map<string, CargoTomlData>();
  const pyprojectsByDir = new Map<string, PyprojectData>();
  const packageJsonsByDir = new Map<string, PackageJsonData>();
  const workspacePackagesByName = new Map<string, PackageJsonData>();

  for (const file of files) {
    const norm = normalizeRepoPath(file.path);
    const lower = norm.toLowerCase();
    const base = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;
    const content =
      file.content.length > 0 && file.content.charCodeAt(0) === 0xfeff
        ? file.content.slice(1)
        : file.content;

    if (base === 'tsconfig.json' || (base.startsWith('tsconfig.') && base.endsWith('.json'))) {
      const parsed = parseTsConfig(norm, content);
      tsConfigsByFile.set(norm, parsed);
      if (base === 'tsconfig.json' || !tsConfigsByDir.has(parsed.dir)) {
        tsConfigsByDir.set(parsed.dir, parsed);
      }
    } else if (base === 'go.mod') {
      const parsed = parseGoMod(norm, content);
      goModsByDir.set(parsed.dir, parsed);
    } else if (base === 'cargo.toml') {
      const parsed = parseCargoToml(norm, content);
      cargoTomlsByDir.set(parsed.dir, parsed);
    } else if (base === 'pyproject.toml') {
      const parsed = parsePyprojectToml(norm, content);
      pyprojectsByDir.set(parsed.dir, parsed);
    } else if (base === 'package.json') {
      const parsed = parsePackageJson(norm, content);
      packageJsonsByDir.set(parsed.dir, parsed);
      if (parsed.name) {
        workspacePackagesByName.set(parsed.name, parsed);
      }
    }
  }

  return {
    tsConfigsByFile,
    tsConfigsByDir,
    goModsByDir,
    cargoTomlsByDir,
    pyprojectsByDir,
    packageJsonsByDir,
    workspacePackagesByName,
  };
}

export function findNearestInAncestors<T>(
  filePath: string,
  byDir: Map<string, T>,
): T | undefined {
  for (const dir of ancestorDirsPosix(filePath)) {
    const found = byDir.get(dir);
    if (found) return found;
  }
  return undefined;
}
