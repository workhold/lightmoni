# 会话历史验收

## 浏览器回归

- `verify-conversation-ui.mjs` 用相同的回归样本验证旧版会按分类打乱时间顺序，新版首先展示更新时间最新的会话。两个更新时间相同的会话沿用中心返回顺序。
- 新版通过 203 条未归档会话的翻页、标题搜索、打开链接、新建、续聊、改名、删除、多选归档及恢复。分类管理入口、标题编辑里的分类字段和上下文分类标签均已移除。
- 在 1440 像素桌面、375 像素窄屏和全局紧凑版入口验证顺序。检查桌面浅色及窄屏暗色截图。浏览器脚本报告零页面错误。
- `verify-long-turn-ui.mjs` 通过，涵盖长响应反馈、断线后的轮询恢复和历史滚动位置。

## 构建与测试

- `npm --prefix web run build -- --outDir <临时构建目录>` 通过 TypeScript 编译和 Vite 打包。
- Web 助手 54 项测试通过。测试以 `tsx` 读取 TypeScript，服务端渲染测试使用临时加载器忽略 CSS，真实样式由浏览器回归验证。
- 中心的 `assistant-conversation.test.ts` 与 `assistant.test.ts` 共 32 项测试通过，覆盖归档内容读回、会话摘要和旧分类接口兼容性。
- `git diff --check` 通过。


## 0.1.59 构建与生产发布

- 功能及版本同步经 [PR #350](https://github.com/workhold/lightmoni/pull/350) 和 [PR #351](https://github.com/workhold/lightmoni/pull/351) 合入主干。统一版本的 46 项检查通过。
- [发布 v0.1.59](https://github.com/workhold/lightmoni/releases/tag/v0.1.59) 来自合入修订 `10f8fcfcf92dca5b3014894c6a5206bf728d1b22`。时间标签 `docker.heyphp.com/lightmoni/lightmoni:v0.1.59-20261205-043631-amd64` 和版本标签 `v0.1.59` 在 registry 回读得到同一摘要 `sha256:fa106f6271c73d5b0416b0c55a0a0c8d1cc884c9c0bae1e04f2ba852371f51ec`。
- Debian 索引下载停滞后，使用上一版已验证的运行时系统层。中心、Web、Agent 和 SDK 均从本次合入源码重建。
- 隔离镜像通过中心与 MCP 版本、双架构 Agent 和四种 SDK 的校验。使用真实中心数据接口和浏览器验证了旧分类会话、更新时间排序、标题筛选、归档和窄屏入口。
- 部署前的 SQLite 快照通过六个关键表的完整性检查。ClickHouse 原生备份包含 43 张表，通过归档目录及 SHA-256 验证。部署目录的配置和中心主密钥随快照受保护备份。
- 生产在 2026-12-05 12:49:49（北京时间）就绪。中心运行版本和镜像修订匹配，核对了原数据卷、同一 ClickHouse 容器及其健康状态。
- 实际发布镜像内的前端通过 203 条会话翻页、桌面、移动端和紧凑版回归。公网回读四个页面的前端入口和助手 JavaScript，摘要与隔离镜像一致。认证拦截和四种 SDK 的 SHA-256 检查通过。
