# 掘金技术长文发布稿

## 标题
零 AI、零运行时依赖！我用纯 TypeScript 写了一个 5 语言代码库架构 X 光机 `repoxray`

---

## 引言

接手陌生大型仓库或审查高风险 PR 时，我们最想知道的往往是四个确定性问题：
1. **模块之间到底谁依赖谁？**
2. **代码里藏了多少循环依赖（Circular Dependencies）？**
3. **哪些核心文件改动最频繁、甚至只靠一个人维护（Bus Factor）？**
4. **改了这几个文件，下游会引发多大范围的「爆炸半径（Blast Radius）」？**

市面上的方案要么只把代码拼成 Prompt 喂给大模型（每次生成的图都不一样，甚至编造模块），要么局限于 JS/TS 且依赖 Graphviz 等重型工具链。

因此我基于 TypeScript 从零净室实现了 **`repoxray`** —— **`"dependencies": {}` 零运行时依赖**，支持 **TypeScript / JavaScript / Python / Rust / Go**，同一套核心引擎同时跑在 **Node CLI、GitHub Action 和 GitHub Pages 纯前端浏览器**中。

- GitHub 仓库（MIT）：https://github.com/EmbrainTech/repoxray
- 在线浏览器体验：https://embraintech.github.io/repoxray/

---

## 技术架构与四个硬核工程细节

### 1. 为什么不用正则直接匹配 `import`？字符级状态机词法器设计

很多轻量脚本喜欢用 `/import .* from ['"](.*)['"]/` 扫源码，但在真实工程里很快就会翻车：
- 注释掉的代码、Python 多行 `"""..."""` 文档字符串、Go 反引号原始字符串里的伪代码会被误认为真实依赖；
- Rust 里的嵌套块注释 `/* /* ... */ */`、原始字符串 `r#"..."#`、以及生命周期 `'a` 与字符字面量 `'a'` 极易导致解析错位；
- 多行导入与 Rust 嵌套花括号 `use crate::{a, b::{c, d}};` 无法靠单行正则展开。

`repoxray` 在 `src/core/lexer.ts` 中为 5 种语言实现了字符级状态机扫描器：先安全剥离注释与字符串字面量，再提取规范化导入语句，并沿当前文件向上查找最近的 `tsconfig.json`（支持 JSONC 注释与 `paths` 通配符）、`pyproject.toml`、`Cargo.toml` 与 `go.mod`（支持 `module` 与 `replace`），原生兼容 Monorepo。

### 2. 迭代式 Tarjan SCC 与「静态结构 × Git 演化」风险评分

在大型仓库里，递归版 Tarjan 算法容易触发 V8 调用栈溢出（`RangeError`）。`repoxray` 采用显式栈的迭代式 Tarjan 强连通分量（SCC）算法，并将所有环节点按字典序规范化输出，确保不同操作系统下环增量对比（`cycleDelta`）完全一致。

同时，项目将静态依赖树与 Git 历史（提交频次、时间衰减、共变耦合 `co-change`、以及单人提交占比 `>= 80%` 的巴士因子风险）融合为确定性的 `0–100` 爆炸半径评分：
- 传递性影响面（最高 45 分）
- 触及热点分（最高 25 分）
- 新增/触及循环依赖（最高 20 分）
- 单人巴士因子告警（最高 10 分）

### 3. 穿过 GitHub Camo 代理的亮/暗自适应 README SVG

把架构图嵌在 GitHub `README.md` 里有个经典坑：GitHub 的 `camo.githubusercontent.com` 会过滤 `<script>` 与 `<foreignObject>`；而 SVG 元素上的表现属性（如 `fill="#ffffff"`）优先级高于 `<style>` 里的 CSS，导致 `@media (prefers-color-scheme: dark)` 失效。

`repoxray` 的 SVG 渲染器（`src/core/svg.ts`）采用**缩合有向无环图（Condensation DAG）**确定性分层布局，**所有颜色全部通过 CSS 类与 `@media (prefers-color-scheme: dark)` 定义，元素本身零 `fill`/`stroke` 内联属性**，因此一张静态 SVG 即可在 GitHub 亮色与暗色主题下完美自适应。

### 4. 纯前端 3 次 API 请求绕过 GitHub 60 req/hr 限流墙

`tsconfig.browser.json` 通过 `"types": []` 隔离 Node 全局类型，将完全相同的 `src/core/` 代码编译为浏览器原生 ESM（无打包器）。

在 GitHub Pages 在线版中，粘贴公开仓库链接后：
1. 调用 1 次 `git/trees/{branch}?recursive=1` 获取完整文件树；
2. 按并发工作池直接从 `raw.githubusercontent.com` 拉取源码文本（不消耗 REST API 配额）；
3. 若用户填写了可选 PAT 用于私有仓库，则自动切换至 `api.github.com/repos/{owner}/{repo}/git/blobs/{sha}`，绝不向 `raw.githubusercontent.com` 发送 `Authorization` 头以防 CORS 报错。

---

## 快速上手

```bash
# 直接通过 npx 分析当前仓库
npx repoxray

# 生成自适应亮/暗 README SVG 与 JSON 报告
npx repoxray . --svg assets/repoxray.svg --json repoxray.json

# 计算 PR / 分支改动爆炸半径，并在发现循环依赖时拦截 CI
npx repoxray . --blast-radius --base main --head HEAD --fail-on-cycles
```

欢迎各位开发者在评论区分享你用它扫自己项目或开源仓库的结果，如果觉得有帮助欢迎 Star 支持！
