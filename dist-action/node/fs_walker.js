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
    'dist-tests',
    'build',
    'target',
    '__pycache__',
    '.pytest_cache',
    '.mypy_cache',
    '.ruff_cache',
    '.venv',
    'venv',
    'site-packages',
    'vendor',
    '.next',
    '_next',
    '.nuxt',
    '.svelte-kit',
    'coverage',
    '.turbo',
    '.cache',
    'backups',
    '_repos',
    'graphify-out',
]);
const DEFAULT_IGNORED_DIRS_LOWER = new Set(Array.from(DEFAULT_IGNORED_DIRS, (d) => d.toLowerCase()));
const DEFAULT_IGNORED_DIR_PATTERNS = [
    /^_backup_/i,
    /^backup_\d/i,
];
/**
 * Bundled/compiled static asset directory patterns skipped by default
 * (never matched inside any `src/` source tree, including monorepo `packages/x/src/`).
 */
const DEFAULT_IGNORED_BUNDLE_DIR_PATTERNS = [
    /(?:^|\/)static\/assets(?:\/|$)/i,
    /(?:^|\/)(?:static|public)\/(?:chunks|bundles?)(?:\/|$)/i,
];
/**
 * Compiled/minified/hashed third-party JS bundle files skipped by default
 * (never matched inside any `src/` source tree unless `.min.`/`.bundle.`).
 */
