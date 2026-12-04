import type { DB } from "../shared/types.js";
import { fail } from "../shared/http.js";
export function pendingAgentRuntime(
  db: DB,
  machineID = "",
  agentID = "",
  exclude = "",
) {
  if (
    !db.get(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='machine_agent_runtime_plans'",
    )
  )
    return undefined;
  return db.get<{ id: string; machine_id: string; status: string }>(
    "SELECT id,machine_id,status FROM machine_agent_runtime_plans WHERE ((?<>'' AND machine_id=?) OR (?<>'' AND agent_id=?)) AND id!=? AND status IN ('awaiting_approval','running','verifying','unknown') ORDER BY created_at,id LIMIT 1",
    machineID,
    machineID,
    agentID,
    agentID,
    exclude,
  );
}

/** Read the same fence used by admission without refreshing or reconciling it. */
export function agentRuntimeMaintenanceReference(db: DB, machineID: string, planID?: string) {
  const machine = db.get<{ agent_id: string }>("SELECT agent_id FROM managed_machines WHERE id=?", machineID);
  if (!machine) fail(404, "host_not_found");
  const pending = planID === undefined ? pendingAgentRuntime(db, machineID, machine.agent_id) : undefined;
  const recordID = planID ?? pending?.id;
  const record = recordID ? db.get<{
    id: string; machine_id: string; agent_id: string; status: string; expires_at: string; plan_json: string;
  }>("SELECT id,machine_id,agent_id,status,expires_at,plan_json FROM machine_agent_runtime_plans WHERE id=? AND machine_id=?",
    recordID, pending?.machine_id ?? machineID) : undefined;
  if (planID !== undefined && !record) fail(404, "agent_runtime_plan_not_found");
  if (!record) return { requested_machine_id: machineID, maintenance: null };
  const { plan_json, ...reference } = record;
  let plan: { from_mode?: unknown; runtime_mode?: unknown } | null = null;
  try { plan = JSON.parse(plan_json); } catch { /* A malformed plan still has a fence record. */ }
  return {
    requested_machine_id: machineID,
    maintenance: {
      ...reference,
      ...(plan?.from_mode === "root" || plan?.from_mode === "user" ? { from_mode: plan.from_mode } : {}),
      ...(plan?.runtime_mode === "root" || plan?.runtime_mode === "user" ? { runtime_mode: plan.runtime_mode } : {}),
    },
  };
}
export function assertNoPendingAgentRuntime(
  db: DB,
  machineID = "",
  agentID = "",
  exclude = "",
) {
  if (pendingAgentRuntime(db, machineID, agentID, exclude))
    fail(
      409,
      "agent_runtime_maintenance_pending: 请先完成、取消或核对 Agent 运行权限维护",
    );
}
