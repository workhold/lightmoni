# 助手 SSH 主机诊断任务

## 准备

- [X] T001 完成规格验证、设计及行为契约，见 `specs/242-assistant-ssh-diagnostics/checklists/requirements.md` 和 `specs/242-assistant-ssh-diagnostics/contracts/assistant-host-operations.md`。

## 主机通道

- [X] T002 复用既有 SSH 租约和凭据保管，加入诊断的主机通道持有与取消联动，见 `runtime/src/server/managed-machines.ts` 和 `runtime/src/server/machine-busy-lane.ts`。

## US1 · SSH 诊断

- [X] T003 [US1] 增加固定命令、结构化解析及超时约束，见 `runtime/src/server/machine-ssh-diagnostics.ts` 和 `runtime/src/server/managed-machines.ts`。
- [X] T004 [US1] 注册管理专用 SSH 诊断工具、模型指引与双语工具标签，见 `runtime/src/assistant/tools.ts`、`runtime/src/assistant/types.ts` 和 `web/src/features/assistant/AssistantPage.tsx`。
- [X] T005 [US1] 验证真实回环 SSH、身份校验、异常输出、取消和弱授权，见 `runtime/test/assistant-host-ssh.test.ts`。

## US2 · 维护处理

- [X] T006 [US2] 读取原维护围栏并按真实记录刷新会话标记，见 `runtime/src/server/machine-agent-runtime-guard.ts`、`runtime/src/server/managed-machines.ts` 和 `runtime/src/assistant/index.ts`。
- [X] T007 [US2] 让助手找到阻塞升级的原维护记录，在对话审阅、取消或核对，见 `runtime/src/assistant/tools.ts`、`runtime/src/assistant/agent-updates.ts`、`runtime/src/assistant/types.ts` 和 `web/src/features/assistant/NativeApproval.tsx`。
- [X] T008 [US2] 验证维护围栏、原生接口与对话卡片，见 `runtime/test/assistant-host-ssh.test.ts`、`runtime/test/machine-agent-runtime.test.ts` 和 `web/src/features/assistant/verify-conversation-ui.mjs`。

## 交付

- [X] T009 更新架构基线，运行类型、版本及回归检查并写入 `specs/242-assistant-ssh-diagnostics/validation.md` 和 `docs/system-design.md`。

US1 使用本地 SSH 回环验证，US2 使用账本原记录和浏览器夹具验证。两项交付均通过之后完成验收。只读命令脚本和账本投影可分别验证。卡片验收依赖工具引用和原生接口兼容。

## US3 · 通用 SSH 运维

- [X] T010 [US3] 扩展固定 SSH 连接器以记录脚本送达和数值退出，复用主机通道与账户凭据快照，见 `runtime/src/server/machine-ssh.ts`、`runtime/src/server/managed-machines.ts`。
- [X] T011 [US3] 实现会话绑定的命令提案、审批状态、异步执行和加密输出，见 `runtime/src/assistant/ssh-commands.ts`、`runtime/src/assistant/index.ts`、`runtime/src/assistant/types.ts`。
- [X] T012 [US3] 支持对话命令预览、审批、状态回读及输出摘录，见 `web/src/features/assistant/SSHCommandProgress.tsx` 和 `web/src/features/assistant/AssistantPage.tsx`。
- [X] T013 [US3] 验证回环 SSH 执行、审批、轮换、中断和浏览器卡片，见 `runtime/test/assistant-host-ssh.test.ts` 与 `web/src/features/assistant/verify-conversation-ui.mjs`。
- [X] T014 复验通用命令、类型和版本检查并记录至 `specs/242-assistant-ssh-diagnostics/validation.md`。

US3 使用回环 SSH 和真实管理员会话独立验证。先完成 T010，再接入账本和卡片，随后运行浏览器与运行时验收。

## US4 · 批次审批

- [X] T015 [US4] 更新规格、技术计划、架构和 HTTP 契约。
- [X] T016 [US4] 中心结轮归集 SSH 提案，持久化批次和修订，复用逐条命令的审批及回执。
- [X] T017 [US4] 归集同轮散落的 Agent 升级草稿，接入原滚动批次和统一确认。
- [X] T018 [US4] 在普通与紧凑会话呈现批次审阅，保留单项历史回读及清晰的阻塞状态。
- [X] T019 [US4] 验证五台升级、双 SSH 命令、重复确认、失效及失败中止，记录端到端与回归结果。
