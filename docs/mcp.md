# MCP 接入指南

平台地址为 `https://<平台域名>/api/v1/mcp`。管理员登录后，从侧栏或右上角用户菜单进入 **MCP 接入**。外部 AI 可以查询遥测、准备发布部署、创建或修改大盘，并调用其他已获授权的领域工具。提案返回平台审阅入口，管理员确认后由原领域服务执行。

## 发布与大盘

已有客户端使用新流程时，需要签发带对应 scope 的个人令牌，或重新完成 OAuth 授权。

**发布部署** 授予 `platform.propose`、`deployments.read`、`deployments.propose`、`deployments.preflight` 和安装级主机范围。

1. 用 `lightmoni_services_list` 和 `lightmoni_services_get` 查找已登记的服务、目标及发行。缺少服务时用 `lightmoni_platform_plan` 提交 `service.create`，审批后从回执取得服务 ID。对该 ID 提交 `service.target.create` 和 `service.release.create`，两项可以一起审阅。部署目标需要已登记的 `machine_id`、systemd Unit 和发行目录。用 `hosts.read` 可查找主机 ID。
2. 打开已审批发行的「上传并校验制品」入口，上传 `lightmoni-release-v1.tar.gz`。回读服务详情，等发行状态为 `ready`。原生入口校验制品大小、SHA-256、发行和清单。
3. 调用 `lightmoni_service_preflight_start`。用 `lightmoni_service_preflight_get` 跟踪返回的预检 ID，要求 `status=completed`、`current=true` 和 `ready=true`。预检确认 Unit 或目录配置有误时，可提交 `service.target.repair`，带上失败预检 ID 和确认过的正确值。审批后用回执中的新预检 ID 核对。
4. 用 `lightmoni_deployments_plan` 提交服务、目标和发行 ID，返回 `data.proposal.review_url`。管理员审阅原生部署计划并确认后，用 `lightmoni_deployments_get` 和 `lightmoni_deployments_events` 跟踪实际运行结果。

**监控大盘** 授予 `platform.propose`、`dashboards.propose`、`dashboards.detail.read` 和安装级主机范围。发现表和验证查询分别使用 `telemetry.catalog.read` 和 `telemetry.query`，大盘列表和历史使用 `dashboards.read`。

1. 从 `lightmoni_telemetry_catalog` 和 `lightmoni_telemetry_describe` 查找真实表与字段。系统自动上报表可查阅 [系统自动上报表](system-telemetry.md)。
2. 用 `lightmoni_dashboards_draft` 规范化面板，或者直接向 `lightmoni_platform_plan` 提交 `dashboard.create`。修改时先用 `lightmoni_dashboards_get` 读取 `revision`，再提交 `dashboard.update`，附 `dashboard_id`、`revision` 和要修改的 `patch`。
3. 管理员打开 `data.proposal.review_url`，审阅并确认。用 `lightmoni_platform_plans_get` 回读批次及大盘 ID，再用 `lightmoni_dashboards_get` 核对保存的面板和修订。

以下是 `lightmoni_platform_plan` 的大盘参数示例。客户端为每次业务请求生成一个新的 `idempotency_key`，范围为 16–128 个字符。

```json
{
  "reason": "创建系统日志监控大盘",
  "idempotency_key": "dashboard-system-logs-001",
  "changes": [{
    "action": "dashboard.create",
    "args": {
      "title": "系统日志趋势",
      "panels": [{
        "title": "每分钟系统日志量",
        "type": "timeseries",
        "queries": [{
          "refId": "A",
          "sql": "SELECT toStartOfMinute(event_time) AS time, count() AS value FROM lightmoni_log WHERE $__timeFilter(event_time) GROUP BY time ORDER BY time"
        }]
      }]
    }
  }]
}
```

## 与内置助手的能力映射

