import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  RepoXrayConfigError,
  analyzeRepository,
  computeBlastRadius,
  parseRepoXrayConfigStrict,
  type FileInput,
} from '../src/core/index.js';
import {
  STICKY_COMMENT_MARKER,
  escapeMarkdownInline,
  formatStickyPrComment,
  runAction,
  upsertPrComment,
  writeFileNoSymlink,
} from '../src/action/index.js';
import { readBlobsBatch, readRepoFilesAtRef } from '../src/node/index.js';
import { fetchGitHubRepoSnapshot } from '../src/browser/github_client.js';
import { formatHealthKpiDisplay } from '../src/browser/main.js';

function resolveRepoRoot(): string {
  const oneUp = path.resolve(import.meta.dirname, '..');
  if (fs.existsSync(path.join(oneUp, 'package.json'))) return oneUp;
  const twoUp = path.resolve(import.meta.dirname, '../..');
  if (fs.existsSync(path.join(twoUp, 'package.json'))) return twoUp;
  return process.cwd();
}

const REPO_ROOT = resolveRepoRoot();
const CLI_PATH = path.join(REPO_ROOT, 'dist', 'cli.js');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeFiles(root: string, entries: Record<string, string>): void {
  for (const [rel, content] of Object.entries(entries)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

describe('codex_blind_review: P1 security, accuracy & CLI/Action gate regressions', () => {
  it('P1-1: Action writes artifacts in runner temp dir (never follows checkout symlinks) & writeFileNoSymlink rejects symlinks', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-p1-1-repo-'));
    const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-p1-1-tmp-'));
    const victimFile = path.join(runnerTemp, 'outside-victim.txt');
    fs.writeFileSync(victimFile, 'DO_NOT_OVERWRITE', 'utf8');

    try {
      git(repoDir, ['init']);
      git(repoDir, ['config', 'user.name', 'Test Bot']);
      git(repoDir, ['config', 'user.email', 'test@example.com']);
      writeFiles(repoDir, {
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': "import { a } from './a.js';\nexport const b = a + 1;\n",
      });
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'init']);

      // Plant a hostile symlink inside the checkout at the old predictable filename
      const plantedLink = path.join(repoDir, 'repoxray-blast.svg');
      let symlinkCreated = false;
      try {
        fs.symlinkSync(victimFile, plantedLink);
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode may disallow symlink creation; still verify runner temp isolation
      }

      const res = await runAction({
        cwd: repoDir,
        env: {
          RUNNER_TEMP: runnerTemp,
          'INPUT_COMMENT-PR': 'false',
          'INPUT_FAIL-ON-CYCLES': 'false',
          'INPUT_FAIL-ON-RISK': '101',
        },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });

      assert.equal(res.exitCode, 0);
      assert.equal(fs.readFileSync(victimFile, 'utf8'), 'DO_NOT_OVERWRITE');
      assert.ok(
        path.resolve(res.svgPath).startsWith(path.resolve(runnerTemp)),
        `Action SVG must be written under RUNNER_TEMP, got ${res.svgPath}`,
      );
      assert.ok(
        path.resolve(res.jsonPath).startsWith(path.resolve(runnerTemp)),
        `Action JSON must be written under RUNNER_TEMP, got ${res.jsonPath}`,
      );
      assert.equal(fs.existsSync(res.svgPath), true);
      assert.equal(fs.existsSync(res.jsonPath), true);

      if (symlinkCreated) {
        assert.throws(
          () => writeFileNoSymlink(plantedLink, 'evil', repoDir),
          /symbolic link|outside/i,
        );
      }
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(runnerTemp, { recursive: true, force: true });
    }
  });

  it('P1-2: deleting an imported module propagates blast radius from baseReport and scores > 0 risk', () => {
    const baseFiles: FileInput[] = [
      { path: 'src/core.ts', content: 'export const core = 1;\n' },
      { path: 'src/mid.ts', content: "import { core } from './core.js';\nexport const mid = core;\n" },
      { path: 'src/top.ts', content: "import { mid } from './mid.js';\nexport const top = mid;\n" },
    ];
    // PR deletes src/core.ts while src/mid.ts and src/top.ts still exist
    const headFiles: FileInput[] = [
      { path: 'src/mid.ts', content: "import { core } from './core.js';\nexport const mid = core;\n" },
      { path: 'src/top.ts', content: "import { mid } from './mid.js';\nexport const top = mid;\n" },
    ];

    const baseReport = analyzeRepository(baseFiles, []);
    const headReport = analyzeRepository(headFiles, []);
    const blast = computeBlastRadius(headReport, ['src/core.ts'], baseReport);

    assert.ok(blast.riskScore > 0, `Deleted imported module must score >0 risk, got ${blast.riskScore}`);
    assert.deepEqual(blast.directDependents, ['src/mid.ts']);
    assert.ok(blast.transitiveDependents.some((t) => t.path === 'src/top.ts' && t.distance === 2));
    assert.equal(blast.totalImpactedCount, 3);
  });

  it('P1-3: detects Go inter-package cycles even when imports originate from non-canonical files', () => {
    const files: FileInput[] = [
      { path: 'go.mod', content: 'module example.com/cycle\ngo 1.24\n' },
      { path: 'pkg/a/a.go', content: 'package a\nfunc A() int { return 1 }\n' },
      { path: 'pkg/a/helper.go', content: 'package a\nimport "example.com/cycle/pkg/b"\nfunc HA() int { return b.B() }\n' },
      { path: 'pkg/b/b.go', content: 'package b\nfunc B() int { return 2 }\n' },
      { path: 'pkg/b/helper.go', content: 'package b\nimport "example.com/cycle/pkg/a"\nfunc HB() int { return a.A() }\n' },
    ];

    const report = analyzeRepository(files, []);
    assert.equal(report.cycles.length, 1, 'Go package-level cycle between pkg/a and pkg/b must be detected');
    assert.ok(report.cycles[0].nodes.includes('pkg/a/helper.go'));
    assert.ok(report.cycles[0].nodes.includes('pkg/b/helper.go'));
    assert.ok(report.edges.every((e) => e.inCycle === true));
  });

  it('P1-4: malformed .repoxray.json fails loudly in core, CLI (exit 2), and Action (rejects)', async () => {
    assert.throws(
      () => parseRepoXrayConfigStrict('{ invalid json'),
      RepoXrayConfigError,
    );
    assert.throws(
      () => parseRepoXrayConfigStrict(JSON.stringify({ forbid: [{ from: 'src/**' }] })),
      RepoXrayConfigError,
    );
    assert.throws(
      () => parseRepoXrayConfigStrict(JSON.stringify({ unknownField: true })),
      RepoXrayConfigError,
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-p1-4-'));
    try {
      writeFiles(tmpDir, {
        '.repoxray.json': '{ "forbid": [ { "from": "src/**" } ] }',
        'src/a.ts': 'export const a = 1;\n',
      });

      const cliRes = spawnSync(process.execPath, [CLI_PATH, tmpDir, '--quiet'], { encoding: 'utf8' });
      assert.equal(cliRes.status, 2, `Malformed .repoxray.json must exit 2, got ${cliRes.status}`);
      assert.match(cliRes.stderr, /Invalid \.repoxray\.json/i);

      await assert.rejects(
        () =>
          runAction({
            cwd: tmpDir,
            env: { 'INPUT_COMMENT-PR': 'false' },
            logger: { info: () => {}, warn: () => {}, error: () => {} },
          }),
        RepoXrayConfigError,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('P1-5 & P1-6: explicit --head analyzes files at that ref, and --fail-on-risk auto-enables --blast-radius', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-p1-56-'));
    try {
      git(repoDir, ['init']);
      git(repoDir, ['config', 'user.name', 'Test Bot']);
      git(repoDir, ['config', 'user.email', 'test@example.com']);
      writeFiles(repoDir, {
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': "import { a } from './a.js';\nexport const b = a;\n",
      });
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'c1']);
      const c1 = git(repoDir, ['rev-parse', 'HEAD']);

      // Commit 2 modifies src/a.ts and adds src/c.ts
      writeFiles(repoDir, {
        'src/a.ts': 'export const a = 2;\n',
        'src/c.ts': "import { b } from './b.js';\nexport const c = b;\n",
      });
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'c2']);

      // Dirty uncommitted file in working tree MUST NOT leak into `--head <c1>` analysis!
      writeFiles(repoDir, {
        'src/dirty_uncommitted.ts': 'export const dirty = 999;\n',
      });

      const headRes = spawnSync(
        process.execPath,
        [CLI_PATH, repoDir, '--head', c1, '--json', '-', '--quiet'],
        { encoding: 'utf8' },
      );
      assert.equal(headRes.status, 0, headRes.stderr);
      const parsed = JSON.parse(headRes.stdout);
      assert.equal(parsed.summary.totalFiles, 2, 'Explicit --head c1 must analyze exactly the 2 files at c1');
      assert.equal(parsed.nodes.some((n: { path: string }) => n.path.includes('dirty')), false);

      // P1-6: --fail-on-risk WITHOUT --blast-radius must auto-enable blast-radius and enforce exit 1!
      const riskGateRes = spawnSync(
        process.execPath,
        [CLI_PATH, repoDir, '--base', c1, '--head', 'HEAD', '--fail-on-risk', '1', '--quiet'],
        { encoding: 'utf8' },
      );
      assert.equal(riskGateRes.status, 1, '--fail-on-risk must auto-enable blast-radius and fail when score >= 1');

      // Non-git dir with --fail-on-risk and no --changed must exit 2 (never silently pass 0!)
      const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-p1-6-ng-'));
      try {
        writeFiles(nonGit, { 'src/x.ts': 'export const x = 1;\n' });
        const ngRes = spawnSync(process.execPath, [CLI_PATH, nonGit, '--fail-on-risk', '50', '--quiet'], {
          encoding: 'utf8',
        });
        assert.equal(ngRes.status, 2, '--fail-on-risk without diff or --changed must exit 2');
      } finally {
        fs.rmSync(nonGit, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe('codex_blind_review: P2 reliability, browser honesty & comment security regressions', () => {
  it('P2-7: chunked git cat-file --batch handles multi-chunk reads and propagates missing-blob failure', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-p2-7-'));
    try {
      git(repoDir, ['init']);
      git(repoDir, ['config', 'user.name', 'Test Bot']);
      git(repoDir, ['config', 'user.email', 'test@example.com']);
      writeFiles(repoDir, {
        'src/f1.ts': 'export const f1 = 1;\n',
        'src/f2.ts': 'export const f2 = 2;\n',
        'src/f3.ts': 'export const f3 = 3;\n',
        'src/f4.ts': 'export const f4 = 4;\n',
        'src/f5.ts': 'export const f5 = 5;\n',
      });
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'init']);

      // Read across chunks of size 2
      const snap = readRepoFilesAtRef(repoDir, 'HEAD');
      assert.equal(snap.ok, true);
      assert.equal(snap.files.length, 5);

      const sha1 = git(repoDir, ['rev-parse', 'HEAD:src/f1.ts']);
      const sha2 = git(repoDir, ['rev-parse', 'HEAD:src/f2.ts']);
      const sha3 = git(repoDir, ['rev-parse', 'HEAD:src/f3.ts']);
      const okBatch = readBlobsBatch(repoDir, [sha1, sha2, sha3], 2);
      assert.equal(okBatch.ok, true);
      assert.equal(okBatch.blobs.size, 3);

      // Missing blob SHA must return ok: false instead of silently returning empty map!
      const badBatch = readBlobsBatch(repoDir, [sha1, '0000000000000000000000000000000000000000'], 2);
      assert.equal(badBatch.ok, false);
      assert.match(badBatch.reason ?? '', /missing/i);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('P2-8: Browser marks failed file downloads as truncated and withholds A+ Health Grade as Incomplete', async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/repos/org/demo')) {
        return new Response(JSON.stringify({ full_name: 'org/demo', default_branch: 'main' }), { status: 200 });
      }
      if (url.includes('/git/trees/')) {
        return new Response(
          JSON.stringify({
            sha: 't1',
            truncated: false,
            tree: [
              { path: 'src/ok.ts', type: 'blob', sha: 's1', size: 20 },
              { path: 'src/fail.ts', type: 'blob', sha: 's2', size: 20 },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/commits')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith('/src/ok.ts')) {
        return new Response('export const ok = 1;\n', { status: 200 });
      }
      if (url.endsWith('/src/fail.ts')) {
        return new Response('Service Unavailable', { status: 503 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const snap = await fetchGitHubRepoSnapshot('org/demo', { fetchImpl: mockFetch, useCache: false });
    assert.equal(snap.attemptedFiles, 2);
    assert.equal(snap.failedFiles, 1);
    assert.equal(snap.truncated, true);

    const report = analyzeRepository(snap.files, [], { repoName: snap.repoName, truncated: snap.truncated });
    const kpi = formatHealthKpiDisplay(report, snap.failedFiles);
    assert.equal(kpi.incomplete, true);
    assert.equal(kpi.text, 'Incomplete');
  });

  it('P2-9: Sticky PR comment escapes Markdown/HTML in rule reasons and ignores spoofed non-bot user comments', async () => {
    const files: FileInput[] = [
      {
        path: '.repoxray.json',
        content: JSON.stringify({
          forbid: [
            {
              name: 'evil<img src=x>',
              from: 'src/a.ts',
              to: 'src/b.ts',
              reason: '[click](https://evil.example) <script>alert(1)</script>\n# Fake Heading',
            },
          ],
        }),
      },
      { path: 'src/a.ts', content: "import { b } from './b.js'; export const a = b;\n" },
      { path: 'src/b.ts', content: 'export const b = 1;\n' },
    ];
    const report = analyzeRepository(files, []);
    const blast = computeBlastRadius(report, ['src/a.ts']);
    const md = formatStickyPrComment(report, blast);

    assert.equal(md.includes('<script>'), false);
    assert.equal(md.includes('[click](https://evil.example)'), false);
    assert.equal(md.includes('\n# Fake Heading'), false);
    assert.ok(escapeMarkdownInline('<b>hi</b>').includes('\\<b\\>'));

    // Untrusted human user posts a spoofed sticky marker; Action must NOT patch comment #666 — it must POST a new comment!
    const methods: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      methods.push(`${method} ${url}`);
      if (method === 'GET' && url.includes('/issues/5/comments')) {
        return new Response(
          JSON.stringify([
            {
              id: 666,
              body: `spoofed\n${STICKY_COMMENT_MARKER}`,
              user: { login: 'external-attacker', type: 'User' },
            },
          ]),
          { status: 200 },
        );
      }
      if (method === 'GET' && url.endsWith('/user')) {
        return new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 });
      }
      if (method === 'POST' && url.includes('/issues/5/comments')) {
        return new Response(JSON.stringify({ id: 888 }), { status: 201 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const upsert = await upsertPrComment({
      apiUrl: 'https://api.example.test',
      repo: 'org/repo',
      prNumber: 5,
      token: 'tok',
      body: md,
      fetchFn: mockFetch,
    });
    assert.equal(upsert.status, 'created');
    assert.equal(upsert.commentId, 888);
    assert.equal(methods.some((m) => m.startsWith('PATCH')), false, 'Must NEVER patch untrusted human comment');
  });
});
