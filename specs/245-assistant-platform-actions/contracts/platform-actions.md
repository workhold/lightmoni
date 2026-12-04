# 助手平台动作契约

- `get_host_operations` 接受 `machine_id`，返回结构化占用、SSH 账户和绑定元数据、Docker 及最近卸载记录。模型看不到连接秘密。
- `propose_platform_changes` 接受有序的 `changes` 和理由。支持 SSH 账户登记、切换默认账户或凭据、移除账户、关闭已登记 SSH 会话、Docker 安装及核对、服务登记、目标登记、发行登记、定时计划创建和更新以及大盘保存。规则和允许字段按操作固定。已存在目标由标识和当前修订约束。同一批次共用一个确认。
- `propose_agent_uninstall` 通过原生 SSH 检查生成卸载记录。状态查询返回可供对话显示的原生记录。用户在卡片审阅后使用卸载 API 执行、取消或核对。
- `propose_service_silence` 接受服务、RFC3339 起止时间、时区及理由，使用既有告警提案和审批。
- `GET /api/v1/assistant/sessions/:id/platform-plans/:planId` 返回安全的计划预览和最新回执。子路径 `apply` 和 `cancel` 仅供同一真实管理员操作。确认携带 `confirm:true`、`expected_revision` 和 `request_id`。
- 工具结果的调用状态独立于领域结果状态。原生来源返回明确的待审阅、执行中、终态及核对入口。
