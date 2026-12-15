import { findNearestInAncestors, resolveEffectiveTsConfig, } from './configs.js';
import { isTestFile } from './lexer.js';
import { basenamePosix, dirnamePosix, isRelativeSpecifier, joinPosix, normalizeRepoPath, stripKnownExtension, } from './path_posix.js';
const TS_JS_EXTENSIONS = [
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '.d.ts',
];
const TS_JS_EXT_REMAP = {
    '.js': ['.ts', '.tsx', '.js', '.jsx', '.d.ts'],
    '.jsx': ['.tsx', '.jsx', '.ts', '.js'],
    '.mjs': ['.mts', '.mjs', '.ts', '.js'],
    '.cjs': ['.cts', '.cjs', '.ts', '.js'],
};
function probeTsJsTarget(candidateBase, allFileSet) {
    const norm = normalizeRepoPath(candidateBase);
    if (!norm)
        return null;
    if (allFileSet.has(norm)) {
        return norm;
    }
    for (const [ext, remaps] of Object.entries(TS_JS_EXT_REMAP)) {
        if (norm.endsWith(ext)) {
            const stem = norm.slice(0, norm.length - ext.length);
            for (const targetExt of remaps) {
                const candidate = `${stem}${targetExt}`;
                if (allFileSet.has(candidate)) {
                    return candidate;
                }
            }
            // Also check directory index if someone imported `./dir.js`? Unlikely, stop after stem checks
            return null;
        }
    }
    for (const ext of TS_JS_EXTENSIONS) {
        const candidate = `${norm}${ext}`;
        if (allFileSet.has(candidate)) {
            return candidate;
        }
    }
    for (const ext of TS_JS_EXTENSIONS) {
        const indexCandidate = joinPosix(norm, `index${ext}`);
        if (allFileSet.has(indexCandidate)) {
            return indexCandidate;
        }
    }
    return null;
}
function matchTsPaths(specifier, paths) {
    let bestPattern = null;
    let bestWildcardValue = '';
    let bestPrefixLen = -1;
    for (const pattern of Object.keys(paths)) {
        const starIdx = pattern.indexOf('*');
        if (starIdx < 0) {
            if (pattern === specifier) {
                bestPattern = pattern;
                bestWildcardValue = '';
                bestPrefixLen = pattern.length + 10000;
            }
            continue;
        }
        const prefix = pattern.slice(0, starIdx);
        const suffix = pattern.slice(starIdx + 1);
        if (specifier.startsWith(prefix) &&
            specifier.endsWith(suffix) &&
            specifier.length >= prefix.length + suffix.length) {
            if (prefix.length > bestPrefixLen) {
                bestPrefixLen = prefix.length;
                bestPattern = pattern;
                bestWildcardValue = specifier.slice(prefix.length, specifier.length - suffix.length);
            }
        }
    }
    if (!bestPattern)
        return [];
    return (paths[bestPattern] ?? []).map((target) => {
        const starPos = target.indexOf('*');
        if (starPos < 0)
            return target;
        const targetPrefix = target.slice(0, starPos);
        const targetSuffix = target.slice(starPos + 1);
        const cleanWildcard = targetSuffix.length > 0 && bestWildcardValue.endsWith(targetSuffix)
            ? bestWildcardValue.slice(0, bestWildcardValue.length - targetSuffix.length)
            : bestWildcardValue;
        return `${targetPrefix}${cleanWildcard}${targetSuffix}`;
    });
}
function externalPackageNameTsJs(specifier) {
    if (specifier.startsWith('node:'))
        return specifier;
    if (specifier.startsWith('@')) {
        const parts = specifier.split('/');
        return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
    }
    return specifier.split('/')[0] ?? specifier;
}
function resolveTsJsImport(fromPath, imp, configs, allFileSet, tsConfigCache) {
    const spec = imp.specifier.trim();
    if (!spec)
        return { targets: [] };
    const fromDir = dirnamePosix(fromPath);
    const baseDir = fromDir === '.' ? '' : fromDir;
    if (isRelativeSpecifier(spec)) {
        const resolved = probeTsJsTarget(joinPosix(baseDir || '.', spec), allFileSet);
        return resolved ? { targets: [resolved] } : { targets: [] };
    }
    if (spec.startsWith('/')) {
        const resolved = probeTsJsTarget(spec, allFileSet);
        return resolved ? { targets: [resolved] } : { targets: [] };
    }
    // Package subpath `#imports` via nearest package.json
    if (spec.startsWith('#')) {
        const nearestPkg = findNearestInAncestors(fromPath, configs.packageJsonsByDir);
        if (nearestPkg && Object.keys(nearestPkg.importsMap).length > 0) {
            const importCandidates = matchTsPaths(spec, nearestPkg.importsMap);
            for (const candidate of importCandidates) {
                const hit = probeTsJsTarget(candidate, allFileSet);
                if (hit)
                    return { targets: [hit] };
            }
        }
        return { targets: [] };
    }
    // Nearest tsconfig.json paths & baseUrl (memoized per tsconfig file)
    const nearestTs = findNearestInAncestors(fromPath, configs.tsConfigsByDir);
    if (nearestTs) {
        let eff = tsConfigCache.get(nearestTs.filePath);
        if (!eff) {
            eff = resolveEffectiveTsConfig(nearestTs, configs.tsConfigsByFile);
            tsConfigCache.set(nearestTs.filePath, eff);
        }
        const pathCandidates = matchTsPaths(spec, eff.paths);
        for (const candidate of pathCandidates) {
            const hit = probeTsJsTarget(candidate, allFileSet);
            if (hit)
                return { targets: [hit] };
        }
        if (eff.baseUrlDir !== undefined) {
            const hit = probeTsJsTarget(joinPosix(eff.baseUrlDir || '.', spec), allFileSet);
            if (hit)
                return { targets: [hit] };
        }
    }
    // Monorepo workspace package name match (supports package.json "exports" subpaths & wildcards)
    for (const [pkgName, pkgData] of configs.workspacePackagesByName) {
        if (spec === pkgName) {
            const exportCandidates = matchTsPaths('.', pkgData.exportsMap);
            for (const candidate of exportCandidates) {
                const hit = probeTsJsTarget(candidate, allFileSet);
                if (hit)
                    return { targets: [hit] };
            }
            for (const entry of pkgData.entryCandidates) {
                const hit = probeTsJsTarget(entry, allFileSet);
                if (hit)
                    return { targets: [hit] };
            }
        }
        else if (spec.startsWith(`${pkgName}/`)) {
            const sub = spec.slice(pkgName.length + 1);
            const subpathKey = `./${sub}`;
            const exportCandidates = matchTsPaths(subpathKey, pkgData.exportsMap);
            for (const candidate of exportCandidates) {
                const hit = probeTsJsTarget(candidate, allFileSet);
                if (hit)
                    return { targets: [hit] };
            }
            const hit = probeTsJsTarget(joinPosix(pkgData.dir || '.', sub), allFileSet);
            if (hit)
                return { targets: [hit] };
            const srcHit = probeTsJsTarget(joinPosix(pkgData.dir || '.', 'src', sub), allFileSet);
            if (srcHit)
                return { targets: [srcHit] };
        }
    }
    return { targets: [], external: externalPackageNameTsJs(spec) };
}
function probePythonModule(baseDir, modSegs, allFileSet) {
    if (modSegs.length === 0) {
        const init = joinPosix(baseDir, '__init__.py');
        return allFileSet.has(init) ? init : null;
    }
    const rel = joinPosix(baseDir, ...modSegs);
    for (const cand of [`${rel}.py`, `${rel}.pyi`, joinPosix(rel, '__init__.py')]) {
        const norm = normalizeRepoPath(cand);
        if (allFileSet.has(norm))
            return norm;
    }
    return null;
}
function resolvePythonTargetsAtRoot(rootDir, modSegs, symbols, allFileSet) {
    const directHit = probePythonModule(rootDir, modSegs, allFileSet);
    // If module resolves to a concrete non-package `.py`/`.pyi` file, all imported symbols come from that file.
    if (modSegs.length > 0 && directHit && !directHit.endsWith('/__init__.py') && directHit !== '__init__.py') {
        return [directHit];
    }
    if (symbols.length === 0) {
        return directHit ? [directHit] : [];
    }
    const hits = new Set();
    let needsPackageFallback = false;
    for (const sym of symbols) {
        if (!sym || sym === '*') {
            needsPackageFallback = true;
            continue;
        }
        const subHit = probePythonModule(rootDir, [...modSegs, sym], allFileSet);
        if (subHit) {
            hits.add(subHit);
        }
        else {
            needsPackageFallback = true;
        }
    }
    if (needsPackageFallback && directHit) {
        hits.add(directHit);
    }
    return Array.from(hits).sort();
}
function resolvePythonImport(fromPath, imp, configs, allFileSet) {
    const spec = imp.specifier.trim();
    if (!spec)
        return { targets: [] };
    let leadingDots = 0;
    while (leadingDots < spec.length && spec[leadingDots] === '.') {
        leadingDots++;
    }
    if (leadingDots > 0) {
        let dir = dirnamePosix(fromPath);
        if (dir === '.')
            dir = '';
        for (let step = 1; step < leadingDots; step++) {
            if (!dir)
                break;
            const parent = dirnamePosix(dir);
            dir = parent === '.' ? '' : parent;
        }
        const rest = spec.slice(leadingDots);
        const modSegs = rest ? rest.split('.').filter(Boolean) : [];
        const targets = resolvePythonTargetsAtRoot(dir, modSegs, imp.symbols, allFileSet);
        return { targets };
    }
    // Absolute Python import: check pyproject.toml roots, repo root, and `src/`
    const segs = spec.split('.').filter(Boolean);
    if (segs.length === 0)
        return { targets: [] };
    const searchRoots = [];
    const nearestPyproj = findNearestInAncestors(fromPath, configs.pyprojectsByDir);
    if (nearestPyproj) {
        for (const w of nearestPyproj.whereDirs) {
            searchRoots.push(normalizeRepoPath(joinPosix(nearestPyproj.dir || '.', w)));
        }
        if (nearestPyproj.srcLayout) {
            searchRoots.push(normalizeRepoPath(joinPosix(nearestPyproj.dir || '.', 'src')));
        }
        searchRoots.push(nearestPyproj.dir);
    }
    searchRoots.push('', 'src');
    const seenRoots = new Set();
    for (const root of searchRoots) {
        if (seenRoots.has(root))
            continue;
        seenRoots.add(root);
        const targets = resolvePythonTargetsAtRoot(root, segs, imp.symbols, allFileSet);
        if (targets.length > 0) {
            return { targets };
        }
    }
    return { targets: [], external: segs[0] };
}
function getRustSubmoduleDir(filePath) {
    const dir = dirnamePosix(filePath);
    const normDir = dir === '.' ? '' : dir;
    const base = basenamePosix(filePath);
    if (base === 'mod.rs' || base === 'lib.rs' || base === 'main.rs') {
        return normDir;
    }
    const stem = stripKnownExtension(base, ['.rs']);
    return joinPosix(normDir, stem);
}
function getRustCrateRootDir(fromPath, configs, allFileSet) {
    const cargo = findNearestInAncestors(fromPath, configs.cargoTomlsByDir);
    const crateDir = cargo?.dir ?? '';
    const rootFiles = [];
    if (cargo?.libPath) {
        const customLib = normalizeRepoPath(joinPosix(crateDir || '.', cargo.libPath));
        if (allFileSet.has(customLib)) {
            rootFiles.push(customLib);
            const sd = dirnamePosix(customLib);
            return { crateDir, srcDir: sd === '.' ? '' : sd, rootFiles };
        }
    }
    const srcPrefix = joinPosix(crateDir, 'src');
    for (const name of ['lib.rs', 'main.rs']) {
        const cand = normalizeRepoPath(joinPosix(srcPrefix, name));
        if (allFileSet.has(cand))
            rootFiles.push(cand);
    }
    if (rootFiles.length > 0) {
        return { crateDir, srcDir: normalizeRepoPath(srcPrefix), rootFiles };
    }
    for (const name of ['lib.rs', 'main.rs']) {
        const cand = normalizeRepoPath(joinPosix(crateDir, name));
        if (allFileSet.has(cand))
            rootFiles.push(cand);
    }
    return {
        crateDir,
        srcDir: allFileSet.has(normalizeRepoPath(joinPosix(srcPrefix, 'lib.rs')))
            ? normalizeRepoPath(srcPrefix)
            : crateDir,
        rootFiles,
    };
}
function probeRustModule(baseDir, segs, allFileSet) {
    if (segs.length === 0)
        return null;
    // Probe longest-to-shortest segment prefix because trailing segments can be item/symbol names
    for (let len = segs.length; len >= 1; len--) {
        const sub = segs.slice(0, len);
        const joined = normalizeRepoPath(joinPosix(baseDir, ...sub));
        const fileCand = `${joined}.rs`;
        if (allFileSet.has(fileCand))
            return fileCand;
        const modCand = normalizeRepoPath(joinPosix(joined, 'mod.rs'));
        if (allFileSet.has(modCand))
            return modCand;
    }
    return null;
}
function resolveRustImport(fromPath, imp, configs, allFileSet, rustModOverrides) {
    const spec = imp.specifier.trim();
    if (!spec)
        return { targets: [] };
    if (imp.kind === 'mod') {
        if (imp.modPathOverride) {
            const fromDir = dirnamePosix(fromPath);
            const overrideCand = normalizeRepoPath(joinPosix(fromDir === '.' ? '' : fromDir, imp.modPathOverride));
            if (allFileSet.has(overrideCand)) {
                return { targets: [overrideCand] };
            }
            const subOverride = normalizeRepoPath(joinPosix(getRustSubmoduleDir(fromPath), imp.modPathOverride));
            if (allFileSet.has(subOverride)) {
                return { targets: [subOverride] };
            }
        }
        const subDir = getRustSubmoduleDir(fromPath);
        const hit = probeRustModule(subDir, [spec], allFileSet);
        return hit ? { targets: [hit] } : { targets: [] };
    }
    const rawSegs = spec.split('::').filter(Boolean);
    if (rawSegs.length === 0)
        return { targets: [] };
    const crateInfo = getRustCrateRootDir(fromPath, configs, allFileSet);
    const first = rawSegs[0];
    if (first === 'crate') {
        const rest = rawSegs.slice(1).filter((s) => s !== '*');
        if (rest.length > 0) {
            const overrideHit = rustModOverrides.get(`${crateInfo.srcDir}\0${rest[0]}`);
            if (overrideHit)
                return { targets: [overrideHit] };
            const hit = probeRustModule(crateInfo.srcDir, rest, allFileSet);
            if (hit)
                return { targets: [hit] };
        }
        for (const rootFile of crateInfo.rootFiles) {
            if (rootFile !== fromPath)
                return { targets: [rootFile] };
        }
        return { targets: [] };
    }
    if (first === 'self') {
        const rest = rawSegs.slice(1).filter((s) => s !== '*');
        if (rest.length > 0) {
            const subDir = getRustSubmoduleDir(fromPath);
            const hit = probeRustModule(subDir, rest, allFileSet);
            if (hit && hit !== fromPath)
                return { targets: [hit] };
        }
        return { targets: [] };
    }
    if (first === 'super') {
        let superCount = 0;
        while (superCount < rawSegs.length && rawSegs[superCount] === 'super') {
            superCount++;
        }
        const rest = rawSegs.slice(superCount).filter((s) => s !== '*');
        let modDir = getRustSubmoduleDir(fromPath);
        for (let s = 0; s < superCount; s++) {
            if (!modDir)
                break;
            const parent = dirnamePosix(modDir);
            modDir = parent === '.' ? '' : parent;
        }
        if (rest.length > 0) {
            const hit = probeRustModule(modDir, rest, allFileSet);
            if (hit && hit !== fromPath)
                return { targets: [hit] };
        }
        // Target is the parent module file itself (e.g. `use super::*;`)
        if (modDir) {
            const fileCand = `${modDir}.rs`;
            if (allFileSet.has(fileCand) && fileCand !== fromPath)
                return { targets: [fileCand] };
            const modCand = normalizeRepoPath(joinPosix(modDir, 'mod.rs'));
            if (allFileSet.has(modCand) && modCand !== fromPath)
                return { targets: [modCand] };
        }
        for (const rootFile of crateInfo.rootFiles) {
            if (rootFile !== fromPath)
                return { targets: [rootFile] };
        }
        return { targets: [] };
    }
    // Check workspace Cargo.toml crate names ([lib] name or [package] name, hyphen normalized to underscore)
    const crateIdent = first.replace(/-/g, '_');
    for (const cargo of configs.cargoTomlsByDir.values()) {
        const libIdent = cargo.libName?.replace(/-/g, '_');
        const pkgIdent = cargo.packageName?.replace(/-/g, '_');
        if (libIdent === crateIdent || pkgIdent === crateIdent) {
            const customLib = cargo.libPath
                ? normalizeRepoPath(joinPosix(cargo.dir || '.', cargo.libPath))
                : null;
            const customLibDir = customLib
                ? (() => {
                    const d = dirnamePosix(customLib);
                    return d === '.' ? '' : d;
                })()
                : null;
            const targetSrc = customLibDir ?? normalizeRepoPath(joinPosix(cargo.dir, 'src'));
            const rest = rawSegs.slice(1).filter((s) => s !== '*');
            if (rest.length > 0) {
                const overrideHit = rustModOverrides.get(`${targetSrc}\0${rest[0]}`);
                if (overrideHit)
                    return { targets: [overrideHit] };
                const hit = probeRustModule(targetSrc, rest, allFileSet);
                if (hit)
                    return { targets: [hit] };
            }
            if (customLib && allFileSet.has(customLib)) {
                return { targets: [customLib] };
            }
            for (const name of ['lib.rs', 'main.rs']) {
                const cand = normalizeRepoPath(joinPosix(targetSrc, name));
                if (allFileSet.has(cand))
                    return { targets: [cand] };
            }
        }
    }
    return { targets: [], external: first };
}
/**
 * Picks a single canonical primary `.go` file for a Go package directory so
 * multi-file package imports stay O(N) instead of quadratic N x M all-pairs edges.
 * Same-package Go sibling propagation in `blast.ts` preserves full transitive blast radius.
 */
