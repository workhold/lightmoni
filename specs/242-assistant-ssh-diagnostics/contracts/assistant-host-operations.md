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

## 通用 SSH 命令

`propose_ssh_command` 接受 `machine_id`、`script`、`reason`，可选 `credential_id`、`run_as` 和 `timeout_seconds`。脚本上限 16 KiB，执行模式为登录账户或 root。超时默认 120 秒，上限 900 秒。默认选用已登记账户的可复用凭据，主机指纹须已记录。返回命令 ID 和会话 ID 作为后续核对依据。

`get_ssh_command` 接受同一会话的 `id`。返回原状态、目标、时间和数值退出码。完整脚本及输出由管理员查看。

在 `/api/v1/assistant/sessions/:id/ssh-commands/:commandId` 下，真实管理员会话可访问原计划，提交 `POST .../apply` 与 `confirm: true`、`expected_revision`、`request_id` 批准运行。中心保留申请时的精确主机、SSH 账户、凭据版本和脚本。重复申请同一次执行只读取原记录。用户通过 `POST .../cancel` 取消待审计划或中断连接。执行从审批请求独立，单主机互斥。脚本作为标准输入经 SSH 送达，退出成功/失败需有数值退出状态。

使用 `GET .../output` 在 24 小时内读取输出。标准输出和标准错误分别有 16 KiB 采集限额，中心过滤常见密钥格式。响应禁止缓存。命令卡片可将用户编辑的输出片段填入原对话草稿。发送由用户控制。
## 同一轮的批次审批

- 完成轮次时，`turn.completed` 可含 `ssh_batch: { id, command_ids }` 和 `agent_rollout: { id, update_ids }`。这些字段由中心根据该轮保存的提案生成，日志和远端内容无法授权。
- `GET /api/v1/assistant/sessions/:id/ssh-command-batches/:batchId` 返回批次状态、修订和原命令审阅视图。管理者可通过原命令接口读取输出。所有读写需要原会话所有者的有效管理员 Cookie。响应不缓存。
- 批次 `POST .../apply` 需要与配置匹配的来源，以及 `{ confirm: true, expected_revision, request_id }`。整组通过校验后受理，重复同一请求返回同一记录。批次中的单命令不能单独应用或取消。批次 `POST .../cancel` 只取消尚未开始的命令。
- 命令批次状态为 `awaiting_approval`、`running`、`succeeded`、`failed`、`unknown` 或 `cancelled`。命令失败、权限变化或未知时结束后续派发。重启后不会重放批次。
- 中心创建升级批次时复用原升级 ID 和原生 `/api/v1/agent-rollouts/:rolloutId`。`group_agent_upgrades` 仅对用户指明的原计划生成批次。助手创建的批次通过带来源校验的真实管理员 Cookie 提交 `{confirm: true, expected_revision}`。已审批的连续批次校验原审核时刻、当前主机现场及逐机的快照。恢复需要重新明确审阅批次。单项仍可核对原结果。
