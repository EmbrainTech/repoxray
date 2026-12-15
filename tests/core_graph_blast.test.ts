import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeRepository,
  computeBlastRadius,
  computeCycleDelta,
  renderSvgCard,
  type CommitRecord,
  type FileInput,
} from '../src/core/index.js';

function countTagBalance(svg: string): number {
  // Strip XML declaration/comments/style contents before checking tag balance
  const cleaned = svg
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '<style></style>');

  const tagRegex = /<\/?([A-Za-z_][A-Za-z0-9:_-]*)[^>]*?>/g;
  const stack: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(cleaned)) !== null) {
    const full = match[0];
    const tag = match[1];
    if (full.startsWith('</')) {
      const top = stack.pop();
      assert.equal(top, tag, `Mismatched closing tag </${tag}> (expected </${top ?? 'NONE'}>)`);
    } else if (!full.endsWith('/>')) {
      stack.push(tag);
    }
  }
  return stack.length;
}

describe('core_graph_blast: iterative Tarjan SCC & cycle delta', () => {
  it('handles a 2,000-node linear dependency chain without stack overflow', () => {
    const files: FileInput[] = [];
    for (let i = 0; i < 2000; i++) {
      const name = `src/n${String(i).padStart(4, '0')}.ts`;
      const next = i < 1999 ? `import { v } from './n${String(i + 1).padStart(4, '0')}.js';\nexport const v = ${i} + v;` : `export const v = ${i};`;
      files.push({ path: name, content: next });
    }

    const report = analyzeRepository(files, []);
    assert.equal(report.nodes.length, 2000);
    assert.equal(report.edges.length, 1999);
    assert.equal(report.cycles.length, 0);
  });

  it('detects multi-node SCCs, self-loops, and computes canonical cycleDelta', () => {
    const baseFiles: FileInput[] = [
      { path: 'src/a.ts', content: "import { b } from './b.js'; export const a = b;" },
      { path: 'src/b.ts', content: "import { a } from './a.js'; export const b = a;" },
      { path: 'src/c.ts', content: "import { d } from './d.js'; export const c = d;" },
      { path: 'src/d.ts', content: "import { c } from './c.js'; export const d = c;" },
      { path: 'src/e.ts', content: 'export const e = 1;' },
      { path: 'src/f.ts', content: 'export const f = 2;' },
    ];
    const headFiles: FileInput[] = [
      { path: 'src/a.ts', content: "import { b } from './b.js'; export const a = b;" },
      { path: 'src/b.ts', content: "import { a } from './a.js'; export const b = a;" },
      { path: 'src/c.ts', content: "import { d } from './d.js'; export const c = d;" },
      { path: 'src/d.ts', content: 'export const d = 1;' },
      { path: 'src/e.ts', content: "import { f } from './f.js'; export const e = f;" },
      { path: 'src/f.ts', content: "import { e } from './e.js'; export const f = e;" },
      { path: 'src/self.ts', content: "import { s } from './self.js'; export const s = 1;" },
    ];

    const base = analyzeRepository(baseFiles, []);
    const head = analyzeRepository(headFiles, []);

    assert.equal(base.cycles.length, 2);
    assert.equal(head.cycles.length, 3);
    assert.ok(head.cycles.some((c) => c.isSelfLoop && c.nodes.includes('src/self.ts')));

    const delta = computeCycleDelta(base.cycles, head.cycles);
    assert.equal(delta.persisting.length, 1);
    assert.deepEqual(delta.persisting[0].nodes, ['src/a.ts', 'src/b.ts']);
    assert.equal(delta.resolved.length, 1);
    assert.deepEqual(delta.resolved[0].nodes, ['src/c.ts', 'src/d.ts']);
    assert.equal(delta.added.length, 2);
  });
});