| 内置助手工作流 | MCP 工具或操作 |
| --- | --- |
| 表结构、查询、日志与 Trace | `lightmoni_telemetry_catalog`、`lightmoni_telemetry_describe`、`lightmoni_telemetry_query`、`lightmoni_logs_search`、`lightmoni_traces_get` |
| 大盘草稿、目录、详情和版本 | `lightmoni_dashboards_draft/list/get/versions`。保存及更新使用 `dashboard.create`、`dashboard.update` |
| 服务登记、目标、预检、修复与发行 | `service.create`、`service.target.create`、`service.target.repair`、`service.release.create`。固定预检使用 `lightmoni_service_preflight_start/get`，修复回读使用 `lightmoni_service_target_repairs_get` |
| 部署提案、详情和时间线 | `lightmoni_deployments_plan/list/get/events` |
| 告警、静默、接手转交、通知重试及值班统计 | `lightmoni_alerts_plan` 与告警读工具。审批可打开返回的 `browser_review_url` |
| 任务查看、创建/编辑、派发、取消和重试 | `lightmoni_tasks_list/get/plan`、`lightmoni_executions_list/get`、提案与执行索引 |
| 运维资源、操作和定时计划 | `lightmoni_operations_*`。创建和更新定时计划使用 `schedule.create`、`schedule.update` |
| 主机信息、连接检查和 SSH 账户元数据 | `lightmoni_hosts_inventory`、`lightmoni_hosts_details_get`、`lightmoni_hosts_operations_get`、`lightmoni_hosts_installation_preflight`、`lightmoni_hosts_ssh_diagnose` |
| SSH 账户、终端占用和 Docker | `ssh_account.*`、`machine.close_ssh_session`、`docker.install`、`docker.verify`，使用已登记目标和原生回执 |
| Agent 首装、维护、卸载、批量或运行权限状态 | `lightmoni_agent_installations_plan/get`、`lightmoni_agent_releases_list`、`lightmoni_agent_updates_get`、`lightmoni_agents_rollouts_get`、`lightmoni_agents_uninstallations_get`、`lightmoni_agents_runtime_maintenance_get`。用 `agent.update.plan`、`agent.rollout.plan`、`agent.rollout.group`、`agent.uninstall.plan` 准备原生审批计划 |
| SDK 插桩扫描、提案与回执 | `lightmoni_code_instrumentation_scan/plan/get` |

表中不带 `lightmoni_` 前缀的操作通过 `lightmoni_platform_plan` 提交。客户端发现的动作按 scope 和主机授权筛选。平台计划支持同一授权下最多 12 项变更。使用原键重放计划，或用 `plan_id` 读取回执。`native_status=awaiting_native_approval` 表示 Agent 原生计划待审阅，请打开对应条目的 `receipt.review_url`。`submitted` 表示已派发，真实结果以原生状态和回执为准。

| 平台计划操作 | 除 `platform.propose` 外所需 scope |
| --- | --- |
| `dashboard.*` | `dashboards.propose`、`dashboards.detail.read`，安装级授权 |
| `service.*` | `deployments.propose`、`deployments.read`，安装级授权 |
| `schedule.*` | `operations.propose`、`operations.read`，安装级授权 |
| `ssh_account.*`、`machine.close_ssh_session`、`docker.*` | `hosts.operations.propose`、`hosts.operations.read`，具体已登记主机 |
| `agent.*` | `agents.maintain.propose`、`agents.read`，计划中所有已登记主机 |

固定 SSH 观测工具使用 `hosts.connectivity.probe`，主机运维详情使用 `hosts.operations.read`。出于现有执行边界，人工审批、凭据提交、制品上传、通用 SSH 脚本和中心 `code_task` 通过各自的 Web 或对话入口。

## 个人令牌

1. 创建个人令牌，选择需要的 scope、已登记主机或明确授权全部主机，并设置期限。
2. 复制本次显示的令牌，保存到客户端受保护凭据存储或启动环境的 `LIGHTMONI_MCP_TOKEN`。关闭弹窗后平台不再显示秘密。
3. Codex 使用以下命令，命令本身不包含秘密：

```sh
codex mcp add lightmoni --url 'https://<平台域名>/api/v1/mcp' --bearer-token-env-var LIGHTMONI_MCP_TOKEN
```

Claude Code 支持 HTTP MCP 时，可在客户端配置中使用环境引用：

```json
{
  "mcpServers": {
    "lightmoni": {
      "type": "http",
      "url": "https://<平台域名>/api/v1/mcp",
      "headers": { "Authorization": "Bearer ${LIGHTMONI_MCP_TOKEN}" }
    }
  }
}
```

