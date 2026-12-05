# 系统自动上报表

以下是 LightMoni 系统自监控和应用自动采集的公开查询表。已接入的业务表、字段和服务可在「数据管理」查看，也可通过 MCP 的 `lightmoni_telemetry_catalog` 和 `lightmoni_telemetry_describe` 读取实际目录。

| 查询表 | 来源与内容 | 常用字段和聚合 |
| --- | --- | --- |
| `lightmoni_log` | 上报中心、执行节点和 SDK 运行日志。系统审计也写入此表，包括任务、运维、授权、告警及助手事件。 | 按 `event_time`、`component`、`service`、`agent_id`、`severity` 筛选。正文在 `body`，额外信息在 `attributes`。 |
| `lightmoni_metric_gauge` | 上报中心进程状态、执行节点心跳与队列、SDK 心跳与缓冲状态。 | 按 `component`、`name`、`instance_id` 或 `agent_id` 分组。数值用 `value_float`，按问题选最新值、平均值或峰值。 |
| `lightmoni_metric_sum` | 中心的上报请求、首次持久化批次的接收记录数及字节数，例如 `lightmoni.center.ingest_requests`。 | 按 `name`、`attributes['signal']` 和 `attributes['status']` 筛选。对 Delta 数据按时间桶求 `sum(value_float)`，QPS 除以桶宽秒数。 |
| `lightmoni_metric_histogram` | 中心上报接口耗时分布，例如 `lightmoni.center.ingest_duration`，单位为毫秒。 | `count`、`sum`、`bucket_values`、`bucket_counts` 保存分布。跨桶或实例的加权平均使用 `sum(sum)/nullIf(sum(count),0)`。 |
| `log_lightmoni_application` | 平台管理的应用、容器和网站自动采集日志。 | 按 `event_time`、`service`、`severity` 及 `attributes` 中的应用、容器、网站或部署标识过滤。 |
| `metric_lightmoni_application_gauge` | 平台管理的应用和容器自动采集负载，例如内存、CPU、网络和磁盘。 | 查 `name`、`value_float` 和 `attributes` 中的部署或容器标识。网络和磁盘累计值以相邻有效采样的差计算速率，跳过计数重置。 |

系统自监控使用逻辑表 `lightmoni`。`component` 常用值为 `center`、`agent`、`sdk`。系统审计还使用 `operations`、`tasks`、`auth`、`alerts` 和 `assistant`。应用自动采集使用逻辑表 `lightmoni_application`。表可用性取决于已启用的采集和已接收的数据。

大盘 SQL 使用公开表名和 `$__timeFilter(event_time)`。以下查询按分钟统计中心上报 QPS。`attributes['status']` 可用于拆分 HTTP 状态。

```sql
SELECT
  toStartOfMinute(event_time) AS time,
  sum(value_float) / 60 AS value
FROM lightmoni_metric_sum
WHERE $__timeFilter(event_time)
  AND component = 'center'
  AND name = 'lightmoni.center.ingest_requests'
  AND temporality = 'DELTA'
GROUP BY time
ORDER BY time
```

「系统监控 · 上报中心 / 执行节点 / SDK」内置大盘也使用上述自监控表。业务应用通过 SDK 上报的自定义遥测可在目录按实际表名查找。
