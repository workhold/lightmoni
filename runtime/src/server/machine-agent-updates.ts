import {assertMaintenanceOverride,captureMaintenanceOverride,maintenanceBlockers,maintenanceWorkBusy,prepareMachineMaintenance,type MaintenanceBlocker,type MaintenanceOverride} from './machine-maintenance.js';
import { holdBusy, type BusyLane } from './machine-busy-lane.js';
import { operationSignal } from './operation-signal.js';
import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { hash, id, token } from "../shared/crypto.js";
import { checkRequestOrigin, fail, HTTPError } from "../shared/http.js";
import type { Context, Dependencies, Handler, Module } from "../shared/types.js";
import type { ExecutionGrantRegistry } from "../capabilities/execution-grants.js";
import { assertNoPendingMachineInstallation } from "./machine-installations-guard.js";
import { assertNoPendingAgentRuntime } from "./machine-agent-runtime-guard.js";
import { validAgentRuntimeObservation } from "./machine-agent-runtime.js";
import { assertAgentActive } from "./agent-lifecycle.js";
import type { AgentCredentialStore } from "./agent-credentials.js";
import type { MachineSummary, SSHMachineTarget } from "./managed-machines.js";
import type { PrivilegedExecutorStore } from "./privileged-executors.js";
import { assertSSHAccount, SSHError, sshAccountSnapshot, sshCredentialRevision, type SSHRunner } from "./machine-ssh.js";
import { AgentReleaseCatalog, type AgentRelease, type PinnedAgentFile } from "./machine-agent-updates-catalog.js";
import { NodeStore } from "./nodes-model.js";
import { agentUpdateProbeCommand, parseAgentUpdateProbe, agentUpdateStartCommand, agentUpdateStatusCommand, lifecycleLockCleanupCommand, workerStopEvidenceCommand, agentUpdateCommitCommand,
  parseAgentUpdateStatus, agentUpdateRecoveryBootstrap, type AgentUpdateRecoveryRequest, type AgentUpdateProbe, type AgentUpdateRemoteStatus, type AgentUpdateStartRequest } from "./machine-agent-update-ssh.js";

export type AgentUpdateStatus = "awaiting_approval" | "running" | "verifying" | "succeeded" | "rolled_back" | "failed" | "unknown" | "cancelled";
export interface AgentUpdateInput { action: "upgrade" | "rollback"; target_sha256?: string; credential_id?: string; force_unknown?:boolean; force_reason?:string }
export interface AgentUpdate {
  id: string; machine_id: string; agent_id: string; action: "upgrade" | "rollback"; status: AgentUpdateStatus;
  plan: any; receipt: any; error: string; created_at: string; created_by: string; approved_at: string; approved_by: string;
  started_at: string; finished_at: string; review_url: string;
  rollout_id: string; rollout_review_url: string; recovery_revision?:string; recovery_requires_verification?:boolean;
  events: {at:string;stage:string}[];
}
type UpgradeReference = { machine_id: string; update_id: string };
interface RolloutView { id: string; status: string; target_sha256: string; acknowledged_json: string; items: { machine_id: string; machine_name: string; update_id: string; status: AgentUpdateStatus; update: AgentUpdate }[]; [key: string]: any }
export interface AgentUpdateStore extends Module {
  listReleases(): AgentRelease[];
  assistantPlan(machineID: string, input: AgentUpdateInput, actorID: string, signal: AbortSignal, bind?: (id: string) => void): Promise<AgentUpdate>;
  assistantGet(machineID: string, operationID: string): AgentUpdate;
  assistantPlanRollout(machineIDs: string[], actorID: string, signal: AbortSignal, bind?: (id: string) => void): Promise<RolloutView>;
  assistantGetRollout(rolloutID: string): RolloutView;
  assistantGroupUpgrades(updates: UpgradeReference[], actorID: string, requireAll?: boolean, bind?: (id: string) => void): {id: string; update_ids: string[]} | undefined;
  list(machineID: string): AgentUpdate[];
  pending(machineID: string): { id: string; status: AgentUpdateStatus } | undefined;
  assertFree(machineID: string): void;
  machineState(machineID: string, agentID: string): { agent_release: any; agent_update: any };
}
export interface AgentUpdateAccess {
  get(machineID: string): MachineSummary; idle(machineID: string): void; revision(machine: MachineSummary): string;
  credential(machineID: string, credentialID?: string): { machine: SSHMachineTarget; credential: any };
  authentication(machineID: string, credential: any): { privateKey: string; password?: string };
  markCredentialUsed(credentialID: string): void;
  executionStatus?(machineID: string): ReturnType<PrivilegedExecutorStore["getStatus"]> | undefined;
  busy: BusyLane; runner: SSHRunner; safe(handler: Handler): Handler;
}
interface Options { downloadsDir: string; dataDir: string; credentials?: AgentCredentialStore; pollIntervalMs?: number; healthTimeoutMs?: number; drainTimeoutMs?: number; executionGrants?: ExecutionGrantRegistry }
const ACTIVE = "('awaiting_approval','running','verifying','unknown')";
const WORKING = new Set(["running", "verifying"]);
const SHA = /^[a-f0-9]{64}$/;
const fields = (input: any, allowed: string[]) => {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key))) fail(400, "invalid Agent update request");
  return input;
};
const string = (input: any, name: string, max = 128) => {
  if (typeof input !== "string" || !input || Buffer.byteLength(input) > max || /[\u0000-\u001f\u007f]/.test(input)) fail(400, "invalid " + name);
  return input;
};

export function createAgentUpdatesSchema(deps: Dependencies) {
  deps.db.exec(`CREATE TABLE IF NOT EXISTS machine_agent_updates(
    id TEXT PRIMARY KEY,machine_id TEXT NOT NULL REFERENCES managed_machines(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,credential_id TEXT NOT NULL,action TEXT NOT NULL,status TEXT NOT NULL,
    plan_json TEXT NOT NULL,receipt_json TEXT NOT NULL DEFAULT '{}',error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,created_by TEXT NOT NULL,approved_at TEXT NOT NULL DEFAULT '',approved_by TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL DEFAULT '',finished_at TEXT NOT NULL DEFAULT '',
    ticket_hash TEXT NOT NULL DEFAULT '',ticket_expires_at TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS machine_agent_updates_host ON machine_agent_updates(machine_id,created_at);
  CREATE UNIQUE INDEX IF NOT EXISTS machine_agent_updates_lane ON machine_agent_updates(machine_id) WHERE status IN ${ACTIVE};
  CREATE TABLE IF NOT EXISTS machine_agent_update_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    update_id TEXT NOT NULL REFERENCES machine_agent_updates(id) ON DELETE CASCADE,at TEXT NOT NULL,stage TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS machine_agent_update_events_update ON machine_agent_update_events(update_id,sequence);
  CREATE TABLE IF NOT EXISTS agent_update_rollouts(
    id TEXT PRIMARY KEY,status TEXT NOT NULL,target_sha256 TEXT NOT NULL,created_at TEXT NOT NULL,
    created_by TEXT NOT NULL,updated_at TEXT NOT NULL,error TEXT NOT NULL DEFAULT '',acknowledged_json TEXT NOT NULL DEFAULT '[]',
    approved_at TEXT NOT NULL DEFAULT '',assistant_review INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS agent_update_rollout_items(
    rollout_id TEXT NOT NULL REFERENCES agent_update_rollouts(id) ON DELETE CASCADE,
    machine_id TEXT NOT NULL,update_id TEXT NOT NULL,position INTEGER NOT NULL,
    PRIMARY KEY(rollout_id,machine_id),UNIQUE(update_id)
  );`);
  const rolloutColumns = deps.db.all<{name: string}>("PRAGMA table_info(agent_update_rollouts)").map(column => column.name);
  if (!rolloutColumns.includes("approved_at")) deps.db.exec("ALTER TABLE agent_update_rollouts ADD COLUMN approved_at TEXT NOT NULL DEFAULT ''");
  if (!rolloutColumns.includes("assistant_review")) deps.db.exec("ALTER TABLE agent_update_rollouts ADD COLUMN assistant_review INTEGER NOT NULL DEFAULT 0");
  const interrupted=deps.db.all<{id:string}>("SELECT id FROM machine_agent_updates WHERE status IN ('running','verifying')");
  deps.db.run("UPDATE machine_agent_updates SET status='unknown',ticket_hash='',error=? WHERE status IN ('running','verifying')", "平台在 Agent 维护期间重启，请先只读核对；进程已停止时可审阅恢复，不会自动重放维护");
  for(const {id} of interrupted)deps.db.run("INSERT INTO machine_agent_update_events(update_id,at,stage) VALUES(?,?,?)",id,deps.now().toISOString(),"unknown");
  deps.db.run("UPDATE agent_update_rollouts SET status='paused',error=? WHERE status='running'", "平台重启，批次已暂停；核对已启动主机后明确继续");
}

