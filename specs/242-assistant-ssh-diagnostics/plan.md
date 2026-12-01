# 助手 SSH 主机运维实施计划

**分支** `codex/242-assistant-ssh-diagnostics` · **日期** 2026-12-01 · [规格](spec.md)

## 技术与架构

在中心 TypeScript 运行时增加固定 Linux SSH 诊断和原运行权限维护记录读取。使用现有 ssh2 执行通道、默认账户与凭据库、主机密钥和主机通道。SSH 观察最长 20 秒，诊断无须 Agent 在线。React 助手在原生审批卡片中访问现有运行权限维护接口。中心会话继续保存工具事件。

通用 SSH 复用中心连接器与主机通道，通过受保护的 SSH stdin 执行冻结的 POSIX shell 脚本，按退出信号保存回执。队列在中心本地持久化，原 Agent 无须参与。

架构变更涉及 AI 工具边界、SSH 读取与写入、凭据校验、通用命令账本及审批控制路径。在仓库 [系统设计](../../docs/system-design.md) 增补 SDD 242 章节。新增独立的 SSH 命令账本，数据库采用添加式结构变更。现有 Agent、SSH 信任策略和接口契约兼容。

## 宪章检查

- 中心查验活动管理员、主机、SSH 账户、凭据与主机密钥。诊断脚本由中心提供，远端回执只投影限定字段。
- 管理员在原生 Web 端点确认执行或取消。核对复用原记录及证据校验。模型读取和拟定通用命令，确认只有人类端点可用。
- 中心维护 20 秒 SSH 预算与原主机通道，传播取消。连接失效期间的观测被丢弃。
- 通过本地 SSH 回环、运行时测试和浏览器验证，记录可复现证据。

## 文件

- `runtime/src/server/managed-machines.ts` 和 `machine-ssh-diagnostics.ts` 负责授权、连接、固定采集和回执解析。
- `runtime/src/server/machine-agent-runtime-guard.ts` 为助手按原维护围栏读取索引。
- `runtime/src/assistant/ssh-commands.ts` 管理审批、执行账本、退出回执及输出访问。助手注册只读及提案工具。
- `web/src/features/assistant/` 使用现有审批样式展示命令和运行权限维护。命令卡片支持将用户编辑的输出片段填入当前草稿。
- [研究](research.md) · [数据模型](data-model.md) · [契约](contracts/assistant-host-operations.md) · [验收步骤](quickstart.md)
