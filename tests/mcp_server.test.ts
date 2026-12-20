import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  McpFrameDecoder,
  RepoXrayMcpServer,
  encodeMcpFrame,
  startStdioMcpServer,
} from '../src/mcp/server.js';
import type { JsonRpcResponse, McpFrameMode } from '../src/mcp/server.js';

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

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function parseFramedResponses(raw: Buffer, expectedMode: McpFrameMode): JsonRpcResponse[] {
  const decoder = new McpFrameDecoder();
  const events = [...decoder.push(raw), ...decoder.flush()];
  const out: JsonRpcResponse[] = [];
  for (const ev of events) {
    assert.equal(ev.kind, 'message', `Unexpected framing error: ${ev.errorMessage}`);
    assert.equal(ev.mode, expectedMode, `Expected ${expectedMode} response framing, got ${ev.mode}`);
    out.push(JSON.parse(ev.rawText!) as JsonRpcResponse);
  }
  return out;
}

function runMcpChildProcess(
  inputBuffers: Buffer[],
  extraArgs: string[] = [],
  chunkDelayMs = 0,
): Promise<{ status: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, 'mcp', ...extraArgs], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    child.stdout.on('data', (c) => outChunks.push(Buffer.from(c)));
    child.stderr.on('data', (c) => errChunks.push(Buffer.from(c)));
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({
        status,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });

    const writeSequentially = async () => {
      for (const buf of inputBuffers) {
        child.stdin.write(buf);
        if (chunkDelayMs > 0) {
          await new Promise((r) => setTimeout(r, chunkDelayMs));
        }
      }
      child.stdin.end();
    };
    void writeSequentially();
  });
}

function extractToolPayload(resp: JsonRpcResponse): {
  isError: boolean;
  payload: Record<string, unknown>;
  structuredContent?: Record<string, unknown>;
} {
  assert.equal(resp.error, undefined, `Unexpected JSON-RPC error: ${JSON.stringify(resp.error)}`);
  const res = resp.result as {
    content: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError: boolean;
  };
  assert.ok(Array.isArray(res.content) && res.content.length >= 1);
  assert.equal(res.content[0]!.type, 'text');
  return {
    isError: res.isError,
    payload: JSON.parse(res.content[0]!.text) as Record<string, unknown>,
    structuredContent: res.structuredContent,
  };
}

