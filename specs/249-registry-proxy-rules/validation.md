# 验收记录

2026-12-07 · 基线 `origin/main` `853800d4`

- `npm run typecheck` 和 `npm run build` 通过。`npm run version:check` 的 46 项检查通过。
- 175 项相关运行时测试通过。覆盖原有单来源设置、CAS、首条命中与重排、批量直连和代理、Hub 别名、带端口的转发路径、代理自身处理、Compose 50 来源的 v2 能力、领取重验，以及认证、严格缓存和回源行为。
- 镜像管理 Playwright 脚本通过 8 项。覆盖原有深链接和设置载入、批量输入、键盘排序、保存后刷新、修订冲突、英文和 390 px 宽度。
- 使用生产模式构建和 `scripts/serve-image-sources-qa.mjs` 的临时 SQLite API 执行 4 项浏览器验收。读取 API 确认批量直连在全局代理上方，刷新恢复顺序，过期修订被拒绝且保留网页编辑。
- 本地 Docker Desktop 使用两个临时回环 Registry 执行 4 次真实拉取。Docker Hub 和 GHCR 名称空间分别通过代理端点，批量直连从原仓库端点拉取，调整顺序后同一镜像从代理端点拉取。准备器核验镜像后把 Compose 引用固定到实际镜像 ID。测试仓库和临时标签已清理。
- `npm test` 的运行时阶段通过 1,980 项，按条件跳过 35 项。`workload-readiness.test.ts` 的非回环 HTTP 探测失败，在同一环境的功能分支和独立 `origin/main` 检出中均复现。单独运行的 AI Runtime 92 项和 TypeScript SDK 28 项全部通过。

## 架构与兼容

`docs/system-design.md` §75.3–75.4 记录有序配置、中心求值、执行能力和镜像准备。既有设置直接载入，最多 20 个代理来源的部署继续使用 v1。21–50 个有效代理来源需要报告 v2 能力的执行器。直连沿用已有缓存和凭据策略。
