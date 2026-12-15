# Show HN: RepoXray – Zero-AI, zero-dependency 5-language architecture X-ray & PR blast radius

**URL:** https://github.com/EmbrainTech/repoxray  
**Live Explorer:** https://embraintech.github.io/repoxray/

---

Hi HN,

I built **repoxray**, a deterministic static architecture analyzer and visualizer for TypeScript, JavaScript, Python, Rust, and Go (`npx repoxray`).

Most codebase visualization tools I ran into fell into two camps: LLM-generated diagrams that hallucinate module boundaries and change on every run, or JS/TS-only dependency analyzers that require Graphviz and dozens of runtime dependencies.

I wanted something small, deterministic, and portable enough to run identically in a CLI, a GitHub Action, and a static browser tab—with `"dependencies": {}` in `package.json`.

### Key engineering choices

1. **Clean-room character state-machine lexers (no tree-sitter / compiler APIs)**  
   Regex-based import extractors break immediately on commented-out code, Python docstrings, Rust raw strings (`r#"..."#`), Rust lifetimes (`'a`) vs char literals (`'a'`), Go backticks, and nested `use crate::{a, b::{c, d}}` trees. So `src/core/lexer.ts` strips comments and strings with a per-language state machine first, then extracts imports and resolves them via nearest-ancestor `tsconfig.json` (JSONC + `paths`), `pyproject.toml`, `Cargo.toml`, and `go.mod` (`module` + `replace`).

2. **Iterative Tarjan SCC + Structural × Git Risk Fusion**  
   Deep dependency chains blow the JS call stack on recursive Tarjan, so cycle detection uses an explicit stack (`src/core/graph.ts`). Static coupling is fused with Git churn, recency decay, co-change pairs, and bus-factor concentration (`commits >= 3 && topAuthorShare >= 0.8`) to score PR blast radius from `0–100`.

3. **Camo-safe adaptive Light/Dark README SVG**  
   GitHub's `camo.githubusercontent.com` strips `<script>` and `<foreignObject>`, and inline SVG `fill`/`stroke` presentation attributes override CSS `@media (prefers-color-scheme: dark)`. `repoxray` lays out a condensation DAG with pure CSS class styling inside `<style>` so a single embedded SVG adapts cleanly to both GitHub Light and Dark themes.

4. **Bypassing GitHub's 60 req/hr API cap in the browser**  
   The GitHub Pages explorer compiles the exact same `src/core/` TypeScript files to native browser ESM via `tsc`. Pasting a public GitHub URL uses at most 3 metadata/tree/commit API calls (`repo`, `git/trees/{branch}?recursive=1`, and optional recent `commits`) + concurrent `raw.githubusercontent.com` fetches—no backend server and no API key required for public repos. (When an optional PAT is provided for private repos, it switches to `git/blobs/{sha}` instead of sending `Authorization` headers to `raw.githubusercontent.com`.)

### Honest limitations

- Because it uses clean-room lexical state machines rather than full semantic typecheckers, computed dynamic imports (`import(variable)`), Python dynamic `importlib.import_module()`, and macro-generated Rust `mod` declarations cannot be statically resolved.
- Go imports target directory packages rather than individual files; `repoxray` maps directory imports to all non-test `.go` files in that package and propagates same-package blast radius without creating fake intra-package cycles.

I'd love feedback on edge cases in your TS/Python/Rust/Go repos—especially monorepo layouts and resolver quirks!
