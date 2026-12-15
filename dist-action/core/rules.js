import { stripJsonc } from './configs.js';
import { normalizeRepoPath } from './path_posix.js';
export class RepoXrayConfigError extends Error {
    sourcePath;
    constructor(message, sourcePath = '.repoxray.json') {
        super(`Invalid ${sourcePath}: ${message}`);
        this.name = 'RepoXrayConfigError';
        this.sourcePath = sourcePath;
    }
}
function escapeRegexChar(ch) {
    return '\\^$.|+(){}'.includes(ch) ? `\\${ch}` : ch;
}
/**
 * Clean-room POSIX glob matcher supporting `**`, `*`, `?`, and character classes `[...]`.
 */
export function matchGlob(filePath, rawPattern) {
    const normPath = normalizeRepoPath(filePath);
    const pattern = rawPattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!pattern)
        return false;
    let regexStr = '^';
    let i = 0;
    while (i < pattern.length) {
        const ch = pattern[i];
        if (ch === '*') {
            if (pattern[i + 1] === '*') {
                if (pattern[i + 2] === '/') {
                    regexStr += '(?:.*/)?';
                    i += 3;
                    continue;
                }
                regexStr += '.*';
                i += 2;
                continue;
            }
            regexStr += '[^/]*';
            i++;
            continue;
        }
        if (ch === '?') {
            regexStr += '[^/]';
            i++;
            continue;
        }
        if (ch === '[') {
            const closeIdx = pattern.indexOf(']', i + 1);
            if (closeIdx > i + 1) {
                let cls = pattern.slice(i + 1, closeIdx);
                if (cls.startsWith('!'))
                    cls = '^' + cls.slice(1);
                regexStr += `[${cls}]`;
                i = closeIdx + 1;
                continue;
            }
        }
        regexStr += escapeRegexChar(ch);
        i++;
    }
    regexStr += '$';
    try {
        return new RegExp(regexStr).test(normPath);
    }
    catch {
        return normPath === pattern;
    }
}
export function matchesAnyGlob(filePath, patterns) {
    if (!patterns || patterns.length === 0)
        return false;
    for (const p of patterns) {
        if (matchGlob(filePath, p))
            return true;
    }
    return false;
}
const KNOWN_CONFIG_KEYS = new Set([
    '$schema',
    'forbid',
    'allowOnly',
    'exclude',
    'includeTests',
    'includeTypeCycles',
    'maxCycles',
    'maxFileComplexity',
    'failOnRuleViolation',
]);
/**
 * Strictly parses and validates `.repoxray.json`. Throws `RepoXrayConfigError` on
 * malformed JSON or invalid rule schema so misconfigured CI gates NEVER silently pass.
 */