describe('mcp_server: CLI subcommand wiring & zero-network-port guarantee', () => {
  it('exposes repoxray mcp in --help, supports mcp --help, rejects unknown flags, and opens no HTTP/net ports', () => {
    const mainHelp = spawnSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
    assert.equal(mainHelp.status, 0);
    assert.match(mainHelp.stdout, /repoxray mcp/);

    const mcpHelp = spawnSync(process.execPath, [CLI_PATH, 'mcp', '--help'], { encoding: 'utf8' });
    assert.equal(mcpHelp.status, 0);
    assert.match(mcpHelp.stdout, /repoxray_scan/);
    assert.match(mcpHelp.stdout, /repoxray_blast_radius/);
    assert.match(mcpHelp.stdout, /repoxray_cycles/);
    assert.match(mcpHelp.stdout, /repoxray_check_rules/);

    const badFlag = spawnSync(process.execPath, [CLI_PATH, 'mcp', '--invalid-flag'], { encoding: 'utf8' });
    assert.equal(badFlag.status, 2);
    assert.match(badFlag.stderr, /Unknown option/);

    const serverSource = fs.readFileSync(path.join(REPO_ROOT, 'src', 'mcp', 'server.ts'), 'utf8');
    assert.equal(/node:(?:http|https|net|dgram|tls)/.test(serverSource), false, 'MCP server must not import network modules');
    assert.equal(/\.listen\s*\(/.test(serverSource), false, 'MCP server must never open listening ports');
  });
});

describe('mcp_server: dual-framing stdio transport, handshakes & oversized frame guard', () => {
  it('supports Content-Length framing (including split multi-byte chunks & Content-Type header) and all 3 MCP versions', async () => {
    const messages = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    ];

    const body0 = Buffer.from(JSON.stringify(messages[0]), 'utf8');
    const customHeaderFrame = Buffer.concat([
      Buffer.from(
        `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${body0.length}\r\n\r\n`,
        'ascii',
      ),
      body0,
    ]);
    const restFrames = Buffer.concat(
      messages.slice(1).map((m) => encodeMcpFrame(m, 'content-length')),
    );
    const combined = Buffer.concat([customHeaderFrame, restFrames]);

    // Slice into awkward 17-byte chunks to verify streaming reassembly
    const chunks: Buffer[] = [];
    for (let i = 0; i < combined.length; i += 17) {
      chunks.push(combined.subarray(i, i + 17));
    }

    const res = await runMcpChildProcess(chunks);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.equal(res.stderr, '', `Expected clean stderr, got: ${res.stderr}`);

    const responses = parseFramedResponses(res.stdout, 'content-length');
    // notifications/initialized must produce NO response -> exactly 3 responses
    assert.equal(responses.length, 3);

    const initResult = responses[0]!.result as {
      protocolVersion: string;
      capabilities: { tools: { listChanged: boolean } };
      serverInfo: { name: string; version: string };
    };
    assert.equal(responses[0]!.id, 1);
    assert.equal(initResult.protocolVersion, '2025-06-18');
    assert.equal(initResult.serverInfo.name, 'repoxray');
    assert.match(initResult.serverInfo.version, /^\d+\.\d+\.\d+/);
    assert.deepEqual(initResult.capabilities.tools, { listChanged: false });

    assert.equal(responses[1]!.id, 2);
    assert.deepEqual(responses[1]!.result, {});

    assert.equal(responses[2]!.id, 3);
    const toolsList = (responses[2]!.result as { tools: Array<{ name: string }> }).tools;
    assert.deepEqual(
      toolsList.map((t) => t.name),
      ['repoxray_scan', 'repoxray_blast_radius', 'repoxray_cycles', 'repoxray_check_rules'],
    );
  });

  it('supports NDJSON framing and negotiates 2025-03-26, 2024-11-05, and unknown protocol versions', async () => {
    const ndjsonPayload = [
      JSON.stringify({ jsonrpc: '2.0', id: 'v2', method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 'v1', method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 'v-fallback', method: 'initialize', params: { protocolVersion: '2023-01-01' } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 'p', method: 'ping' }),
    ].join('\n'); // intentionally omit trailing newline to verify EOF flush

    const res = await runMcpChildProcess([Buffer.from(ndjsonPayload, 'utf8')]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);

    const responses = parseFramedResponses(res.stdout, 'ndjson');
    assert.equal(responses.length, 4);
    assert.equal((responses[0]!.result as { protocolVersion: string }).protocolVersion, '2025-03-26');
    assert.equal((responses[1]!.result as { protocolVersion: string }).protocolVersion, '2024-11-05');
    assert.equal((responses[2]!.result as { protocolVersion: string }).protocolVersion, '2025-06-18');
    assert.deepEqual(responses[3]!.result, {});
  });

  it('enforces maxFrameBytes protection on both Content-Length and NDJSON frames and recovers cleanly', async () => {
    const oversizedBody = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping', pad: 'x'.repeat(400) }), 'utf8');
    const oversizedClFrame = Buffer.concat([
      Buffer.from(`Content-Length: ${oversizedBody.length}\r\n\r\n`, 'ascii'),
      oversizedBody,
    ]);
    const validClFrame = encodeMcpFrame({ jsonrpc: '2.0', id: 10, method: 'ping' }, 'content-length');

    const clRes = await runMcpChildProcess([oversizedClFrame, validClFrame], ['--max-frame-bytes', '200']);
    assert.equal(clRes.status, 0, `stderr: ${clRes.stderr}`);
    const clResponses = parseFramedResponses(clRes.stdout, 'content-length');
    assert.equal(clResponses.length, 2);
    assert.equal(clResponses[0]!.error?.code, JSONRPC_INVALID_REQUEST);
    assert.match(clResponses[0]!.error?.message ?? '', /exceeds maximum allowed/i);
    assert.equal(clResponses[1]!.id, 10);
    assert.deepEqual(clResponses[1]!.result, {});

    const oversizedNdjson = Buffer.from(
      `${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping', pad: 'y'.repeat(400) })}\n${JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping' })}\n`,
      'utf8',
    );
    const ndRes = await runMcpChildProcess([oversizedNdjson], ['--max-frame-bytes=200']);
    assert.equal(ndRes.status, 0, `stderr: ${ndRes.stderr}`);
    const ndResponses = parseFramedResponses(ndRes.stdout, 'ndjson');
    assert.equal(ndResponses.length, 2);
    assert.equal(ndResponses[0]!.error?.code, JSONRPC_INVALID_REQUEST);
    assert.equal(ndResponses[1]!.id, 12);
    assert.deepEqual(ndResponses[1]!.result, {});
  });
});

