import { ordinaryReadOnlyJob } from "../shared/ordinary-agent-jobs.js";
import { supportsSSHOnce } from '../shared/ssh-once-readiness.js';
import { assertNoDockerInstallation, pendingDockerInstallation } from './machine-docker-guard.js';
import { id, token } from "../shared/crypto.js";
import { dockerJobAction, dockerJobTargetSQL, dockerReceipt, safeDockerCode } from '../shared/docker-jobs.js';
import {hostDockerJobAction,hostDockerCode,hostDockerReadOnly,hostDockerReceipt,hostDockerBatchProgress} from '../shared/host-docker.js';
import { fail, HTTPError } from "../shared/http.js";
import type { Context, Dependencies, Handler, Module } from "../shared/types.js";
import type { AgentCredentialStore } from "./agent-credentials.js";
import { assertAgentActive, createAgentLifecycleSchema } from "./agent-lifecycle.js";
import { assertNoPendingAgentUpdate, hasPendingAgentUpdate } from "./machine-agent-updates-guard.js";
import { assertNoPendingMachineInstallation, hasInstallationTable, pendingMachineInstallation, unresolvedInstallationSQL } from "./machine-installations-guard.js";
import { assertManagedJobAdmission, assertNoPrivilegedExecution, hasPrivilegedExecution } from "./privileged-execution-guard.js";

/**
 * Durable, pull based execution jobs.  A job is immutable after enqueue: the
 * Agent can only lease it and report an event/result for the exact actions
 * that the centre stored.  This module intentionally does not execute host
 * commands; that boundary belongs to the Agent capability executor.
 */
export type AgentJobState =
  | "queued"
  | "leased"
  | "accepted"
  | "preflighting"
  | "staging"
  | "activating"
  | "verifying"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "unknown";

export type AgentJobEventPhase = Exclude<AgentJobState, "queued" | "leased">;

export interface AgentJobInput {
  agentID: string;
  deploymentID: string;
  operationID: string;
  actions: unknown[];
  capabilities?: string[];
  target?: Record<string, unknown>;
  expiresInSeconds?: number;
  /** Read-only observation (inspect/logs): exempt from the managed write
   * admission fence so unknown outcomes can always be re-verified (SDD214). */
  readOnlyObservation?: boolean;
}

export interface AgentJobUpdate {
  agentID: string;
  deploymentID: string;
  operationID: string;
  jobID: string;
  phase: AgentJobEventPhase;
  code: string;
  healthVerified?: boolean;
  previousState?: AgentJobState;
  snapshot?: Record<string, unknown>;
}

export interface AgentJobStore {
  enqueue(input: AgentJobInput): Record<string, any>;
  setPrivilegedReadiness?(check: (agentID: string) => void): void;
  expireLeases?():void;
  setPrivilegedCancellation?(cancel: (jobID:string,actor:string)=>void):void;
  setSSHOnly?():void;
  supportsSSHOnce(agentID:string):boolean;
  failQueuedSSH?(jobID:string,code:string):Record<string,any>;
  leasePrivileged?(jobID: string, leaseID: string, expiresAt: string): Record<string, any>;
  claim(agentID: string, capabilities: string[], receiptCursor?: string, requestedJobID?: string): Record<string, any> | null;
  event(agentID: string, jobID: string, input: Record<string, any>): Record<string, any>;
  result(agentID: string, jobID: string, input: Record<string, any>): Record<string, any>;
  cancel(jobID: string, actor: string): Record<string, any>;
  /** Cancel only an unclaimed job belonging to this deployment operation. */
  cancelQueuedDeployment(deploymentID: string, operationID: string, actor: string): Record<string, any>;
  get(jobID: string): Record<string, any>;
  /** Internal synchronous observer; invoked inside the job's SQLite transaction. */
  onUpdate(listener: (update: AgentJobUpdate) => void): () => void;
}

