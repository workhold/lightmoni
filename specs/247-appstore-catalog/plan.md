# 应用商店目录实施计划

分支 `codex/247-appstore-catalog` · 2026-12-05 · [规格](spec.md)

## 摘要

中心装载镜像内的签名目录，选择经过核验的持久化目录。启动后的后台任务访问 Workhold GitHub Release 制品。管理员通过商店立即检查或导入该制品。目录以事务原子替换，从已发布候选产生升级提示。

## 技术与存储

Node.js、TypeScript、现有 Zod 与 SQLite。站点使用 React 和现有 Ant Design 组件。目录仓采用 Node.js、JSON Schema 和 GitHub Actions。Ed25519 公钥随中心部署。发布密钥由目录仓发布作业的受保护凭据提供。

## 设计边界

- 内置镜像 `runtime/appstore` 与缓存使用同一签名和模式校验。现有中心目录供专用配方和底层仅读取调用使用。
- 中心运行时生成声明式 Compose。普通目录仅声明镜像、参数、命名端口和由 Compose 隔离的数据卷。已有特殊逻辑在中心执行。
- 独立仓库提交声明和不覆盖的目录修订。相同应用版本的镜像和受支持升级路径保持固定，发布先进入 CI 校验。
- 复用运维管理员鉴权、应用配置修订、Agent 能力判断与部署收据。目录换版只改变候选版本。
- 配置中的联网检查可关闭。失败返回固定状态码并保留当前目录。服务退出中止网络请求。

## 宪章检查

认证和部署授权继续归中心。签名、目录真实性与上线动作分开，管理员确认才能部署。缓存写入有界且原子。保留既有 SQLite、应用及 API 数据。架构边界记录于 `docs/system-design.md` 新章节。

## 源码布局

- `runtime/src/ops/appstore*.ts` 校验、持久缓存与刷新
- `runtime/src/ops/catalog.ts` 目录和版本配方查找
- `runtime/src/ops/application-upgrades.ts` 候选版本和升级路径
- `web/src/app/ops/` 目录状态与升级反馈
- `runtime/appstore/` 启动快照与验证公钥
- `workhold/lightmoni-appstore` 目录声明、验证脚本和独立发行工作流

详见 [研究](research.md)、[数据模型](data-model.md)、[契约](contracts/appstore.md) 和 [验收步骤](quickstart.md)。
