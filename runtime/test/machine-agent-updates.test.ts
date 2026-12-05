import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB } from "../src/shared/sqlite.js";
import { Router, fail } from "../src/shared/http.js";
import { cipher, hash } from "../src/shared/crypto.js";
import type { Dependencies } from "../src/shared/types.js";
import { registerAssistant } from "../src/assistant/index.js";
import { registerManagedMachines, type SSHRunner } from "../src/server/managed-machines.js";
import { NodeStore } from "../src/server/nodes-model.js";
import { createAgentUpdatesSchema } from "../src/server/machine-agent-updates.js";
import { SSHError } from "../src/server/machine-ssh.js";
import { AgentReleaseCatalog } from "../src/server/machine-agent-updates-catalog.js";
import { assertNoPendingAgentUpdate, hasPendingAgentUpdate } from "../src/server/machine-agent-updates-guard.js";
import { TaskRunStore } from "../src/server/task-center.js";
import { registerAgentJobs } from "./helpers/domain-jobs.js";
import { SCRIPT_TASK_CAPABILITY } from "../src/shared/task-center.js";
import { ExecutionGrantRegistry } from "../src/capabilities/execution-grants.js";

const OLD_BOOT = "11111111-1111-4111-8111-111111111111", NEW_BOOT = "22222222-2222-4222-8222-222222222222";
const oldRelease = { version: "0.1.0", source_revision: "1".repeat(40), build_id: "0.1.0-before", state_schema: 1,
  artifact_sha256: "1".repeat(64), arch: "amd64", fingerprint: "a".repeat(64), boot_id: OLD_BOOT };
const previousRelease = { ...oldRelease, artifact_sha256: "2".repeat(64), build_id: "0.1.0-previous", fingerprint: "b".repeat(64) };
type Mode = "success" | "rollback" | "wrong_build" | "same_boot" | "wrong_config" | "last_error" | "disconnect" | "missing_receipt" | "hold" | "failed" | "service_state_changed" | "wrong_uid" | "string_uid" | "missing_uid"
  | "helper_inactive" | "helper_old_release" | "helper_old_activation" | "helper_stale" | "helper_wrong_identity" | "rollback_failed_unhealthy";

function releaseFiles(directory: string) {
  mkdirSync(directory, { recursive: true });
  const file = "lightmoni-agent_0.1.0_linux_amd64.tar.gz", bytes = Buffer.from("approved immutable agent archive");
  writeFileSync(join(directory, file), bytes);
  writeFileSync(join(directory, "update.sh"), "#!/bin/sh\n# trusted updater\n");
  writeFileSync(join(directory, "update-runner.mjs"), "// trusted maintenance worker\n");
  const release = { version: "0.1.0", source_revision: "3".repeat(40), build_id: "0.1.0-new-build", state_schema: 1,
    platform: "linux", arch: "amd64", file, sha256: hash(bytes), size: bytes.length, build_time: "2026-10-30T00:00:00Z" };
  writeFileSync(join(directory, "agent-releases.json"), JSON.stringify({ schema: 1, releases: [release] }));
  return release;
}
async function fixture(t: any, healthTimeout = 300, uninstallerUpdated?: boolean, drainTimeoutMs?: number) {
  const directory = mkdtempSync(join(tmpdir(), "lightmoni-agent-updates-")), downloads = join(directory, "downloads"), release = releaseFiles(downloads);
  const db = new DB(":memory:"), router = new Router(), user = { id: "admin", name: "Admin", role: "admin" };
  let clock = new Date("2026-10-30T00:00:00Z"), origin = "";
  const deps = { db, router, ...cipher(Buffer.alloc(32, 5)), now: () => clock, externalURL: "https://lightmoni.example.test",
    auth: { user: () => user, requireAdmin(ctx: any) { if (ctx.user.role !== "admin") fail(403, "admin required"); } },
    logger: { info() {}, warn() {}, error() {} },
  } as unknown as Dependencies;
  router.auth = deps.auth;
  router.externalURL = deps.externalURL;
  const nodes = new NodeStore(db, deps.now), modes = new Map<string, Mode>(), calls: any[] = [], observations = new Map<string, any>(), states = new Map<string, any>(), helpers = new Map<string, any>();
  const credentials = { has: () => true, authenticate: () => ({}) } as any;
  const stoppedWorkerEvidence = "workerStopped=true active=inactive state=inactive load=loaded main=0 control=0 job=0 group=/system.slice/unit populated=0 procs=0";
  let workerEvidence = stoppedWorkerEvidence, lifecycleLockCleanupCalls = 0;
  let recoveryUnavailable = false;
  let recoveryHook: ((input:any,operation:any)=>Promise<any>)|undefined;
  let probeHook: ((input:any)=>Promise<void>)|undefined;
  let downloadHook: ((input: any, operation: any) => Promise<void>) | undefined;
  const heartbeat = (operation: any, status: any, mode: Mode) => {
    const revision = nodes.effective(operation.agent_id).config.revision;
    const value: any = { agent_id: operation.agent_id, version: status.target.version, release: { ...status.target },
      boot_id: mode === "same_boot" ? OLD_BOOT : NEW_BOOT, last_error: mode === "last_error" ? "report temporarily failed" : "",
      config_revision: mode === "wrong_config" ? "outdated" : revision, task_capabilities: [], runtime:{mode:"root",permission_generation:1,uid:995,gid:995} };
    if (mode === "wrong_build") value.release.build_id = "unapproved-build";
    if (["wrong_uid","string_uid","missing_uid"].includes(mode)) value.runtime={mode:"root",permission_generation:1,gid:995,...(mode==="missing_uid"?{}:{uid:mode==="string_uid"?"995":0})};
    db.run("UPDATE agents SET version=?,heartbeat=?,last_seen=? WHERE id=?", status.target.version, JSON.stringify(value), clock.toISOString(), operation.agent_id);
    const helper=helpers.get(operation.machine_id);
    helper.activation_id=mode==='helper_old_activation'?OLD_BOOT:NEW_BOOT;
    helper.release=mode==='helper_old_release'?oldRelease:{...status.target};
    helper.last_seen=mode==='helper_stale'?new Date(clock.getTime()-1000).toISOString():clock.toISOString();
    helper.ordinary_task_identity.uid=mode==='helper_wrong_identity'?996:995;
  };
  const runner: SSHRunner = async input => {
    calls.push(input);
    const mid = input.machine.id, mode = modes.get(mid) ?? "success";
    if (input.command.includes("unmanaged_installation")) {
      if (probeHook) await probeHook(input);
      return { stdout: JSON.stringify(observations.get(mid)), stderr: "", stages: ["probe"] };
    }
    const operation = db.get<any>("SELECT * FROM machine_agent_updates WHERE machine_id=? AND status IN ('running','verifying','unknown') ORDER BY rowid DESC LIMIT 1", mid);
    if (!operation) throw Error("fixture operation missing");
    const body = JSON.parse(operation.plan_json);
    if(input.command.includes('lightmoni-agent-recovery.XXXXXX')){
      if(!recoveryHook)throw Error('fixture recovery hook missing');
      return {stdout:JSON.stringify(await recoveryHook(input,operation)),stderr:'',stages:['recover']};
    }
    if (input.command.includes("cgroup.events") && input.command.includes("lightmoni-agent-update-")) {
      if (recoveryUnavailable) throw new SSHError("ssh_failed", { remote_exit_code: 28, remote_reason_code: "recovery_worker_running" });
      if (workerEvidence.startsWith("exit ")) throw Error(workerEvidence.slice(5));
      return { stdout: workerEvidence, stderr: "", stages: ["worker_evidence"] };
    }
    if (input.command.includes("lightmoni-agent-lifecycle.lock")) {
      lifecycleLockCleanupCalls++;
      const observation = observations.get(mid);
      if (observation) observation.lifecycle_locked = false;
      return { stdout: "lifecycleLockClear=true\n", stderr: "", stages: ["lock_cleanup"] };
    }
    if (input.command.includes(".update-bootstrap.XXXXXX")) {
      if (downloadHook) await downloadHook(input, operation);
      if (mode === "missing_receipt") throw Error("connection lost before start receipt");
      const state = { schema: 1, operation_id: operation.id, agent_id: operation.agent_id, status: "accepted", from: body.current,
        target: { version: body.target.version, source_revision: body.target.source_revision, build_id: body.target.build_id, state_schema: 1,
          artifact_sha256: body.target.artifact_sha256 ?? body.target.sha256, arch: body.target.arch },
        local_health: { service_active: false, helper_active: false, identity_matches: false, release_matches: false, boot_id: "" },
        started_at: clock.toISOString(), updated_at: clock.toISOString() };
      states.set(operation.id, state);
      if (mode === "disconnect") throw Error("connection lost after detached start");
      return { stdout: JSON.stringify(state), stderr: "", stages: ["start"] };
    }
    const state = states.get(operation.id);
    if (!state) throw Error("receipt does not exist");
    if (input.command.includes("update-runner.mjs commit")) {
      state.commit_requested = true;
      return { stdout: JSON.stringify(state), stderr: "", stages: ["commit_request"] };
    }
    if (input.command.includes("update-runner.mjs status")) {
      if (mode === "hold" || mode === "disconnect") return { stdout: JSON.stringify(state), stderr: "", stages: ["status"] };
      if (mode === "rollback_failed_unhealthy") {
        state.status = "rollback_failed"; state.rollback_error_code = "recovery_original_unhealthy";
      }
      else if (mode === "failed") state.status = "failed";
      else if (mode === "service_state_changed") {
        state.status = "failed"; state.error_code = "service_state_changed";
        observations.get(mid).service_active = false;
      }
      else if (mode === "rollback") {
        state.status = "rolled_back"; state.restored_fingerprint = body.current.fingerprint;
        state.local_health = { service_active: body.current.service_active !== false, helper_active: true, identity_matches: true, release_matches: true, boot_id: NEW_BOOT };
      } else {
        state.status = state.commit_requested ? "succeeded" : "waiting_confirmation";
        state.local_health = { service_active: true, helper_active: mode !== 'helper_inactive', identity_matches: true, release_matches: true, boot_id: mode === "same_boot" ? OLD_BOOT : NEW_BOOT };
        heartbeat(operation, state, mode);
      }
      if (uninstallerUpdated !== undefined) state.uninstaller_updated = uninstallerUpdated;
      return { stdout: JSON.stringify(state), stderr: "", stages: ["status"] };
    }
    throw Error("unexpected fixture SSH command");
  };
  const executionGrants = new ExecutionGrantRegistry(deps);
  const machines = registerManagedMachines(deps, { sshRunner: runner, agentCredentials: credentials, downloadsDir: downloads, executionGrants,
    dataDir: directory, updatePollIntervalMs: 5, updateHealthTimeoutMs: healthTimeout, updateDrainTimeoutMs: drainTimeoutMs });
  // Domain tests inject the trusted store's signed-observation view. JWS
  // authentication of that view is covered in privileged-executors.test.ts.
  machines.registerExecutorBootstrap({getStatus:(machineID:string)=>({executor:helpers.get(machineID)??null,capabilities:{}})} as any);
  const domainJobs = registerAgentJobs(deps,{agentCredentials:credentials});
  const server = createServer(async (req, res) => { if (!await router.handle(req, res)) { res.writeHead(404); res.end(); } });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); origin = "http://127.0.0.1:" + (server.address() as any).port;
  t.after(async () => { await machines.close?.(); domainJobs.close?.(); server.closeAllConnections(); server.close(); db.close(); rmSync(directory, { recursive: true, force: true }); });
  const request = async (path: string, method = "GET", body?: any, headers: Record<string, string> = {}) => {
    const response = await fetch(origin + "/api/v1" + path, { method, headers: { ...(body == null ? {} : { "content-type": "application/json" }), ...headers }, body: body == null ? undefined : JSON.stringify(body) });
    const raw = await response.text(); let data: any; try { data = JSON.parse(raw); } catch { data = raw; }
    return { status: response.status, raw, data };
  };
  const host = async (name = "test-host") => {
    const created = await request("/machines", "POST", { name, address: name + ".example.test" }); assert.equal(created.status, 201, created.raw);
    const mid = created.data.id, agent = "agent-" + mid;
    const account=await request(`/machines/${mid}/accounts`,"POST",{username:"root",make_default:true});assert.equal(account.status,201,account.raw);
    const credential = await request(`/machines/${mid}/accounts/${account.data.id}/credentials`, "POST", { method: "password", secret: "  actual-login-secret\t", retention: "managed", confirm_managed: true });
    assert.equal(credential.status, 201, credential.raw);
    db.run("UPDATE managed_machines SET agent_id=?,platform='linux',arch='amd64',host_key_fingerprint=? WHERE id=?", agent, "SHA256:fixture-server-identity", mid);
    db.run("INSERT INTO agents(id,host_id,hostname,version,platform,arch,last_seen,heartbeat) VALUES(?,?,?,'0.1.0','linux','amd64',?,?)", agent, "identity-" + mid, name, clock.toISOString(), JSON.stringify({ version: "0.1.0", boot_id: OLD_BOOT, release: oldRelease, task_capabilities: [], runtime:{mode:"root",permission_generation:1,uid:995,gid:995} }));
    db.run("INSERT INTO machine_agent_runtime(machine_id,agent_id,runtime_mode,permission_generation,updated_at) VALUES(?,?,'root',1,?)",mid,agent,clock.toISOString());
    observations.set(mid, { schema: 1, ready: true, agent_id: agent, arch: "amd64", service_active: true, lifecycle_locked: false, operation_lock: false,
      current: { ...oldRelease }, previous: { ...previousRelease },runtime_mode:"root",permission_generation:1,helper_active:true });
    helpers.set(mid,{id:agent,install_generation:1,state:'active',online:true,last_seen:clock.toISOString(),activation_id:OLD_BOOT,release:{...oldRelease},ordinary_task_identity:{account:'lightmoni-agent',uid:995,gid:995,permission_generation:1}});
    return { id: mid, agent, account:account.data.id, credential: credential.data.credential_id };
  };
  const plan = (mid: string, action = "upgrade") => request(`/machines/${mid}/agent-updates/plan`, "POST", { action, ...(action === "upgrade" ? { target_sha256: release.sha256 } : {}) });
  const apply = (mid: string, operationID: string) => request(`/machines/${mid}/agent-updates/${operationID}/apply`, "POST", { confirm: true });
  const settle = async (mid: string, operationID: string) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const operation = (await request(`/machines/${mid}/agent-updates/${operationID}`)).data;
      if (!["running", "verifying"].includes(operation.status)) return operation;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw Error("update fixture did not settle");
  };
  const taskStore=()=>{
    const tasks=new TaskRunStore(deps,credentials);
    tasks.ordinaryTaskIdentity=(machineID,agentID,executorID,generation)=>{
      const runtime=db.get<any>("SELECT * FROM machine_agent_runtime WHERE machine_id=? AND agent_id=? AND runtime_mode='root'",machineID,agentID);
      const executor=db.get<any>("SELECT id FROM privileged_executors WHERE id=? AND machine_id=? AND agent_id=? AND install_generation=? AND state='active'",executorID,machineID,agentID,generation);
      return runtime&&executor?{account:"lightmoni-agent",uid:995,gid:995,permission_generation:runtime.permission_generation}:null;
    };
    tasks.nodes.taskScriptCapabilities=(machineID,agentID)=>tasks.ordinaryTaskIdentity?.(machineID,agentID,agentID,1)?["task.script.v1","task.script.v2"]:[];
    return tasks;
  };
  const helper=(agentID:string)=>{const host=db.get<any>("SELECT id FROM managed_machines WHERE agent_id=?",agentID);return {id:agentID,machine_id:host.id,agent_id:agentID,install_generation:1};};
  return { taskStore, helper, helpers, directory, downloads, release, db, deps, user, nodes, machines, request, host, plan, apply, settle, modes, calls, observations, states, credentials, executionGrants,
    advance(seconds: number) { clock = new Date(clock.getTime() + seconds * 1000); },
    setRecoveryHook(hook: typeof recoveryHook){recoveryHook=hook;},
    setWorkerEvidence(value:string){workerEvidence=value;}, setRecoveryUnavailable(value:boolean){recoveryUnavailable=value;},
    get lifecycleLockCleanupCalls(){return lifecycleLockCleanupCalls;},
    setProbeHook(hook: typeof probeHook){probeHook=hook;},
    setDownloadHook(hook: typeof downloadHook) { downloadHook = hook; }, origin };
}

