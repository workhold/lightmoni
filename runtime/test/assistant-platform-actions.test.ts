import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { registerAssistant, type Runtime } from "../src/assistant/index.js";
import { platformOperations } from "../src/assistant/platform-operations.js";
import { serviceSilenceTool } from "../src/assistant/alert-tools.js";
import { registerDashboards } from "../src/domains/dashboards.js";
import type { OperationsStore } from "../src/operations/types.js";
import { registerManagedMachines } from "../src/server/managed-machines.js";
import { registerOperationSchedules } from "../src/server/operation-schedules.js";
import { registerServiceDeployments } from "../src/server/service-deployments.js";
import { cipher } from "../src/shared/crypto.js";
import { fail, Router } from "../src/shared/http.js";
import { DB } from "../src/shared/sqlite.js";
import type { Dependencies } from "../src/shared/types.js";

const origin = "https://platform-fixture.test";
const admin = { id: "tester", name: "Tester", role: "admin" };
const sessionCookie = "lm_session=tester";
const config = {
  enabled: true, base_url: "http://127.0.0.1:9999/v1", protocol: "openai-chat-completions",
  model: "fixture", api_key: "fixture-model",
};
const schedule = { resource_id: "backup", resource_revision: 5, operation: "verify", cron: "0 1 * * *", timezone: "Asia/Shanghai" };