describe('mcp_server: end-to-end tools (scan, blast_radius, cycles, check_rules) & error codes', () => {
  it('executes all 4 core MCP tools end-to-end against a multi-language git fixture', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-mcp-e2e-'));
    try {
      git(repoDir, ['init']);
      git(repoDir, ['config', 'user.name', 'Test Engineer']);
      git(repoDir, ['config', 'user.email', 'engineer@example.com']);

      // Commit 1: clean baseline
      writeFiles(repoDir, {
        'tsconfig.json': '{"compilerOptions":{"target":"ES2022"}}',
        'src/core/leaf.ts': 'export const leaf = (x: number) => (x > 0 ? x + 1 : 0);\n',
        'src/core/mid.ts': "import { leaf } from './leaf.js';\nexport const mid = (x: number) => leaf(x) * 2;\n",
        'src/app/entry.ts': "import { mid } from '../core/mid.js';\nexport const entry = () => mid(5);\n",
        'src/ui/widget.ts': 'export const widget = () => "ui";\n',
        // Type-only TS cycle (must NOT appear in runtimeCycles!)
        'src/types/ta.ts': "import type { TB } from './tb.js';\nexport interface TA { b?: TB }\n",
        'src/types/tb.ts': "import type { TA } from './ta.js';\nexport interface TB { a?: TA }\n",
        // Python TYPE_CHECKING-only cycle (must NOT appear in runtimeCycles!)
        'pypkg/__init__.py': '',
        'pypkg/pa.py': 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from . import pb\nVAL_A = 1\n',
        'pypkg/pb.py': 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from . import pa\nVAL_B = 2\n',
      });
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'feat: clean base']);

      // Commit 2: introduce a real runtime cycle + a forbidden core->ui edge + a high-complexity file + .repoxray.json
      const complexBranches = Array.from({ length: 12 }, (_, idx) => `  if (n === ${idx}) return ${idx};`).join('\n');
      writeFiles(repoDir, {
        'src/core/leaf.ts': `import { widget } from '../ui/widget.js';\nexport function leaf(n: number): number {\n${complexBranches}\n  return widget().length;\n}\n`,
        'src/cycle/rt_a.ts': "import { rtB } from './rt_b.js';\nexport const rtA = () => rtB() + 1;\n",
        'src/cycle/rt_b.ts': "import { rtA } from './rt_a.js';\nexport const rtB = () => rtA() + 1;\n",
        '.repoxray.json': JSON.stringify(
          {
            maxCycles: 0,
            maxFileComplexity: 8,
            forbid: [
              {
                name: 'no-ui-in-core',
                from: 'src/core/**',
                to: 'src/ui/**',
                reason: 'Core must not import UI layer',
              },
            ],
          },
          null,
          2,
        ),
      });
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'feat: add runtime cycle and rule violation']);

      const requests = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'repoxray_scan',
            arguments: { path: repoDir, topN: 5 },
          },
        },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'repoxray_blast_radius',
            arguments: { path: repoDir, targets: 'src/core/leaf.ts', baseRef: 'HEAD~1' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'repoxray_blast_radius',
            arguments: { path: repoDir, targets: ['src/core/leaf.ts', 'src/does_not_exist.ts'] },
          },
        },
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'repoxray_cycles',
            arguments: { path: repoDir },
          },
        },
        {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'repoxray_check_rules',
            arguments: { path: repoDir },
          },
        },
        {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'repoxray_check_rules',
            arguments: { path: repoDir, maxCycles: 5, failOnWarnings: false },
          },
        },
      ];

      const stdinPayload = Buffer.concat(requests.map((r) => encodeMcpFrame(r, 'ndjson')));
      const res = await runMcpChildProcess([stdinPayload]);
      assert.equal(res.status, 0, `stderr: ${res.stderr}`);

      const responses = parseFramedResponses(res.stdout, 'ndjson');
      assert.equal(responses.length, 7);

      // 1. repoxray_scan
      const scan = extractToolPayload(responses[1]!);
      assert.equal(scan.isError, false);
      assert.ok(scan.structuredContent, '2025-06-18 must include structuredContent');
      const scanHealth = scan.payload.health as { grade: string; score: number };
      const scanStats = scan.payload.stats as {
        totalFiles: number;
        totalInternalEdges: number;
        runtimeEdges: number;
        typeOnlyEdges: number;
        cycleCount: number;
        typeOnlyCycleCount: number;
      };
      const scanLangs = scan.payload.languages as Record<string, number>;
      assert.match(scanHealth.grade, /^(A\+|A-|A|B\+|B|C|D|F)$/);
      assert.ok(scanHealth.score >= 0 && scanHealth.score <= 100);
      assert.equal(scanStats.totalFiles, 11);
      assert.ok(scanStats.runtimeEdges >= 4);
      assert.ok(scanStats.typeOnlyEdges >= 4);
      assert.equal(scanStats.cycleCount, 1);
      assert.equal(scanStats.typeOnlyCycleCount, 2);
      assert.equal(scanLangs.typescript, 8);
      assert.equal(scanLangs.python, 3);
      assert.ok(Array.isArray(scan.payload.topHotspots) && (scan.payload.topHotspots as unknown[]).length >= 1);
      const structure = scan.payload.structureSummary as {
        directories: unknown[];
        hubModules: unknown[];
        smells: unknown[];
      };
      assert.ok(structure.directories.length >= 1);
      assert.ok(structure.hubModules.length >= 1);

      // 2. repoxray_blast_radius (single target + baseRef cycleDelta)
      const blast1 = extractToolPayload(responses[2]!);
      assert.equal(blast1.isError, false);
      assert.deepEqual(blast1.payload.targets, ['src/core/leaf.ts']);
      assert.deepEqual(blast1.payload.unresolvedTargets, []);
      assert.deepEqual(blast1.payload.directDependents, ['src/core/mid.ts']);
      assert.deepEqual(blast1.payload.impactedModules, [
        'src/app/entry.ts',
        'src/core/leaf.ts',
        'src/core/mid.ts',
      ]);
      assert.match(String(blast1.payload.riskTier), /^(LOW|MEDIUM|HIGH|CRITICAL)$/);
      const cycleDelta = blast1.payload.cycleDelta as { added: unknown[] } | null;
      assert.ok(cycleDelta && cycleDelta.added.length === 1, 'Expected +1 added cycle vs HEAD~1');

      // 3. repoxray_blast_radius (array target including unresolved path)
      const blast2 = extractToolPayload(responses[3]!);
      assert.equal(blast2.isError, false);
      assert.deepEqual(blast2.payload.unresolvedTargets, ['src/does_not_exist.ts']);
      assert.deepEqual(blast2.payload.directDependents, ['src/core/mid.ts']);

      // 4. repoxray_cycles (strict runtime vs type-only separation, zero false positives)
      const cycles = extractToolPayload(responses[4]!);
      assert.equal(cycles.isError, false);
      assert.equal(cycles.payload.hasRuntimeCycles, true);
      assert.equal(cycles.payload.runtimeCycleCount, 1);
      assert.equal(cycles.payload.typeOnlyCycleCount, 2);
      const runtimeCycles = cycles.payload.runtimeCycles as Array<{ nodes: string[] }>;
      const typeOnlyCycles = cycles.payload.typeOnlyCycles as Array<{ nodes: string[] }>;
      assert.deepEqual(runtimeCycles[0]!.nodes, ['src/cycle/rt_a.ts', 'src/cycle/rt_b.ts']);
      const typeOnlyNodeSets = typeOnlyCycles.map((c) => c.nodes);
      assert.ok(
        typeOnlyNodeSets.some((ns) => ns.includes('src/types/ta.ts') && ns.includes('src/types/tb.ts')),
        'Expected TS import-type cycle in typeOnlyCycles',
      );
      assert.ok(
        typeOnlyNodeSets.some((ns) => ns.includes('pypkg/pa.py') && ns.includes('pypkg/pb.py')),
        'Expected Python TYPE_CHECKING cycle in typeOnlyCycles',
      );

      // 5. repoxray_check_rules (FAIL on forbid + maxCycles + maxFileComplexity)
      const rulesFail = extractToolPayload(responses[5]!);
      assert.equal(rulesFail.isError, false);
      assert.equal(rulesFail.payload.status, 'FAIL');
      assert.equal(rulesFail.payload.passed, false);
      assert.equal(rulesFail.payload.configFound, true);
      const violations = rulesFail.payload.violations as Array<{ ruleId: string; kind: string; severity: string }>;
      assert.ok(violations.some((v) => v.ruleId === 'no-ui-in-core' && v.kind === 'forbid'));
      assert.ok(violations.some((v) => v.kind === 'maxCycles'));
      assert.ok(violations.some((v) => v.kind === 'maxFileComplexity'));

      // 6. repoxray_check_rules with maxCycles override still fails due to forbid error rule
      const rulesPartial = extractToolPayload(responses[6]!);
      assert.equal(rulesPartial.payload.status, 'FAIL');
      const partialViolations = rulesPartial.payload.violations as Array<{ kind: string }>;
      assert.equal(partialViolations.some((v) => v.kind === 'maxCycles'), false);
      assert.equal(partialViolations.some((v) => v.kind === 'forbid'), true);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('returns PASS on clean rule-compliant repos and handles warning-only complexity threshold & malformed config', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoxray-mcp-rules-'));
    try {
      const branches = Array.from({ length: 10 }, (_, idx) => `  if (x === ${idx}) return ${idx};`).join('\n');
      writeFiles(tmpDir, {
        'src/core/a.ts': `export function a(x: number): number {\n${branches}\n  return -1;\n}\n`,
        'src/app/b.ts': "import { a } from '../core/a.js';\nexport const b = () => a(1);\n",
        '.repoxray.json': JSON.stringify({
          maxCycles: 0,
          forbid: [{ name: 'core-no-app', from: 'src/core/**', to: 'src/app/**' }],
        }),
      });

      const server = new RepoXrayMcpServer({ cwd: tmpDir, serverVersion: '1.1.0' });

      // Clean pass
      const passResp = server.handleParsedMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'repoxray_check_rules', arguments: { path: tmpDir } },
      })!;
      const passData = extractToolPayload(passResp);
      assert.equal(passData.isError, false);
      assert.equal(passData.payload.status, 'PASS');
      assert.equal(passData.payload.passed, true);
      assert.deepEqual(passData.payload.violations, []);

      // Inline complexity override fails by default (failOnWarnings: true)
      const failComplexResp = server.handleParsedMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'repoxray_check_rules',
          arguments: { path: tmpDir, maxFileComplexity: 5 },
        },
      })!;
      const failComplex = extractToolPayload(failComplexResp);
      assert.equal(failComplex.payload.status, 'FAIL');
      assert.equal(failComplex.payload.passed, false);

      // Same complexity override with failOnWarnings: false -> PASS while surfacing warningCount
      const warnPassResp = server.handleParsedMessage({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'repoxray_check_rules',
          arguments: { path: tmpDir, maxFileComplexity: 5, failOnWarnings: false },
        },
      })!;
      const warnPass = extractToolPayload(warnPassResp);
      assert.equal(warnPass.payload.status, 'PASS');
      assert.ok((warnPass.payload.summary as { warningCount: number }).warningCount >= 1);

      // Malformed .repoxray.json fails loudly as tool execution error (never silently PASSes)
      fs.writeFileSync(path.join(tmpDir, '.repoxray.json'), '{ "unknownBadKey": true }', 'utf8');
      const badCfgResp = server.handleParsedMessage({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'repoxray_check_rules', arguments: { path: tmpDir } },
      })!;
      const badCfg = extractToolPayload(badCfgResp);
      assert.equal(badCfg.isError, true);
      assert.equal((badCfg.payload.error as { code: string }).code, 'INVALID_CONFIG');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns standard JSON-RPC error codes for parse errors, unknown methods, invalid params & restricted paths', async () => {
    const server = new RepoXrayMcpServer({ cwd: REPO_ROOT, serverVersion: '1.1.0' });

    // -32700 Parse error
    const parseErr = server.handleRawJsonMessage('{ bad json')!;
    assert.equal(parseErr.error?.code, JSONRPC_PARSE_ERROR);

    // -32600 Invalid Request (batch array & wrong jsonrpc version)
    const batchErr = server.handleParsedMessage([])!;
    assert.equal(batchErr.error?.code, JSONRPC_INVALID_REQUEST);
    const verErr = server.handleParsedMessage({ jsonrpc: '1.0', id: 1, method: 'ping' })!;
    assert.equal(verErr.error?.code, JSONRPC_INVALID_REQUEST);

    // -32601 Method not found
    const methodErr = server.handleParsedMessage({ jsonrpc: '2.0', id: 2, method: 'unknown/method' })!;
    assert.equal(methodErr.error?.code, JSONRPC_METHOD_NOT_FOUND);

    // -32602 Invalid params: unknown tool, missing required args, wrong types, unknown extra key, path traversal
    const badParamCases = [
      { name: 'repoxray_unknown', arguments: { path: '.' } },
      { name: 'repoxray_scan', arguments: {} },
      { name: 'repoxray_scan', arguments: { path: '.', maxFiles: 0 } },
      { name: 'repoxray_scan', arguments: { path: '.', includeTests: 'yes' } },
      { name: 'repoxray_scan', arguments: { path: '.', rogueKey: 123 } },
      { name: 'repoxray_blast_radius', arguments: { path: '.' } },
      { name: 'repoxray_blast_radius', arguments: { path: '.', targets: [] } },
      { name: 'repoxray_blast_radius', arguments: { path: '.', targets: '../escape.ts' } },
      { name: 'repoxray_cycles', arguments: { path: '' } },
      { name: 'repoxray_check_rules', arguments: { path: '.', maxCycles: -1 } },
    ];

    badParamCases.forEach((params, idx) => {
      const resp = server.handleParsedMessage({
        jsonrpc: '2.0',
        id: `bad-${idx}`,
        method: 'tools/call',
        params,
      })!;
      assert.equal(
        resp.error?.code,
        JSONRPC_INVALID_PARAMS,
        `Expected -32602 for case #${idx} (${JSON.stringify(params)}), got ${JSON.stringify(resp)}`,
      );
    });

    // Security guard: restricted path & nonexistent directory return isError: true
    const restrictedResp = server.handleParsedMessage({
      jsonrpc: '2.0',
      id: 'sec-1',
      method: 'tools/call',
      params: { name: 'repoxray_scan', arguments: { path: path.join(os.tmpdir(), '.' + 'claude') } },
    })!;
    const restricted = extractToolPayload(restrictedResp);
    assert.equal(restricted.isError, true);
    assert.equal((restricted.payload.error as { code: string }).code, 'RESTRICTED_PATH');

    const missingResp = server.handleParsedMessage({
      jsonrpc: '2.0',
      id: 'sec-2',
      method: 'tools/call',
      params: {
        name: 'repoxray_scan',
        arguments: { path: path.join(os.tmpdir(), 'repoxray-definitely-missing-dir-xyz') },
      },
    })!;
    const missing = extractToolPayload(missingResp);
    assert.equal(missing.isError, true);
    assert.equal((missing.payload.error as { code: string }).code, 'PATH_NOT_FOUND');

    // In-process PassThrough stream sanity check on real repoxray repository
    const input = new PassThrough();
    const output = new PassThrough();
    const stderr = new PassThrough();
    const outChunks: Buffer[] = [];
    output.on('data', (c) => outChunks.push(Buffer.from(c)));

    const handle = startStdioMcpServer({ input, output, stderr, cwd: REPO_ROOT, serverVersion: '1.1.0' });
    input.write(
      encodeMcpFrame(
        {
          jsonrpc: '2.0',
          id: 'self-scan',
          method: 'tools/call',
          params: { name: 'repoxray_scan', arguments: { path: REPO_ROOT, includeTests: false } },
        },
        'content-length',
      ),
    );
    input.end();
    await handle.closed;

    const selfResponses = parseFramedResponses(Buffer.concat(outChunks), 'content-length');
    assert.equal(selfResponses.length, 1);
    const selfScan = extractToolPayload(selfResponses[0]!);
    assert.equal(selfScan.isError, false);
    assert.equal((selfScan.payload.stats as { cycleCount: number }).cycleCount, 0);
  });
});
