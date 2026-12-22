# 本地验收记录

使用 Node 24.15.0、Chrome、隔离 SQLite 和 ClickHouse 26.8。初始工作区包含 PR #357 的 ac50f3b3，本次独立分支基于 origin/main 853800d4，不带入该 PR 的代理规则。架构影响见 [系统设计 §131.3](../../docs/system-design.md#1313-静态资源升级)。

## 冷启动

新浏览器上下文直达 /overview，完成登录后等待 3.5 秒，合计 Resource Timing 中 /assets/ 的 encodedBodySize。只统计资源正文，排除头部、HTML、API 与浏览器缓存复用。时间和流量随使用路径变化。

| 构建 | 登录页字节 | 至概览累计字节 | 至概览资源数 |
| --- | ---: | ---: | ---: |
| 初始工作区 | 2,684,649 | 10,009,901 | 87 |
| 同一工作区优化后 | 337,882 | 337,882 | 21 |
| 独立分支复验 | 337,901 | 337,901 | 21 |

概览累计传输减少约 96.6%。独立分支解压后为 1,076,518 字节。232 个压缩副本逐一解压与原文件比较，内容一致，增加构建存储 6,481,337 字节。Vite 仍提示部分按需模块超过 500 kB 和第三方组件的模块指令警告。首次打开编辑器等页面时仍需下载相应模块。

## 功能与回归

- 巡检期间根目录 npm test 通过 runtime 1,981 项、ai-runtime 92 项、TypeScript SDK 28 项，零失败，35 项环境条件跳过。Go SDK、Python/Ruby/Rust 与容器 Java/.NET/PHP 共 72 个协议场景通过，另用本机 Go 补跑 9 个 OTLP 测试。
- 另跑隔离 Linux 执行器、降权任务、备份与恢复共 24 项。Docker 实际验证库存、启停、更新、指定镜像清理、外部 Compose 接管与部署后数据保留。上述补测与根测试存在交集，不累计计数。
- 独立分支运行 npm run version:check（46 项）、npm run build、npm run typecheck、git diff --check，均通过。静态缓存、Agent、凭据、平台集群和镜像来源专项 129 项通过。Web 目录执行 TSX 与空 CSS 加载器的单元测试 196 项通过。
- 独立分支在真实 ClickHouse 上通过 domains-live 的 6 项检查，覆盖 OTLP、日志、Trace、大盘、SQL 告警及本地 Webhook。使用隔离登记的监控模式身份，通过 agent-live 验证三批数据重启补传、重复确认、精确整数及日志与 Trace 关联。未在用户主机安装 Agent。
- 浏览器以 1440×900 和 390×844 巡检 20 个侧栏入口和一条真实 Trace 详情，页面有内容，未检测到未捕获异常、意外 HTTP 错误或整页横向溢出。助手配置使用本地模拟响应，实际 PDF Worker 按 JavaScript 类型加载并成功解析文本 PDF，未提交给外部模型。
- 在隔离中心配置运行时 LIGHTMONI_DOMAINS_URL、LIGHTMONI_DOMAINS_USER 和 LIGHTMONI_DOMAINS_PASSWORD，准备日志表后执行 node web/test/asset-loading.mjs。验证概览流量、节流偏好、键盘预取、备份切换到 SQL 和模拟模块 404 后导航恢复。instant-navigation、verify-host-lazy-assets 与 reliability-ui（5 项）覆盖悬停、缓存切换、懒加载与取消、重试请求 ID 和断线恢复。

## 范围

未覆盖真实第三方登录、商业模型、外部通知供应商、双容器证书同步、Linux Nginx/OpenResty 实机和 Linux 发布包验收。没有构建或发布平台镜像，没有操作生产服务。
