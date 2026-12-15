import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  analyzeRepository,
  computeBlastRadius,
  exportBlastMermaid,
  exportMermaidDiagram,
  exportSarifReport,
  exportShieldsBadgeJson,
  exportStandaloneHtml,
  parseSourceFile,
  renderArchitectureSvg,
  truncateMiddle,
  type CommitRecord,
  type FileInput,
} from '../src/core/index.js';
import { formatStickyPrComment, upsertPrComment, STICKY_COMMENT_MARKER } from '../src/action/index.js';
import { filePriorityRank } from '../src/browser/github_client.js';
import { classifyBlastEdge } from '../src/browser/renderer.js';
import { deduplicateBlastItems, parseUploadedReportJson } from '../src/browser/main.js';

function resolveRepoRoot(): string {
  const oneUp = path.resolve(import.meta.dirname, '..');
  if (fs.existsSync(path.join(oneUp, 'package.json'))) return oneUp;
  const twoUp = path.resolve(import.meta.dirname, '../..');
  if (fs.existsSync(path.join(twoUp, 'package.json'))) return twoUp;
  return process.cwd();
}

const REPO_ROOT = resolveRepoRoot();
const CLI_PATH = path.join(REPO_ROOT, 'dist', 'cli.js');

describe('upgrade_v2: TS/JS parser & config accuracy', () => {
  it('extracts export type aliases, marks inline import { type A } as type-only, and handles dynamic import attributes', () => {
    const files: FileInput[] = [
      {
        path: 'src/a.ts',
        content: [
          "import { type Foo, type Bar as Baz } from './b.js';",
          "const load = () => import('./c.js', { with: { type: 'json' } });",
          'export type MyAlias = Foo & Baz;',
          'export const run = () => load();',
        ].join('\n'),
      },
      {
        path: 'src/b.ts',
        content: [
          "import { run } from './a.js';",
          'export type Foo = { x: number };',
          'export type Bar = { y: string };',
          'export const callA = () => run();',
        ].join('\n'),
      },
      {
        path: 'src/c.ts',
        content: 'export default { ok: true };',
      },
    ];

    const parsedA = parseSourceFile(files[0]);
    const parsedB = parseSourceFile(files[1]);
    assert.ok(parsedA && parsedB);
    assert.ok(parsedA.exports.includes('MyAlias'), 'export type MyAlias must be extracted');
    assert.ok(parsedB.exports.includes('Foo') && parsedB.exports.includes('Bar'));

    const impB = parsedA.imports.find((i) => i.specifier === './b.js');
    assert.equal(impB?.isTypeOnly, true, 'inline all-type import must set isTypeOnly=true');
    const impC = parsedA.imports.find((i) => i.specifier === './c.js');
    assert.equal(impC?.kind, 'dynamic', 'dynamic import with attributes must be captured');

    // Runtime cycle separation: a -> b is type-only, b -> a is runtime => 0 runtime cycles, 1 type-only cycle
    const report = analyzeRepository(files, []);
    assert.equal(report.cycles.length, 0);
    assert.equal(report.typeOnlyCycles.length, 1);
    assert.equal(report.summary.typeOnlyCycleCount, 1);

    // Explicit includeTypeCycles=true includes it
    const withTypeCycles = analyzeRepository(files, [], { includeTypeCycles: true });
    assert.equal(withTypeCycles.cycles.length, 1);
  });

  it('supports package.json exports/imports (#subpath), TS 5.5 ${configDir}, and avoids fixture package shadowing', () => {
    const files: FileInput[] = [
      {
        path: 'tsconfig.base.json',
        content: JSON.stringify({
          compilerOptions: {
            paths: { '@local/*': ['${configDir}/src/*'] },
          },
        }),
      },
      {
        path: 'packages/core/tsconfig.json',
        content: JSON.stringify({ extends: '../../tsconfig.base.json' }),
      },
      {
        path: 'packages/core/package.json',
        content: JSON.stringify({
          name: '@acme/core',
          exports: {
            '.': { types: './dist/index.d.ts', import: './dist/index.js' },
            './utils/*': './dist/utils/*.js',
          },
          imports: {
            '#internal/*': './src/internal/*.js',
          },
        }),
      },
      {
        // Fixture package with same name must NOT shadow real workspace package
        path: 'packages/core/tests/fixtures/package.json',
        content: JSON.stringify({ name: '@acme/core', main: './fake.js' }),
      },
      { path: 'packages/core/src/index.ts', content: "import { secret } from '#internal/sec.js';\nexport const v = secret;\n" },
      { path: 'packages/core/src/internal/sec.ts', content: 'export const secret = 42;\n' },
      { path: 'packages/core/src/utils/math.ts', content: "import { v } from '@local/index.js';\nexport const add = (x: number) => x + v;\n" },
      {
        path: 'packages/app/src/main.ts',
        content: "import { v } from '@acme/core';\nimport { add } from '@acme/core/utils/math';\nexport const out = add(v);\n",
      },
    ];

    const report = analyzeRepository(files, []);
    assert.ok(report.edges.some((e) => e.from === 'packages/core/src/index.ts' && e.to === 'packages/core/src/internal/sec.ts'));
    assert.ok(report.edges.some((e) => e.from === 'packages/core/src/utils/math.ts' && e.to === 'packages/core/src/index.ts'));
    assert.ok(report.edges.some((e) => e.from === 'packages/app/src/main.ts' && e.to === 'packages/core/src/index.ts'));
    assert.ok(report.edges.some((e) => e.from === 'packages/app/src/main.ts' && e.to === 'packages/core/src/utils/math.ts'));
  });
});

