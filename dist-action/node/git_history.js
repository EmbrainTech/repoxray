import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { CLAUDE_PATH_RE, DEFAULT_MAX_FILES, GitignoreMatcher, MAX_FILE_BYTES, checkClaudePath, checkRedzonePath, isBinaryBuffer, isDefaultIgnoredDirName, isDefaultIgnoredRelativePath, isSupportedConfigFile, isSupportedSourceFile, toPosixRelative, } from './fs_walker.js';
export const DEFAULT_MAX_COMMITS = 500;
const GIT_TIMEOUT_MS = 30000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_CAT_FILE_BATCH_SIZE = 150;
export function validateGitRef(ref) {
    const trimmed = ref.trim();
    if (!trimmed) {
        throw new Error('Git ref must not be empty');
    }
    if (trimmed.startsWith('-')) {
        throw new Error(`Invalid git ref (must not start with '-'): ${trimmed}`);
    }
    if (/[\0\r\n]/.test(trimmed)) {
        throw new Error('Invalid git ref (contains control characters)');
    }
    return trimmed;
}
function runGitText(cwd, args) {
    try {
        return execFileSync('git', ['--no-pager', '-c', 'core.quotePath=false', ...args], {
            cwd,
            encoding: 'utf8',
            timeout: GIT_TIMEOUT_MS,
            maxBuffer: GIT_MAX_BUFFER,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    }
    catch {
        return null;
    }
}
function runGitBuffer(cwd, args, input) {
    try {
        return execFileSync('git', ['--no-pager', '-c', 'core.quotePath=false', ...args], {
            cwd,
            input,
            timeout: GIT_TIMEOUT_MS,
            maxBuffer: GIT_MAX_BUFFER,
            stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });
    }
    catch {
        return null;
    }
}
export function isGitRepository(cwd) {
    const out = runGitText(cwd, ['rev-parse', '--is-inside-work-tree']);
    return out !== null && out.trim() === 'true';
}
export function isShallowRepository(cwd) {
    const out = runGitText(cwd, ['rev-parse', '--is-shallow-repository']);
    return out !== null && out.trim() === 'true';
}
export function isResolvableRef(cwd, ref) {
    let safeRef;
    try {
        safeRef = validateGitRef(ref);
    }
    catch {
        return false;
    }
    const out = runGitText(cwd, ['rev-parse', '--verify', '--quiet', `${safeRef}^{commit}`]);
    return out !== null && out.trim().length > 0;
}
export function detectRepoName(cwd) {
    const remoteUrl = runGitText(cwd, ['remote', 'get-url', 'origin']);
    if (remoteUrl) {
        const trimmed = remoteUrl.trim();
        const match = trimmed.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/);
        if (match && match[1]) {
            return match[1];
        }
    }
    return path.basename(path.resolve(cwd)) || 'repository';
}
const COMMIT_MARKER = '__REPOXRAY_COMMIT__';
export function parseGitLogNumstat(logOutput) {
    const commits = [];
    const lines = logOutput.split(/\r?\n/);
    let current = null;
    let expectingHeader = false;
    for (const line of lines) {
        if (line === COMMIT_MARKER) {
            if (current) {
                commits.push(current);
            }
            current = null;
            expectingHeader = true;
            continue;
        }
        if (expectingHeader) {
            expectingHeader = false;
            const parts = line.split('\x1f');
            const sha = parts[0] ?? '';
            const author = parts[1] ?? 'unknown';
            const sec = Number.parseInt(parts[2] ?? '0', 10);
            current = {
                sha,
                author,
                timestampMs: Number.isFinite(sec) ? sec * 1000 : 0,
                files: [],
            };
            continue;
        }
        if (!current || !line)
            continue;
        const firstTab = line.indexOf('\t');
        if (firstTab < 0)
            continue;
        const secondTab = line.indexOf('\t', firstTab + 1);
        if (secondTab < 0)
            continue;
        const addedStr = line.slice(0, firstTab);
        const deletedStr = line.slice(firstTab + 1, secondTab);
        const rawPath = line.slice(secondTab + 1);
        if (!rawPath)
            continue;
        const added = addedStr === '-' ? 0 : Number.parseInt(addedStr, 10) || 0;
        const deleted = deletedStr === '-' ? 0 : Number.parseInt(deletedStr, 10) || 0;
        const posixPath = toPosixRelative(rawPath);
        if (!posixPath)
            continue;
        current.files.push({
            path: posixPath,
            added,
            deleted,
        });
    }
    if (current) {
        commits.push(current);
    }
    return commits;
}
export function readGitHistory(cwd, maxCommits = DEFAULT_MAX_COMMITS, ref = 'HEAD') {
    if (!isGitRepository(cwd)) {
        return { commits: [], historyStatus: 'unavailable' };
    }
    let safeRef;
    try {
        safeRef = validateGitRef(ref);
    }
    catch {
        return { commits: [], historyStatus: 'unavailable' };
    }
    if (!isResolvableRef(cwd, safeRef)) {
        return { commits: [], historyStatus: 'unavailable' };
    }
    const safeLimit = Math.max(1, Math.floor(maxCommits));
    const logText = runGitText(cwd, [
        'log',
        safeRef,
        '--relative',
        '-n',
        String(safeLimit),
        '--numstat',
        '--no-renames',
        `--format=${COMMIT_MARKER}%n%H%x1f%aN%x1f%ct`,
    ]);
    if (logText === null) {
        return { commits: [], historyStatus: 'unavailable' };
    }
    const commits = parseGitLogNumstat(logText);
    if (commits.length === 0) {
        return { commits: [], historyStatus: 'unavailable' };
    }
    const shallow = isShallowRepository(cwd);
    return {
        commits,
        historyStatus: shallow ? 'shallow_or_empty' : 'complete',
    };
}
export function getChangedFiles(cwd, baseRef, headRef = 'HEAD') {
    if (!isGitRepository(cwd)) {
        return { ok: false, files: [], reason: 'Not a git repository' };
    }
    let safeBase;
    let safeHead;
    try {
        safeBase = validateGitRef(baseRef);
        safeHead = validateGitRef(headRef);
    }
    catch (err) {
        return {
            ok: false,
            files: [],
            reason: err instanceof Error ? err.message : String(err),
        };
    }
    if (!isResolvableRef(cwd, safeBase)) {
        return { ok: false, files: [], reason: `Base ref '${safeBase}' is not resolvable locally` };
    }
    if (!isResolvableRef(cwd, safeHead)) {
        return { ok: false, files: [], reason: `Head ref '${safeHead}' is not resolvable locally` };
    }
    // Prefer merge-base diff (three-dot equivalent) if merge-base exists, else direct two-dot diff
    const mergeBaseOut = runGitText(cwd, ['merge-base', safeBase, safeHead]);
    const effectiveBase = mergeBaseOut && mergeBaseOut.trim() ? mergeBaseOut.trim() : safeBase;
    const diffOut = runGitText(cwd, [
        'diff',
        '--relative',
        '--name-only',
        '--no-renames',
        '-z',
        effectiveBase,
        safeHead,
        '--',
    ]);
    if (diffOut === null) {
        return {
            ok: false,
            files: [],
            reason: `git diff failed for ${safeBase}..${safeHead}`,
        };
    }
    const files = diffOut
        .split('\0')
        .map((f) => toPosixRelative(f))
        .filter((f) => f.length > 0)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return { ok: true, files };
}
function parseLsTreeEntries(buf) {
    const entries = [];
    let offset = 0;
    while (offset < buf.length) {
        const nulIdx = buf.indexOf(0, offset);
        if (nulIdx < 0)
            break;
        const record = buf.subarray(offset, nulIdx).toString('utf8');
        offset = nulIdx + 1;
        const tabIdx = record.indexOf('\t');
        if (tabIdx < 0)
            continue;
        const meta = record.slice(0, tabIdx).trim().split(/\s+/);
        const entryPath = toPosixRelative(record.slice(tabIdx + 1));
        if (meta.length < 4 || !entryPath)
            continue;
        const type = meta[1];
        const sha = meta[2];
        const sizeStr = meta[3];
        if (type !== 'blob')
            continue;
        const size = sizeStr === '-' ? 0 : Number.parseInt(sizeStr, 10) || 0;
        entries.push({ sha, size, path: entryPath });
    }
    return entries;
}
export function readBlobsBatch(cwd, shas, chunkSize = GIT_CAT_FILE_BATCH_SIZE) {
    const result = new Map();
    if (shas.length === 0)
        return { ok: true, blobs: result };
    const uniqueShas = Array.from(new Set(shas));
    const step = Math.max(1, Math.floor(chunkSize));
    for (let start = 0; start < uniqueShas.length; start += step) {
        const chunk = uniqueShas.slice(start, start + step);
        const input = chunk.join('\n') + '\n';
        const raw = runGitBuffer(cwd, ['cat-file', '--batch'], input);
        if (raw === null) {
            return {
                ok: false,
                blobs: result,
                reason: `git cat-file --batch failed on chunk ${Math.floor(start / step) + 1} (${chunk.length} blobs)`,
            };
        }
        let offset = 0;
        let parsedInChunk = 0;
        while (offset < raw.length) {
            const nlIdx = raw.indexOf(0x0a, offset);
            if (nlIdx < 0)
                break;
            const header = raw.subarray(offset, nlIdx).toString('utf8').trim();
            offset = nlIdx + 1;
            if (!header)
                continue;
            if (header.endsWith(' missing')) {
                return {
                    ok: false,
                    blobs: result,
                    reason: `git cat-file reported missing object: ${header}`,
                };
            }
            const parts = header.split(' ');
            if (parts.length < 3) {
                return {
                    ok: false,
                    blobs: result,
                    reason: `Malformed git cat-file header: ${header}`,
                };
            }
            const sha = parts[0];
            const size = Number.parseInt(parts[2], 10);
            if (!Number.isFinite(size) || size < 0 || offset + size > raw.length) {
                return {
                    ok: false,
                    blobs: result,
                    reason: `Truncated git cat-file payload for blob ${sha}`,
                };
            }
            const contentBuf = raw.subarray(offset, offset + size);
            result.set(sha, contentBuf);
            parsedInChunk++;
            offset += size;
            if (offset < raw.length && raw[offset] === 0x0a) {
                offset += 1;
            }
        }
        if (parsedInChunk < chunk.length) {
            return {
                ok: false,
                blobs: result,
                reason: `git cat-file returned ${parsedInChunk}/${chunk.length} blobs in chunk`,
            };
        }
    }
    return { ok: true, blobs: result };
}
export function readRepoFilesAtRef(cwd, ref, maxFiles = DEFAULT_MAX_FILES, options = {}) {
    const absCwd = path.resolve(cwd);
    if (checkClaudePath(absCwd).blocked) {
        return {
            ok: false,
            files: [],
            truncated: false,
            reason: `Refusing to read git snapshot from restricted Claude path: ${cwd}`,
        };
    }
    if (checkRedzonePath(absCwd).blocked) {
        return {
            ok: false,
            files: [],
            truncated: false,
            reason: `Refusing to read git snapshot from restricted redzone path: ${cwd}`,
        };
    }
    if (!isGitRepository(cwd)) {
        return { ok: false, files: [], truncated: false, reason: 'Not a git repository' };
    }
    let safeRef;
    try {
        safeRef = validateGitRef(ref);
    }
    catch (err) {
        return {
            ok: false,
            files: [],
            truncated: false,
            reason: err instanceof Error ? err.message : String(err),
        };
    }
    if (!isResolvableRef(cwd, safeRef)) {
        return {
            ok: false,
            files: [],
            truncated: false,
            reason: `Git ref '${safeRef}' is not resolvable`,
        };
    }
    const treeBuf = runGitBuffer(cwd, ['ls-tree', '-r', '-l', '-z', safeRef, '--', '.']);
    if (!treeBuf) {
        return {
            ok: false,
            files: [],
            truncated: false,
            reason: `git ls-tree failed for '${safeRef}'`,
        };
    }
    const allEntries = parseLsTreeEntries(treeBuf).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const includeIgnored = options.includeIgnored ?? false;
    const extraIgnoreMatcher = options.extraIgnore && options.extraIgnore.length > 0
        ? new GitignoreMatcher(options.extraIgnore.join('\n'))
        : null;
    // Check for root .gitignore at this ref (skipped when includeIgnored is set)
    const gitignoreEntries = includeIgnored
        ? []
        : allEntries.filter((e) => e.path === '.gitignore' || e.path.endsWith('/.gitignore'));
    const matcher = new GitignoreMatcher();
    if (gitignoreEntries.length > 0) {
        const giBlobsRes = readBlobsBatch(cwd, gitignoreEntries.map((e) => e.sha));
        if (!giBlobsRes.ok) {
            return {
                ok: false,
                files: [],
                truncated: false,
                reason: giBlobsRes.reason ?? `Failed to read .gitignore blobs at '${safeRef}'`,
            };
        }
        for (const gi of gitignoreEntries) {
            const buf = giBlobsRes.blobs.get(gi.sha);
            if (!buf || isBinaryBuffer(buf))
                continue;
            const baseDir = gi.path.includes('/') ? gi.path.slice(0, gi.path.lastIndexOf('/')) : '';
            matcher.addRules(buf.toString('utf8'), baseDir);
        }
    }
    const selectedConfigs = [];
    const selectedSources = [];
    let truncated = false;
    for (const entry of allEntries) {
        const segments = entry.path.split('/');
        // Unconditional anti-Claude hard filter across every path segment
        if (segments.some((seg) => CLAUDE_PATH_RE.test(seg)))
            continue;
        let hasIgnoredDir = false;
        for (let i = 0; i < segments.length - 1; i++) {
            const seg = segments[i];
            if (seg.toLowerCase() === '.git') {
                hasIgnoredDir = true;
                break;
            }
            if (!includeIgnored && isDefaultIgnoredDirName(seg)) {
                hasIgnoredDir = true;
                break;
            }
        }
        if (hasIgnoredDir)
            continue;
        if (!includeIgnored && isDefaultIgnoredRelativePath(entry.path, false))
            continue;
        const isSource = isSupportedSourceFile(entry.path);
        const isConfig = !isSource && isSupportedConfigFile(entry.path);
        if (!isSource && !isConfig)
            continue;
        if (extraIgnoreMatcher && extraIgnoreMatcher.isIgnored(entry.path, false))
            continue;
        if (!includeIgnored && matcher.isIgnored(entry.path, false))
            continue;
        if (entry.size > MAX_FILE_BYTES)
            continue;
        if (isSource) {
            if (selectedSources.length >= maxFiles) {
                truncated = true;
                continue;
            }
            selectedSources.push(entry);
        }
        else {
            selectedConfigs.push(entry);
        }
    }
    const selected = [...selectedConfigs, ...selectedSources].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const blobsRes = readBlobsBatch(cwd, selected.map((e) => e.sha));
    if (!blobsRes.ok) {
        return {
            ok: false,
            files: [],
            truncated: false,
            reason: blobsRes.reason ?? `Failed to read git blobs at '${safeRef}'`,
        };
    }
    const files = [];
    for (const entry of selected) {
        const buf = blobsRes.blobs.get(entry.sha);
        if (!buf || isBinaryBuffer(buf))
            continue;
        files.push({
            path: entry.path,
            content: buf.toString('utf8'),
            sizeBytes: buf.length,
        });
    }
    return { ok: true, files, truncated };
}
