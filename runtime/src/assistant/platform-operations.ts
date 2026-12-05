import { z } from "zod";
import { normalizeDashboard, type Dashboards } from "../domains/dashboards.js";
import type { HostAssistantOperations, ManagedMachineStore } from "../server/managed-machines.js";
import type { AgentUpdateStore } from "../server/machine-agent-updates.js";
import type { registerOperationSchedules } from "../server/operation-schedules.js";
import type { ServiceDeploymentStore } from "../server/service-deployments.js";
import { fail } from "../shared/http.js";
import type { DB } from "../shared/types.js";
import { platformChangeText, type PlatformAction, type PlatformActionAccess, type PlatformReceipt } from "./platform-actions.js";
import { AssistantError, object, type Tool } from "./types.js";

const identifier = z.string().min(1).max(128);
const shortText = z.string().trim().min(1).max(128);
const revision = z.number().int().positive();
const record = z.record(z.string(), z.unknown());
const machineID = { machine_id: identifier };
const accountID = { ...machineID, account_id: identifier };
const byMachine = (input: Record<string, unknown>) => [String(input.machine_id)];
const hostAccess: PlatformActionAccess = { scopes: ["hosts.operations.propose", "hosts.operations.read"], hostIDs: byMachine };
const deliveryAccess: PlatformActionAccess = { scopes: ["deployments.propose", "deployments.read"], allHosts: true };
const scheduleAccess: PlatformActionAccess = { scopes: ["operations.propose", "operations.read"], allHosts: true };
const dashboardAccess: PlatformActionAccess = { scopes: ["dashboards.propose", "dashboards.detail.read"], allHosts: true };
const agentScopes = ["agents.maintain.propose", "agents.read"] as const;
const scheduleFields = {
  name: shortText.optional(), resource_id: identifier, resource_revision: revision,
  operation: shortText, input: record.optional(), cron: z.string().min(1).max(256),
  timezone: shortText, enabled: z.boolean().optional(),
};

const dashboardChanges = z.strictObject({
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(8000).optional(),
  panels: z.array(record).max(48).optional(),
  variables: z.array(record).max(16).optional(),
  rows: z.array(record).max(24).optional(),
  links: z.array(z.strictObject({ title: z.string().min(1).max(320), url: z.string().min(1).max(4096) })).max(24).optional(),
  tags: z.array(shortText).max(32).optional(),
  refresh: z.number().int().min(0).max(3600).optional(),
  range: z.strictObject({ from: identifier, to: identifier }).optional(),
});

const path = (id: unknown) => encodeURIComponent(String(id));
const applied = (id?: string, review_url?: string): PlatformReceipt => ({ status: "applied", id, review_url });
const machineURL = (id: unknown) => `/machines?machine=${path(id)}`;
const serviceURL = (id: unknown) => `/services?service=${path(id)}`;
const asID = (value: unknown) => String(value);
type Host = ReturnType<HostAssistantOperations["read"]>;
function account(host: Host, accountID: unknown) {
  const selected = host.ssh_accounts.find(item => item.id === accountID);
  if (!selected) fail(404, "SSH account not found.");
  return selected;
}

function binding(host: Host, credentialID: unknown) {
  const selected = credentialID
    ? host.ssh_accounts.find(item => item.bindings.some(binding => binding.id === credentialID))
    : account(host, host.machine.default_account_id);
  const result = selected?.bindings.find(item => item.id === (credentialID ?? selected.default_credential_id));
  if (!host.machine.host_key_pinned || !selected || !result?.active || result.retention === "one_time")
    fail(409, "A pinned host and an active reusable SSH binding are required.");
  return { credential_id: result.id, binding_revision: result.revision, ssh_username: selected.username };
}

