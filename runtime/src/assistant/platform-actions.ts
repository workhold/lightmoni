import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { capabilityDigest } from "../capabilities/idempotency.js";
import { HTTPError } from "../shared/http.js";
import type { Dependencies, User } from "../shared/types.js";
import { AssistantError, object, type Message, type Tool } from "./types.js";

export const PLATFORM_PROPOSAL_TOOL = "propose_platform_changes";
export function platformProposalInputMetadata(input: unknown) {
  const changes = (input as { changes?: unknown } | null)?.changes;
  return {
    changes: Array.isArray(changes) ? changes.slice(0, cap).map(value => ({
      action: typeof value?.action === "string" && /^[a-z._]{1,45}$/.test(value.action) ? value.action : "invalid",
    })) : [],
  };
}

export function omitPlatformProposalArguments(messages: Message[]) {
  return messages.map(message => ({
    ...message,
    ...(message.tool_calls ? {
      tool_calls: message.tool_calls.map(call => {
        if (call.function.name !== PLATFORM_PROPOSAL_TOOL) return call;
        let input: unknown;
        try { input = JSON.parse(call.function.arguments); } catch { /* Keep only metadata. */ }
        return { ...call, function: { ...call.function, arguments: JSON.stringify(platformProposalInputMetadata(input)) } };
      }),
    } : {}),
  }));
}

type Fields = Record<string, unknown>;

export interface PlatformPreview {
  target: string;
  current: unknown;
  change: Fields;
}

export interface PlatformReceipt {
  id?: string;
  status: "applied" | "submitted" | "succeeded" | "failed" | "unknown";
  reference?: string;
  review_url?: string;
  code?: string;
}

type Run = (change: Fields, actor: User, request: string, signal: AbortSignal) => PlatformReceipt;
export type PlatformAction = {
  schema: z.ZodType<Fields>;
  prepare(input: Fields): PlatformPreview;
  read?(saved: PlatformReceipt): PlatformReceipt;
} & ({ apply: Run } | { dispatch: (...args: Parameters<Run>) => Promise<PlatformReceipt> });

type Item = {
  action: string;
  input: Fields;
  preview: PlatformPreview;
  fence: string;
  receipt?: PlatformReceipt;
  error?: string;
};
type Status = "awaiting_approval" | "running" | "succeeded" | "submitted" | "failed" | "unknown" | "cancelled";
type Plan = {
  id: string;
  owner: string;
  session_id: string;
  turn_id: string;
  revision: string;
  status: Status;
  reason: string;
  requested: string;
  created_at: string;
  expires_at: string;
  approved_request: string;
  next_item: number;
  prepared: string;
};

const cap = 12;
const maxBytes = 256 << 10;
const requestID = /^[A-Za-z0-9-]{16,64}$/;
const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const secretAssignment = /(?:^|[\s?&"'(])(?:password|passwd|private[_-]?key|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*\S|\bBearer\s+[A-Za-z0-9_.+-]+/i;

export function platformChangeText(value: unknown) {
  if (typeof value === "string" && (privateKey.test(value) || secretAssignment.test(value) || /\b(?:https?|ssh):\/\/[^\s/@]+:[^\s/@]+@/i.test(value)))
    throw new AssistantError(400, "Use the protected credential form for connection secrets.");
  if (Array.isArray(value)) value.forEach(platformChangeText);
  else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (/^(?:password|passphrase|private[_-]?key|api[_-]?key|access[_-]?token|client[_-]?secret|credentials?|secret|token|authorization)$/i.test(key))
        throw new AssistantError(400, "Use the protected credential form for connection secrets.");
      platformChangeText(child);
    }
  }
}

function safeError(error: unknown) {
  if (!(error instanceof HTTPError || error instanceof AssistantError) || error.status >= 500)
    return "platform_action_unconfirmed";
  try {
    platformChangeText(error.message);
    return error.message.slice(0, 240);
  } catch {
    return "platform_action_rejected";
  }
}

export class PlatformPlans {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly signal = new AbortController();

