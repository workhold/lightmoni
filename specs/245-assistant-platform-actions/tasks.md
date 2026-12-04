# 实现及验收任务

## 基础

- [X] T001 在 `runtime/src/assistant/platform-actions.ts` 实现类型化批次、审批及逐项回执。

## US1 · 主机与 Agent

- [X] T002 [US1] 在 `runtime/src/server/managed-machines.ts` 与原生 Docker 及卸载模块复用主机静态方法与 SSH 状态。
- [X] T003 [US1] 在 `runtime/src/assistant/types.ts` 与 `web/src/features/assistant` 辨明诊断、核对原记录和 SSH 运行。

## US2 · 配置

- [X] T004 [US2] 在 `runtime/src/server/service-deployments.ts`、`runtime/src/server/operation-schedules.ts` 和 `runtime/src/domains/dashboards.ts` 共享原生操作。
- [X] T005 [US2] 在 `runtime/src/assistant/index.ts` 和 `web/src/features/assistant` 接好提案审阅、确认和刷新。
- [X] T006 [US2] 在 `runtime/src/capabilities/index.ts` 及 `ai-runtime/src/runner.ts` 完善静默参数和工具结果语义。

## 验证及交付

- [X] T007 编写 `runtime/test/assistant-platform-actions.test.ts` 和对话浏览器验收，覆盖全路径、冲突、重复、访问约束及中断。
- [X] T008 发布统一版本，经 GitHub、Docker 固定标签及线上验收，结果记入 `specs/245-assistant-platform-actions/validation.md`。
