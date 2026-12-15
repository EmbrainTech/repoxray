# V2EX 发布文案（`/go/create` 或 `/go/programmer`）

## 标题
开源了一个零 AI、零运行时依赖的 5 语言代码库架构 X 光透视仪 `repoxray`（CLI + 自适应亮暗 README SVG + PR 爆炸半径 Action + 纯前端浏览器版）

---

## 正文

平时看陌生开源项目或者 review 大 PR 的时候，经常遇到两个痛点：
1. 用 AI 工具画架构图每次结果都不一样，还会幻觉出不存在的依赖边；
2. 用传统静态分析工具（如 Madge / Dependency-cruiser）只支持 JS/TS，往往还要配 Graphviz 和一堆依赖。

于是用纯 TypeScript 净室写了一个完全确定性的小工具 **`repoxray`**，特点是 **`"dependencies": {}`（零运行时依赖）**，支持 **TypeScript / JavaScript / Python / Rust / Go** 五种语言。

### 核心功能
1. **命令行一键透视（`npx repoxray`）**：
   - 终端直接输出模块数量、语言分布、迭代式 Tarjan 强连通分量（循环依赖）和 Git 热点/单人巴士因子告警。
   - 支持 `--fail-on-cycles` 和 `--fail-on-risk <n>` 作为 CI 门禁。
2. **自适应 GitHub 亮/暗主题的 README SVG 架构卡**：
   - 不依赖 Graphviz，基于缩合有向无环图（Condensation DAG）排版。
   - 全部配色写在 `<style>` 的 `@media (prefers-color-scheme: dark)` 里，**没有 `<script>`，也没有内联 `fill`/`stroke` 属性**，能顺利通过 GitHub `camo.githubusercontent.com` 代理并在亮/暗主题间自动切换。
3. **PR 爆炸半径 GitHub Action**：
   - 在 PR 下自动维护一条幂等评论（`<!-- repoxray-blast-radius -->`），计算 `0–100` 确定性风险分、循环依赖增减（`+N added / -M resolved`）、传递性波及树与巴士因子警告。自带预编译 `dist-action/`，业务仓库引用零安装开销。
4. **免安装 GitHub Pages 浏览器探索器**：
   - 在线地址：https://embraintech.github.io/repoxray/
   - 粘贴任意公开 `https://github.com/owner/repo` 链接，仅消耗最多 3 次 `api.github.com` 请求获取目录树和提交，然后直接走 `raw.githubusercontent.com` 并发拉源码，绕开未登录 60 次/小时的 REST API 限制。点击任意节点即可实时推演「What-if 爆炸半径」。

### 本地试用
```bash
npx repoxray
npx repoxray . --svg repoxray.svg --fail-on-cycles
```

仓库地址（MIT 协议）：https://github.com/EmbrainTech/repoxray

目前只依赖原生词法状态机做静态分析（不走重型编译器 API），对于动态拼接路径的 `import()` 暂不做猜测。欢迎大家拿自己的多语言仓库或 Monorepo 测试提 Issue！
