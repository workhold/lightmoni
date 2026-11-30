import { object, text, type Tool } from "./types.js";

/** Deliberately excludes apply, commit, rollback execution and download tickets. */
export interface AgentUpdateAssistantStore {
  listReleases(): any[];
  assistantPlan(machineID: string, input: { action: "upgrade" | "rollback"; target_sha256?: string; credential_id?: string }, actorID: string, signal: AbortSignal): Promise<any>;
  assistantGet(machineID: string, updateID: string): any;
  assistantPlanRollout?(machineIDs: string[], actorID: string, signal: AbortSignal): Promise<any>;
  assistantGetRollout?(rolloutID: string): any;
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
      description: "Prepare an Agent upgrade or rollback plan to approve with the card in this conversation. Waits up to 90 seconds for active work, then uses a fixed read-only SSH probe. Before every update batch or single upgrade, refresh list_agent_releases and use the host architecture and published SHA256. A rollback uses the retained previous release. If the digest changed, re-evaluate once; existing maintenance or host-task conflicts are not retryable. On agent_runtime_maintenance_pending, call get_agent_runtime_maintenance for this machine. Use get_agent_update for existing upgrade or rollback records. Tell the administrator to review and confirm in this conversation. The link is the original audit record.",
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
        description: 'Prepare the latest compatible Agent release for a named set of registered hosts. The center pins the per-host architecture and SHA256 after fixed read-only preflights. The saved batch is reviewed and confirmed in this conversation before it can run.',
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
  ];
}
