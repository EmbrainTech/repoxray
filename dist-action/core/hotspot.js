import { normalizeRepoPath } from './path_posix.js';
const MS_PER_DAY = 86_400_000;
const DECAY_HALF_SCALE_DAYS = 30;
const MAX_COCHANGE_FILES_PER_COMMIT = 30;
const HOTSPOT_SATURATION_K = 18;
/**
 * Frequency damping ensures single-commit freshly created files are never inflated
 * to 100.0 hotspots, while genuinely churned files (3+ commits) scale smoothly.
 */
function commitFrequencyDamping(commits) {
    if (commits <= 0)
        return 0;
    if (commits === 1)
        return 0.18;
    if (commits === 2)
        return 0.55;
    return Math.min(1, 0.75 + (commits - 3) * 0.0833333333);
}
export function analyzeCommits(commits, files, nowMs) {
    if (!commits || commits.length === 0) {
        return {
            totalCommitsAnalyzed: 0,
            historyStatus: 'unavailable',
            hotspots: [],
            coChanges: [],
            busFactorWarnings: [],
        };
    }
    const trackedSet = new Set(files.map(normalizeRepoPath).filter(Boolean));
    const filterByTracked = trackedSet.size > 0;
    let maxCommitTs = 0;
    for (const c of commits) {
        if (Number.isFinite(c.timestampMs) && c.timestampMs > maxCommitTs) {
            maxCommitTs = c.timestampMs;
        }
    }
    const refNowMs = nowMs ?? (maxCommitTs > 0 ? maxCommitTs : Date.now());
    const accums = new Map();
    const pairCounts = new Map();
    for (const commit of commits) {
        const author = (commit.author || 'unknown').trim() || 'unknown';
        const ts = Number.isFinite(commit.timestampMs) ? commit.timestampMs : refNowMs;
        const ageDays = Math.max(0, (refNowMs - ts) / MS_PER_DAY);
        const recencyWeight = Math.exp(-ageDays / DECAY_HALF_SCALE_DAYS);
        const touchedInCommit = new Set();
        for (const entry of commit.files) {
            const path = normalizeRepoPath(entry.path);
            if (!path)
                continue;
            if (filterByTracked && !trackedSet.has(path))
                continue;
            touchedInCommit.add(path);
            const added = Math.max(0, Number.isFinite(entry.added) ? entry.added : 0);
            const deleted = Math.max(0, Number.isFinite(entry.deleted) ? entry.deleted : 0);
            let acc = accums.get(path);
            if (!acc) {
                acc = {
                    commits: 0,
                    linesAdded: 0,
                    linesDeleted: 0,
                    weightedRaw: 0,
                    authors: new Map(),
                };
                accums.set(path, acc);
            }
            acc.linesAdded += added;
            acc.linesDeleted += deleted;
            acc.weightedRaw += (1 + Math.log1p(added + deleted)) * recencyWeight;
        }
        const sortedTouched = Array.from(touchedInCommit).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
        for (const path of sortedTouched) {
            const acc = accums.get(path);
            acc.commits += 1;
            acc.authors.set(author, (acc.authors.get(author) ?? 0) + 1);
        }
        if (sortedTouched.length >= 2 &&
            sortedTouched.length <= MAX_COCHANGE_FILES_PER_COMMIT) {
            for (let i = 0; i < sortedTouched.length; i++) {
                for (let j = i + 1; j < sortedTouched.length; j++) {
                    const key = `${sortedTouched[i]}\0${sortedTouched[j]}`;
                    pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
                }
            }
        }
    }
    const hotspots = [];
    for (const [path, acc] of accums) {
        let topAuthor = 'unknown';
        let topAuthorCommits = 0;
        const sortedAuthors = Array.from(acc.authors.entries()).sort((a, b) => {
            if (b[1] !== a[1])
                return b[1] - a[1];
            return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
        });
        if (sortedAuthors.length > 0) {
            topAuthor = sortedAuthors[0][0];
            topAuthorCommits = sortedAuthors[0][1];
        }
        const topAuthorShare = acc.commits > 0
            ? Math.round((topAuthorCommits / acc.commits) * 10000) / 10000
            : 0;
        const effectiveRaw = acc.weightedRaw * commitFrequencyDamping(acc.commits);
        const hotspotScore = effectiveRaw > 0
            ? Math.min(100, Math.round((1 - Math.exp(-effectiveRaw / HOTSPOT_SATURATION_K)) * 10000) / 100)
            : 0;
        hotspots.push({
            path,
            commits: acc.commits,
            linesAdded: acc.linesAdded,
            linesDeleted: acc.linesDeleted,
            churn: acc.linesAdded + acc.linesDeleted,
            hotspotScore,
            distinctAuthors: acc.authors.size,
            topAuthor,
            topAuthorShare,
            busFactorRisk: acc.commits >= 3 && topAuthorShare >= 0.8,
        });
    }
    hotspots.sort((a, b) => {
        if (b.hotspotScore !== a.hotspotScore)
            return b.hotspotScore - a.hotspotScore;
        if (b.commits !== a.commits)
            return b.commits - a.commits;
        if (b.churn !== a.churn)
            return b.churn - a.churn;
        return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
    const coChanges = [];
    for (const [key, sharedCommits] of pairCounts) {
        if (sharedCommits < 2)
            continue;
        const sep = key.indexOf('\0');
        const fileA = key.slice(0, sep);
        const fileB = key.slice(sep + 1);
        const commitsA = accums.get(fileA)?.commits ?? 0;
        const commitsB = accums.get(fileB)?.commits ?? 0;
        const denom = Math.min(commitsA, commitsB);
        if (denom <= 0)
            continue;
        const coupling = Math.min(1, Math.round((sharedCommits / denom) * 10000) / 10000);
        coChanges.push({
            fileA,
            fileB,
            sharedCommits,
            coupling,
        });
    }
    coChanges.sort((a, b) => {
        if (b.coupling !== a.coupling)
            return b.coupling - a.coupling;
        if (b.sharedCommits !== a.sharedCommits)
            return b.sharedCommits - a.sharedCommits;
        if (a.fileA !== b.fileA)
            return a.fileA < b.fileA ? -1 : 1;
        return a.fileB < b.fileB ? -1 : a.fileB > b.fileB ? 1 : 0;
    });
    const busFactorWarnings = hotspots.filter((h) => h.busFactorRisk);
    return {
        totalCommitsAnalyzed: commits.length,
        historyStatus: 'complete',
        hotspots,
        coChanges,
        busFactorWarnings,
    };
}
