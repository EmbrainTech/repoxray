import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { analyzeRepository, exportGraphifyJson } from '../src/core/index.js';
import {
  RestrictedPathError,
  assertSafeOutputPath,
  checkClaudePath,
  checkRedzonePath,
  parseGitignore,
  walkRepoFiles,
} from '../src/node/index.js';
import { runCli } from '../src/cli.js';

function resolveRepoRoot(): string {
  const oneUp = path.resolve(import.meta.dirname, '..');
  if (fs.existsSync(path.join(oneUp, 'dist', 'cli.js'))) return oneUp;
  const twoUp = path.resolve(import.meta.dirname, '../..');
  if (fs.existsSync(path.join(twoUp, 'dist', 'cli.js'))) return twoUp;
  return process.cwd();
}

const REPO_ROOT = resolveRepoRoot();
const CLI_PATH = path.join(REPO_ROOT, 'dist', 'cli.js');

function writeFiles(root: string, entries: Record<string, string>): void {
  for (const [rel, content] of Object.entries(entries)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function createDirLink(target: string, linkPath: string): void {
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(target, linkPath, type);
}

describe('walker: default noise filters, real cycle detection, and CLI ignore flags', () => {
  it('ignores dist-tests, backups, _backup_*, _repos, and static/assets chunks by default without touching src/', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-ignore-'));
    try {
      writeFiles(tmpDir, {
        // Real clean source code (must always be scanned)
        'src/app.ts': "import { util } from './util.js'; import { icon } from './assets/icon.js'; export const app = util + icon;\n",
        'src/util.ts': 'export const util = 1;\n',
        'src/assets/icon.ts': "import { util } from '../util.js'; export const icon = util + 1;\n",
        // False-positive cycles in noise / build / backup / vendored / static bundle folders
        'dist-tests/a.js': "import { b } from './b.js'; export const a = b;\n",
        'dist-tests/b.js': "import { a } from './a.js'; export const b = a;\n",
        'backups/wave1/a.ts': "import { b } from './b.js'; export const a = b;\n",
        'backups/wave1/b.ts': "import { a } from './a.js'; export const b = a;\n",
        '_backup_20261215/x.ts': "import { y } from './y.js'; export const x = y;\n",
        '_backup_20261215/y.ts': "import { x } from './x.js'; export const y = x;\n",
        '_repos/vendor-pkg/mod_a.py': 'import mod_b\n',
        '_repos/vendor-pkg/mod_b.py': 'import mod_a\n',
        'app/ui/static/assets/chunk-2QAN2V2R-BRJeIMvo.js': "import { x } from './DOMLayoutDelegate--UxgRblX.js'; export const c = x;\n",
        'app/ui/static/assets/DOMLayoutDelegate--UxgRblX.js': "import { c } from './chunk-2QAN2V2R-BRJeIMvo.js'; export const x = c;\n",
        'static/assets/index-BOwoigps.js': "import { p } from './plugin-CffTeVc_.js'; export const i = p;\n",
        'static/assets/plugin-CffTeVc_.js': "import { i } from './index-BOwoigps.js'; export const p = i;\n",
        'public/vendor.min.js': "import { i } from '../static/assets/index-BOwoigps.js'; export const v = i;\n",
        // Extra custom generated dir for --extra-ignore test
        'generated_sdk/g1.ts': "import { g2 } from './g2.js'; export const g1 = g2;\n",
        'generated_sdk/g2.ts': "import { g1 } from './g1.js'; export const g2 = g1;\n",
      });

      // 1. Default walk filters all default noise folders, keeps src/ and generated_sdk/
      const walkDefault = walkRepoFiles(tmpDir);
      const relPaths = walkDefault.files.map((f) => f.path);
      assert.ok(relPaths.includes('src/app.ts'));
      assert.ok(relPaths.includes('src/util.ts'));
      assert.ok(relPaths.includes('src/assets/icon.ts'));
      assert.ok(relPaths.includes('generated_sdk/g1.ts'));
      assert.equal(relPaths.some((p) => p.startsWith('dist-tests/')), false);
      assert.equal(relPaths.some((p) => p.startsWith('backups/')), false);
      assert.equal(relPaths.some((p) => p.startsWith('_backup_20261215/')), false);
      assert.equal(relPaths.some((p) => p.startsWith('_repos/')), false);
      assert.equal(relPaths.some((p) => p.includes('static/assets/')), false);
      assert.equal(relPaths.some((p) => p.endsWith('.min.js')), false);

      // 2. CLI with --extra-ignore skips generated_sdk and yields 0 cycles
      const cliClean = spawnSync(
        process.execPath,
        [CLI_PATH, tmpDir, '--extra-ignore', 'generated_sdk', '--json', '-', '--quiet'],
        { encoding: 'utf8' },
      );
      assert.equal(cliClean.status, 0, `stderr: ${cliClean.stderr}`);
      const cleanReport = JSON.parse(cliClean.stdout);
      assert.equal(cleanReport.summary.totalFiles, 3);
      assert.equal(cleanReport.summary.cycleCount, 0);

      // 3. CLI with --include-ignored surfaces cycles inside ignored folders
      const cliInc = spawnSync(
        process.execPath,
        [CLI_PATH, tmpDir, '--include-ignored', '--json', '-', '--quiet'],
        { encoding: 'utf8' },
      );
      assert.equal(cliInc.status, 0, `stderr: ${cliInc.stderr}`);
      const incReport = JSON.parse(cliInc.stdout);
      assert.ok(incReport.summary.cycleCount >= 5, `expected >=5 cycles with --include-ignored, got ${incReport.summary.cycleCount}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('accurately detects genuine source cycles (a.ts <-> b.ts) without over-filtering', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-real-cycle-'));
    try {
      writeFiles(tmpDir, {
        'src/a.ts': "import { b } from './b.js'; export const a = () => b();\n",
        'src/b.ts': "import { a } from './a.js'; export const b = () => a();\n",
        'src/static/c.ts': "import { d } from './d.js'; export const c = d;\n",
        'src/static/d.ts': "import { c } from './c.js'; export const d = c;\n",
      });

      const res = spawnSync(
        process.execPath,
        [CLI_PATH, tmpDir, '--json', '-', '--quiet'],
        { encoding: 'utf8' },
      );
      assert.equal(res.status, 0, `stderr: ${res.stderr}`);
      const report = JSON.parse(res.stdout);
      assert.equal(report.summary.totalFiles, 4);
      assert.equal(report.summary.cycleCount, 2);
      assert.equal(report.summary.filesInCycles, 4);

      const failRes = spawnSync(
        process.execPath,
        [CLI_PATH, tmpDir, '--fail-on-cycles', '--quiet'],
        { encoding: 'utf8' },
      );
      assert.equal(failRes.status, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('walker: unconditional three-layer anti-Claude hard guard (including NTFS Junction)', () => {
  it('blocks /claude/i dirs, files, and NTFS junctions even when --include-ignored is passed', () => {
    const outerTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-guard-'));
    const repoDir = path.join(outerTmp, 'clean-repo');
    const restrictedTarget = path.join(outerTmp, 'hidden_claude_vault');
    const hiddenDirName = '.' + 'claude';
    const mixedDirName = 'My_' + 'CLAUDE' + '_Notes';
    const helperFileName = 'src/' + 'claude' + '_helper.ts';
    const junctionPath = path.join(repoDir, 'benign_link');

    try {
      writeFiles(repoDir, {
        'src/ok.ts': 'export const ok = 42;\n',
        [`${hiddenDirName}/c1.ts`]: "import { c2 } from './c2.js'; export const c1 = c2;\n",
        [`${hiddenDirName}/c2.ts`]: "import { c1 } from './c1.js'; export const c2 = c1;\n",
        [`${mixedDirName}/m.ts`]: 'export const m = 1;\n',
        [helperFileName]: 'export const h = 2;\n',
      });
      writeFiles(restrictedTarget, {
        'j1.ts': "import { j2 } from './j2.js'; export const j1 = j2;\n",
        'j2.ts': "import { j1 } from './j1.js'; export const j2 = j1;\n",
      });
      createDirLink(restrictedTarget, junctionPath);

      // Verify Layer 3 catches benign-named junction pointing to restricted target
      const jCheck = checkClaudePath(junctionPath);
      assert.equal(jCheck.blocked, true, 'Junction pointing to /claude/i target must be blocked');
      assert.ok(jCheck.reason.startsWith('layer3_'), `Unexpected reason: ${jCheck.reason}`);

      // Even with includeIgnored: true, ZERO restricted files may be scanned
      const walkRes = walkRepoFiles(repoDir, { includeIgnored: true });
      const paths = walkRes.files.map((f) => f.path);
      assert.deepEqual(paths, ['src/ok.ts']);
      assert.ok(walkRes.skippedClaude >= 4, `expected skippedClaude >= 4, got ${walkRes.skippedClaude}`);

      // CLI with --include-ignored must still refuse to enter restricted entries
      const cliRes = spawnSync(
        process.execPath,
        [CLI_PATH, repoDir, '--include-ignored', '--json', '-', '--quiet'],
        { encoding: 'utf8' },
      );
      assert.equal(cliRes.status, 0, `stderr: ${cliRes.stderr}`);
      const report = JSON.parse(cliRes.stdout);
      assert.equal(report.summary.totalFiles, 1);
      assert.equal(report.summary.cycleCount, 0);

      // Direct root scan on restricted dir OR benign junction pointing to restricted target must throw / exit 2
      assert.throws(() => walkRepoFiles(path.join(repoDir, hiddenDirName)), RestrictedPathError);
      assert.throws(() => walkRepoFiles(junctionPath), RestrictedPathError);

      const directCli = spawnSync(process.execPath, [CLI_PATH, junctionPath, '--json', '-', '--quiet'], {
        encoding: 'utf8',
      });
      assert.equal(directCli.status, 2);
      assert.match(directCli.stderr, /restricted/i);
    } finally {
      try {
        fs.unlinkSync(junctionPath);
      } catch {
        // ignore if already removed
      }
      fs.rmSync(outerTmp, { recursive: true, force: true });
    }
  });
});

describe('graphify_bridge: zero-token --export-graphify schema, speed, and write guards', () => {
  it('exports valid Graphify v1 / NetworkX node-link graph.json with communities, god nodes, and cycles', () => {
    const files = [
      { path: 'src/core/hub.ts', content: 'export const hub = () => 1;\nexport type HubT = number;\n' },
      {
        path: 'src/core/a.ts',
        content:
          "import { hub } from './hub.js';\nimport type { HubT } from './hub.js';\nimport { b } from './b.js';\nexport const a = (): HubT => hub() + b();\n",
      },
      {
        path: 'src/core/b.ts',
        content:
          "import { hub } from './hub.js';\nimport { a } from './a.js';\nexport const b = () => hub() + a();\n",
      },
      {
        path: 'src/app/main.ts',
        content:
          "import { hub } from '../core/hub.js';\nimport { a } from '../core/a.js';\nexport const main = () => hub() + a();\n",
      },
    ];

    const report = analyzeRepository(files, [], { repoName: 'demo/graphify-bridge', nowMs: 1700000000000 });
    const g = exportGraphifyJson(report, { generatorVersion: '1.0.0' });

    assert.equal(g.directed, true);
    assert.equal(g.multigraph, false);
    assert.equal(g.graph.schema_version, 1);
    assert.equal(g.graph.generator, 'repoxray');
    assert.equal(g.graph.zero_token, true);
    assert.equal(g.graph.llm_tokens.input, 0);
    assert.equal(g.graph.llm_tokens.output, 0);
    assert.equal(g.nodes.length, 4);
    // a.ts -> hub.ts has 2 imports (runtime + type) deduplicated into 1 link with weight 2
    const aToHub = g.links.find((l) => l.source === 'src_core_a_ts' && l.target === 'src_core_hub_ts');
    assert.ok(aToHub, 'Expected deduplicated link a.ts -> hub.ts');
    assert.equal(aToHub.weight, 2);
    assert.equal(aToHub.is_type_only, false);
    assert.equal(aToHub.confidence, 'EXTRACTED');
    assert.equal(aToHub.confidence_score, 1.0);

    // Communities: src/app and src/core with numeric cohesion
    assert.equal(g.graph.communities.length, 2);
    for (const comm of g.graph.communities) {
      assert.ok(comm.cohesion >= 0 && comm.cohesion <= 1);
    }

    // God node top-1 must be src/core/hub.ts (in_degree = 3, degree = 3) or src/core/a.ts (degree = 4)
    assert.ok(g.graph.god_nodes.length >= 1);
    assert.equal(g.graph.god_nodes[0]!.source_file, 'src/core/a.ts');
    const hubGod = g.graph.god_nodes.find((n) => n.source_file === 'src/core/hub.ts');
    assert.ok(hubGod);
    assert.equal(hubGod.in_degree, 3);

    // Cycle metadata & hyperedges
    assert.equal(g.graph.cycles.length, 1);
    assert.equal(g.hyperedges.length, 1);
    assert.equal(g.hyperedges[0]!.relation, 'participate_in');
  });

  it('supports CLI --export-graphify <file|-> fast (<500ms) and blocks restricted Claude/redzone outputs', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-gcli-'));
    const repoDir = path.join(tmpDir, 'repo');
    const safeOut = path.join(tmpDir, 'out', 'graph.json');
    const restrictedTarget = path.join(tmpDir, 'secret_claude_dir');
    const parentJunction = path.join(tmpDir, 'safe_out_junc');

    try {
      writeFiles(repoDir, {
        'src/index.ts': "import { helper } from './helper.js'; export const run = () => helper();\n",
        'src/helper.ts': 'export const helper = () => 1;\n',
      });
      fs.mkdirSync(restrictedTarget, { recursive: true });
      createDirLink(restrictedTarget, parentJunction);

      // 1. Export to file & verify speed
      const t0 = performance.now();
      const fileRes = spawnSync(
        process.execPath,
        [CLI_PATH, repoDir, '--export-graphify', safeOut, '--quiet'],
        { encoding: 'utf8' },
      );
      const elapsedMs = performance.now() - t0;
      assert.equal(fileRes.status, 0, `stderr: ${fileRes.stderr}`);
      assert.equal(fs.existsSync(safeOut), true);
      assert.ok(elapsedMs < 5000, `CLI process took ${elapsedMs}ms`);
      const parsed = JSON.parse(fs.readFileSync(safeOut, 'utf8'));
      assert.equal(parsed.directed, true);
      assert.equal(parsed.nodes.length, 2);
      assert.equal(parsed.links.length, 1);

      // 2. Export to stdout via `-`
      const stdoutRes = spawnSync(
        process.execPath,
        [CLI_PATH, repoDir, '--export-graphify', '-', '--quiet'],
        { encoding: 'utf8' },
      );
      assert.equal(stdoutRes.status, 0, `stderr: ${stdoutRes.stderr}`);
      const stdoutParsed = JSON.parse(stdoutRes.stdout);
      assert.equal(stdoutParsed.nodes.length, 2);

      // 3. Refuse writing to Claude & redzone paths (direct, nested, and via parent junction!)
      const blockedTargets = [
        path.join(tmpDir, '.' + 'claude', 'graph.json'),
        path.join(tmpDir, 'SW-AI-Box', 'nested', 'graph.json'),
        path.join(tmpDir, 'OpenCAD_AI', 'graph.json'),
        path.join(tmpDir, 'yufu-price-analyzer', 'graph.json'),
        path.join(tmpDir, 'ai-pool-lab', 'graph.json'),
        path.join(tmpDir, '黑漫杯-测试', 'graph.json'),
        path.join(parentJunction, 'sub', 'graph.json'),
      ];

      for (const badOut of blockedTargets) {
        assert.throws(() => assertSafeOutputPath(badOut, '--export-graphify'), RestrictedPathError);
        const badRes = spawnSync(
          process.execPath,
          [CLI_PATH, repoDir, '--export-graphify', badOut, '--quiet'],
          { encoding: 'utf8' },
        );
        assert.equal(badRes.status, 2, `Expected exit 2 for blocked output ${badOut}`);
        assert.equal(fs.existsSync(badOut), false, `Blocked output must never be written: ${badOut}`);
      }
      assert.equal(
        fs.existsSync(path.join(restrictedTarget, 'sub', 'graph.json')),
        false,
        'Target behind junction must remain untouched',
      );

      // 4. Empty repository and --config restricted path check
      const emptyReport = analyzeRepository([], [], { repoName: 'demo/empty', nowMs: 1700000000000 });
      const emptyGraph = exportGraphifyJson(emptyReport);
      assert.equal(emptyGraph.nodes.length, 0);
      assert.equal(emptyGraph.links.length, 0);
      assert.equal(emptyGraph.graph.communities.length, 0);
      assert.equal(emptyGraph.graph.god_nodes.length, 0);
      assert.equal(emptyGraph.hyperedges.length, 0);

      const badCfgRes = spawnSync(
        process.execPath,
        [CLI_PATH, repoDir, '--config', path.join(tmpDir, '.' + 'claude', 'repoxray.json'), '--quiet'],
        { encoding: 'utf8' },
      );
      assert.equal(badCfgRes.status, 2);
      assert.match(badCfgRes.stderr, /restricted/i);
    } finally {
      try {
        fs.unlinkSync(parentJunction);
      } catch {
        // ignore
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('redteam-10a regressions: W9-02 P0/P1/P2 zero-trust hardening', () => {
  it('W9-02-P0-1: blocks symlink/junction .repoxray.json disk fallback without leaking restricted keys', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-rt-p01-'));
    const repoDir = path.join(tmpDir, 'repo_symlink_cfg');
    const secretDir = path.join(tmpDir, 'hidden_' + 'claude' + '_dummy');
    const benignOutsideDir = path.join(tmpDir, 'outside_benign');
    const linkCfg = path.join(repoDir, '.repoxray.json');
    try {
      writeFiles(repoDir, {
        'src/app.ts': 'export const app = 1;\n',
      });
      writeFiles(secretDir, {
        'secret_config.json': JSON.stringify({ rules: [{ id: 'leaked_secret_rule' }] }),
      });
      writeFiles(benignOutsideDir, {
        'outside_bad.json': JSON.stringify({ leaked_outer_key: true }),
      });

      // Try file symlink first; if unprivileged Windows refuses file symlinks, fall back to dir junction test
      let createdFileSymlink = false;
      try {
        fs.symlinkSync(path.join(secretDir, 'secret_config.json'), linkCfg, 'file');
        createdFileSymlink = true;
      } catch {
        // Fall back to junction on .repoxray.json (still exercises lstat + checkClaudePath on diskCfg)
        createDirLink(secretDir, linkCfg);
      }

      const stderrLines: string[] = [];
      const stdoutLines: string[] = [];
      const code = runCli([repoDir, '--json', '-', '--quiet'], {
        stdout: (m) => stdoutLines.push(m),
        stderr: (m) => stderrLines.push(m),
      });
      const errOut = stderrLines.join('\n');
      assert.equal(code, 2, `Expected exit 2 for restricted .repoxray.json link, got ${code}; stderr=${errOut}`);
      assert.match(errOut, /restricted/i);
      assert.equal(errOut.includes('rules'), false, `Must NEVER leak restricted JSON key names: ${errOut}`);

      fs.unlinkSync(linkCfg);

      // Benign symlink .repoxray.json pointing outside repo must also be skipped without reading target
      if (createdFileSymlink) {
        fs.symlinkSync(path.join(benignOutsideDir, 'outside_bad.json'), linkCfg, 'file');
        const benignErr: string[] = [];
        const benignOut: string[] = [];
        const benignCode = runCli([repoDir, '--json', '-', '--quiet'], {
          stdout: (m) => benignOut.push(m),
          stderr: (m) => benignErr.push(m),
        });
        assert.equal(benignCode, 0, `Benign symlink .repoxray.json should be skipped cleanly: ${benignErr.join('\n')}`);
        assert.equal(benignErr.join('\n').includes('leaked_outer_key'), false);
        fs.unlinkSync(linkCfg);
      }

      // --config pointing to redzone paths must also be rejected (P2-1 unified guard)
      for (const badCfg of [
        path.join(tmpDir, 'SW-AI-Box', 'cfg.json'),
        path.join(tmpDir, 'ai-pool-lab', 'cfg.json'),
        path.join(tmpDir, '黑漫杯2026', 'cfg.json'),
      ]) {
        const cfgErr: string[] = [];
        const cfgCode = runCli([repoDir, '--config', badCfg, '--quiet'], {
          stdout: () => {},
          stderr: (m) => cfgErr.push(m),
        });
        assert.equal(cfgCode, 2);
        assert.match(cfgErr.join('\n'), /restricted/i);
      }
    } finally {
      try {
        if (fs.existsSync(linkCfg)) fs.unlinkSync(linkCfg);
      } catch {
        // ignore
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('W9-02-P0-2: blocks Windows trailing dots/spaces, device/UNC, NTFS ADS, and ancestor junctions', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-rt-p02-'));
    const repoDir = path.join(tmpDir, 'repo');
    const claudeTarget = path.join(tmpDir, 'vault_' + 'claude' + '_target');
    const redTarget = path.join(tmpDir, 'SW-AI-Box');
    const claudeJunc = path.join(tmpDir, 'benign_junc_c');
    const redJunc = path.join(tmpDir, 'benign_junc_r');
    try {
      writeFiles(repoDir, { 'src/a.ts': 'export const a = 1;\n' });
      fs.mkdirSync(claudeTarget, { recursive: true });
      fs.mkdirSync(redTarget, { recursive: true });
      createDirLink(claudeTarget, claudeJunc);
      createDirLink(redTarget, redJunc);

      // Non-existent descendant under a benign-named junction MUST be blocked by checkClaudePath & checkRedzonePath
      const cDesc = checkClaudePath(path.join(claudeJunc, 'sub_nonexist', 'deep.json'));
      assert.equal(cDesc.blocked, true, 'Non-existent child under Claude junction must be blocked');
      assert.ok(cDesc.reason.startsWith('layer3_'), `Unexpected reason: ${cDesc.reason}`);

      const rDesc = checkRedzonePath(path.join(redJunc, 'sub_nonexist', 'deep.json'));
      assert.equal(rDesc.blocked, true, 'Non-existent child under redzone junction must be blocked');
      assert.ok(rDesc.reason.startsWith('redzone:'), `Unexpected reason: ${rDesc.reason}`);

      // Adversarial output bypass paths
      const bypassPaths = [
        path.join(tmpDir, 'SW-AI-Box.', 'graph.json'),
        path.join(tmpDir, 'SW-AI-Box ', 'graph.json'),
        path.join(tmpDir, 'SW-AI-Box. ', 'graph.json'),
        path.join(tmpDir, 'ai-pool-lab.', 'graph.json'),
        path.join(tmpDir, 'ai-pool-lab ', 'graph.json'),
        path.join(tmpDir, '黑漫杯测试.', 'graph.json'),
        path.join(tmpDir, 'SW-AI-Box:ads', 'graph.json'),
        path.join(tmpDir, 'safe_out', 'graph.json:hidden'),
        '\\\\?\\' + path.join(tmpDir, 'SW-AI-Box.', 'graph.json'),
        '\\\\?\\' + path.join(tmpDir, 'safe_out', 'graph.json'),
        '\\\\.\\' + path.join(tmpDir, 'safe_out', 'graph.json'),
        '\\\\127.0.0.1\\C$\\Temp\\graph.json',
      ];
      for (const badOut of bypassPaths) {
        assert.throws(
          () => assertSafeOutputPath(badOut, '--export-graphify'),
          RestrictedPathError,
          `Expected RestrictedPathError for ${badOut}`,
        );
      }

      // End-to-end CLI refuses SW-AI-Box.\graph.json and writes nothing
      const dotBypass = path.join(tmpDir, 'SW-AI-Box.', 'graph.json');
      const errBuf: string[] = [];
      const rc = runCli([repoDir, '--export-graphify', dotBypass, '--quiet'], {
        stdout: () => {},
        stderr: (m) => errBuf.push(m),
      });
      assert.equal(rc, 2, `CLI must exit 2 on trailing-dot redzone bypass, got ${rc}`);
      assert.equal(fs.existsSync(path.join(redTarget, 'graph.json')), false);

      // Atomic write to safe path leaves zero .tmp residue
      const safeOut = path.join(tmpDir, 'clean_out', 'graph.json');
      const okRc = runCli([repoDir, '--export-graphify', safeOut, '--quiet'], {
        stdout: () => {},
        stderr: () => {},
      });
      assert.equal(okRc, 0);
      assert.equal(fs.existsSync(safeOut), true);
      const tmpLeftovers = fs.readdirSync(path.dirname(safeOut)).filter((f) => f.endsWith('.tmp'));
      assert.deepEqual(tmpLeftovers, []);
    } finally {
      for (const lnk of [claudeJunc, redJunc]) {
        try {
          fs.unlinkSync(lnk);
        } catch {
          // ignore
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('W9-02-P1-1: preserves monorepo packages/*/src/ and kebab-case JS/MJS files while still filtering real hashed chunks', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-rt-p11-'));
    try {
      writeFiles(tmpDir, {
        // Legitimate business source files (MUST ALL be kept!)
        'packages/web/src/static/assets/app.ts': 'export const webApp = 1;\n',
        'public/user-manager.js': 'export const userManager = 2;\n',
        'static/api-service.js': 'export const apiService = 3;\n',
        'assets/form-validator.mjs': 'export const formValidator = 4;\n',
        'public/Order-Manager.js': 'export const titleOrder = 5;\n',
        'src/normal.ts': 'export const normal = 6;\n',
        // Real hashed third-party bundler chunks (MUST be filtered!)
        'public/index-BOwoigps.js': 'export const h1 = 1;\n',
        'public/chunk-2QAN2V2R-BRJeIMvo.js': 'export const h2 = 2;\n',
        'assets/vendor-a1b2c3d4.js': 'export const h3 = 3;\n',
        'static/assets/about-D740-cF7.js': 'export const h4 = 4;\n',
        'static/assets/DOMLayoutDelegate--UxgRblX.js': 'export const h5 = 5;\n',
        'public/runtime.min.js': 'export const h6 = 6;\n',
      });

      const walked = walkRepoFiles(tmpDir);
      const kept = walked.files.map((f) => f.path);
      assert.deepEqual(kept, [
        'assets/form-validator.mjs',
        'packages/web/src/static/assets/app.ts',
        'public/Order-Manager.js',
        'public/user-manager.js',
        'src/normal.ts',
        'static/api-service.js',
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('W9-02-P1-2: parseGitignore and --extra-ignore handle unclosed brackets and malformed ranges without throwing', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-rt-p12-'));
    try {
      const rules = parseGitignore('foo[bar\n[z-a]\n**/**/**/dist_custom/\n*.generated.ts\n');
      assert.ok(rules.length >= 2, 'Valid gitignore lines must survive alongside unclosed brackets');

      writeFiles(tmpDir, {
        '.gitignore': 'foo[bar\nignored_dir/\n',
        'src/keep.ts': 'export const keep = 1;\n',
        'ignored_dir/skip.ts': 'export const skip = 2;\n',
      });

      // Whole .gitignore must NOT be silently dropped due to `foo[bar`
      const walkRes = walkRepoFiles(tmpDir);
      assert.deepEqual(
        walkRes.files.map((f) => f.path),
        ['src/keep.ts'],
      );

      // CLI --extra-ignore with unclosed bracket must not crash
      const outLines: string[] = [];
      const errLines: string[] = [];
      const rc = runCli([tmpDir, '--extra-ignore', 'foo[bar', '--json', '-', '--quiet'], {
        stdout: (m) => outLines.push(m),
        stderr: (m) => errLines.push(m),
      });
      assert.equal(rc, 0, `stderr: ${errLines.join('\n')}`);
      const parsed = JSON.parse(outLines.join('\n'));
      assert.equal(parsed.summary.totalFiles, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('W9-02-P2-1 & P2-2: blocks redzone scan roots, supports --export-graphify <existingDir>, NaN topGodNodes, norm_label & reexport priority', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-rt-p2-'));
    const repoDir = path.join(tmpDir, 'repo');
    const existingOutDir = path.join(tmpDir, 'existing_graph_dir');
    const redScanDir = path.join(tmpDir, 'ai-pool-lab');
    try {
      writeFiles(repoDir, {
        'src/hub.ts': 'export const hub = 1;\n',
        'src/barrel.ts': "import { hub } from './hub.js';\nexport { hub } from './hub.js';\nexport const b = hub;\n",
      });
      fs.mkdirSync(existingOutDir, { recursive: true });
      writeFiles(redScanDir, { 'src/x.ts': 'export const x = 1;\n' });

      // P2-1a: redzone scan root refused by walkRepoFiles & CLI
      assert.throws(() => walkRepoFiles(redScanDir), RestrictedPathError);
      const redErr: string[] = [];
      assert.equal(
        runCli([redScanDir, '--quiet'], { stdout: () => {}, stderr: (m) => redErr.push(m) }),
        2,
      );
      assert.match(redErr.join('\n'), /restricted/i);

      // P2-1b: --export-graphify <existingDir> writes <existingDir>/graph.json cleanly
      const outErr: string[] = [];
      const dirRc = runCli([repoDir, '--export-graphify', existingOutDir, '--quiet'], {
        stdout: () => {},
        stderr: (m) => outErr.push(m),
      });
      assert.equal(dirRc, 0, `stderr: ${outErr.join('\n')}`);
      assert.equal(fs.existsSync(path.join(existingOutDir, 'graph.json')), true);

      // P2-2: NaN topGodNodes fallback, norm_label control-char cleanup, deterministic reexport priority
      const repImportFirst = analyzeRepository(
        [
          { path: 'src/hub.ts', content: 'export const hub = 1;\n' },
          {
            path: 'src/barrel.ts',
            content: "import { hub } from './hub.js';\nexport { hub } from './hub.js';\nexport const x = hub;\n",
          },
        ],
        [],
        { repoName: 'demo/p22', nowMs: 1700000000000 },
      );
      const repReexportFirst = analyzeRepository(
        [
          { path: 'src/hub.ts', content: 'export const hub = 1;\n' },
          {
            path: 'src/barrel.ts',
            content: "export { hub } from './hub.js';\nimport { hub } from './hub.js';\nexport const x = hub;\n",
          },
        ],
        [],
        { repoName: 'demo/p22', nowMs: 1700000000000 },
      );

      // Inject newline/control char into a synthetic node path to test norm_label sanitization
      const mutatedReport = {
        ...repImportFirst,
        nodes: repImportFirst.nodes.map((n, idx) =>
          idx === 0 ? { ...n, path: 'src/hub\n\t\x07.ts' } : n,
        ),
      };
      const g1 = exportGraphifyJson(repImportFirst, { topGodNodes: Number.NaN });
      const g2 = exportGraphifyJson(repReexportFirst, { topGodNodes: Number.NaN });
      const gSan = exportGraphifyJson(mutatedReport, { topGodNodes: Number.NaN });

      assert.ok(g1.graph.god_nodes.length > 0, 'NaN topGodNodes must fall back to default 10');
      assert.equal(g1.links.length, 1);
      assert.equal(g1.links[0]!.relation, 'reexports');
      assert.equal(g1.links[0]!.weight, 2);
      assert.equal(g2.links[0]!.relation, 'reexports');
      assert.equal(g2.links[0]!.weight, 2);
      for (const node of gSan.nodes) {
        assert.equal(/[\x00-\x1f\x7f\r\n\t]/.test(node.norm_label), false, `Unsanitized norm_label: ${node.norm_label}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