test("external Agent maintenance verifies its grant during preparation and again before dispatch", async t => {
  const f = await fixture(t);
  const host = await f.host();
  let revoked = false;
  f.executionGrants.use(() => { if (revoked) fail(403, "authorization_revoked"); });
  const update = await f.machines.agentUpdates!.assistantPlan(host.id, { action: "upgrade", target_sha256: f.release.sha256 },
    f.user.id, new AbortController().signal, id => f.executionGrants.bind("agent_update", id, {
      grant_id: "external-fixture-grant", user_id: f.user.id, source: "mcp", reason: "verified test plan",
    }));
  assert.equal(update.status, "awaiting_approval");
  assert.equal(f.calls.length, 1);
  const path = `/machines/${host.id}/agent-updates/${update.id}/apply`;
  assert.equal((await f.request(path, "POST", { confirm: true })).status, 403);
  f.setProbeHook(async () => { revoked = true; });
  const rejected = await f.request(path, "POST", { confirm: true }, { cookie: "lm_session=fixture", origin: f.deps.externalURL });
  assert.equal(rejected.status, 403, rejected.raw);
  assert.equal(rejected.data.error, "authorization_revoked");
  assert.equal(f.calls.length, 2);
  assert.equal(f.machines.agentUpdates!.assistantGet(host.id, update.id).status, "awaiting_approval");
});

test("changing host defaults never replaces an approved SSH login account", async t => {
  const f = await fixture(t), h = await f.host();
  const proposed = await f.plan(h.id); assert.equal(proposed.status,201,proposed.raw);
  const account = await f.request(`/machines/${h.id}/accounts`, "POST", {username:"deploy",make_default:true});
  assert.equal(account.status,201,account.raw);
  const replacement = await f.request(`/machines/${h.id}/accounts/${account.data.id}/credentials`, "POST", {method:"password",secret:"unused-different-login",retention:"permanent",confirm_permanent:true});
  assert.equal(replacement.status,201,replacement.raw);
  assert.deepEqual(proposed.data.plan.ssh_account,{id:h.account,username:"root",revision:1});
  assert.equal((await f.apply(h.id,proposed.data.id)).status,202);
  assert.equal((await f.settle(h.id,proposed.data.id)).status,"succeeded");
  assert.ok(f.calls.every(c=>c.machine.account_id===h.account&&c.machine.username==="root"&&c.credentialID===h.credential));
});