const MAX_JSON_BYTES = 128 << 10;
const MAX_SUMMARY_BYTES = 1000;
const LEASE_SECONDS = 45;
const JOB_SECONDS = 15 * 60;
const CAPABILITY = /^[a-z][a-z0-9_.-]{0,63}$/;
const STATES = new Set<AgentJobState>([
  "queued", "leased", "accepted", "preflighting", "staging", "activating", "verifying",
  "succeeded", "failed", "cancelled", "unknown",
]);
const EVENT_PHASES = new Set<AgentJobEventPhase>([
  "accepted", "preflighting", "staging", "activating", "verifying", "succeeded", "failed", "cancelled", "unknown",
]);
const terminal = (state: AgentJobState) => ["succeeded", "failed", "cancelled", "unknown"].includes(state);
const EVENT_ORDER: Partial<Record<AgentJobEventPhase, number>> = { accepted: 0, preflighting: 1, staging: 1, activating: 2, verifying: 3 };
const readOnlyPreflight = (job: any) => {
  try {
    const actions = JSON.parse(job.actions_json || "[]"), caps = JSON.parse(job.capabilities_json || "[]");
    return actions.length === 1 && actions[0]?.kind === "systemd_probe" && /^[a-f0-9]{32}$/.test(actions[0]?.preflightID ?? "")
      && /^[a-f0-9]{64}$/i.test(actions[0]?.targetRevision ?? "") && caps.length === 1 && caps[0] === "systemd.probe";
  } catch { return false; }
};
const preflightAction = (job: any) => {
  try {
    const actions = JSON.parse(job.actions_json || "[]"), caps = JSON.parse(job.capabilities_json || "[]");
    return actions.length === 1 && actions[0]?.kind === "systemd_probe" && caps.length === 1 && caps[0] === "systemd.probe" ? actions[0] : undefined;
  } catch { return undefined; }
};
const preflightSnapshot = (input: any, job: any, now: Date) => {
  const value = input?.preflight;
  if (!value || value.provider !== "systemd" || typeof value.ready !== "boolean"
    || typeof value.systemd_available !== "boolean" || typeof value.unit_exists !== "boolean"
    || typeof value.entrypoint_matches !== "boolean" || typeof value.current_pointer_valid !== "boolean"
    || typeof value.filesystem_check_supported !== "boolean"
    || typeof value.release_directory_exists !== "boolean" || typeof value.release_directory_writable !== "boolean"
    || !(value.enabled === true || value.enabled === false || value.enabled === "unknown")
    || !["enabled", "enabled-runtime", "disabled", "static", "indirect", "masked", "masked-runtime", "linked", "linked-runtime", "alias", "generated", "transient", "unknown"].includes(value.unit_file_state)
    || !["active", "reloading", "inactive", "failed", "activating", "deactivating", "maintenance", "refreshing", "unknown"].includes(value.active_state)
    || typeof value.current_version !== "string" || (value.current_version !== "" && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.current_version))
    || typeof value.observed_at !== "string" || !Number.isFinite(Date.parse(value.observed_at))) return undefined;
  const action = preflightAction(job), observedAt = Date.parse(value.observed_at);
  const createdAt = Date.parse(job.created_at);
  if (!action || value.preflight_id !== action.preflightID || value.target_revision !== action.targetRevision
    || !Number.isFinite(createdAt) || observedAt < createdAt - 60_000 || observedAt > now.getTime() + 60_000) return undefined;
  const ready = value.filesystem_check_supported && value.systemd_available && value.unit_exists && ["active", "inactive"].includes(value.active_state)
    && !["masked", "masked-runtime"].includes(value.unit_file_state)
    && value.release_directory_exists && value.release_directory_writable
    && value.entrypoint_matches && value.current_pointer_valid;
  if (value.ready !== ready) return undefined;
  return {
    health: { healthy: true },
    preflight: {
      provider: "systemd", ready, systemd_available: value.systemd_available,
      unit_exists: value.unit_exists, active_state: value.active_state, enabled: value.enabled, unit_file_state: value.unit_file_state,
      entrypoint_matches: value.entrypoint_matches, current_pointer_valid: value.current_pointer_valid,
      release_directory_exists: value.release_directory_exists,
      filesystem_check_supported: value.filesystem_check_supported, release_directory_writable: value.release_directory_writable,
      current_version: value.current_version, observed_at: new Date(value.observed_at).toISOString(),
      preflight_id: action.preflightID, target_revision: action.targetRevision,
    },
  };
};
const safePreflightCode = (code: string) => new Set([
  "job_expired", "capability_denied", "invalid_preflight_result", "systemd_failed",
  "execution_cancelled", "execution_failed", "unknown_execution_result", "prerequisites_missing",
]).has(code) ? code : "preflight_failed";

const object = (value: unknown, field: string): Record<string, any> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, `invalid ${field}`);
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_JSON_BYTES) fail(413, `${field} is too large`);
  return value as Record<string, any>;
};
const text = (value: unknown, field: string, max = 256, required = true) => {
  if (value == null && !required) return "";
  if (typeof value !== "string" || (required && !value.trim()) || Buffer.byteLength(value) > max)
    fail(400, `invalid ${field}`);
  return value.trim();
};
const eventSummary = (value: unknown) => text(value ?? "", "summary", MAX_SUMMARY_BYTES, false);
const iso = (deps: Dependencies, date = deps.now()) => date.toISOString();
const json = (value: unknown) => JSON.stringify(value ?? {});

function view(row: any): Record<string, any> {
  return {
    id: row.id,
    agent_id: row.agent_id,
    execution_principal: row.execution_principal,
    deployment_id: row.deployment_id,
    operation_id: row.operation_id,
    state: row.state,
    issued_at: row.issued_at,
    expires_at: row.expires_at,
    lease_expires_at: row.lease_expires_at || "",
    lease_id: row.lease_id || "",
    capabilities: JSON.parse(row.capabilities_json || "[]"),
    actions: JSON.parse(row.actions_json || "[]"),
    target: JSON.parse(row.target_json || "{}"),
    attempts: row.attempts || 0,
    receipt: JSON.parse(row.receipt_json || "{}"),
  };
}

