# SDD 247 验收证据

日期 2026-12-05

| 检查 | 结果 |
| --- | --- |
| 独立仓库 | 目录仓 [PR #1](https://github.com/workhold/lightmoni-appstore/pull/1) 的 GitHub 校验通过。签名文件与中心的内置快照逐字节一致。 |
| 代码与构建 | `npm run version:check` 通过 46 项统一版本检查，`npm run typecheck` 与 `npm run build` 通过。Compose 可展开 `LIGHTMONI_APPSTORE_ONLINE=0`。 |
| 运行时相关用例 | 121 项通过，覆盖中心读取内置目录、保留既有模板、签名目录导入、重启恢复、重复请求合并、旧修订与无效签名拒绝、已发布历史保护、旧升级预览失效、升级确认与任务证据。 |
| 运行时全量 | `npm --prefix runtime test` 共 2,007 项，1,972 项通过，35 项按测试配置跳过。 |
| 浏览器 | Chromium 中英文、亮暗主题、390 px 与 1440 px 通过。验证内置 36 款应用、断网检查按钮状态、无效导入反馈及既有安装表单。单独验证升级提示、镜像预览、用户确认和安装记录。 |
| 离线 Linux 运行时 | linux/arm64 容器以 UID 10001、`--network none` 读取中心构建产物中的签名包。返回目录修订 1、36 个应用，Uptime Kuma 当前版本 2.5.13。 |
| 首个独立应用 | 2.5.12 与 2.5.13 的 OCI 镜像索引都含 Linux amd64 和 arm64。验收安装旧版本后，中心提示升级到 2.5.13。 |

浏览器安装和升级验收使用真实 HTTP 和 SQLite 的一次性测试环境，Agent 任务验证以测试执行回执为准。目录仓首个线上签名制品由合入 main 后的发行作业生成。
