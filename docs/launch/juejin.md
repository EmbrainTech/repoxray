# 掘金技术长文发布稿

## 标题
零 AI、零运行时依赖！实测 615ms 扫完 Hono 265 个生产模块，纯 TypeScript 打造 5 语言代码库架构 X 光机 `repoxray`

---

## 引言

接手陌生大型仓库或审查高风险 PR 时，我们最关心的往往是五个确定性问题：
1. **模块之间真实的运行时依赖边界是什么？**
2. **哪些是真正的运行时循环依赖，哪些只是 `import type` 或 `if TYPE_CHECKING:` 造成的纯类型假告警？**
3. **有没有文件悄悄越界违反了架构分层约束？**
4. **哪些高频变动文件只靠一个人维护（Bus Factor），又有哪些文件总是一起改动（隐式共变耦合）？**
5. **改了这几个文件，下游会引发多大范围的「爆炸半径（Blast Radius）」？**

基于纯 TypeScript 从零净室实现的 **`repoxray`**（`"dependencies": {}` 零运行时依赖）支持 **TS / JS / Python / Rust / Go**，同一套核心引擎同步运行在 **CLI、GitHub Action 和纯前端浏览器**中。

- GitHub 仓库（MIT）：https://github.com/EmbrainTech/repoxray
- 在线浏览器体验（内置 5 个一键实景开源库预设）：https://embraintech.github.io/repoxray/

---

## 真实开源仓库实测数据

在本地克隆的四大主流开源仓库上使用 `--no-tests` 生产源码口径单进程冷启动实测（`Node.js v24`）：
- **honojs/hono**（TypeScript，265 生产文件）：728 条边（394 运行时 / 334 纯类型），运行时环 4 个（10 文件）+ 4 个纯类型环，健康评级 **C (53/100)**，耗时 **~615 ms**
- **pallets/flask**（Python，35 生产文件）：203 条边（含 30 条 `TYPE_CHECKING` 纯类型边），运行时环 2 个（13 文件）+ 1 个纯类型环，健康评级 **D (42/100)**，耗时 **~610 ms**
- **BurntSushi/ripgrep**（Rust，88 生产文件）：221 条边，5 个环，健康评级 **D (43/100)**，耗时 **~552 ms**
- **gin-gonic/gin**（Go，59 生产文件）：20 条规范包级边，0 环，健康评级 **A (91/100)**，耗时 **~496 ms**

---

## 核心工程亮点

1. **5 语言边界加固**：支持 TS 5.5 `${configDir}`、`package.json` `"exports"`/`"imports"`（`#subpath`）、Python `if TYPE_CHECKING:` 缩进块识别、Rust 2024 `use<'a>` 防误解析、`#[cfg(test)]` 同时隔离 `mod` 与 `use`、`#[path = "..."]`、`go.work` 工作区。
2. **饱和度热点模型 + 架构健康评级（`A+`–`F`）**：采用频次阻尼 + 指数饱和曲线彻底解决 1-commit 新文件误报 100 分热点的问题，并综合运行时环、枢纽耦合、复杂热点、巴士因子、孤立率与隐式共变给出确定性健康分。
3. **`.repoxray.json` 边界门禁 + 六合一导出**：原生支持 `forbid` / `allowOnly` / `maxCycles` / `maxFileComplexity`，一键导出横向抗 Camo SVG（`--svg`）、Mermaid（`--mermaid`）、Shields 徽章 JSON（`--badge`）、SARIF 2.1.0（`--sarif`）和离线 HTML 报告（`--html`）。
4. **可视化 PR Action 与纯前端探索器**：PR 幂等评论内嵌 GitHub 原生 Mermaid 爆炸半径图与隐式共变提醒；网页版支持模块聚类/文件视图切换、小地图、Shift+点击多文件 PR 模拟以及一键复制 Markdown / SVG / Mermaid。

欢迎试用并交流你的真实仓库扫描结果！
