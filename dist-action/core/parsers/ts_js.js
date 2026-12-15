function isIdentStart(ch) {
    const c = ch.charCodeAt(0);
    return ((c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        c === 95 ||
        c === 36);
}
function isIdentPart(ch) {
    const c = ch.charCodeAt(0);
    return isIdentStart(ch) || (c >= 48 && c <= 57);
}
function tokenizeTsJs(lex) {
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
            tokens.push({
                kind: 'string',
                text: strLit.value,
                line: strLit.line,
                offset: i,
            });
            // Advance line counter across any newlines inside multiline string
            for (let k = i; k < strLit.end; k++) {
                if (s[k] === '\n')
                    line++;
            }
            i = strLit.end;
            continue;
        }
        if (isIdentStart(ch)) {
            let j = i + 1;
            while (j < n && isIdentPart(s[j]))
                j++;
            const word = s.slice(i, j);
            tokens.push({ kind: 'ident', text: word, line, offset: i });
            if (word === 'if' ||
                word === 'for' ||
                word === 'while' ||
                word === 'case' ||
                word === 'catch') {
                complexity++;
            }
            i = j;
            continue;
        }
        // Multi-char operators for complexity
        if ((ch === '&' && s[i + 1] === '&') ||
            (ch === '|' && s[i + 1] === '|') ||
            (ch === '?' && s[i + 1] === '?')) {
            complexity++;
            tokens.push({ kind: 'punct', text: s.slice(i, i + 2), line, offset: i });
            i += 2;
            continue;
        }
        if (ch === '?' && s[i + 1] !== '.' && s[i + 1] !== ':') {
            complexity++;
        }
        tokens.push({ kind: 'punct', text: ch, line, offset: i });
        i++;
    }
    return { tokens, complexity };
}
function parseBraceSymbols(tokens, openIdx) {
    const symbols = [];
    let allTypeOnly = true;
    let hasAnySpecifier = false;
    let i = openIdx + 1;
    while (i < tokens.length) {
        const t = tokens[i];
        if (t.kind === 'punct' && t.text === '}') {
            return { symbols, closeIdx: i, allTypeOnly: hasAnySpecifier && allTypeOnly, hasAnySpecifier };
        }
        if (t.kind === 'punct' && t.text === ',') {
            i++;
            continue;
        }
        if (t.kind === 'ident') {
            let itemTypeOnly = false;
            if (t.text === 'type' &&
                tokens[i + 1]?.kind === 'ident' &&
                tokens[i + 1].text !== 'as') {
                itemTypeOnly = true;
                i++;
            }
            const cur = tokens[i];
            if (!cur || cur.kind !== 'ident') {
                i++;
                continue;
            }
            hasAnySpecifier = true;
            if (!itemTypeOnly) {
                allTypeOnly = false;
            }
            const next = tokens[i + 1];
            if (next?.kind === 'ident' && next.text === 'as' && tokens[i + 2]?.kind === 'ident') {
                symbols.push(tokens[i + 2].text);
                i += 3;
                continue;
            }
            symbols.push(cur.text);
        }
        i++;
    }
    return {
        symbols,
        closeIdx: tokens.length - 1,
        allTypeOnly: hasAnySpecifier && allTypeOnly,
        hasAnySpecifier,
    };
}
export function parseTsJs(path, lex) {
    const { tokens, complexity } = tokenizeTsJs(lex);
    const imports = [];
    const exportsSet = new Set();
    const len = tokens.length;
    for (let i = 0; i < len; i++) {
        const tok = tokens[i];
        const prev = i > 0 ? tokens[i - 1] : undefined;
        const isPropertyAccess = prev?.kind === 'punct' && prev.text === '.';
        if (tok.kind === 'ident' && tok.text === 'import' && !isPropertyAccess) {
            const next = tokens[i + 1];
            if (!next)
                continue;
            // Dynamic import('...') or import('./x', { with: { type: 'json' } })
            if (next.kind === 'punct' && next.text === '(') {
                const arg = tokens[i + 2];
                const afterArg = tokens[i + 3];
                if (arg?.kind === 'string' && afterArg?.kind === 'punct' && afterArg.text === ')') {
                    imports.push({
                        specifier: arg.text,
                        kind: 'dynamic',
                        line: tok.line,
                        symbols: [],
                        isTypeOnly: false,
                    });
                    i += 3;
                }
                else if (arg?.kind === 'string' && afterArg?.kind === 'punct' && afterArg.text === ',') {
                    // Import attributes / options: import('./x', { with: ... })
                    let pDepth = 1;
                    let scan = i + 4;
                    const limit = Math.min(len, i + 128);
                    while (scan < limit && pDepth > 0) {
                        if (tokens[scan].kind === 'punct' && tokens[scan].text === '(')
                            pDepth++;
                        else if (tokens[scan].kind === 'punct' && tokens[scan].text === ')')
                            pDepth--;
                        if (pDepth === 0)
                            break;
                        scan++;
                    }
                    if (pDepth === 0) {
                        imports.push({
                            specifier: arg.text,
                            kind: 'dynamic',
                            line: tok.line,
                            symbols: [],
                            isTypeOnly: false,
                        });
                        i = scan;
                    }
                }
                continue;
            }
            // Side-effect import '...'
            if (next.kind === 'string') {
                imports.push({
                    specifier: next.text,
                    kind: 'static',
                    line: tok.line,
                    symbols: [],
                    isTypeOnly: false,
                });
                i += 1;
                continue;
            }
            // Static ESM import ... from '...'
            let j = i + 1;
            let isTypeOnly = false;
            if (next.kind === 'ident' &&
                next.text === 'type' &&
                tokens[j + 1] &&
                !(tokens[j + 1].kind === 'ident' && (tokens[j + 1].text === 'from' || tokens[j + 1].text === 'as')) &&
                !(tokens[j + 1].kind === 'punct' && tokens[j + 1].text === ',')) {
                isTypeOnly = true;
                j++;
            }
            const symbols = [];
            let braceDepth = 0;
            let foundFrom = false;
            let hasRuntimeBinding = false;
            let hasBraceSpecifiers = false;
            let braceAllTypeOnly = true;
            while (j < len) {
                const cur = tokens[j];
                if (cur.kind === 'punct' && cur.text === ';')
                    break;
                if (cur.kind === 'punct' && cur.text === '{') {
                    const parsed = parseBraceSymbols(tokens, j);
                    symbols.push(...parsed.symbols);
                    if (parsed.hasAnySpecifier) {
                        hasBraceSpecifiers = true;
                        if (!parsed.allTypeOnly) {
                            braceAllTypeOnly = false;
                        }
                    }
                    j = parsed.closeIdx + 1;
                    continue;
                }
                if (cur.kind === 'punct' && cur.text === '}') {
                    if (braceDepth === 0)
                        break;
                    braceDepth--;
                }
                if (cur.kind === 'ident' && cur.text === 'from' && tokens[j + 1]?.kind === 'string') {
                    const effectiveTypeOnly = isTypeOnly || (!hasRuntimeBinding && hasBraceSpecifiers && braceAllTypeOnly);
                    imports.push({
                        specifier: tokens[j + 1].text,
                        kind: 'static',
                        line: tok.line,
                        symbols,
                        isTypeOnly: effectiveTypeOnly,
                    });
                    i = j + 1;
                    foundFrom = true;
                    break;
                }
                if (cur.kind === 'punct' && cur.text === '*') {
                    hasRuntimeBinding = true;
                }
                if (cur.kind === 'ident') {
                    if (cur.text === 'as' && tokens[j + 1]?.kind === 'ident') {
                        symbols.push(tokens[j + 1].text);
                        hasRuntimeBinding = true;
                        j += 2;
                        continue;
                    }
                    if (cur.text !== 'from') {
                        symbols.push(cur.text);
                        hasRuntimeBinding = true;
                    }
                }
                // Bail out if we hit another statement keyword at top level
                if (cur.kind === 'ident' &&
                    (cur.text === 'import' || cur.text === 'export' || cur.text === 'const' || cur.text === 'function' || cur.text === 'class')) {
                    break;
                }
                j++;
            }
            if (foundFrom)
                continue;
        }
        // Export & re-export
        if (tok.kind === 'ident' && tok.text === 'export' && !isPropertyAccess) {
            const next = tokens[i + 1];
            if (!next)
                continue;
            let j = i + 1;
            let isTypeOnly = false;
            if (next.kind === 'ident' &&
                next.text === 'type' &&
                tokens[j + 1]?.kind === 'punct' &&
                (tokens[j + 1].text === '{' || tokens[j + 1].text === '*')) {
                isTypeOnly = true;
                j++;
            }
            const cur = tokens[j];
            if (!cur)
                continue;
            // export * [as ns] from '...' OR export { ... } from '...'
            if ((cur.kind === 'punct' && cur.text === '*') ||
                (cur.kind === 'punct' && cur.text === '{')) {
                const symbols = [];
                let braceAllTypeOnly = false;
                let scan = j;
                if (cur.text === '{') {
                    const parsed = parseBraceSymbols(tokens, j);
                    symbols.push(...parsed.symbols);
                    braceAllTypeOnly = parsed.hasAnySpecifier && parsed.allTypeOnly;
                    scan = parsed.closeIdx + 1;
                }
                else {
                    // `*` or `* as ns`
                    scan++;
                    if (tokens[scan]?.kind === 'ident' && tokens[scan].text === 'as' && tokens[scan + 1]?.kind === 'ident') {
                        symbols.push(tokens[scan + 1].text);
                        scan += 2;
                    }
                    else {
                        symbols.push('*');
                    }
                }
                if (tokens[scan]?.kind === 'ident' && tokens[scan].text === 'from' && tokens[scan + 1]?.kind === 'string') {
                    imports.push({
                        specifier: tokens[scan + 1].text,
                        kind: 'reexport',
                        line: tok.line,
                        symbols,
                        isTypeOnly: isTypeOnly || braceAllTypeOnly,
                    });
                    for (const s of symbols) {
                        if (s !== '*')
                            exportsSet.add(s);
                    }
                    i = scan + 1;
                    continue;
                }
                else {
                    for (const s of symbols) {
                        if (s !== '*')
                            exportsSet.add(s);
                    }
                }
                continue;
            }
            // export default ...
            if (cur.kind === 'ident' && cur.text === 'default') {
                exportsSet.add('default');
                continue;
            }
            // export [async|declare|abstract] function/class/const/let/var/interface/type/enum NAME
            let declTok = cur;
            while (declTok?.kind === 'ident' &&
                (declTok.text === 'async' || declTok.text === 'declare' || declTok.text === 'abstract')) {
                j++;
                declTok = tokens[j];
            }
            if (declTok?.kind === 'ident' &&
                (declTok.text === 'function' ||
                    declTok.text === 'class' ||
                    declTok.text === 'const' ||
                    declTok.text === 'let' ||
                    declTok.text === 'var' ||
                    declTok.text === 'interface' ||
                    declTok.text === 'type' ||
                    declTok.text === 'enum')) {
                let nameIdx = j + 1;
                if (tokens[nameIdx]?.kind === 'punct' && tokens[nameIdx].text === '*') {
                    nameIdx++;
                }
                const nameTok = tokens[nameIdx];
                if (nameTok?.kind === 'ident') {
                    exportsSet.add(nameTok.text);
                }
            }
            continue;
        }
        // CommonJS require('...')
        if (tok.kind === 'ident' &&
            tok.text === 'require' &&
            !isPropertyAccess &&
            prev?.text !== 'function') {
            const open = tokens[i + 1];
            const arg = tokens[i + 2];
            const close = tokens[i + 3];
            if (open?.kind === 'punct' &&
                open.text === '(' &&
                arg?.kind === 'string' &&
                close?.kind === 'punct' &&
                close.text === ')') {
                imports.push({
                    specifier: arg.text,
                    kind: 'require',
                    line: tok.line,
                    symbols: [],
                    isTypeOnly: false,
                });
                i += 3;
            }
        }
    }
    return {
        path,
        language: lex.language,
        loc: lex.loc,
        codeLines: lex.codeLines,
        commentLines: lex.commentLines,
        complexity,
        imports,
        exports: Array.from(exportsSet).sort(),
    };
}
