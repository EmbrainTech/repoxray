import { basenamePosix, extnamePosix, normalizeRepoPath } from './path_posix.js';
export function detectLanguage(filePath) {
    const lower = filePath.toLowerCase();
    const ext = extnamePosix(lower);
    switch (ext) {
        case '.ts':
        case '.tsx':
        case '.mts':
        case '.cts':
            return 'typescript';
        case '.js':
        case '.jsx':
        case '.mjs':
        case '.cjs':
            return 'javascript';
        case '.py':
        case '.pyi':
        case '.pyw':
            return 'python';
        case '.rs':
            return 'rust';
        case '.go':
            return 'go';
        default:
            return null;
    }
}
export function isTestFile(filePath, language) {
    const norm = normalizeRepoPath(filePath).toLowerCase();
    const base = basenamePosix(norm);
    const lang = language ?? detectLanguage(norm);
    if (norm.startsWith('tests/') ||
        norm.startsWith('test/') ||
        norm.includes('/tests/') ||
        norm.includes('/test/') ||
        norm.includes('/__tests__/') ||
        norm.startsWith('__tests__/')) {
        return true;
    }
    if (lang === 'go') {
        return base.endsWith('_test.go');
    }
    if (lang === 'python') {
        return base.startsWith('test_') || base.endsWith('_test.py');
    }
    if (lang === 'rust') {
        return base.endsWith('_test.rs');
    }
    return (base.includes('.test.') ||
        base.includes('.spec.') ||
        base.endsWith('_test.ts') ||
        base.endsWith('_test.js'));
}
function isIdentChar(ch) {
    if (!ch)
        return false;
    const code = ch.charCodeAt(0);
    return ((code >= 48 && code <= 57) || // 0-9
        (code >= 65 && code <= 90) || // A-Z
        (code >= 97 && code <= 122) || // a-z
        code === 95 || // _
        code === 36 // $
    );
}
function isAsciiIdentChar(ch) {
    if (!ch)
        return false;
    const code = ch.charCodeAt(0);
    return ((code >= 48 && code <= 57) ||
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        code === 95);
}
function isRegexAllowedAfterToken(lastToken) {
    if (!lastToken)
        return true;
    const singlePunct = new Set([
        '(', '[', '{', ',', ';', ':', '=', '?', '!', '&', '|', '^', '~', '+', '-', '*', '/', '%', '<', '>',
    ]);
    if (singlePunct.has(lastToken)) {
        return true;
    }
    const regexKeywords = new Set([
        'return', 'throw', 'case', 'default', 'delete', 'void', 'typeof', 'in',
        'instanceof', 'new', 'else', 'yield', 'await', 'export', 'of', 'do',
    ]);
    return regexKeywords.has(lastToken);
}
function unescapeSimple(raw) {
    if (!raw.includes('\\'))
        return raw;
    let out = '';
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch !== '\\' || i + 1 >= raw.length) {
            out += ch;
            continue;
        }
        const next = raw[++i];
        switch (next) {
            case 'n':
                out += '\n';
                break;
            case 'r':
                out += '\r';
                break;
            case 't':
                out += '\t';
                break;
            case '\\':
                out += '\\';
                break;
            case "'":
                out += "'";
                break;
            case '"':
                out += '"';
                break;
            case '`':
                out += '`';
                break;
            case '\n':
                break;
            case '\r':
                if (raw[i + 1] === '\n')
                    i++;
                break;
            default:
                out += next;
                break;
        }
    }
    return out;
}
/**
 * Checks if `content[pos]` (`'`) starts a Rust character literal rather than a lifetime (`'a`, `'static`, `'_`).
 * Returns the closing quote index (exclusive end = closeIdx + 1), or -1 if it is a lifetime/label.
 */
