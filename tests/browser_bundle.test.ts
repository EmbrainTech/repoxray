import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeRepository,
  computeBlastRadius,
  renderSvgCard,
} from '../src/core/index.js';
import * as githubClient from '../src/browser/github_client.js';

function resolveRepoRoot(): string {
  const oneUp = path.resolve(import.meta.dirname, '..');
  if (fs.existsSync(path.join(oneUp, 'docs', 'index.html'))) return oneUp;
  const twoUp = path.resolve(import.meta.dirname, '../..');
  if (fs.existsSync(path.join(twoUp, 'docs', 'index.html'))) return twoUp;
  return process.cwd();
}

const REPO_ROOT = resolveRepoRoot();

function collectJsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

function stripJsComments(source: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

describe('browser_bundle: compiled ESM cleanliness & docs/index.html wiring', () => {
  it('compiles docs/assets/app/ with zero node:* imports, Buffer, process, or require()', () => {
    const appDir = path.join(REPO_ROOT, 'docs', 'assets', 'app');
    assert.equal(fs.existsSync(appDir), true, 'docs/assets/app must exist after build');
    assert.equal(fs.existsSync(path.join(appDir, 'browser', 'main.js')), true);
    assert.equal(fs.existsSync(path.join(appDir, 'browser', 'github_client.js')), true);
    assert.equal(fs.existsSync(path.join(appDir, 'core', 'index.js')), true);

    const jsFiles = collectJsFiles(appDir);
    assert.ok(jsFiles.length >= 10);

    for (const file of jsFiles) {
      const text = fs.readFileSync(file, 'utf8');
      const codeOnly = stripJsComments(text);
      assert.equal(
        /\b(?:from|import)\s*['"]node:|\bimport\s*\(\s*['"]node:/.test(codeOnly),
        false,
        `Found node:* import in ${file}`,
      );
      assert.equal(/\brequire\s*\(/.test(codeOnly), false, `Found require() in ${file}`);
      assert.equal(/\bprocess\./.test(codeOnly), false, `Found process.* reference in ${file}`);
      assert.equal(/\bBuffer\b/.test(codeOnly), false, `Found Buffer reference in ${file}`);
    }
  });

  it('references ./assets/app/browser/main.js as ES module in docs/index.html and includes .nojekyll', () => {
    const html = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'index.html'), 'utf8');
    assert.match(html, /<script[^>]*type=["']module["'][^>]*src=["']\.\/assets\/app\/browser\/main\.js["']/);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'docs', '.nojekyll')), true);
  });
});

describe('browser_bundle: github_client URL parsing, rate-limit fetchers & offline demo', () => {
  it('runs end-to-end offline demo analysis using DEMO_FILES and DEMO_COMMITS', () => {
    const { DEMO_FILES, DEMO_COMMITS } = githubClient;
    assert.ok(Array.isArray(DEMO_FILES) && DEMO_FILES.length >= 4);
    assert.ok(Array.isArray(DEMO_COMMITS) && DEMO_COMMITS.length >= 1);

    const configManifests = new Set(['tsconfig.json', 'package.json', 'pyproject.toml', 'cargo.toml', 'go.mod']);
    const expectedSourceCount = DEMO_FILES.filter(
      (f) => !configManifests.has(path.posix.basename(f.path).toLowerCase()),
    ).length;

    const report = analyzeRepository(DEMO_FILES, DEMO_COMMITS, { repoName: 'EmbrainTech/repoxray-demo' });
    assert.equal(report.summary.totalFiles, expectedSourceCount);
    assert.equal(report.nodes.length, expectedSourceCount);
    assert.ok(report.edges.length >= 1);

    const blast = computeBlastRadius(report, [report.nodes[0].path]);
    assert.ok(blast.totalImpactedCount >= 1);

    const svg = renderSvgCard(report, { theme: 'auto' });
    assert.match(svg, /^<svg[\s>]/);
    assert.equal(/<script/i.test(svg), false);
  });

  it('parses GitHub repo URLs including owner/repo, .git suffix, and /tree/feat/slash-branch', () => {
    const mod = githubClient as Record<string, unknown>;
    const candidateNames = [
      'parseGitHubUrl',
      'parseGithubUrl',
      'parseRepoUrl',
      'parseGitHubRepoUrl',
      'parseRepoSpec',
      'parseRepositoryUrl',
    ];
    let parserFn: ((input: string) => Record<string, unknown> | null) | undefined;
    for (const name of candidateNames) {
      if (typeof mod[name] === 'function') {
        parserFn = mod[name] as (input: string) => Record<string, unknown> | null;
        break;
      }
    }
    if (!parserFn) {
      for (const [k, v] of Object.entries(mod)) {
        if (typeof v === 'function' && /parse.*(url|repo|github)/i.test(k)) {
          parserFn = v as (input: string) => Record<string, unknown> | null;
          break;
        }
      }
    }
    assert.ok(parserFn, 'github_client.ts must export a URL parser function');

    const r1 = parserFn('https://github.com/EmbrainTech/repoxray');
    assert.ok(r1);
    assert.equal(r1.owner, 'EmbrainTech');
    assert.equal(r1.repo, 'repoxray');

    const r2 = parserFn('EmbrainTech/repoxray');
    assert.ok(r2);
    assert.equal(r2.owner, 'EmbrainTech');
    assert.equal(r2.repo, 'repoxray');

    const r3 = parserFn('https://github.com/EmbrainTech/repoxray.git');
    assert.ok(r3);
    assert.equal(r3.owner, 'EmbrainTech');
    assert.equal(r3.repo, 'repoxray');

    const r4 = parserFn('https://github.com/EmbrainTech/repoxray/tree/feat/slash-branch');
    assert.ok(r4);
    assert.equal(r4.owner, 'EmbrainTech');
    assert.equal(r4.repo, 'repoxray');
    const branchVal = r4.branch ?? r4.ref;
    assert.equal(branchVal, 'feat/slash-branch');
  });

  it('uses raw.githubusercontent.com without Auth when unauthenticated, uses git/blobs with Auth when PAT set, and propagates truncated', async () => {
    const mod = githubClient as Record<string, unknown>;
    const fetchNames = [
      'fetchGitHubRepo',
      'fetchGithubRepo',
      'fetchGitHubRepository',
      'fetchRepo',
      'fetchRepository',
      'loadGitHubRepo',
    ];
    let fetchFn: ((...args: unknown[]) => Promise<Record<string, unknown>>) | undefined;
    for (const name of fetchNames) {
      if (typeof mod[name] === 'function') {
        fetchFn = mod[name] as (...args: unknown[]) => Promise<Record<string, unknown>>;
        break;
      }
    }
    if (!fetchFn) {
      for (const [k, v] of Object.entries(mod)) {
        if (typeof v === 'function' && /fetch.*(repo|github)/i.test(k)) {
          fetchFn = v as (...args: unknown[]) => Promise<Record<string, unknown>>;
          break;
        }
      }
    }
    assert.ok(fetchFn, 'github_client.ts must export a GitHub repository fetcher function');

    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];

    const makeHeadersMap = (init?: RequestInit['headers']): Record<string, string> => {
      const out: Record<string, string> = {};
      if (!init) return out;
      if (init instanceof Headers) {
        init.forEach((v, k) => {
          out[k.toLowerCase()] = v;
        });
      } else if (Array.isArray(init)) {
        for (const [k, v] of init) out[k.toLowerCase()] = v;
      } else {
        for (const [k, v] of Object.entries(init)) out[k.toLowerCase()] = String(v);
      }
      return out;
    };

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = makeHeadersMap(init?.headers);
      calls.push({ url, headers });

      if (url.endsWith('/repos/EmbrainTech/repoxray')) {
        return new Response(JSON.stringify({ default_branch: 'main', full_name: 'EmbrainTech/repoxray' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/git/trees/')) {
        return new Response(
          JSON.stringify({
            sha: 'treesha123',
            truncated: true,
            tree: [{ path: 'src/index.ts', type: 'blob', sha: 'blobsha1', size: 22 }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/commits')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.startsWith('https://raw.githubusercontent.com/')) {
        return new Response('export const x = 1;\n', { status: 200 });
      }
      if (url.includes('/git/blobs/blobsha1')) {
        return new Response('export const x = 1;\n', { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    try {
      // Unauthenticated run
      calls.length = 0;
      const unauth = await fetchFn('https://github.com/EmbrainTech/repoxray');
      assert.equal(unauth.truncated, true);
      const rawCalls = calls.filter((c) => c.url.startsWith('https://raw.githubusercontent.com/'));
      assert.equal(rawCalls.length, 1);
      assert.equal(rawCalls[0].headers.authorization, undefined);
      assert.equal(calls.some((c) => c.url.includes('/git/blobs/')), false);

      // Authenticated PAT run (try options `{ token }`, string token, or `{ pat }` depending on signature)
      calls.length = 0;
      let auth = await fetchFn('https://github.com/EmbrainTech/repoxray', { token: 'synth_pat_val' });
      if (calls.filter((c) => c.url.includes('/git/blobs/blobsha1')).length === 0) {
        calls.length = 0;
        auth = await fetchFn('https://github.com/EmbrainTech/repoxray', 'synth_pat_val');
      }
      if (calls.filter((c) => c.url.includes('/git/blobs/blobsha1')).length === 0) {
        calls.length = 0;
        auth = await fetchFn('https://github.com/EmbrainTech/repoxray', { pat: 'synth_pat_val' });
      }
      const finalBlobCalls = calls.filter((c) => c.url.includes('/git/blobs/blobsha1'));
      assert.equal(finalBlobCalls.length, 1, 'Expected git/blobs fetch in PAT mode');
      assert.match(finalBlobCalls[0].headers.authorization ?? '', /^Bearer synth_pat_val/);
      assert.equal(calls.some((c) => c.url.startsWith('https://raw.githubusercontent.com/')), false);
      assert.ok(auth);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
