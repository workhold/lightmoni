import type { Dependencies } from "../shared/types.js";
import { bytes, object, text, type Tool } from "./types.js";
import type { CodeTaskInput, CodeTaskResult } from "./code.js";
import type { User } from "../shared/types.js";
import type { ManagedMachineStore } from "../server/managed-machines.js";
import type { ServiceDeploymentStore } from "../server/service-deployments.js";
import type { InstrumentationService } from "./instrumentation.js";
import { agentUpdateTools } from "./agent-updates.js";
import { TelemetryService, type TelemetryQueryInput } from "../domains/telemetry.js";
import { normalizeDashboard, validDashboardGrid } from "../domains/dashboards.js";
const string = { type: "string" },
  obj = (properties: Record<string, any>, required: string[] = []) => ({
    type: "object",
    properties,
    required,
    additionalProperties: false,
  });
const rangeSchema = obj({ from: string, to: string }, ["from", "to"]);
const hostRecordID = { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" };
function registeredID(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value))
    throw Error("registered machine or plan ID required");
  return value;
}
export const ASSISTANT_CATALOG_BYTES = 12 << 10;
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "");

export const assistantCatalogPage = {
  offset: { type: "integer", minimum: 0, maximum: 100000 },
  limit: { type: "integer", minimum: 1, maximum: 100 },
};

