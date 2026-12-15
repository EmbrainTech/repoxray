/**
 * Pure POSIX path helpers with zero Node built-in dependencies so src/core/*
 * runs identically in Node and browser ES module environments.
 */
export function normalizePosix(input) {
    const replaced = input.replace(/\\/g, '/').trim();
    const isAbsolute = replaced.startsWith('/');
    const segments = replaced.split('/');
    const stack = [];
    for (const seg of segments) {
        if (!seg || seg === '.') {
            continue;
        }
        if (seg === '..') {
            if (stack.length > 0 && stack[stack.length - 1] !== '..') {
                stack.pop();
            }
            else if (!isAbsolute) {
                stack.push('..');
            }
            continue;
        }
        stack.push(seg);
    }
    const joined = stack.join('/');
    if (isAbsolute) {
        return '/' + joined;
    }
    return joined || '.';
}
export function normalizeRepoPath(input) {
    let cleaned = normalizePosix(input);
    while (cleaned.startsWith('./')) {
        cleaned = cleaned.slice(2);
    }
    while (cleaned.startsWith('/')) {
        cleaned = cleaned.slice(1);
    }
    return cleaned === '.' ? '' : cleaned;
}
export function joinPosix(...parts) {
    const nonEmpty = parts.filter((p) => p.length > 0);
    if (nonEmpty.length === 0) {
        return '.';
    }
    return normalizePosix(nonEmpty.join('/'));
}
export function dirnamePosix(path) {
    const norm = normalizePosix(path);
    if (norm === '/' || norm === '.') {
        return norm;
    }
    const idx = norm.lastIndexOf('/');
    if (idx < 0) {
        return '.';
    }
    if (idx === 0) {
        return '/';
    }
    return norm.slice(0, idx);
}
export function basenamePosix(path, suffix) {
    const norm = normalizePosix(path);
    const idx = norm.lastIndexOf('/');
    let base = idx >= 0 ? norm.slice(idx + 1) : norm;
    if (suffix && base.endsWith(suffix) && base.length > suffix.length) {
        base = base.slice(0, base.length - suffix.length);
    }
    return base;
}
export function extnamePosix(path) {
    const base = basenamePosix(path);
    const idx = base.lastIndexOf('.');
    if (idx <= 0) {
        return '';
    }
    return base.slice(idx);
}
export function stripKnownExtension(path, extensions) {
    for (const ext of extensions) {
        if (path.endsWith(ext)) {
            return path.slice(0, path.length - ext.length);
        }
    }
    return path;
}
export function isRelativeSpecifier(specifier) {
    return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
}
/**
 * Returns ancestor directories ordered from closest (file's directory) to repo root ("").
 */
export function ancestorDirsPosix(filePath) {
    const norm = normalizeRepoPath(filePath);
    const dirs = [];
    let current = dirnamePosix(norm);
    if (current === '.') {
        current = '';
    }
    while (true) {
        dirs.push(current);
        if (current === '') {
            break;
        }
        const parent = dirnamePosix(current);
        current = parent === '.' ? '' : parent;
    }
    return dirs;
}
export function relativePosix(fromDir, toPath) {
    const fromNorm = normalizeRepoPath(fromDir);
    const toNorm = normalizeRepoPath(toPath);
    const fromParts = fromNorm ? fromNorm.split('/') : [];
    const toParts = toNorm ? toNorm.split('/') : [];
    let common = 0;
    while (common < fromParts.length &&
        common < toParts.length &&
        fromParts[common] === toParts[common]) {
        common++;
    }
    const up = new Array(fromParts.length - common).fill('..');
    const down = toParts.slice(common);
    const combined = [...up, ...down];
    return combined.length === 0 ? '.' : combined.join('/');
}
