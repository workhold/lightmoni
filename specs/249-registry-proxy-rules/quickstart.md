# 验证步骤

1. 在「镜像与仓库 → 凭据与来源代理」保存 Docker Hub 单来源代理、`quay.io` 与 `registry.k8s.io` 的批量直连规则，以及底部的全部来源代理。
2. 刷新页面，确认同一顺序和配置。用上移按钮把全局代理置于批量直连上方并保存，相关仓库应改走全局代理。将批量直连调回上方。
3. 检查中心为 Compose 与 OpenResty 作业冻结的精确代理路径，检查 Agent 使用符合规则的拉取参数。并发编辑应得到修订冲突，过时作业领取应得到策略已变更。
4. 在仓库根目录运行验收命令。

```sh
npm run typecheck
npm run build
(cd runtime && node --import tsx --test --test-concurrency=1 test/platform-image-sources.test.ts test/platform-clusters.test.ts test/registry-auth-cache.test.ts test/registry-auth.test.ts test/platform-registry-auth.test.ts test/managed-executor-jobs.test.ts)
node web/src/app/verify-image-management-ui.mjs
```
