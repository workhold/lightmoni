# 会话历史开发任务

## 基线

- [x] T001 核对 `runtime/src/assistant/index.ts` 和 `runtime/src/assistant/usage.ts` 的分页、排序和兼容契约。

## P1 查看和管理最近会话

- [x] T002 [US1] 更新 `web/src/features/assistant/verify-conversation-ui.mjs`，覆盖旧分类混合、按时间排列、标题搜索、翻页、续聊、改名、归档恢复和窄屏。
- [x] T003 [US1] 在 `web/src/features/assistant/AssistantPage.tsx` 复用会话历史分页和刷新逻辑，按中心返回顺序绘制会话。
- [x] T004 [US1] 从 `web/src/features/assistant/AssistantPage.tsx` 与 `web/src/features/assistant/WorkbenchInspector.tsx` 移除分类交互，清理 `assistant.css` 和 `assistant-workspace.css` 中的相关样式。

## 验收

- [x] T005 执行相关检查，记录在 `specs/246-assistant-history-order/validation.md`。

T002、T003、T004 和 T005 按顺序执行。浏览器脚本的历史验收可独立于真实模型服务运行。

## 生产发布

- [x] T006 同步 `0.1.59` 的统一版本及 Compose 固定标签，运行版本检查。
- [x] T007 构建合入修订的镜像并通过隔离验收，发布并回读两个固定标签的摘要。
- [x] T008 验证生产备份、切换中心服务，核对生产健康及线上会话页面。
