<div align="center">

# repoxray

**X-ray any codebase in under a second—zero AI, zero dependencies. Check blast radius before editing, catch real circular dependencies, enforce layer rules, and plug straight into your AI coding agent via MCP.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](package.json)
[![MCP Stdio](https://img.shields.io/badge/MCP-Stdio%20JSON--RPC%202.0-111111.svg)](#mcp-server-let-ai-check-blast-radius-before-editing)
[![Languages](https://img.shields.io/badge/languages-TS%20%7C%20JS%20%7C%20Python%20%7C%20Rust%20%7C%20Go-orange.svg)](#5-language-static-engine)
[![Live Explorer](https://img.shields.io/badge/Live%20Explorer-1--Click%20OSS%20Presets-black.svg)](https://embraintech.github.io/repoxray/)

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

---

> **Try it in 1 click (zero install, zero API wait):** [**Open RepoXray Live Explorer**](https://embraintech.github.io/repoxray/) — explore real pre-computed snapshots of [**honojs/hono**](https://embraintech.github.io/repoxray/?preset=hono), [**pallets/flask**](https://embraintech.github.io/repoxray/?preset=flask), [**BurntSushi/ripgrep**](https://embraintech.github.io/repoxray/?preset=ripgrep), and [**gin-gonic/gin**](https://embraintech.github.io/repoxray/?preset=gin), or paste any public `https://github.com/owner/repo` URL to inspect modules, clusters, hotspots, and multi-file Shift+Click blast radius entirely client-side.

<div align="center">
  <img src="./assets/demo-terminal.svg" alt="repoxray v1.1.0 animated terminal demo (architecture X-ray + MCP blast radius)" width="100%" />
  <br />
  <sub>Pure-SVG animated terminal playback from real CLI &amp; MCP execution (zero JS, Camo-safe) · Below: auto-generated adaptive light/dark architecture card.</sub>
</div>

<br />

<div align="center">
  <img src="./assets/repoxray.svg" alt="repoxray self-architecture dependency diagram (adaptive light/dark landscape SVG)" width="100%" />
  <br />
  <sub>Generated deterministically by <code>npx --yes github:EmbrainTech/repoxray . --no-tests --svg assets/repoxray.svg</code> — landscape Camo-safe SVG with Health Grade pill & stacked language bar that auto-adapts to GitHub Light/Dark mode with zero JavaScript.</sub>
</div>

---

## Quick Start (Runs Today, Zero 404)

Requires **Node.js `>= 22`** and zero runtime dependencies.

> **Package distribution note:** `repoxray` is currently installed directly from GitHub (`github:EmbrainTech/repoxray`, compiled automatically on install via `package.json#prepare`). Once published to the npm registry (`v1.1.0+`), the shorter `npx repoxray` command will work interchangeably.

### Option 1: Run Directly from GitHub via `npx`

```bash
# Colored terminal architecture summary, Health Grade, language bar, smells & hotspots
npx --yes github:EmbrainTech/repoxray .

# Generate a landscape Camo-safe README SVG card (excluding tests) + Shields badge JSON
npx --yes github:EmbrainTech/repoxray . --no-tests --svg assets/repoxray.svg --badge assets/repoxray-badge.json

# Export Mermaid diagram, SARIF 2.1.0, offline HTML report, or 0-token Graphify graph.json
npx --yes github:EmbrainTech/repoxray . --mermaid arch.mmd --sarif repoxray.sarif --html repoxray.html --export-graphify graphify-out/graph.json

# Compute PR/commit blast radius and enforce cycles, risk & .repoxray.json rules in CI
npx --yes github:EmbrainTech/repoxray . --blast-radius --base main --head HEAD --fail-on-cycles --fail-on-rules --fail-on-risk 75
```

### Option 2: Clone & Run Locally (Fastest Offline Repeat Runs)

```bash
git clone https://github.com/EmbrainTech/repoxray.git
cd repoxray
npm install && npm run build:node

# Run directly against any local repository
node dist/cli.js /path/to/your-repo

# Optional: link `repoxray` globally on your PATH
npm link
repoxray .
```

*(Once published on npm, you can also run `npx repoxray .` directly.)*

---

## MCP Server: Let AI Check Blast Radius Before Editing

Stop letting coding agents blindly refactor high-fan-in files or sneak in circular dependencies. **`repoxray mcp`** starts a **native zero-dependency Stdio JSON-RPC 2.0 MCP server** (supports both `Content-Length` and NDJSON framing, MCP protocol versions `2025-06-18` / `2025-03-26` / `2024-11-05`, opens **zero HTTP ports**).

### Exposed Deterministic Tools

| Tool | What Your AI Agent Gets (100% Static Truth) |
| :--- | :--- |
| `repoxray_scan` | Architecture Health Grade (`A+`–`F`), `0–100` score, file & edge counts, language breakdown, top Git hotspots, co-changes, hub modules & architecture smells |
| `repoxray_blast_radius` | Given one file or an array of files (`targets`), returns direct & transitive dependents, impacted module list, risk score (`0–100`), risk tier (`LOW`–`CRITICAL`), bus-factor alerts & optional `baseRef` cycle delta |
| `repoxray_cycles` | Strictly separates genuine **runtime cycles** from **type-only cycles** (`import type`, inline `import { type A }`, Python `if TYPE_CHECKING:`) — zero false positives |
| `repoxray_check_rules` | Validates `.repoxray.json` (`forbid`, `allowOnly`, `maxCycles`, `maxFileComplexity`) plus optional inline gates, returning structured violations and a deterministic `PASS` / `FAIL` verdict |

> **Example prompt to your AI coding agent:**
> *"Before refactoring `src/core/resolver.ts`, call `repoxray_blast_radius` and `repoxray_check_rules` so we know every impacted module and don't break layer boundaries."*

### 1-Click MCP Client Setup

All configs below run directly from GitHub with zero 404. If you ran `npm link` (or once `repoxray` is published on npm), you can shorten `"command"` / `"args"` to `"repoxray"` + `["mcp"]` (or `"npx"` + `["-y", "repoxray", "mcp"]`).

#### Claude Code

CLI one-liner:

```bash
claude mcp add repoxray -- npx --yes github:EmbrainTech/repoxray mcp
```

Or project-level `.mcp.json`:

```json
{
  "mcpServers": {
    "repoxray": {
      "command": "npx",
      "args": ["--yes", "github:EmbrainTech/repoxray", "mcp"]
    }
  }
}
```

#### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.repoxray]
command = "npx"
args = ["--yes", "github:EmbrainTech/repoxray", "mcp"]
```

#### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "repoxray": {
      "command": "npx",
      "args": ["--yes", "github:EmbrainTech/repoxray", "mcp"]
    }
  }
}
```

#### Gemini CLI (`~/.gemini/settings.json`)

```json
{
  "mcpServers": {
    "repoxray": {
      "command": "npx",
      "args": ["--yes", "github:EmbrainTech/repoxray", "mcp"]
    }
  }
}
```

---

## Real Open-Source Benchmarks

Measured locally on real cloned repositories (`Node.js v24`, single-process cold CLI execution `node dist/cli.js <repo> --no-tests --json - --quiet`, zero cache, zero runtime dependencies) — every number below matches its linked 1-click Live Explorer preset verbatim (`truncated: false`, 100% of production nodes and edges intact):

| Repository | Language | Files (`--no-tests`) | Edges (Runtime / Type-Only) | Runtime Cycles (Type-Only) | Health Grade | Wall-Clock Time |
| :--- | :--- | ---: | ---: | :--- | :---: | ---: |
| [**honojs/hono**](https://embraintech.github.io/repoxray/?preset=hono) | TypeScript | 265 | 728 (394 / 334) | 4 cycles / 10 files (+4 type-only) | **C (53/100)** | ~615 ms |
| [**pallets/flask**](https://embraintech.github.io/repoxray/?preset=flask) | Python | 35 | 203 (173 / 30 `TYPE_CHECKING`) | 2 cycles / 13 files (+1 type-only) | **D (42/100)** | ~610 ms |
| [**BurntSushi/ripgrep**](https://embraintech.github.io/repoxray/?preset=ripgrep) | Rust | 88 | 221 (221 / 0) | 5 cycles / 27 files (0 type-only) | **D (43/100)** | ~552 ms |
| [**gin-gonic/gin**](https://embraintech.github.io/repoxray/?preset=gin) | Go | 59 | 20 canonical package links | 0 cycles (0 type-only) | **A (91/100)** | ~496 ms |
| [**EmbrainTech/repoxray**](https://embraintech.github.io/repoxray/?preset=repoxray) | TypeScript | 30 | 96 (65 / 31) | 0 cycles (0 type-only) | **A+ (97/100)** | ~331 ms |

> **Why runtime vs type-only separation matters:** On `honojs/hono`, separating `import type` / inline `import { type Foo }` cut false-positive runtime cycle membership from 29 files down to 10 across 334 type-only edges. On `pallets/flask`, detecting `if TYPE_CHECKING:` / `if t.TYPE_CHECKING:` blocks separated 30 type-checking edges and eliminated 9 false-positive runtime cycle files. On `gin-gonic/gin`, canonical Go package linking reduced quadratic $N \times M$ package noise down to 20 clean canonical package edges while preserving full Go package cycle detection and same-package blast-radius propagation.

---

## Why `repoxray`?

1. **Zero AI, 100% Deterministic Truth** — Every edge, runtime cycle, Architecture Health Grade (`A+`–`F`), boundary rule violation, hotspot, and blast-radius score comes from clean-room character state-machine parsers, cross-file resolvers, iterative Tarjan SCCs, and Git history.
2. **Zero Runtime Dependencies (`"dependencies": {}`)** — Pure TypeScript compiled straight to Node CLI & Stdio MCP Server (`dist/`), GitHub Action (`dist-action/`), and native browser ESM (`<script type="module">`) with zero `tree-sitter`, zero `d3`, zero `graphviz`, and zero `@actions/core`.
3. **Architecture Health Grade + `.repoxray.json` Boundary Rules** — Deterministic `0–100` score across runtime cycles, coupling hubs, hotspot×complexity risk, bus-factor exposure, orphan ratio, and hidden co-change coupling—plus declarative `forbid`, `allowOnly`, `exclude`, `maxCycles`, and `maxFileComplexity` CI gates with **SARIF 2.1.0** output.
4. **Camo-Safe Landscape README SVG Card** — Auto-clusters repositories with `> 16` modules into a clean `1120px` landscape executive card featuring a Health Grade pill, stacked GitHub language bar, port-spread arrows, and side-channel edge routing—pure `<style>` + `@media (prefers-color-scheme: dark)` with zero `<script>` and zero `<foreignObject>`.
5. **Visual Mermaid PR Reviewer & Instant Browser Explorer** — Sticky PR comments embed a native GitHub Mermaid blast-radius map, Health Grade, rule violations, and hidden co-change reminders. The zero-install browser SPA supports Cluster ↔ File toggle, SVG minimap, animated cycle edges, Shift+Click multi-file PR blast simulation, and 1-click Copy MD / SVG / Mermaid / Share links.

---

## 5-Language Static Engine

| Language | Extensions | Import & Module Resolution | Edge-Case Hardening |
| :--- | :--- | :--- | :--- |
| **TypeScript** | `.ts`, `.tsx`, `.mts`, `.cts` | ESM `import`/`export`, `import type`, inline `import { type A }`, dynamic `import('./x', { with: ... })`, CJS `require()` | JSONC `tsconfig.json` (`extends`, TS 5.5 `${configDir}`, `baseUrl`, `paths`), `package.json` `"exports"` & `"imports"` (`#subpath`), fixture shadowing protection, `.js` → `.ts` remap |
| **JavaScript** | `.js`, `.jsx`, `.mjs`, `.cjs` | ESM static/dynamic imports, CJS `require()`, re-exports | Template `${...}` interpolation & regex-vs-division lexical disambiguation |
| **Python** | `.py`, `.pyi`, `.pyw` | `import pkg.mod`, `from . import sub`, `from ..core import x` | `if TYPE_CHECKING:` / `typing.TYPE_CHECKING` / `t.TYPE_CHECKING` type-only separation, `pyproject.toml` `src/` layout, `__init__.py` fallback, multiline `(...)` |
| **Rust** | `.rs` | `mod foo;`, `use crate::`, `use super::`, `use self::` | Rust 2024 `use<'a>` precise capturing guard, `#[cfg(test)]` on both `mod` & `use`, `#[path = "..."]`, `[lib] name`/`path`, nested `/* /* */ */`, `r#"..."#`, lifetime `'a` vs char `'a'` |
| **Go** | `.go` | `import "mod/pkg/..."`, aliased & grouped `import (...)` | `go.mod` `module` & `replace`, `go.work` multi-module workspaces, canonical package linking (no $N \times M$ edge explosion) + same-package blast-radius propagation |

---

## `.repoxray.json` Architectural Boundary Rules

Drop a `.repoxray.json` at your repository root to enforce architectural layers deterministically in CLI, MCP (`repoxray_check_rules`), GitHub Action, and SARIF output:

```json
{
  "includeTests": false,
  "exclude": ["src/generated/**"],
  "maxCycles": 0,
  "maxFileComplexity": 60,
  "failOnRuleViolation": true,
  "forbid": [
    {
      "name": "no-ui-in-core",
      "from": "src/core/**",
      "to": "src/browser/**",
      "reason": "Core engine must remain runtime-agnostic"
    }
  ],
  "allowOnly": [
    {
      "name": "core-self-contained",
      "from": "src/core/**",
      "allow": ["src/core/**"]
    }
  ]
}
```

### CLI Reference

| Command / Flag | Description | Default |
| :--- | :--- | :--- |
| `repoxray mcp` | Start zero-dependency Stdio MCP Server (`--max-frame-bytes <n>`) | — |
| `--svg [file]` | Landscape Camo-safe adaptive Light/Dark SVG card (`repoxray.svg`) | — |
| `--json [file]` | Full JSON report (`repoxray.json`, or `-` for stdout) | — |
| `--mermaid [file]` | Mermaid flowchart (`repoxray.mmd`, or `-` for stdout) | — |
| `--badge [file]` | Shields.io endpoint JSON (`repoxray-badge.json`) | — |
| `--sarif [file]` | SARIF 2.1.0 diagnostics for cycles & rule violations (`repoxray.sarif`) | — |
| `--html [file]` | Single self-contained offline interactive HTML report (`repoxray.html`) | — |
| `--export-graphify [file]` | Zero-token Graphify v1 `graph.json` (`graphify-out/graph.json`, or `-`) | — |
| `--config <file>` | Explicit `.repoxray.json` boundary config (malformed config exits `2`) | auto |
| `--no-tests` / `--include-tests` | Omit or include test files in graph & hero SVG | `true` |
| `--include-type-cycles` | Include type-only edges in primary cycles | `false` |
| `--include-ignored` | Scan default-ignored directories & `.gitignore` paths | `false` |
| `--extra-ignore <pattern>` | Additional directory/glob patterns to ignore (repeatable or CSV) | — |
| `--exclude <glob>` | Exclude matching POSIX globs (repeatable or comma-separated) | — |
| `--detail <auto\|clusters\|files>` | SVG & Mermaid grouping detail level | `auto` |
| `--theme <auto\|light\|dark>` | SVG color theme mode | `auto` |
| `--blast-radius` | Compute transitive blast radius (including deleted modules from `--base`) | `false` |
| `--base <ref>` / `--head <ref>` | Base & head Git refs (explicit `--head` analyzes files directly at that ref) | `HEAD~1` / tree |
| `--changed <csv>` | Explicit comma-separated changed file paths | — |
| `--fail-on-cycles` | Exit `1` if runtime cycles exist (or new cycles added in PR mode) | `false` |
| `--fail-on-rules` | Exit `1` if `.repoxray.json` error boundary rules are violated | `false` |
| `--fail-on-risk <n>` | Auto-enables `--blast-radius`; exit `1` if `riskScore >= n` | — |
| `--out <path>` | Output file path or directory | — |
| `--max-files <n>` / `--max-commits <n>` | File & commit scan limits | `15000` / `500` |
| `-q, --quiet` | Suppress terminal summary (`NO_COLOR` also honored) | `false` |

---

## 30-Second Auto-Updating README SVG + Health Badge Workflow

Keep your repository's README architecture card and Shields.io Health Grade badge automatically fresh on every push to `main`:

```yaml
# .github/workflows/repoxray-readme.yml
name: Update Architecture X-Ray
on:
  push:
    branches: [main]
permissions:
  contents: write

jobs:
  update-xray:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      # Once published to npm, you can shorten this to `npx repoxray . ...`
      - run: npx --yes github:EmbrainTech/repoxray . --no-tests --svg assets/repoxray.svg --badge assets/repoxray-badge.json
      - run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add assets/repoxray.svg assets/repoxray-badge.json
          git diff --cached --quiet || git commit -m "chore: refresh architecture X-ray card"
          git push
```

Then embed your live Health Badge in `README.md`:

```markdown
![Architecture Health](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/<owner>/<repo>/main/assets/repoxray-badge.json)
```

---

## Visual PR Blast-Radius GitHub Action

Upserts one idempotent sticky PR comment (`<!-- repoxray-blast-radius -->`) with an embedded **GitHub-native Mermaid blast-radius graph**, **Health Grade**, **Cycle Delta**, **`.repoxray.json` rule violations**, **Hidden Co-Change reminders**, and **Bus-Factor warnings**—zero `npm install` overhead via prebuilt `dist-action/`:

```yaml
# .github/workflows/repoxray-pr.yml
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
          fetch-depth: 0
      - uses: EmbrainTech/repoxray@v1
        with:
          fail-on-cycles: 'false'
          fail-on-rules: 'true'
          fail-on-risk: '80'
          comment-pr: 'true'
          theme: 'auto'
```

**Outputs:** `risk-score`, `risk-tier`, `health-score`, `health-grade`, `cycle-count`, `cycle-delta`, `rule-violations`, `affected-count`, `svg-path`, `json-path`.

---

## Architecture & Development

```text
src/
├── core/                  # Pure TypeScript (zero node:* or DOM imports)
│   ├── lexer.ts           # Character state-machine comment/string scanner
│   ├── configs.ts         # JSONC tsconfig (${configDir}), package.json exports/imports, go.mod/go.work, Cargo.toml, pyproject.toml
│   ├── parsers/           # TS/JS, Python (TYPE_CHECKING), Rust (2024 use<'a>, #[path]), Go
│   ├── resolver.ts        # Monorepo-aware memoized cross-file resolver + canonical Go linking
│   ├── graph.ts           # Iterative Tarjan SCC + canonical cycle delta
│   ├── hotspot.ts         # Frequency-damped saturation churn, co-change & bus-factor mining
│   ├── rules.ts           # .repoxray.json glob boundary rule engine
│   ├── health.ts          # Deterministic 0–100 Architecture Health Grade & smells
│   ├── blast.ts           # Transitive reverse-BFS blast radius & risk scoring
│   ├── svg.ts             # Landscape Camo-safe condensation-DAG Light/Dark SVG renderer
│   ├── exporters.ts       # Mermaid, Shields.io Badge JSON, SARIF 2.1.0 & Standalone HTML
│   ├── graphify_bridge.ts # 0-LLM-token Graphify v1 / NetworkX node-link exporter
│   └── analyze.ts         # Unified analyzeRepository() pipeline
├── node/                  # Node fs walker (.gitignore, noise/security guards) & safe execFileSync git
├── mcp/                   # Zero-dependency Stdio JSON-RPC 2.0 MCP server (Content-Length & NDJSON)
│   └── server.ts          # repoxray_scan, repoxray_blast_radius, repoxray_cycles, repoxray_check_rules
├── cli.ts                 # repoxray CLI & `repoxray mcp` entrypoint (ANSI summary + NO_COLOR)
├── action/                # Composite GitHub Action + paginated sticky Mermaid PR commenter
└── browser/               # Zero-bundler ESM SPA compiled via tsc -> docs/
```

```bash
pnpm install
pnpm run prepublishOnly
```

## License

[MIT](LICENSE) © 2026 [EmbrainTech](https://github.com/EmbrainTech)
