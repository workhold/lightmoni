import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { registerAssistant, type Runtime } from "../src/assistant/index.js";
import { PlatformPlans } from "../src/assistant/platform-actions.js";
import { platformOperations } from "../src/assistant/platform-operations.js";
import { serviceSilenceTool } from "../src/assistant/alert-tools.js";
import { registerDashboards } from "../src/domains/dashboards.js";
import { DashboardReadService } from "../src/domains/dashboard-read.js";
import { CapabilityAccess } from "../src/capabilities/access.js";
import { CapabilityDispatcher } from "../src/capabilities/index.js";
import { ExecutionGrantRegistry } from "../src/capabilities/execution-grants.js";
import { McpAccess, registerMcpAccess } from "../src/mcp/access.js";
import { registerMcpTransport } from "../src/mcp/transport.js";
import type { OperationsStore } from "../src/operations/types.js";
import { accountSchema } from "../src/server/accounts.js";
import { registerManagedMachines } from "../src/server/managed-machines.js";
import { registerOperationSchedules } from "../src/server/operation-schedules.js";
import { registerServiceDeployments } from "../src/server/service-deployments.js";
import { TaskRunStore } from "../src/server/task-center.js";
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
  accountSchema(db);
  for (const user of [admin, { id: "other", name: "Other", role: "admin" }, { id: "member", name: "Member", role: "member" }])
    db.run("INSERT INTO users(id,name,role,active,created_at) VALUES(?,?,?,1,'2026-12-04')", user.id, user.name, user.role);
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
  const tasks = new TaskRunStore(deps);
  const grants = new ExecutionGrantRegistry(deps);
  let sshCalls = 0;
  const machines = registerManagedMachines(deps, {
    executionGrants: grants,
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
  const services = registerServiceDeployments(deps, { executionGrants: grants });
  const dashboards = registerDashboards(deps);
  const schedules = registerOperationSchedules(deps, {
    get: id => id === "backup" ? { id, name: "Backup fixture", kind: "backup", revision: 5 } : undefined,
    validateOperation: (_id, _operation, input) => input,
  } as OperationsStore);
  const actions = platformOperations(db, { machines, services, dashboards, schedules });
  const mcpAccess = new McpAccess(deps);
  registerMcpAccess(deps, mcpAccess);
  const authority = new CapabilityAccess(deps, mcpAccess);
  const plans = new PlatformPlans(deps, actions, authority, grants);
  plans.registerExternalReview();
  const dispatcher = new CapabilityDispatcher(deps, authority, { taskCenter: tasks, machines, deployments: services,
    dashboards: new DashboardReadService(dashboards), platformPlans: plans, executionGrants: grants });
  const transport = registerMcpTransport(deps, mcpAccess, dispatcher);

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
  const assistant = registerAssistant(deps, { machines, runtime, platformPlans: plans });
  assistant.start?.();
  const server = createServer(async (req, res) => {
    if (!await router.handle(req, res)) { res.writeHead(404); res.end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await assistant.close?.();
    await transport.close?.();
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
  const mcp = async (scopes: string[], host_ids: string[] | null = null) => {
    const { id, token } = mcpAccess.createToken(admin, { name: "Parity fixture", scopes, host_ids });
    const endpoint = new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/mcp`);
    const client = new Client({ name: "parity-fixture", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    t.after(() => client.close());
    const invoke = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const result = await invoke(name, args);
      assert.equal(Boolean(result.isError), false, JSON.stringify(result.structuredContent));
      return (result.structuredContent as { data: any }).data;
    };
    const denied = async (name: string, args: Record<string, unknown>, detail: string) => {
      const result = await invoke(name, args);
      assert.equal(result.isError, true);
      assert.equal((result.structuredContent as { error: { detail_code: string } }).error.detail_code, detail);
    };
    return { id, callTool, denied, client };
  };
  return { db, response, call, turn, host, mcp, machines, services, dashboards, schedules, sshCalls: () => sshCalls };
}

const approval = (revision: string) => ({ confirm: true, expected_revision: revision, request_id: "platform-fixture-request-01" });

test("MCP platform batch shares dashboard and release operations with the browser and assistant", async t => {
  const f = await fixture(t);
  const existing = f.services.configuration.createService({ name: "Registered API" }, admin.id);
  const external = await f.mcp(["platform.propose", "dashboards.propose", "dashboards.detail.read", "dashboards.read", "deployments.read", "deployments.propose"]);
  const tools = await external.client.listTools();
  const planTool = tools.tools.find(tool => tool.name === "lightmoni_platform_plan")!;
  const actionSchema = (planTool.inputSchema.properties?.changes as any).items.anyOf;
  assert.ok(actionSchema.some((item: any) => item.properties.action.const === "dashboard.create"));
  assert.ok(actionSchema.some((item: any) => item.properties.action.const === "service.release.create"));
  assert.ok(!actionSchema.some((item: any) => item.properties.action.const === "docker.install"));
  assert.equal(planTool.annotations?.idempotentHint, true);
  const draft = await external.callTool("lightmoni_dashboards_draft", {
    title: "External error board", panels: [{ title: "Errors", type: "stat", queries: [{ refId: "A", sql: "SELECT count() AS value\nFROM lightmoni_log WHERE $__timeFilter(event_time)" }] }],
  });
  assert.equal(draft.saved, false);
  const input = { reason: "Prepare service and dashboard", idempotency_key: "platform-fixture-key-001", changes: [
    { action: "dashboard.create", args: draft.draft },
    { action: "service.release.create", args: { service_id: existing.id, version: "1.0.0", source_ref: "build-1" } },
    { action: "service.create", args: { name: "New API" } },
  ] };
  const results = await Promise.all([external.callTool("lightmoni_platform_plan", input), external.callTool("lightmoni_platform_plan", input)]);
  const { proposal } = results[0];
  assert.equal(results[1].proposal.id, proposal.id);
  assert.equal(results.filter(result => result.idempotency_replayed).length, 1);
  assert.equal(proposal.native_status, "awaiting_approval");
  assert.equal(proposal.review_url, `${origin}/mcp-access/plans/${proposal.id}`);
  assert.equal(Object.hasOwn(proposal.items[0], "change"), false);
  assert.equal(f.services.assistantServices().length, 1);
  assert.equal((await external.callTool("lightmoni_dashboards_list", { scope: "custom" })).items.length, 0);
  await external.denied("lightmoni_platform_plan", { ...input, reason: "Different request" }, "idempotency_conflict");
  const path = `/mcp-access/platform-plans/${proposal.id}`;
  const review = await f.call(path);
  assert.equal(review.approval_available, true);
  assert.equal(review.items[0].change.title, draft.draft.title);
  assert.equal((await f.response(path, "GET", undefined, { cookie: "lm_session=other" })).status, 404);
  assert.equal((await f.response(path + "/apply", "POST", approval(review.revision), { origin: "https://other.test" })).status, 403);
  assert.equal((await f.response(path + "/apply", "POST", approval(review.revision), { authorization: "Bearer fixture" })).status, 403);
  assert.equal((await f.response(path + "/apply", "POST", approval("wrong-revision"))).status, 409);
  const sameApproval = await Promise.all([f.call(path + "/apply", "POST", approval(review.revision)), f.call(path + "/apply", "POST", approval(review.revision))]);
  assert.ok(sameApproval.every(result => result.status === "succeeded"));
  const after = (await external.callTool("lightmoni_platform_plans_get", { plan_id: proposal.id })).proposal;
  assert.equal(after.native_status, "succeeded");
  const dashboardID = after.items[0].receipt.id;
  const dashboard = await external.callTool("lightmoni_dashboards_get", { id: dashboardID });
  assert.equal(dashboard.dashboard.title, draft.draft.title);
  assert.equal((await external.callTool("lightmoni_services_get", { service_id: existing.id })).releases[0].status, "pending_artifact");
  assert.equal(f.services.assistantServices().length, 2);
  const assistant = await f.turn({ reason: "Revise dashboard", changes: [
    { action: "dashboard.update", args: { dashboard_id: dashboardID, revision: 1, patch: { title: "Updated by assistant" } } },
  ] });
  const assistantReview = await f.call(assistant.plan);
  await f.call(assistant.plan + "/apply", "POST", approval(assistantReview.revision));
  assert.equal((await external.callTool("lightmoni_dashboards_get", { id: dashboardID })).dashboard.revision, 2);
});

test("MCP plans enforce domain scope, host scope, grant ownership and revocation at approval", async t => {
  const f = await fixture(t);
  const first = await f.host();
  const second = await f.call("/machines", "POST", { name: "Other host", address: "192.0.2.45" });
  const scopes = ["platform.propose", "hosts.operations.read", "hosts.operations.propose"];
  const owner = await f.mcp(scopes, [first.id]);
  const otherGrant = await f.mcp(scopes, [first.id]);
  const readOnly = await f.mcp(["platform.propose", "hosts.operations.read"], [first.id]);
  assert.ok(!(await readOnly.client.listTools()).tools.some(tool => tool.name === "lightmoni_platform_plan"));
  const input = { reason: "Prepare account registration", idempotency_key: "platform-fixture-key-002", changes: [
    { action: "ssh_account.create", args: { machine_id: first.id, username: "deploy" } },
  ] };
  await readOnly.denied("lightmoni_platform_plan", input, "scope_required");
  await owner.denied("lightmoni_platform_plan", { ...input, changes: [{ ...input.changes[0], args: { ...input.changes[0].args, machine_id: second.id } }] }, "resource_not_found");
  await owner.denied("lightmoni_platform_plan", { ...input, changes: [{ action: "shell.execute", args: {} }] }, "invalid_input");
  const { proposal } = await owner.callTool("lightmoni_platform_plan", input);
  await otherGrant.denied("lightmoni_platform_plans_get", { plan_id: proposal.id }, "resource_not_found");
  const path = `/mcp-access/platform-plans/${proposal.id}`;
  const review = await f.call(path);
  await f.call(`/mcp-access/tokens/${owner.id}`, "DELETE");
  assert.equal((await f.call(path)).approval_available, false);
  const apply = await f.response(path + "/apply", "POST", approval(review.revision));
  assert.equal(apply.status, 403);
  assert.equal((await apply.json()).error, "authorization_revoked");
  assert.deepEqual(f.machines.hostOperations.read(first.id).ssh_accounts.map(item => item.username), ["root"]);
  assert.equal((await f.call(path + "/cancel", "POST", {})).status, "cancelled");
});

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
