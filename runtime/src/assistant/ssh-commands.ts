import { randomUUID } from "node:crypto";
import type { ManagedMachineStore, SSHCommandConnection, SSHCommandTarget } from "../server/managed-machines.js";
import { SSHError } from "../server/machine-ssh.js";
import { hash } from "../shared/crypto.js";
import { HTTPError } from "../shared/http.js";
import type { Dependencies } from "../shared/types.js";
import { AssistantError, object, type Message, type Tool } from "./types.js";

const PLAN_MS = 15 * 60_000;
const OUTPUT_MS = 24 * 60 * 60_000;
const MAX_SCRIPT_BYTES = 16 << 10;
const MAX_RUNNING = 4;
const MAX_BATCH_ITEMS = 20;
const ID_PATTERN = "^[A-Za-z0-9_-]{1,64}$";
const idSchema = { type: "string", pattern: ID_PATTERN };
const idPattern = new RegExp(ID_PATTERN);
const isID = (value: unknown): value is string => typeof value === "string" && idPattern.test(value);
const fail = (status: number, code: string): never => { throw new AssistantError(status, code, code); };
type Actor = { id: string; role: string };
type State = "awaiting_approval" | "running" | "cancelled" | "succeeded" | "failed" | "unknown";
type RunAs = "login" | "root";
type Plan = { target: SSHCommandTarget; script: string; reason: string; run_as: RunAs; timeout_seconds: number };
type CommandRow = {
  id: string; owner_id: string; session_id: string; machine_id: string; machine_name: string;
  ssh_username: string; run_as: RunAs; timeout_seconds: number; status: State;
  revision: string; plan_encrypted: string; request_id: string; created_at: string; expires_at: string;
  started_at: string; dispatched_at: string; finished_at: string; code: string; exit_code: number | null;
  output_encrypted: string; output_expires_at: string; output_truncated: number;
};
type ActiveCommand = { controller: AbortController; done: Promise<void> };
type BatchRow = {
  id: string; owner_id: string; session_id: string; status: State; revision: string;
  request_id: string; approved_at: string; finished_at: string; code: string;
};
const fromMachine = <T>(action: () => T): T => {
  try { return action(); } catch (error) {
    if (error instanceof HTTPError) fail(error.status, error.message);
    throw error;
  }
};