export function parseRepoXrayConfigStrict(rawContent, sourcePath = '.repoxray.json') {
    let parsed;
    try {
        parsed = JSON.parse(stripJsonc(rawContent));
    }
    catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new RepoXrayConfigError(`JSON parse error (${detail})`, sourcePath);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new RepoXrayConfigError('root value must be a JSON object', sourcePath);
    }
    const obj = parsed;
    for (const key of Object.keys(obj)) {
        if (!KNOWN_CONFIG_KEYS.has(key)) {
            throw new RepoXrayConfigError(`unknown configuration property "${key}"`, sourcePath);
        }
    }
    const cfg = {};
    if (obj.forbid !== undefined) {
        if (!Array.isArray(obj.forbid)) {
            throw new RepoXrayConfigError('"forbid" must be an array of { from, to } rules', sourcePath);
        }
        const forbid = [];
        obj.forbid.forEach((item, idx) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                throw new RepoXrayConfigError(`"forbid[${idx}]" must be an object`, sourcePath);
            }
            const r = item;
            if (typeof r.from !== 'string' || !r.from.trim()) {
                throw new RepoXrayConfigError(`"forbid[${idx}].from" must be a non-empty string`, sourcePath);
            }
            if (typeof r.to !== 'string' || !r.to.trim()) {
                throw new RepoXrayConfigError(`"forbid[${idx}].to" must be a non-empty string`, sourcePath);
            }
            if (r.name !== undefined && typeof r.name !== 'string') {
                throw new RepoXrayConfigError(`"forbid[${idx}].name" must be a string`, sourcePath);
            }
            if (r.reason !== undefined && typeof r.reason !== 'string') {
                throw new RepoXrayConfigError(`"forbid[${idx}].reason" must be a string`, sourcePath);
            }
            forbid.push({
                ...(typeof r.name === 'string' ? { name: r.name } : {}),
                from: r.from,
                to: r.to,
                ...(typeof r.reason === 'string' ? { reason: r.reason } : {}),
            });
        });
        cfg.forbid = forbid;
    }
    if (obj.allowOnly !== undefined) {
        if (!Array.isArray(obj.allowOnly)) {
            throw new RepoXrayConfigError('"allowOnly" must be an array of { from, allow } rules', sourcePath);
        }
        const allowOnly = [];
        obj.allowOnly.forEach((item, idx) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                throw new RepoXrayConfigError(`"allowOnly[${idx}]" must be an object`, sourcePath);
            }
            const r = item;
            if (typeof r.from !== 'string' || !r.from.trim()) {
                throw new RepoXrayConfigError(`"allowOnly[${idx}].from" must be a non-empty string`, sourcePath);
            }
            if (!Array.isArray(r.allow) ||
                r.allow.length === 0 ||
                !r.allow.every((x) => typeof x === 'string' && x.trim().length > 0)) {
                throw new RepoXrayConfigError(`"allowOnly[${idx}].allow" must be a non-empty array of strings`, sourcePath);
            }
            if (r.name !== undefined && typeof r.name !== 'string') {
                throw new RepoXrayConfigError(`"allowOnly[${idx}].name" must be a string`, sourcePath);
            }
            if (r.reason !== undefined && typeof r.reason !== 'string') {
                throw new RepoXrayConfigError(`"allowOnly[${idx}].reason" must be a string`, sourcePath);
            }
            allowOnly.push({
                ...(typeof r.name === 'string' ? { name: r.name } : {}),
                from: r.from,
                allow: r.allow,
                ...(typeof r.reason === 'string' ? { reason: r.reason } : {}),
            });
        });
        cfg.allowOnly = allowOnly;
    }
    if (obj.exclude !== undefined) {
        if (!Array.isArray(obj.exclude) ||
            !obj.exclude.every((x) => typeof x === 'string' && x.trim().length > 0)) {
            throw new RepoXrayConfigError('"exclude" must be an array of non-empty strings', sourcePath);
        }
        cfg.exclude = obj.exclude;
    }
    if (obj.includeTests !== undefined) {
        if (typeof obj.includeTests !== 'boolean') {
            throw new RepoXrayConfigError('"includeTests" must be a boolean', sourcePath);
        }
        cfg.includeTests = obj.includeTests;
    }
    if (obj.includeTypeCycles !== undefined) {
        if (typeof obj.includeTypeCycles !== 'boolean') {
            throw new RepoXrayConfigError('"includeTypeCycles" must be a boolean', sourcePath);
        }
        cfg.includeTypeCycles = obj.includeTypeCycles;
    }
    if (obj.maxCycles !== undefined) {
        if (typeof obj.maxCycles !== 'number' ||
            !Number.isInteger(obj.maxCycles) ||
            obj.maxCycles < 0) {
            throw new RepoXrayConfigError('"maxCycles" must be a non-negative integer', sourcePath);
        }
        cfg.maxCycles = obj.maxCycles;
    }
    if (obj.maxFileComplexity !== undefined) {
        if (typeof obj.maxFileComplexity !== 'number' ||
            !Number.isInteger(obj.maxFileComplexity) ||
            obj.maxFileComplexity < 1) {
            throw new RepoXrayConfigError('"maxFileComplexity" must be an integer >= 1', sourcePath);
        }
        cfg.maxFileComplexity = obj.maxFileComplexity;
    }
    if (obj.failOnRuleViolation !== undefined) {
        if (typeof obj.failOnRuleViolation !== 'boolean') {
            throw new RepoXrayConfigError('"failOnRuleViolation" must be a boolean', sourcePath);
        }
        cfg.failOnRuleViolation = obj.failOnRuleViolation;
    }
    return cfg;
}
export function parseRepoXrayConfig(rawContent, sourcePath = '.repoxray.json') {
    return parseRepoXrayConfigStrict(rawContent, sourcePath);
}
export function evaluateArchitectureRules(nodes, edges, cycles, config) {
    if (!config)
        return [];
    const violations = [];
    if (config.forbid && config.forbid.length > 0) {
        config.forbid.forEach((rule, idx) => {
            const ruleId = rule.name?.trim() || `forbid-${idx + 1}`;
            for (const edge of edges) {
                if (matchGlob(edge.from, rule.from) && matchGlob(edge.to, rule.to)) {
                    violations.push({
                        ruleId,
                        kind: 'forbid',
                        severity: 'error',
                        from: edge.from,
                        to: edge.to,
                        line: edge.line,
                        message: rule.reason ||
                            `Forbidden dependency: ${edge.from} -> ${edge.to} matches ${rule.from} -> ${rule.to}`,
                    });
                }
            }
        });
    }
    if (config.allowOnly && config.allowOnly.length > 0) {
        config.allowOnly.forEach((rule, idx) => {
            const ruleId = rule.name?.trim() || `allow-only-${idx + 1}`;
            for (const edge of edges) {
                if (!matchGlob(edge.from, rule.from))
                    continue;
                const allowed = rule.allow.some((pat) => matchGlob(edge.to, pat));
                if (!allowed) {
                    violations.push({
                        ruleId,
                        kind: 'allowOnly',
                        severity: 'error',
                        from: edge.from,
                        to: edge.to,
                        line: edge.line,
                        message: rule.reason ||
                            `Disallowed dependency: ${edge.from} -> ${edge.to} is outside allowOnly [${rule.allow.join(', ')}]`,
                    });
                }
            }
        });
    }
    if (typeof config.maxCycles === 'number' && cycles.length > config.maxCycles) {
        violations.push({
            ruleId: 'max-cycles',
            kind: 'maxCycles',
            severity: 'error',
            message: `Repository has ${cycles.length} runtime cycle(s), exceeding maxCycles=${config.maxCycles}`,
        });
    }
    if (typeof config.maxFileComplexity === 'number') {
        const limit = config.maxFileComplexity;
        for (const node of nodes) {
            if (node.complexity > limit) {
                violations.push({
                    ruleId: 'max-file-complexity',
                    kind: 'maxFileComplexity',
                    severity: 'warning',
                    from: node.path,
                    message: `Module ${node.path} has complexity ${node.complexity}, exceeding maxFileComplexity=${limit}`,
                });
            }
        }
    }
    violations.sort((a, b) => {
        if (a.ruleId !== b.ruleId)
            return a.ruleId < b.ruleId ? -1 : 1;
        const af = a.from ?? '';
        const bf = b.from ?? '';
        if (af !== bf)
            return af < bf ? -1 : 1;
        const at = a.to ?? '';
        const bt = b.to ?? '';
        if (at !== bt)
            return at < bt ? -1 : 1;
        return (a.line ?? 0) - (b.line ?? 0);
    });
    return violations;
}
