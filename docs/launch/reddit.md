# Reddit Launch Copy (`r/typescript`, `r/programming`, `r/webdev`)

## Title Options

- **Option A (`r/typescript`):** I built `repoxray`: a zero-dependency TypeScript codebase X-ray (TS/JS/Python/Rust/Go) that compiles the exact same `core/` engine to CLI, GitHub Action, and a zero-bundler browser SPA
- **Option B (`r/programming`):** RepoXray: Deterministic 5-language dependency graph, iterative Tarjan cycle detector, Git hotspot fusion, and Camo-safe Light/Dark README SVG (`"dependencies": {}`)

---

## Body

I got tired of choosing between AI diagram generators that hallucinate module edges and static tools that pull in Graphviz + 80 npm packages just to find circular imports in a single language.

So I built **repoxray** (`npx repoxray`) with one strict constraint: **zero runtime dependencies** (`"dependencies": {}`) and **zero AI**.

### What it does
- **5-language static parser + monorepo resolver:** TypeScript, JavaScript, Python, Rust, and Go. Uses clean-room character state-machine lexers (handles Rust lifetimes vs char literals, `r#"..."#` raw strings, nested `use crate::{...}`, inline `#[cfg(test)] mod tests` isolation, JSONC `tsconfig.json` `paths` + `extends`, `go.mod` `replace`, Python `src/` layout & relative dots).
- **Iterative Tarjan SCC + Cycle Delta:** Canonical strongly connected components (safe on deep graphs without call-stack overflow) plus `--blast-radius` diffing against `--base` to catch newly introduced cycles (`+N added / -M resolved`).
- **Structural × Git Evolution Fusion:** Combines transitive reverse-BFS blast radius with Git churn, recency decay, co-change coupling, and bus-factor warnings (`commits >= 3 && topAuthorShare >= 0.8`) into a deterministic `0–100` score.
- **Camo-safe Adaptive README SVG:** Generates a condensation-DAG SVG card using CSS `@media (prefers-color-scheme: dark)` inside `<style>` with zero `<script>` and zero presentation `fill`/`stroke` attributes, so it switches seamlessly between GitHub Light and Dark themes.
- **Zero-install Browser Explorer:** https://embraintech.github.io/repoxray/ — `tsc` compiles the exact same `src/core/` folder to native browser ESM (`"types": []` in `tsconfig.browser.json`). Paste any public GitHub URL and it uses at most 3 metadata/tree/commit API calls + downloads sources from `raw.githubusercontent.com` to bypass the 60 req/hr REST API limit.

### Try it locally
```bash
npx repoxray
npx repoxray . --svg repoxray.svg --fail-on-cycles
```

Repo: https://github.com/EmbrainTech/repoxray (MIT)

Happy to answer questions about the clean-room lexer edge cases, Camo SVG quirks, or sharing `core/` between NodeNext and Browser ESM without a bundler!