describe('upgrade_v2: Python TYPE_CHECKING, Rust 2024 & Go go.work', () => {
  it('marks Python if TYPE_CHECKING / typing.TYPE_CHECKING / t.TYPE_CHECKING imports as type-only', () => {
    const files: FileInput[] = [
      { path: 'pkg/__init__.py', content: '' },
      {
        path: 'pkg/app.py',
        content: [
          'import typing as t',
          'from .blueprints import Blueprint',
          '',
          'if t.TYPE_CHECKING:',
          '    from .ctx import AppContext',
          '',
          'class App:',
          '    pass',
        ].join('\n'),
      },
      {
        path: 'pkg/ctx.py',
        content: [
          'from typing import TYPE_CHECKING',
          'from .app import App',
          'if TYPE_CHECKING:',
          '    from .blueprints import Blueprint',
          '',
          'class AppContext:',
          '    pass',
        ].join('\n'),
      },
      {
        path: 'pkg/blueprints.py',
        content: 'class Blueprint:\n    pass\n',
      },
    ];

    const report = analyzeRepository(files, []);
    const tcEdge = report.edges.find((e) => e.from === 'pkg/app.py' && e.to === 'pkg/ctx.py');
    assert.equal(tcEdge?.isTypeOnly, true);
    assert.equal(report.cycles.length, 0, 'TYPE_CHECKING edge must not cause a runtime cycle');
    assert.equal(report.typeOnlyCycles.length, 1);
  });

  it('guards Rust 2024 use<\'a>, honors #[cfg(test)] on use, #[path = "..."], and [lib] name/path', () => {
    const files: FileInput[] = [
      {
        path: 'crates/custom/Cargo.toml',
        content: '[package]\nname = "custom-pkg"\n[lib]\nname = "my_custom_lib"\npath = "custom_root.rs"\n',
      },
      {
        path: 'crates/custom/custom_root.rs',
        content: [
          '#[path = "alt/special.rs"]',
          'pub mod special;',
          "pub fn capture<'a>(x: &'a str) -> impl Sized + use<'a> {",
          '    x',
          '}',
          '#[cfg(test)]',
          'use crate::special::helper;',
        ].join('\n'),
      },
      { path: 'crates/custom/alt/special.rs', content: 'pub fn helper() {}' },
      { path: 'crates/consumer/Cargo.toml', content: '[package]\nname = "consumer"\n' },
      { path: 'crates/consumer/src/lib.rs', content: 'use my_custom_lib::special::helper;\n' },
    ];

    const report = analyzeRepository(files, []);
    assert.ok(
      report.edges.some(
        (e) => e.from === 'crates/custom/custom_root.rs' && e.to === 'crates/custom/alt/special.rs' && e.kind === 'mod',
      ),
    );
    // #[cfg(test)] use must be excluded
    assert.equal(
      report.edges.some(
        (e) => e.from === 'crates/custom/custom_root.rs' && e.to === 'crates/custom/alt/special.rs' && e.kind === 'use',
      ),
      false,
    );
    // [lib] name + path resolution across workspace crates
    assert.ok(
      report.edges.some((e) => e.from === 'crates/consumer/src/lib.rs' && e.to === 'crates/custom/alt/special.rs'),
    );
  });

  it('supports go.work and avoids quadratic N x M edges while keeping Go blast radius accurate', () => {
    const files: FileInput[] = [
      { path: 'go.work', content: 'go 1.24\nuse (\n\t./svc\n\t./shared\n)\n' },
      { path: 'svc/go.mod', content: 'module example.com/svc\ngo 1.24\n' },
      { path: 'shared/go.mod', content: 'module example.com/shared\ngo 1.24\n' },
      { path: 'shared/util/util.go', content: 'package util\nfunc A() int { return 1 }\n' },
      { path: 'shared/util/extra1.go', content: 'package util\nfunc B() int { return 2 }\n' },
      { path: 'shared/util/extra2.go', content: 'package util\nfunc C() int { return 3 }\n' },
      { path: 'svc/a.go', content: 'package main\nimport "example.com/shared/util"\nfunc f1() { _ = util.A() }\n' },
      { path: 'svc/b.go', content: 'package main\nimport "example.com/shared/util"\nfunc f2() { _ = util.B() }\n' },
    ];

    const report = analyzeRepository(files, []);
    // 2 importers x 1 canonical file = 2 edges (NOT 2 x 3 = 6!)
    assert.equal(report.edges.length, 2);
    assert.ok(report.edges.every((e) => e.to === 'shared/util/util.go'));

    // Changing a non-primary sibling file (`extra2.go`) still impacts `svc/a.go` & `svc/b.go`!
    const blast = computeBlastRadius(report, ['shared/util/extra2.go']);
    const impacted = new Set([...blast.changedFiles, ...blast.transitiveDependents.map((t) => t.path)]);
    assert.ok(impacted.has('shared/util/util.go'));
    assert.ok(impacted.has('svc/a.go'));
    assert.ok(impacted.has('svc/b.go'));
  });
});

