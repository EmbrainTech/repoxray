function isRsIdentStart(ch) {
    const c = ch.charCodeAt(0);
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}
function isRsIdentPart(ch) {
    const c = ch.charCodeAt(0);
    return isRsIdentStart(ch) || (c >= 48 && c <= 57);
}
function tokenizeRust(lex) {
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
            for (let k = i; k < strLit.end; k++) {
                if (s[k] === '\n')
                    line++;
            }
            i = strLit.end;
            continue;
        }
        if (isRsIdentStart(ch)) {
            let j = i + 1;
            while (j < n && isRsIdentPart(s[j]))
                j++;
            const word = s.slice(i, j);
            tokens.push({ kind: 'ident', text: word, line });
            if (word === 'if' ||
                word === 'for' ||
                word === 'while' ||
                word === 'loop' ||
                word === 'match') {
                complexity++;
            }
            i = j;
            continue;
        }
        if (ch === ':' && s[i + 1] === ':') {
            tokens.push({ kind: 'punct', text: '::', line });
            i += 2;
            continue;
        }
        if (ch === '=' && s[i + 1] === '>') {
            complexity++;
            tokens.push({ kind: 'punct', text: '=>', line });
            i += 2;
            continue;
        }
        if ((ch === '&' && s[i + 1] === '&') || (ch === '|' && s[i + 1] === '|')) {
            complexity++;
            tokens.push({ kind: 'punct', text: s.slice(i, i + 2), line });
            i += 2;
            continue;
        }
        if (ch === '?') {
            complexity++;
        }
        tokens.push({ kind: 'punct', text: ch, line });
        i++;
    }
    return { tokens, complexity };
}
/**
 * Recursively flattens a Rust `use` tree token slice (excluding trailing `;`)
 * into normalized `a::b::c` path strings.
 */
