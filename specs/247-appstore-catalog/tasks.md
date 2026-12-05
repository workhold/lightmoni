# 应用商店目录实施任务

## 第一阶段 · 基础

- [X] T001 创建独立目录仓并记录契约与中心设计 `docs/system-design.md`、`specs/247-appstore-catalog/contracts/appstore.md`
- [X] T002 定义目录模式、签名检查和受限配方编译 `runtime/src/ops/appstore-package.ts`、`runtime/src/ops/catalog.ts`

## 第二阶段 · 用户场景

- [X] T003 [US1] 将已签名目录和验证公钥带入成品 `runtime/appstore/`、`deploy/server/Dockerfile`
- [X] T004 [US2] 实现后台刷新、官方包导入与持久缓存 `runtime/src/ops/appstore.ts`、`runtime/src/ops/index.ts`
- [X] T005 [US2] 创建独立仓目录、发布验证和 GitHub Release 作业 `workhold/lightmoni-appstore` 的 `catalog.json`、`.github/workflows/catalog.yml`
- [X] T006 [US2] 提供目录修订、联网检查和本地导入 `web/src/app/ops/CatalogDrawer.tsx`
- [X] T007 [US3] 接入实际版本配方、升级预览、列表提示与确认 `runtime/src/ops/application-upgrades.ts`、`web/src/app/ops/ApplicationUpgradeDialog.tsx`

## 第三阶段 · 验收

- [X] T008 验证断网、重启、升级和拒绝路径，记录 `specs/247-appstore-catalog/evidence.md`
