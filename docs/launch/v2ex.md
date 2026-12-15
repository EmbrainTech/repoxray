# V2EX 发布文案（`/go/create` 或 `/go/programmer`）

## 标题
开源了一个零 AI、零运行时依赖的 5 语言架构 X 光透视仪 `repoxray`（实测 615ms 扫完 Hono，支持健康评级 / `.repoxray.json` 规则 / Mermaid PR 评论 / 1-click 浏览器体验）

---

## 正文

做了一个零 AI、`"dependencies": {}` 的纯 TypeScript 静态架构分析器 **`repoxray`**，覆盖 **TS / JS / Python / Rust / Go**，同一套核心代码同时编译给 CLI、GitHub Action 和 GitHub Pages 纯前端探索器。

### 真实开源库本地冷启动实测（`--no-tests` 生产源码，与网页端一键预设完全一致）
- `honojs/hono`（265 TS 文件）：~615 ms，728 条边（394 运行时 / 334 纯类型），健康评级 **C (53/100)**
- `pallets/flask`（35 Python 文件）：~610 ms，203 条边（含 30 条 `if TYPE_CHECKING:` 纯类型边）
- `BurntSushi/ripgrep`（88 Rust 文件）：~552 ms，221 条边，支持 Rust 2024 `use<'a>`、`#[cfg(test)]` 与 `#[path]`
- `gin-gonic/gin`（59 Go 文件）：~496 ms，20 条规范包级边，0 环，健康评级 **A (91/100)**

### 核心能力
1. **CLI 多格式导出**：`--svg`（横向 1120px 抗 Camo 亮/暗执行卡）、`--mermaid`、`--badge`（Shields.io JSON）、`--sarif`（SARIF 2.1.0）、`--html`（单文件离线报告）、`--no-tests`。
2. **`.repoxray.json` 架构边界门禁**：声明 `forbid` / `allowOnly` / `maxCycles` / `maxFileComplexity`，配合 `--fail-on-cycles` / `--fail-on-rules` / `--fail-on-risk` 直接卡 CI。
3. **可视化 PR 爆炸半径 Action**：幂等 PR 评论内嵌 GitHub 原生 Mermaid 爆炸半径图、健康评级、规则违规与隐式共变提醒。
4. **纯前端一键体验**：https://embraintech.github.io/repoxray/ 内置 Hono / Flask / Ripgrep / Gin / repoxray 一键实景快照，支持模块聚类/文件双视图、小地图与 Shift+点击多文件 PR 爆炸模拟。

仓库地址（MIT）：https://github.com/EmbrainTech/repoxray
欢迎大家拿自己的多语言仓库或 Monorepo 试扫提建议！