test("an interrupted worker opens the original maintenance record after a stopped-process proof", async t => {
  const f = await fixture(t, 60_000), host = await f.host();
  f.modes.set(host.id, "hold");
  f.setRecoveryUnavailable(true);
  const proposed = await f.plan(host.id);
  assert.equal(proposed.status, 201, proposed.raw);
  const id = proposed.data.id;
  assert.equal((await f.apply(host.id, id)).status, 202);
  const exit = { schema: 1, result: "signal", exit_code: "killed", exit_status: 9 };
  Object.assign(f.states.get(id), { status: "preparing", worker_exit: exit });
  for (let attempt = 0; attempt < 50 && !f.calls.some(call => call.command.includes("cgroup.events")); attempt++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(f.calls.some(call => call.command.includes("cgroup.events")), "the exact worker must be checked");
  assert.equal((await f.request(`/machines/${host.id}/agent-updates/${id}`)).data.status, "running");
  f.setRecoveryUnavailable(false);
  const settled = await f.settle(host.id, id);
  assert.equal(settled.status, "unknown");
  assert.deepEqual(settled.receipt.worker_exit, exit);
  assert.match(settled.error, /维护进程已退出/);
  assert.match(settled.recovery_revision, /^[a-f0-9]{64}$/);
  assert.ok(hasPendingAgentUpdate(f.db, host.agent, host.id), "unknown must retain its maintenance fence");
  assert.ok(!f.calls.some(call => call.command.includes("update-runner.mjs commit")));
});

test('Agent upgrade planning reserves the host while an unclaimed platform inspection waits',async t=>{
 const f=await fixture(t),h=await f.host();
 const at=f.deps.now().toISOString(),operation='queued-inspection',job='inspection-job',resource='application';
 f.db.exec('CREATE TABLE ops_platform_runs(id TEXT,job_id TEXT,agent_id TEXT,state TEXT,payload_cipher TEXT,resource_id TEXT)');
 const payload={operation_id:operation,operation:'inspect',resource:{id:resource,agent_id:h.agent,config:{task:'workload.inspect'}}};
 f.db.run("INSERT INTO agent_jobs(id,agent_id,execution_principal,deployment_id,operation_id,state,actions_json,target_json,issued_at,expires_at,created_at,updated_at) VALUES(?,?,'privileged_executor',?,?,'queued',?,?,?,?,?,?)",job,h.agent,'platform-'+resource,operation,JSON.stringify([{kind:'operations',domain:'platform',operation_id:operation}]),JSON.stringify({operations_resource_id:resource}),at,new Date(f.deps.now().getTime()+900000).toISOString(),at,at);
 f.db.run('INSERT INTO ops_platform_runs VALUES(?,?,?,?,?,?)',operation,job,h.agent,'queued',f.deps.encrypt(JSON.stringify(payload)),resource);
 assert.equal(f.machines.get(h.id).capabilities.update_agent.available,true);
 f.setProbeHook(async()=>{assert.equal(hasPendingAgentUpdate(f.db,h.agent,h.id),true);});
 const planned=await f.plan(h.id);assert.equal(planned.status,201,planned.raw);
 assert.equal(f.db.get<any>('SELECT state FROM agent_jobs WHERE id=?',job)!.state,'queued');
 assert.equal(f.db.get<any>('SELECT count(*) n FROM machine_maintenance_preparations')!.n,0);
 assert.equal(hasPendingAgentUpdate(f.db,h.agent,h.id),true);
 f.setProbeHook(undefined);const applied=await f.apply(h.id,planned.data.id);assert.equal(applied.status,202,applied.raw);
 assert.equal((await f.settle(h.id,planned.data.id)).status,'succeeded');
 assert.equal(hasPendingAgentUpdate(f.db,h.agent,h.id),false);
});

test('one-click upgrade reserves the host and waits for an active inspection to finish',async t=>{
 const f=await fixture(t),h=await f.host(),at=f.deps.now().toISOString();
 f.db.run("INSERT INTO agent_jobs(id,agent_id,execution_principal,deployment_id,operation_id,state,lease_id,actions_json,target_json,issued_at,expires_at,created_at,updated_at) VALUES(?,?,'privileged_executor','platform-app','inspection','running','leased',?,?,?,?,?,?)",
   'running-inspection',h.agent,JSON.stringify([{kind:'operations',domain:'platform',operation_id:'inspection'}]),'{}',at,new Date(f.deps.now().getTime()+900000).toISOString(),at,at);
 const lease=f.machines.acquireTerminal(h.id,undefined,()=>{});
 assert.equal(f.machines.get(h.id).capabilities.update_agent.available,true);
 assert.equal(f.machines.get(h.id).capabilities.rollback_agent.available,false);
 assert.equal((await f.plan(h.id)).status,409,'ordinary review plans still require immediate idle');
 const pending=f.request(`/machines/${h.id}/agent-updates/start`,'POST',{});
 await new Promise(resolve=>setTimeout(resolve,50));
 assert.equal(hasPendingAgentUpdate(f.db,h.agent,h.id),true,'new work is fenced during drain');
 assert.equal(f.db.get<any>('SELECT count(*) n FROM machine_agent_updates')!.n,0,'maintenance has not started');
 f.db.run("UPDATE agent_jobs SET state='succeeded',lease_id='' WHERE id='running-inspection'");
 lease.release();
 const started=await pending;assert.equal(started.status,202,started.raw);
 assert.equal((await f.settle(h.id,started.data.id)).status,'succeeded');
});

test("assistant updates wait for a busy SSH lane and preserve the selected immutable release", async t => {
  const f = await fixture(t), h = await f.host();
  const lease = f.machines.acquireTerminal(h.id, undefined, () => {});
  const request = { action: "upgrade" as const, target_sha256: f.release.sha256 };
  const pending = f.machines.agentUpdates!.assistantPlan(h.id, request, "admin", new AbortController().signal);
  assert.equal(hasPendingAgentUpdate(f.db, h.agent, h.id), true);
  assert.equal(f.db.get<any>("SELECT count(*) AS n FROM machine_agent_updates")!.n, 0);
  assert.equal(f.calls.length, 0);
  lease.release();

  const plan = await pending;
  assert.equal(plan.status, "awaiting_approval");
  assert.equal(plan.plan.machine.id, h.id);
  assert.equal(plan.plan.target.sha256, request.target_sha256);
  assert.equal(f.calls.length, 1, "only the fixed preflight may run before approval");
  assert.equal(f.db.get<any>("SELECT count(*) AS n FROM machine_maintenance_preparations")!.n, 0);
});

test("cancelling an assistant update wait releases the preparation without invoking SSH", async t => {
  const f = await fixture(t), h = await f.host();
  const lease = f.machines.acquireTerminal(h.id, undefined, () => {});
  const controller = new AbortController();
  try {
    const pending = f.machines.agentUpdates!.assistantPlan(h.id, { action: "upgrade", target_sha256: f.release.sha256 }, "admin", controller.signal);
    assert.equal(hasPendingAgentUpdate(f.db, h.agent, h.id), true);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(hasPendingAgentUpdate(f.db, h.agent, h.id), false);
    assert.equal(f.db.get<any>("SELECT count(*) AS n FROM machine_agent_updates")!.n, 0);
    assert.equal(f.calls.length, 0);
  } finally {
    lease.release();
  }
});

test('unknown and timed-out active work release the upgrade preparation without starting maintenance',async t=>{
 const f=await fixture(t,300,undefined,20),h=await f.host(),at=f.deps.now().toISOString();
 f.db.run("INSERT INTO agent_jobs(id,agent_id,execution_principal,deployment_id,operation_id,state,lease_id,actions_json,target_json,issued_at,expires_at,created_at,updated_at) VALUES(?,?,'privileged_executor','platform-app','inspection','unknown','leased',?,?,?,?,?,?)",
   'unknown-inspection',h.agent,JSON.stringify([{kind:'operations',domain:'platform',operation_id:'inspection'}]),'{}',at,new Date(f.deps.now().getTime()+900000).toISOString(),at,at);
 assert.equal(f.machines.get(h.id).capabilities.update_agent.available,false);
 assert.equal((await f.request(`/machines/${h.id}/agent-updates/start`,'POST',{})).status,409);
 assert.equal(f.db.get<any>('SELECT count(*) n FROM machine_maintenance_preparations')!.n,0);
 f.db.run("UPDATE agent_jobs SET state='running' WHERE id='unknown-inspection'");
 const expired=await f.request(`/machines/${h.id}/agent-updates/start`,'POST',{});
 assert.equal(expired.status,409,expired.raw);
 assert.match(expired.raw,/等待主机现有任务结束超时/);
 assert.equal(f.db.get<any>('SELECT count(*) n FROM machine_maintenance_preparations')!.n,0);
 assert.equal(f.db.get<any>('SELECT count(*) n FROM machine_agent_updates')!.n,0);
});

test('forced upgrade pins an old unknown job and rejects new work or remote locks',async t=>{
 const f=await fixture(t),h=await f.host(),at=f.deps.now().toISOString(),cookie={cookie:'lm_session=fixture'};
 const seed=(jobID:string)=>f.db.run("INSERT INTO agent_jobs(id,agent_id,execution_principal,deployment_id,operation_id,state,lease_id,actions_json,target_json,issued_at,expires_at,created_at,updated_at) VALUES(?,?,'privileged_executor','platform-app',?,'unknown','leased',?,?,?,?,?,?)",
   jobID,h.agent,jobID,JSON.stringify([{kind:'operations',domain:'platform',operation_id:jobID}]),'{}',at,new Date(f.deps.now().getTime()+900000).toISOString(),at,at);
 seed('old-inspection');
 const path=`/machines/${h.id}/agent-updates/plan`,input={action:'upgrade',target_sha256:f.release.sha256,force_unknown:true,force_reason:'Checked host; original inspection process has ended'};
 assert.equal((await f.plan(h.id)).status,409);
 assert.equal((await f.request(path,'POST',input)).status,403,'force requires a human admin session');
 const planned=await f.request(path,'POST',input,cookie);assert.equal(planned.status,201,planned.raw);
 assert.deepEqual(planned.data.plan.force_unknown.blockers,[{kind:'agent_job',id:'old-inspection',state:'unknown'}]);
 const applyPath=`/machines/${h.id}/agent-updates/${planned.data.id}/apply`;
 assert.equal((await f.request(applyPath,'POST',{confirm:true})).status,403);
 seed('new-inspection');
 assert.equal((await f.request(applyPath,'POST',{confirm:true},cookie)).status,409,'new unknown work invalidates the reviewed snapshot');
 f.db.run("DELETE FROM agent_jobs WHERE id='new-inspection'");
 f.observations.get(h.id).operation_lock=true;
 assert.equal((await f.request(applyPath,'POST',{confirm:true},cookie)).status,409,'a remote operation lock still blocks force');
 f.observations.get(h.id).operation_lock=false;
 const started=await f.request(applyPath,'POST',{confirm:true},cookie);assert.equal(started.status,202,started.raw);
 assert.equal((await f.settle(h.id,planned.data.id)).status,'succeeded');
 assert.equal(f.db.get<any>("SELECT state FROM agent_jobs WHERE id='old-inspection'")?.state,'unknown','historical result is preserved');
});

test('creating an update plan prunes unreferenced cache pins',async t=>{
 const f=await fixture(t),first=await f.host();
 const planned=await f.plan(first.id);assert.equal(planned.status,201,planned.raw);
 const cache=join(f.directory,'agent-update-cache'),old=new Date('2020-01-01T00:00:00Z');
 const stale=Array.from({length:10},(_,index)=>'f'.repeat(63)+index.toString(16));
 for(const [index,name] of stale.entries()){const path=join(cache,name);writeFileSync(path,'stale');utimesSync(path,old,new Date(old.getTime()+index*1000));}
 const second=await f.host('cache-prune-second'),again=await f.plan(second.id);assert.equal(again.status,201,again.raw);
 // 10 stale pins are the oldest: the 8 newest files are the real pins plus the 5 newest stale entries.
 for(const name of stale.slice(0,5))assert.ok(!existsSync(join(cache,name)),`stale pin ${name} pruned`);
 for(const name of stale.slice(5))assert.ok(existsSync(join(cache,name)),`recent stale pin ${name} kept`);
 for(const host of [first.id,second.id]){
   const row=f.db.get<any>("SELECT plan_json FROM machine_agent_updates WHERE machine_id=? ORDER BY rowid DESC LIMIT 1",host)!;
   for(const file of Object.values(JSON.parse(row.plan_json).files))assert.ok(existsSync(join(cache,file.sha256)),'active plan pins survive pruning');
 }
});
test('one request chooses the probed architecture, starts upgrade and retains stage events',async t=>{
 const f=await fixture(t),h=await f.host();
 const arm={...f.release,arch:'arm64',file:'lightmoni-agent_0.1.0_linux_arm64.tar.gz',build_id:'0.1.0-arm-build',build_time:'2026-10-31T00:00:00Z'};
 const bytes=Buffer.from('approved arm64 archive');arm.sha256=hash(bytes);
 writeFileSync(join(f.downloads,arm.file),bytes);arm.size=bytes.length;
 writeFileSync(join(f.downloads,'agent-releases.json'),JSON.stringify({schema:1,releases:[f.release,arm]}));
 f.observations.get(h.id).arch='arm64';
 const started=await f.request(`/machines/${h.id}/agent-updates/start`,'POST',{});
 assert.equal(started.status,202,started.raw);
 assert.equal(started.data.plan.target.sha256,arm.sha256);
 assert.deepEqual(started.data.events.map((item:any)=>item.stage),['ready','starting','accepted']);
 assert.ok(f.calls.every(call=>call.credentialID===h.credential));
 assert.equal((await f.request(`/machines/${h.id}/agent-updates/start`,'POST',{})).status,409);
 const done=await f.settle(h.id,started.data.id);
 assert.equal(done.status,'succeeded');
 assert.ok(done.events.some((item:any)=>item.stage==='waiting_confirmation'));
 assert.equal(done.events.at(-1).stage,'succeeded');
 assert.equal((await f.request(`/machines/${h.id}/agent-updates/${done.id}`)).data.events.at(-1).stage,'succeeded');
});

test('one click upgrade defers a queued script without losing it',async t=>{
 const f=await fixture(t),h=await f.host(),tasks=f.taskStore();
 const task=tasks.nodes.task({name:'Queued script',type:'script',enabled:true,target_all:false,host_ids:[h.id],label_ids:[],
  schedule:{mode:'once'},script:{runtime:'node',code:"console.log('ok')",timeout_seconds:5,max_output_bytes:4096}},'queued-upgrade',true);
 const queued=tasks.dispatch(task.id,{confirm:true},'admin').runs[0];
 assert.equal(f.machines.get(h.id).capabilities.update_agent.available,true);
 const started=await f.request(`/machines/${h.id}/agent-updates/start`,'POST',{});
 assert.equal(started.status,202,started.raw);
 assert.equal(tasks.claimForHelper(f.helper(h.agent),{capabilities:[SCRIPT_TASK_CAPABILITY]}).run,null);
 assert.equal(tasks.get(queued.id).state,'queued');
 assert.equal((await f.settle(h.id,started.data.id)).status,'succeeded');
 assert.equal(tasks.get(queued.id).state,'queued');
});

test("unknown maintenance uses a new account only when explicitly selected and preserves approval evidence", async t => {
  const f = await fixture(t), h = await f.host(); f.modes.set(h.id,"disconnect");
  const proposed = await f.plan(h.id); assert.equal((await f.apply(h.id,proposed.data.id)).status,202);
  assert.equal((await f.settle(h.id,proposed.data.id)).status,"unknown");
  const approved = f.db.get<any>("SELECT plan_json FROM machine_agent_updates WHERE id=?",proposed.data.id)!.plan_json;
  const account = await f.request(`/machines/${h.id}/accounts`,"POST",{username:"recovery",make_default:true});
  const replacement = await f.request(`/machines/${h.id}/accounts/${account.data.id}/credentials`,"POST",{method:"password",secret:"unused-recovery-password",retention:"permanent",confirm_permanent:true});
  assert.equal(replacement.status,201,replacement.raw);
  f.db.run("UPDATE machine_credentials SET revoked_at=? WHERE id=?",f.deps.now().toISOString(),h.credential);
  const count = f.calls.length;
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${proposed.data.id}/reconcile`,"POST",{})).status,409);
  assert.equal(f.calls.length,count);
  const result = await f.request(`/machines/${h.id}/agent-updates/${proposed.data.id}/reconcile`,"POST",{credential_id:replacement.data.id});
  assert.equal(result.status,200,result.raw);
  assert.ok(f.calls.slice(count).every(c=>c.machine.account_id===account.data.id&&c.machine.username==="recovery"&&!c.command.includes(".update-bootstrap")&&!c.command.includes("update-runner.mjs commit")));
  const stored = f.db.get<any>("SELECT credential_id,plan_json,receipt_json FROM machine_agent_updates WHERE id=?",proposed.data.id)!;
  assert.equal(stored.credential_id,h.credential); assert.equal(stored.plan_json,approved);
  const receipt = JSON.parse(stored.receipt_json);
  assert.equal(receipt.approved_ssh_account.id,h.account); assert.equal(receipt.verification_ssh_account.id,account.data.id);
});

test("catalog distinguishes a new build at the same version and pins archive plus maintenance scripts", t => {
  const root = mkdtempSync(join(tmpdir(), "lm-update-catalog-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const downloads = join(root, "downloads"), release = releaseFiles(downloads), catalog = new AgentReleaseCatalog(downloads, join(root, "cache"));
  assert.equal(catalog.list()[0].version, oldRelease.version); assert.notEqual(catalog.list()[0].sha256, oldRelease.artifact_sha256);
  const pinned = catalog.pin(release.sha256);
  writeFileSync(join(downloads, release.file), "replaced after approval");
  writeFileSync(join(downloads, "update.sh"), "replaced updater");
  assert.equal(catalog.list().length, 0);
  assert.equal(readFileSync(catalog.verify(pinned.files["bundle.tar.gz"]), "utf8"), "approved immutable agent archive");
  assert.match(readFileSync(catalog.verify(pinned.files["update.sh"]), "utf8"), /trusted updater/);
  writeFileSync(catalog.path(pinned.files["bundle.tar.gz"]), "tampered cache");
  assert.throws(() => catalog.verify(pinned.files["bundle.tar.gz"]), /被修改/);
});

test("same-version approved upgrade commits only after new boot, exact release and synchronized control config", async t => {
  const f = await fixture(t), h = await f.host();
  const proposed = await f.plan(h.id); assert.equal(proposed.status, 201, proposed.raw); const operation = proposed.data;
  assert.equal(operation.plan.target.sha256, f.release.sha256); assert.equal(operation.plan.current.release.build_id, oldRelease.build_id);
  assert.equal(operation.plan.target.version, oldRelease.version); assert.notEqual(operation.plan.target.build_id, oldRelease.build_id);
  assert.equal(proposed.raw.includes("actual-login-secret"), false); assert.equal(proposed.raw.includes("lm_update_"), false);
  assert.equal((await f.apply(h.id, operation.id)).status, 202);
  const finished = await f.settle(h.id, operation.id); assert.equal(finished.status, "succeeded", JSON.stringify(finished));
  assert.equal(finished.receipt.local_health.boot_id, NEW_BOOT);
  assert.equal(f.calls.filter(input => input.command.includes("update-runner.mjs commit")).length, 1);
  assert.ok(f.calls.some(input => input.command.includes(".update-bootstrap") && input.stdin.includes("lm_update_")));
  assert.ok(f.calls.every(input => !input.command.includes("lm_update_") && !input.command.includes("actual-login-secret")));
  assert.equal(f.db.get<any>("SELECT ticket_hash FROM machine_agent_updates WHERE id=?", operation.id)!.ticket_hash, "");
  assert.equal(f.machines.get(h.id).agent_id, h.agent); assert.equal(f.machines.get(h.id).agent_release.build_id, f.release.build_id);
  assert.equal((await f.apply(h.id, operation.id)).status, 409);
  assert.equal(f.calls.filter(input => input.command.includes(".update-bootstrap")).length, 1);
});
test('legacy user installation cannot create a maintenance plan and receives the reinstall guidance',async t=>{const f=await fixture(t),h=await f.host();f.observations.set(h.id,{error_code:'legacy_agent_installation'});const r=await f.plan(h.id);assert.equal(r.status,409,r.raw);assert.equal(r.data.error,'旧安装不支持统一生命周期，请先使用原版本受管卸载，再重新安装');assert.equal(f.db.get<any>('SELECT count(*) n FROM machine_agent_updates')!.n,0);assert.equal(f.calls.some(c=>c.command.includes('.update-bootstrap')),false);});

for (const updated of [false, true]) test(`HTTP maintenance receipt retains uninstaller_updated=${updated}`, async t => {
  const f = await fixture(t, 300, updated), h = await f.host(), proposed = await f.plan(h.id);
  assert.equal(proposed.status, 201, proposed.raw);
  assert.equal((await f.apply(h.id, proposed.data.id)).status, 202);
  const finished = await f.settle(h.id, proposed.data.id);
  assert.equal(finished.status, "succeeded");
  assert.equal(finished.receipt.uninstaller_updated, updated);
  assert.equal(JSON.parse(f.db.get<any>("SELECT receipt_json FROM machine_agent_updates WHERE id=?", proposed.data.id)!.receipt_json).uninstaller_updated, updated);
});

test("maintenance records successful SSH use in both the host binding and shared credential library", async t => {
  const f = await fixture(t), h = await f.host(), untouched = await f.host("untouched-host");
  const source = f.db.get<{ connection_credential_id: string }>("SELECT connection_credential_id FROM machine_credentials WHERE id=?", h.credential)!.connection_credential_id;
  const unused = f.db.get<{ connection_credential_id: string }>("SELECT connection_credential_id FROM machine_credentials WHERE id=?", untouched.credential)!.connection_credential_id;
  assert.ok(source); assert.notEqual(source, unused);
  const usedAt = () => ({
    binding: f.db.get<{ last_used_at: string }>("SELECT last_used_at FROM machine_credentials WHERE id=?", h.credential)!.last_used_at,
    library: f.db.get<{ last_used_at: string }>("SELECT last_used_at FROM connection_credentials WHERE id=?", source)!.last_used_at,
  });
  assert.deepEqual(usedAt(), { binding: "", library: "" });
  f.advance(5);
  const operation = await f.plan(h.id); assert.equal(operation.status, 201, operation.raw);
  assert.deepEqual(usedAt(), { binding: f.deps.now().toISOString(), library: f.deps.now().toISOString() });
  f.advance(5);
  assert.equal((await f.apply(h.id, operation.data.id)).status, 202);
  assert.equal((await f.settle(h.id, operation.data.id)).status, "succeeded");
  const expected = f.deps.now().toISOString();
  assert.deepEqual(usedAt(), { binding: expected, library: expected });
  const listed = await f.request("/connection-credentials"); assert.equal(listed.status, 200);
  assert.equal(listed.data.find((credential: any) => credential.id === source).last_used_at, expected);
  assert.equal(listed.data.find((credential: any) => credential.id === unused).last_used_at, "");
});

test("revoking a shared credential cancels its pending maintenance before any remote start", async t => {
  const f = await fixture(t), h = await f.host();
  const operation = await f.plan(h.id); assert.equal(operation.status, 201, operation.raw);
  const source = f.db.get<{ connection_credential_id: string }>("SELECT connection_credential_id FROM machine_credentials WHERE id=?", h.credential)!.connection_credential_id;
  assert.equal((await f.request(`/connection-credentials/${source}/revoke`, "POST", { confirm: true })).status, 200);
  const saved = await f.request(`/machines/${h.id}/agent-updates/${operation.data.id}`);
  assert.equal(saved.data.status, "cancelled");
  assert.equal((await f.apply(h.id, operation.data.id)).status, 409);
  assert.equal(f.calls.some(call => call.command.includes(".update-bootstrap")), false);
});

for (const mode of ["wrong_build", "same_boot", "wrong_config", "last_error", "wrong_uid", "string_uid", "missing_uid",
  "helper_inactive", "helper_old_release", "helper_old_activation", "helper_stale", "helper_wrong_identity"] as const) test(`health gate refuses ${mode} and never sends commit`, async t => {
  const f = await fixture(t, 45), h = await f.host(); f.modes.set(h.id, mode);
  const operation = (await f.plan(h.id)).data;
  assert.equal((await f.apply(h.id, operation.id)).status, 202);
  const finished = await f.settle(h.id, operation.id); assert.equal(finished.status, "unknown");
  assert.equal(f.calls.some(input => input.command.includes("update-runner.mjs commit")), false);
  assert.equal(f.machines.get(h.id).capabilities.update_agent.reason, "agent_update_pending");
});

test('root upgrades pin the signed helper identity and reject replacement before bootstrap',async t=>{
 const f=await fixture(t),h=await f.host(),operation=await f.plan(h.id);
 assert.equal(operation.status,201,operation.raw);
 assert.deepEqual(operation.data.plan.helper,{executor_id:h.agent,install_generation:1,activation_id:OLD_BOOT});
 f.helpers.get(h.id).install_generation=2;
 assert.equal((await f.apply(h.id,operation.data.id)).status,409);
 assert.equal(f.calls.some(input=>input.command.includes('.update-bootstrap')),false);
});

test('a root upgrade plan requires the current release from the signed helper channel',async t=>{
 const f=await fixture(t),h=await f.host();f.helpers.get(h.id).release={...previousRelease};
 const operation=await f.plan(h.id);assert.equal(operation.status,409,operation.raw);
 assert.equal(f.db.get<any>('SELECT COUNT(*) AS n FROM machine_agent_updates')!.n,0);
});

test("automatic rollback needs restored program fingerprint, preserves identity and does not claim upgrade success", async t => {
  const f = await fixture(t), h = await f.host(); f.modes.set(h.id, "rollback");
  const operation = (await f.plan(h.id)).data; await f.apply(h.id, operation.id);
  const result = await f.settle(h.id, operation.id); assert.equal(result.status, "rolled_back");
  assert.equal(result.receipt.restored_fingerprint, oldRelease.fingerprint); assert.equal(f.machines.get(h.id).agent_id, h.agent);
  assert.equal(f.calls.some(input => input.command.includes("update-runner.mjs commit")), false);
});

test("plan validation covers replay, expiry, changed program, architecture and unsupported rollback identity", async t => {
  const f = await fixture(t), h = await f.host();
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/plan`, "POST", { action: "upgrade", target_sha256: "latest" })).status, 400);
  f.observations.get(h.id).arch = "arm64"; assert.equal((await f.plan(h.id)).status, 409); f.observations.get(h.id).arch = "amd64";
  const p = (await f.plan(h.id)).data;
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}/apply`, "POST", { confirm: false })).status, 400);
  f.observations.get(h.id).current.fingerprint = "c".repeat(64);
  assert.equal((await f.apply(h.id, p.id)).status, 409); assert.equal(f.calls.filter(input => input.command.includes(".update-bootstrap")).length, 0);
  await f.request(`/machines/${h.id}/agent-updates/${p.id}/cancel`, "POST", {}); f.observations.get(h.id).current.fingerprint = oldRelease.fingerprint;
  const expired = (await f.plan(h.id)).data; f.advance(901); assert.equal((await f.apply(h.id, expired.id)).status, 409);
  await f.request(`/machines/${h.id}/agent-updates/${expired.id}/cancel`, "POST", {});
  f.observations.get(h.id).previous.source_revision = "";
  assert.equal((await f.plan(h.id, "rollback")).status, 409);
});

test("explicit rollback is separately reviewed and goes through the same new-process confirmation", async t => {
  const f = await fixture(t), h = await f.host();
  const proposed = await f.plan(h.id, "rollback"); assert.equal(proposed.status, 201, proposed.raw);
  assert.equal(proposed.data.plan.target.sha256, previousRelease.artifact_sha256); assert.equal(proposed.data.plan.files["bundle.tar.gz"], undefined);
  await f.apply(h.id, proposed.data.id);
  assert.equal((await f.settle(h.id, proposed.data.id)).status, "succeeded");
});

test("a failed installed service can be explicitly rolled back to a healthy retained release", async t => {
  const f = await fixture(t), h = await f.host();
  f.observations.get(h.id).service_active = false;
  f.observations.get(h.id).current.boot_id = "";
  assert.equal((await f.plan(h.id)).status, 409, "upgrade still requires a healthy source");
  const proposed = await f.plan(h.id, "rollback"); assert.equal(proposed.status, 201, proposed.raw);
  assert.equal((await f.apply(h.id, proposed.data.id)).status, 202);
  assert.equal((await f.settle(h.id, proposed.data.id)).status, "succeeded");
});

test("failed rollback from an inactive source restores its original stopped state without an unknown deadlock", async t => {
  const f = await fixture(t), h = await f.host();
  f.observations.get(h.id).service_active = false; f.observations.get(h.id).current.boot_id = "";
  f.modes.set(h.id, "rollback");
  const p = (await f.plan(h.id, "rollback")).data;
  assert.equal(p.plan.current.service_active, false);
  assert.equal((await f.apply(h.id, p.id)).status, 202);
  const result = await f.settle(h.id, p.id);
  assert.equal(result.status, "rolled_back", JSON.stringify(result));
  assert.equal(result.receipt.local_health.service_active, false);
  assert.match(result.error, /仍停止/);
  assert.equal(f.machines.get(h.id).capabilities.update_agent.reason, "");
});

for (const beforeActive of [true, false]) test(`rollback plan rejects ${beforeActive ? "active to inactive" : "inactive to active"} source changes before dispatch`, async t => {
  const f = await fixture(t), h = await f.host();
  f.observations.get(h.id).service_active = beforeActive;
  const proposed = await f.plan(h.id, "rollback"); assert.equal(proposed.status, 201, proposed.raw);
  f.observations.get(h.id).service_active = !beforeActive;
  const rejected = await f.apply(h.id, proposed.data.id);
  assert.equal(rejected.status, 409, rejected.raw);
  assert.match(rejected.raw, /服务运行状态已变化/);
  assert.equal(f.calls.some(input => input.command.includes(".update-bootstrap")), false);
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${proposed.data.id}`)).data.status, "awaiting_approval");
});

