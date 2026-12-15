<div align="center">

# repoxray

**零 AI、零运行时依赖的 5 语言代码库架构 X 光透视仪：确定性架构健康度评级（Health Grade）、运行时与纯类型循环依赖分离、`.repoxray.json` 边界门禁、抗 Camo 横向自适应 README SVG 架构卡、内置 Mermaid 依赖图的 PR 爆炸半径 Action、SARIF 2.1.0 与一键加载知名开源项目的纯前端探索器。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](package.json)
[![Languages](https://img.shields.io/badge/languages-TS%20%7C%20JS%20%7C%20Python%20%7C%20Rust%20%7C%20Go-orange.svg)](#5-语言静态分析引擎)
[![Live Explorer](https://img.shields.io/badge/Live%20Explorer-一键实景开源库-black.svg)](https://embraintech.github.io/repoxray/)

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

---

> **一键免安装体验（0 等待、0 API 配额）：** [**打开 RepoXray Live Explorer**](https://embraintech.github.io/repoxray/) —— 一键秒开 [**honojs/hono**](https://embraintech.github.io/repoxray/?preset=hono)、[**pallets/flask**](https://embraintech.github.io/repoxray/?preset=flask)、[**BurntSushi/ripgrep**](https://embraintech.github.io/repoxray/?preset=ripgrep)、[**gin-gonic/gin**](https://embraintech.github.io/repoxray/?preset=gin) 真实开源架构快照，或粘贴任意公开 `https://github.com/owner/repo` 链接，在浏览器内自由切换「模块聚类 / 文件依赖」、查看小地图、Shift+点击多文件模拟 PR 爆炸半径，并一键复制 README Markdown / SVG / Mermaid。

<div align="center">
  <img src="./assets/repoxray.svg" alt="repoxray 自分析横向架构依赖图（自适应亮暗主题 SVG）" width="100%" />
  <br />
  <sub>由 <code>npx repoxray . --no-tests --svg assets/repoxray.svg</code> 确定性生成 —— 横向 1120px 架构执行卡，内置健康评级胶囊与 GitHub 风格语言占比条，零 JS 自动适配亮/暗主题。</sub>
</div>

---

## 真实开源仓库实测数据

在本地克隆的四大主流开源项目上使用统一生产源码口径单进程冷启动实测（`Node.js v24`，`node dist/cli.js <repo> --no-tests --json - --quiet`，零缓存、零运行时依赖）—— 下表每一项数据与所链接的浏览器一键预设完全逐字一致（`truncated: false`，100% 完整保留全部生产节点与依赖边）：

| 开源仓库 | 语言 | 生产文件数（`--no-tests`） | 内部依赖边（运行时 / 纯类型） | 运行时循环依赖（纯类型环） | 架构健康评级 | 实测耗时 |
| :--- | :--- | ---: | ---: | :--- | :---: | ---: |
| [**honojs/hono**](https://embraintech.github.io/repoxray/?preset=hono) | TypeScript | 265 | 728（394 / 334） | 4 个环 / 10 文件（+4 个纯类型环） | **C (53/100)** | ~615 ms |
| [**pallets/flask**](https://embraintech.github.io/repoxray/?preset=flask) | Python | 35 | 203（173 / 30 `TYPE_CHECKING`） | 2 个环 / 13 文件（+1 个纯类型环） | **D (42/100)** | ~610 ms |
| [**BurntSushi/ripgrep**](https://embraintech.github.io/repoxray/?preset=ripgrep) | Rust | 88 | 221（221 / 0） | 5 个环 / 27 文件（0 纯类型环） | **D (43/100)** | ~552 ms |
| [**gin-gonic/gin**](https://embraintech.github.io/repoxray/?preset=gin) | Go | 59 | 20 条规范包级边 | 0 个环（0 纯类型环） | **A (91/100)** | ~496 ms |
| [**EmbrainTech/repoxray**](https://embraintech.github.io/repoxray/?preset=repoxray) | TypeScript | 28 | 90（61 / 29） | 0 个环（0 纯类型环） | **A+ (100/100)** | ~565 ms |

> **精度跃升说明：** 在 `honojs/hono` 上，精准识别 `import type` 与内联 `import { type A }` 后，分离出 334 条纯类型边并将运行时环文件从 29 个收敛至 10 个；在 `pallets/flask` 上，识别 `if TYPE_CHECKING:` / `if t.TYPE_CHECKING:` 块后自动分离 30 条纯类型边，消除 9 个虚假运行时环文件；在 `gin-gonic/gin` 上，规范包级代表文件链接将多文件包二次方 $N \times M$ 边收敛为 20 条清爽包边，同时完整保留 Go 跨包循环依赖检测与同包爆炸半径传递。

---

## 核心特性

1. **零 AI、100% 确定性静态真相** —— 字符级状态机词法器 + 跨文件解析器 + 迭代式 Tarjan SCC + Git 演化饱和度模型，杜绝大模型编造依赖边。
2. **零运行时依赖（`"dependencies": {}`）** —— 纯 TypeScript 同步编译为 Node CLI、GitHub Action（`dist-action/`）与浏览器原生 ESM（`docs/`），零 `tree-sitter`、零 `d3`、零 `graphviz`。
3. **架构健康评级（Health Grade）+ `.repoxray.json` 边界规则** —— 从运行时循环占比、枢纽耦合度、热点×复杂度风险、巴士因子暴露、孤立模块比与隐式共变耦合计算 `0–100` 健康分（`A+`–`F`），支持声明式 `forbid` / `allowOnly` / `maxCycles` / `maxFileComplexity` 架构门禁并导出 **SARIF 2.1.0**。
4. **抗 Camo 横向执行卡 SVG** —— 超过 16 个文件时自动切换目录聚类视图，采用顶部圆角标题路径、健康评级胶囊、堆叠语言色带、路径中间截断、多边端口分散与外侧通道绕线，严格零 `<script>`、零 `<foreignObject>`、零内联 `fill`/`stroke`。
5. **可视化 Mermaid PR 机器人与纯前端探索器** —— 幂等 PR 评论内嵌 GitHub 原生 Mermaid 爆炸半径图、健康评级、边界规则违规与隐式共变提醒；浏览器端内置模块聚类/文件双视图、右下角小地图、脉冲循环边与 5 个一键实景开源库预设。

---

## 5 语言静态分析引擎

| 语言 | 扩展名 | 导入与模块解析 | 工程边界加固 |
| :--- | :--- | :--- | :--- |
| **TypeScript** | `.ts`, `.tsx`, `.mts`, `.cts` | ESM `import`/`export`、`import type`、内联 `import { type A }`、带属性动态 `import('./x', { with })`、CJS `require()` | JSONC `tsconfig.json`（`extends`、TS 5.5 `${configDir}`、`baseUrl`、`paths`）、`package.json` `"exports"` 与 `"imports"`（`#subpath`）、防测试夹具 `package.json` 覆盖、`.js` → `.ts` |
| **JavaScript** | `.js`, `.jsx`, `.mjs`, `.cjs` | ESM 静态/动态导入、CJS `require()`、重导出 | 模板 `${...}` 插值与正则/除号词法消歧 |
| **Python** | `.py`, `.pyi`, `.pyw` | `import pkg.mod`、`from . import sub`、`from ..core import x` | 识别 `if TYPE_CHECKING:` / `typing.TYPE_CHECKING` / `t.TYPE_CHECKING` 缩进块为纯类型边、`pyproject.toml` `src/` 布局、`__init__.py` 回退 |
| **Rust** | `.rs` | `mod foo;`、`use crate::`、`use super::`、`use self::` | 防护 Rust 2024 `use<'a>` 精确捕获语法、`#[cfg(test)]` 同时隔离 `mod` 与 `use`、`#[path = "..."]`、`[lib] name`/`path`、嵌套块注释与原始字符串 |
| **Go** | `.go` | `import "mod/pkg/..."`、别名与分组 `import (...)` | 支持 `go.mod` `replace` 与 `go.work` 多模块工作区、规范主文件包级链接（消除 $N \times M$ 边爆炸）+ 同包兄弟文件爆炸半径传播 |

---

## 快速开始（CLI）

```bash
# 彩色终端输出架构总览、健康评级、语言色条、架构异味与 Git 热点（遵循 NO_COLOR）
npx repoxray

# 生成不含测试文件的横向 README SVG 架构卡 + Shields.io 健康徽章 JSON
npx repoxray . --no-tests --svg assets/repoxray.svg --badge assets/repoxray-badge.json

# 一键导出 Mermaid 流程图、SARIF 2.1.0 诊断报告与单文件离线 HTML 报告
npx repoxray . --mermaid arch.mmd --sarif repoxray.sarif --html repoxray.html

# PR 爆炸半径分析 + 运行时环/规则/风险评分 CI 门禁
npx repoxray . --blast-radius --base main --head HEAD --fail-on-cycles --fail-on-rules --fail-on-risk 75
```

### 30 秒接入自动刷新 README 架构卡与健康徽章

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
      - run: npx repoxray . --no-tests --svg assets/repoxray.svg --badge assets/repoxray-badge.json
      - run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add assets/repoxray.svg assets/repoxray-badge.json
          git diff --cached --quiet || git commit -m "chore: refresh architecture X-ray card"
          git push
```

## 开源协议

基于 [MIT](LICENSE) 协议开源 © 2026 [EmbrainTech](https://github.com/EmbrainTech)