export class SSHCommandService {
  private readonly running = new Map<string, ActiveCommand>();
  private readonly batches = new Map<string, Promise<void>>();
  private stopped = false;
  private cleanupTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly deps: Dependencies, private readonly machines: Pick<ManagedMachineStore, "snapshotSSHCommand" | "acquireSSHCommand">) {
    deps.db.exec(`CREATE TABLE IF NOT EXISTS assistant_ssh_commands(
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL, machine_id TEXT NOT NULL,
      machine_name TEXT NOT NULL, ssh_username TEXT NOT NULL, run_as TEXT NOT NULL, timeout_seconds INTEGER NOT NULL,
      status TEXT NOT NULL, revision TEXT NOT NULL, plan_encrypted TEXT NOT NULL, request_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL, started_at TEXT NOT NULL DEFAULT '', dispatched_at TEXT NOT NULL DEFAULT '',
      finished_at TEXT NOT NULL DEFAULT '', code TEXT NOT NULL DEFAULT '', exit_code INTEGER,
      output_encrypted TEXT NOT NULL DEFAULT '', output_expires_at TEXT NOT NULL DEFAULT '', output_truncated INTEGER NOT NULL DEFAULT 0);
      CREATE UNIQUE INDEX IF NOT EXISTS assistant_ssh_one_per_machine ON assistant_ssh_commands(machine_id) WHERE status='running';
      CREATE INDEX IF NOT EXISTS assistant_ssh_output_expiry ON assistant_ssh_commands(output_expires_at) WHERE output_encrypted<>'';
      CREATE TABLE IF NOT EXISTS assistant_ssh_command_batches(
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL, status TEXT NOT NULL,
        revision TEXT NOT NULL, request_id TEXT NOT NULL DEFAULT '', approved_at TEXT NOT NULL DEFAULT '',
        finished_at TEXT NOT NULL DEFAULT '', code TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS assistant_ssh_command_batch_items(
        batch_id TEXT NOT NULL REFERENCES assistant_ssh_command_batches(id),
        command_id TEXT NOT NULL UNIQUE REFERENCES assistant_ssh_commands(id), position INTEGER NOT NULL,
        PRIMARY KEY(batch_id,position));`);
  }

  private now() { return this.deps.now().toISOString(); }
  private admin(actor: Actor | undefined): asserts actor is Actor {
    if (actor?.role !== "admin" || !this.deps.db.get("SELECT 1 FROM users WHERE id=? AND role='admin' AND active=1", actor.id))
      fail(403, "active_human_admin_required");
  }
  private record(actor: Actor, sessionID: string, commandID: string) {
    this.admin(actor);
    if (!isID(sessionID) || !isID(commandID)) fail(400, "invalid_ssh_command_reference");
    const row = this.deps.db.get<CommandRow>(
      "SELECT * FROM assistant_ssh_commands WHERE id=? AND owner_id=? AND session_id=?", commandID, actor.id, sessionID,
    );
    if (!row) throw new AssistantError(404, "ssh_command_not_found", "ssh_command_not_found");
    return row;
  }
  private plan(row: CommandRow): Plan {
    const json = this.deps.decrypt(row.plan_encrypted);
    if (hash(json) !== row.revision) fail(409, "ssh_command_plan_changed");
    const plan: Plan = JSON.parse(json);
    if (plan.target.machine_id !== row.machine_id || plan.run_as !== row.run_as || plan.timeout_seconds !== row.timeout_seconds)
      fail(409, "ssh_command_plan_changed");
    return plan;
  }
  private summary(row: CommandRow) {
    const batch = this.commandBatch(row.id);
    return {
      id: row.id, session_id: row.session_id, machine_id: row.machine_id, machine_name: row.machine_name, ssh_username: row.ssh_username,
      run_as: row.run_as, timeout_seconds: row.timeout_seconds, status: row.status, code: row.code, exit_code: row.exit_code,
      created_at: row.created_at, expires_at: row.expires_at, started_at: row.started_at, dispatched_at: row.dispatched_at, finished_at: row.finished_at,
      output_available: !!row.output_encrypted && row.output_expires_at > this.now(), output_truncated: !!row.output_truncated,
      ...(batch ? { batch_id: batch.id, batch_status: batch.status } : {}),
    };
  }
  get(actor: Actor, sessionID: string, commandID: string) {
    return this.summary(this.record(actor, sessionID, commandID));
  }
  review(actor: Actor, sessionID: string, commandID: string) {
    return this.reviewRow(this.record(actor, sessionID, commandID));
  }
  private reviewRow(row: CommandRow) {
    const plan = this.plan(row);
    return {
      ...this.summary(row), revision: row.revision, script: plan.script, reason: plan.reason,
      address: plan.target.address, port: plan.target.port, credential_id: plan.target.credential_id,
    };
  }
  output(actor: Actor, sessionID: string, commandID: string) {
    const row = this.record(actor, sessionID, commandID);
    if (!row.output_encrypted || row.output_expires_at <= this.now()) fail(404, "ssh_command_output_unavailable");
    const output: { stdout: string; stderr: string } = JSON.parse(this.deps.decrypt(row.output_encrypted));
    return { id: row.id, ...output, truncated: !!row.output_truncated };
  }
  propose(actor: Actor | undefined, sessionID: string, value: unknown) {
    this.admin(actor);
    if (!isID(sessionID)) fail(400, "invalid_ssh_command_reference");
    const input = object(value, ["machine_id", "script", "reason", "credential_id", "run_as", "timeout_seconds"], ["machine_id", "script", "reason"]);
    const runAs = input.run_as ?? "login", timeoutSeconds = input.timeout_seconds ?? 120;
    if (!isID(input.machine_id) || (input.credential_id !== undefined && !isID(input.credential_id))
      || typeof input.script !== "string" || !input.script.trim() || Buffer.byteLength(input.script) > MAX_SCRIPT_BYTES
      || /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(input.script)
      || typeof input.reason !== "string" || !input.reason.trim() || Buffer.byteLength(input.reason) > 512 || /[\p{Cc}]/u.test(input.reason)
      || (runAs !== "login" && runAs !== "root") || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 900)
      fail(400, "invalid_ssh_command_plan");

    const target = fromMachine(() => this.machines.snapshotSSHCommand(input.machine_id, actor.id, input.credential_id));
    const plan: Plan = { target, script: input.script, reason: input.reason.trim(), run_as: runAs, timeout_seconds: timeoutSeconds };
    const serialized = JSON.stringify(plan), commandID = randomUUID(), now = this.deps.now();
    this.deps.db.run(`INSERT INTO assistant_ssh_commands
      (id,owner_id,session_id,machine_id,machine_name,ssh_username,run_as,timeout_seconds,status,revision,plan_encrypted,created_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,'awaiting_approval',?,?,?,?)`, commandID, actor.id, sessionID, target.machine_id,
      target.machine_name, target.ssh_username, runAs, timeoutSeconds, hash(serialized), this.deps.encrypt(serialized),
      now.toISOString(), new Date(now.getTime() + PLAN_MS).toISOString());
    return this.get(actor, sessionID, commandID);
  }
  apply(actor: Actor, sessionID: string, commandID: string, input: { confirm?: unknown; expected_revision?: unknown; request_id?: unknown }, batchID?: string) {
    const row = this.record(actor, sessionID, commandID);
    const batch = this.commandBatch(row.id);
    if (batch ? batch.id !== batchID || batch.status !== "running" : batchID !== undefined)
      fail(409, "ssh_command_requires_batch_approval");
    if (input.confirm !== true || !isID(input.request_id)) fail(400, "explicit_confirmation_and_request_id_required");
    if (input.expected_revision !== row.revision) fail(409, "ssh_command_plan_changed");
    if (row.request_id) {
      if (row.request_id !== input.request_id) fail(409, "ssh_command_already_dispatched");
      return this.summary(row);
    }
    const approvedAt = batch?.approved_at ?? this.now();
    if (row.status !== "awaiting_approval" || !approvedAt || row.expires_at <= approvedAt) fail(409, "ssh_command_not_approvable");
    if (this.stopped || this.running.size >= MAX_RUNNING) fail(409, "ssh_command_capacity_busy");

    const plan = this.plan(row), controller = new AbortController();
    const connection = fromMachine(() => this.machines.acquireSSHCommand(plan.target, actor.id, () => controller.abort()));
    try {
      const changed = this.deps.db.run(`UPDATE assistant_ssh_commands SET status='running',started_at=?,request_id=?
        WHERE id=? AND owner_id=? AND status='awaiting_approval' AND request_id='' AND expires_at>?`,
        this.now(), input.request_id, row.id, actor.id, approvedAt);
      if (changed.changes !== 1) fail(409, "ssh_command_plan_changed");
    } catch (error) { connection.release(); throw error; }
    const done = this.execute(row, plan, connection, controller.signal).catch(() => {
      this.deps.logger.error("Could not persist SSH command receipt");
    }).finally(() => {
      connection.release();
      this.running.delete(row.id);
    });
    this.running.set(row.id, { controller, done });
    return this.get(actor, sessionID, commandID);
  }
  cancel(actor: Actor, sessionID: string, commandID: string) {
    const row = this.record(actor, sessionID, commandID);
    if (this.commandBatch(row.id)) fail(409, "ssh_command_requires_batch_approval");
    if (row.status === "awaiting_approval") {
      this.deps.db.run("UPDATE assistant_ssh_commands SET status='cancelled',finished_at=? WHERE id=? AND status='awaiting_approval'",
        this.now(), row.id);
    } else if (row.status === "running") {
      this.running.get(row.id)?.controller.abort();
    }
    return this.get(actor, sessionID, commandID);
  }
  private commandBatch(commandID: string) {
    return this.deps.db.get<BatchRow>(`SELECT batch.* FROM assistant_ssh_command_batch_items item
      JOIN assistant_ssh_command_batches batch ON batch.id=item.batch_id WHERE item.command_id=?`, commandID);
  }
  private batchRecord(actor: Actor, sessionID: string, batchID: string) {
    this.admin(actor);
    if (!isID(sessionID) || !isID(batchID)) fail(400, "invalid_ssh_command_reference");
    const row = this.deps.db.get<BatchRow>("SELECT * FROM assistant_ssh_command_batches WHERE id=? AND owner_id=? AND session_id=?",
      batchID, actor.id, sessionID);
    if (!row) throw new AssistantError(404, "ssh_command_batch_not_found", "ssh_command_batch_not_found");
    return row;
  }
  private batchMembers(batchID: string) {
    return this.deps.db.all<CommandRow>(`SELECT command.* FROM assistant_ssh_command_batch_items item
      JOIN assistant_ssh_commands command ON command.id=item.command_id WHERE item.batch_id=? ORDER BY item.position`, batchID);
  }
  private batchRevision(rows: CommandRow[]) {
    return hash(JSON.stringify(rows.map(row => [row.id, row.revision])));
  }
  createBatch(actor: Actor, sessionID: string, commandIDs: string[]) {
    return this.deps.db.transaction(() => {
      const rows = [...new Set(commandIDs)].map(id => this.record(actor, sessionID, id))
        .filter(row => row.status === "awaiting_approval" && !this.commandBatch(row.id));
      if (rows.length < 2) return;
      if (rows.length > MAX_BATCH_ITEMS) fail(400, "ssh_batch_too_many_commands");
      const id = randomUUID();
      this.deps.db.run(`INSERT INTO assistant_ssh_command_batches(id,owner_id,session_id,status,revision)
        VALUES(?,?,?,'awaiting_approval',?)`, id, actor.id, sessionID, this.batchRevision(rows));
      rows.forEach((row, index) => this.deps.db.run("INSERT INTO assistant_ssh_command_batch_items VALUES(?,?,?)", id, row.id, index));
      return { id, command_ids: rows.map(row => row.id) };
    });
  }
  reviewBatch(actor: Actor, sessionID: string, batchID: string) {
    const batch = this.batchRecord(actor, sessionID, batchID);
    const rows = this.batchMembers(batch.id);
    if (this.batchRevision(rows) !== batch.revision) fail(409, "ssh_command_plan_changed");
    return {
      id: batch.id, session_id: batch.session_id, revision: batch.revision, status: batch.status, code: batch.code,
      approved_at: batch.approved_at, finished_at: batch.finished_at, commands: rows.map(row => this.reviewRow(row)),
    };
  }
  applyBatch(actor: Actor, sessionID: string, batchID: string, input: {confirm?: unknown; expected_revision?: unknown; request_id?: unknown}) {
    if (input.confirm !== true || !isID(input.request_id)) fail(400, "explicit_confirmation_and_request_id_required");
    const batch = this.batchRecord(actor, sessionID, batchID);
    if (input.expected_revision !== batch.revision) fail(409, "ssh_command_plan_changed");
    if (batch.request_id) {
      if (batch.request_id !== input.request_id) fail(409, "ssh_command_already_dispatched");
      return this.reviewBatch(actor, sessionID, batchID);
    }
    if (batch.status !== "awaiting_approval") fail(409, "ssh_command_not_approvable");
    if (this.stopped || this.batches.size >= MAX_RUNNING) fail(409, "ssh_command_capacity_busy");
    const approvedAt = this.now();
    const rows = this.batchMembers(batch.id);
    if (this.batchRevision(rows) !== batch.revision) fail(409, "ssh_command_plan_changed");
    for (const row of rows) {
      if (row.status !== "awaiting_approval" || row.expires_at <= approvedAt) fail(409, "ssh_command_not_approvable");
      const target = this.plan(row).target;
      const current = fromMachine(() => this.machines.snapshotSSHCommand(target.machine_id, actor.id, target.credential_id));
      if (current.revision !== target.revision) fail(409, "ssh_command_target_changed");
    }
    const changed = this.deps.db.run(`UPDATE assistant_ssh_command_batches SET status='running',approved_at=?,request_id=?
      WHERE id=? AND status='awaiting_approval' AND request_id=''`, approvedAt, input.request_id, batch.id);
    if (changed.changes !== 1) fail(409, "ssh_command_plan_changed");
    const work = this.executeBatch(actor, batch, rows).catch(() => {
      this.deps.logger.error("Could not persist SSH batch receipt");
    }).finally(() => this.batches.delete(batch.id));
    this.batches.set(batch.id, work);
    return this.reviewBatch(actor, sessionID, batchID);
  }
  cancelBatch(actor: Actor, sessionID: string, batchID: string) {
    const batch = this.batchRecord(actor, sessionID, batchID);
    if (batch.status === "awaiting_approval" || batch.status === "running") this.finishBatch(batch.id, "cancelled", "");
    return this.reviewBatch(actor, sessionID, batchID);
  }
  private finishBatch(batchID: string, status: State, code: string) {
    this.deps.db.transaction(() => {
      const now = this.now();
      const changed = this.deps.db.run(`UPDATE assistant_ssh_command_batches SET status=?,code=?,finished_at=?
        WHERE id=? AND status IN ('running','awaiting_approval')`, status, code, now, batchID);
      if (changed.changes) this.deps.db.run(`UPDATE assistant_ssh_commands SET status='cancelled',code='ssh_batch_not_started',finished_at=?
        WHERE status='awaiting_approval' AND id IN (SELECT command_id FROM assistant_ssh_command_batch_items WHERE batch_id=?)`, now, batchID);
    });
  }
  private async executeBatch(actor: Actor, batch: BatchRow, rows: CommandRow[]) {
    for (const row of rows) {
      if (this.stopped) { this.finishBatch(batch.id, "failed", "ssh_center_restarted"); return; }
      if (this.commandBatch(row.id)?.status !== "running") return;
      try {
        this.apply(actor, batch.session_id, row.id, {confirm: true, expected_revision: row.revision, request_id: batch.id}, batch.id);
        await this.running.get(row.id)?.done;
      } catch (error) {
        this.finishBatch(batch.id, "failed", error instanceof AssistantError ? error.code ?? "ssh_failed" : "ssh_failed");
        return;
      }
      const result = this.deps.db.get<CommandRow>("SELECT * FROM assistant_ssh_commands WHERE id=?", row.id);
      if (result?.status !== "succeeded") {
        this.finishBatch(batch.id, result?.status === "unknown" || result?.status === "running" ? "unknown" : "failed", result?.code || "ssh_exit_unverified");
        return;
      }
    }
    this.finishBatch(batch.id, "succeeded", "");
  }
  private async execute(row: CommandRow, plan: Plan, connection: SSHCommandConnection, signal: AbortSignal) {
    let dispatched = false, code = "", exitCode: number | null = null, outputEncrypted = "", truncated = false;
    try {
      const result = await connection.execute({
        script: plan.script, runAs: plan.run_as, timeoutMs: plan.timeout_seconds * 1000, signal,
        beforeStdin: () => {
          const changed = this.deps.db.run(`UPDATE assistant_ssh_commands SET dispatched_at=?
            WHERE id=? AND status='running' AND dispatched_at=''`, this.now(), row.id);
          if (changed.changes !== 1) fail(409, "ssh_command_plan_changed");
          dispatched = true;
        },
      });
      if (dispatched) {
        const exit = result.exitCode;
        if (typeof exit === "number" && Number.isInteger(exit) && exit >= 0 && exit <= 255) exitCode = exit;
        truncated = !!result.outputTruncated;
        outputEncrypted = this.deps.encrypt(JSON.stringify({ stdout: result.stdout, stderr: result.stderr }));
      }
      code = exitCode === null ? "ssh_exit_unverified" : exitCode === 0 ? "" : "ssh_command_nonzero";
    } catch (error) {
      code = error instanceof SSHError ? error.code : "ssh_failed";
    }
    const status: State = exitCode === 0 ? "succeeded" : exitCode !== null ? "failed"
      : dispatched ? "unknown" : signal.aborted ? "cancelled" : "failed";
    const now = this.deps.now();
    this.deps.db.run(`UPDATE assistant_ssh_commands SET status=?,code=?,exit_code=?,finished_at=?,
      output_encrypted=?,output_expires_at=?,output_truncated=? WHERE id=? AND status='running'`,
      status, code, exitCode, now.toISOString(), outputEncrypted,
      outputEncrypted ? new Date(now.getTime() + OUTPUT_MS).toISOString() : "", truncated, row.id);
  }
  start() {
    this.deps.db.run(`UPDATE assistant_ssh_commands SET status=CASE WHEN dispatched_at='' THEN 'failed' ELSE 'unknown' END,
      code='ssh_center_restarted',finished_at=? WHERE status='running'`, this.now());
    for (const batch of this.deps.db.all<{id: string}>("SELECT id FROM assistant_ssh_command_batches WHERE status='running'")) {
      const unknown = this.batchMembers(batch.id).some(row => row.status === "unknown");
      this.finishBatch(batch.id, unknown ? "unknown" : "failed", "ssh_center_restarted");
    }
    const cleanup = () => {
      this.deps.db.run("UPDATE assistant_ssh_commands SET output_encrypted='' WHERE output_encrypted<>'' AND output_expires_at<=?", this.now());
    };
    cleanup();
    this.cleanupTimer = setInterval(() => {
      try { cleanup(); } catch { this.deps.logger.error("Could not expire SSH command output"); }
    }, 60_000);
    this.cleanupTimer.unref();
  }
  async close() {
    this.stopped = true;
    clearInterval(this.cleanupTimer);
    const active = [...this.running.values()];
    for (const item of active) item.controller.abort();
    await Promise.all([...active.map(item => item.done), ...this.batches.values()]);
  }
}

