# 浏览与监控接口契约

- 管理员 `POST /api/v1/ops/private-registry/images/browse` 接受 `cluster_id`、可选 `repository`、`after` 和布尔型 `refresh`。响应包含可空 `snapshot`、可空 `run` 和 `error`。快照返回原浏览结果、读取完成时间和过期状态。新读沿用 `GET /api/v1/ops/runs/:id` 及签名回执。历史快照不能为清理提供授权，清理和旧 `images/query` 接口保留。
- `GET /api/v1/ops/resources/:id/telemetry` 可按 `section=load|logs|web|sdk` 查询。省略参数时继续返回原结果。分区响应将标准行放在 `results.*.rows`，保留有关时间窗口的帧元数据。错误或空表仅影响当前分区。部署、集群、容器、主机和时间范围采用原作用域。
- 受管采集继续通过同一签名目标查询、批次接收及心跳协议。日志失败保留未确认游标，下一周期重试；只有有效读取更新最后成功时间。