const DEFAULT_MINIFIED_BUNDLE_FILE_RE = /\.(?:min|bundle)\.(?:m|c)?js$/i;
const DEFAULT_STATIC_ASSET_DIR_RE = /(?:^|\/)(?:static|public|assets)\//i;
const DEFAULT_JS_EXT_RE = /\.(?:m|c)?js$/i;
const CAMEL_OR_PASCAL_WORD_RE = /^(?:[a-z]{2,}|[A-Z][a-z]{2,})(?:[A-Z][a-z]{2,})*$/;
function isLikelyBundlerHashToken(token) {
    if (token.length < 7 || !/^[A-Za-z0-9_-]{7,}$/.test(token)) {
        return false;
    }
    // Never misclassify pure lowercase/uppercase/digit kebab segments (e.g. user-manager, api-service, 20261215)
    if (/^[a-z-]+$/.test(token) || /^[A-Z-]+$/.test(token) || /^[0-9-]+$/.test(token)) {
        return false;
    }
    // Never misclassify standard camelCase / PascalCase / TitleCase identifiers (e.g. UserManager, apiService)
    if (CAMEL_OR_PASCAL_WORD_RE.test(token)) {
        return false;
    }
    const hasDigit = /[0-9]/.test(token);
    const hasLower = /[a-z]/.test(token);
    const hasUpper = /[A-Z]/.test(token);
    const hasSep = /[_-]/.test(token);
    if (hasDigit && (hasLower || hasUpper)) {
        // Reject obvious version tags like v20260101 / es202201
        if (/^(?:v|ver|es|rev)\d+$/i.test(token)) {
            return false;
        }
        // 8+ char hexadecimal hash with both digits and hex letters (e.g. a1b2c3d4)
        if (/^[0-9a-fA-F]{8,}$/.test(token)) {
            return true;
        }
        // Mixed uppercase + digits (e.g. Vite/Rollup/esbuild 2QAN2V2R, 782AVq39, D740-cF7, DFaD5e7G)
        if (hasUpper) {
            return true;
        }
        // 8+ char compact lowercase alphanumeric hash with no hyphens (e.g. x7k9m2p4) or with underscore
        if (token.length >= 8 && (!token.includes('-') || token.includes('_'))) {
            return true;
        }
        return false;
    }
    // Digit-free high-entropy mixed-case Base64URL hashes (Vite/Rollup 8-char chunks like BOwoigps, CffTeVc_, -UxgRblX)
    if (hasLower && hasUpper && token.length >= 8) {
        let upperCount = 0;
        let lowerCount = 0;
        let transitions = 0;
        let prevKind = 0;
        for (const ch of token) {
            let kind = 3;
            if (ch >= 'A' && ch <= 'Z') {
                upperCount++;
                kind = 1;
            }
            else if (ch >= 'a' && ch <= 'z') {
                lowerCount++;
                kind = 2;
            }
            if (prevKind !== 0 && prevKind !== kind) {
                transitions++;
            }
            prevKind = kind;
        }
        if (upperCount >= 2 && lowerCount >= 2) {
            if (transitions >= 3 || hasSep) {
                return true;
            }
            if (token.length === 8 && /^[A-Z]{2,}[a-z]{4,}$/.test(token)) {
                return true;
            }
        }
    }
    return false;
}
function isHashedStaticChunkPath(cleanPosixPath) {
    if (!DEFAULT_STATIC_ASSET_DIR_RE.test(cleanPosixPath)) {
        return false;
    }
    const base = posixBasename(cleanPosixPath);
    if (!DEFAULT_JS_EXT_RE.test(base)) {
        return false;
    }
    const stem = base.replace(DEFAULT_JS_EXT_RE, '');
    const lastDash = stem.lastIndexOf('-');
    if (lastDash <= 0) {
        return false;
    }
    const candidates = [];
    const trailing = stem.slice(lastDash + 1);
    if (trailing) {
        candidates.push(trailing);
    }
    // Standard Vite/Rollup 8-char base64url hash may itself contain '-' (e.g. about-D740-cF7, DOMLayoutDelegate--UxgRblX)
    if (stem.length > 9 && stem[stem.length - 9] === '-') {
        candidates.push(stem.slice(stem.length - 8));
    }
    if (/^chunk-/i.test(stem)) {
        const rest = stem.slice(6);
        for (const part of rest.split('-')) {
            if (part)
                candidates.push(part);
        }
    }
    return candidates.some((cand) => isLikelyBundlerHashToken(cand));
}
export const CLAUDE_PATH_RE = /claude/i;
const REDZONE_SEGMENT_NAMES = new Set([
    'sw-ai-box',
    'opencad_ai',
    'yufu-price-analyzer',
    'ai-pool-lab',
]);
const REDZONE_SEGMENT_PREFIXES = ['黑漫杯'];
export class RestrictedPathError extends Error {
    reason;
    targetPath;
    constructor(message, reason, targetPath) {
        super(message);
        this.name = 'RestrictedPathError';
        this.reason = reason;
        this.targetPath = targetPath;
    }
}
function stripWinExtendedPrefix(p) {
    const s = p.trim();
    if (/^(?:\\\\|\/\/)[?.][\\/]UNC[\\/]/i.test(s)) {
        return '\\\\' + s.slice(8);
    }
    if (/^(?:\\\\|\/\/)[?.][\\/]/.test(s)) {
        return s.slice(4);
    }
    return s;
}
function isWinDeviceOrUncPath(rawPath) {
    const s = rawPath.trim();
    return s.startsWith('\\\\') || s.startsWith('//');
}
function hasNtfsAlternateDataStream(rawPath) {
    const s = stripWinExtendedPrefix(rawPath);
    if (/^[A-Za-z]:/.test(s)) {
        return s.slice(2).includes(':');
    }
    return s.includes(':');
}
function normalizePathSegmentForGuard(seg) {
    const trimmed = seg.trim();
    if (/^[A-Za-z]:$/.test(trimmed)) {
        return trimmed;
    }
    const colonIdx = trimmed.indexOf(':');
    const withoutAds = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
    return withoutAds.trim().replace(/[. ]+$/g, '').trim();
}
function splitPathSegments(rawPath) {
    return stripWinExtendedPrefix(rawPath)
        .split(/[\\/]+/)
        .filter((s) => s.length > 0);
}
function collectExistingAndRawAncestors(targetPath) {
    const stripped = stripWinExtendedPrefix(targetPath);
    if (!stripped)
        return [];
    const abs = path.resolve(stripped);
    const ancestors = [];
    let cur = path.dirname(abs);
    let prev = '';
    while (cur && cur !== prev) {
        ancestors.push(cur);
        prev = cur;
        cur = path.dirname(cur);
    }
    return ancestors;
}
function safeLstat(targetPath) {
    try {
        return fs.lstatSync(targetPath);
    }
    catch {
        return null;
    }
}
function safeReadlink(targetPath) {
    try {
        return fs.readlinkSync(targetPath);
    }
    catch {
        return null;
    }
}
function safeRealpath(targetPath) {
    try {
        return stripWinExtendedPrefix(fs.realpathSync(targetPath));
    }
    catch {
        return null;
    }
}
export function isSymbolicLinkOrJunction(targetPath) {
    const st = safeLstat(targetPath);
    if (!st)
        return false;
    if (st.isSymbolicLink())
        return true;
    return safeReadlink(targetPath) !== null;
}
function collectLinkChainCandidates(targetPath, maxHops = 8) {
    const candidates = [targetPath];
    const seen = new Set([targetPath]);
    let cur = targetPath;
    for (let hop = 0; hop < maxHops; hop++) {
        const linkTarget = safeReadlink(cur);
        if (!linkTarget)
            break;
        const cleanTarget = stripWinExtendedPrefix(linkTarget);
        if (!seen.has(cleanTarget)) {
            seen.add(cleanTarget);
            candidates.push(cleanTarget);
        }
        const resolvedNext = path.isAbsolute(cleanTarget)
            ? cleanTarget
            : path.resolve(path.dirname(cur), cleanTarget);
        if (seen.has(resolvedNext))
            break;
        seen.add(resolvedNext);
        candidates.push(resolvedNext);
        cur = resolvedNext;
    }
    const real = safeRealpath(targetPath);
    if (real && !seen.has(real)) {
        candidates.push(real);
    }
    return candidates;
}
/**
 * Three-layer hard filter for any path matching `/claude/i`:
 *   Layer 1: basename / entry name (with Windows trailing dots/spaces & NTFS ADS normalized)
 *   Layer 2: every path segment in the raw/normalized path
 *   Layer 3: lstat + multi-hop readlink + realpath penetration across target AND ancestor chain
 */