function matchRustCharLiteralEnd(content, pos) {
    const n = content.length;
    if (pos + 1 >= n)
        return -1;
    const next = content[pos + 1];
    if (next === "'" || next === '\n' || next === '\r')
        return -1;
    if (next === '\\') {
        let i = pos + 2;
        if (i >= n)
            return -1;
        const esc = content[i];
        if (esc === 'u' && content[i + 1] === '{') {
            i += 2;
            let hexCount = 0;
            while (i < n && content[i] !== '}' && content[i] !== '\n' && hexCount < 8) {
                i++;
                hexCount++;
            }
            if (i < n && content[i] === '}' && i + 1 < n && content[i + 1] === "'") {
                return i + 2;
            }
            return -1;
        }
        if (esc === 'x') {
            if (i + 3 < n && content[i + 3] === "'") {
                return i + 4;
            }
            return -1;
        }
        if (i + 1 < n && content[i + 1] === "'") {
            return i + 2;
        }
        return -1;
    }
    // Single non-quote character followed immediately by `'`
    // (also handle surrogate pair if high surrogate)
    const code = next.charCodeAt(0);
    const charLen = code >= 0xd800 && code <= 0xdbff && pos + 2 < n ? 2 : 1;
    const closePos = pos + 1 + charLen;
    if (closePos < n && content[closePos] === "'") {
        return closePos + 1;
    }
    return -1;
}
export function lexSource(rawContent, language) {
    const content = rawContent.length > 0 && rawContent.charCodeAt(0) === 0xfeff
        ? rawContent.slice(1)
        : rawContent;
    const n = content.length;
    if (n === 0) {
        return {
            language,
            masked: '',
            strings: new Map(),
            loc: 0,
            codeLines: 0,
            commentLines: 0,
        };
    }
    const out = new Array(n);
    const strings = new Map();
    let line = 1;
    let lineHasCode = false;
    let lineHasComment = false;
    let codeLines = 0;
    let commentLines = 0;
    const finishLine = () => {
        if (lineHasCode) {
            codeLines++;
        }
        else if (lineHasComment) {
            commentLines++;
        }
        line++;
        lineHasCode = false;
        lineHasComment = false;
    };
    const emitCommentSpan = (start, end) => {
        for (let k = start; k < end; k++) {
            const ch = content[k];
            if (ch === '\n') {
                out[k] = '\n';
                finishLine();
            }
            else {
                out[k] = ' ';
                if (ch !== '\r' && ch !== ' ' && ch !== '\t') {
                    lineHasComment = true;
                }
            }
        }
    };
    const emitMaskedString = (start, end, quoteChar, rawValue, startLine, unescape) => {
        strings.set(start, {
            start,
            end,
            line: startLine,
            value: unescape ? unescapeSimple(rawValue) : rawValue,
        });
        for (let k = start; k < end; k++) {
            const ch = content[k];
            if (ch === '\n') {
                out[k] = '\n';
                finishLine();
            }
            else if (k === start || k === end - 1) {
                out[k] = quoteChar;
                lineHasCode = true;
            }
            else {
                out[k] = ' ';
                lineHasCode = true;
            }
        }
    };
    // JS/TS template literal interpolation brace depth stack
    const templateBraceStack = [];
    let lastSigToken = '';
    let i = 0;
    while (i < n) {
        const ch = content[i];
        if (ch === '\n') {
            out[i] = '\n';
            finishLine();
            i++;
            continue;
        }
        if (ch === ' ' || ch === '\t' || ch === '\r') {
            out[i] = ch === '\r' ? ' ' : ch;
            i++;
            continue;
        }
        // Resume JS/TS template literal after closing interpolation `}`
        if ((language === 'typescript' || language === 'javascript') &&
            ch === '}' &&
            templateBraceStack.length > 0 &&
            templateBraceStack[templateBraceStack.length - 1] === 0) {
            templateBraceStack.pop();
            out[i] = ' ';
            lineHasCode = true;
            i++;
            // Scan template continuation until `${` or `` ` ``
            while (i < n) {
                const tc = content[i];
                if (tc === '\\' && i + 1 < n) {
                    out[i] = ' ';
                    if (content[i + 1] === '\n') {
                        out[i + 1] = '\n';
                        finishLine();
                    }
                    else {
                        out[i + 1] = ' ';
                    }
                    i += 2;
                    continue;
                }
                if (tc === '$' && content[i + 1] === '{') {
                    out[i] = ' ';
                    out[i + 1] = ' ';
                    templateBraceStack.push(0);
                    lastSigToken = '{';
                    i += 2;
                    break;
                }
                if (tc === '`') {
                    out[i] = '`';
                    lastSigToken = '`';
                    i++;
                    break;
                }
                if (tc === '\n') {
                    out[i] = '\n';
                    finishLine();
                }
                else {
                    out[i] = ' ';
                    lineHasCode = true;
                }
                i++;
            }
            continue;
        }
        // Comments
        if (language === 'python') {
            if (ch === '#') {
                let j = i + 1;
                while (j < n && content[j] !== '\n')
                    j++;
                emitCommentSpan(i, j);
                i = j;
                continue;
            }
        }
        else {
            // C-family line comment `//`
            if (ch === '/' && content[i + 1] === '/') {
                let j = i + 2;
                while (j < n && content[j] !== '\n')
                    j++;
                emitCommentSpan(i, j);
                i = j;
                continue;
            }
            // Block comment `/* ... */` (nested in Rust!)
            if (ch === '/' && content[i + 1] === '*') {
                let j = i + 2;
                let depth = 1;
                while (j < n && depth > 0) {
                    if (language === 'rust' && content[j] === '/' && content[j + 1] === '*') {
                        depth++;
                        j += 2;
                        continue;
                    }
                    if (content[j] === '*' && content[j + 1] === '/') {
                        depth--;
                        j += 2;
                        continue;
                    }
                    j++;
                }
                emitCommentSpan(i, j);
                i = j;
                continue;
            }
        }
        // Language-specific strings & literals
        if (language === 'rust') {
            // Rust raw strings: r"...", r#"..."#, br#"..."#, cr#"..."#
            const prev = i > 0 ? content[i - 1] : '';
            if (!isAsciiIdentChar(prev)) {
                let prefixLen = 0;
                if (ch === 'r') {
                    prefixLen = 1;
                }
                else if ((ch === 'b' || ch === 'c') && content[i + 1] === 'r') {
                    prefixLen = 2;
                }
                if (prefixLen > 0) {
                    let hashCount = 0;
                    let probe = i + prefixLen;
                    while (probe < n && content[probe] === '#') {
                        hashCount++;
                        probe++;
                    }
                    if (probe < n && content[probe] === '"') {
                        const startLine = line;
                        const valueStart = probe + 1;
                        let j = valueStart;
                        let closed = false;
                        while (j < n) {
                            if (content[j] === '"') {
                                let matchedHashes = 0;
                                while (matchedHashes < hashCount &&
                                    j + 1 + matchedHashes < n &&
                                    content[j + 1 + matchedHashes] === '#') {
                                    matchedHashes++;
                                }
                                if (matchedHashes === hashCount) {
                                    const end = j + 1 + hashCount;
                                    emitMaskedString(i, end, '"', content.slice(valueStart, j), startLine, false);
                                    lastSigToken = '"';
                                    i = end;
                                    closed = true;
                                    break;
                                }
                            }
                            j++;
                        }
                        if (!closed) {
                            emitMaskedString(i, n, '"', content.slice(valueStart), startLine, false);
                            i = n;
                        }
                        continue;
                    }
                }
                // Rust byte char literal b'a'
                if (ch === 'b' && content[i + 1] === "'") {
                    const charEnd = matchRustCharLiteralEnd(content, i + 1);
                    if (charEnd !== -1) {
                        emitMaskedString(i, charEnd, "'", content.slice(i + 2, charEnd - 1), line, true);
                        lastSigToken = "'";
                        i = charEnd;
                        continue;
                    }
                }
                // Rust byte/c normal string b"...", c"..."
                if ((ch === 'b' || ch === 'c') && content[i + 1] === '"') {
                    const startLine = line;
                    let j = i + 2;
                    while (j < n) {
                        if (content[j] === '\\' && j + 1 < n) {
                            j += 2;
                            continue;
                        }
                        if (content[j] === '"') {
                            j++;
                            break;
                        }
                        j++;
                    }
                    emitMaskedString(i, j, '"', content.slice(i + 2, Math.max(i + 2, j - 1)), startLine, true);
                    lastSigToken = '"';
                    i = j;
                    continue;
                }
            }
            if (ch === '"') {
                const startLine = line;
                let j = i + 1;
                while (j < n) {
                    if (content[j] === '\\' && j + 1 < n) {
                        j += 2;
                        continue;
                    }
                    if (content[j] === '"') {
                        j++;
                        break;
                    }
                    j++;
                }
                const hasClose = j > i + 1 && content[j - 1] === '"';
                emitMaskedString(i, j, '"', content.slice(i + 1, hasClose ? j - 1 : j), startLine, true);
                lastSigToken = '"';
                i = j;
                continue;
            }
            if (ch === "'") {
                const charEnd = matchRustCharLiteralEnd(content, i);
                if (charEnd !== -1) {
                    emitMaskedString(i, charEnd, "'", content.slice(i + 1, charEnd - 1), line, true);
                    lastSigToken = "'";
                    i = charEnd;
                    continue;
                }
                // Lifetime `'a`, `'static`, `'_`, or label `'outer`: keep intact!
                out[i] = "'";
                lineHasCode = true;
                lastSigToken = "'";
                i++;
                continue;
            }
        }
        else if (language === 'python') {
            const prev = i > 0 ? content[i - 1] : '';
            let prefixLen = 0;
            let isRaw = false;
            if (!isAsciiIdentChar(prev)) {
                const p1 = content[i].toLowerCase();
                const p2 = i + 1 < n ? content[i + 1].toLowerCase() : '';
                const isPyPrefix = (c) => c === 'r' || c === 'u' || c === 'f' || c === 'b';
                if (isPyPrefix(p1) && (content[i + 1] === '"' || content[i + 1] === "'")) {
                    prefixLen = 1;
                    isRaw = p1 === 'r';
                }
                else if (isPyPrefix(p1) &&
                    isPyPrefix(p2) &&
                    i + 2 < n &&
                    (content[i + 2] === '"' || content[i + 2] === "'")) {
                    prefixLen = 2;
                    isRaw = p1 === 'r' || p2 === 'r';
                }
            }
            const quotePos = i + prefixLen;
            const quoteCh = content[quotePos];
            if (quoteCh === '"' || quoteCh === "'") {
                const startLine = line;
                const isTriple = content[quotePos + 1] === quoteCh && content[quotePos + 2] === quoteCh;
                const delimLen = isTriple ? 3 : 1;
                let j = quotePos + delimLen;
                let closed = false;
                while (j < n) {
                    if (content[j] === '\\' && j + 1 < n) {
                        j += 2;
                        continue;
                    }
                    if (!isTriple && content[j] === '\n') {
                        break;
                    }
                    if (isTriple) {
                        if (content[j] === quoteCh &&
                            content[j + 1] === quoteCh &&
                            content[j + 2] === quoteCh) {
                            const end = j + 3;
                            emitMaskedString(i, end, quoteCh, content.slice(quotePos + delimLen, j), startLine, !isRaw);
                            i = end;
                            closed = true;
                            break;
                        }
                    }
                    else if (content[j] === quoteCh) {
                        const end = j + 1;
                        emitMaskedString(i, end, quoteCh, content.slice(quotePos + delimLen, j), startLine, !isRaw);
                        i = end;
                        closed = true;
                        break;
                    }
                    j++;
                }
                if (!closed) {
                    emitMaskedString(i, j, quoteCh, content.slice(quotePos + delimLen, j), startLine, !isRaw);
                    i = j;
                }
                lastSigToken = quoteCh;
                continue;
            }
        }
        else if (language === 'go') {
            if (ch === '`') {
                const startLine = line;
                let j = i + 1;
                while (j < n && content[j] !== '`')
                    j++;
                const closed = j < n && content[j] === '`';
                const end = closed ? j + 1 : n;
                emitMaskedString(i, end, '`', content.slice(i + 1, closed ? j : n), startLine, false);
                lastSigToken = '`';
                i = end;
                continue;
            }
            if (ch === '"' || ch === "'") {
                const startLine = line;
                let j = i + 1;
                while (j < n) {
                    if (content[j] === '\\' && j + 1 < n) {
                        j += 2;
                        continue;
                    }
                    if (content[j] === ch) {
                        j++;
                        break;
                    }
                    if (content[j] === '\n')
                        break;
                    j++;
                }
                const closed = j > i + 1 && content[j - 1] === ch;
                emitMaskedString(i, j, ch, content.slice(i + 1, closed ? j - 1 : j), startLine, true);
                lastSigToken = ch;
                i = j;
                continue;
            }
        }
        else {
            // TypeScript / JavaScript
            if (ch === '"' || ch === "'") {
                const startLine = line;
                let j = i + 1;
                while (j < n) {
                    if (content[j] === '\\' && j + 1 < n) {
                        j += 2;
                        continue;
                    }
                    if (content[j] === ch) {
                        j++;
                        break;
                    }
                    if (content[j] === '\n')
                        break;
                    j++;
                }
                const closed = j > i + 1 && content[j - 1] === ch;
                emitMaskedString(i, j, ch, content.slice(i + 1, closed ? j - 1 : j), startLine, true);
                lastSigToken = ch;
                i = j;
                continue;
            }
            if (ch === '`') {
                // Template literal with ${...} awareness
                out[i] = '`';
                lineHasCode = true;
                const start = i;
                const startLine = line;
                let j = i + 1;
                let hasInterpolation = false;
                while (j < n) {
                    const tc = content[j];
                    if (tc === '\\' && j + 1 < n) {
                        out[j] = ' ';
                        if (content[j + 1] === '\n') {
                            out[j + 1] = '\n';
                            finishLine();
                        }
                        else {
                            out[j + 1] = ' ';
                        }
                        j += 2;
                        continue;
                    }
                    if (tc === '$' && content[j + 1] === '{') {
                        hasInterpolation = true;
                        out[j] = ' ';
                        out[j + 1] = ' ';
                        templateBraceStack.push(0);
                        lastSigToken = '{';
                        j += 2;
                        break;
                    }
                    if (tc === '`') {
                        out[j] = '`';
                        if (!hasInterpolation) {
                            strings.set(start, {
                                start,
                                end: j + 1,
                                line: startLine,
                                value: unescapeSimple(content.slice(start + 1, j)),
                            });
                        }
                        lastSigToken = '`';
                        j++;
                        break;
                    }
                    if (tc === '\n') {
                        out[j] = '\n';
                        finishLine();
                    }
                    else {
                        out[j] = ' ';
                        lineHasCode = true;
                    }
                    j++;
                }
                i = j;
                continue;
            }
            // Regex literal disambiguation in JS/TS
            if (ch === '/' && isRegexAllowedAfterToken(lastSigToken)) {
                let j = i + 1;
                let inCharClass = false;
                let foundEnd = false;
                while (j < n) {
                    const rc = content[j];
                    if (rc === '\n' || rc === '\r') {
                        break;
                    }
                    if (rc === '\\' && j + 1 < n && content[j + 1] !== '\n') {
                        j += 2;
                        continue;
                    }
                    if (rc === '[') {
                        inCharClass = true;
                    }
                    else if (rc === ']') {
                        inCharClass = false;
                    }
                    else if (rc === '/' && !inCharClass) {
                        j++;
                        while (j < n && isAsciiIdentChar(content[j]))
                            j++;
                        foundEnd = true;
                        break;
                    }
                    j++;
                }
                if (foundEnd) {
                    for (let k = i; k < j; k++) {
                        out[k] = k === i || k === j - 1 ? '/' : ' ';
                    }
                    lineHasCode = true;
                    lastSigToken = '/';
                    i = j;
                    continue;
                }
            }
        }
        // Track template interpolation brace depth
        if ((language === 'typescript' || language === 'javascript') && templateBraceStack.length > 0) {
            if (ch === '{') {
                templateBraceStack[templateBraceStack.length - 1]++;
            }
            else if (ch === '}') {
                templateBraceStack[templateBraceStack.length - 1]--;
            }
        }
        // Read normal code token for lastSigToken tracking (used by JS/TS regex disambiguation)
        if (isIdentChar(ch)) {
            let j = i;
            while (j < n && isIdentChar(content[j])) {
                out[j] = content[j];
                j++;
            }
            lineHasCode = true;
            lastSigToken = content.slice(i, j);
            i = j;
            continue;
        }
        out[i] = ch;
        lineHasCode = true;
        lastSigToken = ch;
        i++;
    }
    // Finalize last line
    if (lineHasCode) {
        codeLines++;
    }
    else if (lineHasComment) {
        commentLines++;
    }
    return {
        language,
        masked: out.join(''),
        strings,
        loc: line,
        codeLines,
        commentLines,
    };
}
