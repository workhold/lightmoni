# LightMoni 平台开放能力与 MCP 架构

状态：SDD 046 总体目标架构；[SDD 047](../specs/047-platform-mcp-service/spec.md) 已实现首批统一能力、MCP、PAT 与 OAuth，[SDD 134](../specs/134-capability-core-decoupling/spec.md) 解耦核心与外部接入生命周期，[SDD 135](../specs/135-capability-descriptor-contracts/spec.md) 完善描述符、输出与分页契约，[SDD 136](../specs/136-telemetry-capability-read/spec.md) 迁移遥测只读能力，[SDD 137](../specs/137-alert-capability-read/spec.md) 迁移告警只读能力，[SDD 138](../specs/138-log-trace-capability-read/spec.md) 增加日志与 Trace 只读，[SDD 139](../specs/139-deployment-capability-read/spec.md) 增加服务与部署只读，[SDD 140](../specs/140-operation-capability-read/spec.md) 增加运维与计划只读，[SDD 141](../specs/141-host-agent-capability-read/spec.md) 增加主机与 Agent 只读，[SDD 142](../specs/142-dashboard-capability-read/spec.md) 增加大盘只读，[SDD 144](../specs/144-instrumentation-capability-read/spec.md) 增加 SDK 插桩只读，[SDD 145](../specs/145-alert-operations-capability-read/spec.md) 增加告警事件与通知只读，[SDD 146](../specs/146-alert-statistics-capability-read/spec.md) 增加告警响应统计，[SDD 147～151](../specs/147-task-proposal-capability-write/spec.md) 增加任务、告警、部署、运维和 Agent 首装提案，[SDD 152](../specs/152-assistant-model-execution-boundaries/spec.md) 明确模型接入与审批后写操作边界，[SDD 153](../specs/153-instrumentation-proposal-capability-write/spec.md) 增加 SDK 插桩提案，[SDD 154](../specs/154-alert-incident-proposal-capability-write/spec.md) 增加告警事件接手提案，[SDD 155](../specs/155-alert-transfer-proposal-capability-write/spec.md) 增加事件转交提案，[SDD 156](../specs/156-alert-escalation-proposal-capability-write/spec.md) 增加主动升级提案，[SDD 157](../specs/157-alert-renewal-proposal-capability-write/spec.md) 增加值班续期提案，[SDD 158](../specs/158-alert-delivery-retry-proposal-capability-write/spec.md) 增加通知重试提案，[SDD 159](../specs/159-cross-domain-proposal-index/spec.md) 增加跨领域提案索引，[SDD 160](../specs/160-cross-domain-execution-index/spec.md) 增加跨领域执行索引，[SDD 161](../specs/161-capability-openapi-bearer/spec.md) 增加 OpenAPI 与普通程序 Bearer 调用，[SDD 164](../specs/164-ai-mcp-core-closure/spec.md) 收敛核心能力并完成声明范围内的真实 Codex 验收，[SDD 167](../specs/167-service-principal-capability-automation/spec.md) 增加独立服务主体与固定只读自动化，[SDD 171](../specs/171-service-task-proposal-automation/spec.md) 增加现有任务的服务提案持续授权。范围见第 16 节和 [接入指南](mcp.md)。本文补充 [系统设计 14.4](system-design.md#144-平台开放能力与-mcp目标架构sdd-046)，未列入首期的能力仍为目标设计。

## 1. 驱动目标与设计结论

LightMoni 开放的是整个平台能力，任务下发只是其中一部分。用户可选择本地 Codex、Claude 等 MCP 客户端，也可使用平台内置 AI。外部用户自己的客户端负责模型调用和计费，LightMoni 负责能力、授权、执行与审计，不要求外部客户端再调用平台模型。

采用“一套应用能力层、三个入口”：MCP 面向 AI 客户端，Web HTTP 面向页面及普通程序，内置 AI 使用进程内适配器。三者复用 Dispatcher 和领域服务。平台 AI 不必绕公网 MCP 请求自己；共享能力与约束比强制使用同一网络协议更重要。HTTP 继续承担浏览器审批、文件传输和自动化集成，MCP 不替代全部 API。

首期与现有部署相同，MCP、能力层、授权和领域服务作为 Node.js/TypeScript 中心内的模块运行，共用 SQLite 和已有生命周期；不为接入引入新的消息队列或微服务。Agent 出站 control/data、SDK 独立直报保持现有职责。

## 2. HLD：统一能力与执行路径

```mermaid
flowchart TB
  Local[用户本地 Codex / Claude] --> MCP[MCP Streamable HTTP]
  Human[平台用户 / 普通程序] --> HTTP[Web / HTTP API]
  AI[平台内置 AI] --> Internal[进程内工具适配器]
  MCP --> Gate[Principal / 认证与授权]
  HTTP --> Gate
  Internal --> Gate
  Gate --> Dispatch[能力目录 / Dispatcher / 审计]
  Dispatch --> Read[有界读取 / 安全结果投影]
  Dispatch --> Proposal[原领域提案 / 稳定授权]
  Proposal --> Review[管理员 Web / 原领域审批]
  Review --> Recheck{审批与执行前复验}
  Recheck --> Domain[任务 / 部署 / 运维 / 生命周期真实执行]
  Recheck --> Reject[撤销 / 过期 / 冲突时拒绝]
  Domain --> Index[统一执行索引 / 领域持久回执]
  Domain --> Agent[Agent control 领取与执行]
  Domain --> SSH[首装 / 自身维护 SSH 通道]
  Agent --> Index
  SSH --> Index
  Read --> Result[结构化结果 / 状态 / 审阅链接]
  Index --> Result
```

AI/MCP 的写操作以原生提案进入审批，管理员确认后由原领域服务执行真实写入或动作。所有主机主动操作先经过能力层和领域服务，再进入统一执行记录；MCP 无直连 Agent、任意 SSH、数据库写入、审批或通用执行旁路。读取中心元数据记调用审计，不创建虚假的远端执行。持续指标和日志按配置 revision 管理，不为每个采样生成任务实例。

## 3. 当前事实与待建设部分

SDD 046 调研时，`assistant/types.ts` 的 Tool 只有 name/schema/effect/execute，传入登录用户和助手 session。当前 `runtime/src/capabilities/` 已提供统一描述符、Principal、Dispatcher、授权、审计、安全投影和幂等；SDD 134～151 已迁移多领域读取，并开放任务、告警、部署、运维和 Agent 首装提案。SDD 167 增加固定只读服务主体，SDD 171 为现有任务的三种固定操作增加服务提案持续授权；其他服务主体写授权、真实客户端完整矩阵和其余未迁移领域仍未完成；中心代码工作区也没有变成用户本地工作区。

现有 TaskRunStore、AlertProposalService、Agent job、运维 Run、部署计划和生命周期操作继续负责真实状态、租约、取消和恢复。提案获得管理员审批后，允许这些原领域路径发生真实写入或执行；MCP/AI 不获得 apply/approve/execute 工具。Agent 升级/回退已随 [PR #21 / SDD 045](https://github.com/workhold/lightmoni/pull/21) 合入主干，维护继续使用独立审批与 SSH 生命周期协议；Agent 升级、恢复、卸载等后续维护提案尚未开放。统一执行索引是关联和投影，不是另建一个取代所有领域的队列，跨领域完整统一执行读模型仍待后续建设。

## 4. LLD：能力描述符与调用链

能力定义位于 `runtime/src/capabilities/`，与 assistant 目录分离。每个描述符声明稳定 ID/版本、输入输出 JSON Schema、所需 scope、资源解析、read/propose/execute 影响、执行策略、审批、幂等、投影、审计与时间/结果上限。模型不能动态注册服务器任意代码。

SDD 135 已将上述字段落实到既有 10 项描述符。通用 execute/apply/approve 不向模型或 MCP 开放；这不阻止管理员审批后由原领域服务执行真实写操作。targetResolver 的 Host 引用由 Dispatcher 通用校验，任务、执行和提案等非 Host 目标继续由领域适配器解析并复验。曝光按 assistant/mcp/http 分别检查，发现过滤与直接调用使用同一策略。每主体每能力默认限制为 120 次/分钟、4 并发和 15 秒，输入/完整响应延续 16 KiB/64 KiB 上限；描述符可收紧。

调用链固定为：认证主体 → 校验 schema → 解析真实资源 → 检查当前 role/scope/资源授权 → 限流及幂等 → 领域服务 → 安全结果投影，全链路由统一审计包围。拒绝、schema 失败、取消及幂等命中也写安全摘要；认证失败记录网关安全事件，不记录原始令牌。发现、直接调用、资源读取和分页都执行授权；工具隐藏只是使用体验，不能代替服务端检查。

内置 AI 与 MCP 工具名称可由同一描述符生成。规范能力如 `hosts.list@v1` 映射为 `lightmoni_hosts_list`；破坏性升级产生新 major，旧工具在明确弃用期后移除。保留逐工具 schema，不用一个接受任意 name/args 的万能执行工具覆盖全部能力。`clientInfo.name`、来源会话和模型生成的 user_id 都不能成为授权依据。

## 5. 身份、资源与授权

Principal 记录服务端识别的主体类型/ID、当前账户状态与角色、凭据 ID、scope、资源授权和安装实例 ID。Web 来自现有登录会话，内置 AI 继承当前用户及工具策略，MCP 来自专用 OAuth token 或 PAT。三者进入相同策略；“共用能力”不表示它们自动拥有相同权限。

有效权限是当前账户角色 ∩ 凭据 scope ∩ 资源授权 ∩ 执行/审批策略。目标授权显式绑定主机 ID；若允许标签授权，必须由管理员选择动态标签策略，并在提交与执行前重解析。审批仍固定当时目标集合，新增同标签主机不能静默加入已批准执行。当前平台没有多租户隔离，首期按单安装实例授权；未来 workspace/tenant 需端到端对象、查询、索引、缓存和幂等隔离，不能仅添加 tenant_id 字段就宣称完成。

scope 按领域和动作区分，例如 hosts.read、tasks.propose、tasks.source.read、telemetry.query、agents.maintain.propose。scope 不能把普通成员提升为管理员；现有管理员写规则继续生效。令牌不能调用身份管理、读取 SSH/Agent/SDK/模型秘密、批准自己的提案或人工结束 unknown。

遥测查询必须独立授权。默认只开放安全目录与经授权数据；任意 SQL 只对拥有完整相关查询范围的主体开放。主机范围令牌不能仅靠往 SQL 追加 WHERE 就获得隔离；无法证明 AST/视图覆盖资源范围时拒绝通用 SQL，后续用受限查询接口或受权视图实现。脚本源码读取也独立于任务元数据读取。

## 6. 客户端接入与凭据

推荐用户授权使用 OAuth 2.1 Authorization Code + PKCE S256。MCP 是资源服务器，发现元数据指向授权服务器；授权服务器可与中心同进程，复用平台登录验证身份。现有 `server/oauth.ts` 是平台对第三方身份提供者的登录客户端，不能直接视为已具备签发 MCP token 的授权服务器。

授权界面展示客户端、请求能力、目标主机/数据范围和期限。access token 绑定精确 MCP resource/audience、主体和 grant；短期 access token，刷新轮换及重放检测，用户可查看、撤销授权。持久计划绑定稳定 grant_id 及授权修订，access token 自然过期只影响新 HTTP 请求，不让已批准长任务因短期 token 到期失效；grant/PAT 撤销或过期、主体停用/降权则阻止尚未开始项，已开始项按既有协议完成。首期采用显式预注册客户端，精确校验 redirect URI；原生客户端 loopback 端口变化按原生 OAuth 规则单独校验，不放开任意 host/path。Client ID Metadata Documents/DCR 需专门的 SSRF、配额与注册治理。

个人访问令牌 PAT 作为支持自定义 Bearer 的客户端、调试和早期试验的补充，不能代替 OAuth 互操作验收。每个客户端单独创建、默认有限期限、一次展示、中心仅存散列、前缀/末尾摘要及授权元数据；本地使用客户端受保护凭据存储或环境引用。token 不在 URL、源码、命令参数示例或聊天中传递。SDK data Key、Agent enrollment/control/data、维护下载票据、登录 cookie、SSH 密码/私钥、模型 Key 均不接受为 MCP Bearer。

服务账户为后续独立主体，绑定授权管理员与资源范围，不伪装成个人。计划执行前重新检查授权状态；管理员失效时暂停其持续授权，已开始操作按既有协议完成并保留回执。

## 7. Streamable HTTP 与协议边界

入口 `https://<平台域名>/api/v1/mcp`，使用官方 SDK 的受支持 Streamable HTTP。协议适配器与业务 Dispatcher 分开：SDD 047 固定官方 TypeScript SDK 1.32.2，以 MCP 2025-11-25 为测试基线；它不是当前最新协议。2026-07-28 已移除 initialize/initialized 与协议会话，改为 server/discover 和每请求 _meta，要求独立适配与验收，不能把新旧握手混写。2026 适配器尚未实现；后续升级不等于无条件接受任意版本。

2025-11-25 兼容实现：POST 接收单个标准 JSON-RPC 消息，按协议返回 JSON 或 SSE，通知接受后返回 202。采用无状态请求处理，不颁发 MCP-Session-Id，不声明持久 SSE 恢复；GET 无独立事件流时返回该版本允许的 405，DELETE 不支持会话管理时同样明确处理。2026-07-28 实现单独处理 Mcp-Method/Mcp-Name、每请求版本/能力元数据、resultType 和授权相关缓存语义；事件流使用 subscriptions/listen，不复用旧 GET 或 Last-Event-ID。实际支持集合由适配器声明，业务执行契约不随传输变化。

对应版本的发现/协商、tools/list、tools/call 为首期必需。资源如 `lightmoni://executions/<id>` 与提案只读视图可后续增加，必须与工具相同授权、限制大小且不能伪装成本地文件。prompts 仅为可选工作流模板，不携带秘密或授予权限。首期不要求客户端支持 roots、sampling、elicitation 或协议任务扩展；客户端模型能力和本地工作区不被服务器暗中调用。

每个 HTTP 请求独立认证。验证 Origin：有 Origin 且不在明确允许列表时 403；允许原生客户端省略 Origin，但仍必须 Bearer 认证。Cookie 不作为 MCP 认证替代，Web 审批仍按现有 CSRF/Origin 规则。限制请求体、schema 深度、每主体并发、调用/查询频率、输出大小与执行期限。反向代理保持 Authorization、正确响应类型与有界超时；外部地址来自可信配置，不从用户 Host/Forwarded 生成。

首期不依赖长连接承载任务寿命，重启也不依赖粘性 MCP 会话。若为旧版兼容另行启用会话，须绑定主体与凭据并每请求重验；不能把该机制带入已移除会话的新协议。通知/SSE 流关闭不撤销业务执行，任何协议关联 ID 都不是访问令牌。工具/资源缓存按授权主体、scope、资源授权修订隔离，权限变化后旧缓存不能维持访问；不能用跨主体公共缓存泄露工具或对象。

## 8. 任务中心与统一执行记录

任务定义描述“做什么”，平台默认任务和用户脚本共用真实任务目录，不另设任务模板目录；执行实例固定这一次的能力/源码版本、参数、主机/Agent 与授权。自定义任务支持已有 Node.js/POSIX shell，并逐步增加参数 schema、默认值、枚举、秘密引用、超时/输出上限和一次/周期调度。用户改代码或参数生成新 revision，不能改写正在执行的快照。脚本仍具有 Agent 运行用户权限，MCP 不提供操作系统沙箱；秘密不写入源码或模型参数。秘密引用按主体、用途、目标和固定能力校验 use 权限，由受控执行器临时解析；仅持有 secret_id 不能让任意脚本取得秘密。

统一 execution 关联 task_run、agent_job、deployment、operation_run 或 agent_lifecycle 的真实记录，保留 native_state、phase 和回执引用。中心配置变更记录 revision 与应用状态，有限命令记录租约与退出，部署记录阶段与健康，Agent 自身维护记录独立确认/恢复。MCP 层不自行判定主机成功。

统一展示 awaiting_approval/queued/running/succeeded/failed/cancelled/rolled_back/unknown，另保留领域状态。rolled_back 表示目标意图失败、恢复已确认，不能展示成升级成功；原本停止的服务恢复到停止也要明确。交互式终端使用单独会话协议，关联授权、开始/结束和退出状态，不将每次按键拆成任务或将原始终端输出发送给模型。

## 9. 审批与后续自动执行

```mermaid
flowchart TB
  Request[客户端请求能力] --> Auth[检查主体 / scope / 目标]
  Auth --> Read[读取：有界结果 + 调用审计]
  Auth --> Plan[操作：固定提案 / 输入与目标摘要]
  Plan --> Review[平台用户审阅 / 明确批准]
  Review --> Recheck[重新核验权限 / 修订 / 期限]
  Recheck --> Submit[领域服务幂等提交]
  Submit --> Exec[执行索引关联真实 run / job]
  Exec --> Outcome[成功 / 失败 / 回退 / 未知]
  Plan --> Grant[后续：匹配管理员持续授权]
  Grant --> Recheck
```

首期 read 可按授权直接调用；propose 保存可审阅提案并返回平台链接，外部工具没有 approve/apply/commit。客户端弹窗确认、模型“用户说同意”和 MCP elicitation 都不能替代平台审批凭据。审批由登录用户或服务器保存的持续授权产生，复验真实权限，不从工具输入信任 actor。

后续允许管理员预授权固定 template/action、版本、目标、参数界限、时间窗、次数与并发。符合持续授权的低影响操作可直接提交并记录 grant；超出范围重新审阅。任意新脚本、代码/目标扩大、权限提升、凭据变更、销毁或人工核对 unknown 不能依靠普通自动化授权放行。AI 无法创建自己的 grant。

告警/静默、任务、部署等提案从 assistant 会话服务迁到通用提案服务，owner、客户端、来源会话分开。外部提案不伪造助手 session，原助手历史 owner/审批检查不能因迁移放宽。涉及主机的提案被批准后才产生远端执行，不能把“计划已创建”报告为“主机已执行”。

## 10. 幂等、断连、取消与未知结果

```mermaid
flowchart LR
  Call[带业务幂等键提交] --> Accept[持久接受 / 返回 proposal 或 execution ID]
  Accept --> Work[领域执行继续]
  Accept --> Lost[客户端断线 / 响应丢失]
  Lost --> Again[同键重试 / 查询既有 ID]
  Again --> Accept
  Work --> Known[已确认结果]
  Work --> Unknown[unknown：不自动重放]
  Unknown --> Inspect[只读核对 / 领域人工恢复]
  Inspect --> Known
```

JSON-RPC request ID 只用于本次协议响应关联，MCP 会话只用于协议，均不能作为业务去重或授权。提交时的 idempotency_key 绑定安装实例、principal 和 capability；规范化输入、目标集合与版本形成 hash。同键同内容返回已有可见结果；不同内容返回冲突。令牌轮换不改变主体或去重域。默认至少 30 天且不少于最长执行/重试窗口，未结束/unknown 的键不提前淘汰。

客户端取消 RPC 可中止尚未接受的读取/计算；一旦持久接受，业务执行不随 MCP 断连停止。task cancel 是独立授权能力，queued 可直接取消，running 等待远端停止回执；对 Agent 升级或部署不能承诺取消即无副作用。结果未知不得自动重试；显式重试须经领域检查、重新审阅并创建关联新执行。

## 11. 工具目录与首期开放矩阵

所有名称为规划示例，不能当作当前可调用接口。只对已授权主体发现相应工具，调用时再次授权。

| 领域 | 规划工具/能力 | 首期边界 |
| --- | --- | --- |
| 主机 | hosts_list/get、hosts_check_propose | 安全目录；SSH 预检为有记录的只读主机操作，仍需管理员批准 |
| 任务 | tasks_list/get、tasks_plan、executions_get/list | 元数据默认不含脚本和原始输出；定义/派发/取消/重试生成提案 |
| 监控 | telemetry_tables/describe/query | 数据权限单独授权；有界只读；资源隔离不足时拒绝任意 SQL |
| 告警 | alerts_list/get、silences_list、alerts_plan | 修改生成带 revision 的提案 |
| 部署 | deployments_list/get/plan | 固定已登记服务、目标和制品；不隐式构建未知代码 |
| 运维 | operations_list/get/plan | 网站、证书、Compose、备份等结构化计划；秘密经引用使用 |
| Agent | agents_releases/get、agents_update_plan | 以对应生命周期能力实际落地为前提，升级/回退生成计划 |
| 大盘 | dashboards_read/draft | 草稿与保存分开，仍需用户审阅 |

首期没有任意 exec/SSH、读取凭据、全库管理员透传、远程任意路径读取、apply/commit、unknown resolve 或代码工作区写入工具。原有 get_task、run_query 等不能不经审查原样导出，因为它们可能带脚本、遥测敏感字段或宽范围权限。

## 12. 本地源码与部署的分工

本地 Codex/Claude 使用用户授予的本地文件权限添加 LightMoni SDK 和打点，运行本地检查并生成用户可审阅改动；它通过 MCP 查询平台接入参数、服务/主机和准备部署提案。远程 MCP 收到 `/Users/...`、相对路径或 roots 不表示平台获得该目录访问权。

正式部署使用明确提交的代码版本或已上传校验的制品及登记目标。后续远程源码编辑必须单独登记仓库/工作区、授权与隔离任务，不允许任意 clone URL、任意文件路径或隐式读取用户笔记本。平台 code_task 仍只访问中心明确配置 workspace；部署秘密通过引用注入，不返回给本地或平台模型。SDK 继续独立直报，Agent 管理主机，两者凭据各自独立。

## 13. 持久化、审计与资源限制

规划新增 access_grants/personal_access_tokens、OAuth clients/codes/refresh grants、capability_invocations、execution_index/execution_links。已有 proposal/run/job 是领域事实来源；统一索引、接受审计与事件在同一 SQLite 事务写入，无法持久接受记录时不得派发主机动作。跨边界通过持久 outbox 幂等投影，重启可修复索引或完成摘要，不因投影/响应丢失再次执行主机操作。

调用审计记录可信 principal/credential/source、capability/version、目标与参数摘要、决策、trace/invocation、proposal/execution/native_ref、幂等摘要、时序与错误。client 名称/版本和会话只标为客户端声明。参数正文按字段分类，秘密不记录；脚本/提案必要正文加密并限制访问。审计和幂等墓碑有明确保留期，执行摘要可长期保留，原始输出按策略清理，不能删除后让未知操作再次执行。

默认 MCP 结果仅安全结构化字段，文本与 structuredContent 生成自同一投影。分页游标绑定主体、筛选与快照，输出上限显式 truncated，后续页重新检查权限。无权限的错误不泄露隐藏对象是否存在。用户上传日志、工具说明、脚本输出都视为数据，不授予权限或改变系统提示。

## 14. 迁移顺序与验收

演进顺序为先抽取应用能力/通用提案/执行索引并让现有助手和页面走同一服务，再提供 MCP 与独立授权，最后扩展服务主体和持续授权。SDD 167 已交付固定只读服务主体，SDD 171 为现有任务的三种固定操作增加服务提案持续授权；其他持续写授权仍待独立设计。读取工具逐领域迁移，不一次原样暴露全部助手工具；写入口在领域适配器落地前不对外宣传。

发布必须记录具体 Codex/Claude 版本及真实握手、发现、授权、读取、提案、平台审阅和结果查询的实际覆盖程度。PAT-only 调试成功不等于 OAuth 通用互操作。协议/权限/幂等/断连/撤销与领域回归验收门见 [实施计划](../specs/046-platform-mcp/plan.md)。SDD 046 为设计交付；SDD 047 的实现及客户端验收以其独立记录为准，不能把局部通过表述为全部完成。

## 15. 协议依据

设计核对 MCP 2025-11-25 官方 [Transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)、[Authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)、[Tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)，以及 [2026-07-28 破坏性变化](https://modelcontextprotocol.io/specification/2026-07-28/changelog)。协议允许的选项由实际实现声明；不得把 MCP 注解、旧版可选会话或协议任务扩展当作 LightMoni 的权限和持久执行保证。

## 16. 首期落地范围（SDD 047）

SDD 134 保持本节目录和外部协议不变，但调整装配边界：核心 CapabilityAccess、Dispatcher、通用能力 HTTP 和内部助手首批任务工具不再依赖 MCP externalURL 是否合法。只有 McpAccess、PAT/OAuth 管理与 MCP Transport 受外部配置控制；Web/助手主体由核心会话模块刷新，MCP 主体和稳定 grant 委托外部模块复验。无外部模块时，核心能力继续可用，外部提案仍拒绝审批且不创建执行。

SDD 135 增加 data 输出校验和 MCP 完整 structuredContent outputSchema；成功 Envelope 与安全错误 Envelope 均可被官方客户端校验。tools/list 默认每页 50 项，nextCursor 绑定当前用户、凭据、grant、来源和目录摘要；后续页重新鉴权，目录变化或跨主体游标返回 invalid_cursor。MCP annotations 由 effect/risk/operationKind/idempotencyPolicy 生成，不作为授权依据。错误 code 保持原分类，新增 detail_code 表达 idempotency_conflict、output_invalid、rate_limited、concurrency_limit、timeout 等稳定细节。

SDD 136 新增共享 TelemetryService，将内部 list_tables/describe_table/run_query 和外部 catalog/describe/query 接到同一目录与只读 Query。telemetry.query 独立于目录 Scope，三项遥测能力均要求安装级授权；主机范围令牌不能查询全库。查询保留 90 天范围、10 秒领域期限和既有 SQL 防护，最多 1000 行并增加 60 KiB 数据采样预算，所有删除均显式标记。成员仅保留内部助手既有遥测读取，外部 PAT/OAuth 仍只向管理员发 Scope。告警模块启用时共 12 个工具。

SDD 137 新增 AlertReadService，迁移规则筛选/分页、完整规则、静默、责任组和 owner-bound 提案读取。保留 alerts_list 原目录响应，新增六个读取能力；alerts.read 不包含完整 SQL 或提案详情，rules_get/proposals_get 独立要求 alerts.detail.read。所有告警能力仍是安装级授权，提案读取继续由原 ProposalService 做 owner 隔离和 48 KiB 预览/回执约束。内部旧读取工具改走 Dispatcher，propose_alert_change 仍为内部提案工具且不对外。告警模块启用时共 18 个工具。

SDD 138 将 Logs.search 抽为真实 searchRead 领域接口，并新增 LogReadService 有界模型投影；原 Web 冻结会话、owner、到期和游标保持不变，裁剪响应通过 offset+实际行数继续翻页。TraceReadService 同时承接原 HTTP 与新能力，保留 1 天、8 表、2000 span 和 missing parent 语义。logs.read/traces.read 均为安装级高敏权限，新增内部 search_logs/get_trace 和外部对应工具；告警模块启用时共 20 个工具。

SDD 139 复用 ServiceDeploymentStore 增加服务列表/详情、目标/Release、部署历史/详情和事件读取。五个能力统一使用 deployments.read、管理员和安装级授权，不从有限主机授权推导服务数据。内部旧 list_services/get_service_deployment/get_service_deployment_events 改走 Dispatcher，新增服务详情与部署历史适配器；部署/回滚提案、审批、制品上传和遥测核验写操作仍未开放。告警模块启用时共 25 个工具。

SDD 140 新增 OperationsReadService，开放资源 list/get、Run list/get 和 Schedule list/get。六个能力统一 operations.read、管理员和安装级授权；网站/Compose 正文、敏感日志和超大回执继续省略或裁剪。内部旧 list_operations_resources/get_operations_run 改走 Dispatcher，新增资源/Run/Schedule 读取，propose_operations_action 仍不对外。告警模块启用时共 31 个工具。

SDD 141 保留原 hosts_list/get，新增 assistant-safe 主机详细目录/详情，以及 Agent Release、安装和维护结果读取。hosts.read 支持 Host 资源授权；agents.read 的安装/维护结果复验 Host，Release 目录为安装级权限。内部五个旧主机/Agent 工具改走 Dispatcher，远程 SSH 预检、安装/升级/回退提案和生命周期执行仍不对外。告警模块启用时共 36 个工具。

SDD 142 抽取 DashboardReadService，开放自定义/系统大盘摘要、完整详情和版本历史。dashboards.read 不含完整面板 SQL，dashboards.detail.read 独立控制详情；均为安装级权限。内部新增 list_dashboards/get_dashboard/get_dashboard_versions，成员保留既有内部/Web 读取，外部 PAT/OAuth 仍管理员专用。保存、复制、删除和 draft_dashboard 未开放。告警模块启用时共 39 个工具。

SDD 144 复用共享 InstrumentationService 开放中心受限工作区扫描和既有插桩提案读取。code.workspace.read 与 code.workspace.detail.read 分离扫描和完整 Diff；读取不返回 before 快照，不改变加密 Store、revision 或 Apply。内部 scan_sdk_instrumentation 改走 Dispatcher，新增 get_sdk_instrumentation；propose/apply/code_task 均未开放。告警模块启用时共 41 个工具。

SDD 145 扩展 AlertReadService 和原 Alert API，共享事件与投递筛选，新增事件列表/详情时间线和通知安全摘要。alerts.incidents.read 与 alerts.notifications.read 分离高敏读取；投递联系人、payload、供应商响应和原始错误不进入模型。内部新增三个工具，接手、确认、分配、重试和通知测试未开放。告警模块启用时共 44 个工具。

SDD 146 将响应统计迁到 AlertReadService，新增 alerts.statistics.read 和内外部统计工具，保留原窗口、筛选、接手率、时长和 20000 条上限。Slice 2 覆盖矩阵见 [coverage](../specs/146-alert-statistics-capability-read/coverage.md)；告警模块启用时共 45 个工具，仍不代表后续提案、执行、服务主体或全部 Goal 已完成。

SDD 147 开启 Slice 3：现有 lightmoni_tasks_plan 增加 task.create/task.update，内部 propose_task_action 五操作统一 Dispatcher。有限 Host 仅允许显式静态 host_ids，创建和审批前复验修改前后目标，禁止 target_all/标签扩展。任务创建/修改仍使用原 TaskProposalService、revision、owner 和人工审批，不新增 apply/execute，不改变既有 45 个工具总数。

SDD 148 新增 alerts.propose 与 lightmoni_alerts_plan，告警规则/静默变更使用 AlertProposalService 的真实来源、owner、事务内幂等和审批前稳定 grant 复验。alerts.detail.read 与 propose 同时必需，外部不伪造助手 session；内部 propose_alert_change 改走 Dispatcher。审批仍由原管理员 HTTP 完成，无 apply/approve 工具。告警模块启用时共 46 个工具。

SDD 149 新增 deployments.propose 与 lightmoni_deployments_plan，并增加 ExecutionGrantRegistry，将外部 deployment 与稳定 grant 关联。审批事务和中心 SSH 派发前复验 propose/read，撤销或缺少校验器时未开始 Job fail closed。内部 propose_service_deployment 改走 Dispatcher；proposal completed 仅表示审批接受，真实状态仍读 native deployment。回滚、取消、上传、核验写入和直接执行未开放。告警模块启用时共 47 个工具。

SDD 150 新增 operations.propose 与 lightmoni_operations_plan，复用 OperationsStore.plan 的固定动作、30 分钟计划、revision 和原生审批/Job 状态机。外部 operation 与稳定 grant 同事务绑定，审批及中心 privileged SSH 领取前复验 propose/read；撤销后未开始 Job fail closed。内部 propose_operations_action 统一 Dispatcher 并保持 `{run}` 安全元数据响应。资源写入、审批、取消、触发、Schedule 写入和直接执行未开放。告警模块启用时共 48 个工具。

SDD 151 新增 agents.maintain.propose 与 lightmoni_agent_installations_plan，复用 ManagedMachineStore 的 fresh check_id、固定版本/架构、主机 revision 和原生首装审阅页。外部计划与稳定 grant 同事务接受；原管理员 Apply 前复验 propose/read 和 machine_id 主机授权，撤销后不签发 enrollment、不执行 SSH。内部 propose_agent_install 统一 Dispatcher。SSH 预检、直接安装、审批、恢复、升级和卸载未开放。告警模块启用时共 49 个工具。

SDD 153 新增 code.workspace.propose 与 lightmoni_code_instrumentation_plan，复用 InstrumentationService 的扫描、base_revision、Diff 和原生 Apply。加密计划、幂等与稳定 grant 在同一 SQLite 接受事务保存，request hash 不包含 base_revision；Apply 前复验外部授权，无绑定或撤销时文件不变。MCP 只返回 Diff 摘要和受保护 review_url，完整 Diff 由管理员读取；内部 propose_sdk_instrumentation 统一 Dispatcher。Apply/code_task 未开放为模型工具。告警模块启用时共 50 个工具。

`runtime/src/capabilities/` 已实现 Principal、描述符、严格输入校验、role/scope/主机范围、调用审计、安全投影、提案幂等与稳定执行授权。任务、告警、部署、运维、Agent 首装和 SDK 插桩均可创建原生提案，管理员审批后由原领域执行；模型/MCP 无直接写、审批或通用执行权限。MCP、HTTP 能力接口及内置助手任务/遥测/告警事件与通知/日志/Trace/服务部署/运维/主机 Agent/大盘/插桩读取工具共用 Dispatcher；助手其余工具保持原领域实现且不自动对外开放。表、遥测数据、日志、Trace、告警、服务部署、运维、大盘和中心工作区均没有主机级数据隔离，只允许全主机范围授权；告警接手/重试、部署回滚/取消、运维资源与 Schedule 写入、Agent 直接安装/升级/恢复/卸载、大盘和插桩 Apply/code_task 尚未开放。

SDD 154 在既有 lightmoni_alerts_plan 增加 incident.ack，复用 AlertProposalService 和原 Alerts 接手事务。原生 acknowledge 拆分为只读预检与同步提交，提案绑定响应 generation、规则/责任组 revision 和 owner；审批后由原领域更新真实事件。incident.ack 额外要求 alerts.incidents.read，预览/结果省略证据与联系人，并返回受保护 review_url。转交、升级、续期、通知重试/测试未开放；工具总数保持 49。

SDD 155 增加 incident.transfer，将 Alert API 的转交与分页重置提取为 Alerts.prepareTransfer/commitTransfer/resetPaging，保留原错误与通知取消语义。目标必须是当前有效组成员；审批后事件进入 unclaimed、stage=fallback 并指向目标成员，不代表对方已接手。创建和审批均复验 incidents.read，预览/结果不包含敏感证据；升级、续期、通知重试/测试未开放。工具总数保持 49。

SDD 156 增加 incident.escalate，将 Alert API 主动升级提取为 Alerts.prepareEscalate/commitEscalate，复用 resetPaging 和 primary→backup、其他→fallback 规则。审批后事件 unclaimed、owner 清空并写 manual_escalation 审计；升级不等于接手或通知送达。创建和审批均复验 incidents.read 与目标版本，预览/结果不包含敏感证据；续期、通知重试/测试未开放。工具总数保持 49。

SDD 157 增加 incident.renew，将 Alert API 续期提取为 Alerts.prepareRenew/commitRenew，只有当前 acknowledged 事件的 owner 可以续期，管理员不能绕过 owner 约束。审批后按原 handling_seconds/3600 秒更新 handling_until 并写 renewed 审计，不增加 generation；预览仅表达将延期，实际期限以原生回执为准。创建和审批均复验 incidents.read 与目标版本；通知重试/测试未开放。工具总数保持 49。

SDD 158 增加 delivery.retry，将 Alert API 重试排队提取为 Alerts.prepareDeliveryRetry/commitDeliveryRetry，仅 failed/unknown/expired 可重试，unknown 必须明确确认可能重复发送。审批后原 outbox 恢复 queued、attempts=0，等待原通知 worker，不表示已发送或送达。创建和审批均复验 notifications.read 与目标版本，预览/结果省略联系人、payload、供应商响应和原始错误；通知测试未开放。工具总数保持 49。

SDD 159 开始 Slice 4，新增 capability_proposals 安全投影及 lightmoni_domain_proposals_list/get，关联任务、告警、部署、运维和 Agent 首装的原生提案。索引与提案/幂等同事务接受，只保存 domain/native_id、来源、操作、状态和审阅地址；读取时按 owner、proposals.read、领域 Scope 和 Host 过滤并刷新原生状态。统一 status 不替代 native_status，OpenAPI/Bearer、执行索引、服务主体和持续授权未完成。工具总数为 52。

SDD 160 扩展 execution_index 为跨领域执行投影，新增 lightmoni_domain_executions_list/get，覆盖 Task Run、Deployment、Operation Run、Agent 首装和维护。读取时按 executions.read、领域 Scope 和 Host 过滤并刷新 native_state/review_url，不把 queued/running/unknown/rolled_back 映射为成功。历史未索引记录不保证全部回填；OpenAPI/Bearer、服务主体和持续授权未完成。工具总数为 54。

SDD 161 新增 GET /api/v1/openapi.json，从当前主体可见描述符生成 OpenAPI 3.1，包含真实输入/输出 Schema、capability/version、effect/risk、Scope 和安全错误。GET /api/v1/capabilities 与 invoke 支持现有 PAT/OAuth Bearer，复用 McpAccess 与同一 Dispatcher；无 Authorization 时继续使用 Web 会话。文档不包含秘密或目标数据，当时服务主体和持续授权未完成。工具总数保持 54。

SDD 164 收敛核心闭环而不增加工具：真实 Codex CLI/PAT 在隔离环境完成真实日志读取与越权拒绝、告警静默原生提案/Web 审批/生效回读、任务派发/签名 helper 执行/结果回读；断连后的新进程以同业务键返回同一 proposal，不创建替代执行。工具总数保持 54。证据仅覆盖声明的客户端、协议、认证和隔离环境，不宣称 OAuth、Claude 或生产矩阵。

SDD 167 开始 Slice 5，增加独立服务主体、服务 grant/token、Owner 复验和 subject_type 审计。管理员通过 Web 管理 API 固定 capability/version、递归输入子集、Scope、Host、总调用预算和期限；仅 read + center_read、R0/R1 且 MCP/HTTP 可见的描述符可被授权。发现、OpenAPI 和实际调用共用策略，预算在真实执行前原子扣减且失败不退款。服务 ID 不写入 users，不伪装个人；propose/execute、远程探测、审批和持续写授权仍不开放。Capability HTTP 同时修正为 Bearer 无 Cookie 可用、Web 会话保留 Origin 校验。工具总数保持 54，当前提供服务主体管理 API，未新增前端管理页面。

SDD 171 仅增加固定 operation 的现有任务服务提案：task.dispatch、run.cancel、run.retry，不开放任务创建/修改或周期计划。服务 ID 保持原生提案 owner，只有人类 Owner 可通过原审阅路径 Apply，服务自批和其他管理员审批均被拒绝。原始能力输入加密保存，提交、审批、领取与自动重试启动复验同一策略；capability_run_authorizations.proposal_id 关联原生提案并在重试复制，后续复验不重复扣预算。工具总数保持 54，个人 PAT/OAuth 与原生审批路径不变。

`runtime/src/capabilities/` 已实现 Principal、描述符、严格输入校验、role/scope/主机范围、调用审计、安全投影、提案幂等与稳定执行授权。任务、告警规则/静默/事件值班与通知重试、部署、运维和 Agent 首装均可创建原生提案，管理员审批后由原领域执行；模型/MCP 无直接写、审批或通用执行权限。跨领域提案与执行索引只做安全投影，原生记录仍为事实来源。普通程序可使用会话、PAT/OAuth 或服务主体 Bearer 调用 Capability HTTP，不需要模拟 MCP；服务主体仅开放现有任务的三种固定操作提案，其他提案、直接执行和通用持续写授权尚未开放。表、遥测数据、日志、Trace、告警、服务部署、运维、大盘和中心工作区均没有主机级数据隔离，只允许全主机范围授权；通知测试、部署回滚/取消、运维资源与 Schedule 写入、Agent 直接安装/升级/恢复/卸载、大盘和插桩写工具尚未开放。

外部任务操作支持创建/修改任务定义以及已有任务的派发、取消与重试提案。TaskProposalService 保存真实来源、凭据与稳定 grant，不伪造助手 session；既有 owner 和人工审批边界保留，审批后由原任务中心执行真实保存或动作。审批前与 Agent 领取排队项前分别复验外部授权，撤销、过期、降权或主机范围缩小后不得开始新项。服务主体仅可按 SDD 171 为现有任务派发、取消和重试创建提案；新脚本/任务定义及其他持续写授权不属于本期。短期 OAuth access token 到期不使已批准项失效，稳定 grant 到期/撤销才阻止尚未开始项。若 MCP 配置失效、Dispatcher 未创建或审批前/后的授权适配器缺少任一项，尚未完成的 MCP 来源提案拒绝应用，不能由助手 fallback 降级为内部操作。排队项和自动重试保留稳定授权，缺少领取前校验器时 fail closed；主干的计划、并发、队列及任务版本校验继续生效。

主机资产名称与系统观测分别展示：`name` 由用户配置，`observed_hostname` 只读取当前绑定且未移除的 Agent；替换后尚未注册或旧缓存没有来源时返回空值。

统一索引本期仅关联真实 task run，在接受和查询时投影；不声称已覆盖全部领域或实时维护所有投影。查询始终读取原生 run 状态。提案读取不隐含 executions.read：缺少该权限时仅返回执行 ID 引用。默认输出省略源码、配置、原始主机输出与租约；源码须 tasks.source.read 显式请求。

`runtime/src/mcp/` 实现无状态 SDK 传输、专用 PAT 与 OAuth 授权码/PKCE/刷新轮换；用户可在 `/mcp-access` 管理自己的令牌、授权与预注册公共客户端。`/mcp/authorize` 明确选择主机与期限，复用平台登录及 SSO。固定 externalURL 须为 HTTPS origin 或本机 HTTP origin；不满足时禁用 MCP，原平台继续运行。请求有体积、深度、频率、并发及时间上限；协议请求与业务幂等分离，断连后同业务键重试不会重新派发。

SDD 248 将类型化平台批次及专用审阅卡扩展至 MCP。发布登记、目标与发行、预检和修复、大盘新建与更新、运维定时计划及已登记主机操作复用对应领域服务。批次和 Agent 原生维护计划绑定原授权，审批和未开始动作复验授权。详情见 [系统设计](system-design.md#mcp-与内置助手的领域能力sdd-248)、[接入指南](mcp.md) 与 [SDD 248](../specs/248-mcp-assistant-parity/spec.md)。
