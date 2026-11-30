# 助手主机工具与运行权限维护

## 模型工具

| 工具 | 入参 | 结果 |
| --- | --- | --- |
| `diagnose_managed_machine_ssh` | `machine_id` | `machine_id`、`transport=ssh`、`observed_at`、`platform`、已支持平台的磁盘/内存/负载指标及三项 systemd 状态 |
| `get_agent_runtime_maintenance` | `machine_id`，可选 `plan_id` | `requested_machine_id`、`maintenance` 原记录引用或空值 |

两项工具均检查当前管理员身份并拒绝额外输入。主机 ID 解析为中心现有登记。诊断读取绑定到默认账户的可复用凭据。SSH 连接、中断、密钥不匹配、主机占用或无效回执返回可辨识的错误。缺失指标和不兼容平台有明确结果。原始标准输出、标准错误及秘密不进入模型结果。

未提供 `plan_id` 时，按现行维护围栏查找记录。提供 ID 时，以该记录的原 `machine_id` 回读。工具输出只包含用于解释和定位记录的白名单字段。

## 对话卡片

卡片以原主机、Agent 及计划 ID 验证 `GET /api/v1/machines/:id/agent-runtime/plans/:planId` 响应。

- 有效的待审阅计划在用户确认后提交 `POST .../apply`，发送 `confirm: true`、审阅的 `expected_revision` 和 `request_id`。
- 尚未执行的计划在用户确认后提交 `POST .../cancel`，发送 `confirm: true`。过期保留取消操作。
- 结果未知时执行 `POST .../reconcile`，由管理员选择本机已登记且有效的核对凭据，原接口按 SSH 证据核对同一记录。
- 运行中或核验中只回读状态。重新打开会话从同一接口获取当前记录。工具层不提供上述 POST。
