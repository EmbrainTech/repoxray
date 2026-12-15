function isPyIdentStart(ch) {
    const c = ch.charCodeAt(0);
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}
function isPyIdentPart(ch) {
    const c = ch.charCodeAt(0);
    return isPyIdentStart(ch) || (c >= 48 && c <= 57);
}
function tokenizePython(lex) {
    const s = lex.masked;
    const n = s.length;
    const tokens = [];
    let line = 1;
    let complexity = 1;
    let parenDepth = 0;
    let i = 0;
    while (i < n) {
        const ch = s[i];
        if (ch === '\n') {
            line++;
            // Check if previous non-space char on this line was `\` (explicit line continuation)
            let k = i - 1;
            while (k >= 0 && (s[k] === ' ' || s[k] === '\t' || s[k] === '\r'))
                k--;
            const escapedNewline = k >= 0 && s[k] === '\\';
            if (parenDepth === 0 && !escapedNewline) {
                if (tokens.length > 0 && tokens[tokens.length - 1].kind !== 'newline') {
                    tokens.push({ kind: 'newline', text: '\n', line: line - 1 });
                }
            }
            i++;
            continue;
        }
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\\') {
            i++;
            continue;
        }
        const strLit = lex.strings.get(i);
        if (strLit) {
            tokens.push({ kind: 'string', text: strLit.value, line: strLit.line });
            for (let k = i; k < strLit.end; k++) {
                if (s[k] === '\n')
                    line++;
            }
            i = strLit.end;
            continue;
        }
        if (isPyIdentStart(ch)) {
            let j = i + 1;
            while (j < n && isPyIdentPart(s[j]))
                j++;
            const word = s.slice(i, j);
            tokens.push({ kind: 'ident', text: word, line });
            if (word === 'if' ||
                word === 'elif' ||
                word === 'for' ||
                word === 'while' ||
                word === 'except' ||
                word === 'with' ||
                word === 'and' ||
                word === 'or') {
                complexity++;
            }
            i = j;
            continue;
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            parenDepth++;
        }
        else if ((ch === ')' || ch === ']' || ch === '}') && parenDepth > 0) {
            parenDepth--;
        }
        tokens.push({ kind: 'punct', text: ch, line });
        i++;
    }
    return { tokens, complexity };
}
function computeIndentWidth(line) {
    let width = 0;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === ' ')
            width += 1;
        else if (ch === '\t')
            width += 4;
        else
            break;
    }
    return width;
}
/**
 * Identifies 1-based line numbers inside `if TYPE_CHECKING:` / `if typing.TYPE_CHECKING:` /
 * `if t.TYPE_CHECKING:` indented blocks (and inline single-line suites).
 */