describe('core_graph_blast: Git hotspots, co-change, bus-factor & Go propagation', () => {
  it('computes hotspot scores, busFactorRisk, co-change coupling, and unavailable status on empty commits', () => {
    const files: FileInput[] = [
      { path: 'src/hot.ts', content: 'export const h = 1;' },
      { path: 'src/pair.ts', content: 'export const p = 2;' },
      { path: 'src/safe.ts', content: 'export const s = 3;' },
    ];

    const emptyReport = analyzeRepository(files, []);
    assert.equal(emptyReport.hotspots.historyStatus, 'unavailable');

    const nowMs = Date.UTC(2026, 11, 15, 12, 0, 0);
    const dayMs = 86_400_000;
    const commits: CommitRecord[] = [
      {
        sha: 'c1',
        author: 'Alice',
        timestampMs: nowMs - 1 * dayMs,
        files: [
          { path: 'src/hot.ts', added: 50, deleted: 10 },
          { path: 'src/pair.ts', added: 20, deleted: 5 },
        ],
      },
      {
        sha: 'c2',
        author: 'Alice',
        timestampMs: nowMs - 2 * dayMs,
        files: [
          { path: 'src/hot.ts', added: 40, deleted: 15 },
          { path: 'src/pair.ts', added: 10, deleted: 2 },
        ],
      },
      {
        sha: 'c3',
        author: 'Alice',
        timestampMs: nowMs - 3 * dayMs,
        files: [{ path: 'src/hot.ts', added: 30, deleted: 5 }],
      },
      {
        sha: 'c4',
        author: 'Bob',
        timestampMs: nowMs - 90 * dayMs,
        files: [{ path: 'src/safe.ts', added: 5, deleted: 1 }],
      },
      {
        sha: 'c5',
        author: 'Carol',
        timestampMs: nowMs - 91 * dayMs,
        files: [{ path: 'src/safe.ts', added: 5, deleted: 1 }],
      },
      {
        sha: 'c6',
        author: 'Dave',
        timestampMs: nowMs - 92 * dayMs,
        files: [{ path: 'src/safe.ts', added: 5, deleted: 1 }],
      },
    ];

    const report = analyzeRepository(files, commits, { nowMs });
    assert.equal(report.hotspots.historyStatus, 'complete');
    assert.equal(report.hotspots.totalCommitsAnalyzed, 6);

    const hot = report.hotspots.hotspots.find((h) => h.path === 'src/hot.ts');
    const safe = report.hotspots.hotspots.find((h) => h.path === 'src/safe.ts');
    assert.ok(hot);
    assert.ok(safe);
    assert.equal(hot.busFactorRisk, true);
    assert.equal(hot.topAuthor, 'Alice');
    assert.equal(hot.topAuthorShare, 1);
    assert.equal(safe.busFactorRisk, false);
    assert.ok(hot.hotspotScore > safe.hotspotScore);

    const co = report.hotspots.coChanges.find(
      (c) => (c.fileA === 'src/hot.ts' && c.fileB === 'src/pair.ts') || (c.fileA === 'src/pair.ts' && c.fileB === 'src/hot.ts'),
    );
    assert.ok(co);
    assert.equal(co.sharedCommits, 2);
    assert.equal(co.coupling, 1);
  });

  it('propagates blast radius across same-package Go sibling files without creating intra-package cycles', () => {
    const files: FileInput[] = [
      { path: 'go.mod', content: 'module example.com/app\n\ngo 1.24\n' },
      { path: 'pkg/util/a.go', content: 'package util\nfunc A() int { return 1 }\n' },
      { path: 'pkg/util/b.go', content: 'package util\nfunc B() int { return A() + 1 }\n' },
      { path: 'cmd/main.go', content: 'package main\nimport "example.com/app/pkg/util"\nfunc main() { _ = util.B() }\n' },
    ];

    const report = analyzeRepository(files, []);
    assert.equal(report.cycles.length, 0);

    const blast = computeBlastRadius(report, ['pkg/util/a.go']);
    const impactedSet = new Set([
      ...blast.changedFiles,
      ...blast.directDependents,
      ...blast.transitiveDependents.map((t) => t.path),
    ]);
    assert.ok(impactedSet.has('pkg/util/a.go'));
    assert.ok(impactedSet.has('pkg/util/b.go'));
    assert.ok(impactedSet.has('cmd/main.go'));
    assert.equal(blast.totalImpactedCount, 3);
  });
});