describe('upgrade_v2: Hotspot saturation, Health Grade, .repoxray.json rules & exporters', () => {
  it('prevents 1-commit fresh files from inflating to 100.0 hotspotScore', () => {
    const nowMs = Date.UTC(2026, 11, 15);
    const files: FileInput[] = [
      { path: 'src/fresh.ts', content: 'export const x = 1;' },
      { path: 'src/active.ts', content: 'export const y = 2;' },
    ];
    const commits: CommitRecord[] = [
      { sha: 'c1', author: 'Dev', timestampMs: nowMs, files: [{ path: 'src/fresh.ts', added: 800, deleted: 0 }] },
      { sha: 'c2', author: 'Dev', timestampMs: nowMs - 86_400_000, files: [{ path: 'src/active.ts', added: 50, deleted: 20 }] },
      { sha: 'c3', author: 'Dev', timestampMs: nowMs - 2 * 86_400_000, files: [{ path: 'src/active.ts', added: 60, deleted: 15 }] },
      { sha: 'c4', author: 'Dev', timestampMs: nowMs - 3 * 86_400_000, files: [{ path: 'src/active.ts', added: 40, deleted: 10 }] },
      { sha: 'c5', author: 'Dev', timestampMs: nowMs - 4 * 86_400_000, files: [{ path: 'src/active.ts', added: 45, deleted: 12 }] },
    ];
    const report = analyzeRepository(files, commits, { nowMs });
    const fresh = report.hotspots.hotspots.find((h) => h.path === 'src/fresh.ts');
    const active = report.hotspots.hotspots.find((h) => h.path === 'src/active.ts');
    assert.ok(fresh && active);
    assert.ok(fresh.hotspotScore < 15, `1-commit file must be heavily damped, got ${fresh.hotspotScore}`);
    assert.ok(active.hotspotScore > 45, `4-commit active file should score >45, got ${active.hotspotScore}`);
  });

  it('enforces .repoxray.json forbid, allowOnly, exclude, maxCycles, maxFileComplexity & exports Mermaid/Badge/SARIF/HTML', () => {
    const files: FileInput[] = [
      {
        path: '.repoxray.json',
        content: JSON.stringify({
          forbid: [{ name: 'no-ui-in-core', from: 'src/core/**', to: 'src/ui/**', reason: 'Core must not import UI' }],
          allowOnly: [{ name: 'leaf-isolation', from: 'src/leaf/**', allow: ['src/leaf/**'] }],
          exclude: ['src/generated/**'],
          maxCycles: 0,
          maxFileComplexity: 2,
          failOnRuleViolation: true,
        }),
      },
      { path: 'src/core/engine.ts', content: "import { btn } from '../ui/button.js';\nexport const e = () => (btn() ? (1 || 2 || 3) : 0);\n" },
      { path: 'src/ui/button.ts', content: 'export const btn = () => true;\n' },
      { path: 'src/leaf/util.ts', content: "import { e } from '../core/engine.js';\nexport const u = e;\n" },
      { path: 'src/generated/auto.ts', content: 'export const g = 1;\n' },
    ];

    const report = analyzeRepository(files, []);
    assert.equal(report.nodes.some((n) => n.path.includes('generated')), false, 'exclude glob must filter generated files');
    assert.ok(report.ruleViolations.some((v) => v.ruleId === 'no-ui-in-core' && v.kind === 'forbid'));
    assert.ok(report.ruleViolations.some((v) => v.ruleId === 'leaf-isolation' && v.kind === 'allowOnly'));
    assert.ok(report.ruleViolations.some((v) => v.kind === 'maxFileComplexity'));
    assert.ok(report.health.score >= 0 && report.health.score <= 100);

    const mmd = exportMermaidDiagram(report);
    assert.match(mmd, /^flowchart LR/);
    const badge = exportShieldsBadgeJson(report);
    assert.equal(badge.schemaVersion, 1);
    assert.equal(badge.label, 'repoxray');
    const sarif = exportSarifReport(report, '1.0.0');
    assert.equal(sarif.version, '2.1.0');
    assert.ok(sarif.runs[0].results.length >= 2);
    const svg = renderArchitectureSvg(report, { theme: 'auto' });
    const html = exportStandaloneHtml(report, svg);
    assert.match(html, /<!doctype html>/i);
    assert.ok(html.includes(report.repoName));
  });

  it('renders landscape Camo-safe SVG card with top-rounded header, Health pill, language bar, middle-truncation & CLI new flags', () => {
    assert.equal(truncateMiddle('src/core/very_long_module_name.ts', 20).endsWith('.ts'), true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-v2-cli-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'src/a.ts'), "import { b } from './b.js'; export const a = b;\n");
      fs.writeFileSync(path.join(tmpDir, 'src/b.ts'), 'export const b = 1;\n');
      fs.writeFileSync(path.join(tmpDir, 'src/a.test.ts'), "import { a } from './a.js'; export const t = a;\n");

      const res = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          tmpDir,
          '--no-tests',
          '--svg',
          path.join(tmpDir, 'out.svg'),
          '--mermaid',
          path.join(tmpDir, 'out.mmd'),
          '--badge',
          path.join(tmpDir, 'badge.json'),
          '--sarif',
          path.join(tmpDir, 'out.sarif'),
          '--html',
          path.join(tmpDir, 'out.html'),
        ],
        { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.includes('\x1b['), false, 'NO_COLOR must suppress ANSI escapes');
      assert.ok(fs.existsSync(path.join(tmpDir, 'out.svg')));
      assert.ok(fs.existsSync(path.join(tmpDir, 'out.mmd')));
      assert.ok(fs.existsSync(path.join(tmpDir, 'badge.json')));
      assert.ok(fs.existsSync(path.join(tmpDir, 'out.sarif')));
      assert.ok(fs.existsSync(path.join(tmpDir, 'out.html')));

      const svgText = fs.readFileSync(path.join(tmpDir, 'out.svg'), 'utf8');
      assert.match(svgText, /class="rx-header-bg" d="M /);
      assert.ok(svgText.includes('class="rx-lang-bar"'));
      assert.ok(svgText.includes('Health '));
      assert.equal(svgText.includes('a.test.ts'), false, '--no-tests must exclude test files');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('upgrade_v2: Browser blast-radius direction, deduplication, presets & Action Mermaid comment', () => {
  it('distinguishes downstream blast vs upstream imports and deduplicates blast-radius inspector rows', () => {
    const files: FileInput[] = [
      { path: 'src/base.ts', content: 'export const base = 1;' },
      { path: 'src/mid.ts', content: "import { base } from './base.js'; export const mid = base + 1;" },
      { path: 'src/top.ts', content: "import { mid } from './mid.js'; export const top = mid + 1;" },
    ];
    const report = analyzeRepository(files, []);
    const blast = computeBlastRadius(report, ['src/mid.ts']);

    const selected = new Set(['src/mid.ts']);
    const direct = new Set(blast.directDependents);
    const downstreamAll = new Set([...blast.directDependents, ...blast.transitiveDependents.map((t) => t.path)]);

    // mid -> base is an UPSTREAM dependency, NOT downstream blast radius!
    assert.equal(classifyBlastEdge({ from: 'src/mid.ts', to: 'src/base.ts' }, selected, direct, downstreamAll), 'upstream');
    // top -> mid IS downstream blast radius!
    assert.equal(classifyBlastEdge({ from: 'src/top.ts', to: 'src/mid.ts' }, selected, direct, downstreamAll), 'blast');

    // Deduplication: `src/top.ts` is d=1 direct, must NOT also appear in transitive!
    const dedup = deduplicateBlastItems(blast);
    assert.deepEqual(dedup.direct, ['src/top.ts']);
    assert.deepEqual(dedup.transitive, []);

    // Priority ranking keeps src/ above tests/
    assert.ok(filePriorityRank('package.json') < filePriorityRank('src/core/graph.ts'));
    assert.ok(filePriorityRank('src/core/graph.ts') < filePriorityRank('tests/core.test.ts'));
  });

  it('ships full untruncated real OSS presets matching README verbatim and Camo-safe assets/repoxray.svg', () => {
    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    for (const key of ['hono', 'flask', 'ripgrep', 'gin', 'repoxray']) {
      const p = path.join(REPO_ROOT, 'docs', 'assets', 'presets', `${key}.json`);
      assert.equal(fs.existsSync(p), true, `Missing preset ${key}.json`);
      const raw = fs.readFileSync(p, 'utf8');
      const parsed = parseUploadedReportJson(raw);
      assert.equal(parsed.truncated, false, `Preset ${key}.json must not be truncated`);
      assert.equal(parsed.nodes.length, parsed.summary.totalFiles, `Preset ${key}.json nodes must match summary.totalFiles`);
      assert.equal(parsed.edges.length, parsed.summary.totalInternalEdges, `Preset ${key}.json edges must match summary.totalInternalEdges`);
      assert.ok(readme.includes(`?preset=${key}`), `README must link preset ${key}`);
      assert.ok(
        readme.includes(`**${parsed.summary.healthGrade} (${parsed.summary.healthScore}/100)**`),
        `README must match ${key} Health Grade ${parsed.summary.healthGrade} (${parsed.summary.healthScore}/100)`,
      );
    }

    const heroSvg = fs.readFileSync(path.join(REPO_ROOT, 'assets', 'repoxray.svg'), 'utf8');
    assert.match(heroSvg, /viewBox="0 0 1120 \d+"/);
    assert.equal(/<script/i.test(heroSvg), false);
    assert.equal(/<foreignObject/i.test(heroSvg), false);
  });

  it('formats sticky PR comment with Mermaid map, Health Grade, co-change reminders, zero duplicate tables & paginated comment lookup', async () => {
    const nowMs = Date.UTC(2026, 11, 15);
    const files: FileInput[] = [
      { path: 'src/core.ts', content: 'export const c = 1;' },
      { path: 'src/consumer.ts', content: "import { c } from './core.js'; export const x = c;" },
      { path: 'src/companion.ts', content: 'export const k = 2;' },
    ];
    const commits: CommitRecord[] = [
      { sha: '1', author: 'Dev', timestampMs: nowMs, files: [{ path: 'src/core.ts', added: 10, deleted: 2 }, { path: 'src/companion.ts', added: 5, deleted: 1 }] },
      { sha: '2', author: 'Dev', timestampMs: nowMs - 86_400_000, files: [{ path: 'src/core.ts', added: 10, deleted: 2 }, { path: 'src/companion.ts', added: 5, deleted: 1 }] },
    ];
    const report = analyzeRepository(files, commits, { nowMs });
    const blast = computeBlastRadius(report, ['src/core.ts']);

    const blastMmd = exportBlastMermaid(report, blast);
    assert.ok(blastMmd && blastMmd.includes('flowchart LR'));

    const md = formatStickyPrComment(report, blast);
    assert.ok(md.includes('```mermaid'));
    assert.ok(md.includes('Architecture Health'));
    assert.ok(md.includes('Hidden Co-Change Reminders'));
    assert.ok(md.includes('src/companion.ts'));
    // Must NOT duplicate blast-radius metric table
    const metricTableCount = (md.match(/\| Metric \| Value \|/g) ?? []).length;
    assert.equal(metricTableCount, 1, 'Sticky PR comment must contain exactly one blast-radius metric table');

    // Verify paginated PR comment lookup finds sticky marker on page 2
    const visitedUrls: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      visitedUrls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.includes('&page=1')) {
        const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: `comment ${i}` }));
        return new Response(JSON.stringify(page1), { status: 200 });
      }
      if (url.includes('&page=2')) {
        return new Response(
          JSON.stringify([{ id: 777, body: `old\n${STICKY_COMMENT_MARKER}` }]),
          { status: 200 },
        );
      }
      if (init?.method === 'PATCH' && url.includes('/comments/777')) {
        return new Response(JSON.stringify({ id: 777 }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const upsert = await upsertPrComment({
      apiUrl: 'https://api.example.test',
      repo: 'org/repo',
      prNumber: 7,
      token: 'tok',
      body: md,
      fetchFn: mockFetch,
    });
    assert.equal(upsert.status, 'updated');
    assert.equal(upsert.commentId, 777);
    assert.ok(visitedUrls.some((u) => u.includes('page=2')));
  });
});
