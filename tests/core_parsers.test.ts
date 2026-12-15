import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeRepository,
  parseSourceFile,
  type FileInput,
} from '../src/core/index.js';

describe('core_parsers: TS/JS lexical & module resolution', () => {
  it('ignores comments, strings, template literals, and regex literals while parsing multiline imports', () => {
    const files: FileInput[] = [
      {
        path: 'src/entry.ts',
        content: [
          "// import { fake1 } from './fake1.js';",
          '/* import { fake2 } from "./fake2.js";',
          '   export * from "./fake3.js"; */',
          'const str1 = "import { fake4 } from \'./fake4.js\'; require(\'./fake5\')";',
          'const tpl = `import { fake6 } from "./fake6.js"`;',
          'const rx = /import\\s+.*from\\s+[\'"]\\.\\/fake7[\'"]/g;',
          'const ratio = 10 / 2;',
          'import {',
          '  alpha,',
          '  beta,',
          "} from './real.js';",
          "import type { MyType } from './types.js';",
          "const lazy = () => import('./lazy.js');",
          "const cjs = require('./legacy');",
          'export const out = alpha() + beta() + ratio + str1.length + tpl.length + rx.source.length;',
        ].join('\n'),
      },
      { path: 'src/real.ts', content: 'export const alpha = () => 1; export const beta = () => 2;' },
      { path: 'src/types.ts', content: 'export interface MyType { id: string; }' },
      { path: 'src/lazy.ts', content: 'export default function load() { return 42; }' },
      { path: 'src/legacy.js', content: 'module.exports = { ok: true };' },
    ];

    const parsed = parseSourceFile(files[0]);
    if (!parsed) assert.fail('Expected parseSourceFile to parse src/entry.ts');
    assert.equal(parsed.language, 'typescript');
    const specifiers = parsed.imports.map((imp) => imp.specifier);
    assert.deepEqual(specifiers, ['./real.js', './types.js', './lazy.js', './legacy']);
    assert.equal(parsed.imports.find((i) => i.specifier === './types.js')?.isTypeOnly, true);
    assert.equal(parsed.imports.find((i) => i.specifier === './lazy.js')?.kind, 'dynamic');
    assert.equal(parsed.imports.find((i) => i.specifier === './legacy')?.kind, 'require');

    const report = analyzeRepository(files, []);
    const fromEntry = report.edges.filter((e) => e.from === 'src/entry.ts').map((e) => e.to).sort();
    assert.deepEqual(fromEntry, [
      'src/lazy.ts',
      'src/legacy.js',
      'src/real.ts',
      'src/types.ts',
    ]);
  });

  it('resolves tsconfig.json JSONC, paths aliases, external extends fallback, .js->.tsx, and barrel re-exports', () => {
    const files: FileInput[] = [
      {
        path: 'tsconfig.json',
        content: `{
          // JSONC comment & unresolvable external extends must not break parsing
          "extends": "@tsconfig/node22/tsconfig.json",
          "compilerOptions": {
            "baseUrl": ".", /* trailing comma below */
            "paths": {
              "@app/*": ["src/*"],
              "@shared": ["src/shared/index.ts"],
            },
          },
        }`,
      },
      {
        path: 'src/app.ts',
        content: [
          "import { Widget } from '@app/ui/widget.js';",
          "import { sharedVal } from '@shared';",
          "import { mjsVal } from './mod.mjs';",
          'export const run = () => Widget() + sharedVal + mjsVal;',
        ].join('\n'),
      },
      { path: 'src/ui/widget.tsx', content: 'export const Widget = () => 1;' },
      { path: 'src/shared/index.ts', content: "export * from './core.js';\nexport { helper } from './helper.js';" },
      { path: 'src/shared/core.ts', content: 'export const sharedVal = 2;' },
      { path: 'src/shared/helper.ts', content: 'export const helper = () => 3;' },
      { path: 'src/mod.mts', content: 'export const mjsVal = 4;' },
    ];

    const report = analyzeRepository(files, []);
    const appTargets = report.edges.filter((e) => e.from === 'src/app.ts').map((e) => e.to).sort();
    assert.deepEqual(appTargets, [
      'src/mod.mts',
      'src/shared/index.ts',
      'src/ui/widget.tsx',
    ]);

    const barrelEdges = report.edges.filter((e) => e.from === 'src/shared/index.ts');
    assert.deepEqual(barrelEdges.map((e) => e.to).sort(), [
      'src/shared/core.ts',
      'src/shared/helper.ts',
    ]);
    assert.ok(barrelEdges.every((e) => e.kind === 'reexport'));
  });

  it('resolves monorepo nested tsconfig.json per workspace package', () => {
    const files: FileInput[] = [
      {
        path: 'packages/web/tsconfig.json',
        content: '{"compilerOptions":{"baseUrl":".","paths":{"@pkg/*":["src/*"]}}}',
      },
      {
        path: 'packages/api/tsconfig.json',
        content: '{"compilerOptions":{"baseUrl":".","paths":{"@pkg/*":["src/*"]}}}',
      },
      {
        path: 'packages/web/src/index.ts',
        content: "import { render } from '@pkg/view.js';\nexport { render };",
      },
      { path: 'packages/web/src/view.ts', content: 'export const render = () => "web";' },
      {
        path: 'packages/api/src/index.ts',
        content: "import { serve } from '@pkg/server.js';\nexport { serve };",
      },
      { path: 'packages/api/src/server.ts', content: 'export const serve = () => "api";' },
    ];

    const report = analyzeRepository(files, []);
    assert.ok(report.edges.some((e) => e.from === 'packages/web/src/index.ts' && e.to === 'packages/web/src/view.ts'));
    assert.ok(report.edges.some((e) => e.from === 'packages/api/src/index.ts' && e.to === 'packages/api/src/server.ts'));
    assert.equal(report.edges.some((e) => e.from === 'packages/web/src/index.ts' && e.to === 'packages/api/src/server.ts'), false);
  });
});

