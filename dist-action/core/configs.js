import { ancestorDirsPosix, dirnamePosix, joinPosix, normalizeRepoPath, } from './path_posix.js';
/**
 * Clean-room JSONC comment + trailing-comma stripper.
 */
export function stripJsonc(rawText) {
    const text = rawText.length > 0 && rawText.charCodeAt(0) === 0xfeff
        ? rawText.slice(1)
        : rawText;
    const n = text.length;
    const noComments = [];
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
            while (i < n && text[i] !== '\n')
                i++;
            continue;
        }
        if (ch === '/' && text[i + 1] === '*') {
            i += 2;
            while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
                if (text[i] === '\n')
                    noComments.push('\n');
                i++;
            }
            if (i < n)
                i += 2;
            continue;
        }
        noComments.push(ch);
        i++;
    }
    // Strip trailing commas before `}` or `]` outside strings
    const s = noComments.join('');
    const out = [];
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
export function parseJsoncSafe(text) {
    try {
        const stripped = stripJsonc(text);
        const parsed = JSON.parse(stripped);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
        return null;
    }
    catch {
        return null;
    }
}
export function parseTsConfig(filePath, content) {
    const normPath = normalizeRepoPath(filePath);
    const rawDir = dirnamePosix(normPath);
    const dir = rawDir === '.' ? '' : rawDir;
    const obj = parseJsoncSafe(content);
    const extendsTargets = [];
    const paths = {};
    let baseUrl;
    if (obj) {
        if (typeof obj.extends === 'string') {
            extendsTargets.push(obj.extends);
        }
        else if (Array.isArray(obj.extends)) {
            for (const item of obj.extends) {
                if (typeof item === 'string')
                    extendsTargets.push(item);
            }
        }
        const co = obj.compilerOptions;
        if (co && typeof co === 'object' && !Array.isArray(co)) {
            const coRec = co;
            if (typeof coRec.baseUrl === 'string') {
                baseUrl = coRec.baseUrl;
            }
            if (coRec.paths && typeof coRec.paths === 'object' && !Array.isArray(coRec.paths)) {
                for (const [k, v] of Object.entries(coRec.paths)) {
                    if (Array.isArray(v)) {
                        const arr = v.filter((x) => typeof x === 'string');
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
function resolveTsConfigPathExpr(rawExpr, configDir, ownerConfigDir) {
    if (rawExpr.includes('${configDir}')) {
        const replaced = rawExpr.replace(/\$\{configDir\}/g, '.');
        return normalizeRepoPath(joinPosix(ownerConfigDir || '.', replaced));
    }
    return normalizeRepoPath(joinPosix(configDir || '.', rawExpr));
}
export function resolveEffectiveTsConfig(tsConfig, tsConfigsByFile, visited = new Set(), ownerConfigDir) {
    const effectiveOwnerDir = ownerConfigDir ?? tsConfig.dir;
    if (visited.has(tsConfig.filePath)) {
        return { baseDir: tsConfig.dir, paths: {} };
    }
    visited.add(tsConfig.filePath);
    let mergedBaseUrlDir;
    const mergedPaths = {};
    for (const extRaw of tsConfig.extendsTargets) {
        const ext = extRaw.includes('${configDir}')
            ? extRaw.replace(/\$\{configDir\}/g, '.')
            : extRaw;
        const extBaseDir = extRaw.includes('${configDir}') ? effectiveOwnerDir : tsConfig.dir;
        // External package extends (e.g. "@tsconfig/node22/tsconfig.json") are gracefully ignored if absent
        if (!ext.startsWith('.') && !ext.startsWith('/')) {
            const candidate = normalizeRepoPath(ext.endsWith('.json') ? ext : `${ext}.json`);
            const found = tsConfigsByFile.get(candidate);
            if (!found)
                continue;
            const parentEff = resolveEffectiveTsConfig(found, tsConfigsByFile, visited, effectiveOwnerDir);
            if (parentEff.baseUrlDir !== undefined)
                mergedBaseUrlDir = parentEff.baseUrlDir;
            for (const [k, targets] of Object.entries(parentEff.paths)) {
                mergedPaths[k] = targets;
            }
            continue;
        }
        const joined = normalizeRepoPath(joinPosix(extBaseDir || '.', ext));
        const candidates = joined.endsWith('.json')
            ? [joined]
            : [joined, `${joined}.json`, joinPosix(joined, 'tsconfig.json')];
        let found;
        for (const c of candidates) {
            found = tsConfigsByFile.get(normalizeRepoPath(c));
            if (found)
                break;
        }
        if (!found)
            continue;
        const parentEff = resolveEffectiveTsConfig(found, tsConfigsByFile, visited, effectiveOwnerDir);
        if (parentEff.baseUrlDir !== undefined)
            mergedBaseUrlDir = parentEff.baseUrlDir;
        for (const [k, targets] of Object.entries(parentEff.paths)) {
            mergedPaths[k] = targets;
        }
    }
    if (tsConfig.baseUrl !== undefined) {
        mergedBaseUrlDir = resolveTsConfigPathExpr(tsConfig.baseUrl, tsConfig.dir, effectiveOwnerDir);
    }
    const pathsBase = mergedBaseUrlDir ?? tsConfig.dir;
    for (const [pattern, rawTargets] of Object.entries(tsConfig.paths)) {
        mergedPaths[pattern] = rawTargets.map((t) => resolveTsConfigPathExpr(t, pathsBase, effectiveOwnerDir));
    }
    return {
        baseDir: tsConfig.dir,
        baseUrlDir: mergedBaseUrlDir,
        paths: mergedPaths,
    };
}
export function parseGoMod(filePath, content) {
    const norm = normalizeRepoPath(filePath);
    const rawDir = dirnamePosix(norm);
    const dir = rawDir === '.' ? '' : rawDir;
    let modulePath = '';
    const replaces = [];
    const lines = content.split(/\r?\n/);
    let inReplaceBlock = false;
    const parseReplaceExpr = (stmt) => {
        const arrowIdx = stmt.indexOf('=>');
        if (arrowIdx < 0)
            return;
        const leftTokens = stmt.slice(0, arrowIdx).trim().split(/\s+/);
        const rightTokens = stmt.slice(arrowIdx + 2).trim().split(/\s+/);
        if (leftTokens.length === 0 || rightTokens.length === 0)
            return;
        const oldPath = leftTokens[0];
        const newPath = rightTokens[0];
        if (!oldPath || !newPath)
            return;
        const isLocalPath = newPath.startsWith('./') ||
            newPath.startsWith('../') ||
            newPath.startsWith('/') ||
            (!newPath.includes('.') && !newPath.includes('@'));
        replaces.push({ oldPath, newPath, isLocalPath });
    };
    for (const rawLine of lines) {
        const commentIdx = rawLine.indexOf('//');
        const line = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
        if (!line)
            continue;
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
            if (rest)
                modulePath = rest;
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
export function parseGoWork(filePath, content) {
    const norm = normalizeRepoPath(filePath);
    const rawDir = dirnamePosix(norm);
    const dir = rawDir === '.' ? '' : rawDir;
    const useDirs = [];
    const replaces = [];
    const lines = content.split(/\r?\n/);
    let inUseBlock = false;
    let inReplaceBlock = false;
    const addUseDir = (raw) => {
        const cleaned = raw.trim().replace(/^["`]|["`]$/g, '');
        if (!cleaned)
            return;
        useDirs.push(normalizeRepoPath(joinPosix(dir || '.', cleaned)));
    };
    const parseReplaceExpr = (stmt) => {
        const arrowIdx = stmt.indexOf('=>');
        if (arrowIdx < 0)
            return;
        const leftTokens = stmt.slice(0, arrowIdx).trim().split(/\s+/);
        const rightTokens = stmt.slice(arrowIdx + 2).trim().split(/\s+/);
        if (leftTokens.length === 0 || rightTokens.length === 0)
            return;
        const oldPath = leftTokens[0];
        const newPath = rightTokens[0];
        if (!oldPath || !newPath)
            return;
        const isLocalPath = newPath.startsWith('./') ||
            newPath.startsWith('../') ||
            newPath.startsWith('/') ||
            (!newPath.includes('.') && !newPath.includes('@'));
        replaces.push({ oldPath, newPath, isLocalPath });
    };
    for (const rawLine of lines) {
        const commentIdx = rawLine.indexOf('//');
        const line = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
        if (!line)
            continue;
        if (inUseBlock) {
            if (line.startsWith(')')) {
                inUseBlock = false;
                continue;
            }
            addUseDir(line.split(/\s+/)[0] ?? '');
            continue;
        }
        if (inReplaceBlock) {
            if (line.startsWith(')')) {
                inReplaceBlock = false;
                continue;
            }
            parseReplaceExpr(line);
            continue;
        }
        if (line === 'use (' || line.startsWith('use (')) {
            inUseBlock = true;
            const after = line.slice(line.indexOf('(') + 1).trim();
            if (after && !after.startsWith(')')) {
                addUseDir(after.replace(/\)$/, '').trim());
            }
            if (line.includes(')'))
                inUseBlock = false;
            continue;
        }
        if (line.startsWith('use ')) {
            addUseDir(line.slice(4).trim());
            continue;
        }
        if (line === 'replace (' || line.startsWith('replace (')) {
            inReplaceBlock = true;
            const after = line.slice(line.indexOf('(') + 1).trim();
            if (after && !after.startsWith(')')) {
                parseReplaceExpr(after.replace(/\)$/, '').trim());
            }
            if (line.includes(')'))
                inReplaceBlock = false;
            continue;
        }
        if (line.startsWith('replace ')) {
            parseReplaceExpr(line.slice(8).trim());
        }
    }
    return { dir, useDirs: Array.from(new Set(useDirs)), replaces };
}
function stripTomlComment(line) {
    let quote = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (ch === '\\' && quote === '"' && i + 1 < line.length) {
                i++;
                continue;
            }
            if (ch === quote)
                quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
        }
        else if (ch === '#') {
            return line.slice(0, i);
        }
    }
    return line;
}
function extractTomlStringValue(rhs) {
    const trimmed = rhs.trim();
    const match = trimmed.match(/^["']([^"']*)["']/);
    return match ? match[1] : undefined;
}
function extractTomlStringArray(rhs) {
    const results = [];
    const regex = /["']([^"']+)["']/g;
    let m;
    while ((m = regex.exec(rhs)) !== null) {
        results.push(m[1]);
    }
    return results;
}
export function parseCargoToml(filePath, content) {
    const norm = normalizeRepoPath(filePath);
    const rawDir = dirnamePosix(norm);
    const dir = rawDir === '.' ? '' : rawDir;
    let packageName;
    let libName;
    let libPath;
    const workspaceMembers = [];
    let section = '';
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = stripTomlComment(lines[i]).trim();
        if (!line)
            continue;
        if (line.startsWith('[') && line.endsWith(']')) {
            section = line.slice(1, -1).trim();
            continue;
        }
        const eq = line.indexOf('=');
        if (eq < 0)
            continue;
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
        }
        else if (section === 'lib' && key === 'name') {
            libName = extractTomlStringValue(rhs);
        }
        else if (section === 'lib' && key === 'path') {
            libPath = extractTomlStringValue(rhs);
        }
        else if (section === 'workspace' && key === 'members') {
            workspaceMembers.push(...extractTomlStringArray(rhs));
        }
    }
    return { dir, packageName, libName, libPath, workspaceMembers };
}
export function parsePyprojectToml(filePath, content) {
    const norm = normalizeRepoPath(filePath);
    const rawDir = dirnamePosix(norm);
    const dir = rawDir === '.' ? '' : rawDir;
    let packageName;
    let srcLayout = false;
    const whereDirs = [];
    let section = '';
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = stripTomlComment(lines[i]).trim();
        if (!line)
            continue;
        if (line.startsWith('[') && line.endsWith(']')) {
            section = line.slice(1, -1).trim();
            continue;
        }
        const eq = line.indexOf('=');
        if (eq < 0)
            continue;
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
        }
        else if (key === 'where' && section.includes('setuptools')) {
            const dirs = extractTomlStringArray(rhs);
            for (const d of dirs) {
                whereDirs.push(d);
                if (d === 'src' || d === './src')
                    srcLayout = true;
            }
        }
        else if (section === 'tool.setuptools.package-dir' || key === 'package-dir') {
            if (rhs.includes('"src"') || rhs.includes("'src'")) {
                srcLayout = true;
                whereDirs.push('src');
            }
        }
    }
    return { dir, packageName, srcLayout, whereDirs };
}
const EXPORT_CONDITION_ORDER = [
    'source',
    'types',
    'import',
    'module',
    'default',
    'node',
    'browser',
    'require',
    'development',
    'production',
];
function collectConditionalTargets(value, out, depth = 0) {
    if (depth > 6 || value === null || value === undefined)
        return;
    if (typeof value === 'string') {
        if (value.length > 0)
            out.push(value);
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value) {
            collectConditionalTargets(item, out, depth + 1);
        }
        return;
    }
    if (typeof value === 'object') {
        const rec = value;
        const seen = new Set();
        for (const cond of EXPORT_CONDITION_ORDER) {
            if (cond in rec) {
                seen.add(cond);
                collectConditionalTargets(rec[cond], out, depth + 1);
            }
        }
        for (const [k, v] of Object.entries(rec)) {
            if (!seen.has(k)) {
                collectConditionalTargets(v, out, depth + 1);
            }
        }
    }
}
function expandPackageTargetCandidates(pkgDir, rawTarget) {
    const results = [];
    const joined = normalizeRepoPath(joinPosix(pkgDir || '.', rawTarget));
    if (joined) {
        results.push(joined);
    }
    // Map build-output paths (`dist/...`, `lib/...`, `build/...`) to source equivalents (`src/...`)
    const stripped = rawTarget.replace(/^\.\//, '');
    for (const buildPrefix of ['dist/', 'build/', 'lib/']) {
        if (stripped.startsWith(buildPrefix)) {
            const rest = stripped.slice(buildPrefix.length);
            const srcMapped = normalizeRepoPath(joinPosix(pkgDir || '.', 'src', rest));
            if (srcMapped && !results.includes(srcMapped)) {
                results.push(srcMapped);
            }
        }
    }
    return results;
}
const FIXTURE_DIR_SEGMENTS = new Set([
    'test',
    'tests',
    '__tests__',
    'fixture',
    'fixtures',
    '__fixtures__',
    'example',
    'examples',
    'benchmark',
    'benchmarks',
    'runtime-tests',
    'e2e',
    'mocks',
    '__mocks__',
    'testdata',
    'perf-measures',
]);
function isFixtureOrTestDir(dir) {
    if (!dir)
        return false;
    return dir
        .toLowerCase()
        .split('/')
        .some((seg) => FIXTURE_DIR_SEGMENTS.has(seg));
}
export function parsePackageJson(filePath, content) {
    const norm = normalizeRepoPath(filePath);
    const rawDir = dirnamePosix(norm);
    const dir = rawDir === '.' ? '' : rawDir;
    const entryCandidates = [];
    const exportsMap = {};
    const importsMap = {};
    let name;
    try {
        const obj = JSON.parse(content);
        if (typeof obj.name === 'string') {
            name = obj.name;
        }
        // Parse "exports"
        if (typeof obj.exports === 'string') {
            exportsMap['.'] = expandPackageTargetCandidates(dir, obj.exports);
        }
        else if (obj.exports && typeof obj.exports === 'object' && !Array.isArray(obj.exports)) {
            const expRec = obj.exports;
            const keys = Object.keys(expRec);
            const isSubpathMap = keys.some((k) => k === '.' || k.startsWith('./'));
            if (isSubpathMap) {
                for (const [subpath, targetVal] of Object.entries(expRec)) {
                    if (subpath !== '.' && !subpath.startsWith('./'))
                        continue;
                    const rawTargets = [];
                    collectConditionalTargets(targetVal, rawTargets);
                    const expanded = [];
                    for (const rt of rawTargets) {
                        for (const c of expandPackageTargetCandidates(dir, rt)) {
                            if (!expanded.includes(c))
                                expanded.push(c);
                        }
                    }
                    if (expanded.length > 0) {
                        exportsMap[subpath] = expanded;
                    }
                }
            }
            else {
                const rawTargets = [];
                collectConditionalTargets(expRec, rawTargets);
                const expanded = [];
                for (const rt of rawTargets) {
                    for (const c of expandPackageTargetCandidates(dir, rt)) {
                        if (!expanded.includes(c))
                            expanded.push(c);
                    }
                }
                if (expanded.length > 0) {
                    exportsMap['.'] = expanded;
                }
            }
        }
        // Parse "imports" (#subpath)
        if (obj.imports && typeof obj.imports === 'object' && !Array.isArray(obj.imports)) {
            for (const [subpath, targetVal] of Object.entries(obj.imports)) {
                if (!subpath.startsWith('#'))
                    continue;
                const rawTargets = [];
                collectConditionalTargets(targetVal, rawTargets);
                const expanded = [];
                for (const rt of rawTargets) {
                    if (rt.startsWith('.')) {
                        for (const c of expandPackageTargetCandidates(dir, rt)) {
                            if (!expanded.includes(c))
                                expanded.push(c);
                        }
                    }
                    else {
                        expanded.push(rt);
                    }
                }
                if (expanded.length > 0) {
                    importsMap[subpath] = expanded;
                }
            }
        }
        if (exportsMap['.']) {
            entryCandidates.push(...exportsMap['.']);
        }
        for (const field of ['source', 'module', 'main', 'types', 'typings']) {
            const val = obj[field];
            if (typeof val === 'string' && val.length > 0) {
                for (const c of expandPackageTargetCandidates(dir, val)) {
                    if (!entryCandidates.includes(c))
                        entryCandidates.push(c);
                }
            }
        }
        for (const fallback of ['src/index.ts', 'src/index.tsx', 'src/index.js', 'index.ts', 'index.js']) {
            const c = normalizeRepoPath(joinPosix(dir || '.', fallback));
            if (!entryCandidates.includes(c))
                entryCandidates.push(c);
        }
    }
    catch {
        // Ignore malformed package.json
    }
    return { dir, name, entryCandidates, exportsMap, importsMap };
}
export function buildConfigIndex(files) {
    const tsConfigsByFile = new Map();
    const tsConfigsByDir = new Map();
    const goModsByDir = new Map();
    const goWorksByDir = new Map();
    const cargoTomlsByDir = new Map();
    const pyprojectsByDir = new Map();
    const packageJsonsByDir = new Map();
    const workspacePackagesByName = new Map();
    for (const file of files) {
        const norm = normalizeRepoPath(file.path);
        const lower = norm.toLowerCase();
        const base = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;
        const content = file.content.length > 0 && file.content.charCodeAt(0) === 0xfeff
            ? file.content.slice(1)
            : file.content;
        if (base === 'tsconfig.json' || (base.startsWith('tsconfig.') && base.endsWith('.json'))) {
            const parsed = parseTsConfig(norm, content);
            tsConfigsByFile.set(norm, parsed);
            if (base === 'tsconfig.json' || !tsConfigsByDir.has(parsed.dir)) {
                tsConfigsByDir.set(parsed.dir, parsed);
            }
        }
        else if (base === 'go.mod') {
            const parsed = parseGoMod(norm, content);
            goModsByDir.set(parsed.dir, parsed);
        }
        else if (base === 'go.work') {
            const parsed = parseGoWork(norm, content);
            goWorksByDir.set(parsed.dir, parsed);
        }
        else if (base === 'cargo.toml') {
            const parsed = parseCargoToml(norm, content);
            cargoTomlsByDir.set(parsed.dir, parsed);
        }
        else if (base === 'pyproject.toml') {
            const parsed = parsePyprojectToml(norm, content);
            pyprojectsByDir.set(parsed.dir, parsed);
        }
        else if (base === 'package.json') {
            const parsed = parsePackageJson(norm, content);
            packageJsonsByDir.set(parsed.dir, parsed);
            if (parsed.name) {
                const existing = workspacePackagesByName.get(parsed.name);
                if (!existing) {
                    workspacePackagesByName.set(parsed.name, parsed);
                }
                else {
                    const existingIsFixture = isFixtureOrTestDir(existing.dir);
                    const nextIsFixture = isFixtureOrTestDir(parsed.dir);
                    const existingDepth = existing.dir ? existing.dir.split('/').length : 0;
                    const nextDepth = parsed.dir ? parsed.dir.split('/').length : 0;
                    // Prefer non-fixture packages and shallower directory depth
                    if ((existingIsFixture && !nextIsFixture) ||
                        (existingIsFixture === nextIsFixture && nextDepth < existingDepth)) {
                        workspacePackagesByName.set(parsed.name, parsed);
                    }
                }
            }
        }
    }
    return {
        tsConfigsByFile,
        tsConfigsByDir,
        goModsByDir,
        goWorksByDir,
        cargoTomlsByDir,
        pyprojectsByDir,
        packageJsonsByDir,
        workspacePackagesByName,
    };
}
export function findNearestInAncestors(filePath, byDir) {
    for (const dir of ancestorDirsPosix(filePath)) {
        const found = byDir.get(dir);
        if (found)
            return found;
    }
    return undefined;
}