test("a worker source-state rejection confirms unchanged inactive source as failed without an unknown fence", async t => {
  const f = await fixture(t), h = await f.host(); f.modes.set(h.id, "service_state_changed");
  const p = (await f.plan(h.id)).data;
  assert.equal((await f.apply(h.id, p.id)).status, 202);
  const result = await f.settle(h.id, p.id);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.receipt.error_code, "service_state_changed");
  assert.equal(f.observations.get(h.id).service_active, false);
  assert.equal(f.machines.get(h.id).capabilities.update_agent.reason, "");
  assert.equal(f.calls.some(input => input.command.includes("update-runner.mjs commit")), false);
});

test("a disconnected worker source-state rejection reconciles an unchanged inactive source as failed", async t => {
  const f = await fixture(t), h = await f.host(); f.modes.set(h.id, "disconnect");
  const p = (await f.plan(h.id)).data;
  assert.equal((await f.apply(h.id, p.id)).data.status, "unknown");
  const remote = f.states.get(p.id); remote.status = "failed"; remote.error_code = "service_state_changed";
  f.observations.get(h.id).service_active = false;
  const before = f.calls.length;
  const result = await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", {});
  assert.equal(result.data.status, "failed", result.raw);
  assert.equal(result.data.receipt.error_code, "service_state_changed");
  assert.equal(f.machines.get(h.id).capabilities.update_agent.reason, "");
  assert.equal(f.calls.slice(before).some(input => input.command.includes(" commit") || input.command.includes(".update-bootstrap")), false);
});

test("lost commit response can be reconciled after a later natural restart without rewriting commit boot", async t => {
  const f = await fixture(t), h = await f.host(); f.modes.set(h.id, "disconnect");
  const p = (await f.plan(h.id)).data;
  assert.equal((await f.apply(h.id, p.id)).data.status, "unknown");
  const remote = f.states.get(p.id), restartedBoot = "33333333-3333-4333-8333-333333333333";
  remote.status = "succeeded";
  remote.local_health = { service_active: true, helper_active: true, identity_matches: true, release_matches: true, boot_id: NEW_BOOT };
  Object.assign(f.helpers.get(h.id),{activation_id:restartedBoot,release:{...remote.target},last_seen:f.deps.now().toISOString()});
  f.observations.get(h.id).current = { ...remote.target, fingerprint: "c".repeat(64), boot_id: restartedBoot };
  f.modes.set(h.id, "hold");
  f.db.run("UPDATE agents SET heartbeat=?,last_seen=? WHERE id=?", JSON.stringify({ agent_id: h.agent, version: remote.target.version,
    release: remote.target, boot_id: restartedBoot, last_error: "", runtime:{mode:"root",permission_generation:1,uid:995,gid:995}, config_revision: f.nodes.effective(h.agent).config.revision }), f.deps.now().toISOString(), h.agent);
  const before = f.calls.length;
  const verified = await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", {});
  assert.equal(verified.data.status, "succeeded", verified.raw);
  assert.equal(verified.data.receipt.local_health.boot_id, NEW_BOOT);
  assert.equal(verified.data.receipt.current_verification.boot_id, restartedBoot);
  assert.equal(f.machines.get(h.id).capabilities.update_agent.reason, "");
  assert.equal(f.calls.slice(before).some(input => input.command.includes(" commit") || input.command.includes(".update-bootstrap")), false);
});

