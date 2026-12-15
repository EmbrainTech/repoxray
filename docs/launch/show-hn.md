# Show HN: RepoXray – Zero-AI, zero-dependency 5-language architecture X-ray, Health Grade & PR Mermaid blast radius

**URL:** https://github.com/EmbrainTech/repoxray  
**Live Explorer (1-click real OSS presets):** https://embraintech.github.io/repoxray/

---

Hi HN,

I built **repoxray**, a deterministic static architecture analyzer, Health Grade scorer, and visualizer for TypeScript, JavaScript, Python, Rust, and Go (`npx repoxray`) with `"dependencies": {}`.

### Real OSS benchmarks (cold single-process Node 24 CLI, `--no-tests` production source)

- **honojs/hono** (265 TS files): 728 edges (394 runtime / 334 type-only), 4 runtime cycles (10 files) + 4 type-only cycles, Health **C (53/100)** — ~615 ms
- **pallets/flask** (35 Python files): 203 edges (173 runtime / 30 `TYPE_CHECKING`), 2 runtime cycles (13 files) + 1 type-only, Health **D (42/100)** — ~610 ms
- **BurntSushi/ripgrep** (88 Rust files): 221 edges, 5 runtime cycles (27 files), Health **D (43/100)** — ~552 ms
- **gin-gonic/gin** (59 Go files): 20 canonical package links, 0 cycles, Health **A (91/100)** — ~496 ms

### What changed after red-teaming on real repos

1. **Runtime vs Type-Only Cycle Separation:** Detecting TS `import type` / inline `import { type A }` and Python `if TYPE_CHECKING:` / `if t.TYPE_CHECKING:` blocks dropped false runtime cycle membership on Hono from 29 → 10 files and on Flask from 22 → 13 files.
2. **Real-world Resolver Hardening:** Added `package.json` `"exports"`/`"imports"` (`#subpath`), TS 5.5 `${configDir}`, Rust 2024 `use<'a>` precise capturing guards, `#[cfg(test)]` on `use`, `#[path = "..."]`, `[lib] name`/`path`, `go.work`, and canonical Go package linking (cutting Gin's quadratic 230 edges to 31 clean package links without losing same-package blast radius).
3. **Architecture Health Grade + `.repoxray.json` Rules + SARIF 2.1.0:** Declarative `forbid`/`allowOnly`/`maxCycles`/`maxFileComplexity` rules, Shields.io endpoint badge JSON (`--badge`), Mermaid (`--mermaid`), SARIF 2.1.0 (`--sarif`), and offline HTML (`--html`).
4. **Visual Mermaid PR Action & 1-Click Browser Explorer:** Sticky PR comments embed a native GitHub Mermaid blast-radius map + hidden co-change reminders. The GitHub Pages SPA compiles the exact same `src/core/` via `tsc` with instant presets for Hono, Flask, Ripgrep, and Gin, Cluster ↔ File toggle, minimap, and Shift+Click multi-file PR blast simulation.

Would love feedback on resolver edge cases and architecture rules in your repos!