  constructor(private readonly deps: Dependencies, private readonly actions: ReadonlyMap<string, PlatformAction>) {
    deps.db.exec(`
      CREATE TABLE IF NOT EXISTS assistant_platform_plans(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        revision TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL, requested TEXT NOT NULL,
        created_at TEXT NOT NULL, expires_at TEXT NOT NULL, approved_request TEXT NOT NULL DEFAULT '',
        next_item INTEGER NOT NULL DEFAULT 0, prepared TEXT NOT NULL,
        UNIQUE(owner,session_id,turn_id)
      );
      CREATE INDEX IF NOT EXISTS assistant_platform_plans_session ON assistant_platform_plans(owner,session_id);
    `);
  }

  start() {
    this.deps.db.run("UPDATE assistant_platform_plans SET status='unknown' WHERE status='running'");
  }

  async close() {
    this.signal.abort();
    await Promise.allSettled(this.inFlight.values());
  }

  deleteSession(owner: string, sessionID: string) {
    if (this.deps.db.get("SELECT id FROM assistant_platform_plans WHERE owner=? AND session_id=? AND status='running'", owner, sessionID))
      throw new AssistantError(409, "Wait for the platform operation to finish.");
    this.deps.db.run("DELETE FROM assistant_platform_plans WHERE owner=? AND session_id=?", owner, sessionID);
  }

  private byID(actor: User, sessionID: string, id: string): Plan {
    this.assertAdmin(actor);
    const row = this.deps.db.get<Plan>("SELECT * FROM assistant_platform_plans WHERE id=? AND owner=? AND session_id=?", id, actor.id, sessionID);
    if (!row) throw new AssistantError(404, "Platform plan not found.");
    return row;
  }

  private assertAdmin(actor: Pick<User,"id"|"role">) {
    if (actor.role !== "admin" || !this.deps.db.get("SELECT id FROM users WHERE id=? AND active=1 AND role='admin'", actor.id))
      throw new AssistantError(403, "Administrator required.");
  }

  private items(row: Plan): Item[] {
    return JSON.parse(this.deps.decrypt(row.prepared));
  }

  private state(row: Plan): Status {
    if (row.status === "awaiting_approval" && Date.parse(row.expires_at) <= this.deps.now().getTime()) return "cancelled";
    return row.status;
  }

  private receipt(item: Item) {
    if (!item.receipt) return;
    try { return this.actions.get(item.action)?.read?.(item.receipt) ?? item.receipt; }
    catch { return item.receipt; }
  }

  private summary(row: Plan, items = this.items(row)) {
    const receipts = items.map(item => this.receipt(item));
    let status = this.state(row);
    if (status === "submitted") {
      if (receipts.some(receipt => receipt?.status === "unknown")) status = "unknown";
      else if (receipts.some(receipt => receipt?.status === "failed")) status = "failed";
      else if (receipts.every(receipt => receipt?.status === "applied" || receipt?.status === "succeeded")) status = "succeeded";
    }
    return {
      id: row.id, session_id: row.session_id, status, revision: row.revision, expires_at: row.expires_at,
      items: items.map((item, index) => ({ action: item.action, receipt: receipts[index], error: item.error })),
    };
  }

  read(actor: User, sessionID: string, id: string) {
    return this.summary(this.byID(actor, sessionID, id));
  }

  review(actor: User, sessionID: string, id: string) {
    const row = this.byID(actor, sessionID, id), items = this.items(row);
    const summary = this.summary(row, items);
    return {
      ...summary,
      reason: this.deps.decrypt(row.reason),
      items: items.map(({ preview }, index) => ({ ...summary.items[index], ...preview })),
    };
  }