async function fixture(t: TestContext, failDocker = false) {
  const db = new DB(":memory:"), router = new Router();
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT,active INTEGER);
    INSERT INTO users VALUES('tester','admin',1),('other','admin',1),('member','member',1);
    CREATE TABLE agents(id TEXT PRIMARY KEY,last_seen TEXT NOT NULL DEFAULT '',heartbeat TEXT NOT NULL DEFAULT '{}');`);
  const deps = {
    db, router, ...cipher(Buffer.alloc(32, 45)), now: () => new Date("2026-12-04T12:30:00.000Z"),
    auth: {
      user(req: { headers: { cookie?: string } }) {
        const id = req.headers.cookie?.replace(/^lm_session=/, "");
        const role = db.get<{ role: string }>("SELECT role FROM users WHERE id=? AND active=1", id)?.role;
        return id && role ? { id, name: id, role } : undefined;
      },
      requireAdmin(ctx: { user: { role: string } }) { if (ctx.user.role !== "admin") fail(403, "administrator required"); },
    },
    logger: { info() {}, warn() {}, error() {} }, externalURL: origin,
  } as unknown as Dependencies;
  router.auth = deps.auth;
  router.externalURL = origin;
  let sshCalls = 0;
  const machines = registerManagedMachines(deps, {
    sshRunner: async () => {
      sshCalls++;
      return {
        stdout: JSON.stringify(failDocker
          ? { state: "failed", phase: "installing_packages", code: "docker_install_package_failed" }
          : { state: "succeeded", phase: "verified", code: "" }),
        stderr: "",
      };
    },
  });
  const services = registerServiceDeployments(deps);
  const dashboards = registerDashboards(deps);
  const schedules = registerOperationSchedules(deps, {
    get: id => id === "backup" ? { id, name: "Backup fixture", kind: "backup", revision: 5 } : undefined,
    validateOperation: (_id, _operation, input) => input,
  } as OperationsStore);
  const actions = platformOperations(db, { machines, services, dashboards, schedules });

  let turnCount = 0, advertised: string[] = [];
  const requests = new Map<string, { name: string; args: unknown }>();
  const runtime: Runtime = async (input, _signal, tool, emit) => {
    advertised = input.tools.map(item => item.name);
    const request = requests.get(input.messages.at(-1)!.content)!;
    const id = `fixture-call-${turnCount++}`;
    const definition = input.tools.find(item => item.name === request.name);
    if (definition) assert.ok(z.fromJSONSchema(definition.schema).safeParse(request.args).success);
    await emit({ type: "event", name: "tool.call", data: { call_id: id, tool: request.name, input: request.args } });
    let value: any, status = "success";
    try { value = await tool!(request.name, request.args); }
    catch (error) { status = "error"; value = { error: (error as Error).message }; }
    await emit({ type: "event", name: "tool.result", data: { call_id: id, tool: request.name, status, value } });
    await emit({ type: "checkpoint", messages: [
      { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: request.name, arguments: JSON.stringify(request.args) } }] },
      { role: "tool", tool_call_id: id, content: JSON.stringify(value) },
    ] });
  };
  const assistant = registerAssistant(deps, { machines, runtime, platformActions: actions });
  assistant.start?.();
  const server = createServer(async (req, res) => {
    if (!await router.handle(req, res)) { res.writeHead(404); res.end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await assistant.close?.();
    await machines.close?.();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  });
  const response = (path: string, method = "GET", input?: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1${path}`, {
      method, headers: { origin, cookie: sessionCookie, "content-type": "application/json", ...headers },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
  const call = async (path: string, method = "GET", body?: unknown, headers?: Record<string, string>) => {
    const result = await response(path, method, body, headers);
    const value = await result.json();
    assert.ok(result.ok, JSON.stringify(value));
    return value;
  };
  await call("/assistant/config", "PUT", config);
  const turn = async (args: unknown, name = "propose_platform_changes", cookie = sessionCookie) => {
    const session = await call("/assistant/sessions", "POST", { title: "Platform fixture" }, { cookie });
    const base = `/assistant/sessions/${session.id}`, text = `fixture-request-${requests.size}`;
    requests.set(text, { args, name });
    const result = await response(`${base}/turns`, "POST", { text }, { cookie });
    const stream = await result.text();
    assert.equal(result.status, 200, stream);
    assert.match(stream, /turn.completed/);
    const events = stream.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    const reply = events.find(event => event.type === "tool.result").data;
    return { base, reply, plan: `${base}/platform-plans/${reply.value.proposal?.id}`, advertised };
  };
  const host = async () => {
    const machine = await call("/machines", "POST", { name: "Test host", address: "192.0.2.44" });
    const account = await call(`/machines/${machine.id}/accounts`, "POST", { username: "root", make_default: true });
    const binding = await call(`/machines/${machine.id}/accounts/${account.id}/credentials`, "POST", {
      secret: "fixture-private-password", method: "password", retention: "permanent",
    });
    db.run("UPDATE managed_machines SET host_key_fingerprint=? WHERE id=?", "SHA256:fixture-pin", machine.id);
    return { id: machine.id, account: account.id, credential: binding.credential_id };
  };
  return { db, response, call, turn, host, machines, services, dashboards, schedules, sshCalls: () => sshCalls };
}

const approval = (revision: string) => ({ confirm: true, expected_revision: revision, request_id: "platform-fixture-request-01" });