describe('core_graph_blast: deterministic riskScore & Camo-safe SVG card', () => {
  it('computes exact deterministic riskScore and riskTier per SPEC formula', () => {
    const files: FileInput[] = [
      { path: 'src/core.ts', content: "import { c2 } from './cyc.js'; export const x = c2;" },
      { path: 'src/cyc.ts', content: "import { x } from './core.js'; export const c2 = x;" },
      { path: 'src/mid.ts', content: "import { x } from './core.js'; export const m = x;" },
      { path: 'src/top.ts', content: "import { m } from './mid.js'; export const t = m;" },
      { path: 'src/leaf.ts', content: 'export const l = 1;' },
    ];
    const nowMs = Date.UTC(2026, 11, 15, 0, 0, 0);
    const commits: CommitRecord[] = [
      { sha: '1', author: 'Alice', timestampMs: nowMs - 1000, files: [{ path: 'src/core.ts', added: 100, deleted: 20 }] },
      { sha: '2', author: 'Alice', timestampMs: nowMs - 2000, files: [{ path: 'src/core.ts', added: 50, deleted: 10 }] },
      { sha: '3', author: 'Alice', timestampMs: nowMs - 3000, files: [{ path: 'src/core.ts', added: 30, deleted: 5 }] },
    ];

    const base = analyzeRepository(files.slice(2), commits, { nowMs });
    const head = analyzeRepository(files, commits, { nowMs });
    const blast = computeBlastRadius(head, ['src/core.ts'], base);

    // Recompute expected riskScore directly from SPEC §4.1 formula
    const reachScore = Math.min(45, (blast.impactedRatioPercent / 100) * 60 + Math.min(20, blast.transitiveDependents.length * 1.5));
    const hotspotScore = Math.min(25, blast.touchedHotspots.reduce((s, h) => s + h.hotspotScore * 0.25, 0));
    const touchedCycleFiles = blast.changedFiles.filter((p) => head.nodes.find((n) => n.path === p)?.cycleId !== null).length;
    const cycleScore = Math.min(20, (blast.cycleDelta ? blast.cycleDelta.added.length * 10 : 0) + touchedCycleFiles * 4);
    const busFactorScore = Math.min(10, blast.busFactorAlerts.length * 5);
    const expectedScore = Math.round(Math.min(100, reachScore + hotspotScore + cycleScore + busFactorScore));

    assert.equal(blast.riskScore, expectedScore);
    const expectedTier =
      expectedScore >= 75 ? 'CRITICAL' : expectedScore >= 50 ? 'HIGH' : expectedScore >= 25 ? 'MEDIUM' : 'LOW';
    assert.equal(blast.riskTier, expectedTier);
  });

  it('renders valid Camo-safe SVG with adaptive dark mode, zero script/foreignObject/hardcoded fill overrides, and XML escaping', () => {
    const files: FileInput[] = [];
    for (let i = 0; i < 12; i++) {
      const imp = i > 0 ? `import { v${i - 1} } from './m${i - 1}.js';\n` : '';
      files.push({ path: `src/pkg${i % 3}/m${i}.ts`, content: `${imp}export const v${i} = ${i};` });
    }
    const report = analyzeRepository(files, [], { repoName: 'EmbrainTech/<unsafe>&"demo"' });

    const svgAuto = renderSvgCard(report, {
      theme: 'auto',
      title: 'Repo <X> & "Ray"',
      maxVisibleNodes: 6,
    });

    assert.match(svgAuto, /^<svg[\s>]/);
    assert.match(svgAuto, /<\/svg>\s*$/);
    assert.equal(/<script/i.test(svgAuto), false);
    assert.equal(/<foreignObject/i.test(svgAuto), false);
    assert.equal(/\son[a-z]+\s*=/i.test(svgAuto), false);
    assert.equal(/@import\s+/i.test(svgAuto), false);
    assert.match(svgAuto, /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/);

    // Zero hardcoded hex/rgb fill or stroke presentation attributes on SVG shape elements
    const shapeTags = svgAuto.match(/<(?:rect|circle|ellipse|polygon|polyline|line|path|text)\b[^>]*>/gi) ?? [];
    for (const tag of shapeTags) {
      assert.equal(/\s(?:fill|stroke)\s*=\s*['"]\s*(?:#|rgb|hsl)/i.test(tag), false, `Found hardcoded presentation attribute on ${tag}`);
    }

    // Special XML characters must be escaped
    assert.equal(svgAuto.includes('<unsafe>'), false);
    assert.equal(svgAuto.includes('<X>'), false);
    assert.ok(svgAuto.includes('&lt;X&gt;'));

    // Balanced XML tag structure
    assert.equal(countTagBalance(svgAuto), 0);

    // Light and dark explicit modes also render valid balanced SVGs
    for (const theme of ['light', 'dark'] as const) {
      const themed = renderSvgCard(report, { theme });
      assert.equal(countTagBalance(themed), 0);
    }
  });
});