function pickCanonicalGoPackageFile(pkgDir, files, fromPath) {
    const candidates = files.filter((f) => f !== fromPath);
    if (candidates.length === 0)
        return null;
    const pkgBase = pkgDir ? basenamePosix(pkgDir).toLowerCase() : '';
    if (pkgBase) {
        const matchingPkg = candidates.find((f) => basenamePosix(f).toLowerCase() === `${pkgBase}.go`);
        if (matchingPkg)
            return matchingPkg;
    }
    const mainFile = candidates.find((f) => basenamePosix(f).toLowerCase() === 'main.go');
    if (mainFile)
        return mainFile;
    const docFile = candidates.find((f) => basenamePosix(f).toLowerCase() === 'doc.go');
    if (docFile)
        return docFile;
    return candidates[0];
}
function resolveGoImportInMod(spec, fromPath, goMod, goNonTestByDir) {
    // Check `replace` directives first (longest match)
    let matchedReplaceDir = null;
    let bestReplaceLen = -1;
    for (const rep of goMod.replaces) {
        if (spec === rep.oldPath || spec.startsWith(`${rep.oldPath}/`)) {
            if (rep.oldPath.length > bestReplaceLen && rep.isLocalPath) {
                bestReplaceLen = rep.oldPath.length;
                const suffix = spec.slice(rep.oldPath.length).replace(/^\//, '');
                const repBase = normalizeRepoPath(joinPosix(goMod.dir || '.', rep.newPath));
                matchedReplaceDir = normalizeRepoPath(joinPosix(repBase, suffix));
            }
        }
    }
    if (matchedReplaceDir !== null) {
        const files = goNonTestByDir.get(matchedReplaceDir);
        if (files && files.length > 0) {
            return pickCanonicalGoPackageFile(matchedReplaceDir, files, fromPath);
        }
    }
    if (goMod.modulePath &&
        (spec === goMod.modulePath || spec.startsWith(`${goMod.modulePath}/`))) {
        const suffix = spec.slice(goMod.modulePath.length).replace(/^\//, '');
        const pkgDir = normalizeRepoPath(joinPosix(goMod.dir || '.', suffix));
        const files = goNonTestByDir.get(pkgDir);
        if (files && files.length > 0) {
            return pickCanonicalGoPackageFile(pkgDir, files, fromPath);
        }
    }
    return null;
}
function resolveGoImport(fromPath, imp, configs, goNonTestByDir) {
    const spec = imp.specifier.trim();
    if (!spec)
        return { targets: [] };
    const goMod = findNearestInAncestors(fromPath, configs.goModsByDir);
    if (goMod) {
        const hit = resolveGoImportInMod(spec, fromPath, goMod, goNonTestByDir);
        if (hit)
            return { targets: [hit] };
        // Spec matches current module but directory has no tracked Go files
        if (goMod.modulePath && (spec === goMod.modulePath || spec.startsWith(`${goMod.modulePath}/`))) {
            return { targets: [] };
        }
    }
    // Check nearest `go.work` workspace replaces & `use` modules
    const goWork = findNearestInAncestors(fromPath, configs.goWorksByDir);
    if (goWork) {
        const workReplaceHit = resolveGoImportInMod(spec, fromPath, { dir: goWork.dir, modulePath: '', replaces: goWork.replaces }, goNonTestByDir);
        if (workReplaceHit)
            return { targets: [workReplaceHit] };
        for (const useDir of goWork.useDirs) {
            const mod = configs.goModsByDir.get(useDir);
            if (!mod)
                continue;
            const hit = resolveGoImportInMod(spec, fromPath, mod, goNonTestByDir);
            if (hit)
                return { targets: [hit] };
        }
    }
    // Fallback across other repo go.mod modules (multi-module monorepo)
    for (const mod of configs.goModsByDir.values()) {
        if (mod === goMod)
            continue;
        const hit = resolveGoImportInMod(spec, fromPath, mod, goNonTestByDir);
        if (hit)
            return { targets: [hit] };
    }
    // Relative Go import fallback (rare)
    if (isRelativeSpecifier(spec)) {
        const fromDir = dirnamePosix(fromPath);
        const pkgDir = normalizeRepoPath(joinPosix(fromDir === '.' ? '' : fromDir, spec));
        const files = goNonTestByDir.get(pkgDir);
        if (files && files.length > 0) {
            const hit = pickCanonicalGoPackageFile(pkgDir, files, fromPath);
            return hit ? { targets: [hit] } : { targets: [] };
        }
        return { targets: [] };
    }
    return { targets: [], external: spec };
}
export function resolveDependencies(parsedFiles, allRepoPaths, configs) {
    const allFileSet = new Set(allRepoPaths.map(normalizeRepoPath));
    const goNonTestByDir = new Map();
    const rustModOverrides = new Map();
    for (const p of parsedFiles) {
        if (p.language === 'go' && !isTestFile(p.path, 'go')) {
            const d = dirnamePosix(p.path);
            const dir = d === '.' ? '' : d;
            const list = goNonTestByDir.get(dir) ?? [];
            list.push(p.path);
            goNonTestByDir.set(dir, list);
        }
        else if (p.language === 'rust') {
            const ownerDirRaw = dirnamePosix(p.path);
            const ownerDir = ownerDirRaw === '.' ? '' : ownerDirRaw;
            for (const imp of p.imports) {
                if (imp.kind === 'mod' && imp.modPathOverride) {
                    const cand = normalizeRepoPath(joinPosix(ownerDir || '.', imp.modPathOverride));
                    if (allFileSet.has(cand)) {
                        rustModOverrides.set(`${ownerDir}\0${imp.specifier}`, cand);
                    }
                }
            }
        }
    }
    for (const list of goNonTestByDir.values()) {
        list.sort();
    }
    const edgeDedup = new Set();
    const edges = [];
    const externalByFile = new Map();
    const tsConfigCache = new Map();
    for (const file of parsedFiles) {
        const externals = new Set();
        for (const imp of file.imports) {
            let res;
            switch (file.language) {
                case 'typescript':
                case 'javascript':
                    res = resolveTsJsImport(file.path, imp, configs, allFileSet, tsConfigCache);
                    break;
                case 'python':
                    res = resolvePythonImport(file.path, imp, configs, allFileSet);
                    break;
                case 'rust':
                    res = resolveRustImport(file.path, imp, configs, allFileSet, rustModOverrides);
                    break;
                case 'go':
                    res = resolveGoImport(file.path, imp, configs, goNonTestByDir);
                    break;
            }
            for (const target of res.targets) {
                // Avoid accidental self-edges unless explicitly written as a real self-import
                const key = `${file.path}\0${target}\0${imp.kind}\0${imp.line}`;
                if (!edgeDedup.has(key)) {
                    edgeDedup.add(key);
                    edges.push({
                        from: file.path,
                        to: target,
                        specifier: imp.specifier,
                        kind: imp.kind,
                        line: imp.line,
                        isTypeOnly: imp.isTypeOnly,
                        inCycle: false,
                    });
                }
            }
            if (res.external) {
                externals.add(res.external);
            }
        }
        externalByFile.set(file.path, Array.from(externals).sort());
    }
    edges.sort((a, b) => {
        if (a.from !== b.from)
            return a.from < b.from ? -1 : 1;
        if (a.to !== b.to)
            return a.to < b.to ? -1 : 1;
        if (a.line !== b.line)
            return a.line - b.line;
        return a.specifier < b.specifier ? -1 : a.specifier > b.specifier ? 1 : 0;
    });
    return { edges, externalByFile };
}