test("one administrator-confirmed batch saves exact native platform changes and receipts", async t => {
  const f = await fixture(t);
  const host = await f.host();
  const service = f.services.configuration.createService({ name: "Existing service" }, admin.id);
  const dashboard = f.dashboards.insert({ title: "Existing board", description: "Retained", panels: [], variables: [] });
  const old = f.schedules.create(schedule, admin.id);
  const draft = await f.turn({ reason: "Fixture registration", changes: [
    { action: "service.create", args: { name: "New service" } },
    { action: "service.target.create", args: { service_id: service.id, machine_id: host.id, config: { unit: "fixture.service", release_directory: "/opt/fixture" } } },
    { action: "service.release.create", args: { service_id: service.id, version: "1.0.0", source_ref: "build-1" } },
    { action: "schedule.create", args: { ...schedule, name: "New schedule" } },
    { action: "schedule.update", args: { schedule_id: old.id, revision: old.revision, cron: "15 3 * * *" } },
    { action: "dashboard.update", args: { dashboard_id: dashboard.id, revision: 1, patch: { title: "Renamed board" } } },
    { action: "ssh_account.create", args: { machine_id: host.id, username: "deploy" } },
  ] });
  assert.equal(draft.reply.status, "success");
  assert.equal((await f.call(draft.base)).status, "needs_action");
  assert.equal(f.services.assistantServices().length, 1);
  assert.equal(f.dashboards.get(dashboard.id).title, "Existing board");
  assert.equal(f.schedules.list().length, 1);
  assert.equal(f.machines.hostOperations.read(host.id).ssh_accounts.length, 1);
  assert.ok(!JSON.stringify(await f.call(draft.base)).includes("Renamed board"));
  assert.ok(!f.db.get<{ prepared: string }>("SELECT prepared FROM assistant_platform_plans")!.prepared.includes("Renamed board"));
  const review = await f.call(draft.plan);
  assert.equal(review.items.length, 7);
  assert.equal(review.items[5].current.revision, 1);
  const confirm = approval(review.revision);
  assert.equal((await f.response(draft.plan, "GET", undefined, { cookie: "lm_session=other" })).status, 404);
  assert.equal((await f.response(draft.plan + "/apply", "POST", confirm, { authorization: "Bearer fixture" })).status, 403);
  assert.equal((await f.response(draft.plan + "/apply", "POST", confirm, { origin: "https://different.test" })).status, 403);
  assert.equal((await f.response(draft.plan + "/apply", "POST", approval("old"))).status, 409);
  const applied = await f.call(draft.plan + "/apply", "POST", confirm);
  assert.equal(applied.status, "succeeded");
  assert.equal(applied.items.filter((item: any) => item.receipt?.status === "applied").length, 7);
  assert.deepEqual(await f.call(draft.plan + "/apply", "POST", confirm), applied);
  assert.equal(f.services.assistantServices().filter(item => item.name === "New service").length, 1);
  assert.equal(f.services.assistantServiceDetails(service.id).targets[0].config.unit, "fixture.service");
  assert.equal(f.services.assistantServiceDetails(service.id).releases[0].status, "pending_artifact");
  assert.equal(f.schedules.get(old.id).cron, "15 3 * * *");
  assert.equal(f.schedules.list().find(item => item.name === "New schedule").enabled, false);
  assert.equal(f.dashboards.get(dashboard.id).description, "Retained");
  assert.equal(f.dashboards.get(dashboard.id).title, "Renamed board");
  assert.deepEqual(f.dashboards.versions(dashboard.id).map(item => item.revision), [2, 1]);
  assert.equal((await f.call(draft.base)).status, "idle");
});

test("stale resources block every change and non-admin users lack the tools", async t => {
  const f = await fixture(t);
  const dashboard = f.dashboards.insert({ title: "Version one", panels: [], variables: [] });
  const args = { reason: "Test concurrent edit", changes: [
    { action: "service.create", args: { name: "No partial service" } },
    { action: "dashboard.update", args: { dashboard_id: dashboard.id, revision: 1, patch: { title: "Edited by assistant" } } },
  ] };
  const draft = await f.turn(args), plan = await f.call(draft.plan);
  f.dashboards.update(dashboard.id, { ...dashboard, title: "Version two" });
  assert.equal((await f.response(draft.plan + "/apply", "POST", approval(plan.revision))).status, 409);
  assert.equal(f.services.assistantServices().length, 0);
  assert.equal(f.dashboards.get(dashboard.id).title, "Version two");
  const member = await f.turn(args, undefined, "lm_session=member");
  assert.equal(member.reply.status, "error");
  assert.ok(!member.advertised.includes("propose_platform_changes"));
  const secret = await f.turn({ reason: "Fixture", changes: [{ action: "service.create",
    args: { name: "Invalid ref", repository_url: "https://example.test/repository?signature=private-value" },
  }] });
  assert.equal(secret.reply.status, "error");
  assert.ok(!JSON.stringify(await f.call(secret.base)).includes("private-value"));
});