export function checkClaudePath(targetPath, options = {}) {
    if (!targetPath)
        return { blocked: false, reason: '' };
    const clean = stripWinExtendedPrefix(targetPath);
    const rawSegments = splitPathSegments(clean);
    const normSegments = rawSegments.map(normalizePathSegmentForGuard);
    const base = normSegments.length > 0 ? normSegments[normSegments.length - 1] : '';
    if (base && CLAUDE_PATH_RE.test(base)) {
        return { blocked: true, reason: 'layer1_name' };
    }
    for (let i = 0; i < rawSegments.length; i++) {
        if (CLAUDE_PATH_RE.test(normSegments[i]) || CLAUDE_PATH_RE.test(rawSegments[i])) {
            return { blocked: true, reason: 'layer2_path_segment' };
        }
    }
    if (CLAUDE_PATH_RE.test(clean)) {
        return { blocked: true, reason: 'layer2_raw_path' };
    }
    // Layer 3: lstat + multi-hop readlink + realpath penetration on target itself
    const checkChain = (p, reasonReal, reasonLink) => {
        const chain = collectLinkChainCandidates(p);
        for (let i = 1; i < chain.length; i++) {
            const cand = chain[i];
            for (const seg of splitPathSegments(cand)) {
                const norm = normalizePathSegmentForGuard(seg);
                if (CLAUDE_PATH_RE.test(norm) || CLAUDE_PATH_RE.test(seg)) {
                    return { blocked: true, reason: reasonReal };
                }
            }
            if (CLAUDE_PATH_RE.test(cand)) {
                return { blocked: true, reason: reasonLink };
            }
        }
        return null;
    };
    const selfHit = checkChain(clean, 'layer3_realpath', 'layer3_readlink');
    if (selfHit)
        return selfHit;
    // Penetrate ancestor directories so non-existent children beneath a symlink/junction are blocked too
    if (options.checkAncestors !== false) {
        for (const anc of collectExistingAndRawAncestors(clean)) {
            const ancHit = checkChain(anc, 'layer3_ancestor_realpath', 'layer3_ancestor_readlink');
            if (ancHit)
                return ancHit;
        }
    }
    return { blocked: false, reason: '' };
}
export function isClaudePath(targetPath) {
    return checkClaudePath(targetPath).blocked;
}
function matchRedzoneString(rawPath) {
    const segments = splitPathSegments(rawPath);
    for (const seg of segments) {
        const norm = normalizePathSegmentForGuard(seg);
        if (!norm)
            continue;
        const low = norm.toLowerCase();
        if (REDZONE_SEGMENT_NAMES.has(low)) {
            return low;
        }
        for (const prefix of REDZONE_SEGMENT_PREFIXES) {
            if (norm.startsWith(prefix)) {
                return prefix;
            }
        }
    }
    return null;
}
export function checkRedzonePath(targetPath, options = {}) {
    if (!targetPath)
        return { blocked: false, reason: '' };
    const clean = stripWinExtendedPrefix(targetPath);
    const checkCandidates = (p) => {
        const candidates = collectLinkChainCandidates(p);
        for (const cand of candidates) {
            const hit = matchRedzoneString(cand);
            if (hit) {
                return { blocked: true, reason: `redzone:${hit}` };
            }
        }
        return null;
    };
    const selfHit = checkCandidates(clean);
    if (selfHit)
        return selfHit;
    if (options.checkAncestors !== false) {
        for (const anc of collectExistingAndRawAncestors(clean)) {
            const ancHit = checkCandidates(anc);
            if (ancHit)
                return ancHit;
        }
    }
    return { blocked: false, reason: '' };
}
/**
 * Hard write guard for CLI outputs (e.g. `--export-graphify`):
 * normalizes Windows trailing dots/spaces, blocks device/UNC namespaces and NTFS ADS,
 * and checks the target path AND its entire ancestor chain (through symlinks/junctions)
 * to refuse any write into `/claude/i` or isolated redzone directories.
 */