test("tickets bind host, operation, immutable files and expire once detached execution starts", async t => {
  const f = await fixture(t), h = await f.host(); const p = (await f.plan(h.id)).data;
  f.setDownloadHook(async (input, operation) => {
    const bearer = JSON.parse(input.stdin).download_token;
    const path = `/machines/${h.id}/agent-updates/${operation.id}/downloads/`;
    assert.equal((await f.request(path + "bundle.tar.gz")).status, 401);
    assert.equal((await f.request(path + "bundle.tar.gz", "GET", undefined, { authorization: "Bearer wrong" })).status, 401);
    const downloaded = await f.request(path + "bundle.tar.gz", "GET", undefined, { authorization: "Bearer " + bearer });
    assert.equal(downloaded.status, 200, downloaded.raw); assert.equal(hash(Buffer.from(downloaded.raw)), f.release.sha256);
    assert.equal((await f.request(path + "secrets.json", "GET", undefined, { authorization: "Bearer " + bearer })).status, 404);
    const stored = f.db.get<any>("SELECT ticket_hash FROM machine_agent_updates WHERE id=?", operation.id)!;
    assert.notEqual(stored.ticket_hash, bearer); assert.equal(stored.ticket_hash, hash(bearer));
  });
  await f.apply(h.id, p.id); await f.settle(h.id, p.id);
  const tokenValue = JSON.parse(f.calls.find(input => input.command.includes(".update-bootstrap")).stdin).download_token;
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}/downloads/bundle.tar.gz`, "GET", undefined, { authorization: "Bearer " + tokenValue })).status, 401);
});

test("a failed unhealthy-restore recovery can close as rolled_back only after a fresh original probe", async t => {
  const f = await fixture(t), h = await f.host(); f.modes.set(h.id, "rollback_failed_unhealthy");
  const planned = await f.plan(h.id); assert.equal(planned.status, 201, planned.raw);
  const applied = await f.apply(h.id, planned.data.id); assert.equal(applied.status, 202, applied.raw);
  await f.settle(h.id, planned.data.id);
  const receipt=JSON.parse(f.db.get<any>("SELECT receipt_json FROM machine_agent_updates WHERE id=?", planned.data.id).receipt_json);
  receipt.rollback_error_code="recovery_original_unhealthy";
  f.db.run("UPDATE machine_agent_updates SET status='unknown',finished_at='' WHERE id=?", planned.data.id);
  f.db.run("UPDATE machine_agent_updates SET receipt_json=? WHERE id=?", JSON.stringify(receipt), planned.data.id);
  const reconciled=await f.request(`/machines/${h.id}/agent-updates/${planned.data.id}/reconcile`,"POST",{});
  assert.equal(reconciled.status,200,reconciled.raw);assert.equal(reconciled.data.status,"rolled_back");
  const saved=await f.request(`/machines/${h.id}/agent-updates/${planned.data.id}`);assert.equal(saved.data.status,"rolled_back");
  assert.equal(saved.data.receipt.rollback_error_code,"recovery_original_unhealthy");
  assert.match(saved.data.receipt.current_verification.verified_at,/^2026-/);
});

test("SSH disconnect remains unknown; read-only reconciliation never commits a waiting operation", async t => {
  const f = await fixture(t), h = await f.host(); f.modes.set(h.id, "disconnect");
  const p = (await f.plan(h.id)).data, result = await f.apply(h.id, p.id); assert.equal(result.data.status, "unknown");
  const remote = f.states.get(p.id); remote.status = "waiting_confirmation"; remote.local_health = { service_active: true, helper_active: true, identity_matches: true, release_matches: true, boot_id: NEW_BOOT };
  const before = f.calls.length;
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", {})).data.status, "unknown");
  assert.equal(f.calls.slice(before).some(input => input.command.includes(" commit") || input.command.includes(".update-bootstrap")), false);
  remote.status = "rolled_back"; remote.restored_fingerprint = oldRelease.fingerprint;
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", {})).data.status, "rolled_back");
});

test("a missing start receipt cannot release the fence before start deadline or after a changed program", async t => {
  const f = await fixture(t), h = await f.host(); f.modes.set(h.id, "missing_receipt");
  const p = (await f.plan(h.id)).data; assert.equal((await f.apply(h.id, p.id)).data.status, "unknown");
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", {})).status, 409);
  f.advance(181); f.observations.get(h.id).current.fingerprint = "c".repeat(64);
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", {})).status, 409);
  f.observations.get(h.id).current.fingerprint = oldRelease.fingerprint;
  f.observations.get(h.id).service_active = false;
  const verified = await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", {});
  assert.equal(verified.data.status, "failed", verified.raw); assert.equal(verified.data.receipt.remote_unchanged, true);
});

test("keep_current resolution terminalizes a drifted unknown only with verified evidence", async t => {
  const f = await fixture(t), h = await f.host(); f.modes.set(h.id, "missing_receipt");
  const p = (await f.plan(h.id)).data; assert.equal((await f.apply(h.id, p.id)).data.status, "unknown");
  assert.equal(f.machines.get(h.id).capabilities.update_agent.available, false);
  f.advance(181);
  f.observations.get(h.id).current = { ...oldRelease, fingerprint: "c".repeat(64) };
  // The strict read-only reconciliation still refuses the drifted fingerprint.
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", {})).status, 409);
  // Input validation: unknown resolution values and a missing reason are refused.
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", { resolution: "other", reason: "x" })).status, 400);
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", { resolution: "keep_current" })).status, 400);
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", { resolution: "keep_current", reason: "   " })).status, 400);
  // The target identity guard: a probe that shows the target release refuses.
  f.observations.get(h.id).current = { ...p.plan.target, artifact_sha256: p.plan.target.artifact_sha256 ?? p.plan.target.sha256, fingerprint: "d".repeat(64), boot_id: NEW_BOOT, service_active: true };
  const switched = await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", { resolution: "keep_current", reason: "helper regenerated only" });
  assert.equal(switched.status, 409, switched.raw); assert.match(switched.raw, /agent_update_keep_current_unverified/);
  // Service state mismatch refuses.
  f.observations.get(h.id).current = { ...oldRelease, fingerprint: "c".repeat(64) };
  f.observations.get(h.id).service_active = false;
  const stopped = await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", { resolution: "keep_current", reason: "helper regenerated only" });
  assert.equal(stopped.status, 409, stopped.raw); assert.match(stopped.raw, /agent_update_keep_current_unverified/);
  // Healthy original service with a drifted fingerprint terminalizes the record.
  f.observations.get(h.id).service_active = true;
  const done = await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", { resolution: "keep_current", reason: "helper regenerated only" });
  assert.equal(done.data.status, "failed", done.raw);
  assert.equal(done.data.error, "管理员只读核对后确认维持原程序，本次维护未执行");
  assert.equal(done.data.receipt.manual_keep_current.reason, "helper regenerated only");
  assert.equal(done.data.receipt.manual_keep_current.actor_id, "admin");
  assert.equal(done.data.receipt.manual_keep_current.fingerprint, "c".repeat(64));
  assert.equal(done.data.events.some((e: any) => e.stage === "keep_current"), true);
  assert.equal(done.data.recovery_revision, undefined);
  assert.equal(f.machines.get(h.id).capabilities.update_agent.reason, "", done.raw);
  // A terminal record cannot be reconciled again.
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", {})).status, 409);
});

test("maintenance fencing prevents conflicting tasks, jobs, deletion, SSH terminals and host changes", async t => {
  const f = await fixture(t), h = await f.host(), tasks = f.taskStore(), jobs = registerAgentJobs(f.deps, { agentCredentials: f.credentials });
  t.after(() => jobs.close?.());
  const task = tasks.nodes.task({ name: "Sample", type: "script", enabled: true, target_all: false, host_ids: [h.id], label_ids: [],
    schedule: { mode: "once" }, script: { runtime: "node", code: "console.log('ok')", timeout_seconds: 5, max_output_bytes: 4096 } }, "update-fence-task", true);
  const p = (await f.plan(h.id)).data;
  assert.throws(() => tasks.dispatch(task.id, { confirm: true }, "admin"), /升级|维护/);
  assert.equal(tasks.claimForHelper(f.helper(h.agent),{capabilities:[SCRIPT_TASK_CAPABILITY]}).run, null);
  assert.throws(() => jobs.enqueue({ agentID: h.agent, deploymentID: "deployment-one", operationID: "operation-one", capabilities: ["systemd.restart"], actions: [{kind:"systemd",operation:"restart",unit:"app.service"}] }), /升级|维护/);
  assert.equal(jobs.claim(h.agent, []), null);
  assert.throws(() => assertNoPendingAgentUpdate(f.db, h.agent), /升级|维护/);
  assert.throws(() => f.machines.acquireTerminal(h.id, h.credential, () => {}), /升级|维护/);
  assert.equal((await f.request(`/machines/${h.id}`, "PUT", { name: "changed" })).status, 409);
  assert.equal((await f.request(`/machines/${h.id}`, "DELETE")).status, 409);
  await f.request(`/machines/${h.id}/agent-updates/${p.id}/cancel`, "POST", {});
  assert.equal(tasks.dispatch(task.id, { confirm: true }, "admin").runs.length, 1);
  const queued=(await f.plan(h.id)).data;
  assert.equal(queued.status,'awaiting_approval');
  assert.equal(tasks.claimForHelper(f.helper(h.agent),{capabilities:[SCRIPT_TASK_CAPABILITY]}).run,null);
  await f.request(`/machines/${h.id}/agent-updates/${queued.id}/cancel`,"POST",{});
});

test("interval scheduling skips only the host under maintenance and never catches up its missed slot", async t => {
  const f = await fixture(t), one = await f.host("scheduled-one"), two = await f.host("scheduled-two"), tasks = f.taskStore();
  const task = tasks.nodes.task({ name: "Scheduled task", type: "script", enabled: true, target_all: false, host_ids: [one.id, two.id], label_ids: [],
    schedule: { mode: "interval", interval_seconds: 10 }, script: { runtime: "node", code: "console.log('ok')", timeout_seconds: 5, max_output_bytes: 4096 } }, "update-fence-schedule", true);
  tasks.tick(); const p = (await f.plan(one.id)).data; f.advance(10); tasks.tick();
  const first = tasks.list({ task_id: task.id }); assert.equal(first.length, 1); assert.equal(first[0].host_id, two.id);
  tasks.cancel(first[0].id, "admin");
  await f.request(`/machines/${one.id}/agent-updates/${p.id}/cancel`, "POST", {});
  tasks.tick(); assert.equal(tasks.list({ host_id: one.id }).length, 0);
  f.advance(10); tasks.tick(); assert.equal(tasks.list({ host_id: one.id }).length, 1);
  assert.equal(tasks.list({ host_id: two.id }).length, 2);
});

test("maintenance defers automatic retries without closing consent or blocking other hosts and schedules", async t => {
  const f = await fixture(t), one = await f.host("retry-one"), two = await f.host("retry-two"), tasks = f.taskStore();
  const script = { runtime: "node", code: "console.log('ok')", timeout_seconds: 5, max_output_bytes: 4096 };
  const retryable = tasks.nodes.task({ name: "Retry task", type: "script", enabled: true, target_all: false, host_ids: [one.id, two.id], label_ids: [],
    schedule: { mode: "once" }, script, execution_policy: { retry_count: 1, retry_delay_seconds: 10 } }, "update-fence-retry", true);
  const scheduled = tasks.nodes.task({ name: "Other host schedule", type: "script", enabled: true, target_all: false, host_ids: [two.id], label_ids: [],
    schedule: { mode: "interval", interval_seconds: 10 }, script }, "update-fence-other-schedule", true);
  tasks.dispatch(retryable.id, { confirm: true }, "admin");
  const failed = new Map<string, string>();
  for (const host of [one, two]) {
    const run = tasks.claimForHelper(f.helper(host.agent),{capabilities:[SCRIPT_TASK_CAPABILITY]}).run!; assert.ok(run);
    tasks.resultForHelper(f.helper(host.agent), run.id, { lease_token: run.lease_token, state: "failed", code: "script_failed", summary: "failed", stdout: "", stderr: "", exit_code: 1 });
    failed.set(host.id, run.id);
  }
  tasks.tick(); const p = await f.plan(one.id); assert.equal(p.status, 201, p.raw);
  f.advance(10); assert.doesNotThrow(() => tasks.tick());
  const retries = tasks.list({ task_id: retryable.id }).filter(run => run.trigger === "retry");
  assert.equal(retries.length, 1); assert.equal(retries[0].host_id, two.id); assert.equal(retries[0].retry_of, failed.get(two.id));
  assert.deepEqual(f.db.get<any>("SELECT auto_retry_closed,superseded_by FROM task_runs WHERE id=?", failed.get(one.id)!), { auto_retry_closed: 0, superseded_by: "" });
  assert.equal(tasks.list({ task_id: scheduled.id })[0].host_id, two.id);
  assert.equal((await f.request(`/machines/${one.id}/agent-updates/${p.data.id}/cancel`, "POST", {})).status, 200);
  assert.doesNotThrow(() => tasks.tick());
  const resumed = tasks.list({ task_id: retryable.id }).find(run => run.retry_of === failed.get(one.id));
  assert.ok(resumed); assert.equal(resumed.host_id, one.id);
  assert.equal(tasks.get(failed.get(one.id)!).superseded_by, resumed.id);
});

test("maintenance failures cannot fill the bounded retry scan and starve a later host", async t => {
  const f = await fixture(t), one = await f.host("blocked-retries"), two = await f.host("eligible-retry"), tasks = f.taskStore();
  const task = tasks.nodes.task({ name: "Retry window", type: "script", enabled: true, target_all: false, host_ids: [one.id, two.id], label_ids: [],
    schedule: { mode: "once" }, script: { runtime: "node", code: "console.log('ok')", timeout_seconds: 5, max_output_bytes: 4096 },
    execution_policy: { retry_count: 1, retry_delay_seconds: 10 } }, "update-fence-retry-window", true);
  let eligibleID = "";
  for (let i = 0; i < 201; i++) {
    const host = i === 200 ? two : one;
    tasks.dispatch(task.id, { confirm: true, host_ids: [host.id] }, "admin");
    const run = tasks.claimForHelper(f.helper(host.agent),{capabilities:[SCRIPT_TASK_CAPABILITY]}).run!; assert.ok(run);
    tasks.resultForHelper(f.helper(host.agent), run.id, { lease_token: run.lease_token, state: "failed", code: "script_failed", summary: "failed", stdout: "", stderr: "", exit_code: 1 });
    if (i === 200) eligibleID = run.id;
  }
  const planned = await f.plan(one.id); assert.equal(planned.status, 201, planned.raw);
  f.advance(10); assert.doesNotThrow(() => tasks.tick());
  const replacement = tasks.get(eligibleID).superseded_by;
  assert.ok(replacement); assert.equal(tasks.get(replacement).host_id, two.id);
  assert.equal(f.db.get<any>("SELECT count(*) AS n FROM task_runs WHERE host_id=? AND trigger='retry'", one.id)!.n, 0);
  assert.equal(f.db.get<any>("SELECT count(*) AS n FROM task_runs WHERE host_id=? AND auto_retry_closed=0", one.id)!.n, 200);
});

test("invalid platform endpoints are rejected before SSH and never leave a running operation", async t => {
  const f = await fixture(t), h = await f.host();
  for (const endpoint of ["http://platform.example.test", "https://user:password@platform.example.test", "https://platform.example.test/?key=x", "not a URL"]) {
    f.deps.externalURL = endpoint;
    assert.equal((await f.plan(h.id)).status, 409);
    assert.equal(f.db.get<any>("SELECT count(*) AS n FROM machine_agent_updates")!.n, 0);
  }
  assert.equal(f.calls.length, 0);
});

test("one-click rollout pins the latest compatible release for each probed architecture", async t => {
  const f = await fixture(t), amd = await f.host("mixed-amd"), arm = await f.host("mixed-arm");
  const publish = (version: string, arch: string, build_time: string) => {
    const file = `lightmoni-agent_${version}_linux_${arch}.tar.gz`;
    const bytes = Buffer.from(file);
    writeFileSync(join(f.downloads, file), bytes);
    return { ...f.release, version, arch, file, build_time, build_id: `${version}-${arch}`, sha256: hash(bytes), size: bytes.length };
  };
  const amdLatest = publish("0.1.2", "amd64", "2026-10-30T01:00:00Z");
  const armLatest = publish("0.1.1", "arm64", "2026-10-30T00:30:00Z");
  writeFileSync(join(f.downloads, "agent-releases.json"), JSON.stringify({ schema: 1, releases: [armLatest, f.release, amdLatest] }));
  const observed = f.observations.get(arm.id);
  observed.arch = observed.current.arch = "arm64";
  f.helpers.get(arm.id).release.arch = "arm64";

  const started = await f.request("/agent-rollouts/start", "POST", { machine_ids: [amd.id, arm.id] });
  assert.equal(started.status, 202, started.raw);
  assert.equal(started.data.target_sha256, "");
  assert.deepEqual(started.data.items.map((item: any) => [item.machine_id, item.update.plan.target.arch, item.update.plan.target.sha256]),
    [[amd.id, "amd64", amdLatest.sha256], [arm.id, "arm64", armLatest.sha256]]);
  let finished;
  for (let attempt = 0; attempt < 100; attempt++) {
    finished = (await f.request(`/agent-rollouts/${started.data.id}`)).data;
    if (finished.status !== "running") break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(finished.status, "succeeded", JSON.stringify(finished));
  assert.deepEqual(f.calls.filter(call => call.command.includes(".update-bootstrap")).map(call => call.machine.id), [amd.id, arm.id]);
});

test("one-click rollout cancels prepared items if any host has no compatible release", async t => {
  const f = await fixture(t), amd = await f.host("compatible"), arm = await f.host("unavailable");
  const observed = f.observations.get(arm.id);
  observed.arch = observed.current.arch = "arm64";
  const request = { machine_ids: [amd.id, arm.id] };
  f.user.role = "member";
  assert.equal((await f.request("/agent-rollouts/start", "POST", request)).status, 403);
  f.user.role = "admin";
  assert.equal((await f.request("/agent-rollouts/start", "POST", request)).status, 409);
  assert.equal(f.db.get<any>("SELECT status FROM machine_agent_updates WHERE machine_id=?", amd.id)?.status, "cancelled");
  assert.equal((await f.request("/agent-rollouts")).data.length, 0);
  assert.equal(f.calls.some(call => call.command.includes(".update-bootstrap")), false);
});

test("persistent rollout serializes hosts, pauses on failure, resumes past acknowledged failures and rejects bypass", async t => {
  const f = await fixture(t), one = await f.host("first"), two = await f.host("second"); f.modes.set(one.id, "rollback");
  const proposal = await f.request("/agent-rollouts/plan", "POST", { machine_ids: [one.id, two.id], target_sha256: f.release.sha256 });
  assert.equal(proposal.status, 201, proposal.raw); const rolloutID = proposal.data.id, first = proposal.data.items[0], second = proposal.data.items[1];
  assert.equal((await f.apply(one.id, first.update_id)).status, 409);
  assert.equal((await f.request(`/machines/${two.id}/agent-updates/${second.update_id}/cancel`, "POST", {})).status, 409);
  assert.equal((await f.request(`/agent-rollouts/${rolloutID}/apply`, "POST", { confirm: true })).status, 202);
  await f.settle(one.id, first.update_id);
  let paused: any;
  for (let i = 0; i < 100; i++) { paused = (await f.request(`/agent-rollouts/${rolloutID}`)).data; if (paused.status === "paused") break; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.equal(paused.status, "paused"); assert.equal(paused.items[1].status, "awaiting_approval");
  assert.equal(f.calls.filter(input => input.machine.id === two.id && input.command.includes(".update-bootstrap")).length, 0);
  assert.equal((await f.request(`/agent-rollouts/${rolloutID}/resume`, "POST", { confirm: true })).status, 202);
  const done = await f.settle(two.id, second.update_id); assert.equal(done.status, "succeeded", JSON.stringify(done));
  assert.equal(f.calls.filter(input => input.machine.id === one.id && input.command.includes(".update-bootstrap")).length, 1);
});

test("assistant groups five individual upgrade drafts and requests one revision-bound rollout approval", async t => {
  const f = await fixture(t, 1000);
  f.db.exec("CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT,active INTEGER); INSERT INTO users VALUES('admin','admin',1)");
  const hosts = [];
  for (let index=0; index<5; index++) hosts.push(await f.host("batch-" + index));
  const toolName = "propose_agent_update", originalIDs: string[] = [];
  const assistant = registerAssistant(f.deps, {machines:f.machines, runtime:async (_input,_signal,invoke,emit) => {
    for (const [index,host] of hosts.entries()) {
      const input = {machine_id:host.id,action:"upgrade",target_sha256:f.release.sha256}, call_id = "upgrade-" + index;
      await emit({type:"event",name:"tool.call",data:{call_id,tool:toolName,input}});
      const value = await invoke!(toolName,input);
      originalIDs.push(value.id);
      await emit({type:"event",name:"tool.result",data:{call_id,tool:toolName,status:"success",value}});
    }
  }});
  await assistant.start?.();
  f.deps.router.externalURL = f.deps.externalURL;
  try {
    await f.request("/assistant/config","PUT",{enabled:true,base_url:"http://127.0.0.1:9999/v1",
      protocol:"openai-chat-completions",model:"fixture"});
    const session = (await f.request("/assistant/sessions","POST",{title:"Five-host review"})).data;
    const path = "/assistant/sessions/" + session.id;
    const stream = await f.request(path+"/turns","POST",{text:"Prepare one approval for these five hosts."});
    assert.match(stream.raw,/turn.completed/);
    const history = (await f.request(path)).data;
    assert.equal(history.status,"needs_action");
    const batch = history.events.findLast((event: any) => event.type === "turn.completed").data.agent_rollout;
    assert.deepEqual(batch.update_ids, originalIDs);
    const rolloutPath = "/agent-rollouts/" + batch.id;
    const planned = (await f.request(rolloutPath)).data;
    assert.equal(planned.status,"awaiting_approval");
    assert.deepEqual(planned.items.map((item: any) => item.machine_id),hosts.map(host=>host.id));
    assert.equal(f.calls.filter(input=>input.command.includes(".update-bootstrap")).length,0);
    assert.equal((await f.apply(hosts[0].id,originalIDs[0])).status,409);
    const headers = {cookie:"lm_session=fixture",origin:f.deps.externalURL};
    const approval = {confirm:true,expected_revision:planned.review_revision};
    assert.equal((await f.request(rolloutPath+"/apply","POST",approval,{origin:f.deps.externalURL})).status,403);
    assert.equal((await f.request(rolloutPath+"/apply","POST",{...approval,expected_revision:"stale"},headers)).status,409);
    // Once approved, later hosts remain covered by the same approval even
    // if the original window for confirming a draft passes while it runs.
    let advanced = false;
    f.setProbeHook(async () => { if (!advanced) { advanced = true; f.advance(901); } });
    const accepted = await f.request(rolloutPath+"/apply","POST",approval,headers);
    assert.equal(accepted.status,202,accepted.raw);
    let result;
    for (let attempt=0; attempt<150; attempt++) {
      result = (await f.request(rolloutPath)).data;
      if (result.status !== "running") break;
      await new Promise(resolve => setTimeout(resolve,10));
    }
    assert.equal(result.status,"succeeded",JSON.stringify(result));
    assert.deepEqual(result.items.map((item: any) => item.status),Array(5).fill("succeeded"));
    const starts = f.calls.filter(input=>input.command.includes(".update-bootstrap"));
    assert.deepEqual(starts.map(input=>input.machine.id),hosts.map(host=>host.id));
    assert.equal((await f.request(rolloutPath+"/apply","POST",approval,headers)).status,409);
    assert.equal((await f.request(path)).data.status,"idle");
  } finally { await assistant.close?.(); }
});

test("assistant rollout reports the blocked machine and does not leave separately approvable plans", async t => {
  const f=await fixture(t), first=await f.host("ready-host"), blocked=await f.host("blocked-host");
  const now=f.deps.now().toISOString();
  f.db.run("INSERT INTO machine_agent_runtime_plans(id,machine_id,agent_id,credential_id,status,revision,plan_json,created_by,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    "runtime-blocker",blocked.id,blocked.agent,blocked.credential,"unknown","fixture-revision","{}","admin",now,now);
  await assert.rejects(f.machines.agentUpdates!.assistantPlanRollout([first.id,blocked.id],"admin",new AbortController().signal),
    new RegExp(blocked.id + ".*agent_runtime_maintenance_pending"));
  assert.equal(f.machines.agentUpdates!.pending(first.id),undefined);
  assert.equal(f.db.get("SELECT 1 FROM agent_update_rollouts"),undefined);
  assert.equal(f.calls.some(input=>input.command.includes(".update-bootstrap")),false);
});

test("rollout cancel affects only untouched plans; restart retains unknown operations and pauses batches", async t => {
  const f = await fixture(t), one = await f.host("first"), two = await f.host("second"); f.modes.set(one.id, "hold");
  const proposal = (await f.request("/agent-rollouts/plan", "POST", { machine_ids: [one.id, two.id], target_sha256: f.release.sha256 })).data;
  await f.request(`/agent-rollouts/${proposal.id}/apply`, "POST", { confirm: true });
  for (let i = 0; i < 100; i++) { if (f.states.size) break; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.equal((await f.request(`/agent-rollouts/${proposal.id}/cancel`, "POST", {})).status, 202);
  assert.equal((await f.request(`/machines/${two.id}/agent-updates/${proposal.items[1].update_id}`)).data.status, "cancelled");
  createAgentUpdatesSchema(f.deps);
  assert.equal((await f.request(`/machines/${one.id}/agent-updates/${proposal.items[0].update_id}`)).data.status, "unknown");
  assert.equal((await f.request(`/agent-rollouts/${proposal.id}`)).data.status, "cancelled");
  const other = await f.host("restart"), p = (await f.plan(other.id)).data;
  f.db.run("UPDATE machine_agent_updates SET status='running' WHERE id=?", p.id);
  f.db.run("UPDATE agent_update_rollouts SET status='running' WHERE id=?", proposal.id);
  createAgentUpdatesSchema(f.deps);
  assert.equal(f.machines.agentUpdates!.assistantGet(other.id, p.id).status, "unknown");
  assert.equal(f.machines.agentUpdates!.assistantGet(other.id, p.id).events.at(-1)?.stage, "unknown");
  assert.equal((await f.request(`/agent-rollouts/${proposal.id}`)).data.status, "paused");
});

test("members can inspect release and update metadata but cannot plan or approve maintenance", async t => {
  const f = await fixture(t), h = await f.host(), p = (await f.plan(h.id)).data; f.user.role = "member";
  assert.equal((await f.request("/agent-releases")).status, 200);
  assert.equal((await f.request(`/machines/${h.id}/agent-updates`)).status, 200);
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}`)).status, 200);
  assert.equal((await f.plan(h.id)).status, 403); assert.equal((await f.apply(h.id, p.id)).status, 403);
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}/cancel`, "POST", {})).status, 403);
  assert.equal((await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`, "POST", {})).status, 403);
});