describe('core_parsers: Python lexical & package resolution', () => {
  it('ignores multiline docstrings/comments and resolves relative dots, __init__.py, and src/ layout', () => {
    const files: FileInput[] = [
      {
        path: 'pyproject.toml',
        content: '[project]\nname = "demoapp"\nversion = "0.1.0"\n',
      },
      { path: 'src/demoapp/__init__.py', content: 'VERSION = "1.0"\n' },
      { path: 'src/demoapp/root_mod.py', content: 'def ping():\n    return "pong"\n' },
      { path: 'src/demoapp/core/__init__.py', content: '' },
      { path: 'src/demoapp/core/db.py', content: 'class Engine:\n    pass\n' },
      { path: 'src/demoapp/sub/__init__.py', content: 'PKG_CONST = 99\n' },
      { path: 'src/demoapp/sub/sibling.py', content: 'def help_me():\n    return 1\n' },
      {
        path: 'src/demoapp/sub/worker.py',
        content: [
          '"""',
          'import fake_os',
          'from .fake_rel import nothing',
          '"""',
          "'''",
          'from ..fake_parent import nope',
          "'''",
          '# from .commented import skip_me',
          'import json',
          'from . import (',
          '    sibling,',
          '    PKG_CONST,',
          ')',
          'from .. import root_mod',
          'from ..core.db import Engine',
          'from demoapp.core import db',
          '',
          'def run():',
          '    if True:',
          '        return Engine()',
          '    return json.dumps({"ok": True})',
        ].join('\n'),
      },
    ];

    const worker = files[files.length - 1];
    const parsed = parseSourceFile(worker);
    if (!parsed) assert.fail('Expected parseSourceFile to parse worker.py');
    assert.equal(parsed.language, 'python');
    const specs = parsed.imports.map((i) => i.specifier);
    assert.equal(specs.some((s) => s.includes('fake_')), false);
    assert.equal(specs.some((s) => s.includes('commented')), false);

    const report = analyzeRepository(files, []);
    const targets = report.edges.filter((e) => e.from === 'src/demoapp/sub/worker.py').map((e) => e.to).sort();
    assert.deepEqual(
      [...new Set(targets)],
      [
        'src/demoapp/core/db.py',
        'src/demoapp/root_mod.py',
        'src/demoapp/sub/__init__.py',
        'src/demoapp/sub/sibling.py',
      ],
    );
    const workerNode = report.nodes.find((n) => n.path === 'src/demoapp/sub/worker.py');
    assert.ok(workerNode?.externalImports.includes('json'));
  });
});

