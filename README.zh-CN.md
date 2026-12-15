<div align="center">

# repoxray

**零 AI、完全确定性的 5 语言代码库架构 X 光透视仪：静态依赖图、循环依赖与 Git 热点融合分析、自适应亮/暗 README SVG 架构卡、PR 爆炸半径机器人与免安装浏览器交互式探索器。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](package.json)
[![Languages](https://img.shields.io/badge/languages-TS%20%7C%20JS%20%7C%20Python%20%7C%20Rust%20%7C%20Go-orange.svg)](#5-语言静态分析引擎)
[![Live Explorer](https://img.shields.io/badge/Live%20Explorer-GitHub%20Pages-black.svg)](https://embraintech.github.io/repoxray/)

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

---

> **免安装在线体验：** [**打开 RepoXray Live Explorer**](https://embraintech.github.io/repoxray/) —— 粘贴任意公开 GitHub 仓库链接（`https://github.com/owner/repo`），直接在浏览器端完成依赖图谱解析、循环依赖定位、Git 热点透视与交互式「What-if 爆炸半径」推演。

<div align="center">
  <img src="./assets/repoxray.svg" alt="repoxray 自分析架构依赖图（自适应亮暗主题 SVG）" width="100%" />
  <br />
  <sub>由 <code>npx repoxray . --svg assets/repoxray.svg</code> 确定性生成 —— 无需 JavaScript 即可自动适配 GitHub 亮色 / 暗色主题。</sub>
</div>

---

## 为什么做 `repoxray`？

现有的代码库可视化工具大多存在明显断层：要么只是把源码拼成 LLM 提示词（没有结构图），要么靠大模型生成架构图（存在幻觉且每次结果不一致），要么只支持 JS/TS 并强依赖 Graphviz 与庞大的第三方依赖树。

`repoxray` 坚持一套截然不同的工程路线：

1. **零 AI、100% 确定性真相** —— 每一条依赖边、每一个循环依赖环、每一处 Git 热点与爆炸半径评分，都来自净室实现的词法状态机解析器、跨文件解析器、迭代式 Tarjan 强连通分量（SCC）算法与真实 Git 提交历史。运行多少次，结果都完全一致。
2. **零运行时依赖（`"dependencies": {}`）** —— 纯 TypeScript 编写，同时直接由 `tsc` 编译为 Node ESM 与浏览器原生 ESM（`<script type="module">`），不依赖 `tree-sitter`、`d3`、`graphviz` 或 `@actions/core`。
3. **静态耦合 × 演化风险融合** —— 单看静态导入数往往低估真实改动风险。`repoxray` 将静态扇入/扇出与 SCC 循环依赖，和 Git 提交频次（churn）、时间衰减、共变耦合（co-change）以及单人巴士因子风险（`commits >= 3 && topAuthorShare >= 0.8`）融合为确定性的 `0–100` 爆炸半径风险分。
4. **抗 GitHub Camo 清洗的自适应 SVG 架构卡** —— 基于缩合有向无环图（Condensation DAG）确定性分层布局，全部配色写在 `<style>` 的 CSS 类与 `@media (prefers-color-scheme: dark)` 中，**零 `<script>`**、**零 `<foreignObject>`**、**零内联 `fill`/`stroke` 表现属性**，顺利穿过 GitHub `camo.githubusercontent.com` 代理并在亮/暗主题间自动切换。
5. **抗限流的纯前端浏览器探索器** —— 仅用最多 3 次 `api.github.com` 请求拉取仓库目录树与近期提交，随后通过 `raw.githubusercontent.com` 并发下载源码，绕过未认证状态每小时 60 次 REST API 的限流墙。

---

## 5 语言静态分析引擎

`repoxray` 内置字符级状态机词法扫描器与就近祖先配置文件查找器（原生支持 Monorepo），提前剥离注释、多行字符串、原始字符串与正则字面量，避免注释或文档字符串制造虚假依赖边：

| 语言 | 文件扩展名 | 导入与模块解析能力 | 边界场景加固 |
| :--- | :--- | :--- | :--- |
| **TypeScript** | `.ts`, `.tsx`, `.mts`, `.cts` | ESM `import`/`export ... from`、动态 `import()`、CJS `require()`、`import type` | 支持带注释的 JSONC `tsconfig.json`（`extends`、`baseUrl`、`paths` 通配符）、NodeNext `.js` → `.ts` 映射、Barrel `index.*` 解析 |
| **JavaScript** | `.js`, `.jsx`, `.mjs`, `.cjs` | ESM 静态/动态导入、CommonJS `require()`、重导出 | 模板字符串 `${...}` 插值与正则/除号词法消歧 |
| **Python** | `.py` | `import pkg.mod`、`from . import sub`、`from ..core import x` | 多点相对导入、`src/` 布局（`pyproject.toml`）、`__init__.py` 包回退、跨行括号导入 |
| **Rust** | `.rs` | `mod foo;`、`use crate::`、`use super::`、`use self::` | 嵌套 `{a, b::{c, d}}` 树展开、嵌套 `/* /* */ */` 块注释、`r#"..."#` 原始字符串、生命周期 `'a` 与字符字面量 `'a'` 消歧、隔离内联 `#[cfg(test)] mod tests` |
| **Go** | `.go` | `import "mod/pkg/..."`、别名与分组 `import (...)` | 解析 `go.mod` `module` 与 `replace` 指令、反引号原始字符串、目录级包解析与同包爆炸半径传播（且不产生同目录虚假环边） |

---

## 与主流工具对比

| 能力项 | `repoxray` | Repomix | Madge | Dependency-cruiser | Git-Diagram |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **完全确定性（零 AI / 零幻觉）** | 是 | 是 | 是 | 是 | 否（LLM 生成） |
| **零运行时依赖** | **0 依赖** | 较多 | 较多 + Graphviz | 较多 + Graphviz | 服务端 + LLM API |
| **5 语言覆盖（TS/JS/Python/Rust/Go）** | 是 | 仅打包文本 | 仅 JS/TS | 仅 JS/TS | 依赖提示词 |
| **迭代式 Tarjan SCC 循环依赖检测** | 是 | 否 | 仅 JS/TS | 仅 JS/TS | 否 |
| **Git 热点、共变耦合与巴士因子融合** | 是 | 否 | 否 | 否 | 否 |
| **抗 Camo 亮/暗自适应 README SVG** | 是 | 否 | Graphviz SVG | Graphviz SVG | 否 |
| **幂等 PR 爆炸半径机器人 + 环增量** | 是 | 否 | 否 | 需自行配 CI | 否 |
| **免安装浏览器输入 URL 即用** | 是 | 否 | 否 | 否 | 依赖后端 |

---

## 快速开始（CLI）

直接使用 `npx` 运行（需 Node.js `>= 22`，无需预先安装）：

```bash
# 在终端输出仓库架构摘要、核心循环依赖与热点模块
npx repoxray

# 生成适配 GitHub 亮/暗主题的 README SVG 架构卡与完整 JSON 报告
npx repoxray . --svg assets/repoxray.svg --json repoxray.json

# 计算两个 Git 引用之间的改动爆炸半径，并在存在循环依赖时失败退出
npx repoxray . --blast-radius --base main --head HEAD --fail-on-cycles

# 显式指定改动文件并设定风险评分门禁（>= 75 CRITICAL 时退出码为 1）
npx repoxray . --blast-radius --changed src/core/graph.ts,src/core/resolver.ts --fail-on-risk 75
```

### CLI 参数说明

```text
用法: repoxray [path] [options]
```

| 参数 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `--svg [file]` | 输出自适应亮/暗 SVG 架构卡（省略文件名时默认 `repoxray.svg`） | — |
| `--json [file]` | 输出完整 JSON 报告（裸参数默认 `repoxray.json`，传 `-` 输出到 stdout） | — |
| `--blast-radius` | 计算传递性爆炸半径、热点暴露度与循环依赖增减量（`cycleDelta`） | `false` |
| `--base <ref>` | 对比与快照重建的基准 Git 引用 | `HEAD~1` |
| `--head <ref>` | 对比的目标 Git 引用 | `HEAD` |
| `--changed <csv>` | 逗号分隔的改动文件路径列表 | — |
| `--theme <mode>` | SVG 主题模式：`auto`（跟随系统偏好）、`light` 或 `dark` | `auto` |
| `--out <path>` | 单产物输出路径或目录 | — |
| `--max-files <n>` | 最大扫描文件数上限（自动跳过 `> 1 MB` 文件） | `15000` |
| `--max-commits <n>` | 用于热点与共变分析的最大 Git 提交数 | `500` |
| `--fail-on-cycles` | 检测到循环依赖（或在 `--blast-radius` 模式下新增环）时以退出码 `1` 失败 | `false` |
| `--fail-on-risk <n>` | 爆炸半径 `riskScore >= n` 时以退出码 `1` 失败 | — |
| `--quiet` | 静默模式，不打印终端摘要 | `false` |
| `-h, --help` | 显示帮助信息 | — |
| `-v, --version` | 显示版本号 | — |

**退出码规范：** `0` = 成功，`1` = 触发架构门禁（`--fail-on-cycles` / `--fail-on-risk`），`2` = CLI 参数或 I/O 错误。

> **提示：** 建议把 `[path]` 放在标志位之前（或使用 `--svg=file.svg` / `--json=out.json`）。`--svg` 与 `--json` 等可选值参数会自动判断后续 token 是否为已存在目录，避免把目标仓库路径误当成输出文件名。

---

## PR 爆炸半径 GitHub Action

只需在工作流中引入一行 `EmbrainTech/repoxray@v1`，即可在每次 PR 更新时原地刷新一条幂等评论（`<!-- repoxray-blast-radius -->`），汇报 **风险评分与等级**、**循环依赖增量（`+N added / -M resolved`）**、**传递性受影响模块树** 与 **单人巴士因子告警**。Action 内置预编译 `dist-action/`，调用方仓库无需执行 `pnpm install`：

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
          fetch-depth: 0 # 启用完整 Git 热点与环增量分析（浅克隆也会优雅降级）

      - name: Run RepoXray Blast Radius
        uses: EmbrainTech/repoxray@v1
        with:
          fail-on-cycles: 'false'
          fail-on-risk: '80'
          comment-pr: 'true'
          theme: 'auto'
```

<details>
<summary>Action 输入与输出完整列表</summary>

| 输入参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `base-ref` | PR base SHA / `HEAD~1` | 对比基准 Git 引用 |
| `head-ref` | PR head SHA / `HEAD` | 对比目标 Git 引用 |
| `github-token` | `${{ github.token }}` | 用于写入 PR 评论的令牌（Fork PR 遇 `403` 时自动降级警告而不失败） |
| `fail-on-cycles` | `'false'` | 存在或新增循环依赖时失败 |
| `fail-on-risk` | `'101'` | `risk-score >= fail-on-risk` 时失败 |
| `comment-pr` | `'true'` | 原地创建/更新 `<!-- repoxray-blast-radius -->` PR 评论 |
| `theme` | `'auto'` | SVG 主题（`auto` / `light` / `dark`） |
| `max-files` | `'15000'` | 最大扫描文件数 |
| `max-commits` | `'500'` | 最大 Git 提交分析数 |

**输出变量（Outputs）：** `risk-score`、`risk-tier`、`cycle-count`、`cycle-delta`、`affected-count`、`svg-path`、`json-path`。

</details>

---

## 免安装浏览器交互式探索器

访问 [**https://embraintech.github.io/repoxray/**](https://embraintech.github.io/repoxray/)：

- **公开仓库即粘即看**：支持 `https://github.com/owner/repo` 以及带多段斜杠的分支链接（如 `/tree/feat/v2`）。先通过 `api.github.com` 一次性获取递归文件树，再通过 `raw.githubusercontent.com` 并发拉取源码（每次加载最多仅消耗 3 次 REST API 配额）。
- **私有/超大仓库（可选 PAT）**：填写 GitHub PAT 时自动切换为 `api.github.com/repos/{owner}/{repo}/git/blobs/{sha}` 拉取原始内容，绝不向 `raw.githubusercontent.com` 发送 `Authorization` 请求头以免触发 CORS 预检失败。
- **交互式架构推演**：画布自由平移缩放、点击任意模块高亮「What-if 爆炸半径」、一键筛选循环依赖、按语言过滤、开关热点徽标，也支持拖入本地 `repoxray.json` 离线查看。

---

## 确定性爆炸半径风险评分公式

每次爆炸半径分析都通过四项可复现权重给出 `0–100` 风险分：

```text
reachScore     (最高 45) = min(45, (impactedRatioPercent / 100) * 60 + min(20, transitiveDependents.length * 1.5))
hotspotScore   (最高 25) = min(25, sum(touchedHotspots, h => h.hotspotScore * 0.25))
cycleScore     (最高 20) = min(20, (addedCycles * 10) + (touchedCycleFiles * 4))
busFactorScore (最高 10) = min(10, busFactorAlerts.length * 5)

riskScore = round(min(100, reachScore + hotspotScore + cycleScore + busFactorScore))
```

| 分数区间 | 风险等级 | 含义 |
| :--- | :--- | :--- |
| `0 – 24` | `LOW` | 影响面局部可控，下游波及极少 |
| `25 – 49` | `MEDIUM` | 存在中等扇出或触及近期活跃文件 |
| `50 – 74` | `HIGH` | 引发较广传递性波及、高频热点或循环依赖暴露 |
| `75 – 100` | `CRITICAL` | 系统级爆炸半径、引入新环或高度集中于单人巴士因子模块 |

---

## 项目架构

`repoxray` 将纯 TypeScript 核心引擎与平台适配层严格解耦，确保 Node.js CLI、GitHub Action 与浏览器端运行完全同一套静态分析与图形渲染逻辑：

```text
src/
├── core/                  # 纯 TypeScript 核心引擎（零 node:* 或 DOM 依赖）
│   ├── lexer.ts           # 字符级状态机注释/字符串扫描器
│   ├── configs.ts         # JSONC tsconfig、go.mod、Cargo.toml、pyproject.toml 解析
│   ├── parsers/           # TS/JS、Python、Rust、Go 导入与复杂度提取器
│   ├── resolver.ts        # 支持 Monorepo 就近配置查找的跨文件解析器
│   ├── graph.ts           # 迭代式 Tarjan SCC 与规范化环增量对比
│   ├── hotspot.ts         # 时间衰减热点、共变耦合与巴士因子挖掘
│   ├── blast.ts           # 反向 BFS 传递爆炸半径与确定性风险评分
│   ├── svg.ts             # 抗 Camo 清洗的缩合 DAG 亮/暗 SVG 渲染器
│   └── analyze.ts         # 统一 analyzeRepository() 分析管线
├── node/                  # Node 文件遍历（.gitignore、1MB 保护）与安全 execFileSync git
├── cli.ts                 # npx repoxray CLI 入口
├── action/                # 复合 GitHub Action 与幂等 PR 评论器
└── browser/               # 无打包器原生 ESM 前端探索器（tsc 直接编译至 docs/）
```

### 本地开发与验证

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
node dist/cli.js . --svg assets/repoxray.svg --fail-on-cycles
pnpm run pii:check
```

---

## 开源协议

基于 [MIT](LICENSE) 协议开源 © 2026 [EmbrainTech](https://github.com/EmbrainTech)