令牌与 SDK 上报 Key、Agent control/data、SSH 和模型凭据分开。撤销、到期或账户权限变化立即影响新调用；撤销授权也阻止其尚未开始的主机任务。当前只向管理员开放首批能力，scope 不能提升账户角色。

## OAuth

在 MCP 接入页登记客户端名称及它实际使用的回调地址，复制 Client ID。支持预注册公共客户端的 AI 客户端可通过 OAuth 授权码 + PKCE S256 发起浏览器授权。用户登录平台，在同意页检查客户端、scope、主机范围和期限后明确允许。

发现地址：`/.well-known/oauth-protected-resource/api/v1/mcp`、`/.well-known/oauth-authorization-server`。授权、token 端点由元数据提供；调用方必须指定准确 MCP resource。回调仅支持 HTTPS 或带端口的回环 IP HTTP，精确检查 path/query；原生回环仅允许端口变化。平台返回 `iss`，不支持动态客户端注册或自动抓取客户端元数据。

支持预注册 OAuth 的 Codex 版本可配置如下；Client ID 和回调来自平台登记，回调端口须与本机监听设置一致。具体选项以 [Codex 官方 MCP 文档](https://developers.openai.com/codex/mcp) 和使用的客户端版本为准：

```toml
[mcp_servers.lightmoni]
url = "https://<平台域名>/api/v1/mcp"

[mcp_servers.lightmoni.oauth]
client_id = "<平台注册的 Client ID>"
callback_url = "http://127.0.0.1:1455/callback"
callback_port = 1455
```

选择 OAuth 时不要再同时设置 PAT。OAuth 授权可以在 MCP 接入页撤销；刷新凭据轮换，旧授权码或刷新凭据被重放会撤销对应 grant。短期 access token 到期只影响新 HTTP 请求，不取消已批准长任务。真实客户端验收范围见 SDD 047，不以自动化 HTTP 测试声称所有版本开箱即用。

2026-11-14，SDD 164 已在隔离环境用真实 Codex CLI `0.167.0-alpha.4.1`、PAT 和 MCP `2025-11-25` 验证真实日志读取、Host 越权拒绝、告警静默提案/审批/回读，以及任务派发/真实 helper 执行/结果回读与断连幂等重放。该记录不构成 Claude、真实 OAuth 或其他客户端版本兼容承诺；脱敏证据见 [SDD 164](../specs/164-ai-mcp-core-closure/validation.md)。

## 服务主体与固定只读自动化

管理员可在 Web 会话内通过 `POST /api/v1/mcp-access/service-accounts` 创建独立服务主体，通过 `GET /api/v1/mcp-access` 查看自己创建的安全元数据，通过 `DELETE /api/v1/mcp-access/service-accounts/<服务 ID>` 撤销。当前提供管理 API，未新增服务主体前端管理页面；这些端点不是 MCP 工具，服务凭据不能调用它们自我提权。

创建时必须明确 `capabilities`、`host_ids`、`expires_in_hours` 和 `max_invocations`。每项能力绑定工具名和 `version: 1`，可用 `input` 指定递归固定子集，例如：

```json
{
  "name": "inventory-reader",
  "capabilities": [
    { "name": "lightmoni_hosts_list", "version": 1, "input": { "limit": 20 } }
  ],
  "host_ids": ["<已登记主机 ID>"],
  "expires_in_hours": 24,
  "max_invocations": 1000
}
```

`host_ids: null` 表示管理员明确授权全部已登记主机，数组是封闭范围，省略该字段不会获得隐式全主机权限。规则中的对象字段和值必须匹配，数组和标量整体相等；未固定字段仍须通过工具 Schema、Scope、Host、目标和输出安全投影，不能传入 SQL、脚本或模板。

SDD 167 首版允许描述符标记为 `read + center_read`、风险 `R0/R1` 且同时向 MCP/HTTP 曝光的能力。SDD 171 仅追加 `lightmoni_tasks_plan@1` 的 `task.dispatch`、`run.cancel`、`run.retry`，且每条规则必须显式固定一种 `input.operation`；不能创建/修改任务或周期计划。其他领域提案、直接执行、远程探测、审批、凭据管理、任意 SQL/Shell 和通用持续写授权均不允许。服务策略不可编辑，需要变化时撤销并新建。

创建响应仅一次返回独立服务 Bearer，保存到受保护凭据存储后可用于相同 MCP 地址或普通 Capability HTTP。服务 ID 不是个人用户 ID，审计和限流均按服务主体隔离；Owner 必须持续保持有效管理员。撤销、到期、Owner 降权/停用、版本漂移、越界输入或 Host 都会失败关闭。

总调用预算在 Schema、Host 和限流检查后、领域执行前原子扣减。工具发现和拒绝请求不扣减；扣减后的失败、取消或中断不退款，预算耗尽返回 `detail_code=automation_budget_exhausted`。预算计数只是已接纳调用次数，不代表业务成功。

服务任务提案只保存 `awaiting_approval` 的原生提案，不代表已执行。业务 owner 是独立服务 ID，只有其 Owner 管理员可以通过原任务审阅地址读取并明确审批；其他管理员不能读取，服务自身不能自批。审批人、任务 `requested_by` 和审批审计 actor 均为人类 Owner。

提交时校验并扣减一次预算；Owner 审批、Agent/helper 领取及自动重试入队/领取时，使用提案加密保存的原始能力输入复验同一 capability/version、固定输入、稳定 grant、Owner、Scope 和 Host，不重复扣减预算。`capability_run_authorizations.proposal_id` 把执行关联到原提案，自动重试保留该关联。策略漂移、撤销、到期或 Owner 降权会阻止审批或尚未开始的执行；已运行任务仍按原生回执结束。`queued/running/unknown` 不是成功，`unknown` 不自动重试。

## 首批工具

告警模块启用时提供 54 个工具。默认任务通过任务目录读取，不另设模板目录。

| 工具 | scope | 行为 |
| --- | --- | --- |
| `lightmoni_hosts_list/get` | `hosts.read` | 已授权主机及观测到的 Agent 状态 |
| `lightmoni_hosts_inventory` / `lightmoni_hosts_details_get` | `hosts.read` | assistant-safe 详细主机目录/单主机详情，不含 Host Key 或秘密 |
| `lightmoni_tasks_list/get` | `tasks.read` | 平台默认与用户任务元数据，默认无源码/采集配置 |
| `lightmoni_tasks_get` 的 `include_source` | 还需 `tasks.source.read` | 显式读取脚本源码 |
| `lightmoni_tasks_plan` | `tasks.propose` | 自定义任务创建、任务修改、已有任务派发、执行取消和重试的审阅提案 |
| `lightmoni_proposals_get` | `tasks.read` | 提案状态；执行详情还需 `executions.read` |
| `lightmoni_domain_proposals_list/get` | `proposals.read` + 各领域 Scope/Host | 跨领域提案索引，读取 owner 可见的原生最新状态，不开放审批或执行 |
| `lightmoni_executions_list/get` | `executions.read` | 原生任务执行状态，省略源码、原始输出和租约 |
| `lightmoni_domain_executions_list/get` | `executions.read` + 各领域 Scope/Host | 跨领域执行索引，读取原生 Task Run、Deployment、Operation Run 和 Agent 生命周期真实状态 |
| `lightmoni_telemetry_catalog` | `telemetry.catalog.read` | 表结构目录，仅全主机范围授权，无数据行/SQL |
| `lightmoni_telemetry_describe` | `telemetry.catalog.read` | 按稳定 ID 或名称读取一个目录表，仅全主机范围授权，无数据行 |
| `lightmoni_telemetry_query` | `telemetry.query` | 经既有只读 Query 执行有界查询，仅全主机范围授权；显式时间范围、最多 1000 行并有字节截断 |
| `lightmoni_alerts_list` | `alerts.read` | 告警规则目录，仅全主机范围授权，无SQL/证据/修改 |
| `lightmoni_alert_rules_list` | `alerts.read` | 规则安全字段、筛选和分页，无 SQL |
| `lightmoni_alert_rules_get` | `alerts.detail.read` | 完整规则、SQL、revision、路由和时序 |
| `lightmoni_alert_silences_list/get` | `alerts.read` | 静默目标、调度、原因和版本 |
| `lightmoni_alert_groups_list` | `alerts.read` | 责任组 ID/名称/启用状态，无联系人或供应商秘密 |
| `lightmoni_alert_proposals_get` | `alerts.detail.read` | 当前用户自己的告警提案和真实回执，不能审批 |
| `lightmoni_logs_search` | `logs.read` | 共享日志检索、冻结会话和游标；模型响应有行/字节截断 |
| `lightmoni_traces_get` | `traces.read` | 指定 Trace、1 天范围和最多 8 个目录表，返回真实 Span 及 incomplete 状态 |
| `lightmoni_services_list/get` | `deployments.read` | 服务目录，或服务真实目标与 Release；管理员安装级读取 |
| `lightmoni_deployments_list/get` | `deployments.read` | 服务部署历史或单个原生部署状态，不把计划/排队当作成功 |
| `lightmoni_deployments_events` | `deployments.read` | 部署的安全 append-only 事件时间线 |
| `lightmoni_deployments_plan` | `deployments.propose` + `deployments.read` | 为现有服务目标/Release 创建审批计划；审批与 SSH 派发前复验稳定 grant |
| `lightmoni_operations_resources_list/get` | `operations.read` | 运维资源安全配置摘要，网站/Compose 正文省略 |
| `lightmoni_operations_runs_list/get` | `operations.read` | 原生运维 Run 元数据或有界详情，敏感日志省略 |
| `lightmoni_operations_schedules_list/get` | `operations.read` | 计划任务、授权/禁用原因和真实 fire/run 状态 |
| `lightmoni_operations_plan` | `operations.propose` + `operations.read` | 为既有运维资源的固定允许动作创建审批计划；审批与 privileged SSH 派发前复验稳定 grant |
| `lightmoni_agent_releases_list` | `agents.read` | 实际 Agent Release、架构、build 和 SHA256；安装级授权 |
| `lightmoni_agent_installations_get` | `agents.read` | 按部署 ID 读取安全安装计划/回执，并复验结果主机 |
| `lightmoni_agent_installations_plan` | `agents.maintain.propose` + `agents.read` | 基于 fresh 预检创建原生 Agent 首装计划；按 machine_id 复验主机授权，不运行 SSH 或直接安装 |
| `lightmoni_agent_updates_get` | `agents.read` | 按主机和维护 ID 读取升级/回退回执；unknown/rolled_back 不等于成功 |
| `lightmoni_dashboards_list` | `dashboards.read` | 自定义/系统大盘摘要、搜索和分页，无面板 SQL |
| `lightmoni_dashboards_get` | `dashboards.detail.read` | 完整大盘面板、变量和 SQL；安装级高敏读取 |
| `lightmoni_dashboards_versions` | `dashboards.read` | 大盘真实 revision 历史元数据 |
| `lightmoni_code_instrumentation_scan` | `code.workspace.read` | 明确配置的中心工作区只读 SDK/边界扫描，不执行项目代码 |
| `lightmoni_code_instrumentation_get` | `code.workspace.detail.read` | 既有插桩提案与安全应用回执，不返回 before 快照 |
| `lightmoni_code_instrumentation_plan` | `code.workspace.propose` + `code.workspace.detail.read` | 在中心受限工作区创建插桩提案；MCP 返回 Diff 摘要和原生审阅地址，不修改文件 |
| `lightmoni_alert_incidents_list/get` | `alerts.incidents.read` | 告警事件安全摘要，或真实事件与值班时间线 |
| `lightmoni_alert_deliveries_list` | `alerts.notifications.read` | 通知投递安全状态和关联，省略联系人、payload、供应商响应与原始错误 |
| `lightmoni_alert_response_statistics_get` | `alerts.statistics.read` | 原值班响应统计、接手率/时长和筛选；不修改记录 |
| `lightmoni_alerts_plan` | `alerts.propose` + `alerts.detail.read`；`incident.*` 还需 `alerts.incidents.read`；`delivery.retry` 还需 `alerts.notifications.read` | 告警规则/静默、事件值班及通知重试提案；包含受保护 review_url，不提供 Apply/审批工具 |

主机的 `name` 是用户配置的资产名称，`observed_hostname` 仅来自当前关联且未移除的 Agent；新 Agent 尚未上报时为空，不回退旧缓存。

有限主机授权读取任务或执行列表时必须指定 `host_id`。任务元数据不包含其他主机的目标集合。服务器会再次检查直接调用的权限，工具列表不构成授权。

工具描述包含输入 Schema 和完整 structuredContent 输出 Schema。`tools/list` 默认每页 50 项；客户端应跟随 `nextCursor`，游标绑定当前授权和目录，后续页会重新鉴权。工具 annotations 仅是行为提示，不授予权限。

调用错误保留兼容的 `error.code` 分类，并增加 `error.detail_code` 表达具体原因。例如同幂等键不同内容仍返回 `code=conflict`，同时返回 `detail_code=idempotency_conflict`；限流、并发、超时和输出校验分别使用稳定的 detail_code。会话鉴权的能力 HTTP 同样返回附加 code/detail_code。

## 操作闭环

先查询真实任务和目标，再调用 `lightmoni_tasks_plan`，提供 `operation`、准确 ID、原因和稳定的 `idempotency_key`。创建/修改使用 `task.create`/`task.update` 和 task 定义；派发使用 `task.dispatch`，取消/重试使用 `run.cancel`/`run.retry`。有限主机授权只允许显式静态 host_ids，不能通过 target_all 或标签扩大，修改前后目标都会复验。

返回 `data.proposal.review_url` 后到平台审阅。审批绑定当时任务、目标和状态；有变化需要重新生成。批准派发表示进入队列，使用返回的 run ID 或 `task:<run ID>` 查询实际结果。`queued`/`running`/`unknown` 不能报告成功，取消须以远端停止回执为准。断线后使用同一业务键和内容重试；修改内容需新键。同键不同内容冲突，不自动重新派发。

普通程序可在平台登录会话内使用 `GET /api/v1/capabilities` 和 `POST /api/v1/capabilities/<工具名>/invoke`，也可只使用现有 PAT/OAuth 或服务主体 Bearer、无需 Web Cookie，复用同一 Principal、Scope、Host 和审计策略。`GET /api/v1/openapi.json` 返回当前主体可见的 OpenAPI 3.1 文档，不需要模拟 MCP。无凭据请求失败关闭；Web 会话写调用继续校验 Origin。

运维提案使用 `lightmoni_operations_plan`，输入 `resource_id`、领域允许的 `operation`、结构化 `input`、原因和稳定幂等键。它只创建 `awaiting_approval` 的原生 Run，不直接执行；管理员仍在原页面审批。审批后的 `queued`、实际执行和 `unknown` 均通过 Run 查询，不能报告为成功。

Agent 首装先用 `lightmoni_hosts_installation_preflight` 取得成功且新鲜的 `check_id`。通过 `lightmoni_agent_installations_plan` 提供现有主机、预检 ID、固定版本和匹配架构。管理员在 `review_url` 对应主机页面审阅并确认。安装状态通过 `lightmoni_agent_installations_get` 跟踪。

SDK 插桩提案使用 `lightmoni_code_instrumentation_plan`，返回 Diff 摘要和受保护的 `review_url`。管理员通过该原生地址审阅完整 Diff，并在人类会话中调用原 Apply；MCP 不提供 Apply 或 code_task。提案和 Apply 接受不代表遥测已经验证，结果继续通过原计划读取。

告警事件接手使用 `lightmoni_alerts_plan` 的 `incident.ack` 和准确事件 ID，额外要求 `alerts.incidents.read`。预览中的 `acknowledged` 只是待审批结果；管理员通过返回的原生 `review_url` 确认后，原 `Alerts` 事务才会更新 owner 和状态。事件证据、联系人、payload 和供应商响应不进入提案结果。

告警事件接手使用 `incident.ack`，转交使用 `incident.transfer` 并提供目标 `user_id`，均额外要求 `alerts.incidents.read`。预览中的 `acknowledged` 或 `unclaimed` 只是待审批结果；管理员通过返回的原生 `review_url` 确认后，原 `Alerts` 事务才会更新真实状态。转交目标必须是当前责任组有效成员，转交后仍需对方接手。事件证据、联系人、payload 和供应商响应不进入提案结果。

告警事件接手使用 `incident.ack`，转交使用 `incident.transfer` 并提供目标 `user_id`，主动升级使用 `incident.escalate`，均额外要求 `alerts.incidents.read`。预览中的 `acknowledged` 或 `unclaimed` 只是待审批结果；管理员通过返回的原生 `review_url` 确认后，原 `Alerts` 事务才会更新真实状态。转交目标必须是当前责任组有效成员；升级按原 primary→backup、其他→fallback 规则变化。转交/升级后仍需对方接手，不代表通知已送达。事件证据、联系人、payload 和供应商响应不进入提案结果。

告警事件接手使用 `incident.ack`，转交使用 `incident.transfer` 并提供目标 `user_id`，主动升级使用 `incident.escalate`，续期使用 `incident.renew`，均额外要求 `alerts.incidents.read`。预览中的状态只是待审批结果；管理员通过返回的原生 `review_url` 确认后，原 `Alerts` 事务才会更新真实状态。转交目标必须是当前责任组有效成员；升级按原 primary→backup、其他→fallback 规则变化；只有当前 owner 可以续期，实际 handling_until 以原生回执为准。转交/升级后仍需对方接手，续期不代表事件已恢复或通知已送达。事件证据、联系人、payload 和供应商响应不进入提案结果。

通知重试使用 `delivery.retry` 和原 delivery ID，额外要求 `alerts.notifications.read`。只有 `failed/unknown/expired` 可创建；`unknown` 必须设置 `confirm_possible_duplicate=true`，明确接受可能重复发送。审批只把原 outbox 恢复为 `queued`，等待原通知 worker 领取，不表示已发送或送达，也不会自动重试。联系人、payload、供应商响应和原始错误不进入提案结果。

跨领域提案查询使用 `lightmoni_domain_proposals_list/get`，同时要求 `proposals.read` 与对应领域 Scope。列表按 domain/state 过滤并有界分页，返回 `domain:native_id`、原生状态和安全审阅地址。仅当前 owner 可见，Host 范围凭据只能读取匹配主机；原生提案仍是事实来源，索引不用于审批或执行。

跨领域执行查询使用 `lightmoni_domain_executions_list/get`，同时要求 `executions.read` 与对应领域 Scope。返回 `domain:native_id`、真实 `native_state`、host_id 和安全审阅地址。Task/Agent 生命周期继续复验 Host，部署和运维保持安装级授权；queued/running/unknown/rolled_back 不统一映射为成功。

## 部署条件与当前边界

设置 `LIGHTMONI_EXTERNAL_URL` 为可信 HTTPS origin（不带路径、查询、凭据），本机调试可用 loopback HTTP。未满足时仅 MCP、PAT/OAuth/服务主体和外部授权管理禁用；统一能力层、会话鉴权的能力 HTTP 与内部助手共享工具继续运行。尚未完成的 MCP 来源提案在授权适配器缺失时拒绝批准；已有外部排队项和自动重试继续绑定原稳定授权，领取前无法复验则拒绝开始。内部助手提案仍可按原人工审批流程处理。代理需保留 Authorization 与 JSON 响应，不缓存授权与工具结果。服务无协议会话，不要求粘性路由或持久 SSE。

固定官方 TypeScript SDK 1.32.2，以 MCP 2025-11-25 为验证基线。每请求上限 128 KiB、结构深度 16、输出 64 KiB、15 秒期限。大部分工具输入上限 16 KiB，平台变更允许 96 KiB，大盘草稿允许 48 KiB。每主体 120 请求/分钟、4 并发，直接连接来源 300 请求/分钟。请求使用单条 JSON-RPC、Bearer 鉴权和准确的 Origin。原生客户端可以省略 Origin。 [MCP 工具规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)

个人令牌和 OAuth 使用相同的领域权限与审批。服务主体继续使用固定读取和已登记任务动作。安装级工具要求明确授权所有主机。遥测查询通过有界的只读 Query 服务。设计与验收见 [平台 MCP 架构](platform-mcp.md) 和 [SDD 248](../specs/248-mcp-assistant-parity/spec.md)。
