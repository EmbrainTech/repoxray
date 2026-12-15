import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeRepository, type FileInput } from '../src/core/index.js';

describe('regression_challenger: Python resolver & UTF-8 BOM edge cases', () => {
  it('resolves mixed submodule and __init__.py symbol in `from . import (sibling, PKG_CONST)`', () => {
    const files: FileInput[] = [
      { path: 'pkg/__init__.py', content: 'PKG_CONST = 99\n' },
      { path: 'pkg/sibling.py', content: 'X = 1\n' },
      { path: 'pkg/worker.py', content: 'from . import (sibling, PKG_CONST)\n' },
    ];

    const report = analyzeRepository(files, []);
    const targets = report.edges
      .filter((e) => e.from === 'pkg/worker.py')
      .map((e) => e.to)
      .sort();

    assert.deepEqual(targets, ['pkg/__init__.py', 'pkg/sibling.py']);
  });

  it('parses line-1 Python import when file starts with UTF-8 BOM', () => {
    const files: FileInput[] = [
      { path: 'py/a.py', content: '\uFEFFfrom . import b\n' },
      { path: 'py/b.py', content: '\uFEFFX = 1\n' },
    ];

    const report = analyzeRepository(files, []);
    const targets = report.edges
      .filter((e) => e.from === 'py/a.py')
      .map((e) => e.to);

    assert.deepEqual(targets, ['py/b.py']);
  });
});
