# X (Twitter) Thread

## Tweet 1 (Hook)
I built **repoxray** — a zero-AI, zero-dependency codebase architecture X-ray for TS, JS, Python, Rust & Go.

- `npx repoxray` CLI + cycle/risk gates
- Camo-safe Light/Dark README SVG cards
- Sticky PR Blast-Radius GitHub Action
- Zero-install GitHub Pages explorer

Live demo: https://embraintech.github.io/repoxray/
Repo: https://github.com/EmbrainTech/repoxray

🧵 Engineering details below:

---

## Tweet 2 (Why Zero AI & Zero Deps)
Most repo visualizers either feed files to an LLM (hallucinated edges, different graph every run) or demand Graphviz + heavy AST dependencies.

`repoxray` has `"dependencies": {}` in `package.json`.
The exact same `src/core/` TypeScript compiles straight to NodeNext (`dist/`) AND browser `<script type="module">` (`docs/`) via `tsc`—no bundler.

---

## Tweet 3 (Clean-room 5-language lexers)
Naive import regexes break on comments, docstrings, and raw strings.
`repoxray` runs a character state-machine lexer per language first:
- TS/JS: JSONC `tsconfig.json` `paths` + NodeNext `.js` -> `.ts`
- Python: `..` relative dots + `src/` layout + `__init__.py`
- Rust: `'a` lifetimes vs char literals, `r#"..."#`, nested `use {a,{b,c}}`, inline `#[cfg(test)]` isolation
- Go: `go.mod` `replace` + directory packages

---

## Tweet 4 (Git Evolution × Blast Radius)
Static fan-in alone doesn't tell you what hurts to touch.

`repoxray` runs iterative Tarjan SCC (no stack overflow on deep graphs) and fuses dependency reach with Git churn, co-change coupling, and single-author bus-factor (`>=80%`) into a deterministic `0–100` PR Blast-Radius Score.

---

## Tweet 5 (Camo SVG + Rate-Limit Trick)
Two sneaky web engineering details that made this work:
1. GitHub's Camo proxy strips `<script>`, and inline `fill="..."` overrides CSS media queries—so our SVG uses pure `<style>` classes + `@media (prefers-color-scheme: dark)`.
2. The browser SPA fetches files from `raw.githubusercontent.com` after ≤3 metadata/tree/commit API calls, dodging the 60 req/hr limit.

MIT licensed. Feedback & PRs welcome!