function cleanReference(value: string) {
  platformChangeText(value);
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) return value;
  let url: URL;
  try { url = new URL(value); } catch { fail(400, "Invalid repository or artifact reference."); }
  if (url.password || (url.username && !["ssh:", "git+ssh:"].includes(url.protocol)) ||
      [...url.searchParams.keys()].some(key => /token|secret|pass|signature|api[_-]?key|credential|authorization/i.test(key)))
    fail(400, "Use a repository or artifact reference without credentials.");
  return value;
}

function dockerReceipt(value: NonNullable<Host["docker_installation"]>): PlatformReceipt {
  const status = value.state === "succeeded" ? "succeeded" : value.state === "failed" ? "failed"
    : value.state === "unknown" ? "unknown" : "submitted";
  return { id: value.id, reference: value.machine_id, status, code: value.code, review_url: machineURL(value.machine_id) };
}

function dashboard(input: unknown) {
  try { return normalizeDashboard(input); }
  catch (error) { return fail(400, error instanceof Error ? error.message : "Invalid dashboard configuration."); }
}

export function platformOperations(db: DB, {
  machines, services, schedules, dashboards,
}: {
  machines: ManagedMachineStore;
  services: ServiceDeploymentStore;
  schedules: ReturnType<typeof registerOperationSchedules>;
  dashboards: Dashboards;
}): ReadonlyMap<string, PlatformAction> {
  const host = machines.hostOperations, service = services.configuration;
  const readDocker = (saved: PlatformReceipt) => saved.reference && saved.id
    ? dockerReceipt(host.docker.get(saved.reference, saved.id)) : saved;
  const actions: Record<string, PlatformAction> = {
    "ssh_account.create": {
      external: hostAccess,
      schema: z.strictObject({ ...machineID, username: z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/) }),
      prepare(input) {
        const { machine, ssh_accounts } = host.read(asID(input.machine_id));
        if (ssh_accounts.some(item => item.username === input.username)) fail(409, "SSH account already exists.");
        return { target: `ssh-account:${machine.id}:${input.username}`, current: machine, change: input };
      },
      apply: (input, actor) => applied(host.createAccount(asID(input.machine_id), asID(input.username), false, actor.id), machineURL(input.machine_id)),
    },
    "ssh_account.set_default": {
      external: hostAccess,
      schema: z.strictObject(accountID),
      prepare(input) {
        const state = host.read(asID(input.machine_id)), selected = account(state, input.account_id);
        if (!selected.bindings.some(item => item.active && item.id === selected.default_credential_id))
          fail(409, "Set a valid default binding on the selected SSH account first.");
        return {
          target: `ssh-default:${state.machine.id}`,
          current: { machine: state.machine, account: selected },
          change: { ...input, username: selected.username },
        };
      },
      apply(input, actor) {
        host.setDefaultAccount(asID(input.machine_id), asID(input.account_id), actor.id);
        return applied(asID(input.account_id), machineURL(input.machine_id));
      },
    },
    "ssh_account.set_default_credential": {
      external: hostAccess,
      schema: z.strictObject({ ...accountID, credential_id: identifier }),
      prepare(input) {
        const state = host.read(asID(input.machine_id)), selected = account(state, input.account_id);
        if (!selected.bindings.some(item => item.active && item.id === input.credential_id)) fail(409, "SSH binding is unavailable.");
        return {
          target: `ssh-account:${state.machine.id}:${selected.username}`,
          current: { machine: state.machine, account: selected },
          change: { ...input, username: selected.username },
        };
      },
      apply(input, actor) {
        host.setDefaultCredential(asID(input.machine_id), asID(input.account_id), asID(input.credential_id), actor.id);
        return applied(asID(input.credential_id), machineURL(input.machine_id));
      },
    },
    "ssh_account.remove": {
      external: hostAccess,
      schema: z.strictObject(accountID),
      prepare(input) {
        const state = host.read(asID(input.machine_id)), selected = account(state, input.account_id);
        if (selected.id === state.machine.default_account_id || state.occupation) fail(409, "Remove only non-default SSH accounts while the host is idle.");
        return {
          target: `ssh-account:${state.machine.id}:${selected.username}`,
          current: { machine: state.machine, account: selected, occupation: state.occupation },
          change: { ...input, username: selected.username, revoke_bindings: selected.bindings.map(item => item.id) },
        };
      },
      apply(input, actor) {
        host.removeAccount(asID(input.machine_id), asID(input.account_id), actor.id);
        return applied(asID(input.account_id), machineURL(input.machine_id));
      },
    },
    "machine.close_ssh_session": {
      external: hostAccess,
      schema: z.strictObject({ ...machineID, occupation_revision: identifier, reason: z.string().trim().min(1).max(500) }),
      prepare(input) {
        const { machine, occupation } = host.read(asID(input.machine_id));
        if (!occupation || occupation.revision !== input.occupation_revision || !["terminal", "file-session"].includes(occupation.holder))
          fail(409, "The observed terminal or file session has changed.");
        return { target: `ssh-session:${machine.id}`, current: { machine, occupation }, change: input };
      },
      async dispatch(input, actor) {
        host.closeSession(asID(input.machine_id), asID(input.occupation_revision), actor.id, asID(input.reason));
        return applied(asID(input.machine_id), machineURL(input.machine_id));
      },
    },
    "docker.install": {
      external: hostAccess,
      schema: z.strictObject({ ...machineID, credential_id: identifier.optional() }),
      prepare(input) {
        const state = host.read(asID(input.machine_id));
        if (state.occupation || state.docker_installation && ["running", "unknown"].includes(state.docker_installation.state))
          fail(409, "Finish or verify the current host operation before preparing Docker installation.");
        const selected = binding(state, input.credential_id);
        return {
          target: `docker:${state.machine.id}`, current: { machine: state.machine, installation: state.docker_installation ?? null, binding: selected },
          change: { machine_id: state.machine.id, credential_id: selected.credential_id, ssh_username: selected.ssh_username, effect: "Install system Docker packages and enable the Docker service" },
        };
      },
      async dispatch(input, actor, request) {
        return dockerReceipt(host.docker.dispatch(asID(input.machine_id), actor.id, request, asID(input.credential_id)).installation);
      },
      read: readDocker,
    },
    "docker.verify": {
      external: hostAccess,
      schema: z.strictObject({ ...machineID, installation_id: identifier, credential_id: identifier.optional() }),
      prepare(input) {
        const state = host.read(asID(input.machine_id));
        const installation = host.docker.get(state.machine.id, asID(input.installation_id));
        const selected = binding(state, input.credential_id ?? installation.credential_id);
        return {
          target: `docker:${state.machine.id}`, current: { machine: state.machine, installation, binding: selected },
          change: { ...input, credential_id: selected.credential_id, ssh_username: selected.ssh_username },
        };
      },
      async dispatch(input) {
        return dockerReceipt(await host.docker.verify(asID(input.machine_id), asID(input.installation_id), asID(input.credential_id)));
      },
      read: readDocker,
    },
    "service.create": {
      external: deliveryAccess,
      schema: z.strictObject({ name: shortText, description: z.string().max(4000).optional(), repository_url: z.string().max(2048).optional() }),
      prepare(input) {
        const change = service.serviceInput(input);
        cleanReference(change.repository_url);
        if (db.get("SELECT id FROM services WHERE name=?", change.name)) fail(409, "Service already exists.");
        return { target: `service-name:${change.name}`, current: null, change };
      },
      apply(input, actor) {
        const result = service.createService(input, actor.id);
        return applied(result.id, serviceURL(result.id));
      },
    },
    "service.target.create": {
      external: deliveryAccess,
      schema: z.strictObject({
        service_id: identifier, ...machineID, adapter: z.literal("systemd").optional(),
        config: z.strictObject({ unit: shortText, release_directory: z.string().min(1).max(1024), telemetry: record.optional() }),
      }),
      prepare(input) {
        const result = service.targetInput(asID(input.service_id), input);
        if (db.get("SELECT id FROM service_targets WHERE service_id=? AND machine_id=?", result.service.id, result.machine.id))
          fail(409, "A deployment target already exists on this machine for the service.");
        return {
          target: `service-target:${result.service.id}:${result.machine.id}`,
          current: { service: result.service, machine: result.machine },
          change: { service_id: result.service.id, machine_id: result.machine.id, adapter: result.adapter, config: result.config },
        };
      },
      apply(input) {
        const result = service.createTarget(asID(input.service_id), input);
        return applied(result.id, serviceURL(result.service_id));
      },
    },
    "service.release.create": {
      external: deliveryAccess,
      schema: z.strictObject({ service_id: identifier, version: shortText, source_type: z.enum(["artifact", "git", "container"]).optional(), source_ref: z.string().min(1).max(2048) }),
      prepare(input) {
        const { service: parent, ...release } = service.releaseInput(asID(input.service_id), input);
        if (db.get("SELECT id FROM releases WHERE service_id=? AND version=?", parent.id, release.version)) fail(409, "Release already exists.");
        return {
          target: `release:${parent.id}:${release.version}`, current: parent,
          change: { ...release, service_id: parent.id, source_ref: cleanReference(release.source_ref), next_status: "pending_artifact" },
        };
      },
      apply(input, actor) {
        const result = service.createRelease(asID(input.service_id), input, actor.id);
        return { ...applied(result.id, serviceURL(result.service_id)), reference: result.service_id, code: result.status };
      },
      read(saved) {
        const release = db.get<{ status: string }>("SELECT status FROM releases WHERE id=? AND service_id=?", saved.id, saved.reference);
        return { ...saved, code: release?.status ?? "release_missing" };
      },
    },
    "service.target.repair": {
      assistant: false,
      external: deliveryAccess,
      schema: z.strictObject({ service_id: identifier, target_id: identifier, preflight_id: identifier,
        unit: shortText.optional(), release_directory: z.string().min(1).max(1024).optional() }),
      prepare(input) {
        const intent = targetRepairInput(input);
        const { revision, before, after } = services.previewTargetRepair(intent);
        return { target: `service-target-repair:${intent.target_id}`, current: { revision, ...before },
          change: { ...intent, ...after } };
      },
      apply(input, actor) {
        const result = services.applyReviewedTargetRepair(targetRepairInput(input), actor.id);
        return { ...applied(result.id, result.review_url), reference: result.verification?.id, code: "verification_pending" };
      },
    },
    "schedule.create": {
      external: scheduleAccess,
      schema: z.strictObject(scheduleFields),
      prepare(input) {
        const { change } = schedules.preview(input);
        return {
          target: `schedule:${change.resource_id}:${change.operation}:${change.name}:${change.cron}:${change.timezone}`,
          current: { resource_id: change.resource_id, resource_revision: change.resource_revision }, change,
        };
      },
      apply: (input, actor) => applied(schedules.create(input, actor.id).id),
    },
    "schedule.update": {
      external: scheduleAccess,
      schema: z.strictObject({
        schedule_id: identifier, revision, name: scheduleFields.name, cron: scheduleFields.cron.optional(),
        timezone: scheduleFields.timezone.optional(), enabled: scheduleFields.enabled,
        resource_id: identifier.optional(), resource_revision: revision.optional(),
        operation: scheduleFields.operation.optional(), input: scheduleFields.input,
      }),
      prepare(input) {
        const { current, change } = schedules.preview(input, asID(input.schedule_id));
        return { target: `schedule-id:${input.schedule_id}`, current, change };
      },
      apply: (input, actor) => applied(schedules.update(asID(input.schedule_id), input, actor.id).id),
    },
    "dashboard.create": {
      external: dashboardAccess,
      schema: dashboardChanges.required({ title: true, panels: true }),
      prepare(input) {
        const change = dashboard(input);
        return { target: `new-dashboard:${change.title}`, current: null, change };
      },
      apply(input) {
        const result = dashboards.insert(input);
        return applied(result.id, `/dashboards/${path(result.id)}`);
      },
    },
    "dashboard.update": {
      external: dashboardAccess,
      schema: z.strictObject({ dashboard_id: identifier, revision, patch: dashboardChanges }),
      prepare(input) {
        const current = dashboards.get(asID(input.dashboard_id)), patch = input.patch as Record<string, unknown>;
        if (current.revision !== input.revision) fail(409, "Dashboard revision changed.");
        const keys = Object.keys(patch);
        if (!keys.length) fail(400, "Specify the dashboard fields to change.");
        const updated = dashboard({ ...current, ...patch });
        return {
          target: `dashboard:${current.id}`,
          current: { id: current.id, title: current.title, revision: current.revision, fields: Object.fromEntries(keys.map(key => [key, current[key]])) },
          change: { dashboard_id: current.id, revision: current.revision, patch: Object.fromEntries(keys.map(key => [key, updated[key]])) },
        };
      },
      apply(input) {
        const id = asID(input.dashboard_id);
        const current = dashboards.get(id), updated = dashboard({ ...current, ...input.patch as Record<string, unknown>, revision: input.revision });
        if (!dashboards.update(id, updated)) fail(409, "Dashboard revision changed.");
        return applied(id, `/dashboards/${path(id)}`);
      },
    },
  };
  return new Map(Object.entries({ ...actions, ...agentLifecycleActions(host, machines.agentUpdates) }));
}

