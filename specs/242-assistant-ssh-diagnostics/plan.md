# 助手 SSH 主机诊断实施计划

**分支** `codex/242-assistant-ssh-diagnostics` · **日期** 2026-12-01 · [规格](spec.md)

## 技术与架构

在中心 TypeScript 运行时增加固定 Linux SSH 诊断和原运行权限维护记录读取。使用现有 ssh2 执行通道、默认账户与凭据库、主机密钥和主机通道。SSH 观察最长 20 秒，诊断无须 Agent 在线。React 助手在原生审批卡片中访问现有运行权限维护接口。中心会话继续保存工具事件。

架构变更涉及 AI 工具边界、SSH 读取及审批控制路径。在仓库 [系统设计](../../docs/system-design.md) 增补 SDD 242 章节。当前数据库、Agent 行为、SSH 信任策略和原生接口契约兼容，现有记录无需迁移。

## 宪章检查

- 中心查验活动管理员、主机、SSH 账户、凭据与主机密钥。诊断脚本由中心提供，远端回执只投影限定字段。
- 管理员在原生 Web 端点确认执行或取消。核对复用原记录及证据校验。模型只能读。
- 中心维护 20 秒 SSH 预算与原主机通道，传播取消。连接失效期间的观测被丢弃。
- 通过本地 SSH 回环、运行时测试和浏览器验证，记录可复现证据。

## 文件

- `runtime/src/server/managed-machines.ts` 和 `machine-ssh-diagnostics.ts` 负责授权、连接、固定采集和回执解析。
- `runtime/src/server/machine-agent-runtime-guard.ts` 为助手按原维护围栏读取索引。
- `runtime/src/assistant/` 注册工具、指引和历史记录回读。
- `web/src/features/assistant/` 复用原生审批卡片，显示运行权限维护的相应操作。
- [研究](research.md) · [数据模型](data-model.md) · [契约](contracts/assistant-host-operations.md) · [验收步骤](quickstart.md)
