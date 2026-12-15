<div align="center">

# repoxray

**Zero-AI, deterministic 5-language architecture X-ray, circular dependency & Git hotspot analyzer, Camo-safe adaptive README SVG card, PR blast-radius Action, and zero-install browser explorer.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](package.json)
[![Languages](https://img.shields.io/badge/languages-TS%20%7C%20JS%20%7C%20Python%20%7C%20Rust%20%7C%20Go-orange.svg)](#5-language-static-engine)
[![Live Explorer](https://img.shields.io/badge/Live%20Explorer-GitHub%20Pages-black.svg)](https://embraintech.github.io/repoxray/)

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

---

> **Try it in your browser with zero install:** [**Open RepoXray Live Explorer**](https://embraintech.github.io/repoxray/) — paste any public `https://github.com/owner/repo` URL and inspect its dependency graph, cycles, hotspots, and interactive "What-if Blast Radius" entirely client-side.

<div align="center">
  <img src="./assets/repoxray.svg" alt="repoxray self-architecture dependency diagram (adaptive light/dark SVG)" width="100%" />
  <br />
  <sub>Generated deterministically by <code>npx repoxray . --svg assets/repoxray.svg</code> — automatically adapts to your GitHub Light/Dark theme without JavaScript.</sub>
</div>

---

## Why `repoxray`?

Most codebase visualizers today either pack text for LLMs (no graph), hallucinate architecture diagrams via AI prompts (non-deterministic), or only understand JS/TS and demand Graphviz + heavy dependency trees.

`repoxray` takes the opposite approach:

1. **Zero AI, 100% Deterministic Truth** — Every edge, cycle, hotspot, and blast-radius score comes from clean-room state-machine lexical parsers, cross-file resolvers, iterative Tarjan SCCs, and Git history. Run it twice, get byte-identical graphs.
2. **Zero Runtime Dependencies (`"dependencies": {}`)** — Pure TypeScript compiled straight to Node ESM and native browser ESM (`<script type="module">`) with zero `tree-sitter`, zero `d3`, zero `graphviz`, and zero `@actions/core`.
3. **Structural × Evolutionary Risk Fusion** — Static coupling alone lies about risk. `repoxray` fuses import fan-in/fan-out and SCC cycles with Git churn, recency decay, co-change coupling, and single-author bus-factor risk (`commits >= 3 && topAuthorShare >= 0.8`) into a deterministic `0–100` Blast-Radius Risk Score.
4. **Camo-Safe Adaptive README SVG** — Renders a layered condensation-DAG card using CSS `@media (prefers-color-scheme: dark)` inside inline `<style>` with **zero `<script>`**, **zero `<foreignObject>`**, and **zero presentation `fill`/`stroke` attributes**—so it survives GitHub's `camo.githubusercontent.com` proxy and switches seamlessly between GitHub Light and Dark modes.
5. **Rate-Limit-Proof Browser Explorer** — Fetches repo tree metadata in at most 3 `api.github.com` calls and downloads source files concurrently via `raw.githubusercontent.com`, bypassing the 60 req/hr unauthenticated REST API wall.

---

## 5-Language Static Engine

`repoxray` ships clean-room character-level state-machine lexers and nearest-ancestor config resolvers for five languages—stripping comments, multiline strings, raw strings, and regex literals so dead code or docstrings never create phantom edges:

| Language | Extensions | Import & Module Resolution | Edge-Case Hardening |
| :--- | :--- | :--- | :--- |
| **TypeScript** | `.ts`, `.tsx`, `.mts`, `.cts` | ESM `import`/`export ... from`, dynamic `import()`, CJS `require()`, `import type` | JSONC `tsconfig.json` (`extends`, `baseUrl`, `paths` wildcards), NodeNext `.js` → `.ts` mapping, barrel `index.*` resolution |
| **JavaScript** | `.js`, `.jsx`, `.mjs`, `.cjs` | ESM static & dynamic imports, CommonJS `require()`, re-exports | Template `${...}` interpolation & regex-vs-division lexical disambiguation |
| **Python** | `.py` | `import pkg.mod`, `from . import sub`, `from ..core import x` | Leading-dot relative imports, `src/` layout (`pyproject.toml`), `__init__.py` package fallback, multiline `(...)` imports |
| **Rust** | `.rs` | `mod foo;`, `use crate::`, `use super::`, `use self::` | Nested `{a, b::{c, d}}` expansion, nested `/* /* */ */` comments, `r#"..."#` raw strings, lifetime (`'a`) vs char-literal (`'a'`) disambiguation, `#[cfg(test)] mod tests` isolation |
| **Go** | `.go` | `import "mod/pkg/..."`, aliased & grouped `import (...)` | `go.mod` `module` & `replace` directives, backtick raw strings, directory-level package resolution + same-package blast-radius propagation without fake intra-package cycles |

---

## How `repoxray` Compares

| Capability | `repoxray` | Repomix | Madge | Dependency-cruiser | Git-Diagram |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Deterministic (Zero AI / Zero Hallucination)** | Yes | Yes | Yes | Yes | No (LLM) |
| **Zero Runtime Dependencies** | **0 deps** | Many | Many + Graphviz | Many + Graphviz | Server + LLM API |
| **5 Languages (TS, JS, Python, Rust, Go)** | Yes | Text only | JS/TS only | JS/TS only | Prompt-based |
| **Iterative Tarjan SCC Cycle Detection** | Yes | No | JS/TS only | JS/TS only | No |
| **Git Churn, Co-Change & Bus-Factor Fusion** | Yes | No | No | No | No |
| **Camo-Safe Light/Dark README SVG Card** | Yes | No | Graphviz SVG | Graphviz SVG | No |
| **Sticky PR Blast-Radius Action + Cycle Delta** | Yes | No | No | Manual CI | No |
| **Zero-Install Browser URL Explorer** | Yes | No | No | No | Server-backed |

---

## Quick Start (CLI)

Run directly with `npx` (requires Node.js `>= 22`, zero install needed):

```bash
# Print architecture summary + top cycles & hotspots in terminal
npx repoxray

# Generate a Camo-safe Light/Dark README SVG card + full JSON report
npx repoxray . --svg assets/repoxray.svg --json repoxray.json

# Compute PR/commit blast radius between two refs and fail CI if cycles exist
npx repoxray . --blast-radius --base main --head HEAD --fail-on-cycles

# Fail CI if Blast-Radius Risk Score reaches 75+ (CRITICAL)
npx repoxray . --blast-radius --changed src/core/graph.ts,src/core/resolver.ts --fail-on-risk 75
```

### CLI Reference

```text
Usage: repoxray [path] [options]
```

| Flag | Description | Default |
| :--- | :--- | :--- |
| `--svg [file]` | Write adaptive Light/Dark SVG card (`repoxray.svg` if no filename follows) | — |
| `--json [file]` | Write full JSON report (`repoxray.json` when bare flag, or `-` for stdout) | — |
| `--blast-radius` | Compute transitive blast radius, hotspot exposure, and cycle delta | `false` |
| `--base <ref>` | Base Git ref for diff & `cycleDelta` snapshot | `HEAD~1` |
| `--head <ref>` | Head Git ref for diff | `HEAD` |
| `--changed <csv>` | Explicit comma-separated changed file paths | — |
| `--theme <mode>` | SVG theme mode: `auto` (prefers-color-scheme), `light`, or `dark` | `auto` |
| `--out <path>` | Output file path or directory | — |
| `--max-files <n>` | Maximum files scanned (files `> 1 MB` are skipped) | `15000` |
| `--max-commits <n>` | Maximum Git commits analyzed for hotspots & co-change | `500` |
| `--fail-on-cycles` | Exit `1` if cycles exist (or new cycles added in `--blast-radius` mode) | `false` |
| `--fail-on-risk <n>` | Exit `1` if blast-radius `riskScore >= n` | — |
| `--quiet` | Suppress terminal summary output | `false` |
| `-h, --help` | Show CLI help | — |
| `-v, --version` | Show CLI version | — |

**Exit codes:** `0` = success, `1` = policy gate failed (`--fail-on-cycles` / `--fail-on-risk`), `2` = CLI usage or I/O error.

> **Tip:** Place `[path]` before flags (or use `--svg=file.svg` / `--json=out.json`). Optional-value flags (`--svg`, `--json`) automatically avoid consuming an existing directory path as an output filename.

---

## PR Blast-Radius GitHub Action

Add an idempotent sticky PR comment (`<!-- repoxray-blast-radius -->`) reporting **Risk Score & Tier**, **Cycle Delta** (`+N added / -M resolved`), **Transitive Blast Radius**, and **Bus-Factor Warnings**—with zero `npm install` overhead (powered by prebuilt `dist-action/`):

```yaml
# .github/workflows/repoxray.yml
name: Architecture Blast Radius

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  xray:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # enables full hotspot & cycle-delta history (gracefully degrades on shallow clones)

      - name: Run RepoXray Blast Radius
        uses: EmbrainTech/repoxray@v1
        with:
          fail-on-cycles: 'false'
          fail-on-risk: '80'
          comment-pr: 'true'
          theme: 'auto'
```

<details>
<summary>Action Inputs & Outputs Reference</summary>

| Input | Default | Description |
| :--- | :--- | :--- |
| `base-ref` | PR base SHA / `HEAD~1` | Base Git ref for comparison |
| `head-ref` | PR head SHA / `HEAD` | Head Git ref for comparison |
| `github-token` | `${{ github.token }}` | Token for sticky PR comment upsert (gracefully warns on `403` fork PRs) |
| `fail-on-cycles` | `'false'` | Fail step if cycles are present or introduced |
| `fail-on-risk` | `'101'` | Fail step if `risk-score >= fail-on-risk` |
| `comment-pr` | `'true'` | Upsert sticky `<!-- repoxray-blast-radius -->` PR comment |
| `theme` | `'auto'` | SVG theme (`auto` / `light` / `dark`) |
| `max-files` | `'15000'` | Max files to scan |
| `max-commits` | `'500'` | Max Git commits for hotspot scoring |

**Outputs:** `risk-score`, `risk-tier`, `cycle-count`, `cycle-delta`, `affected-count`, `svg-path`, `json-path`.

</details>

---

## Browser Live Explorer (Zero Server, Zero Install)

Open [**https://embraintech.github.io/repoxray/**](https://embraintech.github.io/repoxray/):

- **Public GitHub URLs**: Paste `https://github.com/owner/repo` (even deep branch URLs like `/tree/feat/v2`). Fetches recursive tree via `api.github.com` and downloads files concurrently from `raw.githubusercontent.com` (≤ 3 REST API calls total).
- **Private / Large Repos (Optional PAT)**: Fetches raw blobs via `api.github.com/repos/{owner}/{repo}/git/blobs/{sha}` without ever sending `Authorization` headers to `raw.githubusercontent.com`.
- **Interactive X-Ray**: Pan/zoom graph viewport, click any module to simulate its **"What-if Blast Radius"**, toggle cycle-only view, filter by language, inspect hotspots/bus-factor warnings, or drop a local `repoxray.json` offline.

---

## Deterministic Blast-Radius Risk Formula

Every blast-radius report produces a reproducible `0–100` score across four weighted signals:

```text
reachScore     (max 45) = min(45, (impactedRatioPercent / 100) * 60 + min(20, transitiveDependents.length * 1.5))
hotspotScore   (max 25) = min(25, sum(touchedHotspots, h => h.hotspotScore * 0.25))
cycleScore     (max 20) = min(20, (addedCycles * 10) + (touchedCycleFiles * 4))
busFactorScore (max 10) = min(10, busFactorAlerts.length * 5)

riskScore = round(min(100, reachScore + hotspotScore + cycleScore + busFactorScore))
```

| Score | Tier | Meaning |
| :--- | :--- | :--- |
| `0 – 24` | `LOW` | Isolated change with minimal downstream reach |
| `25 – 49` | `MEDIUM` | Moderate fan-out or touches active files |
| `50 – 74` | `HIGH` | Broad transitive impact, hotspot churn, or cycle exposure |
| `75 – 100` | `CRITICAL` | Systemic blast radius, new cycles, or bus-factor concentration |

---

## Architecture

`repoxray` strictly separates its pure TypeScript analysis engine from runtime adapters so the exact same parser, resolver, Tarjan SCC, and SVG engine run identically in Node.js, GitHub Actions, and browsers:

```text
src/
├── core/                  # Pure TypeScript (zero node:* or DOM imports)
│   ├── lexer.ts           # Character state-machine comment/string scanner
│   ├── configs.ts         # JSONC tsconfig, go.mod, Cargo.toml, pyproject.toml
│   ├── parsers/           # TS/JS, Python, Rust, Go import & complexity extractors
│   ├── resolver.ts        # Monorepo-aware nearest-ancestor cross-file resolver
│   ├── graph.ts           # Iterative Tarjan SCC + canonical cycle delta
│   ├── hotspot.ts         # Recency-decayed churn, co-change, bus-factor mining
│   ├── blast.ts           # Transitive reverse-BFS blast radius & risk scoring
│   ├── svg.ts             # Camo-safe condensation-DAG Light/Dark SVG renderer
│   └── analyze.ts         # Unified analyzeRepository() pipeline
├── node/                  # Node fs walker (.gitignore, 1MB guard) & safe execFileSync git
├── cli.ts                 # npx repoxray CLI entrypoint
├── action/                # Composite GitHub Action runner + sticky PR commenter
└── browser/               # Zero-bundler ESM SPA compiled directly via tsc -> docs/
```

### Development

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
node dist/cli.js . --svg assets/repoxray.svg --fail-on-cycles
pnpm run pii:check
```

---

## License

[MIT](LICENSE) © 2026 [EmbrainTech](https://github.com/EmbrainTech)