test('rollback plan explains a missing complete-management snapshot without creating or dispatching maintenance',async t=>{
  const f=await fixture(t),h=await f.host(),observation=f.observations.get(h.id);
  observation.previous=null;observation.previous_unavailable_reason='previous_helper_snapshot_missing';
  const proposed=await f.plan(h.id,'rollback');
  assert.equal(proposed.status,409,proposed.raw);
  assert.match(proposed.data.error,/上一发行缺少完整管理所需的执行组件快照/);
  assert.match(proposed.data.error,/先审阅切换至仅监控模式/);
  assert.equal(f.db.get<any>('SELECT count(*) n FROM machine_agent_updates WHERE machine_id=?',h.id).n,0);
  assert.equal(f.calls.some(call=>call.command.includes('.update-bootstrap.XXXXXX')),false);
  assert.equal(f.db.get<any>('SELECT runtime_mode FROM machine_agent_runtime WHERE machine_id=?',h.id).runtime_mode,'root');
});

async function interruptedRecoveryFixture(t:any){
 const f=await fixture(t),h=await f.host();f.modes.set(h.id,'disconnect');
 const p=(await f.plan(h.id)).data;await f.apply(h.id,p.id);assert.equal((await f.settle(h.id,p.id)).status,'unknown');
 const current=()=>f.request(`/machines/${h.id}/agent-updates/${p.id}`);
 const recover=(body:any)=>f.request(`/machines/${h.id}/agent-updates/${p.id}/recover`,'POST',body);
 const archive=(operation:any)=>{const state=f.states.get(operation.id);Object.assign(state,{status:'failed',error_code:'worker_interrupted_before_switch',
   recovery:{schema:1,status:'succeeded',action:'archive_preparing',source_status:'preparing',recovered_at:f.deps.now().toISOString()},
   worker_exit:{schema:1,result:'signal',exit_code:'killed',exit_status:9,memory_peak_bytes:123456}});return state;};
 const restore=(operation:any)=>{const state=f.states.get(operation.id);Object.assign(state,{status:'rolled_back',restored_fingerprint:oldRelease.fingerprint,
   local_health:{service_active:true,helper_active:true,identity_matches:true,release_matches:true,boot_id:NEW_BOOT},
   recovery:{schema:1,status:'succeeded',action:'restore_previous',source_status:'switching',recovered_at:f.deps.now().toISOString()}});return state;};
 return {...f,h,p,current,recover,archive,restore};
}

