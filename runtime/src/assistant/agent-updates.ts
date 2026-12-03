import { object, text, type Tool } from "./types.js";

/** Deliberately excludes apply, commit, rollback execution and download tickets. */
export interface AgentUpdateAssistantStore {
  listReleases(): any[];
  assistantPlan(machineID: string, input: { action: "upgrade" | "rollback"; target_sha256?: string; credential_id?: string }, actorID: string, signal: AbortSignal): Promise<any>;
  assistantGet(machineID: string, updateID: string): any;
  assistantPlanRollout?(machineIDs: string[], actorID: string, signal: AbortSignal): Promise<any>;
  assistantGetRollout?(rolloutID: string): any;
  assistantGroupUpgrades?(updates: {machine_id: string; update_id: string}[], actorID: string, requireAll?: boolean): {id: string; update_ids: string[]} | undefined;
}
const string = { type: "string" };
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const admin = (user: {role?: string} | undefined) => { if (user?.role !== "admin") throw Error("administrator required"); };

export function agentUpdateTools(store: AgentUpdateAssistantStore): Tool[] {
  return [
    {
      name: "list_agent_releases", effect: "read",
      description: "List actually available Agent releases, architecture, source revision, build ID and immutable SHA256. A platform image update does not update existing host Agents. Compare build and SHA, not only version.",
      schema: schema({}),
      execute: async (input, _signal, user) => { admin(user); object(input, []); return { releases: store.listReleases() }; },
    },
    {
      name: "propose_agent_update", effect: "draft",
      description: "Prepare an Agent upgrade or rollback on one registered host. For an upgrade request covering several hosts, use propose_agent_rollout once for the entire request. Do not split a blocked rollout into individual plans. Before every update batch or single upgrade, refresh list_agent_releases and use the host architecture and published SHA256. Preparation waits up to 90 seconds for active work and uses a fixed read-only SSH probe. A changed digest can be re-evaluated once. The existing maintenance or host-task conflicts are not retryable. On agent_runtime_maintenance_pending, call get_agent_runtime_maintenance for the reported host. Use get_agent_update for existing upgrade or rollback records. Direct the administrator to the review card in this conversation.",
      schema: schema({ machine_id: string, action: { type: "string", enum: ["upgrade", "rollback"] }, target_sha256: { type: "string", pattern: "^[a-f0-9]{64}$" }, credential_id: string }, ["machine_id", "action"]),
      execute: async (input, signal, user) => {
        admin(user); object(input, ["machine_id", "action", "target_sha256", "credential_id"], ["machine_id", "action"]);
        if (input.action !== "upgrade" && input.action !== "rollback") throw Error("invalid Agent update action");
        if (input.action === "upgrade" && (typeof input.target_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.target_sha256))) throw Error("reviewed target SHA256 required");
        if (input.action === "rollback" && input.target_sha256 != null) throw Error("rollback selects the retained previous release");
        return store.assistantPlan(text(input.machine_id), { action: input.action,
          ...(input.target_sha256 == null ? {} : { target_sha256: input.target_sha256 }),
          ...(input.credential_id == null ? {} : { credential_id: text(input.credential_id) }),
        }, user!.id, signal);
      },
    },
    {
      name: "get_agent_update", effect: "read",
      description: "Read a sanitized Agent upgrade/rollback plan and result. Only succeeded proves a confirmed target; rolled_back means the update failed and the previous program was restored. Unknown requires human reconciliation and must never be reported as success. The admin UI card provides read-only reconciliation and, only when the current record permits, revision-bound human recovery; the model never approves or recovers autonomously. No SSH output, control/data credentials, tickets or raw logs are returned.",
      schema: schema({ machine_id: string, update_id: string }, ["machine_id", "update_id"]),
      execute: async (input, _signal, user) => { admin(user); object(input, ["machine_id", "update_id"], ["machine_id", "update_id"]); return store.assistantGet(text(input.machine_id), text(input.update_id)); },
    },
    ...(store.assistantPlanRollout && store.assistantGetRollout ? [
      {
        name: 'propose_agent_rollout', effect: 'draft' as const,
        description: 'Prepare one batch for all registered hosts in the upgrade request. The center pins each compatible release architecture and SHA256 after fixed read-only preflights. The administrator reviews the batch and confirms it once in this conversation. A blocked preflight identifies the affected machine. Keep the requested cohort intact unless the user asks to change it.',
        schema: schema({machine_ids:{type:'array',items:string,minItems:1,maxItems:20,uniqueItems:true}},['machine_ids']),
        execute: async (input: any, signal: AbortSignal, user?: {id:string;role:string}) => {
          admin(user); object(input,['machine_ids'],['machine_ids']);
          return store.assistantPlanRollout!(input.machine_ids,user!.id,signal);
        },
      },
      {
        name: 'get_agent_rollout', effect: 'read' as const,
        description: 'Read the exact Agent batch and per-host receipts. The conversation can review, pause, resume, or cancel the saved batch using the administrator controls.',
        schema: schema({rollout_id:string},['rollout_id']),
        execute: async (input: any, _signal: AbortSignal, user?: {id:string;role:string}) => {
          admin(user); object(input,['rollout_id'],['rollout_id']);
          return store.assistantGetRollout!(text(input.rollout_id));
        },
      },
    ] : []),
    ...(store.assistantGroupUpgrades ? [{
      name: "group_agent_upgrades", effect: "draft" as const,
      description: "When the user explicitly asks to consolidate existing pending Agent upgrades, group the exact existing plan IDs into one review batch without rerunning preflights. Resolve each original plan with get_agent_update first. This tool only prepares the batch.",
      schema: schema({updates:{type:"array",minItems:2,maxItems:20,uniqueItems:true,
        items:schema({machine_id:string,update_id:string},["machine_id","update_id"])}},["updates"]),
      execute: async (input: any, signal: AbortSignal, user?: {id:string;role:string}) => {
        admin(user); object(input, ["updates"], ["updates"]);
        if (!Array.isArray(input.updates) || input.updates.length < 2 || input.updates.length > 20)
          throw Error("select 2–20 existing upgrade plans");
        const refs = input.updates.map((value: unknown) => {
          const ref = object(value, ["machine_id","update_id"], ["machine_id","update_id"]);
          return {machine_id:text(ref.machine_id),update_id:text(ref.update_id)};
        });
        signal.throwIfAborted();
        const batch = store.assistantGroupUpgrades!(refs, user!.id, true);
        if (!batch) throw Error("no eligible upgrade batch");
        return {...batch,status:"awaiting_approval"};
      },
    }] : []),
  ];
}