export function registerMachineAgentUpdates(deps: Dependencies, access: AgentUpdateAccess, options: Options): AgentUpdateStore {
  const { db, router } = deps, at = () => deps.now().toISOString();
  const human=(ctx:Context)=>{deps.auth.requireAdmin(ctx);if(ctx.req.headers.authorization||!ctx.req.headers.cookie?.split(';').some(part=>part.trim().startsWith('lm_session='))||deps.auth.user(ctx.req)?.id!==ctx.user.id)fail(403,'human_admin_session_required');};
  const catalog = new AgentReleaseCatalog(options.downloadsDir, join(options.dataDir, "agent-update-cache"));
  // Cache maintenance is best-effort: it must never block plan creation or startup.
  const pruneCache = () => { try { catalog.prune(new Set(db.all<{plan_json:string}>("SELECT plan_json FROM machine_agent_updates WHERE status IN " + ACTIVE).flatMap(row => String(row.plan_json).match(/[a-f0-9]{64}/g) ?? []))); } catch {} };
  pruneCache();
  const controller = new AbortController(), running = new Map<string, Promise<void>>(), rolloutWorkers = new Map<string, Promise<void>>();
  const pollInterval = options.pollIntervalMs ?? 3000, healthTimeout = options.healthTimeoutMs ?? 1260_000;
  const table = (name: string) => Boolean(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", name));
  const pending = (machineID: string) => db.get<{id:string;status:AgentUpdateStatus}>("SELECT id,status FROM machine_agent_updates WHERE machine_id=? AND status IN " + ACTIVE + " LIMIT 1", machineID);
  const assertFree = (machineID: string) => { if (pending(machineID)) fail(409, "主机已有待审批、运行中或结果未知的 Agent 维护，请先取消、完成或核对"); };
  const event = (updateID:string,stage:string) => {
    const last=db.get<{stage:string}>("SELECT stage FROM machine_agent_update_events WHERE update_id=? ORDER BY sequence DESC LIMIT 1",updateID);
    if(last?.stage===stage)return;
    if((db.get<{n:number}>("SELECT count(*) n FROM machine_agent_update_events WHERE update_id=?",updateID)?.n??0)>=100)
      db.run("DELETE FROM machine_agent_update_events WHERE sequence=(SELECT sequence FROM machine_agent_update_events WHERE update_id=? ORDER BY sequence LIMIT 1)",updateID);
    db.run("INSERT INTO machine_agent_update_events(update_id,at,stage) VALUES(?,?,?)",updateID,at(),stage);
  };
  const row = (machineID: string, operationID: string) => {
    const value = db.get<any>("SELECT * FROM machine_agent_updates WHERE id=? AND machine_id=?", operationID, machineID);
    if (!value) fail(404, "Agent 维护记录不存在");
    return value;
  };
  const recoveryPin = (value:any) => {
    const file=catalog.pinScripts()['update-runner.mjs'];
    if(file.size>1048576)fail(409,'agent_update_recovery_runner_unavailable');
    return {file,revision:hash(JSON.stringify({schema:1,operation_id:value.id,machine_id:value.machine_id,agent_id:value.agent_id,action:value.action,plan_json:value.plan_json,runner_sha256:file.sha256}))};
  };
  const recoveryReceipt = (operationID:string,remote:any) => {
    const saved=JSON.parse(db.get<any>('SELECT receipt_json FROM machine_agent_updates WHERE id=?',operationID)!.receipt_json);
    return {...remote,...(saved.recovery_attempts?{recovery_attempts:saved.recovery_attempts}:{})};
  };
  const recoveryRequiresVerification=(value:any)=>{
    const attempts=JSON.parse(value.receipt_json).recovery_attempts;
    const last=Array.isArray(attempts)?attempts.at(-1):undefined;
    return !!last && last.status!=='verified' && !last.verification_completed_at;
  };
  const markRecoveryVerification=(machineID:string,operationID:string,actor:string)=>{
    const current=row(machineID,operationID),receipt=JSON.parse(current.receipt_json),attempts=receipt.recovery_attempts;
    const last=Array.isArray(attempts)?attempts.at(-1):undefined;
    if(last&&last.status!=='verified'&&!last.verification_completed_at){
      last.verification_completed_at=at();last.verification_completed_by=actor;last.verification_result_status=current.status;
      db.run('UPDATE machine_agent_updates SET receipt_json=? WHERE id=?',JSON.stringify(receipt),operationID);
    }
  };
  const view = (value: any): AgentUpdate => {
    const membership = db.get<{rollout_id:string}>("SELECT rollout_id FROM agent_update_rollout_items WHERE update_id=?", value.id);
    return { id: value.id, machine_id: value.machine_id, agent_id: value.agent_id,
    action: value.action, status: value.status, plan: JSON.parse(value.plan_json), receipt: { ssh_account: JSON.parse(value.plan_json).ssh_account, ...JSON.parse(value.receipt_json) }, error: value.error,
    created_at: value.created_at, created_by: value.created_by, approved_at: value.approved_at, approved_by: value.approved_by,
    started_at: value.started_at, finished_at: value.finished_at, ...(value.status==='unknown'?{recovery_revision:recoveryPin(value).revision,recovery_requires_verification:recoveryRequiresVerification(value)}:{}),
    review_url: `/machines?machine=${encodeURIComponent(value.machine_id)}&agent_update=${encodeURIComponent(value.id)}`,
    rollout_id: membership?.rollout_id ?? "", rollout_review_url: membership ? `/machines?agent_rollout=${encodeURIComponent(membership.rollout_id)}` : "",
    events: db.all<{at:string;stage:string}>("SELECT at,stage FROM machine_agent_update_events WHERE update_id=? ORDER BY sequence",value.id) };
  };
  const list = (machineID: string) => db.all<any>("SELECT * FROM machine_agent_updates WHERE machine_id=? ORDER BY created_at DESC,rowid DESC LIMIT 100", machineID).map(view);
  const taskBusy = (machineID: string, agentID: string, override?:MaintenanceOverride) => maintenanceWorkBusy(deps,agentID,machineID,override);
  const taskBusyNote = (machineID: string, agentID: string) => {
    const blockers = maintenanceBlockers(deps,agentID,machineID);
    return blockers.length ? `主机存在待执行、运行中或结果未知的任务，请先处理（${blockers.map((b:MaintenanceBlocker)=>`${b.kind} ${b.id.slice(0,8)} ${b.state}`).join('、')}）` : "主机存在待执行、运行中或结果未知的任务，请先处理";
  };
  const holdLane = (machineID: string) => holdBusy(access.busy, machineID, "agent-update", deps.now().getTime());
  const assertTarget = (machine: MachineSummary, override?:MaintenanceOverride, verifyOverride=true) => {
    assertNoPendingAgentRuntime(db,machine.id,machine.agent_id);
    assertNoPendingMachineInstallation(db,machine.id,machine.agent_id,true);
    if (!machine.agent_id) fail(409, "主机尚未安装 Agent，请先部署");
    assertAgentActive(db, machine.agent_id);
    if (!options.credentials?.has(machine.agent_id, "control")) fail(409, "主机没有有效的 Agent 控制凭据");
    if(verifyOverride)assertMaintenanceOverride(deps,machine.agent_id,machine.id,override);
    if (taskBusy(machine.id, machine.agent_id,override)) fail(409, taskBusyNote(machine.id, machine.agent_id));
    if (db.get("SELECT id FROM machine_deployments WHERE machine_id=? AND status IN ('awaiting_approval','running') LIMIT 1", machine.id)
      || db.get("SELECT id FROM machine_uninstallations WHERE machine_id=? AND status IN ('awaiting_approval','running','unknown') LIMIT 1", machine.id))
      fail(409, "主机存在安装或卸载流程，请先结束");
  };
  const ssh = async (machine: MachineSummary | SSHMachineTarget, credential: any, command: string, signal: AbortSignal, stdin?: string, timeoutMs = 60_000) => {
    const selected = access.credential(machine.id, credential.id);
    if ("account_id" in machine) assertSSHAccount(selected.machine, sshAccountSnapshot(machine));
    if (sshCredentialRevision(selected.credential) !== sshCredentialRevision(credential)) fail(409, "ssh_credential_changed");
    let output: Awaited<ReturnType<SSHRunner>>;
    try { output = await access.runner({ machine: selected.machine, credentialID: credential.id, ...access.authentication(machine.id, credential), command, signal: AbortSignal.any([signal, controller.signal]),
      port: machine.port, timeoutMs, ...(stdin == null ? {} : { stdin }) }); }
    catch (error) {
      if (error instanceof SSHError && error.remoteFailure?.remote_reason_code === "agent_recovery_runtime_unavailable")
        fail(409, "agent_recovery_runtime_unavailable");
      if (error instanceof SSHError && error.remoteFailure?.remote_reason_code === "recovery_worker_running")
        fail(409, "recovery_worker_running");
      throw error;
    }
    access.markCredentialUsed(credential.id);
    const verified = access.credential(machine.id, credential.id);
    assertSSHAccount(verified.machine, sshAccountSnapshot(selected.machine));
    if (sshCredentialRevision(verified.credential) !== sshCredentialRevision(credential)) fail(409, "ssh_credential_changed");
    return output;
  };
  const probe = async (machine: MachineSummary | SSHMachineTarget, credential: any, signal: AbortSignal) =>
    parseAgentUpdateProbe((await ssh(machine, credential, agentUpdateProbeCommand(), signal)).stdout);
  const validateProbe = (machine: MachineSummary, observation: AgentUpdateProbe, requireActive = true, ignoreLifecycle = false) => {
    if (observation.agent_id !== machine.agent_id) fail(409, "SSH 主机的 Agent 身份与平台不一致");
    if (!observation.ready) fail(409, "Agent 不是空闲且健康的受管 systemd 安装：远端安装未通过受管校验，请检查安装状态后重试");
    if (requireActive && !observation.service_active) fail(409, "Agent 不是空闲且健康的受管 systemd 安装：Agent 服务未在运行");
    if (!ignoreLifecycle && observation.lifecycle_locked) fail(409, "Agent 不是空闲且健康的受管 systemd 安装：生命周期锁未释放，可能有维护进程仍在进行；确认无维护进程后清理 /run/lightmoni-agent-lifecycle.lock");
    if (observation.operation_lock) fail(409, "Agent 不是空闲且健康的受管 systemd 安装：操作锁未释放，主机存在未收尾的维护或任务状态文件；若维护已中断，重启 lightmoni-agent 服务让 Agent 自检回收后再试");
    if (observation.current.state_schema !== 1) fail(409, "当前 Agent 状态格式未知，不能安全升级或回退");
  };
  const validateLifecycleFree = (observation: AgentUpdateProbe) => {
    if (observation.lifecycle_locked) fail(409, "Agent 不是空闲且健康的受管 systemd 安装：生命周期锁未释放，可能有维护进程仍在进行；确认无维护进程后清理 /run/lightmoni-agent-lifecycle.lock");
  };
  const validateOriginalProbe = (machine: MachineSummary, observation: AgentUpdateProbe, approved: any, requireOriginalService = true, ignoreLifecycle = false) => {
    validateProbe(machine, observation, false, ignoreLifecycle);
    if (requireOriginalService && observation.service_active !== approved.current.service_active) fail(409, "agent_update_recovery_unverified：原程序服务状态与审批计划不一致，无法核实恢复结果");

    const drift = observation.current.fingerprint !== approved.current.fingerprint ? "程序指纹"
      : observation.runtime_mode !== approved.runtime_mode ? "运行模式"
      : observation.permission_generation !== approved.permission_generation ? "权限代次"
      : observation.helper_active !== (approved.runtime_mode === "root") ? "执行通道状态"
      : requireOriginalService && observation.service_active !== approved.current.service_active ? "原程序服务状态" : "";
    if (drift) fail(409, `agent_update_recovery_unverified：${drift}与审批计划不一致，无法核实本次维护未执行`);
  };
  // Only the signature-verified helper observation can prove this component's
  // release; the ordinary Agent heartbeat does not carry that authority.
  const helperRelease = (machineID: string, expected: any, permissionGeneration: number) => {
    const helper = access.executionStatus?.(machineID)?.executor, release = helper?.release;
    const identity = helper?.ordinary_task_identity;
    return helper?.online && helper.state === "active" && release?.state_schema === 1
      && release.artifact_sha256 === (expected.artifact_sha256 ?? expected.sha256)
      && release.source_revision === expected.source_revision && release.build_id === expected.build_id
      && identity?.account === "lightmoni-agent" && identity.permission_generation === permissionGeneration
      && Number.isSafeInteger(identity.uid) && identity.uid > 0 && Number.isSafeInteger(identity.gid) && identity.gid > 0
      ? helper : null;
  };
  const plan = async (machineID: string, input: AgentUpdateInput, actorID: string, signal: AbortSignal, mode: "review" | "assistant" | "automatic" = "review", allowForce = false, bind?: (id: string) => void): Promise<AgentUpdate> => {
    const automaticTarget = mode === "automatic";
    const waitForActiveWork = mode !== "review";
    fields(input, ["credential_id", "target_sha256", "action", "force_unknown", "force_reason"]);
    if (!["upgrade", "rollback"].includes(input.action)) fail(400, "action must be upgrade or rollback");
    if(input.force_unknown!==undefined&&typeof input.force_unknown!=='boolean')fail(400,'invalid force_unknown');
    if(input.force_unknown&&(input.action!=='upgrade'||automaticTarget||!allowForce||typeof input.force_reason!=='string'))fail(400,'force_unknown_requires_reviewed_upgrade');
    if(!input.force_unknown&&input.force_reason!==undefined)fail(400,'force_reason_without_override');
    if (input.action === "upgrade" && !automaticTarget && !SHA.test(input.target_sha256 ?? "")) fail(400, "升级必须指定完整的目标 SHA256");
    if (input.action === "rollback" && input.target_sha256 != null) fail(400, "回退目标必须来自主机保留的上一发行");
    let endpoint: URL;
    try { endpoint = new URL(deps.externalURL); } catch { fail(409, "请先配置有效的平台 HTTPS 外部地址"); }
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== "/")
      fail(409, "Agent 维护需要无凭据的平台 HTTPS 根地址，请先更新平台外部地址");
    assertFree(machineID);
    const { machine, credential } = access.credential(machineID, input.credential_id);
    const override=input.force_unknown?captureMaintenanceOverride(deps,machine.agent_id,machine.id,input.force_reason!):undefined;
    const preparation=prepareMachineMaintenance(deps,machine.id,machine.agent_id,waitForActiveWork,override);
    let laneHeld=false;
    try {
      if (waitForActiveWork) {
        const deadline=Date.now()+(options.drainTimeoutMs??90_000);
        for (;;) {
          signal.throwIfAborted();
          const blockers=maintenanceBlockers(deps,machine.agent_id,machine.id);
          if (blockers.some(blocker=>blocker.state==='unknown')) fail(409,taskBusyNote(machine.id,machine.agent_id));
          if (!access.busy.has(machine.id)&&!taskBusy(machine.id,machine.agent_id)) break;
          if (Date.now()>=deadline) fail(409,'等待主机现有任务结束超时，未启动 Agent 升级；请检查主机任务后重试');
          await new Promise<void>(resolve=>setTimeout(resolve,250));
        }
      }
      access.idle(machine.id);assertTarget(machine,override);
      preparation.renew();
      holdLane(machine.id);laneHeld=true;
      const observed = await probe(machine, credential, signal); validateProbe(machine, observed, input.action !== "rollback");
      access.credential(machine.id, credential.id); assertFree(machine.id); assertTarget(access.get(machine.id),override);
      if (access.revision(access.get(machine.id)) !== access.revision(machine)) fail(409, "主机连接在检查期间变化，请重新生成计划");
      let target: any, files: Record<string, PinnedAgentFile>;
      if (input.action === "upgrade") {
        const selected = automaticTarget ? catalog.list().find(release => release.arch === observed.arch) : undefined;
        if (automaticTarget && !selected) fail(409, "目标架构没有可用的 Agent 发行包");
        const pinned = catalog.pin(selected?.sha256 ?? input.target_sha256!);
        if (pinned.release.arch !== observed.arch) fail(409, "发行架构与目标主机不一致");
        if (pinned.release.sha256 === observed.current.artifact_sha256) fail(409, "目标发行已安装，无需重复升级");
        target = { ...pinned.release, artifact_sha256: pinned.release.sha256 };
        files = pinned.files;
      } else {
        if (observed.previous_unavailable_reason === "previous_helper_snapshot_missing")
          fail(409, "上一发行缺少完整管理所需的执行组件快照，请先审阅切换至仅监控模式，再重新生成回退计划");
        if (!observed.previous || observed.previous.state_schema !== 1 || !SHA.test(observed.previous.artifact_sha256)
          || !observed.previous.source_revision || !observed.previous.build_id) fail(409, "没有具备可验证构建身份的上一发行，不能自动回退");
        target = { ...observed.previous, sha256: observed.previous.artifact_sha256, arch: observed.arch, platform: "linux" };
        files = catalog.pinScripts();
      }
      const operationID = id(), expires = new Date(deps.now().getTime() + 15 * 60_000).toISOString();
      const helper = observed.runtime_mode === "root" ? helperRelease(machine.id, observed.current, observed.permission_generation) : null;
      if (observed.runtime_mode === "root" && (!helper || !helper.activation_id)) fail(409, "Agent 签名执行通道尚未确认当前构建，请等待恢复后重新生成维护计划");
      const planBody = { machine: { id: machine.id, name: machine.name, address: machine.address, port: machine.port, agent_id: machine.agent_id },
        ssh_account: sshAccountSnapshot(machine), credential_revision: sshCredentialRevision(credential),
        credential: { id: credential.id, method: credential.method, retention: credential.retention, expires_at: credential.expires_at },
        action: input.action, runtime_mode:observed.runtime_mode??'user',permission_generation:observed.permission_generation??1,
        ...(override?{force_unknown:override}:{}),
        ...(helper ? { helper: { executor_id: helper.id, install_generation: helper.install_generation, activation_id: helper.activation_id } } : {}),
        current: { ...observed.current, service_active: observed.service_active, release: { ...observed.current } }, target, files,
        target_revision: access.revision(machine), expires_at: expires,
        steps: ["核对主机、Agent 身份与当前程序指纹", "下载并校验审批固定的维护器和发行包", "保留已审批的运行账户、权限代次和内部执行身份", "通过独立 systemd 维护器切换同一 Agent 程序", "确认目标构建的新进程已同步平台配置", "确认成功；失败时仅恢复已验证的同账户程序"],
        warnings: ["维护期间暂停该主机的新任务派发和领取。", "保留主机 ID、Agent 身份、配置、队列和游标；不会重新接入。", "升级不会提升运行权限；账户切换需要独立审阅。", "结果未知时只读核对；确认超时仅回退到已验证的同账户程序，不自动重试。"] };
      db.transaction(() => {
        const selected = access.credential(machine.id, credential.id); assertSSHAccount(selected.machine, planBody.ssh_account);
        if (sshCredentialRevision(selected.credential) !== planBody.credential_revision) fail(409, "ssh_credential_changed");
        assertFree(machine.id); assertTarget(access.get(machine.id),override);
        db.run("INSERT INTO machine_agent_updates(id,machine_id,agent_id,credential_id,action,status,plan_json,created_at,created_by) VALUES(?,?,?,?,?,'awaiting_approval',?,?,?)",
          operationID, machine.id, machine.agent_id, credential.id, input.action, JSON.stringify(planBody), at(), actorID);
        event(operationID,"ready");
        bind?.(operationID);
      });
      pruneCache();
      return view(row(machine.id, operationID));
    } finally { preparation.release();if(laneHeld)access.busy.delete(machine.id); }
  };
  const assertPlan = (operation: any, beforeStart = false, requireCredential = true, approvedAt = at()) => {
    const machine = access.get(operation.machine_id), body = JSON.parse(operation.plan_json);
    if (machine.agent_id !== operation.agent_id || access.revision(machine) !== body.target_revision) fail(409, "主机连接或 Agent 身份已变化，原维护计划不可执行");
    assertTarget(machine,body.force_unknown,beforeStart);
    const selected = requireCredential ? access.credential(machine.id, operation.credential_id) : undefined;
    if (selected) { assertSSHAccount(selected.machine, body.ssh_account); if (sshCredentialRevision(selected.credential) !== body.credential_revision) fail(409, "ssh_credential_changed"); }
    if (body.runtime_mode === "root") {
      const helper = access.executionStatus?.(machine.id)?.executor;
      if (!helper || helper.id !== body.helper?.executor_id || helper.install_generation !== body.helper?.install_generation || helper.state !== "active")
        fail(409, "agent_update_helper_identity_changed");
    }
    if (beforeStart && !(Date.parse(body.expires_at) > Date.parse(approvedAt))) fail(409, "维护计划已过期，请取消并重新生成");
    return { machine: selected?.machine ?? machine, plan: body };
  };
  const heartbeat = (operation: any, remote: AgentUpdateRemoteStatus, target = true, observedBootID?: string) => {
    const machine = access.get(operation.machine_id);
    if (machine.agent_id !== operation.agent_id) return false;
    const node = db.get<any>("SELECT * FROM agents WHERE id=?", operation.agent_id);
    if (!node?.heartbeat || !Number.isFinite(Date.parse(node.last_seen)) || Date.parse(node.last_seen) < Date.parse(operation.started_at)
      || deps.now().getTime() - Date.parse(node.last_seen) > 90_000) return false;
    let value: any;
    try { value = JSON.parse(node.heartbeat); } catch { return false; }
    const planBody = JSON.parse(operation.plan_json), expected = target ? planBody.target : planBody.current;
    if((planBody.runtime_mode==='root'||planBody.permission_generation>1)&&!value.runtime)return false;
    if(value.runtime && (!validAgentRuntimeObservation(value.runtime) || value.runtime.mode!==(planBody.runtime_mode??'user') || value.runtime.permission_generation!==(planBody.permission_generation??1)))return false;
    if (planBody.runtime_mode === "root") {
      const helper = helperRelease(machine.id, expected, planBody.permission_generation);
      if (!helper || helper.id !== planBody.helper?.executor_id || helper.install_generation !== planBody.helper?.install_generation
        || !helper.activation_id || helper.activation_id === planBody.helper?.activation_id
        || Date.parse(helper.last_seen) < Date.parse(operation.started_at)
        || helper.ordinary_task_identity?.uid !== value.runtime.uid || helper.ordinary_task_identity?.gid !== value.runtime.gid) return false;
    }
    const boot = observedBootID ?? remote.local_health?.boot_id;
    if (!boot || value.boot_id !== boot || value.boot_id === planBody.current.boot_id || value.last_error !== "") return false;
    if (target) {
      if (value.release?.version !== expected.version || value.release?.source_revision !== expected.source_revision
        || value.release?.build_id !== expected.build_id || value.release?.state_schema !== 1
        || value.release?.artifact_sha256 !== (expected.artifact_sha256 ?? expected.sha256)) return false;
    } else if (value.version !== expected.version || expected.artifact_sha256 && value.release?.artifact_sha256 !== expected.artifact_sha256) return false;
    try { return Boolean(value.config_revision) && value.config_revision === new NodeStore(db, deps.now).effective(operation.agent_id).config.revision; }
    catch { return false; }
  };
  const validateRemote = (operation: any, remote: AgentUpdateRemoteStatus) => {
    const p = JSON.parse(operation.plan_json);
    if (remote.operation_id !== operation.id || remote.agent_id !== operation.agent_id
      || remote.from.fingerprint !== p.current.fingerprint
      || remote.target.version !== p.target.version || remote.target.build_id !== p.target.build_id
      || remote.target.artifact_sha256 !== (p.target.artifact_sha256 ?? p.target.sha256)
      || remote.target.source_revision !== p.target.source_revision) fail(409, "远端维护回执与已审批计划不一致");
  };
  const saveRemote = (operation: any, remote: AgentUpdateRemoteStatus, allowCommit = false, verification?: { boot_id: string; fingerprint: string; verified_at: string }) => {
    validateRemote(operation, remote);
    event(operation.id,remote.status);
    const planBody = JSON.parse(operation.plan_json), needsHelper = planBody.runtime_mode === "root";
    const healthy = Boolean(remote.local_health?.service_active && remote.local_health.identity_matches && remote.local_health.release_matches
      && (!needsHelper || remote.local_health.helper_active));
    const original = planBody.current;
    const restored = remote.status === "rolled_back" && remote.restored_fingerprint === original.fingerprint
      && remote.local_health.identity_matches && remote.local_health.release_matches
      && (!needsHelper || remote.local_health.helper_active)
      && (original.service_active === false ? remote.local_health.service_active === false : healthy);
    const terminal = remote.status === "succeeded" && healthy && heartbeat(operation, remote, true, verification?.boot_id)
      ? "succeeded" : restored ? "rolled_back" : "";
    if (terminal) {
      db.run("UPDATE machine_agent_updates SET status=?,receipt_json=?,error=?,finished_at=?,ticket_hash='' WHERE id=? AND status IN ('running','verifying','unknown')",
        terminal, JSON.stringify(recoveryReceipt(operation.id,verification ? { ...remote, current_verification: verification } : remote)), terminal === "succeeded" ? "" : original.service_active === false ? "目标程序未通过健康确认，已恢复原程序；原服务此前停止，现仍停止" : "目标程序未通过健康确认，已恢复原程序", at(), operation.id);
      event(operation.id,terminal);
      return terminal;
    }
    if (remote.status === "rollback_failed") {
      db.run("UPDATE machine_agent_updates SET status='unknown',receipt_json=?,error=?,ticket_hash='' WHERE id=?", JSON.stringify(recoveryReceipt(operation.id,remote)), "远端自动回退未确认，需人工检查服务；禁止重复维护", operation.id);
      event(operation.id,"unknown");
      return "unknown";
    }
    db.run("UPDATE machine_agent_updates SET receipt_json=? WHERE id=?", JSON.stringify(recoveryReceipt(operation.id,remote)), operation.id);
    if (allowCommit && remote.status === "waiting_confirmation" && healthy && heartbeat(operation, remote)) return "commit";
    return "";
  };
  const markUnknown = (operationID: string, message: string) => { const changed=db.run("UPDATE machine_agent_updates SET status='unknown',ticket_hash='',error=? WHERE id=? AND status IN ('running','verifying')", message, operationID);if(changed.changes)event(operationID,"unknown"); };
  const verifyWorkerStopped = async (machine: MachineSummary | SSHMachineTarget, credential: any, operationID: string, signal: AbortSignal) => {
    const { stdout } = await ssh(machine, credential, workerStopEvidenceCommand(operationID), signal, undefined, 8000);
    if (!/^workerStopped=true(?: [a-z_]+=[^\n]+)*$/m.test(stdout)) fail(409, "recovery_worker_running");
    return stdout.trim();
  };
  const wait = (ms: number) => new Promise<void>((resolve, reject) => {
    if (controller.signal.aborted) return reject(Error("closed"));
    const done = () => { controller.signal.removeEventListener("abort", abort); resolve(); };
    const timer = setTimeout(done, ms), abort = () => { clearTimeout(timer); controller.signal.removeEventListener("abort", abort); reject(Error("closed")); };
    controller.signal.addEventListener("abort", abort, { once: true });
  });
  const observe = async (machineID: string, operationID: string, credentialID: string) => {
    const deadline = Date.now() + healthTimeout;
    let commitRequested = false;
    try {
      while (!controller.signal.aborted && Date.now() < deadline) {
        const operation = row(machineID, operationID);
        if (!WORKING.has(operation.status)) return;
        const { machine } = assertPlan(operation), { credential } = access.credential(machineID, credentialID);
        const result = await ssh(machine, credential, agentUpdateStatusCommand(operation.id), controller.signal);
        const remote = parseAgentUpdateStatus(result.stdout);
        if (remote.status === "failed") {
          validateRemote(operation, remote);
          const observed = await probe(machine, credential, controller.signal);
          const body = JSON.parse(operation.plan_json);
          validateProbe(machine, observed, false);
          if (observed.current.fingerprint !== body.current.fingerprint) fail(409, "失败回执后的当前程序已变化");
          db.run("UPDATE machine_agent_updates SET status='failed',receipt_json=?,finished_at=?,ticket_hash='',error=? WHERE id=?", JSON.stringify(recoveryReceipt(operation.id,remote)), at(), "核对确认维护未切换原程序", operation.id);
          event(operation.id,"failed");
          return;
        }
        const outcome = saveRemote(operation, remote, !commitRequested && !remote.worker_exit);
        if (["succeeded", "rolled_back", "failed", "unknown"].includes(outcome)) return;
        if (remote.worker_exit && ["accepted", "preparing", "switching", "waiting_confirmation"].includes(remote.status)) {
          const stopped = await verifyWorkerStopped(machine, credential, operation.id, controller.signal).catch(() => "");
          if (stopped) {
            markUnknown(operationID, "维护进程已退出，结果待核对。请先只读核对，再审阅恢复。");
            return;
          }
        }
        if (remote.status === "waiting_confirmation") db.run("UPDATE machine_agent_updates SET status='verifying' WHERE id=? AND status='running'", operation.id);
        if (outcome === "commit") {
          const bootID = remote.local_health.boot_id;
          const committed = parseAgentUpdateStatus((await ssh(machine, credential, agentUpdateCommitCommand(operation.id, bootID, remote.target.artifact_sha256), controller.signal)).stdout);
          validateRemote(operation, committed); commitRequested = true;
          if (saveRemote(operation, committed) === "succeeded") return;
        }
        await wait(pollInterval);
      }
      markUnknown(operationID, "平台观察期限已结束，维护结果待核对；请先只读核对，进程已停止时可审阅恢复");
    } catch {
      markUnknown(operationID, "维护结果暂不可确认；请先只读核对，进程已停止时可审阅恢复");
    } finally { access.busy.delete(machineID); }
  };
  const launchObserver = (machineID: string, operationID: string, credentialID: string) => {
    const promise = observe(machineID, operationID, credentialID).finally(() => running.delete(operationID));
    running.set(operationID, promise);
  };
  const requireRolloutApprover = (rollout: {assistant_review?: number}, actorID: string) => {
    if (rollout.assistant_review && !db.get("SELECT 1 FROM users WHERE id=? AND role='admin' AND active=1", actorID))
      fail(403, "human_admin_session_required");
  };
  const apply = async (machineID: string, operationID: string, actorID: string, signal: AbortSignal, rolloutID?: string) => {
    access.idle(machineID);
    const membership = db.get<{rollout_id:string}>("SELECT rollout_id FROM agent_update_rollout_items WHERE update_id=?", operationID);
    const rollout = rolloutID ? rolloutRow(rolloutID) : undefined;
    if (membership && (membership.rollout_id !== rolloutID || rollout?.status !== "running")) fail(409, "此维护属于更新批次，请从批次审阅并按顺序执行");
    if (rollout) requireRolloutApprover(rollout, actorID);
    const recheckGrant = () => {
      options.executionGrants?.assert("agent_update", operationID, false, actorID);
      if (rolloutID) options.executionGrants?.assert("agent_rollout", rolloutID, false, actorID);
    };
    recheckGrant();
    const batchApproval = rollout ? String(rollout.approved_at) : undefined;
    const operation = row(machineID, operationID);
    if (operation.status !== "awaiting_approval") fail(409, "维护计划已执行或不可用，不能重复执行");
    const { machine, plan: body } = assertPlan(operation, true, true, batchApproval), { credential } = access.credential(machineID, operation.credential_id);
    for (const file of Object.values(body.files) as PinnedAgentFile[]) catalog.verify(file);
    holdLane(machineID);
    let dispatched = false, observing = false;
    const executionSignal = operationSignal();
    try {
      const observed = await probe(machine, credential, executionSignal); validateProbe(machine, observed, operation.action !== "rollback");
      if (observed.current.fingerprint !== body.current.fingerprint) fail(409, "当前 Agent 程序已变化，请取消旧计划并重新审阅");
      if (observed.service_active !== body.current.service_active) fail(409, "当前 Agent 服务运行状态已变化，请取消旧计划并重新审阅");
      if((observed.runtime_mode??'user')!==(body.runtime_mode??'user')||(observed.permission_generation??1)!==(body.permission_generation??1))fail(409,'Agent 运行账户或权限代次已变化，请重新审阅');
      if (operation.action === "rollback" && observed.previous?.fingerprint !== body.target.fingerprint) fail(409, "保留的回退发行已变化，请重新审阅");
      if (rolloutID) {
        signal.throwIfAborted();
        const latest = rolloutRow(rolloutID);
        if (latest.status !== "running" || latest.approved_at !== batchApproval) fail(409, "升级批次已暂停或取消");
        requireRolloutApprover(latest, actorID);
      }
      assertPlan(operation, true, true, batchApproval); access.credential(machineID, credential.id);
      recheckGrant();
      const downloadToken = "lm_update_" + token();
      const startDeadline = new Date(deps.now().getTime() + 180_000).toISOString();
      const request: AgentUpdateStartRequest = { operation_id: operation.id, expected_agent_id: operation.agent_id,
        expected_fingerprint: body.current.fingerprint, expected_service_active: body.current.service_active, action: operation.action,
        target: { version: body.target.version, source_revision: body.target.source_revision, build_id: body.target.build_id,
          state_schema: 1, artifact_sha256: body.target.artifact_sha256 ?? body.target.sha256, arch: body.target.arch,
          ...(operation.action === "rollback" ? { fingerprint: body.target.fingerprint } : {}) }, confirm_timeout_seconds: 180, start_deadline: startDeadline };
      const command = agentUpdateStartCommand({ endpoint: deps.externalURL, machineID, operationID,
        scripts: { "update.sh": body.files["update.sh"].sha256, "update-runner.mjs": body.files["update-runner.mjs"].sha256 },
        ...(operation.action === "upgrade" ? { bundleSHA: body.target.sha256 } : {}), request });
      const changed = db.run("UPDATE machine_agent_updates SET status='running',approved_at=?,approved_by=?,started_at=?,plan_json=?,ticket_hash=?,ticket_expires_at=? WHERE id=? AND status='awaiting_approval'",
        at(), actorID, at(), JSON.stringify({ ...body, start_deadline: startDeadline }), hash(downloadToken), startDeadline, operationID);
      if (!changed.changes) fail(409, "维护计划已被其他请求执行");
      event(operationID,"starting");
      // Any failure after invoking start is unknown: the detached worker may already run.
      dispatched = true;
      const response = parseAgentUpdateStatus((await ssh(machine, credential, command, executionSignal, JSON.stringify({ download_token: downloadToken }) + "\n", 180_000)).stdout);
      validateRemote(operation, response);
      db.run("UPDATE machine_agent_updates SET ticket_hash='',receipt_json=? WHERE id=?", JSON.stringify(response), operationID);
      event(operationID,response.status);
      launchObserver(machineID, operationID, credential.id); observing = true;
      return view(row(machineID, operationID));
    } catch (error) {
      if (dispatched) {
        markUnknown(operationID, "维护连接中断或回执无效；远端可能仍运行，请先只读核对，进程已停止时可审阅恢复");
        return view(row(machineID, operationID));
      }
      if (error instanceof HTTPError) throw error;
      fail(502, "升级前 SSH 检查失败，未执行维护");
    } finally { if (!observing) access.busy.delete(machineID); }
  };
  const cancel = (machineID: string, operationID: string, rolloutID?: string) => {
    const membership = db.get<{rollout_id:string}>("SELECT rollout_id FROM agent_update_rollout_items WHERE update_id=?", operationID);
    if (membership && membership.rollout_id !== rolloutID) fail(409, "此维护属于更新批次，请取消批次中的未启动项");
    const operation = row(machineID, operationID);
    if (!["awaiting_approval", "cancelled"].includes(operation.status)) fail(409, "只能取消未执行的维护计划");
    db.run("UPDATE machine_agent_updates SET status='cancelled',ticket_hash='',finished_at=? WHERE id=? AND status='awaiting_approval'", at(), operationID);
    event(operationID,"cancelled");
    return view(row(machineID, operationID));
  };
  const reconcile = async (machineID: string, operationID: string, credentialID: string | undefined, signal: AbortSignal, resolution?: "keep_current", reason?: string, actor?: string) => {
    access.idle(machineID);
    const operation = row(machineID, operationID);
    if (operation.status !== "unknown") fail(409, "只有结果未知的维护需要核对");
    const { plan: approved } = assertPlan(operation, false, false);
    const selected = access.credential(machineID, credentialID ?? operation.credential_id), { machine, credential } = selected;
    const verifyingAccount = sshAccountSnapshot(machine), verifyingRevision = sshCredentialRevision(credential);
    const recheck = () => { const current = row(machineID, operationID); if (current.status !== "unknown" || current.plan_json !== operation.plan_json) fail(409, "reconciliation_plan_changed"); assertPlan(operation, false, false); const live = access.credential(machineID, credential.id); assertSSHAccount(live.machine, verifyingAccount); if (sshCredentialRevision(live.credential) !== verifyingRevision) fail(409, "reconciliation_credential_changed"); };
    holdLane(machineID);
    try {
      if (resolution === "keep_current") {
        // Admin escape hatch for the fingerprint-drift dead end: a fresh read-only
        // probe must prove the original service state still matches the plan.
        const body = JSON.parse(operation.plan_json);
        if (!Number.isFinite(Date.parse(body.start_deadline)) || deps.now().getTime() <= Date.parse(body.start_deadline)) fail(409, "启动确认窗口尚未结束，请稍后再次核对");
        const observed = await probe(machine, credential, signal);
        validateProbe(machine, observed, false);
        const target = approved.target;
        if (["version", "source_revision", "build_id"].every(key => (observed.current as any)[key] === target[key])
          && observed.current.artifact_sha256 === (target.artifact_sha256 ?? target.sha256))
          fail(409, "agent_update_keep_current_unverified：当前程序已是本次维护的目标发行，请改用只读核对确认提交结果");
        if (observed.service_active !== approved.current.service_active)
          fail(409, `agent_update_keep_current_unverified：原程序服务状态与审批计划不一致（计划 ${approved.current.service_active ? "运行中" : "停止"}，实际 ${observed.service_active ? "运行中" : "停止"}）`);
        recheck();
        db.run("UPDATE machine_agent_updates SET status='failed',receipt_json=?,error=?,finished_at=?,ticket_hash='' WHERE id=? AND status='unknown'",
          JSON.stringify({ ...recoveryReceipt(operation.id, {}), manual_keep_current: { reason, actor_id: actor, fingerprint: observed.current.fingerprint, service_active: observed.service_active, verified_at: at() } }),
          "管理员只读核对后确认维持原程序，本次维护未执行", at(), operationID);
        event(operationID, "keep_current");
        return view(row(machineID, operationID));
      }
      let remote: AgentUpdateRemoteStatus;
      try { remote = parseAgentUpdateStatus((await ssh(machine, credential, agentUpdateStatusCommand(operationID), signal)).stdout); }
      catch {
        // A lost start response may precede receipt creation. A fresh read-only
        // probe can prove the original program is still present and idle.
        const observed = await probe(machine, credential, signal);
        const body = JSON.parse(operation.plan_json);
        if (!Number.isFinite(Date.parse(body.start_deadline)) || deps.now().getTime() <= Date.parse(body.start_deadline)) fail(409, "启动确认窗口尚未结束，请稍后再次核对");
        validateOriginalProbe(machine, observed, approved, recoveryRequiresVerification(operation));
        recheck();
        db.run("UPDATE machine_agent_updates SET status='failed',receipt_json=?,error=?,finished_at=?,ticket_hash='' WHERE id=? AND status='unknown'", JSON.stringify(recoveryReceipt(operation.id,{ remote_unchanged: true, fingerprint: observed.current.fingerprint, verified_at: at() })), "只读核对确认原程序完整且无维护锁，本次维护未执行", at(), operationID);
        return view(row(machineID, operationID));
      }
      recheck();
      if (remote.status === "rollback_failed") {
        validateRemote(operation, remote);
        const observed = await probe(machine, credential, signal);
        // A stale lifecycle lock can survive an otherwise verified restore.
        // Never clear it until the exact approved original is healthy and the
        // maintenance worker is independently proven dead. The pre-cleanup
        // probe may still show the stale lifecycle fence, so ignore it here.
        validateOriginalProbe(machine, observed, approved, false, true);
        const beforeFingerprint = observed.current.fingerprint;
        let lockCleanup: { before_fingerprint: string; after_fingerprint: string; worker_evidence: string; cleaned_at: string } | undefined;
        if (observed.lifecycle_locked) {
          const unit = await ssh(machine, credential, agentUpdateStatusCommand(operationID), signal);
          if (JSON.parse(unit.stdout).status !== "rollback_failed") fail(409, "agent_update_recovery_unverified");
          // Reconcile uses the same bounded systemd/cgroup proof as recovery;
          // it must never clean a lifecycle lock while a worker can be live.
          const workerOutput = await verifyWorkerStopped(machine, credential, operationID, signal);
          const cleanup: { worker_evidence: string; cleaned_at: string } = { worker_evidence: workerOutput, cleaned_at: at() };
          try { await ssh(machine, credential, lifecycleLockCleanupCommand(), signal); }
          catch (cleanupError) {
            const failure = cleanupError instanceof SSHError ? cleanupError : undefined;
            const reason = failure?.remoteFailure?.remote_reason_code ?? failure?.code ?? "unknown";
            const exitCode = failure?.remoteFailure?.remote_exit_code;
            fail(409, `agent_update_lock_cleanup_failed:${reason}${exitCode == null ? "" : `:${exitCode}`}`);
          }
          const afterProbe = await probe(machine, credential, signal);
          validateOriginalProbe(machine, afterProbe, approved);
          if (afterProbe.lifecycle_locked) fail(409, `agent_update_lock_cleanup_unverified:${JSON.stringify({...cleanup, before_fingerprint: beforeFingerprint, after_fingerprint: afterProbe.current.fingerprint})}`);
          observed.current = afterProbe.current;
          observed.service_active = afterProbe.service_active;
          observed.lifecycle_locked = afterProbe.lifecycle_locked;
          observed.operation_lock = afterProbe.operation_lock;
          lockCleanup = { before_fingerprint: beforeFingerprint, after_fingerprint: afterProbe.current.fingerprint, worker_evidence: workerOutput.trim(), cleaned_at: at() };
        }
        // The failed recovery has already completed its restore pass once. A
        // fresh read-only probe—not the stale rollback receipt—is what proves
        // that the approved original is now running. No replay is allowed.
        validateOriginalProbe(machine, observed, approved);
        validateLifecycleFree(observed);
        const rollbackError = JSON.parse(operation.receipt_json || "{}").rollback_error_code;
        if (rollbackError !== "recovery_original_unhealthy") fail(409, "agent_update_recovery_unverified");
        recheck();
        db.run("UPDATE machine_agent_updates SET status='rolled_back',receipt_json=?,error='',finished_at=?,ticket_hash='' WHERE id=? AND status='unknown'", JSON.stringify(recoveryReceipt(operation.id,{ rollback_error_code: rollbackError, current_verification: { boot_id: observed.current.boot_id, fingerprint: observed.current.fingerprint, verified_at: at() }, recovery_closed_by: actor, ...(typeof lockCleanup !== 'undefined' ? { lifecycle_lock_cleanup: lockCleanup } : {}) })), at(), operationID);
        event(operationID,"rolled_back");
        return view(row(machineID, operationID));
      }
      if (remote.status === "failed") {
        validateRemote(operation, remote);
        const observed = await probe(machine, credential, signal);
        // A pre-switch worker rejection can observe a naturally stopped source.
        // A recovery receipt instead promises restoration of its approved state.
        validateOriginalProbe(machine, observed, approved, Boolean(remote.recovery) || recoveryRequiresVerification(operation));
        recheck();
        db.run("UPDATE machine_agent_updates SET status='failed',receipt_json=?,error=?,finished_at=? WHERE id=? AND status='unknown'", JSON.stringify(recoveryReceipt(operation.id,{ ...remote, current_verification: { boot_id: observed.current.boot_id, fingerprint: observed.current.fingerprint, verified_at: at() } })), "核对确认维护未切换原程序", at(), operationID);
        return view(row(machineID, operationID));
      }
      if (remote.status === "rolled_back") {
        validateRemote(operation, remote);
        // The receipt proves a historical restore, not the current host state.
        // A lost recovery response must still complete a fresh independent read.
        const observed = await probe(machine, credential, signal);
        validateOriginalProbe(machine, observed, approved);
        recheck();
        if (saveRemote(operation, remote, false, { boot_id: observed.current.boot_id, fingerprint: observed.current.fingerprint, verified_at: at() }) !== "rolled_back")
          fail(409, "agent_update_recovery_unverified");
        return view(row(machineID, operationID));
      }
      if (remote.status === "succeeded") {
        validateRemote(operation, remote);
        const observed = await probe(machine, credential, signal); validateProbe(machine, observed);
        const target = JSON.parse(operation.plan_json).target;
        if (!observed.current.boot_id || ["version", "source_revision", "build_id", "state_schema", "arch"].some(key => observed.current[key as keyof typeof observed.current] !== target[key])
          || observed.current.artifact_sha256 !== (target.artifact_sha256 ?? target.sha256)) fail(409, "已提交维护的当前发行尚未核对，请检查主机真实状态");
        recheck();
        // Commit evidence belongs to the historical process. A later restart
        // does not invalidate it: verify the current process independently and
        // preserve both boot IDs in the audit receipt.
        saveRemote(operation, remote, false, { boot_id: observed.current.boot_id, fingerprint: observed.current.fingerprint, verified_at: at() });
      } else saveRemote(operation, remote, false); // Reconciliation never commits a waiting update.
      return view(row(machineID, operationID));
    } finally {
      const current = row(machineID, operationID);
      db.run("UPDATE machine_agent_updates SET receipt_json=? WHERE id=?", JSON.stringify({ ...JSON.parse(current.receipt_json), approved_ssh_account: approved.ssh_account, verification_ssh_account: verifyingAccount, verification_credential_id: credential.id, verification_credential_revision: verifyingRevision }), operationID);
      access.busy.delete(machineID);
    }
  };
  const recover = async(machineID:string,operationID:string,input:any,actor:string,signal:AbortSignal) => {
    fields(input,['confirm','expected_revision','credential_id']);
    if(input.confirm!==true)fail(400,'必须明确确认维护恢复');
    if(typeof input.expected_revision!=='string'||!SHA.test(input.expected_revision))fail(400,'invalid expected_revision');
    const credentialID=input.credential_id===undefined?undefined:string(input.credential_id,'credential_id',64);
    access.idle(machineID);
    const operation=row(machineID,operationID);
    if(operation.status!=='unknown')fail(409,'只有结果未知的维护可以恢复');
    const pinned=recoveryPin(operation);
    if(input.expected_revision!==pinned.revision)fail(409,'agent_update_recovery_revision_changed');
    if(recoveryRequiresVerification(operation))fail(409,'agent_update_recovery_verification_required');
    const {plan:approved}=assertPlan(operation,false,false);
    const assertRuntime=()=>{const runtime=table('machine_agent_runtime')?db.get<any>('SELECT * FROM machine_agent_runtime WHERE machine_id=?',machineID):undefined;
      if(runtime&&(runtime.agent_id!==operation.agent_id||runtime.runtime_mode!==approved.runtime_mode||runtime.permission_generation!==approved.permission_generation))fail(409,'agent_update_recovery_identity_changed');};
    assertRuntime();
    const selected=access.credential(machineID,credentialID??operation.credential_id),{machine,credential}=selected;
    const verificationAccount=sshAccountSnapshot(machine),verificationRevision=sshCredentialRevision(credential);
    const recheck=()=>{const current=row(machineID,operationID);if(current.status!=='unknown'||current.plan_json!==operation.plan_json)fail(409,'agent_update_recovery_revision_changed');assertPlan(current,false,false);assertRuntime();const live=access.credential(machineID,credential.id);assertSSHAccount(live.machine,verificationAccount);if(sshCredentialRevision(live.credential)!==verificationRevision)fail(409,'reconciliation_credential_changed');};
    const request:AgentUpdateRecoveryRequest={operation_id:operation.id,expected_agent_id:operation.agent_id,expected_fingerprint:approved.current.fingerprint,
      expected_runtime_mode:approved.runtime_mode,expected_permission_generation:approved.permission_generation,
      expected_target:{version:approved.target.version,source_revision:approved.target.source_revision,build_id:approved.target.build_id,state_schema:1,arch:approved.target.arch,artifact_sha256:approved.target.artifact_sha256??approved.target.sha256}};
    const source=readFileSync(catalog.verify(pinned.file));
    if(hash(source)!==pinned.file.sha256)fail(409,'agent_update_recovery_revision_changed');
    const attempt:any={id:id(),actor_id:actor,requested_at:at(),runner_sha256:pinned.file.sha256,expected_revision:pinned.revision,approved_ssh_account:approved.ssh_account,
      verification_ssh_account:verificationAccount,verification_credential_id:credential.id,verification_credential_revision:verificationRevision,status:'dispatched'};
    const saveAttempt=()=>{const current=row(machineID,operationID),receipt=JSON.parse(current.receipt_json),attempts=Array.isArray(receipt.recovery_attempts)?receipt.recovery_attempts:[];
      const index=attempts.findIndex((item:any)=>item.id===attempt.id);if(index<0)attempts.push({...attempt});else attempts[index]={...attempt};
      db.run('UPDATE machine_agent_updates SET receipt_json=? WHERE id=?',JSON.stringify({...receipt,recovery_attempts:attempts}),operationID);};
    holdLane(machineID);let dispatched=false;
    try {
      recheck();saveAttempt();dispatched=true;
      const output=await ssh(machine,credential,agentUpdateRecoveryBootstrap(operationID,pinned.file.sha256),operationSignal(),JSON.stringify({runner_base64:source.toString('base64'),request})+'\n',660_000);
      let envelope:any;try{envelope=JSON.parse(output.stdout);}catch{fail(409,'agent_update_recovery_unverified');}
      if(envelope?.error_code&&!envelope.status){
        attempt.remote_error_code=/^[a-z_]{1,80}$/.test(envelope.error_code)?envelope.error_code:'recovery_unverified';
        if(['recovery_worker_running','recovery_unit_running','recovery_cgroup_running','recovery_guard_busy'].includes(attempt.remote_error_code))fail(409,'agent_update_recovery_running');
        fail(409,'agent_update_recovery_unverified');
      }
      const remote=parseAgentUpdateStatus(output.stdout);validateRemote(operation,remote);recheck();
      // A terminal remote receipt is necessary but not sufficient: independently
      // re-probe the original host before releasing the platform maintenance lane.
      db.run('UPDATE machine_agent_updates SET receipt_json=? WHERE id=?',JSON.stringify(recoveryReceipt(operationID,remote)),operationID);
      const observed=await probe(machine,credential,signal);recheck();validateOriginalProbe(machine,observed,approved);
      if(remote.status==='failed'&&remote.recovery?.action==='archive_preparing'){
        db.run("UPDATE machine_agent_updates SET status='failed',receipt_json=?,error=?,finished_at=?,ticket_hash='' WHERE id=? AND status='unknown'",JSON.stringify(recoveryReceipt(operationID,remote)),'已核对维护进程停止且原程序健康，本次维护在切换前中断',at(),operationID);
      } else if(remote.status==='rolled_back'&&remote.recovery?.action==='restore_previous'){
        if(saveRemote(operation,remote)!=='rolled_back')fail(409,'agent_update_recovery_unverified');
      } else fail(409,'agent_update_recovery_unverified');
      attempt.status='verified';attempt.finished_at=at();saveAttempt();
      return view(row(machineID,operationID));
    } catch(error) {
      if(dispatched){attempt.status='unknown';attempt.finished_at=at();saveAttempt();
        db.run("UPDATE machine_agent_updates SET error=? WHERE id=? AND status='unknown'",'恢复结果待核对；请先只读核对，不要重复派发恢复',operationID);}
      if(error instanceof HTTPError)throw error;
      fail(502,'恢复结果待核对；请先只读核对，不要重复派发恢复');
    } finally {access.busy.delete(machineID);}
  };
  const rolloutRow = (rolloutID: string) => {
    const value = db.get<any>("SELECT * FROM agent_update_rollouts WHERE id=?", rolloutID);
    if (!value) fail(404, "Agent 更新批次不存在"); return value;
  };
  const rolloutView = (rolloutID: string): RolloutView => {
    const { assistant_review, ...rollout } = rolloutRow(rolloutID);
    const items = db.all<UpgradeReference & {machine_name: string}>(
      "SELECT i.*,m.name AS machine_name FROM agent_update_rollout_items i LEFT JOIN managed_machines m ON m.id=i.machine_id WHERE rollout_id=? ORDER BY position",
      rolloutID,
    ).map(({machine_id, machine_name, update_id}) => {
      const update = view(row(machine_id, update_id));
      return {machine_id, machine_name, update_id, status: update.status, update};
    });
    const revision = assistant_review ? hash(JSON.stringify(items.map(item => [item.update_id, item.status, item.update.plan]))) : "";
    return { ...rollout, items, ...(revision ? { review_revision: revision } : {}) };
  };
  const saveRollout = (rolloutID: string, operations: Pick<AgentUpdate, "machine_id" | "id">[], actorID: string, target: string, start: boolean, assistantReview: boolean) => {
    const now = at();
    db.run(`INSERT INTO agent_update_rollouts(id,status,target_sha256,created_at,created_by,updated_at,approved_at,assistant_review)
      VALUES(?,?,?,?,?,?,?,?)`, rolloutID, start ? "running" : "awaiting_approval", target, now, actorID, now, start ? now : "", assistantReview);
    operations.forEach((operation, position) => db.run("INSERT INTO agent_update_rollout_items(rollout_id,machine_id,update_id,position) VALUES(?,?,?,?)",
      rolloutID, operation.machine_id, operation.id, position));
  };
  const assistantGroupUpgrades = (references: UpgradeReference[], actorID: string, requireAll = false, bind?: (id: string) => void) => db.transaction(() => {
    const unique = [...new Map(references.map(ref => [ref.update_id, ref])).values()];
    const operations = unique.map(ref => row(ref.machine_id, ref.update_id)).filter(operation =>
      operation.status === "awaiting_approval" && operation.action === "upgrade" && operation.created_by === actorID &&
      !db.get("SELECT 1 FROM agent_update_rollout_items WHERE update_id=?", operation.id),
    );
    if (requireAll) {
      if (operations.length !== references.length) fail(409, "部分升级计划已执行、不可用或已加入批次，请先核对原记录");
      for (const operation of operations) assertPlan(operation, true);
    }
    if (operations.length < 2) return;
    if (operations.length > 20 || new Set(operations.map(operation => operation.machine_id)).size !== operations.length)
      fail(400, "每批请选择 1–20 台不同主机");
    const rolloutID = id();
    saveRollout(rolloutID, operations, actorID, "", false, true);
    bind?.(rolloutID);
    return { id: rolloutID, update_ids: operations.map(operation => operation.id as string) };
  });
  const runRollout = (rolloutID: string, actorID: string) => {
    if (rolloutWorkers.has(rolloutID)) return;
    const work = (async () => {
      try {
        while (!controller.signal.aborted && rolloutRow(rolloutID).status === "running") {
          const items = rolloutView(rolloutID).items;
          const acknowledged = new Set(JSON.parse(rolloutRow(rolloutID).acknowledged_json));
          if (items.some(item => ["failed", "rolled_back", "unknown"].includes(item.status) && !acknowledged.has(item.update_id))) {
            db.run("UPDATE agent_update_rollouts SET status='paused',updated_at=?,error=? WHERE id=? AND status='running'", at(), "有主机失败、回退或结果未知，批次已暂停，请核对后明确继续", rolloutID); return;
          }
          const next = items.find(item => item.status === "awaiting_approval");
          if (!next) {
            db.run("UPDATE agent_update_rollouts SET status=?,updated_at=?,error='' WHERE id=? AND status='running'", items.every(item => item.status === "succeeded") ? "succeeded" : "failed", at(), rolloutID); return;
          }
          await apply(next.machine_id, next.update_id, actorID, controller.signal, rolloutID);
          const operation = running.get(next.update_id);
          if (operation) await operation;
        }
      } catch {
        db.run("UPDATE agent_update_rollouts SET status='paused',updated_at=?,error=? WHERE id=? AND status='running'", at(), "批次执行条件已变化，已暂停；请检查凭据、审批期限和主机状态", rolloutID);
      }
    })().finally(() => rolloutWorkers.delete(rolloutID));
    rolloutWorkers.set(rolloutID, work);
  };
  const prefix = "/api/v1/machines/:id/agent-updates";
  router.get("/api/v1/agent-releases", access.safe(ctx => ctx.json({ releases: catalog.list() })));
  router.get(prefix, access.safe(ctx => { access.get(ctx.params.id); ctx.json(list(ctx.params.id)); }));
  router.get(prefix + "/:updateId", access.safe(ctx => { access.get(ctx.params.id); ctx.json(view(row(ctx.params.id, ctx.params.updateId))); }));
  router.post(prefix + "/plan", access.safe(async ctx => { deps.auth.requireAdmin(ctx); const input=await ctx.body() as AgentUpdateInput;if(input?.force_unknown)human(ctx);ctx.json(await plan(ctx.params.id,input,ctx.user.id,ctx.signal,"review",true), 201); }));
  router.post(prefix + "/start", access.safe(async ctx => {
    deps.auth.requireAdmin(ctx); fields(await ctx.body(), []);
    const proposed=await plan(ctx.params.id,{action:"upgrade"},ctx.user.id,ctx.signal,"automatic");
    try { ctx.json(await apply(ctx.params.id,proposed.id,ctx.user.id,operationSignal()),202); }
    catch(error) { if(row(ctx.params.id,proposed.id).status==="awaiting_approval")cancel(ctx.params.id,proposed.id); throw error; }
  }));
  router.post(prefix + "/:updateId/apply", access.safe(async ctx => {
    deps.auth.requireAdmin(ctx); const input = fields(await ctx.body(), ["confirm"]);
    if (input.confirm !== true) fail(400, "必须明确确认维护计划");
    if(JSON.parse(row(ctx.params.id,ctx.params.updateId).plan_json).force_unknown)human(ctx);
    if (options.executionGrants?.assert("agent_update", ctx.params.updateId, false, ctx.user.id)) {
      human(ctx);
      checkRequestOrigin(ctx.req, deps.externalURL, true);
    }
    ctx.json(await apply(ctx.params.id, ctx.params.updateId, ctx.user.id, operationSignal()), 202);
  }));
  router.post(prefix + "/:updateId/cancel", access.safe(async ctx => { deps.auth.requireAdmin(ctx); fields(await ctx.body(), []); ctx.json(cancel(ctx.params.id, ctx.params.updateId)); }));
  router.post(prefix + "/:updateId/reconcile", access.safe(async ctx => { deps.auth.requireAdmin(ctx); const input = fields(await ctx.body(), ["credential_id", "resolution", "reason"]);
    let resolution: "keep_current" | undefined;
    if (input.resolution != null) {
      if (input.resolution !== "keep_current") fail(400, "resolution 仅支持 keep_current");
      const reason = String(input.reason ?? "").trim();
      if (!reason) fail(400, "keep_current 需要填写核对说明");
      if (reason.length > 500) fail(400, "invalid reason");
      resolution = input.resolution;
    }
    await reconcile(ctx.params.id, ctx.params.updateId, input.credential_id == null ? undefined : string(input.credential_id, "credential_id"), ctx.signal, resolution, resolution ? String(input.reason).trim() : undefined, ctx.user.id);
    if (!resolution) markRecoveryVerification(ctx.params.id,ctx.params.updateId,ctx.user.id);
    ctx.json(view(row(ctx.params.id,ctx.params.updateId))); }));
  router.post(prefix + '/:updateId/recover',access.safe(async ctx=>{deps.auth.requireAdmin(ctx);ctx.json(await recover(ctx.params.id,ctx.params.updateId,await ctx.body(),ctx.user.id,ctx.signal));}));
  router.get(prefix + "/:updateId/downloads/:file", access.safe(async ctx => {
    const operation = row(ctx.params.id, ctx.params.updateId), bearer = String(ctx.req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!WORKING.has(operation.status) || !operation.ticket_hash || hash(bearer) !== operation.ticket_hash || Date.parse(operation.ticket_expires_at) <= deps.now().getTime()) fail(401, "无效或过期的 Agent 维护下载票据");
    const { plan: body } = assertPlan(operation), file = body.files[ctx.params.file] as PinnedAgentFile | undefined;
    if (!["bundle.tar.gz", "update.sh", "update-runner.mjs"].includes(ctx.params.file) || !file) fail(404, "file not found");
    const path = catalog.verify(file);
    ctx.res.writeHead(200, { "content-type": "application/octet-stream", "content-length": file.size,
      "cache-control": "private, no-store", vary: "Authorization", "x-lightmoni-sha256": file.sha256 });
    await pipeline(createReadStream(path), ctx.res, { signal: ctx.signal });
  }), { public: true });
  const createRollout = async (input: Record<string, any>, actor: string, signal: AbortSignal, automatic: boolean, start: boolean, bind?: (id: string) => void) => {
    if (!Array.isArray(input.machine_ids) || !input.machine_ids.length || input.machine_ids.length > 20
      || input.machine_ids.some((mid: any) => typeof mid !== "string") || new Set(input.machine_ids).size !== input.machine_ids.length) fail(400, "每批请选择 1–20 台不同主机");
    const target = automatic ? "" : catalog.get(string(input.target_sha256, "target_sha256", 64)).sha256;
    if (input.credential_ids != null) {
      fields(input.credential_ids, input.machine_ids);
      for (const value of Object.values(input.credential_ids)) string(value, "credential_id");
    }
    const planned: AgentUpdate[] = [];
    const rolloutID = id();
    const assistantReview = automatic && !start;
    try {
      for (const mid of input.machine_ids) {
        try {
          planned.push(await plan(mid, { action: "upgrade", target_sha256: target || undefined, credential_id: input.credential_ids?.[mid] }, actor, signal, automatic ? "automatic" : "review"));
        } catch (error) {
          if (assistantReview && error instanceof HTTPError) fail(error.status, mid + " · " + error.message);
          throw error;
        }
      }
      signal.throwIfAborted();
      db.transaction(() => {
        if (start) for (const operation of planned) assertPlan(row(operation.machine_id, operation.id), true);
        saveRollout(rolloutID, planned, actor, target, start, assistantReview);
        bind?.(rolloutID);
      });
    } catch (error) {
      for (const operation of planned) {
        if (row(operation.machine_id, operation.id).status === "awaiting_approval") cancel(operation.machine_id, operation.id);
      }
      throw error;
    }
    if (start) runRollout(rolloutID, actor);
    return rolloutView(rolloutID);
  };
  router.get("/api/v1/agent-rollouts", access.safe(ctx => {
    deps.auth.requireAdmin(ctx);
    ctx.json(db.all<{id:string}>("SELECT id FROM agent_update_rollouts ORDER BY created_at DESC,rowid DESC LIMIT 50").map(value => rolloutView(value.id)));
  }));
  router.get("/api/v1/agent-rollouts/:rolloutId", access.safe(ctx => {
    deps.auth.requireAdmin(ctx);
    ctx.json(rolloutView(ctx.params.rolloutId));
  }));
  for (const action of ["plan", "start"] as const) router.post("/api/v1/agent-rollouts/" + action, access.safe(async ctx => {
    deps.auth.requireAdmin(ctx);
    const start = action === 'start';
    const input = fields(await ctx.body(), start ? ["machine_ids"] : ["machine_ids", "target_sha256", "credential_ids"]);
    ctx.json(await createRollout(input, ctx.user.id, ctx.signal, start, start), start ? 202 : 201);
  }));
  for (const action of ["apply", "resume", "pause", "cancel"] as const) router.post("/api/v1/agent-rollouts/:rolloutId/" + action, access.safe(async ctx => {
    deps.auth.requireAdmin(ctx); const input = fields(await ctx.body(), ["apply", "resume"].includes(action) ? ["confirm", "expected_revision"] : []);
    if (["apply", "resume"].includes(action) && input.confirm !== true) fail(400, "必须明确确认批次");
    const rollout = rolloutRow(ctx.params.rolloutId);
    if (rollout.assistant_review) {
      human(ctx);
      checkRequestOrigin(ctx.req, deps.externalURL, true);
      requireRolloutApprover(rollout, ctx.user.id);
    }
    if (action === "cancel") {
      if (["succeeded", "failed"].includes(rollout.status)) fail(409, "已结束的批次不能取消");
      db.transaction(() => {
        db.run("UPDATE agent_update_rollouts SET status='cancelled',updated_at=? WHERE id=?", at(), rollout.id);
        for (const item of rolloutView(rollout.id).items) if (item.status === "awaiting_approval") cancel(item.machine_id, item.update_id, rollout.id);
      });
    } else if (action === "pause") {
      if (rollout.status !== "running" && rollout.status !== "paused") fail(409, "只能暂停运行中的批次");
      db.run("UPDATE agent_update_rollouts SET status='paused',updated_at=? WHERE id=?", at(), rollout.id);
    } else {
      if (rollout.status !== (action === "apply" ? "awaiting_approval" : "paused")) fail(409, "批次状态不允许此操作");
      options.executionGrants?.assert("agent_rollout", rollout.id, false, ctx.user.id);
      const current = rolloutView(rollout.id);
      if (rollout.assistant_review && input.expected_revision !== current.review_revision) fail(409, "agent_rollout_plan_changed");
      const items = current.items;
      if (items.some(item => ["unknown", "running", "verifying"].includes(item.status))) fail(409, "先核对正在运行或结果未知的主机");
      // Explicit resume acknowledges known failures, and continues only untouched plans.
      const approvedAt = at();
      const pinnedFiles = new Map<string,PinnedAgentFile>();
      for (const item of items.filter(item => item.status === "awaiting_approval")) {
        options.executionGrants?.assert("agent_update", item.update_id, false, ctx.user.id);
        const {plan: reviewed} = assertPlan(row(item.machine_id, item.update_id), true, true, approvedAt);
        for (const file of Object.values(reviewed.files) as PinnedAgentFile[]) pinnedFiles.set(file.sha256, file);
      }
      for (const file of pinnedFiles.values()) catalog.verify(file);
      db.run("UPDATE agent_update_rollouts SET status='running',updated_at=?,approved_at=?,error='',acknowledged_json=? WHERE id=?",
        approvedAt, approvedAt, JSON.stringify(items.filter(item => ["failed", "rolled_back"].includes(item.status)).map(item => item.update_id)), rollout.id);
      runRollout(rollout.id, ctx.user.id);
    }
    ctx.json(rolloutView(rollout.id), 202);
  }));
  const machineState = (machineID: string, agentID: string) => {
    let agent_release: any = null;
    const node = agentID ? db.get<any>("SELECT * FROM agents WHERE id=?", agentID) : undefined;
    if (node?.heartbeat) try {
      const heartbeat = JSON.parse(node.heartbeat);
      if (heartbeat.release && typeof heartbeat.release === "object") agent_release = { version: String(heartbeat.release.version ?? node.version ?? ""),
        source_revision: String(heartbeat.release.source_revision ?? ""), build_id: String(heartbeat.release.build_id ?? ""),
        state_schema: heartbeat.release.state_schema === 1 ? 1 : null, artifact_sha256: SHA.test(heartbeat.release.artifact_sha256 ?? "") ? heartbeat.release.artifact_sha256 : "", boot_id: String(heartbeat.boot_id ?? "") };
      else if (node.version) agent_release = { version: node.version, source_revision: "", build_id: "", state_schema: null, artifact_sha256: "", boot_id: "" };
    } catch { /* Unknown metadata remains unknown. */ }
    const pendingOperation = pending(machineID), last = db.get<any>("SELECT id,status FROM machine_agent_updates WHERE machine_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1", machineID);
    let target: AgentRelease | undefined;
    try { target = catalog.list().find(release => release.arch === node?.arch); } catch { /* Do not advertise an invalid release directory. */ }
    const state = !agentID ? "not_installed" : pendingOperation ? "in_progress" : !agent_release?.artifact_sha256 || !target ? "unknown"
      : target.sha256 === agent_release.artifact_sha256 ? "current" : "update_available";
    return { agent_release, agent_update: { state, target_sha256: target?.sha256 ?? "", target_version: target?.version ?? "", last_status: last?.status ?? "", last_operation_id: last?.id ?? "" } };
  };
  return { listReleases: () => catalog.list(), assistantPlan: (machineID, input, actorID, signal, bind) => plan(machineID, input, actorID, signal, "assistant", false, bind), assistantGet: (machineID, operationID) => view(row(machineID, operationID)),
    assistantPlanRollout: (machineIDs, actorID, signal, bind) => createRollout({machine_ids:machineIDs},actorID,signal,true,false,bind), assistantGetRollout: rolloutView,
    assistantGroupUpgrades,
    list, pending, assertFree, machineState,
    async close() { controller.abort(); await Promise.allSettled([...running.values(), ...rolloutWorkers.values()]); } };
}