async function lostRecoveryFixture(t:any,status:'failed'|'rolled_back'){
 const f=await interruptedRecoveryFixture(t),read=(await f.current()).data;
 f.setRecoveryHook(async(_input,operation)=>{if(status==='failed')f.archive(operation);else f.restore(operation);throw Error('lost recovery reply');});
 const response=await f.recover({confirm:true,expected_revision:read.recovery_revision});assert.equal(response.status,502,response.raw);
 assert.equal((await f.current()).data.recovery_requires_verification,true);
 return f;
}

test('explicit recovery enforces admin, confirmation, strict fields and the current runner revision before SSH',async t=>{
 const f=await interruptedRecoveryFixture(t),read=(await f.current()).data;assert.match(read.recovery_revision,/^[a-f0-9]{64}$/);
 const count=f.calls.length;
 for(const body of [{expected_revision:read.recovery_revision},{confirm:false,expected_revision:read.recovery_revision},{confirm:true,expected_revision:'bad'},{confirm:true,expected_revision:[read.recovery_revision]},
   {confirm:true,expected_revision:read.recovery_revision,path:'/tmp/arbitrary'},{confirm:true,expected_revision:read.recovery_revision,credential_id:''}])assert.equal((await f.recover(body)).status,400);
 assert.equal((await f.recover({confirm:true,expected_revision:'f'.repeat(64)})).status,409);
 f.user.role='member';assert.equal((await f.recover({confirm:true,expected_revision:read.recovery_revision})).status,403);f.user.role='admin';
 writeFileSync(join(f.downloads,'update-runner.mjs'),'// new recovery worker bytes');
 const stale=await f.recover({confirm:true,expected_revision:read.recovery_revision});assert.equal(stale.status,409);assert.match(stale.raw,/agent_update_recovery_revision_changed/);
 assert.notEqual((await f.current()).data.recovery_revision,read.recovery_revision);assert.equal(f.calls.length,count);
});

test('recovery pushes only pinned source and the original approval through SSH stdin, then independently verifies before archival',async t=>{
 const f=await interruptedRecoveryFixture(t),read=(await f.current()).data,original=f.db.get<any>('SELECT plan_json FROM machine_agent_updates WHERE id=?',f.p.id).plan_json;
 let dispatched:any;
 f.setRecoveryHook(async(input,operation)=>{dispatched=input;return f.archive(operation);});
 const result=await f.recover({confirm:true,expected_revision:read.recovery_revision});assert.equal(result.status,200,result.raw);assert.equal(result.data.status,'failed');
 const payload=JSON.parse(dispatched.stdin),approved=JSON.parse(original);assert.equal(hash(Buffer.from(payload.runner_base64,'base64')),hash(readFileSync(join(f.downloads,'update-runner.mjs'))));
 assert.deepEqual(payload.request,{operation_id:f.p.id,expected_agent_id:f.h.agent,expected_fingerprint:approved.current.fingerprint,expected_runtime_mode:'root',expected_permission_generation:1,
   expected_target:{version:approved.target.version,source_revision:approved.target.source_revision,build_id:approved.target.build_id,state_schema:1,arch:approved.target.arch,artifact_sha256:approved.target.artifact_sha256}});
 assert.match(dispatched.command,/flock/);assert.match(dispatched.command,/--operation/);assert.equal(dispatched.command.includes(payload.runner_base64),false);
 assert.equal(dispatched.command.includes('download_token'),false);assert.equal(dispatched.command.includes('update-runner.mjs start'),false);assert.equal(dispatched.command.includes('update-runner.mjs worker'),false);
 assert.equal(f.db.get<any>('SELECT plan_json FROM machine_agent_updates WHERE id=?',f.p.id).plan_json,original);
 const attempt=result.data.receipt.recovery_attempts[0];assert.equal(attempt.actor_id,'admin');assert.equal(attempt.status,'verified');assert.equal(attempt.runner_sha256,hash(Buffer.from(payload.runner_base64,'base64')));
 assert.equal(result.data.receipt.worker_exit.exit_status,9);assert.equal(result.data.receipt.recovery.action,'archive_preparing');
 assert.equal(f.calls.at(-1).command.includes('unmanaged_installation'),true);
 const before=f.calls.length;assert.equal((await f.recover({confirm:true,expected_revision:read.recovery_revision})).status,409);assert.equal(f.calls.length,before);
});

test('recovery accepts an explicitly replaced credential without changing the approved account snapshot',async t=>{
 const f=await interruptedRecoveryFixture(t),read=(await f.current()).data;
 const account=await f.request(`/machines/${f.h.id}/accounts`,'POST',{username:'recovery',make_default:true});
 const fresh=await f.request(`/machines/${f.h.id}/accounts/${account.data.id}/credentials`,'POST',{method:'password',secret:'new-recovery-secret',retention:'permanent',confirm_permanent:true});
 f.db.run('UPDATE machine_credentials SET revoked_at=? WHERE id=?',f.deps.now().toISOString(),f.h.credential);
 let selected='';f.setRecoveryHook(async(input,operation)=>{selected=input.machine.username;return f.archive(operation);});
 assert.equal((await f.recover({confirm:true,expected_revision:read.recovery_revision})).status,409);
 const result=await f.recover({confirm:true,expected_revision:read.recovery_revision,credential_id:fresh.data.id});assert.equal(result.status,200,result.raw);assert.equal(selected,'recovery');
 assert.equal(result.data.plan.ssh_account.username,'root');assert.equal(result.data.receipt.recovery_attempts[0].verification_ssh_account.username,'recovery');
 assert.match(result.data.receipt.recovery_attempts[0].verification_credential_revision,/^[a-f0-9]{64}$/);
});

test('recovery refuses changed host, helper identity or runtime snapshots without dispatch',async t=>{
 for(const mutation of ['host','helper','runtime']){
  const f=await interruptedRecoveryFixture(t),read=(await f.current()).data,before=f.calls.length;
  if(mutation==='host')f.db.run('UPDATE managed_machines SET agent_id=? WHERE id=?','different-agent',f.h.id);
  if(mutation==='helper')f.helpers.get(f.h.id).install_generation++;
  if(mutation==='runtime')f.db.run('UPDATE machine_agent_runtime SET permission_generation=2 WHERE machine_id=?',f.h.id);
  const result=await f.recover({confirm:true,expected_revision:read.recovery_revision});assert.equal(result.status,409,result.raw);assert.equal(f.calls.length,before);
 }
});

test('running or unverifiable recovery retains unknown and its audit evidence',async t=>{
 for(const code of ['recovery_worker_running','recovery_unit_running','recovery_cgroup_running','recovery_guard_busy','recovery_snapshot_invalid']){
  const f=await interruptedRecoveryFixture(t),read=(await f.current()).data;
  f.setRecoveryHook(async()=>({error_code:code}));const result=await f.recover({confirm:true,expected_revision:read.recovery_revision});assert.equal(result.status,409,result.raw);
  assert.match(result.raw,code==='recovery_snapshot_invalid'?/agent_update_recovery_unverified/:/agent_update_recovery_running/);
  const after=(await f.current()).data;assert.equal(after.status,'unknown');assert.equal(after.receipt.recovery_attempts[0].remote_error_code,code);assert.equal(after.receipt.recovery_attempts[0].status,'unknown');
 }
});

test('a lost recovery response remains unknown until independent reconciliation and preserves the recovery audit',async t=>{
 const f=await interruptedRecoveryFixture(t),read=(await f.current()).data;
 f.setRecoveryHook(async(_input,operation)=>{f.archive(operation);throw Error('lost recovery reply');});
 const result=await f.recover({confirm:true,expected_revision:read.recovery_revision});assert.equal(result.status,502,result.raw);assert.equal((await f.current()).data.status,'unknown');
 const before=f.calls.filter(c=>c.command.includes('lightmoni-agent-recovery.XXXXXX')).length;
 const verified=await f.request(`/machines/${f.h.id}/agent-updates/${f.p.id}/reconcile`,'POST',{});assert.equal(verified.status,200,verified.raw);assert.equal(verified.data.status,'failed');
 assert.equal(verified.data.receipt.recovery_attempts.length,1);assert.equal(verified.data.receipt.recovery_attempts[0].status,'unknown');assert.equal(verified.data.receipt.recovery.action,'archive_preparing');
 assert.equal(f.calls.filter(c=>c.command.includes('lightmoni-agent-recovery.XXXXXX')).length,before);
});