export const SSH_COMMAND_PROPOSAL_TOOL = "propose_ssh_command";
export function sshProposalInputMetadata(value: unknown) {
  const input = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    ...(isID(input.machine_id) ? { machine_id: input.machine_id } : {}),
    ...(input.run_as === "login" || input.run_as === "root" ? { run_as: input.run_as } : {}),
    script_omitted: true,
  };
}
export function omitSSHProposalScripts(messages: Message[]): Message[] {
  return messages.map(message => {
    if (!message.tool_calls?.some(call => call.function.name === SSH_COMMAND_PROPOSAL_TOOL)) return message;
    return { ...message, tool_calls: message.tool_calls.map(call => {
      if (call.function.name !== SSH_COMMAND_PROPOSAL_TOOL) return call;
      let value: unknown;
      try { value = JSON.parse(call.function.arguments); } catch { /* Keep only metadata. */ }
      return { ...call, function: { ...call.function, arguments: JSON.stringify(sshProposalInputMetadata(value)) } };
    }) };
  });
}

export function sshCommandTools(service: SSHCommandService): Tool[] {
  return [
    {
      name: SSH_COMMAND_PROPOSAL_TOOL, effect: "draft",
      description: "Save a proposal for a complete POSIX shell script on one registered machine over direct SSH, without requiring an Agent. Resolve the exact machine first. Use for host file, service, user and system administration that requires a general shell. Supply the exact script and a short reason without secrets. The default runs as the registered login. Set run_as=root only if needed and explain the effects. The administrator reviews the exact script, target and account in the conversation. This tool never executes. If ssh_host_key_required, use the fixed SSH diagnostic to verify and record the registered host key before re-proposing.",
      schema: { type: "object", additionalProperties: false, properties: {
        machine_id: idSchema, credential_id: idSchema, script: { type: "string", minLength: 1, maxLength: MAX_SCRIPT_BYTES },
        reason: { type: "string", minLength: 1, maxLength: 512 }, run_as: { type: "string", enum: ["login", "root"], default: "login" },
        timeout_seconds: { type: "integer", minimum: 1, maximum: 900, default: 120 },
      }, required: ["machine_id", "script", "reason"] },
      execute: async (input, signal, actor, scope) => {
        signal.throwIfAborted();
        return { proposal: service.propose(actor, scope?.session_id ?? "", input) };
      },
    },
    {
      name: "get_ssh_command", effect: "read",
      description: "Read a previously proposed SSH command in this conversation. Report the actual exit status, and verify the intended effect independently when relevant. An unknown result may have changed the host. Use the original receipt and a fresh reviewed check instead of replaying an uncertain change. The administrator can view the bounded output and share a selected excerpt.",
      schema: { type: "object", additionalProperties: false, properties: { id: idSchema }, required: ["id"] },
      execute: async (input, signal, actor, scope) => {
        object(input, ["id"], ["id"]);
        signal.throwIfAborted();
        if (!actor) throw new AssistantError(403, "active_human_admin_required");
        return { proposal: service.get(actor, scope?.session_id ?? "", input.id) };
      },
    },
  ];
}
