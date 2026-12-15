import type { FileInput, ParsedFileResult } from '../types.js';
import { detectLanguage, lexSource } from '../lexer.js';
import { normalizeRepoPath } from '../path_posix.js';
import { parseTsJs } from './ts_js.js';
import { parsePython } from './python.js';
import { parseRust } from './rust.js';
import { parseGo } from './go.js';

export { parseTsJs } from './ts_js.js';
export { parsePython } from './python.js';
export { parseRust, flattenRustUseTree } from './rust.js';
export { parseGo } from './go.js';

export function parseSourceFile(file: FileInput): ParsedFileResult | null {
  const normPath = normalizeRepoPath(file.path);
  const language = detectLanguage(normPath);
  if (!language) {
    return null;
  }

  const lex = lexSource(file.content, language);
  switch (language) {
    case 'typescript':
    case 'javascript':
      return parseTsJs(normPath, lex);
    case 'python':
      return parsePython(normPath, lex);
    case 'rust':
      return parseRust(normPath, lex);
    case 'go':
      return parseGo(normPath, lex);
  }
}