test('a lost restore reply requires a fresh original-state probe before read-only reconciliation archives rollback',async t=>{
 const f=await lostRecoveryFixture(t,'rolled_back'),before=f.calls.length;
 const verified=await f.request(`/machines/${f.h.id}/agent-updates/${f.p.id}/reconcile`,'POST',{});
 assert.equal(verified.status,200,verified.raw);assert.equal(verified.data.status,'rolled_back');
 assert.equal(verified.data.receipt.recovery.action,'restore_previous');
 assert.equal(verified.data.receipt.local_health.boot_id,NEW_BOOT);
 assert.equal(verified.data.receipt.current_verification.boot_id,OLD_BOOT);
 assert.equal(verified.data.receipt.current_verification.fingerprint,oldRelease.fingerprint);
 assert.equal(verified.data.receipt.current_verification.verified_at,f.deps.now().toISOString());
 const attempt=verified.data.receipt.recovery_attempts[0];assert.equal(attempt.status,'unknown');
 assert.equal(attempt.verification_completed_by,'admin');assert.equal(attempt.verification_result_status,'rolled_back');
 const reads=f.calls.slice(before);assert.equal(reads.length,2);assert.match(reads[0].command,/update-runner\.mjs status/);assert.match(reads[1].command,/unmanaged_installation/);
 assert.equal(reads.some(c=>/lightmoni-agent-recovery\.XXXXXX|\.update-bootstrap|update-runner\.mjs (?:start|worker|commit)/.test(c.command)),false);
});

for(const status of ['failed','rolled_back'] as const)for(const change of ['fingerprint','service','mode','generation','helper','lifecycle','operation','identity','probe_failure','account','credential','plan'])
test(`lost ${status} recovery reply retains its verification gate when current ${change} differs`,async t=>{
 const f=await lostRecoveryFixture(t,status),observed=f.observations.get(f.h.id),before=f.calls.length;
 if(change==='fingerprint')observed.current.fingerprint='d'.repeat(64);
 if(change==='service')observed.service_active=false;
 if(change==='mode'){observed.runtime_mode='user';observed.helper_active=false;}
 if(change==='generation')observed.permission_generation=2;
 if(change==='helper')observed.helper_active=false;
 if(change==='lifecycle')observed.lifecycle_locked=true;
 if(change==='operation')observed.operation_lock=true;
 if(change==='identity')observed.agent_id='different-agent';
 if(change==='probe_failure')f.setProbeHook(async()=>{throw Error('independent probe lost');});
 if(change==='account')f.setProbeHook(async()=>{f.db.run("UPDATE machine_ssh_accounts SET username='changed',revision=revision+1 WHERE id=?",f.h.account);});
 if(change==='credential')f.setProbeHook(async()=>{f.db.run('UPDATE machine_credentials SET revoked_at=? WHERE id=?',f.deps.now().toISOString(),f.h.credential);});
 if(change==='plan')f.setProbeHook(async()=>{const original=JSON.parse(f.db.get<any>('SELECT plan_json FROM machine_agent_updates WHERE id=?',f.p.id).plan_json);
  f.db.run('UPDATE machine_agent_updates SET plan_json=? WHERE id=?',JSON.stringify({...original,permission_generation:2}),f.p.id);});
 const rejected=await f.request(`/machines/${f.h.id}/agent-updates/${f.p.id}/reconcile`,'POST',{});
 assert.ok(rejected.status>=400,rejected.raw);
 const current=(await f.current()).data;assert.equal(current.status,'unknown');assert.equal(current.recovery_requires_verification,true);
 assert.equal(current.receipt.recovery_attempts.length,1);assert.equal(current.receipt.recovery_attempts[0].status,'unknown');
 assert.equal(current.receipt.recovery_attempts[0].verification_completed_at,undefined);
 const reads=f.calls.slice(before);assert.equal(reads.length,2);assert.match(reads[1].command,/unmanaged_installation/);
 assert.equal(reads.some(c=>/lightmoni-agent-recovery\.XXXXXX|\.update-bootstrap|update-runner\.mjs (?:start|worker|commit)/.test(c.command)),false);
 const blocked=await f.recover({confirm:true,expected_revision:current.recovery_revision});assert.equal(blocked.status,409,blocked.raw);assert.match(blocked.raw,/agent_update_recovery_verification_required/);
 assert.equal(f.calls.length,before+2);
});

test('recovery never archives a terminal-looking response when fresh probe differs',async t=>{
 const f=await interruptedRecoveryFixture(t),read=(await f.current()).data;
 f.setRecoveryHook(async(_input,operation)=>{const state=f.archive(operation);f.observations.get(f.h.id).current.fingerprint='d'.repeat(64);return state;});
 const result=await f.recover({confirm:true,expected_revision:read.recovery_revision});assert.equal(result.status,409,result.raw);assert.equal((await f.current()).data.status,'unknown');
 assert.equal((await f.current()).data.receipt.recovery.action,'archive_preparing');
});

test('switch recovery is archived only with the original fingerprint, helper health and a fresh matching probe',async t=>{
 const f=await interruptedRecoveryFixture(t),read=(await f.current()).data;
 f.setRecoveryHook(async(_input,operation)=>{
  const state=f.states.get(operation.id);Object.assign(state,{status:'rolled_back',restored_fingerprint:oldRelease.fingerprint,
   local_health:{service_active:true,helper_active:true,identity_matches:true,release_matches:true,boot_id:NEW_BOOT},
   recovery:{schema:1,status:'succeeded',action:'restore_previous',source_status:'switching',recovered_at:f.deps.now().toISOString()}});return state;
 });
 const result=await f.recover({confirm:true,expected_revision:read.recovery_revision});assert.equal(result.status,200,result.raw);assert.equal(result.data.status,'rolled_back');
 assert.equal(result.data.receipt.recovery.action,'restore_previous');assert.equal(result.data.receipt.recovery_attempts[0].status,'verified');
});

test('a forged recovery target or an unhealthy root helper cannot release maintenance',async t=>{
 for(const change of ['target','helper']){
  const f=await interruptedRecoveryFixture(t),read=(await f.current()).data;
  f.setRecoveryHook(async(_input,operation)=>{
   const state=f.states.get(operation.id);Object.assign(state,{status:'rolled_back',restored_fingerprint:oldRelease.fingerprint,
    local_health:{service_active:true,helper_active:change!=='helper',identity_matches:true,release_matches:true,boot_id:NEW_BOOT},
    recovery:{schema:1,status:'succeeded',action:'restore_previous',source_status:'switching',recovered_at:f.deps.now().toISOString()}});
   if(change==='target')state.target.build_id='different-target';return state;
  });
  const result=await f.recover({confirm:true,expected_revision:read.recovery_revision});assert.equal(result.status,409,result.raw);assert.equal((await f.current()).data.status,'unknown');
 }
});

test('recovery verification gate survives GET and reopen, and only explicit successful read-only reconciliation clears it',async t=>{
 const f=await interruptedRecoveryFixture(t),read=(await f.current()).data;assert.equal(read.recovery_requires_verification,false);
 f.setRecoveryHook(async()=>{throw Error('lost response');});
 assert.equal((await f.recover({confirm:true,expected_revision:read.recovery_revision})).status,502);
 const count=f.calls.length;
 for(let reopen=0;reopen<2;reopen++)assert.equal((await f.current()).data.recovery_requires_verification,true);
 const blocked=await f.recover({confirm:true,expected_revision:read.recovery_revision});assert.equal(blocked.status,409,blocked.raw);assert.match(blocked.raw,/agent_update_recovery_verification_required/);assert.equal(f.calls.length,count);
 f.observations.get(f.h.id).current.fingerprint='d'.repeat(64);
 // The original accepted receipt is still readable, so a successful read-only
 // observation may retain unknown without falsely declaring recovery success.
 const checked=await f.request(`/machines/${f.h.id}/agent-updates/${f.p.id}/reconcile`,'POST',{});assert.equal(checked.status,200,checked.raw);assert.equal(checked.data.status,'unknown');assert.equal(checked.data.recovery_requires_verification,false);
 assert.equal(checked.data.receipt.recovery_attempts[0].status,'unknown');assert.equal(checked.data.receipt.recovery_attempts[0].verification_completed_by,'admin');
 assert.equal(checked.data.receipt.recovery_attempts[0].verification_result_status,'unknown');
});

test('failed read-only reconciliation does not clear the persistent recovery gate',async t=>{
 const f=await interruptedRecoveryFixture(t),read=(await f.current()).data;
 f.setRecoveryHook(async()=>{throw Error('lost response');});await f.recover({confirm:true,expected_revision:read.recovery_revision});
 f.db.run('UPDATE machine_credentials SET revoked_at=? WHERE id=?',f.deps.now().toISOString(),f.h.credential);
 assert.equal((await f.request(`/machines/${f.h.id}/agent-updates/${f.p.id}/reconcile`,'POST',{})).status,409);
 assert.equal((await f.current()).data.recovery_requires_verification,true);
});

test('concurrent recoveries cannot dispatch a second SSH operation and preserve the first audit',async t=>{
 const f=await interruptedRecoveryFixture(t),read=(await f.current()).data;
 let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;}),finish=new Promise<void>(resolve=>{release=resolve;});
 f.setRecoveryHook(async(_input,operation)=>{entered();await finish;return f.archive(operation);});
 const first=f.recover({confirm:true,expected_revision:read.recovery_revision});await started;
 const second=await f.recover({confirm:true,expected_revision:read.recovery_revision});assert.equal(second.status,409,second.raw);
 assert.equal(f.calls.filter(c=>c.command.includes('lightmoni-agent-recovery.XXXXXX')).length,1);
 release();const result=await first;assert.equal(result.status,200,result.raw);assert.equal(result.data.receipt.recovery_attempts.length,1);assert.equal(result.data.receipt.recovery_attempts[0].status,'verified');
});

test('changed approval revision during recovery is retained unknown and requires independent verification',async t=>{
 const f=await interruptedRecoveryFixture(t),read=(await f.current()).data;
 f.setRecoveryHook(async(_input,operation)=>{const state=f.archive(operation),plan=JSON.parse(operation.plan_json);plan.permission_generation=2;
  f.db.run('UPDATE machine_agent_updates SET plan_json=? WHERE id=?',JSON.stringify(plan),operation.id);return state;});
 const result=await f.recover({confirm:true,expected_revision:read.recovery_revision});assert.equal(result.status,409,result.raw);assert.match(result.raw,/agent_update_recovery_revision_changed/);
 const after=(await f.current()).data;assert.equal(after.status,'unknown');assert.notEqual(after.recovery_revision,read.recovery_revision);assert.equal(after.recovery_requires_verification,true);
});

test("verified stale lifecycle lock is cleaned only after worker stop evidence", async t => {
  const f=await fixture(t),h=await f.host();f.modes.set(h.id,"rollback_failed_unhealthy");
  const p=(await f.plan(h.id)).data;await f.apply(h.id,p.id);await f.settle(h.id,p.id);
  const receipt=JSON.parse(f.db.get<any>("SELECT receipt_json FROM machine_agent_updates WHERE id=?",p.id).receipt_json);
  receipt.rollback_error_code="recovery_original_unhealthy";
  f.db.run("UPDATE machine_agent_updates SET status='unknown',finished_at='' WHERE id=?",p.id);
  f.db.run("UPDATE machine_agent_updates SET receipt_json=? WHERE id=?",JSON.stringify(receipt),p.id);
  f.observations.get(h.id).lifecycle_locked=true;
  f.setRecoveryUnavailable(false); f.setWorkerEvidence("workerStopped=true active=inactive state=inactive load=loaded main=0 control=0 job=0 group=/system.slice/unit populated=0 procs=0");
  const closed=await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`,"POST",{});
  assert.equal(closed.status,200,closed.raw);assert.equal(closed.data.status,"rolled_back");
  assert.equal(f.lifecycleLockCleanupCalls,1);
  assert.equal(closed.data.receipt.lifecycle_lock_cleanup.after_fingerprint,f.observations.get(h.id).current.fingerprint);
  assert.match(closed.data.receipt.lifecycle_lock_cleanup.worker_evidence,/workerStopped=true .*populated=0 procs=0/);
});

test("populated worker cgroup refuses stale lock cleanup without replay", async t => {
  const f=await fixture(t),h=await f.host();f.modes.set(h.id,"rollback_failed_unhealthy");
  const p=(await f.plan(h.id)).data;await f.apply(h.id,p.id);await f.settle(h.id,p.id);
  const receipt=JSON.parse(f.db.get<any>("SELECT receipt_json FROM machine_agent_updates WHERE id=?",p.id).receipt_json);
  receipt.rollback_error_code="recovery_original_unhealthy";
  f.db.run("UPDATE machine_agent_updates SET status='unknown',finished_at='' WHERE id=?",p.id);
  f.db.run("UPDATE machine_agent_updates SET receipt_json=? WHERE id=?",JSON.stringify(receipt),p.id);
  f.observations.get(h.id).lifecycle_locked=true;
  f.setRecoveryUnavailable(true); f.setWorkerEvidence("exit recovery_worker_running");
  const refused=await f.request(`/machines/${h.id}/agent-updates/${p.id}/reconcile`,"POST",{});
  assert.equal(refused.status,409,refused.raw);assert.match(refused.raw,/recovery_worker_running/);
  assert.equal(f.lifecycleLockCleanupCalls,0);
  const current=await f.request(`/machines/${h.id}/agent-updates/${p.id}`);
  assert.equal(current.data.status,"unknown");assert.equal(current.data.recovery_requires_verification,false);
});
