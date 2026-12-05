import { randomBytes } from "node:crypto";
import { attachmentMetadata, hydrateAttachments, parseAttachments } from "./attachments.js";
import { sessionStatus, type SessionStatusEvent } from "./session-status.js";
import type {
  Context,
  Dependencies,
  Handler,
  Module,
} from "../shared/types.js";
import {
  AssistantError,
  SYSTEM,
  bytes,
  control,
  object,
  publicSession,
  text,
  type Config,
  type Event,
  type Runtime,
  type Session,
  type Tool,
} from "./types.js";
import {
  canonicalBase,
  normalize,
  protocolBase,
  protocols,
  reasoning,
  validate,
} from "./provider.js";
import { discover } from "./discovery.js";
import {
  Recorder,
  Store,
  billingKey,
  identity,
  options as usageOptions,
  report,
  sameIdentity,
  validPrice,
  window as usageWindow,
  type Billing,
} from "./usage.js";
import {
  RuntimeError,
  checkpointCredential,
  credential,
  pendingTools,
  validateCheckpoint,
  validateMetadata,
  worker,
} from "./worker.js";
import { codeTaskReceipt, monitoringTools } from "./tools.js";
import { CodeTaskService, type CodeTaskInput } from "./code.js";
import type { ManagedMachineStore } from "../server/managed-machines.js";
import { AlertCapabilities, AlertCapabilityError } from "../domains/alert-capabilities.js";
import { AlertProposalService } from "./alert-proposals.js";
import { alertTools, isAlertProposalTool } from "./alert-tools.js";
import { operationTools } from "./operation-tools.js";
import { TaskProposalService, taskTools } from "./task-tools.js";
import { SSHCommandService, SSH_COMMAND_PROPOSAL_TOOL, omitSSHProposalScripts, sshCommandTools, sshProposalInputMetadata } from "./ssh-commands.js";
import { PlatformPlans, PLATFORM_PROPOSAL_TOOL, omitPlatformProposalArguments, platformProposalInputMetadata, type PlatformAction } from "./platform-actions.js";
import { hostOperationTools } from "./platform-operations.js";
import { checkRequestOrigin, HTTPError } from "../shared/http.js";
import type { CapabilityDispatcher } from "../capabilities/index.js";
import type { TaskRunStore } from "../server/task-center.js";
import type { OperationsStore } from "../operations/types.js";
import { InstrumentationService } from "./instrumentation.js";
import { generateSQLDraft, readSQLDraft } from "./sql-draft.js";
import type { ServiceDeploymentStore } from "../server/service-deployments.js";
import type { TelemetryService } from "../domains/telemetry.js";
export interface AssistantOptions {
  runtime?: Runtime;
  tools?: Tool[];
  turnTimeout?: number;
  connectionTimeout?: number;
  maxTurnDuration?: number;
  heartbeatMs?: number;
  maxConcurrentTurns?: number;
  system?: string;
  codeWorkspaceRoot?: string;
  codeAllowedCommands?: string[];
  machines?: ManagedMachineStore;
  alerts?: AlertCapabilities;
  alertProposals?: AlertProposalService;
  deployments?: ServiceDeploymentStore;
  operations?: OperationsStore;
  taskCenter?: TaskRunStore;
  telemetry?: TelemetryService;
  capabilities?: CapabilityDispatcher;
  taskProposals?: TaskProposalService;
  platformActions?: ReadonlyMap<string, PlatformAction>;
  platformPlans?: PlatformPlans;
  instrumentationWorkspaceRoot?: string;
  instrumentationService?: InstrumentationService;
}
const id = () => randomBytes(16).toString("hex");
const key = (user: string, session: string) => `session/${user}/${session}`;
function ensureBoolean(value: any): void {
  if (value != null && typeof value !== "boolean")
    throw new AssistantError(400, "invalid input");
}
async function body(ctx: Context, keys: string[], limit: number): Promise<any> {
  try {
    const value = await ctx.body();
    if (bytes(JSON.stringify(value)) > limit) throw Error();
    return object(value, keys);
  } catch {
    throw new AssistantError(400, "invalid input");
  }
}
function validateCodeTaskInput(value: any): void {
  if (
    !value ||
    typeof value.task !== "string" ||
    value.task.trim().length < 2 ||
    value.task.length > 12000 ||
    typeof value.workspace !== "string" ||
    !value.workspace.trim() ||
    value.workspace.length > 512
  )
    throw new AssistantError(400, "invalid code task input", "invalid_input");
  for (const field of ["allowed_paths", "allowed_commands"])
    if (
      value[field] != null &&
      (!Array.isArray(value[field]) ||
        value[field].length > (field === "allowed_paths" ? 128 : 16) ||
        value[field].some((v: any) => typeof v !== "string" || v.length > 240))
    )
      throw new AssistantError(400, "invalid code task input", "invalid_input");
  if (
    (value.max_steps != null &&
      (value.max_steps < 1 || value.max_steps > 12)) ||
    (value.timeout_ms != null &&
      (value.timeout_ms < 1000 || value.timeout_ms > 120000))
  )
    throw new AssistantError(400, "invalid code task limits", "invalid_input");
  for (const field of ["max_steps", "timeout_ms"])
    if (value[field] != null && !Number.isSafeInteger(value[field]))
      throw new AssistantError(400, "invalid code task input", "invalid_input");
}

