# X (Twitter) Thread

## Tweet 1 (Hook)
I built **repoxray** — a zero-AI, zero-dependency 5-language codebase X-ray (`"dependencies": {}`):

- `npx repoxray` Health Grade (`A+`–`F`) + `.repoxray.json` rules
- Landscape Camo-safe Light/Dark README SVG + Shields badge
- Mermaid PR Blast-Radius Action + SARIF 2.1.0
- 1-click live explorer (Hono, Flask, Ripgrep, Gin)

Live: https://embraintech.github.io/repoxray/
Repo: https://github.com/EmbrainTech/repoxray

🧵 Real benchmarks below:

---

## Tweet 2 (Real OSS Benchmarks)
Cold CLI benchmarks on real repos (`--no-tests`, Node 24, 0 deps):
- `honojs/hono` (265 TS files): ~615ms · 394 runtime + 334 type edges · 4 runtime cycles · Health C (53/100)
- `pallets/flask` (35 Py files): ~610ms · 30 `TYPE_CHECKING` edges cleanly separated
- `BurntSushi/ripgrep` (88 Rust files): ~552ms · 221 edges
- `gin-gonic/gin` (59 Go files): ~496ms · 20 canonical pkg links · 0 cycles · Health A (91/100)

---

## Tweet 3 (Accuracy Upgrades)
Why naive dependency graphers fail on real codebases:
- TS inline `import { type A }` & Python `if TYPE_CHECKING:` create fake runtime cycles
- Go multi-file packages cause quadratic $N \times M$ edge explosion
- Fresh 1-commit files inflate min-max hotspot scores to 100

`repoxray` fixes all three deterministically.

---

## Tweet 4 (Visual PR Comments + Exports)
One CLI, six native outputs:
`--svg` (landscape Camo-safe card)
`--mermaid` (flowchart)
`--badge` (Shields.io JSON)
`--sarif` (SARIF 2.1.0 Code Scanning)
`--html` (standalone offline report)
`--json` (full graph)

Plus sticky PR comments with embedded GitHub Mermaid blast-radius maps & hidden co-change reminders. MIT licensed!
