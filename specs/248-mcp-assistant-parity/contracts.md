# MCP 与审阅契约

`lightmoni_platform_plan` 接收 `reason`、`idempotency_key`、`changes`。每项由类型化 `action` 和 `args` 组成，最多 12 项。同一授权的同一键和请求重放返回原计划，键相同且内容不同返回 `idempotency_conflict`。模型响应只包含 ID、状态、到期时间、动作名称、安全回执及审阅链接。`lightmoni_platform_plans_get` 接收 `plan_id`，重新检查原 grant 和每项动作权限。

浏览器从 `/mcp-access/plans/<plan_id>` 打开审阅。对应的 `/api/v1/mcp-access/platform-plans/<plan_id>` 及其 `/apply`、`/cancel` 只接受同一管理员的 Web 会话。批准需要 `confirm: true`、`expected_revision` 与客户端 `request_id`。服务端执行前再次验证授权、计划与资源修订。状态使用原领域回执，尚未开始、已派发、失败和未知各自保留。

领域授权取 `platform.propose` 与动作所需权限的交集。涉及本地大盘、服务和运维计划的操作需要明确的安装级授权。主机动作只接受已登记且在 grant 范围内的主机。个人令牌和 OAuth 共用上述契约。Agent 更新、卸载与批量动作准备原生计划，回执状态为 `awaiting_native_approval` 并提供原记录链接。原生审批和派发继续核验同一授权。普通会话能力与会话内展示保持兼容。

`lightmoni_service_preflight_start` 排队或返回当前固定预检。`lightmoni_service_preflight_get` 读取当前或指定 ID 的观测结果。只有最新并明确就绪的观测可作为已准备的部署证据。上传的制品通过原生大小、摘要、清单与发行校验。部署提案和执行复用既有 `lightmoni_deployments_plan`、`lightmoni_deployments_get` 与原生审批。

## 侧栏导航

「监控分析」依次显示「系统监控」「监控大盘」「日志探索」「告警中心」。管理员与成员均可通过 `/system/monitoring` 打开系统监控。

## 编辑器内 SQL 帮写

已登录的浏览器通过 `POST /api/v1/assistant/sql-draft` 发送 `editor`（`panel`、`variable` 或 `logs`）、`instruction`、当前 `sql` 和可选的 `parameter_names`。日志模式必填目录的 `table_id`。中心只发送参数名称，模型的日志表上下文从该 ID 读取。

成功返回 `{sql}`，内容须通过中心的单语句只读校验。日志草稿只能引用当前日志表。模型未启用、当前表不可用、请求过大或并发名额已满时返回可处理的错误。浏览器关闭弹窗即取消在途请求。仅手动应用草稿会改动编辑器，执行和保存沿用原流程。
