# Reddit Launch Copy (`r/typescript`, `r/programming`, `r/webdev`)

## Title Options
- **Option A (`r/typescript`):** I built `repoxray`: zero-dependency 5-language architecture X-ray with Health Grade, `.repoxray.json` boundary rules, Mermaid PR blast-radius comments, SARIF 2.1.0, and 1-click browser explorer (`hono`, `flask`, `ripgrep`, `gin`)
- **Option B (`r/programming`):** RepoXray: Deterministic 5-language dependency graph & PR blast-radius analyzer (`"dependencies": {}`), benchmarked on Hono, Flask, Ripgrep, and Gin in ~496–615 ms

---

## Body

I built **repoxray** (`npx repoxray`) with one hard constraint: **zero runtime dependencies** (`"dependencies": {}`) and **zero AI**.

### Benchmarked on real OSS repos (cold Node 24 CLI, `--no-tests` production source)
- **honojs/hono** (265 TS files): 728 edges (394 runtime / 334 type-only), 4 runtime cycles (10 files) + 4 type-only, Health **C (53/100)** — ~615 ms
- **pallets/flask** (35 Python files): 203 edges (173 runtime / 30 `TYPE_CHECKING`), 2 runtime cycles (13 files) + 1 type-only, Health **D (42/100)** — ~610 ms
- **BurntSushi/ripgrep** (88 Rust files): 221 edges, 5 cycles, Health **D (43/100)** — ~552 ms
- **gin-gonic/gin** (59 Go files): 20 canonical package links, 0 cycles, Health **A (91/100)** — ~496 ms

### Highlights
- **Runtime vs Type-Only Cycles:** Separates TS `import type` / inline `import { type A }` and Python `if TYPE_CHECKING:` blocks so CI never screams over type-only cycles.
- **5-Language Monorepo Resolver:** Supports TS 5.5 `${configDir}`, `package.json` `"exports"`/`"imports"` (`#subpath`), Rust 2024 `use<'a>`, `#[path = "..."]`, `[lib] name`/`path`, `go.work`, and canonical Go package linking.
- **Health Grade (`A+`–`F`), `.repoxray.json` Rules & Multi-Format Export:** `--svg` (landscape Camo-safe Light/Dark executive card), `--mermaid`, `--badge` (Shields.io JSON), `--sarif` (SARIF 2.1.0), and `--html` (standalone offline report).
- **Visual PR Blast-Radius Action:** Embeds a native GitHub Mermaid blast-radius map, Health Grade, rule violations, and hidden co-change reminders in one sticky PR comment.
- **Zero-Install Browser Explorer:** https://embraintech.github.io/repoxray/ — try 1-click presets for Hono, Flask, Ripgrep, and Gin with Cluster ↔ File toggle, minimap, and Shift+Click multi-file PR blast simulation.

Repo (MIT): https://github.com/EmbrainTech/repoxray
