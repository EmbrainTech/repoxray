function isGoIdentStart(ch) {
    const c = ch.charCodeAt(0);
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}
function isGoIdentPart(ch) {
    const c = ch.charCodeAt(0);
    return isGoIdentStart(ch) || (c >= 48 && c <= 57);
}
function isExportedGoIdent(name) {
    if (!name)
        return false;
    const c = name.charCodeAt(0);
    return c >= 65 && c <= 90;
}
function tokenizeGo(lex) {
    const s = lex.masked;
    const n = s.length;
    const tokens = [];
    let line = 1;
    let complexity = 1;
    let i = 0;
    while (i < n) {
        const ch = s[i];
        if (ch === '\n') {
            line++;
            i++;
            continue;
        }
        if (ch === ' ' || ch === '\t' || ch === '\r') {
            i++;
            continue;
        }
        const strLit = lex.strings.get(i);
        if (strLit) {
            if (ch === '"' || ch === '`') {
                tokens.push({
                    kind: 'string',
                    text: strLit.value,
                    line: strLit.line,
                });
            }
            for (let k = i; k < strLit.end; k++) {
                if (s[k] === '\n')
                    line++;
            }
            i = strLit.end;
            continue;
        }
        if (isGoIdentStart(ch)) {
            let j = i + 1;
            while (j < n && isGoIdentPart(s[j]))
                j++;
            const word = s.slice(i, j);
            tokens.push({ kind: 'ident', text: word, line });
            if (word === 'if' ||
                word === 'for' ||
                word === 'case' ||
                word === 'select') {
                complexity++;
            }
            i = j;
            continue;
        }
        if ((ch === '&' && s[i + 1] === '&') || (ch === '|' && s[i + 1] === '|')) {
            complexity++;
            tokens.push({ kind: 'punct', text: s.slice(i, i + 2), line });
            i += 2;
            continue;
        }
        tokens.push({ kind: 'punct', text: ch, line });
        i++;
    }
    return { tokens, complexity };
}
export function parseGo(path, lex) {
    const { tokens, complexity } = tokenizeGo(lex);
    const imports = [];
    const exportsSet = new Set();
    let packageName;
    const len = tokens.length;
    let braceDepth = 0;
    for (let i = 0; i < len; i++) {
        const tok = tokens[i];
        if (tok.kind === 'punct' && tok.text === '{') {
            braceDepth++;
            continue;
        }
        if (tok.kind === 'punct' && tok.text === '}') {
            if (braceDepth > 0)
                braceDepth--;
            continue;
        }
        if (braceDepth === 0 && tok.kind === 'ident' && tok.text === 'package' && !packageName) {
            if (tokens[i + 1]?.kind === 'ident') {
                packageName = tokens[i + 1].text;
                i++;
            }
            continue;
        }
        if (braceDepth === 0 && tok.kind === 'ident' && tok.text === 'import') {
            const next = tokens[i + 1];
            if (!next)
                continue;
            // Single import: `import "pkg"` or `import alias "pkg"` or `import . "pkg"`
            if (next.kind === 'string') {
                imports.push({
                    specifier: next.text,
                    kind: 'static',
                    line: next.line,
                    symbols: [],
                    isTypeOnly: false,
                });
                i++;
                continue;
            }
            if ((next.kind === 'ident' || (next.kind === 'punct' && next.text === '.')) &&
                tokens[i + 2]?.kind === 'string') {
                imports.push({
                    specifier: tokens[i + 2].text,
                    kind: 'static',
                    line: tokens[i + 2].line,
                    symbols: [],
                    isTypeOnly: false,
                });
                i += 2;
                continue;
            }
            // Grouped import: `import ( ... )`
            if (next.kind === 'punct' && next.text === '(') {
                let j = i + 2;
                while (j < len && !(tokens[j].kind === 'punct' && tokens[j].text === ')')) {
                    if (tokens[j].kind === 'string') {
                        imports.push({
                            specifier: tokens[j].text,
                            kind: 'static',
                            line: tokens[j].line,
                            symbols: [],
                            isTypeOnly: false,
                        });
                    }
                    j++;
                }
                i = j;
                continue;
            }
        }
        // Top-level exported declarations
        if (braceDepth === 0 && tok.kind === 'ident') {
            if (tok.text === 'func') {
                let idx = i + 1;
                // Skip method receiver `(r *Type)`
                if (tokens[idx]?.kind === 'punct' && tokens[idx].text === '(') {
                    let pd = 1;
                    idx++;
                    while (idx < len && pd > 0) {
                        if (tokens[idx].kind === 'punct' && tokens[idx].text === '(')
                            pd++;
                        else if (tokens[idx].kind === 'punct' && tokens[idx].text === ')')
                            pd--;
                        idx++;
                    }
                }
                if (tokens[idx]?.kind === 'ident' && isExportedGoIdent(tokens[idx].text)) {
                    exportsSet.add(tokens[idx].text);
                }
            }
            else if (tok.text === 'type' || tok.text === 'var' || tok.text === 'const') {
                const next = tokens[i + 1];
                if (next?.kind === 'ident' && isExportedGoIdent(next.text)) {
                    exportsSet.add(next.text);
                }
            }
        }
    }
    return {
        path,
        language: 'go',
        loc: lex.loc,
        codeLines: lex.codeLines,
        commentLines: lex.commentLines,
        complexity,
        imports,
        exports: Array.from(exportsSet).sort(),
        packageName,
    };
}
