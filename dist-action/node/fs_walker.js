import * as fs from 'node:fs';
import * as path from 'node:path';
export const MAX_FILE_BYTES = 1024 * 1024; // 1 MB
export const DEFAULT_MAX_FILES = 15000;
export const DEFAULT_IGNORED_DIRS = new Set([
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
export const SUPPORTED_SOURCE_EXTENSIONS = new Set([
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
export const SUPPORTED_CONFIG_FILENAMES = new Set([
    'tsconfig.json',
    'package.json',
    'go.mod',
    'go.work',
    'Cargo.toml',
    'pyproject.toml',
    '.repoxray.json',
]);
export function isSupportedSourceFile(posixPath) {
    const base = posixBasename(posixPath);
    const dotIdx = base.lastIndexOf('.');
    if (dotIdx <= 0)
        return false;
    const ext = base.slice(dotIdx).toLowerCase();
    return SUPPORTED_SOURCE_EXTENSIONS.has(ext);
}
export function isSupportedConfigFile(posixPath) {
    const base = posixBasename(posixPath);
    if (SUPPORTED_CONFIG_FILENAMES.has(base))
        return true;
    if (base.startsWith('tsconfig.') && base.endsWith('.json'))
        return true;
    return false;
}
export function isSupportedRepoFile(posixPath) {
    return isSupportedSourceFile(posixPath) || isSupportedConfigFile(posixPath);
}
export function isDefaultIgnoredDirName(name) {
    return DEFAULT_IGNORED_DIRS.has(name);
}
export function toPosixRelative(relPath) {
    const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    return normalized;
}
function posixBasename(p) {
    const idx = p.lastIndexOf('/');
    return idx >= 0 ? p.slice(idx + 1) : p;
}
function compareCodepoint(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}
export function isBinaryBuffer(buf) {
    const checkLen = Math.min(buf.length, 8192);
    for (let i = 0; i < checkLen; i++) {
        if (buf[i] === 0)
            return true;
    }
    return false;
}
function globPatternToRegexSource(pattern) {
    let out = '';
    let i = 0;
    while (i < pattern.length) {
        const ch = pattern[i];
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
        }
        else {
            out += ch;
        }
        i++;
    }
    return out;
}
export function parseGitignore(content, baseDir = '') {
    const rules = [];
    const lines = content.split(/\r?\n/);
    for (let raw of lines) {
        // Strip unescaped trailing spaces
        while (raw.endsWith(' ') && !raw.endsWith('\\ ')) {
            raw = raw.slice(0, -1);
        }
        if (!raw || raw.startsWith('#'))
            continue;
        let negated = false;
        if (raw.startsWith('!')) {
            negated = true;
            raw = raw.slice(1);
        }
        else if (raw.startsWith('\\#') || raw.startsWith('\\!')) {
            raw = raw.slice(1);
        }
        raw = raw.replace(/\\ /g, ' ');
        if (!raw)
            continue;
        let dirOnly = false;
        if (raw.endsWith('/')) {
            dirOnly = true;
            raw = raw.slice(0, -1);
        }
        if (!raw)
            continue;
        let anchored = false;
        if (raw.startsWith('/')) {
            anchored = true;
            raw = raw.slice(1);
        }
        else if (raw.includes('/')) {
            anchored = true;
        }
        if (!raw)
            continue;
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
    rules = [];
    constructor(initialContent = '') {
        if (initialContent) {
            this.addRules(initialContent, '');
        }
    }
    addRules(content, baseDir = '') {
        const parsed = parseGitignore(content, baseDir);
        this.rules.push(...parsed);
    }
    clone() {
        const copy = new GitignoreMatcher();
        copy.rules.push(...this.rules);
        return copy;
    }
    isIgnored(posixRelPath, isDir) {
        const clean = toPosixRelative(posixRelPath);
        if (!clean)
            return false;
        let ignored = false;
        for (const rule of this.rules) {
            const sub = rule.baseDir
                ? clean.startsWith(rule.baseDir + '/')
                    ? clean.slice(rule.baseDir.length + 1)
                    : null
                : clean;
            if (sub === null)
                continue;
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
export function walkRepoFiles(rootDir, options = {}) {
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
    const sourceFiles = [];
    const configFiles = [];
    let truncated = false;
    let totalSourceDiscovered = 0;
    let skippedTooLarge = 0;
    let skippedBinary = 0;
    const rootMatcher = new GitignoreMatcher();
    const walkDir = (absDir, relDir, matcher) => {
        let entries;
        try {
            entries = fs.readdirSync(absDir, { withFileTypes: true });
        }
        catch {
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
                }
                catch {
                    // Ignore unreadable .gitignore
                }
            }
        }
        for (const entry of entries) {
            if (entry.isSymbolicLink())
                continue;
            const relPosix = relDir ? `${relDir}/${entry.name}` : entry.name;
            const absEntry = path.join(absDir, entry.name);
            if (entry.isDirectory()) {
                if (isDefaultIgnoredDirName(entry.name))
                    continue;
                if (respectGitignore && currentMatcher.isIgnored(relPosix, true))
                    continue;
                walkDir(absEntry, relPosix, currentMatcher);
                continue;
            }
            if (!entry.isFile())
                continue;
            const isSource = isSupportedSourceFile(relPosix);
            const isConfig = !isSource && isSupportedConfigFile(relPosix);
            if (!isSource && !isConfig)
                continue;
            if (respectGitignore && currentMatcher.isIgnored(relPosix, false))
                continue;
            if (isSource) {
                totalSourceDiscovered++;
                if (sourceFiles.length >= maxFiles) {
                    truncated = true;
                    continue;
                }
            }
            let stat;
            try {
                stat = fs.statSync(absEntry);
            }
            catch {
                continue;
            }
            if (stat.size > maxFileBytes) {
                skippedTooLarge++;
                continue;
            }
            let buf;
            try {
                buf = fs.readFileSync(absEntry);
            }
            catch {
                continue;
            }
            if (isBinaryBuffer(buf)) {
                skippedBinary++;
                continue;
            }
            const fileInput = {
                path: relPosix,
                content: buf.toString('utf8'),
                sizeBytes: stat.size,
            };
            if (isSource) {
                sourceFiles.push(fileInput);
            }
            else {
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