  private proposal(actor: User, sessionID: string, turnID: string, raw: unknown) {
    this.assertAdmin(actor);
    const input = object(raw, ["changes", "reason"], ["changes", "reason"]);
    if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 600 ||
        !Array.isArray(input.changes) || !input.changes.length || input.changes.length > cap ||
        Buffer.byteLength(JSON.stringify(input)) > maxBytes)
      throw new AssistantError(400, "Specify a reason and one to twelve bounded platform changes.");
    platformChangeText(input);
    const requested = capabilityDigest(input), reason = input.reason.trim();
    return this.deps.db.transaction(() => {
      const existing = this.deps.db.get<Plan>("SELECT * FROM assistant_platform_plans WHERE owner=? AND session_id=? AND turn_id=?", actor.id, sessionID, turnID);
      if (existing) {
        if (existing.requested !== requested) throw new AssistantError(409, "This turn already contains a platform plan.");
        return this.summary(existing);
      }
      const items: Item[] = input.changes.map((raw: unknown) => {
        const { action, args } = object(raw, ["action", "args"], ["action", "args"]);
        const definition = this.actions.get(action);
        if (!definition) throw new AssistantError(400, "Unsupported platform operation.");
        const parsed = definition.schema.safeParse(args);
        if (!parsed.success) throw new AssistantError(400, `Invalid fields for ${action}: ${parsed.error.issues.map(issue => issue.path.join(".")).join(", ").slice(0, 140)}`);
        const preview = definition.prepare(parsed.data);
        return { action, input: parsed.data, preview, fence: capabilityDigest(preview.current) };
      });
      if (new Set(items.map(item => item.preview.target)).size !== items.length)
        throw new AssistantError(400, "Combine edits to the same target into one change.");
      const encoded = JSON.stringify(items);
      if (Buffer.byteLength(encoded) > maxBytes) throw new AssistantError(400, "Platform plan is too large.");
      const now = this.deps.now();
      const row: Plan = {
        id: randomUUID(), owner: actor.id, session_id: sessionID, turn_id: turnID,
        revision: capabilityDigest({ reason, items }), status: "awaiting_approval", reason: this.deps.encrypt(reason), requested,
        created_at: now.toISOString(), expires_at: new Date(now.getTime() + 15 * 60_000).toISOString(),
        approved_request: "", next_item: 0, prepared: this.deps.encrypt(encoded),
      };
      this.deps.db.run(`INSERT INTO assistant_platform_plans
        (id,owner,session_id,turn_id,revision,status,reason,requested,created_at,expires_at,prepared)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`, row.id, row.owner, row.session_id, row.turn_id, row.revision, row.status,
        row.reason, row.requested, row.created_at, row.expires_at, row.prepared);
      return this.summary(row, items);
    });
  }

  private check(item: Item) {
    const definition = this.actions.get(item.action);
    if (!definition || capabilityDigest(definition.prepare(item.input).current) !== item.fence)
      throw new AssistantError(409, "The resource changed. Prepare a new plan.");
    return definition;
  }

  apply(actor: User, sessionID: string, id: string, raw: unknown) {
    const { confirm, expected_revision, request_id } = object(raw, ["confirm", "expected_revision", "request_id"]);
    if (confirm !== true || typeof expected_revision !== "string" || typeof request_id !== "string" || !requestID.test(request_id))
      throw new AssistantError(400, "Confirm the exact platform plan revision.");
    const row = this.byID(actor, sessionID, id);
    if (row.revision !== expected_revision) throw new AssistantError(409, "The plan revision changed.");
    if (row.approved_request === request_id) return this.summary(row);
    if (this.state(row) !== "awaiting_approval") throw new AssistantError(409, "The plan is no longer awaiting approval.");
    const items = this.items(row);
    this.deps.db.transaction(() => {
      items.forEach(item => this.check(item));
      if (!this.deps.db.run("UPDATE assistant_platform_plans SET status='running',approved_request=? WHERE id=? AND status='awaiting_approval'", request_id, id).changes)
        throw new AssistantError(409, "The plan is no longer awaiting approval.");
    });
    const work = this.execute(actor, id, items)
      .catch(() => this.deps.db.run("UPDATE assistant_platform_plans SET status='unknown' WHERE id=? AND status='running'", id))
      .then(() => undefined)
      .finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, work);
    return this.read(actor, sessionID, id);
  }

  private async execute(actor: User, id: string, items: Item[]) {
    const save = (next: number, status: Status = "running") => this.deps.db.run(
      "UPDATE assistant_platform_plans SET prepared=?,next_item=?,status=? WHERE id=? AND status='running'",
      this.deps.encrypt(JSON.stringify(items)), next, status, id,
    );
    for (const [index, item] of items.entries()) {
      let dispatched = false;
      let saved = false;
      try {
        this.signal.signal.throwIfAborted();
        this.assertAdmin(actor);
        const operation = this.check(item);
        const request = capabilityDigest([id, index]).slice(0, 32);
        if ("apply" in operation) {
          this.deps.db.transaction(() => {
            this.check(item);
            item.receipt = operation.apply(item.preview.change, actor, request, this.signal.signal);
            save(index + 1);
          });
        } else {
          dispatched = true;
          item.receipt = await operation.dispatch(item.preview.change, actor, request, this.signal.signal);
          save(index + 1);
        }
        saved = true;
        // An asynchronous item must resolve before the next reviewed write.
        // For a final item, the native receipt can be refreshed on demand.
        if (item.receipt?.status === "submitted" && index + 1 < items.length) {
          if (!operation.read) throw Error("Missing native receipt reader");
          const deadline = performance.now() + 16 * 60_000;
          while (item.receipt?.status === "submitted" && performance.now() < deadline) {
            this.signal.signal.throwIfAborted();
            item.receipt = operation.read(item.receipt);
            if (item.receipt.status === "submitted") await delay(1000, undefined, { signal: this.signal.signal });
          }
          if (item.receipt?.status === "submitted") throw Error("Native receipt still pending");
          save(index + 1);
        }
        const status = item.receipt?.status;
        if (status === "failed" || status === "unknown") {
          save(index + 1, status);
          return;
        }
      } catch (error) {
        if (!saved) delete item.receipt;
        item.error = safeError(error);
        save(index, dispatched && !(error instanceof HTTPError && error.status < 500) ? "unknown" : "failed");
        return;
      }
    }
    save(items.length, items.some(item => item.receipt?.status === "submitted") ? "submitted" : "succeeded");
  }

  cancel(actor: User, sessionID: string, id: string) {
    const row = this.byID(actor, sessionID, id);
    if (row.status === "cancelled") return this.summary(row);
    if (!this.deps.db.run("UPDATE assistant_platform_plans SET status='cancelled' WHERE id=? AND status='awaiting_approval'", id).changes)
      throw new AssistantError(409, "Only a pending plan can be cancelled.");
    return this.read(actor, sessionID, id);
  }

  tools(): Tool[] {
    const changes = Array.from(this.actions, ([name, action]) => ({
      type: "object", additionalProperties: false, required: ["action", "args"],
      properties: { action: { type: "string", const: name }, args: z.toJSONSchema(action.schema, { target: "draft-07" }) },
    }));
    return [{
      name: PLATFORM_PROPOSAL_TOOL, effect: "draft", adminOnly: true,
      description: "Prepare one administrator review for the requested platform changes. Use exact registered resource IDs and revisions from the read tools. Put related operations in one changes array. The user reviews the frozen changes and confirms once in this conversation. Release registration requires a subsequent human artifact upload. Submitted Docker operations require a later receipt read. Never send credentials in a plan.",
      schema: { type: "object", additionalProperties: false, required: ["reason", "changes"], properties: {
        reason: { type: "string", maxLength: 600 },
        changes: { type: "array", minItems: 1, maxItems: cap, items: { anyOf: changes } },
      } },
      execute: async (input, signal, user, scope) => {
        signal.throwIfAborted();
        if (!user || !scope?.turn_id) throw new AssistantError(403, "An administrator conversation is required.");
        return { proposal: this.proposal(user as User, scope.session_id, scope.turn_id, input) };
      },
    }, {
      name: "get_platform_plan", effect: "read", adminOnly: true,
      description: "Read your platform plan and the saved per-action receipts in this conversation. Show its inline card for review when awaiting approval.",
      schema: { type: "object", additionalProperties: false, required: ["plan_id"], properties: { plan_id: { type: "string", maxLength: 64 } } },
      execute: async (input, _signal, user, scope) => {
        const { plan_id } = object(input, ["plan_id"], ["plan_id"]);
        if (!user || !scope || typeof plan_id !== "string") throw new AssistantError(400, "A platform plan ID is required.");
        return { proposal: this.read(user as User, scope.session_id, plan_id) };
      },
    }];
  }
}