test("reviewed SSH occupation closes the exact file lease and rejects a replacement", async t => {
  const f = await fixture(t), host = await f.host();
  let disconnected = false;
  const lease = f.machines.acquireTerminal(host.id, host.credential, () => { disconnected = true; }, "file-session");
  const read = await f.turn({ machine_id: host.id }, "get_host_operations");
  assert.ok(!JSON.stringify(read.reply.value).includes("fixture-private-password"));
  const occupation = read.reply.value.occupation;
  assert.equal(occupation.holder, "file-session");
  const first = await f.turn({ reason: "Close test lease", changes: [{ action: "machine.close_ssh_session", args: {
    machine_id: host.id, occupation_revision: occupation.revision, reason: "Fixture abandoned operation",
  } }] });
  const old = await f.call(first.plan);
  lease.release();
  const replacement = f.machines.acquireTerminal(host.id, host.credential, () => { disconnected = true; }, "file-session");
  assert.equal((await f.response(first.plan + "/apply", "POST", approval(old.revision))).status, 409);
  assert.equal(replacement.valid(), true);
  assert.equal(disconnected, false);
  const next = await f.turn({ reason: "Close current test lease", changes: [{ action: "machine.close_ssh_session", args: {
    machine_id: host.id, occupation_revision: f.machines.hostOperations.read(host.id).occupation!.revision, reason: "Fixture abandoned operation",
  } }] });
  const current = await f.call(next.plan);
  await f.call(next.plan + "/apply", "POST", approval(current.revision));
  assert.equal(disconnected, true);
  assert.equal(replacement.valid(), false);
  assert.equal(f.machines.hostOperations.read(host.id).occupation, null);
});

test("Docker approval binds one native dispatch and reads its receipt", async t => {
  const f = await fixture(t), host = await f.host();
  const draft = await f.turn({ reason: "Fixture Docker", changes: [{ action: "docker.install", args: { machine_id: host.id } }] });
  const review = await f.call(draft.plan);
  assert.equal(f.sshCalls(), 0);
  assert.equal(review.items[0].change.credential_id, host.credential);
  await f.call(draft.plan + "/apply", "POST", approval(review.revision));
  const result = await f.call(draft.plan);
  assert.equal(result.status, "succeeded");
  assert.equal(result.items[0].receipt.status, "succeeded");
  assert.equal(f.sshCalls(), 1);
  await f.call(draft.plan + "/apply", "POST", approval(review.revision));
  assert.equal(f.sshCalls(), 1);
});

test("a failed Docker receipt prevents later actions in the same batch", async t => {
  const f = await fixture(t, true), host = await f.host();
  const draft = await f.turn({ reason: "Fixture Docker", changes: [
    { action: "docker.install", args: { machine_id: host.id } },
    { action: "service.create", args: { name: "Must remain absent" } },
  ] });
  const review = await f.call(draft.plan);
  await f.call(draft.plan + "/apply", "POST", approval(review.revision));
  const deadline = performance.now() + 2600;
  let result = await f.call(draft.plan);
  while (result.status === "running" && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
    result = await f.call(draft.plan);
  }
  assert.equal(result.status, "failed");
  assert.equal(result.items[0].receipt.code, "docker_install_package_failed");
  assert.equal(result.items[1].receipt, undefined);
  assert.equal(f.services.assistantServices().length, 0);
});

test("typed service silence maps exact dates and service to the native intent", async () => {
  const base = {
    name: "propose_alert_change", effect: "draft" as const, schema: {}, description: "",
    execute: async (input: unknown) => input,
  };
  const silence = serviceSilenceTool(base);
  const from = "2026-12-04T21:00:00+08:00", until = "2026-12-04T22:00:00+08:00", timezone = "Asia/Shanghai";
  const args = { service: "fixture-api", from, until, timezone, reason: "Maintenance" };
  assert.deepEqual(await silence.execute(args, new AbortController().signal), {
    operation: "silence.create", reason: args.reason, silence: { scope: "service", ...args },
  });
  await assert.rejects(silence.execute({ ...args, to: until }, new AbortController().signal), /invalid input/);
});