function findTypeCheckingLines(maskedLines) {
    const result = new Set();
    const activeIndents = [];
    const tcRegex = /^if\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)*TYPE_CHECKING\b[^:]*:(.*)$/;
    for (let idx = 0; idx < maskedLines.length; idx++) {
        const rawLine = maskedLines[idx];
        const trimmed = rawLine.trim();
        if (!trimmed)
            continue;
        const indent = computeIndentWidth(rawLine);
        while (activeIndents.length > 0 && indent <= activeIndents[activeIndents.length - 1]) {
            activeIndents.pop();
        }
        const match = tcRegex.exec(trimmed);
        if (match) {
            const inlineSuite = (match[1] ?? '').trim();
            if (inlineSuite.length > 0) {
                result.add(idx + 1);
            }
            else {
                activeIndents.push(indent);
            }
            continue;
        }
        if (activeIndents.length > 0) {
            result.add(idx + 1);
        }
    }
    return result;
}
export function parsePython(path, lex) {
    const { tokens, complexity } = tokenizePython(lex);
    const imports = [];
    const exportsSet = new Set();
    // Check top-level def/class in original lines (column 0) for export heuristic
    const maskedLines = lex.masked.split('\n');
    const typeCheckingLines = findTypeCheckingLines(maskedLines);
    for (const rawLine of maskedLines) {
        const m = rawLine.match(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
        if (m && !m[1].startsWith('_')) {
            exportsSet.add(m[1]);
        }
    }
    const len = tokens.length;
    let atStatementStart = true;
    for (let i = 0; i < len; i++) {
        const tok = tokens[i];
        if (tok.kind === 'newline' || (tok.kind === 'punct' && tok.text === ';')) {
            atStatementStart = true;
            continue;
        }
        // Track __all__ = ["foo", "bar"]
        if (atStatementStart &&
            tok.kind === 'ident' &&
            tok.text === '__all__' &&
            tokens[i + 1]?.kind === 'punct' &&
            tokens[i + 1].text === '=') {
            let j = i + 2;
            while (j < len && tokens[j].kind !== 'newline') {
                if (tokens[j].kind === 'string') {
                    exportsSet.add(tokens[j].text);
                }
                j++;
            }
            atStatementStart = false;
            i = j - 1;
            continue;
        }
        if (atStatementStart && tok.kind === 'ident' && tok.text === 'import') {
            let j = i + 1;
            while (j < len && tokens[j].kind !== 'newline' && !(tokens[j].kind === 'punct' && tokens[j].text === ';')) {
                let modName = '';
                while (j < len && (tokens[j].kind === 'ident' || (tokens[j].kind === 'punct' && tokens[j].text === '.'))) {
                    modName += tokens[j].text;
                    j++;
                }
                if (modName) {
                    imports.push({
                        specifier: modName,
                        kind: 'static',
                        line: tok.line,
                        symbols: [],
                        isTypeOnly: typeCheckingLines.has(tok.line),
                    });
                }
                // Skip optional `as alias`
                if (tokens[j]?.kind === 'ident' && tokens[j].text === 'as') {
                    j += 2;
                }
                if (tokens[j]?.kind === 'punct' && tokens[j].text === ',') {
                    j++;
                    continue;
                }
                break;
            }
            atStatementStart = false;
            i = j - 1;
            continue;
        }
        if (atStatementStart && tok.kind === 'ident' && tok.text === 'from') {
            let j = i + 1;
            let dots = '';
            while (j < len && tokens[j].kind === 'punct' && tokens[j].text === '.') {
                dots += '.';
                j++;
            }
            let modPart = '';
            while (j < len &&
                !(tokens[j].kind === 'ident' && tokens[j].text === 'import') &&
                tokens[j].kind !== 'newline') {
                if (tokens[j].kind === 'ident' || (tokens[j].kind === 'punct' && tokens[j].text === '.')) {
                    modPart += tokens[j].text;
                }
                j++;
            }
            const specifier = dots + modPart;
            if (specifier && tokens[j]?.kind === 'ident' && tokens[j].text === 'import') {
                j++;
                const symbols = [];
                while (j < len && tokens[j].kind !== 'newline' && !(tokens[j].kind === 'punct' && tokens[j].text === ';')) {
                    const cur = tokens[j];
                    if (cur.kind === 'punct' && (cur.text === '(' || cur.text === ')' || cur.text === ',')) {
                        j++;
                        continue;
                    }
                    if (cur.kind === 'punct' && cur.text === '*') {
                        symbols.push('*');
                        j++;
                        continue;
                    }
                    if (cur.kind === 'ident') {
                        if (cur.text === 'as' && tokens[j + 1]?.kind === 'ident') {
                            j += 2;
                            continue;
                        }
                        symbols.push(cur.text);
                    }
                    j++;
                }
                imports.push({
                    specifier,
                    kind: 'static',
                    line: tok.line,
                    symbols,
                    isTypeOnly: typeCheckingLines.has(tok.line),
                });
                atStatementStart = false;
                i = j - 1;
                continue;
            }
        }
        atStatementStart = false;
    }
    return {
        path,
        language: 'python',
        loc: lex.loc,
        codeLines: lex.codeLines,
        commentLines: lex.commentLines,
        complexity,
        imports,
        exports: Array.from(exportsSet).sort(),
    };
}
