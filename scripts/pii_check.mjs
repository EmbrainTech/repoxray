#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-test',
  '.repoxray',
]);

const SKIP_REL_PREFIXES = [
  'docs/assets/app',
];

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.zip', '.tar', '.gz', '.bz2', '.7z', '.wasm', '.pdf',
]);

const ALLOWED_EMAIL_DOMAINS = new Set([
  'users.noreply.github.com',
  'example.com',
  'example.org',
  'example.net',
  'test.local',
  'localhost',
]);

// Construct regex patterns dynamically so this file never triggers false-positive self-matches.
const RULES = [
  {
    name: 'windows-user-path',
    regex: new RegExp(
      ['[A-Za-z]:', '[/\\\\]{1,2}', 'Use', 'rs', '[/\\\\]{1,2}', '[A-Za-z0-9._-]+'].join(''),
      'g'
    ),
  },
  {
    name: 'macos-user-path',
    regex: new RegExp(
      ['(?<![A-Za-z0-9_])', '/Use', 'rs/', '[A-Za-z0-9._-]+'].join(''),
      'g'
    ),
  },
  {
    name: 'linux-home-path',
    regex: new RegExp(
      ['(?<![A-Za-z0-9_])', '/ho', 'me/', '[A-Za-z0-9._-]+'].join(''),
      'g'
    ),
  },
  {
    name: 'github-classic-token',
    regex: new RegExp(
      ['\\b', 'gh', '[pousr]_', '[A-Za-z0-9]{20,}', '\\b'].join(''),
      'g'
    ),
  },
  {
    name: 'github-fine-grained-pat',
    regex: new RegExp(
      ['\\b', 'github_', 'pat_', '[A-Za-z0-9_]{20,}', '\\b'].join(''),
      'g'
    ),
  },
  {
    name: 'sk-secret-key',
    regex: new RegExp(
      ['\\b', 'sk-', '[A-Za-z0-9_-]{16,}', '\\b'].join(''),
      'g'
    ),
  },
  {
    name: 'google-api-key',
    regex: new RegExp(
      ['\\b', 'AI', 'za', '[A-Za-z0-9_-]{20,}', '\\b'].join(''),
      'g'
    ),
  },
  {
    name: 'aws-access-key',
    regex: new RegExp(
      ['\\b', 'AK', 'IA', '[0-9A-Z]{16}', '\\b'].join(''),
      'g'
    ),
  },
  {
    name: 'private-key-pem',
    regex: new RegExp(
      ['-----BEGIN ', '[A-Z ]*', 'PRIVATE KEY-----'].join(''),
      'g'
    ),
  },
  {
    name: 'personal-email',
    regex: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?![A-Za-z0-9.-])/g,
    filter: (match) => {
      const atIdx = match.lastIndexOf('@');
      const domain = match.slice(atIdx + 1).toLowerCase();
      return !ALLOWED_EMAIL_DOMAINS.has(domain);
    },
  },
];

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function shouldSkipRel(relPosix) {
  for (const prefix of SKIP_REL_PREFIXES) {
    if (relPosix === prefix || relPosix.startsWith(prefix + '/')) {
      return true;
    }
  }
  return false;
}

function collectFiles(dir, acc) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = toPosix(path.relative(ROOT, full));
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || shouldSkipRel(rel)) {
        continue;
      }
      collectFiles(full, acc);
    } else if (entry.isFile()) {
      if (shouldSkipRel(rel)) {
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      if (BINARY_EXTS.has(ext)) {
        continue;
      }
      acc.push({ full, rel });
    }
  }
}

function isLikelyBinary(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

const files = [];
collectFiles(ROOT, files);
files.sort((a, b) => a.rel.localeCompare(b.rel));

const findings = [];

for (const file of files) {
  const buf = fs.readFileSync(file.full);
  if (isLikelyBinary(buf)) {
    continue;
  }
  const text = buf.toString('utf8');
  const lines = text.split(/\r?\n/);

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    for (const rule of RULES) {
      rule.regex.lastIndex = 0;
      let match;
      while ((match = rule.regex.exec(line)) !== null) {
        const value = match[0];
        if (rule.filter && !rule.filter(value)) {
          continue;
        }
        findings.push({
          file: file.rel,
          line: lineIdx + 1,
          rule: rule.name,
          snippet: value.length > 32 ? `${value.slice(0, 12)}...${value.slice(-4)}` : value,
        });
      }
    }
  }
}

if (findings.length > 0) {
  console.error(`PII check failed: found ${findings.length} potential leak(s):`);
  for (const f of findings) {
    console.error(`  ${f.file}:${f.line} [${f.rule}] ${f.snippet}`);
  }
  process.exit(1);
}

console.log(`PII check passed: scanned ${files.length} file(s), 0 leaks found.`);
