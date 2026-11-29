# 浏览与监控接口契约

- 管理员 `POST /api/v1/ops/private-registry/images/browse` 接受 `cluster_id`、可选 `repository`、`after` 和布尔型 `refresh`。响应包含可空 `snapshot`、可空 `run` 和 `error`。快照返回原浏览结果、读取完成时间和过期状态。新读沿用 `GET /api/v1/ops/runs/:id` 及签名回执。清理依据自己的实时引用核验与确认，旧 `images/query` 同时保留。
- `GET /api/v1/ops/resources/:id/telemetry` 可按 `section=load|logs|web|sdk` 查询。省略参数时继续返回原结果。分区响应将标准行放在 `results.*.rows`，保留有关时间窗口的帧元数据。错误或空表仅影响当前分区。部署、集群、容器、主机和时间范围采用原作用域。
- 受管采集继续通过同一签名目标查询、批次接收及心跳协议。日志失败保留未确认游标，下一周期重试；只有有效读取更新最后成功时间。
- 管理员 `GET /api/v1/ops/private-registry?view=images` 可读首个部署的 `catalog_snapshot`。字段与浏览接口快照一致，按相同的签名和清理条件筛选。该读取不会创建作业。仓库摘要包括已登记部署的集群名、集群修订和主机名。
- `GET /api/v1/assistant/sessions` 按 `archived`、`offset` 与当前用户读取历史摘要，维持排序、分页和响应字段。状态由当前运行状态、最后一轮事件及实际审批状态派生。会话详情沿用现有详情接口返回完整消息和事件。
- 镜像读取后台调和使用已验证的原回执完成在途平台记录。快照 `observed_at` 采用原完成时间，后续定期刷新和清理围栏沿用各自的规则。
- 运维总览和作业列表保留原作用域、最近 100 条及排序规则。中心签名执行器按原策略判断已排队、执行中和待核对的作业。