export function registerAgentJobs(
  deps: Dependencies,
  options: { agentCredentials?: AgentCredentialStore; expirySweepIntervalMs?: number } = {},
): Module & AgentJobStore {
  const { db, router } = deps;
  const transact = <T>(work:()=>T):T => db.native.isTransaction ? work() : db.transaction(work);
  createAgentLifecycleSchema(db);
  const updateListeners = new Set<(update: AgentJobUpdate) => void>();
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  const notify = (job: any, phase: AgentJobEventPhase, code = "", details: { healthVerified?: boolean; previousState?: AgentJobState; snapshot?: Record<string, unknown> } = {}) => {
    const update: AgentJobUpdate = {
      agentID: String(job.agent_id),
      deploymentID: String(job.deployment_id),
      operationID: String(job.operation_id),
      jobID: String(job.id),
      phase,
      code,
      ...details,
    };
    for (const listener of updateListeners) listener(update);
  };
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_jobs(
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      execution_principal TEXT NOT NULL DEFAULT 'ordinary_agent',
      deployment_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      state TEXT NOT NULL,
      capabilities_json TEXT NOT NULL DEFAULT '[]',
      actions_json TEXT NOT NULL DEFAULT '[]',
      target_json TEXT NOT NULL DEFAULT '{}',
      issued_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      lease_expires_at TEXT NOT NULL DEFAULT '',
      lease_id TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      receipt_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(deployment_id,operation_id)
    );
    CREATE INDEX IF NOT EXISTS agent_jobs_claim ON agent_jobs(agent_id,state,expires_at,created_at);
    CREATE INDEX IF NOT EXISTS agent_jobs_queued_expiry ON agent_jobs(expires_at,id) WHERE state='queued';
    CREATE INDEX IF NOT EXISTS agent_jobs_lease_expiry ON agent_jobs(lease_expires_at,id)
      WHERE state IN ('leased','accepted','preflighting','staging','activating','verifying') AND lease_expires_at<>'';
    CREATE INDEX IF NOT EXISTS agent_jobs_docker_latest ON agent_jobs(agent_id,created_at DESC) WHERE ${dockerJobTargetSQL};
    CREATE INDEX IF NOT EXISTS agent_jobs_docker_completed ON agent_jobs(agent_id,updated_at DESC) WHERE ${dockerJobTargetSQL} AND state='succeeded';
    CREATE TABLE IF NOT EXISTS agent_job_events(
      job_id TEXT NOT NULL REFERENCES agent_jobs(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      phase TEXT NOT NULL,
      code TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      snapshot_json TEXT NOT NULL DEFAULT '{}',
      occurred_at TEXT NOT NULL,
      PRIMARY KEY(job_id,sequence)
    );
  `);

  let sshOnly=false;
  const agentOnceReady=(agentID:string)=>{
    if(!db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='agents'"))return false;
    const row=db.get<{heartbeat:string}>('SELECT heartbeat FROM agents WHERE id=?',agentID);
    if(!row)return false;
    try{return supportsSSHOnce(JSON.parse(row.heartbeat),'jobs-once');}catch{return false;}
  };
  let privilegedCancel: ((jobID:string,actor:string)=>void) | undefined;
  let privilegedReady: ((agentID:string)=>void) | undefined;
  const row = (jobID: string) => {
    const value = db.get<any>("SELECT * FROM agent_jobs WHERE id=?", jobID);
    if (!value) fail(404, "agent job not found");
    return value;
  };
  const ensureAgent = (agentID: string) => {
    if (!/^[A-Za-z0-9._:-]{1,256}$/.test(agentID)) fail(400, "invalid agent_id");
    return agentID;
  };
  const capabilities = (value: unknown): string[] => {
    if (value == null) return [];
    if (!Array.isArray(value) || value.length > 64 || value.some((v) => typeof v !== "string" || !CAPABILITY.test(v)))
      fail(400, "invalid capabilities");
    return [...new Set(value)].sort();
  };
  const actions = (value: unknown): unknown[] => {
    if (!Array.isArray(value) || value.length > 64) fail(400, "invalid actions");
    if (Buffer.byteLength(JSON.stringify(value)) > MAX_JSON_BYTES) fail(413, "actions is too large");
    return value;
  };
  const authenticate = (ctx: Context, agentID: string) => {
    if (!options.agentCredentials) fail(503, "agent credentials unavailable");
    return options.agentCredentials.authenticate(ctx.req, ensureAgent(agentID), "control");
  };
  const expireLeases = () => {
    const at = iso(deps);
    for (const queued of db.all<any>(
      "SELECT id,state FROM agent_jobs WHERE state='queued' AND expires_at<=?",
      at,
    )) {
      transact(() => {
        const changed = db.run(
          "UPDATE agent_jobs SET state='cancelled',receipt_json=?,updated_at=? WHERE id=? AND state='queued' AND expires_at<=?",
          json({ state: "cancelled", code: "job_expired", summary: "Agent job expired before it was claimed" }), at, queued.id, at,
        );
        if (changed.changes) {
          const next = Number(db.get<any>("SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM agent_job_events WHERE job_id=?", queued.id)?.sequence ?? 1);
          db.run(
            "INSERT OR IGNORE INTO agent_job_events(job_id,sequence,phase,code,summary,occurred_at) VALUES(?,?,?,?,?,?)",
            queued.id, next, "cancelled", "job_expired", "Agent job expired before it was claimed", at,
          );
          notify(row(queued.id), "cancelled", "job_expired", { previousState: "queued" });
        }
      });
    }
    for (const old of db.all<any>(
      "SELECT id,state FROM agent_jobs WHERE state IN ('leased','accepted','preflighting','staging','activating','verifying') AND lease_expires_at<>'' AND lease_expires_at<=?",
      at,
    )) {
      transact(() => {
        // lease_id survives the sweep on purpose: a late read-only receipt can
        // still prove the original lease holder's observation (see result()).
        // lease_expires_at is cleared so the lease is no longer active.
        const changed = db.run(
          "UPDATE agent_jobs SET state='unknown',receipt_json=?,updated_at=?,lease_expires_at='' WHERE id=? AND state IN ('leased','accepted','preflighting','staging','activating','verifying')",
          json({ state: "unknown", code: "unknown_execution_result", summary: "Agent lease expired; execution result is unknown" }), at, old.id,
        );
        if (changed.changes) {
          const next = Number(db.get<any>("SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM agent_job_events WHERE job_id=?", old.id)?.sequence ?? 1);
          db.run(
            "INSERT OR IGNORE INTO agent_job_events(job_id,sequence,phase,code,summary,occurred_at) VALUES(?,?,?,?,?,?)",
            old.id, next, "unknown", "unknown_execution_result", "Agent lease expired; execution result is unknown", at,
          );
          notify(row(old.id), "unknown", "unknown_execution_result", { previousState: old.state as AgentJobState });
        }
      });
    }
  };
  const uninstallFence = () => {
    if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='machine_uninstallations'")) return null;
    const hosts = !!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='managed_machines'");
    return {
      sql: "((agent_id=? AND status IN ('awaiting_approval','running','unknown','succeeded'))" +
        (hosts ? " OR (machine_id IN (SELECT id FROM managed_machines WHERE agent_id=?) AND status IN ('awaiting_approval','running','unknown'))" : "") + ")",
      hosts,
    };
  };
  const uninstallBlocked = (agentID: string) => {
    const fence = uninstallFence();
    return !!fence && !!db.get("SELECT id FROM machine_uninstallations WHERE " + fence.sql + " LIMIT 1", agentID, ...(fence.hosts ? [agentID] : []));
  };
  const enqueue = (input: AgentJobInput) => {
    const agentID = ensureAgent(input.agentID), deploymentID = text(input.deploymentID, "deployment_id"), operationID = text(input.operationID, "operation_id");
    assertAgentActive(db, agentID);
    if (!options.agentCredentials?.has(agentID, "control")) fail(409, "registered_host_required: 主机没有有效的 Agent 控制通道");
    const actionList = actions(input.actions), caps = capabilities(input.capabilities ?? []);
    const privileged = (actionList.some((a:any)=>['docker','host_docker','systemd_probe'].includes(a.kind))||!ordinaryReadOnlyJob({actions:actionList,capabilities:caps}));
    const rootRuntime=!!db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='machine_agent_runtime'")&&!!db.get("SELECT machine_id FROM machine_agent_runtime WHERE agent_id=? AND runtime_mode='root'",agentID);
    if(rootRuntime&&!privileged)fail(409,'root_agent_requires_signed_task: root Agent 的主机操作必须使用签名任务，请使用任务中心或受管运维入口');
    const existing = db.get<any>("SELECT * FROM agent_jobs WHERE deployment_id=? AND operation_id=?", deploymentID, operationID);
    if (existing) return view(existing);
    if(sshOnly&&!privileged&&!agentOnceReady(agentID))fail(409,'agent_upgrade_required');
    if (privileged) { if (!privilegedReady) fail(409,"privileged_executor_required"); privilegedReady(agentID); }
    assertNoPendingMachineInstallation(db,"",agentID);
    // Read-only observations (inspect/logs) pass an unresolved managed write
    // fence: they never mutate the host and are the sanctioned way to
    // re-verify an unknown execution (system-design ch.116/213/214).
    if (privileged && !input.readOnlyObservation) assertManagedJobAdmission(db,agentID);
    else if (!privileged) assertNoPrivilegedExecution(db,"",agentID);
    assertNoPendingAgentUpdate(db, agentID);
    assertNoDockerInstallation(db,"",agentID);
    if (uninstallBlocked(agentID)) fail(409, "agent_uninstallation_blocks_jobs");
    const now = deps.now(), expires = new Date(now.getTime() + Math.min(Math.max(input.expiresInSeconds ?? JOB_SECONDS, 60), 24 * 60 * 60) * 1000), idValue = id();
    const removalFence = uninstallFence();
    const updateTable = Boolean(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='machine_agent_updates'"));
    const installationTable = hasInstallationTable(db);
    const inserted = db.run(
      "INSERT INTO agent_jobs(id,agent_id,deployment_id,operation_id,state,capabilities_json,actions_json,target_json,issued_at,expires_at,created_at,updated_at) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM agent_lifecycle WHERE agent_id=? AND state='removed')" + (removalFence ? " AND NOT EXISTS (SELECT id FROM machine_uninstallations WHERE " + removalFence.sql + ")" : "") + (updateTable ? " AND NOT EXISTS (SELECT id FROM machine_agent_updates WHERE agent_id=? AND status IN ('awaiting_approval','running','verifying','unknown'))" : "") + (installationTable ? ` AND NOT EXISTS (SELECT 1 FROM machine_deployments installation JOIN managed_machines installed_host ON installed_host.id=installation.machine_id WHERE installed_host.agent_id=? AND ${unresolvedInstallationSQL(db,"installation")})` : ""),
      idValue, agentID, deploymentID, operationID, "queued", json(caps), json(actionList), json(input.target ?? {}), iso(deps, now), iso(deps, expires), iso(deps, now), iso(deps, now), agentID, ...(removalFence ? removalFence.hosts ? [agentID, agentID] : [agentID] : []), ...(updateTable ? [agentID] : []), ...(installationTable ? [agentID] : []),
    );
    if (!inserted.changes) {
      assertAgentActive(db, agentID);
      assertNoPendingMachineInstallation(db,"",agentID);
      assertNoPendingAgentUpdate(db, agentID);
    assertNoDockerInstallation(db,"",agentID);
      fail(409, "agent_uninstallation_blocks_jobs");
    }
    if (privileged) db.run("UPDATE agent_jobs SET execution_principal='privileged_executor' WHERE id=?",idValue);
    return view(row(idValue));
  };
  const claim = (agentID: string, offered: string[], _cursor = "", requestedJobID = "") => {
    if(sshOnly&&!requestedJobID)return null;
    ensureAgent(agentID);
    assertAgentActive(db, agentID);
    if(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='machine_agent_runtime'")&&db.get("SELECT machine_id FROM machine_agent_runtime WHERE agent_id=? AND runtime_mode='root'",agentID))return null;
    const caps = new Set(capabilities(offered));
    if (uninstallBlocked(agentID)) return null;
    if (hasPrivilegedExecution(db,"",agentID)) return null;
    expireLeases();
    return transact(() => {
    assertAgentActive(db, agentID);
    if (uninstallBlocked(agentID)) return null;
    if (pendingMachineInstallation(db,"",agentID)) return null;
    if (hasPendingAgentUpdate(db, agentID)) return null;
    if (pendingDockerInstallation(db,"",agentID)) return null;
    if (hasPrivilegedExecution(db,"",agentID)) return null;
    const at = deps.now(), nowText = iso(deps, at);
    // A node has one execution lane, including when two runner processes poll.
    // Shared Nginx state and project registries must never mutate concurrently.
    if (db.get("SELECT id FROM agent_jobs WHERE agent_id=? AND state IN ('leased','accepted','preflighting','staging','activating','verifying') AND lease_expires_at>?", agentID, nowText)) return null;
    const candidate = db.get<any>(
      "SELECT * FROM agent_jobs WHERE agent_id=? AND state='queued' AND execution_principal='ordinary_agent' AND expires_at>? AND (?='' OR id=?) AND NOT EXISTS (SELECT 1 FROM json_each(agent_jobs.capabilities_json) required WHERE required.value NOT IN (SELECT value FROM json_each(?))) ORDER BY created_at,id LIMIT 1",
      agentID, nowText, requestedJobID, requestedJobID, JSON.stringify([...caps]),
    );
    if (!candidate) return null;
    if (!ordinaryReadOnlyJob({actions:JSON.parse(candidate.actions_json),capabilities:JSON.parse(candidate.capabilities_json)})) return null;
    const required = JSON.parse(candidate.capabilities_json || "[]") as string[];
    if (required.some((cap) => !caps.has(cap))) return null;
    const lease = token(), leaseExpires = new Date(at.getTime() + LEASE_SECONDS * 1000), changed = db.run(
      "UPDATE agent_jobs SET state='leased',lease_id=?,lease_expires_at=?,attempts=attempts+1,updated_at=? WHERE id=? AND state='queued' AND expires_at>?",
      lease, iso(deps, leaseExpires), nowText, candidate.id, nowText,
    );
    if (!changed.changes) return null;
    return view(row(candidate.id));
    });
  };
  const leaseRow = (agentID: string, jobID: string, leaseID: string) => {
    assertAgentActive(db, agentID);
    const value = row(jobID);
    if (value.agent_id !== agentID) fail(403, "agent job does not belong to agent");
    if (!leaseID || value.lease_id !== leaseID) fail(409, "agent job lease is invalid");
    if (value.lease_expires_at && Date.parse(value.lease_expires_at) <= deps.now().getTime()) {
      expireLeases();
      fail(409, "agent job lease expired");
    }
    return value;
  };
  const event = (agentID: string, jobID: string, input: Record<string, any>) => {
    assertAgentActive(db, agentID);
    const value = object(input, "event"), lease = text(value.lease_id, "lease_id", 256), stored = row(jobID);
    if (stored.agent_id !== agentID) fail(403, "agent job does not belong to agent");
    // Unknown is intentionally a hard boundary: a late completion after a
    // lease timeout must not overwrite the centre's need to re-probe. Other
    // terminal receipts are safe to return for idempotent retries.
    if (terminal(stored.state as AgentJobState) && stored.state !== "unknown") return view(stored);
    const current = leaseRow(agentID, jobID, lease);
    const sequence = value.sequence;
    if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > 100000) fail(400, "invalid sequence");
    const phase = text(value.phase, "phase", 32) as AgentJobEventPhase;
    if (!EVENT_PHASES.has(phase)) fail(400, "invalid phase");
    const isPreflight = readOnlyPreflight(stored);
    let hasPreflightAction = false;
    try { hasPreflightAction = JSON.parse(stored.actions_json || "[]").some((action: any) => action?.kind === "systemd_probe"); } catch {}
    if (hasPreflightAction && !isPreflight) fail(409, "systemd preflight job must be isolated");
    if ((isPreflight && ["staging", "activating", "verifying"].includes(phase)) || (!isPreflight && phase === "preflighting"))
      fail(409, "agent job phase does not match its actions");
    const originalSummary = eventSummary(value.summary), originalCode = text(value.code ?? "", "code", 128, false), originalSnapshot = value.snapshot == null ? {} : object(value.snapshot, "snapshot");
    const probeJob = readOnlyPreflight(current);
    const dockerJob = dockerJobAction(JSON.parse(current.actions_json||'[]'));
    const hostDockerJob=hostDockerJobAction(JSON.parse(current.actions_json||'[]'));
    const summary = dockerJob||hostDockerJob ? 'Docker task state updated' : probeJob ? (phase === "accepted" ? "Agent accepted read-only systemd preflight" : phase === "preflighting" ? "Agent inspected registered systemd target" : phase === "succeeded" ? "Read-only systemd preflight completed" : "Read-only systemd preflight state updated") : originalSummary;
    const code = dockerJob ? (originalCode?safeDockerCode(originalCode):'') : hostDockerJob ? (originalCode?hostDockerCode(originalCode):'') : probeJob ? (originalCode ? safePreflightCode(originalCode) : "") : originalCode;
    // A probe snapshot is accepted only from the final /result path, after the
    // strict whitelist below. Events never persist Agent-provided snapshot data.
    const snapshot = probeJob || dockerJob || hostDockerJob ? {} : originalSnapshot;
    const occurred = iso(deps);
    transact(() => {
      const last = db.get<any>("SELECT * FROM agent_job_events WHERE job_id=? ORDER BY sequence DESC LIMIT 1", jobID);
      if (sequence <= Number(last?.sequence ?? 0)) {
        const duplicate = db.get<any>("SELECT * FROM agent_job_events WHERE job_id=? AND sequence=?", jobID, sequence);
        if (duplicate && duplicate.phase === phase && duplicate.code === code && duplicate.summary === summary && duplicate.snapshot_json === json(snapshot)) return;
        fail(409, "agent event sequence is not increasing");
      }
      if (sequence !== Number(last?.sequence ?? 0) + 1) fail(409, "agent event sequence has a gap");
      if (last && EVENT_ORDER[last.phase as AgentJobEventPhase] === undefined) fail(409, "agent job already has a terminal event");
      if (last && EVENT_ORDER[phase] !== undefined && EVENT_ORDER[last.phase as AgentJobEventPhase] !== undefined
        && EVENT_ORDER[phase]! < EVENT_ORDER[last.phase as AgentJobEventPhase]!) fail(409, "agent event phase cannot move backwards");
      if (phase === "succeeded" && current.state !== "verifying" && !(current.state === "preflighting" && readOnlyPreflight(current))) fail(409, "success event requires verification phase");
      db.run("INSERT INTO agent_job_events(job_id,sequence,phase,code,summary,snapshot_json,occurred_at) VALUES(?,?,?,?,?,?,?)", jobID, sequence, phase, code, summary, json(snapshot), occurred);
      // Terminal events are observations only; /result is authoritative.
      if (terminal(phase)) return;
      const allowed: AgentJobState[] = ["leased", "accepted", "preflighting", "staging", "activating", "verifying"];
      if (!allowed.includes(current.state as AgentJobState)) fail(409, "agent job is no longer running");
      const previousRank = current.state === "leased" ? -1 : EVENT_ORDER[current.state as AgentJobEventPhase];
      const nextRank = EVENT_ORDER[phase];
      // A rollback job restores an already-staged release and therefore moves
      // directly from accepted to activating; it must not invent a staging
      // phase or download/replace an artifact. Restrict the exception to that
      // typed action shape so a normal deployment cannot skip artifact staging.
      let actions: any[] = [];
      try { actions = JSON.parse(current.actions_json || "[]"); } catch {}
      const isRollbackJob = actions.length === 3
        && actions[0]?.kind === "activate_release"
        && actions[1]?.kind === "systemd" && actions[1]?.operation === "restart"
        && actions[2]?.kind === "health_check";
      const rollbackStageSkip = isRollbackJob && current.state === "accepted" && phase === "activating";
      if (previousRank == null || nextRank == null || nextRank < previousRank || (nextRank > previousRank + 1 && !rollbackStageSkip))
        fail(409, "agent event phase is not a valid next step");
      db.run("UPDATE agent_jobs SET state=?,updated_at=?,lease_expires_at=? WHERE id=? AND lease_id=?", phase, occurred, iso(deps, new Date(deps.now().getTime() + LEASE_SECONDS * 1000)), jobID, lease);
      notify(row(jobID), phase, code, { previousState: current.state as AgentJobState, snapshot });
    });
    return view(row(jobID));
  };
  // A lease timeout must not discard a late read-only observation: transient
  // heartbeat gaps would otherwise freeze an application's status until a
  // manual agent recovery. The exact original lease may still settle an
  // unknown inspect/logs job as verified fact; write jobs keep the review
  // boundary unchanged.
  const LATE_RECEIPT_SECONDS = 600;
  const readOnlyObservationJob = (job: any) => {
    try {
      if (!JSON.parse(job.actions_json || "[]").some((a: any) => a?.kind === "operations")) return false;
      const run = db.get<any>("SELECT payload_cipher FROM ops_platform_runs WHERE job_id=?", job.id);
      if (!run) return false;
      const task = String(JSON.parse(deps.decrypt(run.payload_cipher))?.resource?.config?.task ?? "");
      return task.endsWith(".inspect") || task.endsWith(".logs");
    } catch {
      return false;
    }
  };
  const lateObservationResult = (stored: any, value: Record<string, any>, lease: string) => {
    if (!lease || !stored.lease_id || stored.lease_id !== lease) fail(409, "agent job lease is invalid");
    if (
      deps.now().getTime() - Date.parse(stored.updated_at) > LATE_RECEIPT_SECONDS * 1000 ||
      !readOnlyObservationJob(stored)
    )
      fail(409, "agent job result requires a resolved unknown execution");
    let state = text(value.state, "state", 32) as AgentJobState;
    if (!["succeeded", "failed"].includes(state)) fail(400, "invalid late result state");
    const code = text(value.code ?? "", "code", 128, false),
      summary = eventSummary(value.summary),
      snapshot = value.snapshot == null ? {} : object(value.snapshot, "snapshot");
    const action = JSON.parse(stored.actions_json || "[]").find((a: any) => a?.kind === "operations");
    if (
      snapshot.operations?.operation_id !== action?.operation_id ||
      snapshot.operations?.resource_id !== JSON.parse(stored.target_json || "{}").operations_resource_id
    )
      fail(409, "invalid_operations_receipt");
    if (state === "succeeded" && (snapshot as any).health?.healthy !== true) fail(409, "invalid_agent_sequence");
    const receipt = {
      state, code, summary, snapshot,
      started_at: text(value.started_at ?? "", "started_at", 64, false),
      finished_at: text(value.finished_at ?? iso(deps), "finished_at", 64, false),
    };
    const occurred = iso(deps);
    return transact(() => {
      const changed = db.run(
        "UPDATE agent_jobs SET state=?,receipt_json=?,updated_at=?,lease_id='',lease_expires_at='' WHERE id=? AND state='unknown' AND lease_id=?",
        state, json(receipt), occurred, stored.id, lease,
      );
      if (!changed.changes) return view(row(stored.id));
      const next = Number(db.get<any>("SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM agent_job_events WHERE job_id=?", stored.id)?.sequence ?? 1);
      db.run(
        "INSERT OR IGNORE INTO agent_job_events(job_id,sequence,phase,code,summary,snapshot_json,occurred_at) VALUES(?,?,?,?,?,?,?)",
        stored.id, next, state, code, "Late read-only receipt settled an unknown lease timeout", json(receipt.snapshot), occurred,
      );
      notify(row(stored.id), state as AgentJobEventPhase, code, {
        healthVerified: state === "succeeded" && (snapshot as any).health?.healthy === true,
        previousState: "unknown",
        snapshot: snapshot as Record<string, unknown>,
      });
      return view(row(stored.id));
    });
  };
  const result = (agentID: string, jobID: string, input: Record<string, any>) => {
    assertAgentActive(db, agentID);
    const value = object(input, "result"), lease = text(value.lease_id, "lease_id", 256), stored = row(jobID);
    if (stored.agent_id !== agentID) fail(403, "agent job does not belong to agent");
    // A lost HTTP response may cause the Agent to retry its final receipt.
    // Return the durable terminal receipt instead of requiring a lease that
    // was deliberately cleared after the first commit.
    // Unknown remains a boundary for events and write results: a late
    // completion must not overwrite the centre's need to re-probe. Read-only
    // observations are the exception — see lateObservationResult.
    if (terminal(stored.state as AgentJobState) && stored.state !== "unknown") return view(stored);
    if (stored.state === "unknown") return lateObservationResult(stored, value, lease);
    const current = leaseRow(agentID, jobID, lease);
    let state = text(value.state, "state", 32) as AgentJobState;
    if (!["succeeded", "failed", "cancelled", "unknown"].includes(state)) fail(400, "invalid result state");
    let code = text(value.code ?? "", "code", 128, false), summary = eventSummary(value.summary), snapshot = value.snapshot == null ? {} : object(value.snapshot, "snapshot");
    const dockerAction=dockerJobAction(JSON.parse(current.actions_json||'[]'));
    if(dockerAction){
      code=code?safeDockerCode(code):'';
      summary=state==='succeeded'?'Docker task completed and verified':state==='unknown'?'Docker result is unknown; inspect before retrying':'Docker task did not complete';
      if(state==='succeeded'){
        try{snapshot=dockerReceipt(dockerAction,snapshot,current.issued_at,deps.now());}
        catch{state=dockerAction.operation==='inventory'?'failed':'unknown';code='invalid_docker_receipt';summary='Docker receipt did not match the task';snapshot={};}
      }else snapshot={docker:{operation:dockerAction.operation,container_id:dockerAction.container_id??'',error:code||'docker_collection_unavailable',attempted_at:iso(deps)}};
    }
    const hostDockerAction=hostDockerJobAction(JSON.parse(current.actions_json||'[]'));
    if(hostDockerAction){
      code=code?hostDockerCode(code):'';summary=state==='succeeded'?'Host container task completed and verified':state==='unknown'?'Host container result is unknown; inspect before retrying':'Host container task was not applied';
      if(state==='succeeded'){
        try{snapshot=hostDockerReceipt(hostDockerAction,snapshot,current.issued_at,deps.now());}
        catch{state=hostDockerReadOnly(hostDockerAction)?'failed':'unknown';code='invalid_host_docker_receipt';snapshot={};}
      }else if(hostDockerAction.operation==='remove_many'){
        try{snapshot=hostDockerBatchProgress(hostDockerAction,snapshot,current.issued_at,deps.now());}catch{snapshot={};}
      }else snapshot={};
    }
    if (readOnlyPreflight(current)) {
      code = code ? safePreflightCode(code) : "";
      summary = state === "succeeded" ? "Read-only systemd preflight completed" : state === "failed" ? "Read-only systemd preflight failed" : "Read-only systemd preflight result requires review";
      if (state === "succeeded") {
        const sanitized = preflightSnapshot(snapshot, current, deps.now());
        if (!sanitized) {
          state = "failed";
          code = "invalid_preflight_result";
          summary = "Read-only systemd preflight returned an invalid structured result";
          snapshot = {};
        } else snapshot = sanitized;
      } else snapshot = {};
    }
    const validSuccessPhase = readOnlyPreflight(current) ? current.state === "preflighting" : current.state === "verifying";
    const operationAction = JSON.parse(current.actions_json || "[]").find((action: any) => action?.kind === "operations");
    if (operationAction && state === "succeeded" && (snapshot.operations?.operation_id !== operationAction.operation_id || snapshot.operations?.resource_id !== JSON.parse(current.target_json || "{}").operations_resource_id)) {
      state = "unknown"; code = "invalid_operations_receipt"; summary = "Operation receipt did not match the approved resource and operation"; snapshot = {};
    }
    if (state === "succeeded" && (!validSuccessPhase || (snapshot as any).health?.healthy !== true)) {
      state = "unknown";
      code = "invalid_agent_sequence";
      summary = "Agent success receipt did not include a completed healthy verification";
      snapshot = {};
    } else if (state === "cancelled") {
      state = "unknown";
      code = "unknown_execution_result";
      summary = "Agent reported cancellation after claiming the job; target state requires re-check";
      snapshot = {};
    }
    const receipt = {
      state, code, summary, snapshot, started_at: text(value.started_at ?? "", "started_at", 64, false), finished_at: text(value.finished_at ?? iso(deps), "finished_at", 64, false),
    };
    const occurred = iso(deps);
    transact(() => {
      const changed = db.run("UPDATE agent_jobs SET state=?,receipt_json=?,updated_at=?,lease_id='',lease_expires_at='' WHERE id=? AND lease_id=? AND state NOT IN ('succeeded','failed','cancelled','unknown')", state, json(receipt), occurred, jobID, lease);
      if (!changed.changes) return;
      const next = Number(db.get<any>("SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM agent_job_events WHERE job_id=?", jobID)?.sequence ?? 1);
      db.run("INSERT OR IGNORE INTO agent_job_events(job_id,sequence,phase,code,summary,snapshot_json,occurred_at) VALUES(?,?,?,?,?,?,?)", jobID, next, state, code, summary, json(receipt.snapshot), occurred);
      notify(row(jobID), state as AgentJobEventPhase, code, {
        healthVerified: state === "succeeded" && (snapshot as any).health?.healthy === true,
        previousState: current.state as AgentJobState,
        snapshot: snapshot as Record<string, unknown>,
      });
    });
    return view(row(jobID));
  };
  const cancel = (jobID: string, actor: string) => {
    const root=db.get<any>("SELECT 1 FROM sqlite_master WHERE type='table' AND name='privileged_jobs'") && db.get<any>("SELECT state FROM privileged_jobs WHERE id=?",jobID);
    if(root && ['queued','running'].includes(root.state) && privilegedCancel) {privilegedCancel(jobID,actor);return view(row(jobID));}
    const current = row(jobID);
    if (terminal(current.state as AgentJobState)) return view(current);
    const at = iso(deps);
    const safelyQueued = current.state === "queued";
    const state: AgentJobState = safelyQueued ? "cancelled" : "unknown";
    const code = safelyQueued ? "cancelled" : "unknown_execution_result";
    const summary = safelyQueued
      ? `cancelled by ${actor}`
      : `Cancellation requested by ${actor} after Agent claim; target state requires re-check`;
    transact(() => {
      const changed = db.run("UPDATE agent_jobs SET state=?,receipt_json=?,updated_at=?,lease_id='',lease_expires_at='' WHERE id=? AND state NOT IN ('succeeded','failed','cancelled','unknown')", state, json({ state, code, summary }), at, jobID);
      if (!changed.changes) return;
      const next = Number(db.get<any>("SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM agent_job_events WHERE job_id=?", jobID)?.sequence ?? 1);
      db.run("INSERT OR IGNORE INTO agent_job_events(job_id,sequence,phase,code,summary,occurred_at) VALUES(?,?,?,?,?,?)", jobID, next, state, code, summary.slice(0, MAX_SUMMARY_BYTES), at);
      notify(row(jobID), state, code, { previousState: current.state as AgentJobState });
    });
    return view(row(jobID));
  };
  const cancelQueuedDeployment = (deploymentID: string, operationID: string, actor: string) => {
    const current = db.get<any>(
      "SELECT id,state FROM agent_jobs WHERE deployment_id=? AND operation_id=?",
      deploymentID,
      operationID,
    );
    if (!current) fail(409, "deployment_job_not_found");
    if (current.state !== "queued") fail(409, "deployment_job_already_claimed");
    const at = iso(deps);
    transact(() => {
      const receipt = { state: "cancelled", code: "cancelled", summary: `cancelled by ${actor}` };
      const changed = db.run(
        "UPDATE agent_jobs SET state='cancelled',receipt_json=?,updated_at=? WHERE id=? AND state='queued'",
        json(receipt), at, current.id,
      );
      if (!changed.changes) fail(409, "deployment_job_already_claimed");
      const next = Number(db.get<any>("SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM agent_job_events WHERE job_id=?", current.id)?.sequence ?? 1);
      db.run(
        "INSERT INTO agent_job_events(job_id,sequence,phase,code,summary,occurred_at) VALUES(?,?,?,?,?,?)",
        current.id, next, "cancelled", "cancelled", "Deployment cancelled before Agent claim", at,
      );
      notify(row(current.id), "cancelled", "cancelled", { previousState: "queued" });
    });
    return view(row(current.id));
  };
  const failQueuedSSH=(jobID:string,code:string)=>{
    if(!/^[a-z_]{1,64}$/.test(code))fail(400,'invalid_ssh_failure_code');
    const current=row(jobID);
    if(current.state!=='queued')return view(current);
    const at=iso(deps),summary='中心 SSH 派发失败，请检查主机连接、凭据和 Agent 发行包版本后重新创建计划';
    transact(()=>{
      const changed=db.run("UPDATE agent_jobs SET state='failed',receipt_json=?,updated_at=? WHERE id=? AND state='queued'",json({state:'failed',code,summary}),at,jobID);
      if(!changed.changes)return;
      const next=Number(db.get<any>("SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM agent_job_events WHERE job_id=?",jobID)?.sequence??1);
      db.run("INSERT INTO agent_job_events(job_id,sequence,phase,code,summary,occurred_at) VALUES(?,?,?,?,?,?)",jobID,next,'failed',code,summary,at);
      notify(row(jobID),'failed',code,{previousState:'queued'});
    });
    return view(row(jobID));
  };
  const safe = (handler: Handler): Handler => async (ctx) => {
    try { await handler(ctx); } catch (error) {
      if (error instanceof HTTPError) ctx.json({ error: error.message }, error.status);
      else { deps.logger.error(error); ctx.json({ error: "agent job unavailable" }, 500); }
    }
  };
  const body = async (ctx: Context) => object(await ctx.body(), "request");
  router.post("/api/v1/agents/:id/jobs/claim", safe(async (ctx) => {
    const value = await body(ctx); authenticate(ctx, ctx.params.id);
    ctx.json({ job: claim(ctx.params.id, value.capabilities ?? [], text(value.receipt_cursor ?? "", "receipt_cursor", 256, false) || undefined, text(value.job_id ?? "", "job_id", 64, false)) });
  }), { public: true });
  router.post("/api/v1/agents/:id/jobs/:jobId/events", safe(async (ctx) => {
    authenticate(ctx, ctx.params.id);
    if (row(ctx.params.jobId).execution_principal!=="ordinary_agent") fail(403,"principal_mismatch");
    ctx.json(event(ctx.params.id, ctx.params.jobId, await body(ctx)));
  }), { public: true });
  router.post("/api/v1/agents/:id/jobs/:jobId/result", safe(async (ctx) => {
    authenticate(ctx, ctx.params.id);
    if (row(ctx.params.jobId).execution_principal!=="ordinary_agent") fail(403,"principal_mismatch");
    ctx.json(result(ctx.params.id, ctx.params.jobId, await body(ctx)));
  }), { public: true });
  router.post("/api/v1/agents/:id/jobs/:jobId/cancel", safe(async (ctx) => {
    authenticate(ctx, ctx.params.id);
    if (row(ctx.params.jobId).execution_principal!=="ordinary_agent") fail(403,"principal_mismatch");
    const value = await body(ctx), lease = text(value.lease_id, "lease_id", 256);
    leaseRow(ctx.params.id, ctx.params.jobId, lease);
    ctx.json(cancel(ctx.params.jobId, "agent:" + ctx.params.id));
  }), { public: true });
  router.post("/api/v1/agent-jobs/:jobId/cancel", safe(async (ctx) => {
    deps.auth.requireAdmin(ctx);
    const value = await body(ctx);
    ctx.json(cancel(ctx.params.jobId, ctx.user.id + (value.reason ? ": " + text(value.reason, "reason", 256, false) : "")));
  }));
  return {
    expireLeases,
    setPrivilegedReadiness(check) { privilegedReady=check; },
    setPrivilegedCancellation(cancel) { privilegedCancel=cancel; },
    leasePrivileged(jobID,leaseID,expiresAt) {
      const current=row(jobID);
      if(current.execution_principal!=='privileged_executor'||current.state!=='queued'||current.expires_at<=iso(deps))fail(409,'managed_job_not_queued');
      db.run("UPDATE agent_jobs SET state='leased',lease_id=?,lease_expires_at=?,attempts=attempts+1,updated_at=? WHERE id=?",leaseID,expiresAt,iso(deps),jobID);
      return view(row(jobID));
    },
    enqueue, claim, event, result, cancel, cancelQueuedDeployment, failQueuedSSH, get: (jobID: string) => view(row(jobID)),
    start() {
      if (sweepTimer) return;
      sweepTimer = setInterval(() => {
        try { expireLeases(); } catch (error) { deps.logger.warn("agent job expiry sweep failed", error); }
      }, Math.max(10, Math.min(60_000, options.expirySweepIntervalMs ?? 5000)));
      sweepTimer.unref?.();
    },
    close() {
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = undefined;
    },
    onUpdate(listener: (update: AgentJobUpdate) => void) {
      updateListeners.add(listener);
      return () => updateListeners.delete(listener);
    },
    setSSHOnly(){sshOnly=true;},supportsSSHOnce:agentOnceReady,
  };
}