export function flattenRustUseTree(tokens, start, end) {
    const results = [];
    // Split top-level comma-separated items within [start, end)
    const splitTopLevelCommas = (s, e) => {
        const parts = [];
        let curStart = s;
        let depth = 0;
        for (let k = s; k < e; k++) {
            const t = tokens[k];
            if (t.kind === 'punct' && t.text === '{')
                depth++;
            else if (t.kind === 'punct' && t.text === '}')
                depth--;
            else if (t.kind === 'punct' && t.text === ',' && depth === 0) {
                if (k > curStart)
                    parts.push([curStart, k]);
                curStart = k + 1;
            }
        }
        if (e > curStart)
            parts.push([curStart, e]);
        return parts;
    };
    const expandSegment = (s, e, prefix) => {
        // Strip leading `::`
        let idx = s;
        if (idx < e && tokens[idx].kind === 'punct' && tokens[idx].text === '::') {
            idx++;
        }
        if (idx >= e)
            return;
        // Look for top-level `{`
        let braceOpen = -1;
        let depth = 0;
        for (let k = idx; k < e; k++) {
            if (tokens[k].kind === 'punct' && tokens[k].text === '{') {
                braceOpen = k;
                depth = 1;
                break;
            }
        }
        if (braceOpen < 0) {
            // No brace group: strip trailing `as <alias>`
            let pathEnd = e;
            for (let k = idx; k < e; k++) {
                if (tokens[k].kind === 'ident' && tokens[k].text === 'as') {
                    pathEnd = k;
                    break;
                }
            }
            const segments = [];
            for (let k = idx; k < pathEnd; k++) {
                const t = tokens[k];
                if (t.kind === 'ident' || (t.kind === 'punct' && t.text === '*')) {
                    segments.push(t.text);
                }
            }
            if (segments.length === 0)
                return;
            if (segments.length === 1 && segments[0] === 'self') {
                if (prefix)
                    results.push(prefix);
                return;
            }
            const joined = segments.join('::');
            results.push(prefix ? `${prefix}::${joined}` : joined);
            return;
        }
        // Find matching `}`
        let braceClose = -1;
        for (let k = braceOpen + 1; k < e; k++) {
            if (tokens[k].kind === 'punct' && tokens[k].text === '{')
                depth++;
            else if (tokens[k].kind === 'punct' && tokens[k].text === '}') {
                depth--;
                if (depth === 0) {
                    braceClose = k;
                    break;
                }
            }
        }
        if (braceClose < 0)
            return;
        const headSegs = [];
        for (let k = idx; k < braceOpen; k++) {
            if (tokens[k].kind === 'ident') {
                headSegs.push(tokens[k].text);
            }
        }
        const nextPrefix = headSegs.length > 0
            ? (prefix ? `${prefix}::${headSegs.join('::')}` : headSegs.join('::'))
            : prefix;
        const innerParts = splitTopLevelCommas(braceOpen + 1, braceClose);
        for (const [ps, pe] of innerParts) {
            expandSegment(ps, pe, nextPrefix);
        }
    };
    for (const [ps, pe] of splitTopLevelCommas(start, end)) {
        expandSegment(ps, pe, '');
    }
    return results;
}
export function parseRust(path, lex) {
    const { tokens, complexity } = tokenizeRust(lex);
    const imports = [];
    const exportsSet = new Set();
    const len = tokens.length;
    let pendingCfgTest = false;
    let pendingPub = false;
    for (let i = 0; i < len; i++) {
        const tok = tokens[i];
        // Attribute `#[...]` or `#![...]`
        if (tok.kind === 'punct' && tok.text === '#') {
            let j = i + 1;
            if (tokens[j]?.kind === 'punct' && tokens[j].text === '!')
                j++;
            if (tokens[j]?.kind === 'punct' && tokens[j].text === '[') {
                let depth = 1;
                let k = j + 1;
                let isCfg = false;
                let hasTestIdent = false;
                if (tokens[k]?.kind === 'ident' && tokens[k].text === 'cfg') {
                    isCfg = true;
                }
                while (k < len && depth > 0) {
                    if (tokens[k].kind === 'punct' && tokens[k].text === '[')
                        depth++;
                    else if (tokens[k].kind === 'punct' && tokens[k].text === ']')
                        depth--;
                    else if (tokens[k].kind === 'ident' && tokens[k].text === 'test')
                        hasTestIdent = true;
                    k++;
                }
                if (isCfg && hasTestIdent) {
                    pendingCfgTest = true;
                }
                i = k - 1;
                continue;
            }
        }
        // Visibility modifier `pub` or `pub(crate)` / `pub(super)`
        if (tok.kind === 'ident' && tok.text === 'pub') {
            pendingPub = true;
            if (tokens[i + 1]?.kind === 'punct' && tokens[i + 1].text === '(') {
                let depth = 1;
                let k = i + 2;
                while (k < len && depth > 0) {
                    if (tokens[k].kind === 'punct' && tokens[k].text === '(')
                        depth++;
                    else if (tokens[k].kind === 'punct' && tokens[k].text === ')')
                        depth--;
                    k++;
                }
                i = k - 1;
            }
            continue;
        }
        // `async` / `unsafe` / `const` modifier before `fn`
        if (tok.kind === 'ident' &&
            (tok.text === 'async' || tok.text === 'unsafe') &&
            pendingPub) {
            continue;
        }
        // `mod <name>;` vs inline `#[cfg(test)] mod tests { ... }`
        if (tok.kind === 'ident' && tok.text === 'mod') {
            const nameTok = tokens[i + 1];
            const afterName = tokens[i + 2];
            if (nameTok?.kind === 'ident') {
                if (afterName?.kind === 'punct' && afterName.text === '{') {
                    if (pendingCfgTest) {
                        // Isolate and skip inline `#[cfg(test)] mod ... { ... }` block
                        let depth = 1;
                        let k = i + 3;
                        while (k < len && depth > 0) {
                            if (tokens[k].kind === 'punct' && tokens[k].text === '{')
                                depth++;
                            else if (tokens[k].kind === 'punct' && tokens[k].text === '}')
                                depth--;
                            k++;
                        }
                        pendingCfgTest = false;
                        pendingPub = false;
                        i = k - 1;
                        continue;
                    }
                    if (pendingPub)
                        exportsSet.add(nameTok.text);
                    pendingCfgTest = false;
                    pendingPub = false;
                    i += 2;
                    continue;
                }
                if (afterName?.kind === 'punct' && afterName.text === ';') {
                    if (!pendingCfgTest) {
                        imports.push({
                            specifier: nameTok.text,
                            kind: 'mod',
                            line: tok.line,
                            symbols: [],
                            isTypeOnly: false,
                        });
                        if (pendingPub) {
                            exportsSet.add(nameTok.text);
                        }
                    }
                    pendingCfgTest = false;
                    pendingPub = false;
                    i += 2;
                    continue;
                }
            }
        }
        // `use ...;`
        if (tok.kind === 'ident' && tok.text === 'use') {
            let j = i + 1;
            while (j < len && !(tokens[j].kind === 'punct' && tokens[j].text === ';')) {
                j++;
            }
            const flattened = flattenRustUseTree(tokens, i + 1, j);
            const isPub = pendingPub;
            for (const spec of flattened) {
                const lastSeg = spec.split('::').pop() ?? '';
                const symbols = lastSeg && lastSeg !== '*' ? [lastSeg] : [];
                imports.push({
                    specifier: spec,
                    kind: isPub ? 'reexport' : 'use',
                    line: tok.line,
                    symbols,
                    isTypeOnly: false,
                });
                if (isPub && lastSeg && lastSeg !== '*') {
                    exportsSet.add(lastSeg);
                }
            }
            pendingCfgTest = false;
            pendingPub = false;
            i = j;
            continue;
        }
        // Exported declarations
        if (pendingPub &&
            tok.kind === 'ident' &&
            (tok.text === 'fn' ||
                tok.text === 'struct' ||
                tok.text === 'enum' ||
                tok.text === 'trait' ||
                tok.text === 'type' ||
                tok.text === 'const' ||
                tok.text === 'static')) {
            const nameTok = tokens[i + 1];
            if (nameTok?.kind === 'ident') {
                exportsSet.add(nameTok.text);
            }
        }
        pendingCfgTest = false;
        pendingPub = false;
    }
    return {
        path,
        language: 'rust',
        loc: lex.loc,
        codeLines: lex.codeLines,
        commentLines: lex.commentLines,
        complexity,
        imports,
        exports: Array.from(exportsSet).sort(),
    };
}