export function assertSafeOutputPath(targetPath, label = 'output path') {
    if (!targetPath || !targetPath.trim()) {
        throw new RestrictedPathError(`Invalid empty ${label}`, 'empty_path', targetPath);
    }
    if (/[\x00-\x1f]/.test(targetPath)) {
        throw new RestrictedPathError(`Refusing to write ${label} with control characters`, 'control_chars', targetPath);
    }
    const trimmed = targetPath.trim();
    const stripped = stripWinExtendedPrefix(trimmed);
    const abs = path.resolve(stripped);
    const claudeRaw = checkClaudePath(trimmed);
    if (claudeRaw.blocked) {
        throw new RestrictedPathError(`Refusing to write ${label} to restricted Claude path (${claudeRaw.reason}): ${targetPath}`, claudeRaw.reason, abs);
    }
    const redRaw = checkRedzonePath(trimmed);
    if (redRaw.blocked) {
        throw new RestrictedPathError(`Refusing to write ${label} to restricted redzone path (${redRaw.reason}): ${targetPath}`, redRaw.reason, abs);
    }
    if (isWinDeviceOrUncPath(trimmed)) {
        throw new RestrictedPathError(`Refusing to write ${label} to Windows device or UNC network path: ${targetPath}`, 'device_or_unc_path', trimmed);
    }
    if (hasNtfsAlternateDataStream(trimmed)) {
        throw new RestrictedPathError(`Refusing to write ${label} to NTFS alternate data stream: ${targetPath}`, 'ntfs_ads_forbidden', trimmed);
    }
    const claudeSelf = checkClaudePath(abs);
    if (claudeSelf.blocked) {
        throw new RestrictedPathError(`Refusing to write ${label} to restricted Claude path (${claudeSelf.reason}): ${targetPath}`, claudeSelf.reason, abs);
    }
    const redSelf = checkRedzonePath(abs);
    if (redSelf.blocked) {
        throw new RestrictedPathError(`Refusing to write ${label} to restricted redzone path (${redSelf.reason}): ${targetPath}`, redSelf.reason, abs);
    }
    if (isSymbolicLinkOrJunction(abs)) {
        throw new RestrictedPathError(`Refusing to write ${label} through symlink or junction: ${targetPath}`, 'symlink_or_junction', abs);
    }
    let cur = path.dirname(abs);
    let prev = '';
    while (cur && cur !== prev) {
        const cCheck = checkClaudePath(cur, { checkAncestors: false });
        if (cCheck.blocked) {
            throw new RestrictedPathError(`Refusing to write ${label} under restricted Claude ancestor (${cCheck.reason}): ${targetPath}`, cCheck.reason, abs);
        }
        const rCheck = checkRedzonePath(cur, { checkAncestors: false });
        if (rCheck.blocked) {
            throw new RestrictedPathError(`Refusing to write ${label} under restricted redzone ancestor (${rCheck.reason}): ${targetPath}`, rCheck.reason, abs);
        }
        prev = cur;
        cur = path.dirname(cur);
    }
}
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
    if (DEFAULT_IGNORED_DIRS.has(name) || DEFAULT_IGNORED_DIRS_LOWER.has(name.toLowerCase())) {
        return true;
    }
    return DEFAULT_IGNORED_DIR_PATTERNS.some((re) => re.test(name));
}
export function isDefaultIgnoredRelativePath(posixRelPath, isDir) {
    const clean = toPosixRelative(posixRelPath);
    if (!clean)
        return false;
    // Protect any source tree (top-level `src/` OR monorepo `packages/<pkg>/src/`)
    const underSrc = /(?:^|\/)src\//i.test(clean);
    if (isDir) {
        if (underSrc)
            return false;
        return DEFAULT_IGNORED_BUNDLE_DIR_PATTERNS.some((re) => re.test(clean));
    }
    const base = posixBasename(clean);
    if (DEFAULT_MINIFIED_BUNDLE_FILE_RE.test(base)) {
        return true;
    }
    if (!underSrc) {
        if (DEFAULT_IGNORED_BUNDLE_DIR_PATTERNS.some((re) => re.test(clean))) {
            return true;
        }
        if (isHashedStaticChunkPath(clean)) {
            return true;
        }
    }
    return false;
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
function globPatternToRegexSource(rawPattern) {
    // Collapse redundant repeated `**/` and `***` sequences to prevent catastrophic backtracking
    const pattern = rawPattern.replace(/(?:\*\*\/){2,}/g, '**/').replace(/\*{3,}/g, '**');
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
                // Escape stray backslashes inside character class to avoid invalid escape sequences
                const safeCls = cls.replace(/\\/g, '\\\\');
                try {
                    // Probe class validity before emitting
                    new RegExp(`[${safeCls}]`);
                    out += `[${safeCls}]`;
                    i = closeIdx + 1;
                    continue;
                }
                catch {
                    // Fall through and treat '[' as a literal character
                }
            }
        }
        if ('\\^$.|+(){}[]'.includes(ch)) {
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
        let regex;
        let dirDescendantRegex;
        try {
            regex = anchored
                ? new RegExp(`^${body}(?:/.*)?$`)
                : new RegExp(`(?:^|/)${body}(?:/.*)?$`);
            dirDescendantRegex = dirOnly
                ? anchored
                    ? new RegExp(`^${body}/.*$`)
                    : new RegExp(`(?:^|/)${body}/.*$`)
                : null;
        }
        catch {
            // Never allow a single malformed gitignore line to crash CLI or drop remaining rules
            continue;
        }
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
    const rootClaude = checkClaudePath(absRoot);
    if (rootClaude.blocked) {
        throw new RestrictedPathError(`Refusing to scan restricted Claude path (${rootClaude.reason}): ${rootDir}`, rootClaude.reason, absRoot);
    }
    const rootRedzone = checkRedzonePath(absRoot);
    if (rootRedzone.blocked) {
        throw new RestrictedPathError(`Refusing to scan restricted redzone path (${rootRedzone.reason}): ${rootDir}`, rootRedzone.reason, absRoot);
    }
    if (!fs.existsSync(absRoot)) {
        throw new Error(`Path does not exist: ${rootDir}`);
    }
    const rootStat = fs.statSync(absRoot);
    if (!rootStat.isDirectory()) {
        throw new Error(`Path is not a directory: ${rootDir}`);
    }
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
    const includeIgnored = options.includeIgnored ?? false;
    const respectGitignore = includeIgnored ? false : (options.respectGitignore ?? true);
    const extraIgnoreMatcher = options.extraIgnore && options.extraIgnore.length > 0
        ? new GitignoreMatcher(options.extraIgnore.join('\n'))
        : null;
    const sourceFiles = [];
    const configFiles = [];
    let truncated = false;
    let totalSourceDiscovered = 0;
    let skippedTooLarge = 0;
    let skippedBinary = 0;
    let skippedClaude = 0;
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
            const relPosix = relDir ? `${relDir}/${entry.name}` : entry.name;
            const absEntry = path.join(absDir, entry.name);
            // Layer 1 & 2 fast check on name / relative path
            if (CLAUDE_PATH_RE.test(entry.name) || CLAUDE_PATH_RE.test(relPosix)) {
                skippedClaude++;
                continue;
            }
            // Layer 3: lstat check on every entry to catch symlinks & Windows NTFS junctions
            const lstat = safeLstat(absEntry);
            if (!lstat)
                continue;
            if (entry.isSymbolicLink() || lstat.isSymbolicLink()) {
                if (checkClaudePath(absEntry, { checkAncestors: false }).blocked) {
                    skippedClaude++;
                }
                continue;
            }
            if (lstat.isDirectory()) {
                // Full 3-layer realpath check before entering any directory
                if (checkClaudePath(absEntry, { checkAncestors: false }).blocked) {
                    skippedClaude++;
                    continue;
                }
                if (checkRedzonePath(absEntry, { checkAncestors: false }).blocked) {
                    continue;
                }
                if (entry.name.toLowerCase() === '.git')
                    continue;
                if (!includeIgnored && isDefaultIgnoredDirName(entry.name))
                    continue;
                if (!includeIgnored && isDefaultIgnoredRelativePath(relPosix, true))
                    continue;
                if (extraIgnoreMatcher && extraIgnoreMatcher.isIgnored(relPosix, true))
                    continue;
                if (respectGitignore && currentMatcher.isIgnored(relPosix, true))
                    continue;
                walkDir(absEntry, relPosix, currentMatcher);
                continue;
            }
            if (!lstat.isFile())
                continue;
            const isSource = isSupportedSourceFile(relPosix);
            const isConfig = !isSource && isSupportedConfigFile(relPosix);
            if (!isSource && !isConfig)
                continue;
            if (!includeIgnored && isDefaultIgnoredRelativePath(relPosix, false))
                continue;
            if (extraIgnoreMatcher && extraIgnoreMatcher.isIgnored(relPosix, false))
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
            if (lstat.size > maxFileBytes) {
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
                sizeBytes: lstat.size,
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
        skippedClaude,
    };
}
