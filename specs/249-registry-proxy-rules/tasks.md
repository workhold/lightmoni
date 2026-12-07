# Docker 仓库有序代理规则任务

## 一、准备

- [x] T001 从 `origin/main` 建立功能分支，核对 `.specify/feature.json` 与 `specs/249-registry-proxy-rules/checklists/requirements.md`。

## 二、基础

- [x] T002 在 `runtime/src/operations/image-sources.ts` 提取代理地址和镜像来源解析，保留 v1 精确规则校验并支持 v2 容量。

## 三、US1 全局默认与单来源例外

- [x] T003 [US1] 在 `runtime/test/platform-image-sources.test.ts` 验证精确镜像路径和 v1/v2 载荷容量。
- [x] T004 [US1] 在 `runtime/src/ops/image-sources.ts` 校验并持久化有序规则，解析代理与直连，编译并重验作业使用的精确规则。
- [x] T005 [US1] 在 `runtime/src/ops/store.ts` 和 `runtime/src/agent/operations.ts` 协商 v1/v2 能力。在 `runtime/test/platform-clusters.test.ts` 验证 SQLite、API、部署载荷、首条命中顺序与领取重验。

## 四、US2 批量设置与排序

- [x] T006 [US2] 在 `web/src/app/ops/ImageSourcesPanel.tsx` 和 `web/src/app/operations.css` 提供范围、批量输入、直连动作、排序与保存反馈。
- [x] T007 [US2] 在 `web/src/app/verify-image-management-ui.mjs` 验证旧规则载入、批量设置、保存重载、调整顺序和修订冲突。

## 五、验证与交付

- [x] T008 更新 `docs/system-design.md` 的持久化、路由优先级和执行协议，并在 `specs/249-registry-proxy-rules/validation.md` 记录验收与兼容结果。

T002 为中心路由与能力检查的基础。US1 可通过管理 API 独立验收，US2 在 API 可用后覆盖完整网页操作。浏览器用例与中心测试可各自运行。