/** Keep the internal model catalog small; MCP retains its full schema projection. */
export function compactAssistantCatalog(
  tables: Array<{ id: string; name: string; kind: string; services?: string[] }>,
  offset = 0,
  limit = 100,
) {
  const output = {
    tables: [] as typeof tables,
    limit,
    total: tables.length,
    truncated: false,
    next_offset: null as number | null,
    byte_limit: ASSISTANT_CATALOG_BYTES,
    byte_limited: false,
  };
  for (const { id, name, kind, services } of tables.slice(offset, offset + limit)) {
    const next = offset + output.tables.length + 1;
    const continuation = next < tables.length ? next : null;
    const summary = { id, name, kind, ...(services ? { services } : {}) };
    const fits = (entry: typeof summary) => jsonBytes({
      ...output,
      tables: [...output.tables, entry],
      byte_limited: false,
      truncated: continuation !== null,
      next_offset: continuation,
    }) <= ASSISTANT_CATALOG_BYTES;
    if (fits(summary)) {
      output.tables.push(summary);
      continue;
    }
    output.byte_limited = true;
    if (output.tables.length) break;
    output.tables.push({ id, name, kind });
  }
  const next = offset + output.tables.length;
  output.next_offset = next < tables.length ? next : null;
  output.truncated = output.next_offset !== null;
  return output;
}
const querySchema = obj(
  { refId: string, sql: string, params: { type: "object" } },
  ["refId", "sql"],
);
export interface MonitoringToolOptions {
  telemetry?: TelemetryService;
  codeTask?: {
    run(
      input: CodeTaskInput,
      owner: User,
      signal: AbortSignal,
    ): Promise<CodeTaskResult>;
  };
  machines?: ManagedMachineStore;
  deployments?: ServiceDeploymentStore;
  instrumentation?: InstrumentationService;
}
export function codeTaskReceipt(
  result: CodeTaskResult,
): CodeTaskResult & { diff_available: boolean; changed_file_count: number } {
  return {
    ...result,
    diff: "",
    diff_available: !!result.diff,
    changed_files: result.changed_files
      .slice(0, 20)
      .map((path) => path.slice(0, 512)),
    changed_file_count: result.changed_files.length,
    steps: result.steps.slice(-64),
    checks: result.checks
      .slice(-16)
      .map((check) => ({ ...check, output: check.output.slice(0, 512) })),
  };
}
export function monitoringTools(
  deps: Dependencies,
  options: MonitoringToolOptions = {},
): Tool[] {
  const telemetry = options.telemetry ?? new TelemetryService(deps);
  const tools: Tool[] = [
    {
      name: "list_tables",
      description:
        "List compact telemetry table identities, kinds and services for target selection. Use next_offset to read more tables. Use describe_table for columns. If the UI context already selects a table, skip this tool and call describe_table directly.",
      effect: "read",
      schema: obj(assistantCatalogPage),
      execute: async (input, signal) => {
        object(input, ["offset", "limit"]);
        const { offset = 0, limit = 100 } = input;
        if (!Number.isInteger(offset) || offset < 0 || offset > 100000 || !Number.isInteger(limit) || limit < 1 || limit > 100)
          throw Error("invalid catalog page");
        return compactAssistantCatalog(await telemetry.list(signal), offset, limit);
      },
    },
    {
      name: "describe_table",
      description:
        "Read the columns and services of one known telemetry table. Accepts the table name or stable id.",
      effect: "read",
      schema: obj({ table: string }, ["table"]),
      execute: async (input, signal) => {
        object(input, ["table"]);
        return telemetry.describe(text(input.table), signal);
      },
    },
    {
      name: "run_query",
      description:
        "Execute one bounded read-only ClickHouse query. Prefer one verified table per call and simple aggregates; do not UNION tables. Include $__timeFilter(column) with a verified time column and supply an explicit UTC half-open range. Verify selected, grouped and ordered columns. After a validation error, make one targeted correction rather than speculative rewrites. Results are row and byte bounded; truncation is explicit.",
      effect: "read",
      schema: obj(
        {
          sql: string,
          range: rangeSchema,
          interval_ms: { type: "integer", minimum: 1 },
          params: { type: "object" },
        },
        ["sql", "range", "interval_ms"],
      ),
      execute: async (input, signal) => {
        object(input, ["sql", "range", "interval_ms", "params"]);
        return telemetry.query(input as TelemetryQueryInput, signal, "assistant");
      },
    },
    {
      name: "draft_dashboard",
      description:
        "Propose a reviewable dashboard draft. This tool does NOT save it. Include concrete queries over verified tables; users will preview and explicitly save through the dashboard editor.",
      effect: "draft",
      schema: obj(
        {
          title: string,
          description: string,
          panels: {
            type: "array",
            maxItems: 12,
            items: obj(
              {
                id: string,
                title: string,
                type: {
                  type: "string",
                  enum: [
                    "timeseries",
                    "bar",
                    "pie",
                    "stat",
                    "table",
                    "heatmap",
                    "gauge",
                  ],
                },
                queries: { type: "array", items: querySchema },
                options: { type: "object" },
                grid: obj({
                  x: { type: "integer", minimum: 0, maximum: 10 },
                  y: { type: "integer", minimum: 0 },
                  w: { type: "integer", minimum: 2, maximum: 12, description: "The sum of x and w must be at most 12." },
                  h: { type: "integer", minimum: 3, maximum: 40 },
                }),
              },
              ["title", "type", "queries"],
            ),
          },
        },
        ["title", "panels"],
      ),
      execute: async (input) => {
        object(input, ["title", "description", "panels"]);
        const title = text(input.title),
          description = text(input.description);
        if (
          !title.trim() ||
          bytes(title) > 200 ||
          bytes(description) > 2000 ||
          !Array.isArray(input.panels) ||
          input.panels.length < 1 ||
          input.panels.length > 12
        )
          throw Error("draft requires a title and 1 to 12 panels");
        const panels = input.panels.map((panel: any) => {
          object(panel, ["id", "title", "type", "queries", "options", "grid"]);
          if (
            ![
              "timeseries",
              "bar",
              "pie",
              "stat",
              "table",
              "heatmap",
              "gauge",
            ].includes(panel.type) ||
            !text(panel.title).trim() ||
            !Array.isArray(panel.queries) ||
            !panel.queries.length ||
            panel.queries.length > 8
          )
            throw Error(
              "every panel needs a supported visualization, title and queries",
            );
          for (const query of panel.queries) {
            object(query, ["refId", "sql", "params"]);
            if (
              !text(query.refId) ||
              !text(query.sql).trim() ||
              bytes(query.sql) > 16000
            )
              throw Error("every draft query requires refId and SQL");
          }
          if (
            panel.options != null &&
            (typeof panel.options !== "object" || Array.isArray(panel.options))
          )
            throw Error("invalid tool input");
          const { grid, ...fields } = panel;
          return validDashboardGrid(grid) ? { ...fields, grid } : fields;
        });
        const dashboard = normalizeDashboard({ title, description, panels });
        const draft = { title: dashboard.title, description: dashboard.description, panels: dashboard.panels };
        return { draft, saved: false, requires_review: true };
      },
    },
  ];
  if (options.instrumentation) {
    const instrumentation = options.instrumentation;
    tools.push({
      name: "scan_sdk_instrumentation",
      description:
        "Read-only scan of an authorized workspace for languages, frameworks, LightMoni SDK usage and likely request/error boundaries. It never executes project code or writes files; use code_task later for a reviewable diff.",
      effect: "read",
      schema: obj({ workspace: { type: "string", maxLength: 512 } }, ["workspace"]),
      execute: async (input, signal, user) => {
        if (!user || user.role !== "admin") throw Error("administrator required");
        object(input, ["workspace"], ["workspace"]);
        return instrumentation.scan(text(input.workspace), signal);
      },
    });
    tools.push({
      name: "propose_sdk_instrumentation",
      description:
        "Generate a structured, reviewable LightMoni SDK instrumentation plan for an authorized workspace. It may include patch previews, risks and validation steps, but it never writes files, executes project code, installs dependencies or applies a change. Run scan_sdk_instrumentation first when possible and include the returned workspace context.",
      effect: "draft",
      schema: obj(
        {
          workspace: { type: "string", minLength: 1, maxLength: 512 },
          intent: { type: "string", minLength: 2, maxLength: 2000 },
          base_revision: { type: "string", maxLength: 128 },
          service: { type: "string", maxLength: 200 },
          env: { type: "string", maxLength: 200 },
          mode: { type: "string", enum: ["direct"] },
          table: { type: "string", maxLength: 200 },
          metric: { type: "string", maxLength: 200 },
        },
        ["workspace", "intent"],
      ),
      execute: async (input, signal, user) => {
        if (!user || user.role !== "admin") throw Error("administrator required");
        object(
          input,
          ["workspace", "intent", "base_revision", "service", "env", "mode", "table", "metric"],
          ["workspace", "intent"],
        );
        const workspace = text(input.workspace).trim();
        const intent = text(input.intent).trim();
        if (!workspace || workspace.length > 512 || !intent || intent.length > 2000)
          throw Error("workspace and intent are required");
        if (input.base_revision != null && (typeof input.base_revision !== "string" || input.base_revision.length > 128 || !input.base_revision.trim()))
          throw Error("invalid tool input");
        for (const field of ["service", "env", "table", "metric"] as const) {
          if (input[field] != null && (typeof input[field] !== "string" || input[field].length > 200))
            throw Error("invalid tool input");
        }
        if (input.mode != null && input.mode !== "direct")
          throw Error("invalid tool input");
        return instrumentation.propose(
          {
            workspace,
            intent,
            ...(input.base_revision == null ? {} : { base_revision: text(input.base_revision).trim() }),
            ...(input.service == null ? {} : { service: text(input.service).trim() }),
            ...(input.env == null ? {} : { env: text(input.env).trim() }),
            ...(input.mode == null ? {} : { mode: input.mode }),
            ...(input.table == null ? {} : { table: text(input.table).trim() }),
            ...(input.metric == null ? {} : { metric: text(input.metric).trim() }),
          },
          signal,
        );
      },
    });
  }
  if (options.deployments) {
    const deployments = options.deployments;
    tools.push(
      {
        name: "check_service_target",
        description: "Read the registered service target's real Systemd Unit, entrypoint, release directory and current version using the native fixed host preflight. Waits up to 60 seconds for the same job. Reuses a current result by default; set refresh only for a new observation after a reported correction. A queued or running result is not ready. Only a completed, current, ready result can support deployment. Requires an administrator.",
        effect: "read",
        schema: obj({ service_id: string, target_id: string, refresh: { type: "boolean" } }, ["service_id", "target_id"]),
        execute: async (input, signal, user) => {
          if (user?.role !== "admin") throw Error("administrator required");
          object(input, ["service_id", "target_id", "refresh"], ["service_id", "target_id"]);
          if (input.refresh !== undefined && typeof input.refresh !== "boolean") throw Error("invalid refresh");
          return deployments.assistantPreflight({ service_id: text(input.service_id), target_id: text(input.target_id), refresh: input.refresh }, user.id, signal);
        },
      },
      {
        name: "list_services",
        description: "List registered business services and repository metadata. This is read-only and never exposes credentials.",
        effect: "read",
        schema: obj({}),
        execute: async (input, _signal, user) => {
          if (!user || user.role !== "admin") throw Error("administrator required");
          object(input, []);
          return { services: deployments.assistantServices() };
        },
      },
      {
        name: "propose_service_target_repair",
        description: "Prepare an administrator review for a wrong registered Systemd Unit or release directory confirmed by a fresh failed host preflight. Use the observed preflight ID and an exact value supplied by the administrator or recorded in a verified successful deployment for this same target. It does not apply the change or run a host command. One approval saves the target configuration and queues its native signed read-only verification.",
        effect: "draft",
        schema: obj({ service_id: string, target_id: string, preflight_id: string, unit: { ...string, maxLength: 128 }, release_directory: { ...string, maxLength: 1024 } }, ["service_id", "target_id", "preflight_id"]),
        execute: async (input, _signal, user) => {
          if (user?.role !== "admin") throw Error("administrator required");
          object(input, ["service_id", "target_id", "preflight_id", "unit", "release_directory"], ["service_id", "target_id", "preflight_id"]);
          if (input.unit === undefined && input.release_directory === undefined) throw Error("missing corrected target configuration");
          return deployments.assistantProposeTargetRepair({
            service_id: text(input.service_id), target_id: text(input.target_id), preflight_id: text(input.preflight_id),
            ...(input.unit === undefined ? {} : { unit: text(input.unit) }),
            ...(input.release_directory === undefined ? {} : { release_directory: text(input.release_directory) }),
          }, user.id);
        },
      },
      {
        name: "get_service_target_repair",
        description: "Read the saved target repair and exact follow-up host preflight by repair ID. A saved configuration, queued preflight, or old result does not establish current readiness. Requires a completed current verification with ready=true before preparing deployment.",
        effect: "read",
        schema: obj({ repair_id: string }, ["repair_id"]),
        execute: async (input, _signal, user) => {
          if (user?.role !== "admin") throw Error("administrator required");
          object(input, ["repair_id"], ["repair_id"]);
          return deployments.assistantTargetRepair(text(input.repair_id), user.id);
        },
      },
      {
        name: "propose_service_deployment",
        description: "Create an approval-ready deployment plan for an existing service target and ready release. It does not install an Agent, run SSH, execute shell, or start a service.",
        effect: "draft",
        schema: obj({ service_id: string, target_id: string, release_id: string }, ["service_id", "target_id", "release_id"]),
        execute: async (input, _signal, user) => {
          if (!user || user.role !== "admin") throw Error("administrator required");
          object(input, ["service_id", "target_id", "release_id"], ["service_id", "target_id", "release_id"]);
          return deployments.assistantPlan({ service_id: text(input.service_id), target_id: text(input.target_id), release_id: text(input.release_id) }, user.id);
        },
      },
      {
        name: "get_service_deployment",
        description: "Read a sanitized business deployment plan or receipt. Never infer success from a draft or from model text.",
        effect: "read",
        schema: obj({ deployment_id: string }, ["deployment_id"]),
        execute: async (input, _signal, user) => {
          if (!user || user.role !== "admin") throw Error("administrator required");
          object(input, ["deployment_id"], ["deployment_id"]);
          return deployments.assistantDeployment(text(input.deployment_id));
        },
      },
      {
        name: "get_service_deployment_events",
        description: "Read the sanitized append-only timeline for a business deployment. Events show observed centre state transitions and never prove that a host action completed.",
        effect: "read",
        schema: obj({ deployment_id: string }, ["deployment_id"]),
        execute: async (input, _signal, user) => {
          if (!user || user.role !== "admin") throw Error("administrator required");
          object(input, ["deployment_id"], ["deployment_id"]);
          return { deployment_id: text(input.deployment_id), events: deployments.assistantDeploymentEvents(text(input.deployment_id)) };
        },
      },
    );
  }
  if (options.machines) {
    const machines = options.machines;
    if (machines.agentUpdates) tools.push(...agentUpdateTools(machines.agentUpdates));
    tools.push(
      {
        name: "list_managed_machines",
        description:
          "List administrator-managed host metadata and LightMoni Agent status. This never returns SSH usernames' secrets, private keys, passwords, host keys, or command output.",
        effect: "read",
        schema: obj({}),
        execute: async (_input, _signal, user) => {
          if (!user || user.role !== "admin") throw Error("administrator required");
          object(_input, []);
          return { machines: machines.assistantList() };
        },
      },
      {
        name: "get_managed_machine",
        description:
          "Read one managed host's metadata and Agent status by platform machine ID. Secrets are never returned.",
        effect: "read",
        schema: obj({ machine_id: string }, ["machine_id"]),
        execute: async (input, _signal, user) => {
          if (!user || user.role !== "admin") throw Error("administrator required");
          object(input, ["machine_id"]);
          return machines.assistantGet(text(input.machine_id));
        },
      },
      {
        name: "diagnose_managed_machine_ssh",
        description:
          "Observe a registered Linux host now over SSH, even when its Agent is offline or a runtime maintenance record is pending. The center uses the machine's default reusable credential and a fixed read-only probe. Returns root filesystem usage, available memory, one-minute load and Agent, Agent helper and Docker systemd states. First resolve the exact registered machine_id. Missing or unknown values are unavailable evidence.",
        effect: "read",
        schema: obj({ machine_id: hostRecordID }, ["machine_id"]),
        execute: async (input, signal, user) => {
          if (!user?.id || user.role !== "admin") throw Error("administrator required");
          object(input, ["machine_id"], ["machine_id"]);
          return machines.diagnoseSSH(registeredID(input.machine_id), user.id, signal);
        },
      },
      {
        name: "get_agent_runtime_maintenance",
        description:
          "Read the Agent runtime permission maintenance fence for an exact registered machine_id and its bound Agent. For an existing record, use its own machine_id and plan_id. If an upgrade or rollout is blocked by agent_runtime_maintenance_pending, read the affected targets to locate the original fence. The administrator can review, confirm or cancel an unexecuted plan, or verify an unknown result via SSH using the inline card. This tool only reads the center ledger.",
        effect: "read",
        schema: obj({ machine_id: hostRecordID, plan_id: hostRecordID }, ["machine_id"]),
        execute: async (input, signal, user) => {
          if (!user?.id || user.role !== "admin") throw Error("administrator required");
          object(input, ["machine_id", "plan_id"], ["machine_id"]);
          signal.throwIfAborted();
          return machines.assistantRuntimeMaintenance(registeredID(input.machine_id), user.id,
            Object.hasOwn(input, "plan_id") ? registeredID(input.plan_id) : undefined);
        },
      },
      {
        name: "check_managed_machine_ssh",
        description:
          "Run fixed read-only Agent installation checks over pinned SSH. By default, selection=auto checks registered root accounts first, then other valid accounts, continuing after connection, authentication or insufficient-privilege failures and recording every attempt. A username never proves privileges. Use selection=manual with one explicit credential_id to check only that account. Auto mode forbids credential_id. Returns the selected account, attempts, actual root/sudo state and Linux/systemd/dependency/platform checks. No arbitrary commands or secrets. This never installs anything, changes the default account or retries a dispatched installation. Use the successful fresh check_id to propose a pinned installation for human review.",
        effect: "read",
        schema: obj({ machine_id: string, selection: { type: "string", enum: ["auto", "manual"], default: "auto" }, credential_id: string }, ["machine_id"]),
        execute: async (input, signal, user) => {
          if (!user || user.role !== "admin") throw Error("administrator required");
          object(input, ["machine_id", "selection", "credential_id"]);
          const selection = input.selection == null ? "auto" : text(input.selection);
          if (selection !== "auto" && selection !== "manual") throw Error("invalid installation account selection");
          if ((selection === "auto" && input.credential_id != null) || (selection === "manual" && input.credential_id == null)) throw Error("manual selection requires credential_id; auto selection forbids it");
          const check = await machines.installationPreflight(text(input.machine_id), {
            selection,
            ...(input.credential_id == null ? {} : { credential_id: text(input.credential_id) }),
          }, user.id, signal);
          return { ...check, observation_scope: "agent_installation_preflight" };
        },
      },
      {
        name: "propose_agent_install",
        description:
          "Persist a reviewable LightMoni Agent installation plan using a successful fresh check_id from check_managed_machine_ssh and its observed architecture. runtime_mode defaults to root, meaning complete management with the same-release managed root helper; use user for monitoring-only mode without the helper or custom script tasks. The resident network Agent always runs as the non-root lightmoni-agent account in both modes. SSH login identity is separate and requires root or non-interactive sudo for lifecycle maintenance. Return the review_url to the administrator. This only drafts a fixed plan; it does not connect by SSH, execute commands, reveal credentials, or install anything. The administrator must confirm in the host management page.",
        effect: "draft",
        schema: obj(
          {
            machine_id: string,
            check_id: string,
            version: string,
            arch: { type: "string", enum: ["amd64", "arm64"] },
            runtime_mode: { type: "string", enum: ["root", "user"], default: "root" },
            initial_label_id: string,
          },
          ["machine_id", "check_id", "version", "arch"],
        ),
        execute: async (input, _signal, user) => {
          if (!user || user.role !== "admin") throw Error("administrator required");
          object(input, ["machine_id", "check_id", "version", "arch", "runtime_mode", "initial_label_id"]);
          const runtimeMode = input.runtime_mode === undefined ? "root" : input.runtime_mode;
          if (runtimeMode !== "root" && runtimeMode !== "user") throw Error("invalid_agent_runtime_mode");
          return machines.assistantPlan(text(input.machine_id), {
            check_id: text(input.check_id),
            version: text(input.version),
            arch: text(input.arch),
            runtime_mode: runtimeMode,
            initial_label_id: input.initial_label_id == null ? "" : text(input.initial_label_id),
          }, user.id);
        },
      },
      {
        name: "get_agent_installation",
        description:
          "Read a sanitized Agent installation plan or receipt by deployment ID. Never claim installation succeeded unless the receipt status is succeeded.",
        effect: "read",
        schema: obj({ deployment_id: string }, ["deployment_id"]),
        execute: async (input, _signal, user) => {
          if (!user || user.role !== "admin") throw Error("administrator required");
          object(input, ["deployment_id"]);
          return machines.assistantDeployment(text(input.deployment_id));
        },
      },
    );
  }
  if (options.codeTask) {
    tools.push({
      name: "code_task",
      description:
        "Prepare a lightweight script or code change in an isolated workspace. The result is a reviewable diff and test receipt; it never applies changes automatically.",
      effect: "code",
      schema: obj(
        {
          task: { type: "string", minLength: 2, maxLength: 12000 },
          workspace: { type: "string", minLength: 1, maxLength: 512 },
          allowed_paths: { type: "array", items: string, maxItems: 128 },
          allowed_commands: { type: "array", items: string, maxItems: 16 },
          max_steps: { type: "integer", minimum: 1, maximum: 12 },
          timeout_ms: { type: "integer", minimum: 1000, maximum: 120000 },
        },
        ["task", "workspace"],
      ),
      execute: async (input, signal, user) => {
        if (!user || user.role !== "admin")
          throw Error("code task requires an administrator");
        object(
          input,
          [
            "task",
            "workspace",
            "allowed_paths",
            "allowed_commands",
            "max_steps",
            "timeout_ms",
          ],
          ["task", "workspace"],
        );
        const result = await options.codeTask!.run(
          input as CodeTaskInput,
          user as User,
          signal,
        );
        // Keep the private Mastra tool channel below 128 KiB. The authenticated
        // UI fetches the full preview by ID; source diffs need not return to the model.
        return codeTaskReceipt(result);
      },
    });
  }
  return tools;
}