export function registerAssistant(
  deps: Dependencies,
  options: AssistantOptions = {},
): Module {
  const store = new Store(deps.db, deps.now),
    run = options.runtime ?? worker();
  const concurrency = options.maxConcurrentTurns ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32)
    throw Error("assistant concurrency limit must be between 1 and 32");
  // turnTimeout is the idle deadline (no model output or tool activity);
  // maxTurnDuration is the absolute cap that always terminates the turn.
  const idleTurnTimeout = options.turnTimeout ?? 120000,
    maxTurnDuration = options.maxTurnDuration ?? 1_800_000,
    heartbeatMs = options.heartbeatMs ?? 15000;
  for (const [label, value] of [
    ["turn idle timeout", idleTurnTimeout],
    ["turn duration cap", maxTurnDuration],
    ["heartbeat interval", heartbeatMs],
  ] as const)
    if (!Number.isSafeInteger(value) || value < 1000)
      throw Error(`assistant ${label} must be a safe integer of at least 1000ms`);
  const active = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  let stopping = false;
  const now = () => deps.now().toISOString();
  const safe =
    (handler: Handler, fallback: string): Handler =>
    async (ctx) => {
      try {
        if (!ctx.user?.id) throw new AssistantError(401, "login required");
        await handler(ctx);
      } catch (error) {
        if (ctx.res.headersSent) {
          if (!ctx.res.writableEnded) ctx.res.end();
          return;
        }
        if (error instanceof AssistantError || error instanceof AlertCapabilityError)
          ctx.json(
            {
              error: error.message,
              ...(error.code ? { code: error.code } : {}),
            },
            error.status,
          );
        else if (error instanceof HTTPError) ctx.json({ error: error.message }, error.status);
        else ctx.json({ error: fallback }, 500);
      }
    };
  const admin = (ctx: Context) => {
    if (ctx.user.role !== "admin")
      throw new AssistantError(403, "administrator required", "forbidden");
  };
  const load = (): Config => {
    try {
      const cfg = store.get<Config>("config") ?? ({} as Config);
      return { ...cfg, api_key: cfg.api_key ? deps.decrypt(cfg.api_key) : "" };
    } catch {
      throw new AssistantError(
        500,
        "cannot read assistant configuration",
        "configuration_unavailable",
      );
    }
  };
  const codeWorkspace =
    options.codeWorkspaceRoot ?? process.env.LIGHTMONI_CODE_WORKSPACE;
  const instrumentationRoot =
    options.instrumentationWorkspaceRoot ?? codeWorkspace;
  const instrumentation = options.instrumentationService ?? (instrumentationRoot?.trim()
    ? new InstrumentationService(instrumentationRoot, {
        now: deps.now,
        // Instrumentation plans contain before snapshots so apply can verify
        // the exact revision. Keep those snapshots encrypted at rest.
        store: {
          get: <T>(key: string) => {
            const saved = store.get<string>(key);
            return saved ? (JSON.parse(deps.decrypt(saved)) as T) : undefined;
          },
          put: (key, value) => store.put(key, deps.encrypt(JSON.stringify(value))),
        },
      })
    : undefined);
  const codeTasks = codeWorkspace?.trim()
    ? new CodeTaskService({
        workspaceRoot: codeWorkspace,
        now: deps.now,
        config: load,
        allowedCommands:
          options.codeAllowedCommands ??
          (() => {
            try {
              const value = JSON.parse(
                process.env.LIGHTMONI_CODE_CHECK_COMMANDS || "[]",
              );
              if (
                !Array.isArray(value) ||
                value.some((v: any) => typeof v !== "string")
              )
                throw Error();
              return value;
            } catch {
              throw Error(
                "LIGHTMONI_CODE_CHECK_COMMANDS must be a JSON string array",
              );
            }
          })(),
        // Code previews contain source text. Protect persisted artifacts with the master key.
        store: {
          get: <T>(key: string) => {
            const saved = store.get<string>(key);
            return saved ? (JSON.parse(deps.decrypt(saved)) as T) : undefined;
          },
          put: (key, value) =>
            store.put(key, deps.encrypt(JSON.stringify(value))),
        },
        usage: (task, owner, cfg) => {
          const recorder = new Recorder(
            store,
            "code-task",
            owner,
            "",
            task,
            store.billing(cfg),
          );
          let sequence = 0;
          return {
            record: (type, data) =>
              recorder.record({
                sequence: sequence++,
                session_id: "",
                turn_id: task,
                timestamp: now(),
                type,
                data,
              }),
            finish: (status) => recorder.finish(status),
          };
        },
      })
    : undefined;
  const requireCodeTasks = (ctx: Context) => {
    admin(ctx);
    if (!codeTasks)
      throw new AssistantError(
        503,
        "code workspace is not configured",
        "code_tasks_disabled",
      );
    return codeTasks;
  };
  const requireInstrumentation = (ctx: Context) => {
    admin(ctx);
    if (!instrumentation)
      throw new AssistantError(
        503,
        "instrumentation workspace is not configured",
        "instrumentation_disabled",
      );
    return instrumentation;
  };
  const alertProposals = options.alerts
    ? options.alertProposals ?? new AlertProposalService(deps.db, options.alerts, deps.now, deps.encrypt, deps.decrypt)
    : undefined;
  const taskProposals = options.taskProposals ?? (options.taskCenter ? new TaskProposalService(deps, options.taskCenter) : undefined);
  const sshCommands = options.machines ? new SSHCommandService(deps, options.machines) : undefined;
  const platformPlans = options.platformPlans ?? (options.platformActions ? new PlatformPlans(deps, options.platformActions) : undefined);
  const tools: Tool[] =
    options.tools ??
    [
      ...(options.operations ? operationTools(options.operations).filter(tool => !options.capabilities || !["list_operations_resources", "get_operations_run", "propose_operations_action"].includes(tool.name)) : []),
      ...(sshCommands ? sshCommandTools(sshCommands) : []),
      ...(options.machines?.hostOperations ? hostOperationTools(options.machines) : []),
      ...(platformPlans?.tools() ?? []),
      ...(options.capabilities ? options.capabilities.assistantTools() : taskProposals ? taskTools(taskProposals) : []),
      ...monitoringTools(deps, {
        ...(options.telemetry ? { telemetry: options.telemetry } : {}),
        ...(codeTasks
        ? {
            codeTask: {
              run: (input, owner, signal) =>
                codeTasks.run(input, owner, signal),
            },
          }
          : {}),
        ...(options.machines ? { machines: options.machines } : {}),
        ...(options.deployments ? { deployments: options.deployments } : {}),
        ...(instrumentation ? { instrumentation } : {}),
      }).filter(tool => !options.capabilities || !["list_tables", "describe_table", "run_query", "list_services", "get_service_deployment", "get_service_deployment_events", "propose_service_deployment", "list_managed_machines", "get_managed_machine", "get_agent_installation", "list_agent_releases", "get_agent_update", "propose_agent_install", "scan_sdk_instrumentation", "propose_sdk_instrumentation"].includes(tool.name)),
      ...(options.alerts && alertProposals
        ? alertTools(options.alerts, alertProposals).filter(tool => !options.capabilities || !(isAlertProposalTool(tool.name) || ["list_alert_rules", "get_alert_rule", "list_alert_silences", "get_alert_silence", "list_alert_groups", "get_alert_proposal"].includes(tool.name)))
        : []),
    ];
  if (
    tools.some(
      (tool, index) =>
        !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) ||
        tools.slice(0, index).some((t) => t.name === tool.name) ||
        !["read", "draft", "code"].includes(tool.effect) ||
        typeof tool.execute !== "function" ||
        !tool.schema,
    )
  )
    throw Error("invalid assistant tool");
  const connectionKey = (
    base: string,
    explicit: string,
    saved: boolean,
  ): string => {
    if (explicit || !saved) return explicit;
    const cfg = load();
    let savedBase = "";
    try {
      savedBase = canonicalBase(cfg.base_url, false);
    } catch {}
    if (!cfg.api_key || savedBase !== base)
      throw new AssistantError(
        400,
        "saved credential is unavailable for this address; enter a new API key or clear the saved key",
        "saved_key_mismatch",
      );
    return cfg.api_key;
  };
  const session = (ctx: Context): Session => {
    try {
      const value = store.get<Session>(key(ctx.user.id, ctx.params.id));
      if (value && value.user_id === ctx.user.id)
        return {
          ...value,
          messages: value.messages ?? [],
          events: value.events ?? [],
        };
    } catch {}
    throw new AssistantError(404, "assistant session not found");
  };
  const save = (session: Session): void => {
    session.updated_at = now();
    if (bytes(JSON.stringify(session)) > 2 << 20)
      throw Error("conversation storage limit reached; start a new session");
    store.put(key(session.user_id, session.id), session);
  };
  const route = "/api/v1/assistant";
  const humanSession = (ctx: Context, write = false) => {
      admin(ctx);
      const actor = deps.auth.user(ctx.req);
      if (ctx.req.headers.authorization !== undefined ||
          !ctx.req.headers.cookie?.split(";").some(part => part.trim().startsWith("lm_session=")) ||
          actor?.id !== ctx.user.id || actor.role !== "admin")
        throw new AssistantError(403, "human_admin_session_required");
      if (write) {
        try { checkRequestOrigin(ctx.req, deps.externalURL, true); }
        catch (error) {
          if (error instanceof HTTPError) throw new AssistantError(error.status, error.message);
          throw error;
        }
      }
      if (!store.hasRecord(key(ctx.user.id, ctx.params.id))) throw new AssistantError(404, "assistant session not found");
      ctx.res.setHeader("Cache-Control", "no-store");
  };
  if (sshCommands) {
    const commandRoute = route + "/sessions/:id/ssh-commands/:commandId";
    const commandSession = humanSession;
    deps.router.get(commandRoute, safe(ctx => {
      commandSession(ctx);
      ctx.json(sshCommands.review(ctx.user, ctx.params.id, ctx.params.commandId));
    }, "cannot read SSH command"));
    deps.router.get(commandRoute + "/output", safe(ctx => {
      commandSession(ctx);
      ctx.json(sshCommands.output(ctx.user, ctx.params.id, ctx.params.commandId));
    }, "cannot read SSH command output"));
    deps.router.post(commandRoute + "/apply", safe(async ctx => {
      const input = await body(ctx, ["confirm", "expected_revision", "request_id"], 1024);
      commandSession(ctx, true);
      ctx.json(sshCommands.apply(ctx.user, ctx.params.id, ctx.params.commandId, input), 202);
    }, "cannot approve SSH command"));
    deps.router.post(commandRoute + "/cancel", safe(async ctx => {
      await body(ctx, [], 1024);
      commandSession(ctx, true);
      ctx.json(sshCommands.cancel(ctx.user, ctx.params.id, ctx.params.commandId));
    }, "cannot cancel SSH command"));
    const batchRoute = route + "/sessions/:id/ssh-command-batches/:batchId";
    deps.router.get(batchRoute, safe(ctx => {
      commandSession(ctx);
      ctx.json(sshCommands.reviewBatch(ctx.user, ctx.params.id, ctx.params.batchId));
    }, "cannot read SSH command batch"));
    deps.router.post(batchRoute + "/apply", safe(async ctx => {
      const input = await body(ctx, ["confirm", "expected_revision", "request_id"], 1024);
      commandSession(ctx, true);
      ctx.json(sshCommands.applyBatch(ctx.user, ctx.params.id, ctx.params.batchId, input), 202);
    }, "cannot approve SSH command batch"));
    deps.router.post(batchRoute + "/cancel", safe(async ctx => {
      await body(ctx, [], 1024);
      commandSession(ctx, true);
      ctx.json(sshCommands.cancelBatch(ctx.user, ctx.params.id, ctx.params.batchId));
    }, "cannot cancel SSH command batch"));
  }
  if (platformPlans) {
    const planRoute = route + "/sessions/:id/platform-plans/:planId";
    deps.router.get(planRoute, safe(ctx => {
      humanSession(ctx);
      ctx.json(platformPlans.review(ctx.user, ctx.params.id, ctx.params.planId));
    }, "cannot read platform plan"));
    deps.router.post(planRoute + "/apply", safe(async ctx => {
      const input = await body(ctx, ["confirm", "expected_revision", "request_id"], 1024);
      humanSession(ctx, true);
      if (active.has(key(ctx.user.id, ctx.params.id))) throw new AssistantError(409, "Wait for the current turn to finish.");
      ctx.json(platformPlans.apply(ctx.user, ctx.params.id, ctx.params.planId, input), 202);
    }, "cannot approve platform plan"));
    deps.router.post(planRoute + "/cancel", safe(async ctx => {
      await body(ctx, [], 1024);
      humanSession(ctx, true);
      ctx.json(platformPlans.cancel(ctx.user, ctx.params.id, ctx.params.planId));
    }, "cannot cancel platform plan"));
  }
  deps.router.get(route + "/task-proposals/:id", safe((ctx) => {
    admin(ctx);
    if (!taskProposals) throw new AssistantError(503, "任务中心尚未接入");
    ctx.json(taskProposals.get(ctx.user, ctx.params.id));
  }, "无法读取任务提案"));
  deps.router.post(route + "/task-proposals/:id/apply", safe(async (ctx) => {
    admin(ctx);
    const input = await body(ctx, ["confirm"], 1024);
    if (input.confirm !== true) throw new AssistantError(400, "请明确确认任务操作");
    if (!taskProposals) throw new AssistantError(503, "任务中心尚未接入");
    ctx.json(taskProposals.apply(ctx.user, ctx.params.id));
  }, "无法应用任务提案"));
  const requireAlertProposals = () => {
    if (!alertProposals)
      throw new AssistantError(503, "告警业务能力尚未接入", "alert_controls_disabled");
    return alertProposals;
  };
  deps.router.get(
    route + "/alert-proposals/:id",
    safe((ctx) => ctx.json(requireAlertProposals().get(ctx.user, ctx.params.id)), "无法读取告警变更提案"),
  );
  deps.router.post(
    route + "/alert-proposals/:id/apply",
    safe(async (ctx) => {
      await body(ctx, [], 1024);
      ctx.json(await requireAlertProposals().apply(ctx.user, ctx.params.id, ctx.signal));
    }, "无法应用告警变更，请刷新后重试"),
  );
  deps.router.get(
    route + "/config",
    safe((ctx) => {
      const cfg = normalize(load());
      let base = cfg.base_url;
      try {
        base = canonicalBase(base, false);
      } catch {}
      const { api_key, ...view } = cfg;
      ctx.json({
        ...view,
        base_url: base,
        runtime: "mastra",
        has_key: !!api_key,
        code_tasks_enabled: !!codeTasks && ctx.user.role === "admin",
        ...(codeTasks && ctx.user.role === "admin"
          ? { code_workspace: "." }
          : {}),
      });
    }, "cannot read assistant configuration"),
  );
  deps.router.put(
    route + "/config",
    safe(async (ctx) => {
      admin(ctx);
      const old = load(),
        input = await body(
          ctx,
          [
            "base_url",
            "protocol",
            "model",
            "api_key",
            "enabled",
            "max_input_tokens",
            "max_output_tokens",
            "max_steps",
            "reasoning_effort",
            "clear_key",
          ],
          16 << 10,
        );
      for (const field of ["enabled", "clear_key"]) ensureBoolean(input[field]);
      for (const field of [
        "base_url",
        "protocol",
        "model",
        "api_key",
        "reasoning_effort",
      ])
        if (input[field] != null) text(input[field]);
      const cfg = normalize(input);
      cfg.base_url = protocolBase(cfg.base_url, cfg.protocol);
      if (!cfg.api_key && !input.clear_key) {
        if (old.api_key) {
          let oldBase = "";
          try {
            oldBase = canonicalBase(old.base_url, false);
          } catch {}
          if (oldBase !== cfg.base_url)
            throw new AssistantError(
              400,
              "a new API key or clear_key is required when changing the API base URL",
            );
        }
        cfg.api_key = old.api_key;
      }
      validate(cfg);
      const stored = { ...cfg };
      delete (stored as any).clear_key;
      try {
        if (stored.api_key) stored.api_key = deps.encrypt(stored.api_key);
      } catch {
        throw new AssistantError(500, "cannot protect assistant credential");
      }
      store.put("config", stored);
      const { api_key, ...view } = cfg;
      delete (view as any).clear_key;
      ctx.json({ ...view, runtime: "mastra", has_key: !!api_key });
    }, "cannot save assistant configuration"),
  );
  deps.router.post(
    route + "/models",
    safe(async (ctx) => {
      admin(ctx);
      ctx.json(
        await discover(
          await body(
            ctx,
            ["base_url", "api_key", "use_saved_key", "protocol"],
            16 << 10,
          ),
          ctx.signal,
          connectionKey,
        ),
      );
    }, "cannot request model directory"),
  );
  deps.router.get(
    route + "/billing",
    safe((ctx) => {
      admin(ctx);
      ctx.json(store.billing(load()));
    }, "cannot read model pricing"),
  );
  deps.router.put(
    route + "/billing",
    safe(async (ctx) => {
      admin(ctx);
      const cfg = load(),
        input = (await body(
          ctx,
          [
            "base_url",
            "protocol",
            "model",
            "currency",
            "input_price_per_million",
            "output_price_per_million",
          ],
          4096,
        )) as Billing;
      for (const field of [
        "base_url",
        "protocol",
        "model",
        "currency",
      ] as const)
        text(input[field]);
      if (!sameIdentity(input, identity(cfg)))
        throw new AssistantError(
          409,
          "model connection changed; reload pricing before saving",
        );
      if (!cfg.model?.trim() || !cfg.base_url)
        throw new AssistantError(
          400,
          "configure a model before setting prices",
        );
      if (
        !["CNY", "USD"].includes(input.currency) ||
        !validPrice(input.input_price_per_million) ||
        !validPrice(input.output_price_per_million)
      )
        throw new AssistantError(
          400,
          "prices must be between 0 and 1000000000; currency must be CNY or USD",
        );
      input.input_price_per_million ??= null;
      input.output_price_per_million ??= null;
      store.put(billingKey(input), input);
      ctx.json(input);
    }, "cannot save model pricing"),
  );
  deps.router.get(
    route + "/usage",
    safe((ctx) => {
      admin(ctx);
      const opts = usageOptions(ctx.url),
        at = deps.now(),
        bounds = usageWindow(at, opts.days, opts.timezone);
      ctx.json(
        report(
          store.list(bounds.from, bounds.to),
          at,
          opts.days,
          opts.timezone,
        ),
      );
    }, "cannot read assistant usage"),
  );
  deps.router.get(
    route + "/usage/details",
    safe((ctx) => {
      admin(ctx);
      const opts = usageOptions(ctx.url),
        bounds = usageWindow(deps.now(), opts.days, opts.timezone),
        records = store.list(bounds.from, bounds.to, opts.limit + 1);
      ctx.json({
        records: records.slice(0, opts.limit),
        limit: opts.limit,
        has_more: records.length > opts.limit,
        from: bounds.from,
        to: bounds.to,
        timezone: opts.timezone,
      });
    }, "cannot read assistant usage details"),
  );
  const statusForSession = (ctx: Context, session: { id: string; events: readonly SessionStatusEvent[] }) => {
    const currentReview = (event: SessionStatusEvent): boolean | undefined => {
      const value = event.data.value;
      if (!value || typeof value !== "object") return;
      const proposalID = value.proposal?.id ?? value.id ?? value.run?.id;
      try {
        if ((event.data.tool === SSH_COMMAND_PROPOSAL_TOOL || event.data.tool === "get_ssh_command") && sshCommands
          && ctx.user.role === "admin" && typeof proposalID === "string") {
          const command = sshCommands.get(ctx.user, session.id, proposalID);
          return (command.batch_status ?? command.status) === "awaiting_approval" && Date.parse(command.expires_at) > deps.now().getTime();
        }
        if (isAlertProposalTool(event.data.tool) && alertProposals && typeof value.proposal?.id === "string") {
          const proposal = alertProposals.get(ctx.user, value.proposal.id);
          return proposal.status === "awaiting_approval" && Date.parse(proposal.expires_at) > deps.now().getTime();
        }
        if (event.data.tool === "code_task" && codeTasks && typeof value.id === "string")
          return codeTasks.get(value.id, ctx.user)?.status === "awaiting_approval";
        if (event.data.tool === "propose_agent_install" && options.machines && typeof proposalID === "string")
          return options.machines.assistantDeployment(proposalID).status === "awaiting_approval";
        if (["propose_agent_update", "get_agent_update"].includes(event.data.tool) && options.machines?.agentUpdates && typeof value.id === "string" && typeof value.machine_id === "string") {
          const updates = options.machines.agentUpdates;
          const update = updates.assistantGet(value.machine_id, value.id);
          return update.status === "unknown" || (update.rollout_id ? updates.assistantGetRollout(update.rollout_id).status : update.status) === "awaiting_approval";
        }
        if ([PLATFORM_PROPOSAL_TOOL, "get_platform_plan"].includes(event.data.tool) && platformPlans && typeof proposalID === "string")
          return ctx.user.role === "admin" && platformPlans.read(ctx.user, session.id, proposalID).status === "awaiting_approval";
        if (["propose_agent_uninstall", "get_agent_uninstall"].includes(event.data.tool) && options.machines && typeof value.machine_id === "string" && typeof proposalID === "string")
          return ctx.user.role === "admin" && ["awaiting_approval", "unknown"].includes(options.machines.hostOperations.getUninstallation(value.machine_id, proposalID).status);
        if (event.data.tool === "get_agent_runtime_maintenance" && options.machines && ctx.user.role === "admin" &&
            typeof value.maintenance?.id === "string" && typeof value.maintenance?.machine_id === "string") {
          const { maintenance } = options.machines.assistantRuntimeMaintenance(value.maintenance.machine_id, ctx.user.id, value.maintenance.id);
          return maintenance?.status === "awaiting_approval" || maintenance?.status === "unknown";
        }
        if (["propose_agent_rollout", "group_agent_upgrades"].includes(event.data.tool) && options.machines?.agentUpdates?.assistantGetRollout && typeof proposalID === 'string')
          return options.machines.agentUpdates.assistantGetRollout(proposalID).status === 'awaiting_approval';
        if (event.data.tool === "propose_service_deployment" && options.deployments && typeof proposalID === "string")
          return options.deployments.assistantDeployment(proposalID).status === "awaiting_approval";
        if (event.data.tool === "propose_service_target_repair" && options.deployments && typeof proposalID === "string")
          return options.deployments.assistantTargetRepair(proposalID, ctx.user.id).status === "awaiting_approval";
        if (event.data.tool === 'propose_task_action' && taskProposals && typeof proposalID === 'string') {
          const proposal=taskProposals.get(ctx.user,proposalID);
          return proposal.status==='awaiting_approval'&&Date.parse(proposal.expires_at)>deps.now().getTime();
        }
        if (event.data.tool === "propose_operations_action" && options.operations && typeof proposalID === "string") {
          const run = options.operations.getRun(proposalID);
          return run.state === "awaiting_approval" && Date.parse(run.expires_at) > deps.now().getTime();
        }
      } catch { /* Keep the stored review marker if a domain record is temporarily unavailable. */ }
    };
    return sessionStatus(session, active.has(key(ctx.user.id, session.id)), currentReview);
  };
  deps.router.get(
    route + "/sessions",
    safe((ctx) => {
      const archived = ctx.url.searchParams.get('archived') === '1';
      const rawOffset = ctx.url.searchParams.get('offset') ?? '0';
      if (!/^\d{1,6}$/.test(rawOffset)) throw new AssistantError(400, 'invalid session offset');
      const offset = Number(rawOffset);
      const reads = store.sessionSummaries(`session/${ctx.user.id}/`, archived, offset, 201);
      const items = reads.slice(0, 200)
        .map((s) => ({ ...s, category: s.category ?? "", status: statusForSession(ctx, s), messages: null, events: null }));
      ctx.json({ items, next_offset: reads.length > items.length ? offset + items.length : null });
    }, "cannot list assistant sessions"),
  );
  deps.router.post(route + '/sessions/archive', safe(async (ctx) => {
    const input = await body(ctx, ['session_ids', 'archived'], 16 << 10);
    if (typeof input.archived !== 'boolean' || !Array.isArray(input.session_ids) || !input.session_ids.length || input.session_ids.length > 200
      || input.session_ids.some((id: unknown) => typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)))
      throw new AssistantError(400, 'invalid session archive selection');
    const items: Array<{id: string; archived_at: string}> = [];
    const skipped: Array<{id: string; reason: 'running' | 'unavailable'}> = [];
    deps.db.transaction(() => {
      for (const sessionID of new Set<string>(input.session_ids)) {
        const sessionKey = key(ctx.user.id, sessionID);
        if (!store.hasRecord(sessionKey)) skipped.push({id: sessionID, reason: 'unavailable'});
        else if (active.has(sessionKey)) skipped.push({id: sessionID, reason: 'running'});
        else items.push({id: sessionID, archived_at: store.setArchived(sessionKey, input.archived)});
      }
    });
    ctx.json({items, skipped});
  }, 'cannot update assistant session archive'));
  deps.router.post(
    route + "/sessions",
    safe(async (ctx) => {
      const input = await body(ctx, ["title", "category"], 4096),
        title = text(input.title).trim(),
        category = text(input.category).trim();
      if (bytes(title) > 240)
        throw new AssistantError(400, "session title is too long");
      if (bytes(category) > 32 || control(category))
        throw new AssistantError(400, "invalid session category");
      const value: Session = {
        id: id(),
        user_id: ctx.user.id,
        title: title || "新对话",
        category,
        created_at: now(),
        updated_at: now(),
        messages: [],
        events: [],
      };
      save(value);
      ctx.json(value, 201);
    }, "cannot save assistant session"),
  );
  deps.router.delete(
    route + "/categories/:category",
    safe((ctx) => {
      const category = text(ctx.params.category).trim();
      if (!category || bytes(category) > 32 || control(category))
        throw new AssistantError(400, "invalid session category");
      const sessions = store.sessions(`session/${ctx.user.id}/`);
      const skipped = sessions.filter(
        (value) =>
          (value.category ?? "").trim() === category &&
          active.has(key(ctx.user.id, value.id)),
      );
      const updates = sessions
        .filter(
          (value) =>
            (value.category ?? "").trim() === category &&
            !active.has(key(ctx.user.id, value.id)),
        )
        .map((value) => ({ ...value, category: "" }));
      deps.db.transaction(() => {
        for (const value of updates) {
          value.updated_at = now();
          store.put(key(value.user_id, value.id), value);
        }
      });
      ctx.json({
        category,
        updated_count: updates.length,
        skipped_count: skipped.length,
        skipped_session_ids: skipped.map((value) => value.id),
      });
    }, "cannot delete assistant category"),
  );
  deps.router.patch(
    route + "/categories/:category",
    safe(async (ctx) => {
      const category = text(ctx.params.category).trim();
      if (!category || bytes(category) > 32 || control(category))
        throw new AssistantError(400, "invalid session category");
      const input = await body(ctx, ["category"], 1024),
        newCategory = text(input.category).trim();
      if (!newCategory || bytes(newCategory) > 32 || control(newCategory))
        throw new AssistantError(400, "invalid session category");
      const sessions = category === newCategory
        ? []
        : store.sessions(`session/${ctx.user.id}/`);
      const skipped = sessions.filter(
        (value) =>
          (value.category ?? "").trim() === category &&
          active.has(key(ctx.user.id, value.id)),
      );
      const updates = sessions
        .filter(
          (value) =>
            (value.category ?? "").trim() === category &&
            !active.has(key(ctx.user.id, value.id)),
        )
        .map((value) => ({ ...value, category: newCategory }));
      deps.db.transaction(() => {
        for (const value of updates) {
          value.updated_at = now();
          store.put(key(value.user_id, value.id), value);
        }
      });
      ctx.json({
        category,
        new_category: newCategory,
        updated_count: updates.length,
        skipped_count: skipped.length,
        skipped_session_ids: skipped.map((value) => value.id),
      });
    }, "cannot rename assistant category"),
  );
  deps.router.patch(
    route + "/sessions/:id",
    safe(async (ctx) => {
      const sessionKey = key(ctx.user.id, ctx.params.id);
      if (active.has(sessionKey))
        throw new AssistantError(
          409,
          "cannot change a conversation while its turn is running",
        );
      const input = await body(ctx, ["title", "category"], 4096),
        value = session(ctx);
      if (input.title != null) {
        const title = text(input.title).trim();
        if (!title || bytes(title) > 240)
          throw new AssistantError(400, "session title is too long or empty");
        value.title = title;
      }
      if (input.category != null) {
        const category = text(input.category).trim();
        if (bytes(category) > 32 || control(category))
          throw new AssistantError(400, "invalid session category");
        value.category = category;
      }
      save(value);
      ctx.json(value);
    }, "cannot update assistant session"),
  );
  deps.router.delete(
    route + "/sessions/:id",
    safe((ctx) => {
      const sessionKey = key(ctx.user.id, ctx.params.id);
      if (active.has(sessionKey))
        throw new AssistantError(
          409,
          "cancel the running turn before deleting this conversation",
        );
      const value = session(ctx);
      platformPlans?.deleteSession(ctx.user.id, value.id);
      store.delete(sessionKey);
      store.deletePrefix(`attachment/${ctx.user.id}/${value.id}/`);
      ctx.json({ deleted: true });
    }, "cannot delete assistant session"),
  );
  deps.router.get(
    route + "/sessions/:id",
    safe(
      (ctx) => {
        const value = session(ctx);
        const archivedAt = store.archivedAt(key(ctx.user.id, value.id));
        ctx.json({ ...publicSession(value), ...(archivedAt ? {archived_at: archivedAt} : {}), status: statusForSession(ctx, value) });
      },
      "cannot read assistant session",
    ),
  );
  deps.router.post(
    route + "/sessions/:id/cancel",
    safe((ctx) => {
      const running = active.get(key(ctx.user.id, ctx.params.id));
      running?.controller.abort();
      ctx.json({ cancelled: !!running });
    }, "cannot cancel assistant turn"),
  );
  deps.router.post(
    route + "/sql-draft",
    safe(async (ctx) => {
      const request = readSQLDraft(await body(ctx, ["editor", "instruction", "sql", "table_id", "parameter_names"], 256 << 10));
      const config = normalize(load());
      if (!config.enabled || !config.base_url || !config.model)
        throw new AssistantError(503, "AI provider is not configured or is disabled", "model_unavailable");
      if (stopping || active.size >= concurrency)
        throw new AssistantError(429, "assistant is busy; try again shortly", "assistant_busy");

      const controller = new AbortController();
      const timeout = AbortSignal.timeout(Math.min(idleTurnTimeout, maxTurnDuration));
      const signal = AbortSignal.any([ctx.signal, controller.signal, timeout]);
      const turn = id();
      const activeKey = "sql-draft/" + turn;
      const recorder = new Recorder(store, "sql-draft", ctx.user.id, "", turn, store.billing(config));
      let release!: () => void;
      const done = new Promise<void>(resolve => { release = resolve; });
      active.set(activeKey, { controller, done });
      let sequence = 0;
      let sql: string;
      try {
        sql = await generateSQLDraft({
          request, config, deps, run, signal,
          onUsage: (type, data) => recorder.record({
            type, data, sequence: sequence++, session_id: "", turn_id: turn, timestamp: now(),
          }),
        });
        signal.throwIfAborted();
      } catch (error) {
        if (ctx.signal.aborted) {
          ctx.res.end();
          return;
        }
        if (timeout.aborted)
          throw new AssistantError(504, "SQL draft timed out", "timeout");
        if (controller.signal.aborted)
          throw new AssistantError(503, "assistant is shutting down", "assistant_busy");
        if (error instanceof AssistantError) throw error;
        if (error instanceof RuntimeError && ["context_limit", "output_limit"].includes(error.code))
          throw new AssistantError(422, error.message, error.code);
        throw new AssistantError(502, "SQL draft generation failed", "generation_failed");
      } finally {
        try {
          recorder.finish(signal.aborted ? "cancelled" : "failed");
        } catch {
          throw new AssistantError(500, "cannot persist model usage", "accounting_unavailable");
        } finally {
          active.delete(activeKey);
          release();
        }
      }
      ctx.json({ sql });
    }, "cannot generate SQL draft"),
  );
  deps.router.post(
    route + "/test-connection",
    safe(async (ctx) => {
      admin(ctx);
      let input: any;
      try {
        input = await body(
          ctx,
          [
            "base_url",
            "api_key",
            "use_saved_key",
            "protocol",
            "model",
            "reasoning_effort",
          ],
          16 << 10,
        );
        for (const field of [
          "base_url",
          "api_key",
          "protocol",
          "model",
          "reasoning_effort",
        ])
          if (input[field] != null) text(input[field]);
        ensureBoolean(input.use_saved_key);
      } catch {
        throw new AssistantError(
          400,
          "invalid model connection input",
          "invalid_input",
        );
      }
      let base: string;
      try {
        base = protocolBase(input.base_url, input.protocol);
      } catch {
        throw new AssistantError(
          400,
          "enter a valid API base URL and a concrete model protocol",
          "invalid_input",
        );
      }
      const model = text(input.model).trim(),
        explicit = text(input.api_key),
        effort = text(input.reasoning_effort) || "provider-default";
      if (
        !model ||
        bytes(model) > 200 ||
        control(model) ||
        bytes(explicit) > 4096 ||
        control(explicit)
      )
        throw new AssistantError(
          400,
          "enter a valid model and API key",
          "invalid_input",
        );
      if (!reasoning.includes(effort))
        throw new AssistantError(
          400,
          "select a supported reasoning effort",
          "invalid_input",
        );
      const cfg = normalize({
          base_url: base,
          protocol: input.protocol,
          model,
          api_key: connectionKey(base, explicit, input.use_saved_key),
          enabled: true,
          max_input_tokens: 4096,
          max_output_tokens: 256,
          max_steps: 1,
          reasoning_effort: effort,
        }),
        turn = id(),
        billing = store.billing(cfg),
        recorder = new Recorder(
          store,
          "connection-test",
          ctx.user.id,
          "",
          turn,
          billing,
        ),
        timeout = AbortSignal.timeout(options.connectionTimeout ?? 15000),
        signal = AbortSignal.any([ctx.signal, timeout]),
        started = performance.now();
      let sequence = 0,
        error: unknown;
      try {
        await run(
          {
            connection_test: true,
            system: "Connection test. Reply with OK only.",
            config: cfg,
            messages: [{ role: "user", content: "Reply with OK only." }],
            tools: [],
          },
          signal,
          undefined,
          (frame) => {
            if (
              frame.type === "event" &&
              ["turn.usage", "model.request.started"].includes(frame.name || "")
            )
              recorder.record({
                sequence: sequence++,
                session_id: "",
                turn_id: turn,
                type: frame.name!,
                timestamp: now(),
                data: frame.data || {},
              });
          },
        );
      } catch (e) {
        error = e;
      }
      try {
        recorder.finish(signal.aborted ? "cancelled" : "failed");
      } catch {
        throw new AssistantError(
          500,
          "cannot persist model usage",
          "accounting_unavailable",
        );
      }
      if (error) {
        if (
          error instanceof RuntimeError &&
          error.code === "test_budget_exceeded"
        )
          throw new AssistantError(
            422,
            "selected reasoning cannot fit the connection test output budget; no generation request was sent",
            "test_budget_exceeded",
          );
        if (error instanceof RuntimeError && error.code === "output_limit")
          throw new AssistantError(
            502,
            "model responded but exhausted the connection test output budget",
            "output_limit",
          );
        if (timeout.aborted)
          throw new AssistantError(
            504,
            "model connection test timed out",
            "timeout",
          );
        throw new AssistantError(
          502,
          "model connection failed; check the endpoint, model and credentials",
          "provider_unavailable",
        );
      }
      ctx.json({
        ok: true,
        base_url: base,
        protocol: cfg.protocol,
        model,
        latency_ms: Math.trunc(performance.now() - started),
      });
    }, "model connection failed; check the endpoint, model and credentials"),
  );
  deps.router.post(
    route + "/code-tasks",
    safe(async (ctx) => {
      const service = requireCodeTasks(ctx);
      if (stopping) throw new AssistantError(503, "assistant is stopping");
      const input = await body(
        ctx,
        [
          "task",
          "workspace",
          "allowed_paths",
          "allowed_commands",
          "max_steps",
          "timeout_ms",
        ],
        32 << 10,
      );
      validateCodeTaskInput(input);
      const result = await service.run(
        input as CodeTaskInput,
        ctx.user,
        ctx.signal,
      );
      ctx.json(result, 201);
    }, "cannot run code task"),
  );
  deps.router.get(
    "/api/v1/instrumentation-plans/:id",
    safe((ctx) => {
      const value = requireInstrumentation(ctx).read(ctx.params.id);
      if (!value) throw new AssistantError(404, "instrumentation plan not found", "not_found");
      ctx.json(value);
    }, "cannot read instrumentation plan"),
  );
  deps.router.post(
    "/api/v1/instrumentation-plans/:id/apply",
    safe(async (ctx) => {
      const service = requireInstrumentation(ctx);
      const input = await body(ctx, ["base_revision", "approval", "idempotency_key"], 32 << 10);
      if (
        typeof input.base_revision !== "string" ||
        !input.base_revision.trim() ||
        input.approval !== "apply" ||
        (input.idempotency_key != null &&
          (typeof input.idempotency_key !== "string" || input.idempotency_key.length > 128))
      )
        throw new AssistantError(400, "invalid instrumentation apply input", "invalid_input");
      try {
        ctx.json(await service.apply(ctx.params.id, {
          base_revision: input.base_revision,
          approval: "apply",
          ...(input.idempotency_key == null ? {} : { idempotency_key: input.idempotency_key }),
        }, ctx.signal));
      } catch (error) {
        const message = error instanceof Error ? error.message : "instrumentation apply failed";
        if (message === "instrumentation plan not found")
          throw new AssistantError(404, "instrumentation plan not found", "not_found");
        if (message === "revision conflict")
          throw new AssistantError(409, "instrumentation plan revision is stale; scan again", "revision_conflict");
        if (message === "approval_required")
          throw new AssistantError(403, "administrator approval is required", "approval_required");
        if (message === "authorization_revoked")
          throw new AssistantError(403, "authorization_revoked", "authorization_revoked");
        if (message === "authorization_unavailable")
          throw new AssistantError(503, "authorization_unavailable", "authorization_unavailable");
        if (message === "invalid idempotency key" || message === "invalid instrumentation plan" || message === "invalid instrumentation operation" || message === "instrumentation plan has no changes" ||
          /workspace path is outside root|symbolic link|regular file|size limit|exceeds size limit/.test(message))
          throw new AssistantError(400, message, "invalid_input");
        throw new AssistantError(409, "instrumentation plan could not be applied", "apply_conflict");
      }
    }, "cannot apply instrumentation plan"),
  );
  deps.router.get(
    route + "/code-tasks/:id",
    safe((ctx) => {
      const result = requireCodeTasks(ctx).get(ctx.params.id, ctx.user);
      if (!result) throw new AssistantError(404, "code task not found");
      ctx.json(result);
    }, "cannot read code task"),
  );
  deps.router.post(
    route + "/code-tasks/:id/apply",
    safe(async (ctx) => {
      const service = requireCodeTasks(ctx);
      try {
        ctx.json(await service.apply(ctx.params.id, ctx.user));
      } catch {
        throw new AssistantError(
          409,
          "code task cannot be applied; it may have expired or the workspace has changed",
          "code_task_conflict",
        );
      }
    }, "cannot apply code task"),
  );
  deps.router.post(
    route + "/code-tasks/:id/cancel",
    safe((ctx) => {
      ctx.json({
        cancelled: requireCodeTasks(ctx).cancel(ctx.params.id, ctx.user),
      });
    }, "cannot cancel code task"),
  );
  deps.router.post(
    route + "/sessions/:id/turns",
    safe(async (ctx) => {
      const input = await body(ctx, ["text", "context", "attachments", "request_id"], 2 << 20),
        message = text(input.text).trim(),
        requestID = text(input.request_id);
      if (input.request_id != null && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestID))
        throw new AssistantError(400, "invalid turn request_id");
      if (
        !message ||
        bytes(message) > 16000 ||
        bytes(JSON.stringify(input.context ?? null)) > 32000
      )
        throw new AssistantError(
          400,
          "message is empty or exceeds the size limit",
        );
      let value = session(ctx);
      if (requestID && value.events.some(event => event.type === "user.message" && event.data.request_id === requestID))
        throw new AssistantError(409, "turn request was already accepted", "turn_already_accepted");
      const attachments = parseAttachments(input.attachments);
      const codeWorkspace = input.context?.code_workspace;
      if (
        codeWorkspace != null &&
        (typeof codeWorkspace !== "string" ||
          !codeWorkspace.trim() ||
          codeWorkspace.length > 512)
      )
        throw new AssistantError(400, "invalid code workspace");
      const cfg = normalize(load());
      if (!cfg.enabled || !cfg.base_url || !cfg.model)
        throw new AssistantError(
          503,
          "AI provider is not configured or is disabled",
        );
      const billing = store.billing(cfg),
        sessionKey = key(ctx.user.id, value.id);
      if (active.has(sessionKey))
        throw new AssistantError(
          409,
          "this conversation already has an active turn",
        );
      if (stopping || active.size >= concurrency)
        throw new AssistantError(
          429,
          "assistant is busy; retry after another turn completes",
        );
      const controller = new AbortController(),
        signal = controller.signal,
        turn = id();
      // Idle deadline is reset by every emitted event and by running tools;
      // the duration cap never resets and always terminates long turns.
      let deadline: "idle" | "duration" | undefined,
        idleTimer = setTimeout(() => { deadline = "idle"; controller.abort(); }, idleTurnTimeout),
        lastFlow = performance.now();
      idleTimer.unref();
      const durationTimer = setTimeout(() => { deadline = "duration"; controller.abort(); }, maxTurnDuration);
      durationTimer.unref();
      const resetIdle = (): void => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => { deadline = "idle"; controller.abort(); }, idleTurnTimeout);
        idleTimer.unref();
      };
      let heartbeat: NodeJS.Timeout | undefined;
      let release!: () => void;
      const done = new Promise<void>((resolve) => {
        release = resolve;
      });
      active.set(sessionKey, { controller, done });
      try {
        value = session(ctx);
        for (const attachment of attachments) {
          store.put(`attachment/${ctx.user.id}/${value.id}/${attachment.ref.id}`, deps.encrypt(attachment.content));
        }
        ctx.res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
        });
        ctx.res.write(": connected\n\n");
        ctx.res.flushHeaders();
        // Keep proxies and browsers from reaping quiet streams; `: ping` is an
        // SSE comment, so existing parsers that only read `data:` lines ignore it.
        heartbeat = setInterval(() => {
          if (!ctx.res.headersSent || ctx.res.destroyed || ctx.res.writableEnded) return;
          if (performance.now() - lastFlow < heartbeatMs) return;
          try { ctx.res.write(": ping\n\n"); } catch { /* Client gone; emit guards the rest. */ }
          lastFlow = performance.now();
        }, Math.min(5000, heartbeatMs));
        heartbeat.unref();
        let sequence = value.events.length
            ? value.events.at(-1)!.sequence + 1
            : 0,
          lastPersist = performance.now();
        const recorder = new Recorder(
          store,
          "assistant",
          ctx.user.id,
          value.id,
          turn,
          billing,
        );
        const sshDrafts: string[] = [];
        const agentUpgrades: {machine_id: string; update_id: string}[] = [];
        let requestedRollout = false;
        const emit = (type: string, data: Record<string, any>): void => {
          resetIdle();
          lastFlow = performance.now();
          const event: Event = {
            sequence: sequence++,
            session_id: value.id,
            turn_id: turn,
            type,
            timestamp: now(),
            data,
          };
          if (type === "turn.usage" || type === "model.request.started")
            recorder.record(event);
          let stored = event;
          const previous = value.events.at(-1);
          if (
            type === "assistant.delta" &&
            previous?.type === type &&
            previous.turn_id === turn &&
            previous.data.step === data.step
          ) {
            stored = {
              ...event,
              data: {
                step: data.step,
                text: String(previous.data.text) + String(data.text),
              },
            };
            value.events.pop();
          }
          value.events.push(stored);
          if (value.events.length > 4096)
            value.events = value.events.slice(-4096);
          if (
            type !== "assistant.delta" ||
            performance.now() - lastPersist >= 250
          ) {
            save(value);
            lastPersist = performance.now();
          }
          if (!ctx.res.destroyed && !ctx.res.writableEnded)
            ctx.res.write(
              `id: ${event.sequence}\nevent: session-event\ndata: ${JSON.stringify(event)}\n\n`,
            );
        };
        value.messages.push({ role: "user", content: message, ...(attachments.length ? { attachments: attachments.map(item => item.ref) } : {}) });
        let error: unknown;
        try {
          emit("user.message", {
            text: message,
            ...(requestID ? { request_id: requestID } : {}),
            ...(attachments.length ? { attachments: attachmentMetadata(attachments.map(item => item.ref)) } : {}),
          });
          emit("turn.started", {});
          const base = structuredClone(value.messages);
          if (alertProposals) {
            const calls = new Set(base.flatMap(message => message.tool_calls?.filter(call => isAlertProposalTool(call.function.name)).map(call => call.id) ?? []));
            for (const message of base) {
              if (message.role !== "tool" || !message.tool_call_id || !calls.has(message.tool_call_id)) continue;
              try {
                const previous = JSON.parse(message.content);
                if (typeof previous.proposal?.id !== "string") continue;
                message.content = JSON.stringify({ proposal: alertProposals.get(ctx.user, previous.proposal.id) });
              } catch {
                message.content = JSON.stringify({ error: "告警提案已不可用，请查询当前配置并重新预览；不得声称已应用。" });
              }
            }
          }
          if (codeTasks && ctx.user.role === "admin") {
            const codeCalls = new Set(
              base.flatMap(
                (message) =>
                  message.tool_calls
                    ?.filter((call) => call.function.name === "code_task")
                    .map((call) => call.id) ?? [],
              ),
            );
            for (const message of base)
              if (
                message.role === "tool" &&
                message.tool_call_id &&
                codeCalls.has(message.tool_call_id)
              ) {
                try {
                  const previous = JSON.parse(message.content);
                  if (typeof previous.id !== "string") continue;
                  const current = codeTasks.get(previous.id, ctx.user);
                  message.content = JSON.stringify(
                    current
                      ? codeTaskReceipt(current)
                      : {
                          id: previous.id,
                          status: "failed",
                          summary:
                            "Code preview is expired or unavailable; create a new preview before applying.",
                        },
                  );
                } catch {
                  /* Keep unrelated or failed tool receipts intact. */
                }
              }
          }
          validateMetadata(base);
          let checkpointLength = 0;
          await run(
            {
              system: (options.system ?? SYSTEM) + (alertProposals ? `\nCurrent server time (UTC): ${now()}. Use this time for relative silence durations; clarify the timezone for ambiguous local times.\nHost-verified alert proposal states for the current session (latest 20; facts only). These statuses take precedence over old conversation summaries or UI claims; a completed status means the change was applied at applied_at, not that the resource has remained unchanged. Use get_alert_proposal to verify older IDs and get_alert_rule/get_alert_silence for current configuration:\n${JSON.stringify(alertProposals.recent(ctx.user, value.id))}` : ""),
              config: cfg,
              messages: hydrateAttachments(base, attachmentId => {
                const saved = store.get<string>(`attachment/${ctx.user.id}/${value.id}/${attachmentId}`);
                if (!saved) throw Error("assistant attachment is unavailable");
                return deps.decrypt(saved);
              }),
              summary: value.summary,
              summary_through: value.summary_through,
              context: input.context,
              tools: tools
                .filter(
                  (tool) => !(tool.adminOnly || tool.effect === "code") || ctx.user.role === "admin",
                )
                .map(({ name, description, schema }) => ({
                  name,
                  description,
                  schema,
                })),
            },
            signal,
            async (name, args) => {
              const tool = tools.find((t) => t.name === name);
              if (!tool) throw Error("this tool is not registered");
              if (tool.adminOnly) admin(ctx);
              // A running tool counts as activity even when it stays silent,
              // so the idle deadline keeps being deferred until it returns.
              const toolWatchdog = setInterval(resetIdle, heartbeatMs);
              toolWatchdog.unref();
              try {
                resetIdle();
                if (tool.effect === "code") {
                  admin(ctx);
                  // A model may narrow allowed paths/checks, but cannot switch the user's workspace.
                  const scoped = { ...args, workspace: codeWorkspace ?? "." };
                  validateCodeTaskInput(scoped);
                  return await tool.execute(scoped, signal, ctx.user, { session_id: value.id });
                }
                if (tool.name === "propose_agent_update" && args?.action === "upgrade" && requestedRollout)
                  throw new AssistantError(409, "Resolve the existing rollout or its reported blocker before proposing another upgrade.");
                if (tool.name === "propose_agent_rollout" || tool.name === "group_agent_upgrades") requestedRollout = true;
                const result = await tool.execute(args, signal, ctx.user, { session_id: value.id, turn_id: turn });
                if (tool.name === SSH_COMMAND_PROPOSAL_TOOL && typeof result?.proposal?.id === "string")
                  sshDrafts.push(result.proposal.id);
                if (tool.name === "propose_agent_update" && result?.action === "upgrade" && typeof result.id === "string" && typeof result.machine_id === "string")
                  agentUpgrades.push({machine_id: result.machine_id, update_id: result.id});
                return result;
              } finally { clearInterval(toolWatchdog); }
            },
            async (frame) => {
              if (frame.type === "compacted") {
                if (credential(frame.summary, cfg.api_key || ""))
                  throw Error("model response contained protected credentials");
                const through = frame.through ?? 0;
                if (
                  through <= (value.summary_through ?? 0) ||
                  through >= base.length ||
                  base[through].role !== "user" ||
                  !frame.summary?.trim() ||
                  bytes(frame.summary) > 8192
                )
                  throw Error("invalid assistant summary checkpoint");
                value.summary = frame.summary;
                value.summary_through = through;
              } else if (frame.type === "checkpoint") {
                const messages = frame.messages!;
                if (checkpointCredential(messages, cfg.api_key || ""))
                  throw Error("model response contained protected credentials");
                validateCheckpoint(messages, checkpointLength);
                const combined = [...base, ...omitPlatformProposalArguments(omitSSHProposalScripts(messages))];
                validateMetadata(combined);
                value.messages = structuredClone(combined);
                checkpointLength = messages.length;
                save(value);
              } else if (frame.type === "event") {
                if (credential(frame.data, cfg.api_key || ""))
                  throw Error("model response contained protected credentials");
                const data = frame.data || {};
                if (frame.name === "tool.call" && data.tool === SSH_COMMAND_PROPOSAL_TOOL)
                  emit(frame.name, { ...data, input: sshProposalInputMetadata(data.input) });
                else if (frame.name === "tool.call" && data.tool === PLATFORM_PROPOSAL_TOOL)
                  emit(frame.name, { ...data, input: platformProposalInputMetadata(data.input) });
                else emit(frame.name!, data);
              } else throw Error("unexpected assistant runtime event");
            },
          );
        } catch (e) {
          error = e;
        }
        try {
          recorder.finish(signal.aborted && !deadline ? "cancelled" : "failed");
        } catch {
          error ??= Error("cannot persist assistant usage");
        }
        if (error) {
          // Deadline aborts are failures; only a user- or shutdown-initiated
          // abort (no deadline set) counts as a cancellation.
          const cancelled = signal.aborted && !deadline,
            description = cancelled
              ? "request cancelled"
              : deadline === "idle"
                ? "assistant turn idle timeout"
                : deadline === "duration"
                  ? "assistant turn reached its maximum duration"
                  : error instanceof Error
                    ? error.message
                    : "assistant turn failed";
          for (const call of pendingTools(value.messages)) {
            value.messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: JSON.stringify({ error: description }),
            });
            try {
              emit("tool.result", {
                call_id: call.id,
                tool: call.function.name,
                status: cancelled ? "cancelled" : "error",
                value: { error: description },
              });
            } catch {}
          }
          try {
            emit(cancelled ? "turn.cancelled" : "turn.failed", {
              error: description,
            });
          } catch {}
        } else {
          const batches: Record<string, unknown> = {};
          if (sshDrafts.length > 1 && sshCommands) {
            try { batches.ssh_batch = sshCommands.createBatch(ctx.user, value.id, sshDrafts); }
            catch {
              deps.logger.warn("Could not group assistant SSH command proposals");
              batches.ssh_batch_error = true;
            }
          }
          if (agentUpgrades.length > 1 && options.machines?.agentUpdates) {
            try { batches.agent_rollout = options.machines.agentUpdates.assistantGroupUpgrades(agentUpgrades, ctx.user.id); }
            catch {
              deps.logger.warn("Could not group assistant Agent upgrade proposals");
              batches.agent_rollout_error = true;
            }
          }
          emit("turn.completed", batches);
        }
        if (!ctx.res.writableEnded) ctx.res.end();
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        clearTimeout(idleTimer);
        clearTimeout(durationTimer);
        active.delete(sessionKey);
        controller.abort();
        release();
      }
    }, "cannot run assistant turn"),
  );
  return {
    start() {
      store.recover();
      sshCommands?.start();
      platformPlans?.start();
    },
    async close() {
      stopping = true;
      for (const running of active.values()) running.controller.abort();
      await Promise.all(
        [...active.values()]
          .map((r) => r.done)
          .concat(codeTasks ? [codeTasks.close()] : [], sshCommands ? [sshCommands.close()] : [], platformPlans ? [platformPlans.close()] : []),
      );
    },
  };
}

export * from "./types.js";
