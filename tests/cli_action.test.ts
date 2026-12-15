import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

function resolveRepoRoot(): string {
  const oneUp = path.resolve(import.meta.dirname, '..');
  if (fs.existsSync(path.join(oneUp, 'dist', 'cli.js'))) return oneUp;
  const twoUp = path.resolve(import.meta.dirname, '../..');
  if (fs.existsSync(path.join(twoUp, 'dist', 'cli.js'))) return twoUp;
  return process.cwd();
}

const REPO_ROOT = resolveRepoRoot();
const CLI_PATH = path.join(REPO_ROOT, 'dist', 'cli.js');
const ACTION_PATH = path.join(REPO_ROOT, 'dist', 'action', 'index.js');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeFiles(root: string, entries: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(entries)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

describe('cli_action: CLI execution & multi-language git repository', () => {
  it('gracefully handles non-git directories with historyStatus unavailable', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-nongit-'));
    try {
      writeFiles(tmpDir, {
        'src/a.ts': "import { b } from './b.js'; export const a = b;",
        'src/b.ts': 'export const b = 1;',
      });

      const res = spawnSync(process.execPath, [CLI_PATH, tmpDir, '--json', '-', '--quiet'], {
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, `CLI stderr: ${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.hotspots.historyStatus, 'unavailable');
      assert.equal(parsed.summary.totalFiles, 2);
      assert.equal(parsed.cycles.length, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('analyzes multi-language git repo, handles binary numstat, optional-flag disambiguation, blast-radius, and policy gates', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-cli-'));
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-out-'));
    try {
      git(repoDir, ['init']);
      git(repoDir, ['config', 'user.name', 'Test Bot']);
      git(repoDir, ['config', 'user.email', 'test@example.com']);

      writeFiles(repoDir, {
        'tsconfig.json': '{"compilerOptions":{"target":"ES2022"}}',
        'src/app.ts': "import { util } from './util.js'; export const app = () => util();",
        'src/util.ts': 'export const util = () => 1;',
        'mypkg/__init__.py': '',
        'mypkg/worker.py': 'from . import helper\n',
        'mypkg/helper.py': 'VAL = 1\n',
        'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
        'src/lib.rs': 'pub mod net;\n',
        'src/net.rs': 'pub fn ping() {}\n',
        'go.mod': 'module example.com/demo\n\ngo 1.24\n',
        'cmd/main.go': 'package main\nimport "example.com/demo/pkg/core"\nfunc main() { core.Run() }\n',
        'pkg/core/core.go': 'package core\nfunc Run() {}\n',
        'assets/blob.bin': Buffer.from([0, 1, 2, 3, 255, 0, 42]),
      });
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'feat: initial multi-lang']);

      // Commit 2: modify TS, Python, and binary blob
      writeFiles(repoDir, {
        'src/util.ts': 'export const util = () => 2;',
        'mypkg/helper.py': 'VAL = 2\n',
        'assets/blob.bin': Buffer.from([0, 9, 8, 7, 0, 1]),
      });
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'chore: update utils and binary']);

      // Commit 3: introduce a TS cycle and touch app.ts
      writeFiles(repoDir, {
        'src/cyc_a.ts': "import { b } from './cyc_b.js'; export const a = b;",
        'src/cyc_b.ts': "import { a } from './cyc_a.js'; export const b = a;",
        'src/app.ts': "import { util } from './util.js'; import { a } from './cyc_a.js'; export const app = () => util() + a;",
      });
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'feat: add cycle']);

      // 1. Optional-flag disambiguation: `--svg <repoDir>` treats `<repoDir>` as [path] and writes `repoxray.svg` in cwd
      const svgDisambig = spawnSync(process.execPath, [CLI_PATH, '--svg', repoDir, '--quiet'], {
        cwd: outDir,
        encoding: 'utf8',
      });
      assert.equal(svgDisambig.status, 0, `stderr: ${svgDisambig.stderr}`);
      assert.equal(fs.existsSync(path.join(outDir, 'repoxray.svg')), true);

      // 2. JSON stdout with `--json -`
      const jsonRes = spawnSync(process.execPath, [CLI_PATH, repoDir, '--json', '-', '--quiet'], {
        encoding: 'utf8',
      });
      assert.equal(jsonRes.status, 0, `stderr: ${jsonRes.stderr}`);
      const report = JSON.parse(jsonRes.stdout);
      assert.equal(report.hotspots.historyStatus, 'complete');
      assert.ok(report.hotspots.totalCommitsAnalyzed >= 3);
      assert.ok(report.summary.languages.typescript >= 4);
      assert.ok(report.summary.languages.python >= 3);
      assert.ok(report.summary.languages.rust >= 2);
      assert.ok(report.summary.languages.go >= 2);
      assert.ok(report.cycles.length >= 1);
      for (const h of report.hotspots.hotspots) {
        assert.equal(Number.isNaN(h.churn), false);
        assert.equal(Number.isNaN(h.hotspotScore), false);
      }

      // 3. --svg= and --json= equality syntax + --blast-radius
      const customSvg = path.join(outDir, 'custom.svg');
      const customJson = path.join(outDir, 'custom.json');
      const blastRes = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          repoDir,
          '--blast-radius',
          '--base',
          'HEAD~1',
          '--head',
          'HEAD',
          `--svg=${customSvg}`,
          `--json=${customJson}`,
          '--quiet',
        ],
        { encoding: 'utf8' },
      );
      assert.equal(blastRes.status, 0, `stderr: ${blastRes.stderr}`);
      assert.equal(fs.existsSync(customSvg), true);
      assert.equal(fs.existsSync(customJson), true);

      // 4. Policy gates: --fail-on-cycles -> exit 1
      const failCycles = spawnSync(process.execPath, [CLI_PATH, repoDir, '--fail-on-cycles', '--quiet'], {
        encoding: 'utf8',
      });
      assert.equal(failCycles.status, 1);

      // 5. Policy gates: --fail-on-risk 1 -> exit 1, --fail-on-risk 101 -> exit 0
      const failRisk = spawnSync(
        process.execPath,
        [CLI_PATH, repoDir, '--blast-radius', '--base', 'HEAD~1', '--head', 'HEAD', '--fail-on-risk', '1', '--quiet'],
        { encoding: 'utf8' },
      );
      assert.equal(failRisk.status, 1);

      const passRisk = spawnSync(
        process.execPath,
        [CLI_PATH, repoDir, '--blast-radius', '--base', 'HEAD~1', '--head', 'HEAD', '--fail-on-risk', '101', '--quiet'],
        { encoding: 'utf8' },
      );
      assert.equal(passRisk.status, 0);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});

function runNodeAsync(
  scriptPath: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (c) => outChunks.push(Buffer.from(c)));
    child.stderr.on('data', (c) => errChunks.push(Buffer.from(c)));
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({
        status,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });
}

describe('cli_action: GitHub Action sticky PR comment & fork-PR 403 tolerance', () => {
  it('posts sticky comment, patches existing sticky comment, tolerates 403 fork PRs, and writes outputs/summary', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-action-'));
    const ioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-action-io-'));

    let mode: 'create' | 'update' | 'fork403' = 'create';
    const requests: Array<{ method: string; url: string; body: string }> = [];

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const url = req.url ?? '';
        const method = req.method ?? 'GET';
        requests.push({ method, url, body });

        res.setHeader('Content-Type', 'application/json');
        if (method === 'GET' && url.includes('/issues/42/comments')) {
          if (mode === 'update') {
            res.statusCode = 200;
            res.end(JSON.stringify([{ id: 999, body: 'old\n<!-- repoxray-blast-radius -->' }]));
          } else {
            res.statusCode = 200;
            res.end(JSON.stringify([]));
          }
          return;
        }
        if (method === 'GET' && url.includes('/pulls/42/files')) {
          res.statusCode = 200;
          res.end(JSON.stringify([{ filename: 'src/core.ts' }]));
          return;
        }
        if (method === 'POST' && url.includes('/issues/42/comments')) {
          if (mode === 'fork403') {
            res.statusCode = 403;
            res.end(JSON.stringify({ message: 'Resource not accessible by integration' }));
          } else {
            res.statusCode = 201;
            res.end(JSON.stringify({ id: 1001 }));
          }
          return;
        }
        if (method === 'PATCH' && url.includes('/issues/comments/999')) {
          res.statusCode = 200;
          res.end(JSON.stringify({ id: 999 }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ message: 'Not Found' }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      const apiBase = `http://127.0.0.1:${addr.port}`;

      git(repoDir, ['init']);
      git(repoDir, ['config', 'user.name', 'Test Bot']);
      git(repoDir, ['config', 'user.email', 'test@example.com']);
      writeFiles(repoDir, {
        'src/core.ts': 'export const core = () => 1;\n',
        'src/consumer.ts': "import { core } from './core.js';\nexport const run = () => core();\n",
      });
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'base']);
      const baseSha = git(repoDir, ['rev-parse', 'HEAD']);

      writeFiles(repoDir, {
        'src/core.ts': 'export const core = () => 2;\n',
      });
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'head']);
      const headSha = git(repoDir, ['rev-parse', 'HEAD']);

      const eventPath = path.join(ioDir, 'event.json');
      fs.writeFileSync(
        eventPath,
        JSON.stringify({
          pull_request: {
            number: 42,
            base: { sha: baseSha, ref: 'main' },
            head: { sha: headSha, ref: 'feat/test' },
          },
          repository: { full_name: 'test-org/test-repo' },
        }),
      );

      const runOnce = async (tag: string) => {
        const outputPath = path.join(ioDir, `output-${tag}.txt`);
        const summaryPath = path.join(ioDir, `summary-${tag}.md`);
        fs.writeFileSync(outputPath, '');
        fs.writeFileSync(summaryPath, '');
        const res = await runNodeAsync(ACTION_PATH, repoDir, {
          ...process.env,
          GITHUB_API_URL: apiBase,
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          GITHUB_REPOSITORY: 'test-org/test-repo',
          GITHUB_TOKEN: 'synthetic-test-tok',
          'INPUT_GITHUB-TOKEN': 'synthetic-test-tok',
          'INPUT_COMMENT-PR': 'true',
          'INPUT_FAIL-ON-CYCLES': 'false',
          'INPUT_FAIL-ON-RISK': '101',
          INPUT_THEME: 'auto',
        });
        return {
          res,
          output: fs.readFileSync(outputPath, 'utf8'),
          summary: fs.readFileSync(summaryPath, 'utf8'),
        };
      };

      // 1. Create sticky comment (POST)
      mode = 'create';
      requests.length = 0;
      const run1 = await runOnce('create');
      assert.equal(run1.res.status, 0, `Action stderr: ${run1.res.stderr}`);
      const postReq = requests.find((r) => r.method === 'POST' && r.url.includes('/issues/42/comments'));
      assert.ok(postReq, 'Expected POST request to create sticky PR comment');
      assert.ok(postReq.body.includes('<!-- repoxray-blast-radius -->'));
      assert.match(run1.output, /^risk-score=\d+/m);
      assert.match(run1.output, /^risk-tier=(LOW|MEDIUM|HIGH|CRITICAL)/m);
      assert.match(run1.output, /^cycle-count=\d+/m);
      assert.match(run1.output, /^affected-count=\d+/m);
      assert.ok(run1.summary.length > 0);

      // 2. Update existing sticky comment (PATCH)
      mode = 'update';
      requests.length = 0;
      const run2 = await runOnce('update');
      assert.equal(run2.res.status, 0, `Action stderr: ${run2.res.stderr}`);
      const patchReq = requests.find((r) => r.method === 'PATCH' && r.url.includes('/issues/comments/999'));
      assert.ok(patchReq, 'Expected PATCH request to update existing sticky PR comment');
      assert.equal(requests.some((r) => r.method === 'POST'), false);
      assert.ok(patchReq.body.includes('<!-- repoxray-blast-radius -->'));

      // 3. Fork PR 403 tolerance (graceful fallback, exit 0, still writes summary & outputs)
      mode = 'fork403';
      requests.length = 0;
      const run3 = await runOnce('fork403');
      assert.equal(run3.res.status, 0, `Action should tolerate 403 on fork PRs; stderr: ${run3.res.stderr}`);
      assert.match(run3.output, /^risk-score=\d+/m);
      assert.ok(run3.summary.length > 0);
    } finally {
      server.closeAllConnections?.();
      server.close();
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(ioDir, { recursive: true, force: true });
    }
  });
});