describe('core_parsers: Rust lexical, lifetimes, mod, use-trees & cfg(test)', () => {
  it('handles raw strings, nested block comments, lifetimes, mod.rs vs file.rs, nested use trees, and cfg(test) isolation', () => {
    const files: FileInput[] = [
      { path: 'Cargo.toml', content: '[package]\nname = "rtest"\nversion = "0.1.0"\n' },
      {
        path: 'src/lib.rs',
        content: [
          '/* outer /* nested use crate::fake_nested; */ still outer mod fake_outer; */',
          'pub mod network;',
          'pub mod utils;',
          'pub mod engine;',
        ].join('\n'),
      },
      {
        path: 'src/network.rs',
        content: [
          'pub mod codec;',
          "pub fn banner<'a, 'b>(s: &'a str, _t: &'static str) -> &'a str {",
          '    let _raw1 = r#"use crate::fake_raw1; mod fake_mod1;"#;',
          '    let _raw2 = r##"contains "# inside use crate::fake_raw2;"##;',
          "    let _ch = '\\'';",
          "    let _uni = '\\u{1F600}';",
          '    s',
          '}',
        ].join('\n'),
      },
      {
        path: 'src/network/codec.rs',
        content: 'pub fn encode() -> u8 { 1 }',
      },
      {
        path: 'src/utils/mod.rs',
        content: 'pub mod hash;\npub mod helper;\n',
      },
      {
        path: 'src/utils/helper.rs',
        content: 'pub fn trim() {}',
      },
      {
        path: 'src/utils/hash.rs',
        content: [
          'use crate::network::{codec, self};',
          'use super::helper;',
          'use std::collections::HashMap;',
          'pub fn digest() -> u8 {',
          '    let _ = codec::encode();',
          '    helper::trim();',
          '    0',
          '}',
        ].join('\n'),
      },
      {
        path: 'src/engine.rs',
        content: [
          'use crate::utils::hash;',
          'pub fn run() -> u8 { hash::digest() }',
          '#[cfg(test)]',
          'mod tests {',
          '    use super::*;',
          '    #[test]',
          '    fn test_run() { assert_eq!(run(), 0); }',
          '}',
        ].join('\n'),
      },
    ];

    const netParsed = parseSourceFile(files[2]);
    if (!netParsed) assert.fail('Expected parseSourceFile to parse src/network.rs');
    assert.equal(netParsed.language, 'rust');
    assert.deepEqual(netParsed.imports.map((i) => i.specifier), ['codec']);

    const report = analyzeRepository(files, []);
    // No false self-loop from #[cfg(test)] mod tests { use super::*; }
    assert.equal(report.edges.some((e) => e.from === 'src/engine.rs' && e.to === 'src/engine.rs'), false);
    assert.equal(report.cycles.length, 0);

    // network.rs (non-mod.rs) resolves `mod codec;` -> src/network/codec.rs
    assert.ok(report.edges.some((e) => e.from === 'src/network.rs' && e.to === 'src/network/codec.rs'));
    // utils/mod.rs resolves `mod hash;` -> src/utils/hash.rs
    assert.ok(report.edges.some((e) => e.from === 'src/utils/mod.rs' && e.to === 'src/utils/hash.rs'));
    // nested use crate::{...} and super:: in utils/hash.rs
    const hashTargets = report.edges.filter((e) => e.from === 'src/utils/hash.rs').map((e) => e.to).sort();
    assert.deepEqual(hashTargets, [
      'src/network.rs',
      'src/network/codec.rs',
      'src/utils/helper.rs',
    ]);
  });
});

describe('core_parsers: Go go.mod, replace, raw strings, and package linking', () => {
  it('resolves go.mod module + replace directives and links multi-file packages without false intra-package cycles', () => {
    const files: FileInput[] = [
      {
        path: 'go.mod',
        content: [
          'module github.com/acme/service',
          '',
          'go 1.24',
          '',
          'replace github.com/acme/localpkg => ./third_party/localpkg',
        ].join('\n'),
      },
      {
        path: 'cmd/app/main.go',
        content: [
          'package main',
          '',
          'import (',
          '\t"fmt"',
          '\t"github.com/acme/service/internal/auth"',
          '\t"github.com/acme/localpkg/helper"',
          ')',
          '',
          '// import "github.com/acme/service/fake_comment"',
          'const raw = `import "github.com/acme/service/fake_raw"`',
          '',
          'func main() {',
          '\tfmt.Println(auth.Token(), helper.Help())',
          '}',
        ].join('\n'),
      },
      {
        path: 'internal/auth/token.go',
        content: 'package auth\n\nfunc Token() string { return "tok" }\n',
      },
      {
        path: 'internal/auth/verify.go',
        content: 'package auth\n\nfunc Verify() bool { return true }\n',
      },
      {
        path: 'third_party/localpkg/go.mod',
        content: 'module github.com/acme/localpkg\n\ngo 1.24\n',
      },
      {
        path: 'third_party/localpkg/helper/helper.go',
        content: 'package helper\n\nfunc Help() string { return "ok" }\n',
      },
    ];

    const parsedMain = parseSourceFile(files[1]);
    if (!parsedMain) assert.fail('Expected parseSourceFile to parse cmd/app/main.go');
    assert.equal(parsedMain.language, 'go');
    assert.deepEqual(
      parsedMain.imports.map((i) => i.specifier).sort(),
      [
        'fmt',
        'github.com/acme/localpkg/helper',
        'github.com/acme/service/internal/auth',
      ],
    );

    const report = analyzeRepository(files, []);
    const mainTargets = report.edges.filter((e) => e.from === 'cmd/app/main.go').map((e) => e.to).sort();
    // Canonical primary Go package file resolution prevents quadratic N x M all-pairs edges
    assert.deepEqual(mainTargets, [
      'internal/auth/token.go',
      'third_party/localpkg/helper/helper.go',
    ]);
    assert.equal(report.cycles.length, 0);
  });
});