function agentPlanReceipt(value: { id: string; status: string; machine_id?: string; review_url?: string }): PlatformReceipt {
  const states: Record<string, PlatformReceipt["status"]> = {
    awaiting_approval: "awaiting_native_approval", paused: "awaiting_native_approval", running: "submitted", verifying: "submitted",
    succeeded: "succeeded", failed: "failed", rolled_back: "failed", unknown: "unknown", cancelled: "cancelled",
  };
  return { id: value.id, reference: value.machine_id, status: states[value.status] ?? "unknown", code: value.status,
    review_url: value.review_url ?? `/machines?agent_rollout=${path(value.id)}` };
}

function agentLifecycleActions(host: HostAssistantOperations, updates?: AgentUpdateStore): Record<string, PlatformAction> {
  const onHost: PlatformActionAccess = { scopes: agentScopes, hostIDs: byMachine };
  const hostTarget = (input: Record<string, unknown>) => {
    const saved = host.read(asID(input.machine_id));
    const selected = binding(saved, input.credential_id);
    return { target: `agent:${saved.machine.id}`, current: { machine: saved.machine, binding: selected },
      change: { ...input, credential_id: selected.credential_id } };
  };
  const actions: Record<string, PlatformAction> = {
    "agent.uninstall.plan": {
      assistant: false, external: onHost,
      schema: z.strictObject({ ...machineID, credential_id: identifier.optional(), mode: z.enum(["standard", "recovery"]).optional(),
        purge: z.boolean().optional(), reason: z.string().trim().min(1).max(500) }),
      prepare(input) { return hostTarget({ mode: "standard", purge: false, ...input }); },
      async dispatch(input, actor, _request, signal, bind) {
        const result = await host.prepareUninstallation(asID(input.machine_id), {
          credential_id: asID(input.credential_id), mode: input.mode === "recovery" ? "recovery" : "standard",
          purge: input.purge === true, reason: asID(input.reason),
        }, actor.id, signal, id => bind?.("agent_uninstallation", id));
        return agentPlanReceipt(agentUninstallationSummary(result));
      },
      read: saved => agentPlanReceipt(agentUninstallationSummary(host.getUninstallation(saved.reference!, saved.id!))),
    },
  };
  if (!updates) return actions;
  const readRollout = (saved: PlatformReceipt) => agentPlanReceipt(updates.assistantGetRollout(saved.id!));
  const hostIDs = (input: Record<string, unknown>) => input.machine_ids as string[];
  const references = (input: Record<string, unknown>) => input.updates as { machine_id: string; update_id: string }[];
  return {
    ...actions,
    "agent.update.plan": {
      assistant: false, external: onHost,
      schema: z.strictObject({ ...machineID, credential_id: identifier.optional(), action: z.enum(["upgrade", "rollback"]),
        target_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
      prepare(input) {
        if ((input.action === "upgrade") !== Boolean(input.target_sha256)) fail(400, "Upgrade requires an exact release SHA256.");
        return hostTarget(input);
      },
      async dispatch(input, actor, _request, signal, bind) {
        const result = await updates.assistantPlan(asID(input.machine_id), {
          action: input.action === "rollback" ? "rollback" : "upgrade", credential_id: asID(input.credential_id),
          ...(typeof input.target_sha256 === "string" ? { target_sha256: input.target_sha256 } : {}),
        }, actor.id, signal, id => bind?.("agent_update", id));
        return agentPlanReceipt(result);
      },
      read: saved => agentPlanReceipt(updates.assistantGet(saved.reference!, saved.id!)),
    },
    "agent.rollout.plan": {
      assistant: false, external: { scopes: agentScopes, hostIDs },
      schema: z.strictObject({ machine_ids: z.array(identifier).min(1).max(20) }),
      prepare(input) {
        const ids = hostIDs(input);
        if (new Set(ids).size !== ids.length) fail(400, "Select distinct registered machines.");
        return { target: `agent-rollout:${[...ids].sort().join(",")}`, current: ids.map(machine_id => hostTarget({ machine_id }).current), change: input };
      },
      async dispatch(input, actor, _request, signal, bind) {
        return agentPlanReceipt(await updates.assistantPlanRollout(hostIDs(input), actor.id, signal, id => bind?.("agent_rollout", id)));
      },
      read: readRollout,
    },
    "agent.rollout.group": {
      assistant: false, external: { scopes: agentScopes, hostIDs: input => references(input).map(item => item.machine_id) },
      schema: z.strictObject({ updates: z.array(z.strictObject({ ...machineID, update_id: identifier })).min(2).max(20) }),
      prepare(input) {
        const items = references(input);
        if (new Set(items.map(item => item.machine_id)).size !== items.length) fail(400, "Select distinct registered machines.");
        const current = items.map(item => {
          const { id, status, action, rollout_id, review_url } = updates.assistantGet(item.machine_id, item.update_id);
          if (status !== "awaiting_approval" || action !== "upgrade" || rollout_id) fail(409, "Use pending upgrade records outside a rollout.");
          return { id, status, review_url };
        });
        return { target: `agent-rollout-group:${items.map(item => item.update_id).sort().join(",")}`, current, change: input };
      },
      apply(input, actor, _request, _signal, bind) {
        const rollout = updates.assistantGroupUpgrades(references(input), actor.id, true, id => bind?.("agent_rollout", id));
        if (!rollout) fail(409, "The upgrade records cannot be grouped.");
        return agentPlanReceipt(updates.assistantGetRollout(rollout.id));
      },
      read: readRollout,
    },
  };
}

function targetRepairInput(input: Record<string, unknown>) {
  return {
    service_id: asID(input.service_id), target_id: asID(input.target_id), preflight_id: asID(input.preflight_id),
    unit: typeof input.unit === "string" ? input.unit : undefined,
    release_directory: typeof input.release_directory === "string" ? input.release_directory : undefined,
  };
}

export function hostOperationsSnapshot(host: HostAssistantOperations, machineID: string) {
  const saved = host.read(machineID);
  return {
    ...saved,
    ssh_accounts: saved.ssh_accounts.slice(0, 50).map(item => ({
      ...item, bindings: item.bindings.filter(binding => binding.active).slice(0, 24),
    })),
  };
}

export function agentUninstallationSummary(record: Record<string, any>) {
  return {
    id: record.id, machine_id: record.machine_id, status: record.status,
    review_url: `/machines?machine=${path(record.machine_id)}&uninstallation=${path(record.id)}`,
    record_error: record.error || undefined, mode: record.plan?.mode, purge: record.plan?.purge ?? false,
    expires_at: record.plan?.expires_at, steps: record.plan?.steps, retained_paths: record.plan?.retained_paths,
    removed_paths: record.plan?.removed_paths,
  };
}

export function hostOperationTools(machines: ManagedMachineStore): Tool[] {
  const host = machines.hostOperations;
  const schema = (properties: Record<string, unknown>, required: string[]) =>
    ({ type: "object", properties, required, additionalProperties: false });
  const id = { type: "string", minLength: 1, maxLength: 128 };
  const admin = (user?: { role: string }) => {
    if (user?.role !== "admin") throw new AssistantError(403, "Administrator required.");
  };
  return [{
    name: "get_host_operations", effect: "read", adminOnly: true,
    description: "Read current terminal/file occupation and its exact revision, registered SSH accounts and credential bindings, last Docker installation, and recent Agent uninstallations for a registered host. Return metadata only. Use this before drafting host platform changes.",
    schema: schema({ machine_id: id }, ["machine_id"]),
    execute: async (input, _signal, user) => {
      admin(user);
      const { machine_id } = object(input, ["machine_id"], ["machine_id"]);
      if (typeof machine_id !== "string") throw new AssistantError(400, "Select a registered machine.");
      return hostOperationsSnapshot(host, machine_id);
    },
  }, {
    name: "propose_agent_uninstall", effect: "draft", adminOnly: true,
    description: "Prepare the native Agent uninstall on one confirmed registered host. Runs fixed SSH prechecks and freezes the target and data retention. Default mode is standard and purge is false. Use recovery or purge only when explicitly requested. Show the administrator the exact inline review. The tool never removes an Agent.",
    schema: schema({ machine_id: id, credential_id: id, mode: { type: "string", enum: ["standard", "recovery"] },
      purge: { type: "boolean" }, reason: { type: "string", minLength: 1, maxLength: 500 } }, ["machine_id", "reason"]),
    execute: async (input, signal, user) => {
      admin(user);
      const { machine_id, credential_id, mode, reason, purge } = object(input, ["machine_id", "credential_id", "mode", "reason", "purge"], ["machine_id", "reason"]);
      if (!user || typeof machine_id !== "string" || typeof reason !== "string" || !reason.trim() ||
          credential_id !== undefined && typeof credential_id !== "string")
        throw new AssistantError(400, "Select a registered machine and give an uninstall reason.");
      platformChangeText(reason);
      return agentUninstallationSummary(await host.prepareUninstallation(machine_id, { credential_id, mode, reason, purge }, user.id, signal));
    },
  }, {
    name: "get_agent_uninstall", effect: "read", adminOnly: true,
    description: "Read the original Agent uninstall plan and receipt. Its inline card is used for approval or verification of an unknown outcome.",
    schema: schema({ machine_id: id, uninstallation_id: id }, ["machine_id", "uninstallation_id"]),
    execute: async (input, _signal, user) => {
      admin(user);
      const { machine_id, uninstallation_id } = object(input, ["machine_id", "uninstallation_id"], ["machine_id", "uninstallation_id"]);
      if (typeof machine_id !== "string" || typeof uninstallation_id !== "string") throw new AssistantError(400, "Select the original uninstall record.");
      return agentUninstallationSummary(host.getUninstallation(machine_id, uninstallation_id));
    },
  }];
}
