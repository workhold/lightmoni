# Docker 仓库有序代理规则实施计划

## 技术上下文

- 中心与 Agent 使用 TypeScript，共用镜像引用校验与部署镜像准备器。
- 全局策略继续存在 SQLite `ops_image_sources` 单例。API 复用管理员权限和修订版本比较后保存。
- 网页沿用「镜像与仓库」标签中的 React 与 Ant Design 表单，复用现有规则上移和下移模式。
- Agent 现有精确规则协议最多支持 20 个来源，平台 Compose 可使用最多 50 个服务。

## 宪章检查

管理员 API 持有配置写权限。中心按作业镜像来源编译策略并使用现有加密载荷及领取校验。Agent 保留现有凭据授权和镜像核验路径。现有配置可原样载入。配置、兼容策略和验收按本规格执行。

## 设计与架构影响

适用。扩展全局规则的存储形状和管理契约，中心在派发前按序解析各镜像的有效路由，并为大型 Compose 增加带执行能力约束的精确规则载荷 v2。更新 `docs/system-design.md` §75.3–75.4。凭据仍走已授权的执行器通道。

1. `runtime/src/operations/image-sources.ts` 复用精确仓库、代理地址和镜像引用解析，增加 v2 容量及 capability 编号。
2. `runtime/src/ops/image-sources.ts` 验证有序全局配置，按当前部署所涉及的仓库编译唯一、精确命中的代理规则，并在领取时重验规则及修订版本。
3. `runtime/src/ops/store.ts` 和 `runtime/src/agent/operations.ts` 为载荷版本协商执行能力。最多 20 个有效代理来源继续派发 v1，21–50 个使用 v2。仅直连时走既有原来源流程。
4. `web/src/app/ops/ImageSourcesPanel.tsx` 支持三种范围选择、粘贴多个仓库、直连或代理、上下移动和修订冲突恢复。根据当前选择显示相关字段。
5. 在现有平台运行测试与镜像管理浏览器验收中验证完整配置、调度、执行与前端持久化路径。

见 [研究](research.md)、[数据模型](data-model.md)、[契约](contracts/image-sources.md) 与 [验收步骤](quickstart.md)。
