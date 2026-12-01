import { createHash } from "node:crypto";
import { Client } from "ssh2";
import { hostKeyAlgorithms } from "./machine-host-keys.js";
import { MAX_NETWORK_ADDRESSES, normalizeNetworkAddresses, type HostNetworkAddress } from "../shared/host-network.js";
import type { SSHMachineTarget } from "./managed-machines.js";
import { canonicalJSON, sha256 } from "../shared/privileged-executor.js";
import { fail } from "../shared/http.js";
import { agentInstallationPresentShell } from "../shared/agent-maintenance-shell.js";

/** Immutable SSH login identity, separate from the host asset revision. */
export const sshAccountSnapshot = (value: { account_id: string; username: string; account_revision: number }) => ({
  id: value.account_id, username: value.username, revision: value.account_revision,
});
export const sshCredentialRevision = (value: Record<string, any>) => sha256(canonicalJSON([
  value.id, value.account_id, value.username, value.account_revision,
  value.connection_credential_id ?? "", value.method ?? "", value.secret_fingerprint,
  value.retention ?? "", value.expires_at, value.revoked_at ?? "", value.secret_cleared_at ?? "",
]));
export function assertSSHAccount(value: { account_id: string; username: string; account_revision: number }, expected: unknown) {
  const frozen = expected as Record<string, any> | undefined;
  if (!frozen || !value.account_id || frozen.id !== value.account_id || frozen.username !== value.username
    || frozen.revision !== value.account_revision) fail(409, "ssh_account_changed");
}

export interface SSHRunInput {
  machine: SSHMachineTarget;
  privateKey: string;
  /** SSH password stays in this in-memory connection input, never argv/env/stdin. */
  password?: string;
  command: string;
  credentialID?: string;
  /** Synchronous, atomic host identity check from this exact SSH handshake. */
  verifyHostKey?: (key: Buffer) => boolean;
  enrollmentToken?: string;
  /** Protected exec-channel input for fixed maintenance/enrollment; never log
   * this field or use it as an SSH password, argv, or environment variable. */
  stdin?: string;
  /** Approved scripts receive a numeric exit status, including nonzero status. */
  captureExitStatus?: boolean;
  beforeStdin?: () => void;
  signal: AbortSignal;
  port: number;
  timeoutMs?: number;
}
export interface SSHRunResult {
  stdout: string;
  stderr: string;
  stages: string[];
  exitCode?: number | null;
  outputTruncated?: boolean;
}
export const SSH_COMMAND_OUTPUT_BYTES = 16 << 10;
export type SSHRunner = (input: SSHRunInput) => Promise<SSHRunResult>;
const REMOTE_REASONS = ["agent_service_override_not_allowed", "ordinary_agent_privilege_violation", "agent_account_invalid", "ordinary_task_identity_check_failed", "agent_recovery_runtime_unavailable", "recovery_worker_running"] as const;
export interface SSHRemoteFailure { remote_exit_code: number | null; remote_reason_code: typeof REMOTE_REASONS[number] | "remote_command_failed" }
export class SSHError extends Error {
  readonly remoteFailure?: SSHRemoteFailure;
  constructor(readonly code: "ssh_failed" | "host_key_mismatch" | "timed_out" | "cancelled" | "invalid_response", remoteFailure?: SSHRemoteFailure) {
    super(code);
    if (code === "ssh_failed" && remoteFailure) this.remoteFailure = {
      remote_exit_code: Number.isSafeInteger(remoteFailure.remote_exit_code) && remoteFailure.remote_exit_code! >= 0 && remoteFailure.remote_exit_code! <= 255 ? remoteFailure.remote_exit_code : null,
      remote_reason_code: REMOTE_REASONS.some(value => value === remoteFailure.remote_reason_code) ? remoteFailure.remote_reason_code : "remote_command_failed",
    };
  }
}

/** Keep only fixed diagnostics. Raw remote output can contain credentials. */
export function remoteSSHFailure(exitCode: number | null, stdout: string, stderr: string): SSHError {
  const lines = (stderr + "\n" + stdout).slice(-24_000).split(/\r?\n/);
  const reason = REMOTE_REASONS.find(value => lines.some(line => line === value || line === "Error: " + value));
  return new SSHError("ssh_failed", { remote_exit_code: exitCode, remote_reason_code: reason ?? "remote_command_failed" });
}

// Match a fixed pin; kept as a pure parser for existing tooling and tests.
export function pinnedHostKeys(scanned: string, expected: string): string {
  const matches = scanned.split("\n").filter(line => {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 3 || parts[0].startsWith("#") || !/^[A-Za-z0-9+/]+=*$/.test(parts[2])) return false;
    const digest = createHash("sha256").update(Buffer.from(parts[2], "base64")).digest("base64").replace(/=+$/, "");
    return `SHA256:${digest}` === expected;
  });
  if (!matches.length) throw new SSHError("host_key_mismatch");
  return matches.join("\n") + "\n";
}

export async function defaultSSHRunner(input: SSHRunInput) {
  return fixedCommandSSHRunner(input);
}

/**
 * Run a platform-owned fixed command with an SSH password.
 *
 * This deliberately uses ssh2 instead of an ssh/sshpass subprocess: the
 * password never becomes a command-line argument, environment variable, or
 * process stdin. Reusable credentials may authenticate fixed installation,
 * removal and verification plans. The enrollment token travels separately
 * through the authenticated exec channel's stdin.
 */
export async function passwordSSHRunner(input: SSHRunInput) {
  if (!input.password) throw new SSHError("ssh_failed");
  return fixedCommandSSHRunner(input);
}

/** One handshake supplies both host verification and password/private-key auth. */
async function fixedCommandSSHRunner(input: SSHRunInput) {
  if (input.password === undefined && !input.privateKey) throw new SSHError("ssh_failed");
  const timeoutMs = input.timeoutMs ?? 30 * 60_000;
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)]);
  if (signal.aborted) throw new SSHError(input.signal.aborted ? "cancelled" : "timed_out");
  const client = new Client();
  let timer: NodeJS.Timeout | undefined;
  let settled = false;
  let mismatch = false;
  let verifiedHostKey: Buffer | undefined;
  let stdout = "", stderr = "";
  let capturedStdout: Buffer = Buffer.alloc(0), capturedStderr: Buffer = Buffer.alloc(0), outputTruncated = false;
  const append = (current: Buffer, chunk: Buffer) => {
    const remaining = SSH_COMMAND_OUTPUT_BYTES - current.length;
    if (chunk.length > remaining) outputTruncated = true;
    return remaining ? Buffer.concat([current, chunk.subarray(0, remaining)]) : current;
  };
  const finish = (error?: SSHError, result?: SSHRunResult) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    client.destroy();
    if (error) rejectPromise?.(error);
    else resolvePromise?.(result!);
  };
  let resolvePromise: ((value: SSHRunResult) => void) | undefined;
  let rejectPromise: ((error: SSHError) => void) | undefined;
  const promise = new Promise<SSHRunResult>((resolve, reject) => {
    resolvePromise = resolve; rejectPromise = reject;
  });
  const abort = () => finish(new SSHError(input.signal.aborted ? "cancelled" : "timed_out"));
  timer = setTimeout(() => finish(new SSHError("timed_out")), timeoutMs);
  signal.addEventListener("abort", abort, { once: true });
  client.on("error", (error: Error & { level?: string }) => {
    finish(new SSHError(mismatch ? "host_key_mismatch" : error.level === "client-timeout" ? "timed_out" : "ssh_failed"));
  });
  client.on("close", () => { if (!settled) finish(new SSHError("ssh_failed")); });
  const stillVerified = () => {
    if (settled || signal.aborted || !verifiedHostKey) return false;
    try { return input.verifyHostKey ? input.verifyHostKey(verifiedHostKey) : true; } catch { return false; }
  };
  client.on("ready", () => {
    if (settled) return;
    if (!stillVerified()) return finish(new SSHError("ssh_failed"));
    client.exec(input.command, (error, stream) => {
      if (error || !stream) return finish(new SSHError("ssh_failed"));
      if (!stillVerified()) { stream.destroy(); return finish(new SSHError("ssh_failed")); }
      stream.on("data", (chunk: Buffer) => {
        if (input.captureExitStatus) capturedStdout = append(capturedStdout, chunk);
        else stdout = (stdout + chunk.toString()).slice(-12_000);
      });
      stream.stderr.on("data", (chunk: Buffer) => {
        if (input.captureExitStatus) capturedStderr = append(capturedStderr, chunk);
        else stderr = (stderr + chunk.toString()).slice(-12_000);
      });
      stream.on("error", () => finish(new SSHError("ssh_failed")));
      stream.on("close", (code: number | null) => {
        const stages = ["checking_host_key", "host_key_confirmed", "connecting_ssh", "remote_command_completed"];
        if (input.captureExitStatus) {
          const exitCode = typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255 ? code : null;
          return finish(undefined, { stdout: capturedStdout.toString(), stderr: capturedStderr.toString(), stages, exitCode, outputTruncated });
        }
        if (code !== 0) return finish(remoteSSHFailure(code, stdout, stderr));
        finish(undefined, { stdout, stderr, stages });
      });
      // Only the fixed command's input is sent here. Password authentication
      // is performed by ssh2.connect() below, before this channel exists.
      try {
        input.beforeStdin?.();
        stream.end(input.stdin ?? (input.enrollmentToken == null ? undefined : input.enrollmentToken + "\n"));
      } catch { finish(new SSHError("ssh_failed")); }
    });
  });
  try {
    const machine = input.machine;
    client.connect({
      host: machine.address.replace(/^\[|\]$/g, ""), port: input.port, username: machine.username,
      ...(input.password !== undefined ? { password: input.password, tryKeyboard: false } : { privateKey: input.privateKey }),
      algorithms: hostKeyAlgorithms(machine), readyTimeout: Math.min(timeoutMs, 20_000), tryKeyboard: false,
      hostVerifier(key: Buffer) {
        if (settled || signal.aborted) return false;
        const actual = "SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
        try { mismatch = input.verifyHostKey ? !input.verifyHostKey(key) : !machine.host_key_fingerprint || actual !== machine.host_key_fingerprint; }
        catch { mismatch = true; }
        if (!mismatch) verifiedHostKey = key;
        return !mismatch;
      },
    });
  } catch { finish(new SSHError("ssh_failed")); }
  return promise;
}

const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
export const CHECK_NAMES = ["linux", "supported_arch", "curl", "tar", "gzip", "sha256sum", "systemd", "install_privilege", "platform_https"] as const;
export type SSHChecks = Record<typeof CHECK_NAMES[number], boolean>;
export type SSHPrivilegeState = "root" | "sudo_noninteractive" | "unavailable" | "unknown";
export interface SSHPrivilegeProbe {
  state: SSHPrivilegeState;
  reason_code: "" | "privilege_unavailable_or_interactive" | "privilege_probe_failed";
}
export const unknownSSHPrivilege = (): SSHPrivilegeProbe => ({ state: "unknown", reason_code: "privilege_probe_failed" });
export interface SSHDiscovery {
  status: "succeeded" | "unavailable";
  hostname: string;
  addresses: HostNetworkAddress[];
  observed_at: string;
}
export const unavailableSSHDiscovery = (): SSHDiscovery => ({ status: "unavailable", hostname: "", addresses: [], observed_at: "" });
const DISCOVERY_BEGIN = "LMNET_BEGIN=1", DISCOVERY_END = "LMNET_END=1";
const MAX_DISCOVERY_JSON_BYTES = 8192;

/** Optional, read-only metadata in the same authenticated exec channel. */
function discoveryCommand(): string[] {
  return [
    `printf '${DISCOVERY_BEGIN}\\n'`,
    // These tools are optional. Never install them, start another SSH session,
    // or let a slow discovery command consume the main preflight deadline.
    "if command -v ip >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1 && command -v head >/dev/null 2>&1 && command -v od >/dev/null 2>&1 && command -v tr >/dev/null 2>&1; then",
    "  LM_SSH_DISCOVERY_HOST=$(timeout 2 uname -n 2>/dev/null | head -c 129 | od -An -tx1 | tr -d ' \\n')",
    `  LM_SSH_DISCOVERY_ADDR=$(timeout 3 ip -j -brief address show 2>/dev/null | head -c ${MAX_DISCOVERY_JSON_BYTES + 1})`,
    "  printf 'hostname_hex=%s\\naddresses_json=%s\\n' \"$LM_SSH_DISCOVERY_HOST\" \"$LM_SSH_DISCOVERY_ADDR\"",
    "fi",
    `printf '${DISCOVERY_END}\\n'`,
    ":",
  ];
}

function parseDiscovery(lines: string[], observedAt: string): SSHDiscovery {
  try {
    if (lines.at(-1) !== DISCOVERY_END || Buffer.byteLength(lines.join("\n")) > MAX_DISCOVERY_JSON_BYTES + 512) return unavailableSSHDiscovery();
    const hex = /^hostname_hex=([a-f0-9]+)$/.exec(lines[0] ?? "")?.[1];
    if (!hex || hex.length % 2 || hex.length > 258) return unavailableSSHDiscovery();
    const hostname = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(hex, "hex")).trim();
    if (!hostname || Buffer.byteLength(hostname) > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(hostname)) return unavailableSSHDiscovery();
    const serialized = lines.slice(1, -1).join("\n");
    if (!serialized.startsWith("addresses_json=")) return unavailableSSHDiscovery();
    const json = serialized.slice("addresses_json=".length);
    if (Buffer.byteLength(json) > MAX_DISCOVERY_JSON_BYTES) return unavailableSSHDiscovery();
    const inventory = JSON.parse(json);
    if (!Array.isArray(inventory) || inventory.length > 128) return unavailableSSHDiscovery();
    const values: { interface: string; address: string; family?: "IPv4" | "IPv6" }[] = [];
    for (const item of inventory) {
      if (!item || typeof item !== "object" || typeof item.ifname !== "string" || !Array.isArray(item.addr_info)) return unavailableSSHDiscovery();
      for (const address of item.addr_info) {
        if (!address || typeof address !== "object" || address.family !== undefined && !["inet", "inet6"].includes(address.family) || typeof address.local !== "string") return unavailableSSHDiscovery();
        values.push({ interface: item.ifname, address: address.local,
          ...(address.family === undefined ? {} : { family: address.family === "inet" ? "IPv4" : "IPv6" }) });
        if (values.length > MAX_NETWORK_ADDRESSES) return unavailableSSHDiscovery();
      }
    }
    if (!Number.isFinite(Date.parse(observedAt))) return unavailableSSHDiscovery();
    return { status: "succeeded", hostname, addresses: normalizeNetworkAddresses(values)!, observed_at: observedAt };
  } catch { return unavailableSSHDiscovery(); }
}

export function preflightCommand(endpoint: string) {
  const url = new URL(endpoint);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("platform HTTPS URL required");
  const health = endpoint.replace(/\/$/, "") + "/healthz";
  return [
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH; LC_ALL=C; export LC_ALL",
    "printf 'LMSSH=1\\n'",
    "case $(uname -s) in Linux) printf 'platform=linux\\nlinux=1\\n';; *) printf 'platform=unsupported\\nlinux=0\\n';; esac",
    "case $(uname -m) in x86_64) printf 'arch=amd64\\nsupported_arch=1\\n';; aarch64|arm64) printf 'arch=arm64\\nsupported_arch=1\\n';; *) printf 'arch=unsupported\\nsupported_arch=0\\n';; esac",
    ...["curl", "tar", "gzip", "sha256sum"].map(name => `if command -v ${name} >/dev/null 2>&1; then echo '${name}=1'; else echo '${name}=0'; fi`),
    "if command -v systemctl >/dev/null 2>&1 && test -d /run/systemd/system; then echo 'systemd=1'; else echo 'systemd=0'; fi",
    "LM_SSH_UID=$(id -u 2>/dev/null) || LM_SSH_UID=unknown; case \"$LM_SSH_UID\" in 0) printf 'privilege_state=root\\ninstall_privilege=1\\n';; ''|*[!0-9]*) printf 'privilege_state=unknown\\ninstall_privilege=0\\n';; *) if sudo -n /bin/sh -c 'test \"$(id -u)\" = 0' </dev/null >/dev/null 2>&1; then printf 'privilege_state=sudo_noninteractive\\ninstall_privilege=1\\n'; else printf 'privilege_state=unavailable\\ninstall_privilege=0\\n'; fi;; esac",
    `if test "$(id -u)" = 0; then sh -c 'if ${agentInstallationPresentShell}; then echo agent_installation=present; else echo agent_installation=absent; fi'; elif sudo -n /bin/sh -c 'if ${agentInstallationPresentShell}; then echo agent_installation=present; else echo agent_installation=absent; fi' </dev/null 2>/dev/null; then :; else echo agent_installation=unknown; fi`,
    url.protocol === "https:" ? `if curl --fail --silent --proto '=https' --tlsv1.2 --connect-timeout 5 --max-time 10 --output /dev/null ${quote(health)} </dev/null 2>/dev/null; then echo 'platform_https=1'; else echo 'platform_https=0'; fi` : "echo 'platform_https=0'",
    ...discoveryCommand(),
  ].join("\n");
}
export function parsePreflight(output: string, observedAt = new Date().toISOString()) {
  const lines = output.trim().split(/\r?\n/), optionalAt = lines.indexOf(DISCOVERY_BEGIN);
  const values = new Map<string, string>();
  for (const line of optionalAt < 0 ? lines : lines.slice(0, optionalAt)) {
    const match = /^([a-zA-Z_][a-zA-Z0-9_]*)=([a-z0-9_]+)$/.exec(line);
    if (!match || values.has(match[1])) throw new SSHError("invalid_response");
    values.set(match[1], match[2]);
  }
  const installation = values.get("agent_installation") ?? "unknown";
  if (!["present", "absent", "unknown"].includes(installation)) throw new SSHError("invalid_response");
  if (values.size !== CHECK_NAMES.length + 4 + Number(values.has("agent_installation")) || values.get("LMSSH") !== "1" ||
      !["linux", "unsupported"].includes(values.get("platform") ?? "") ||
      !["amd64", "arm64", "unsupported"].includes(values.get("arch") ?? "") ||
      CHECK_NAMES.some(name => !["0", "1"].includes(values.get(name) ?? ""))) throw new SSHError("invalid_response");
  const checks = Object.fromEntries(CHECK_NAMES.map(name => [name, values.get(name) === "1"])) as SSHChecks;
  const privilegeState = values.get("privilege_state") as SSHPrivilegeState;
  if (!["root", "sudo_noninteractive", "unavailable", "unknown"].includes(privilegeState) ||
      checks.install_privilege !== ["root", "sudo_noninteractive"].includes(privilegeState)) throw new SSHError("invalid_response");
  const privilege: SSHPrivilegeProbe = { state: privilegeState, reason_code: privilegeState === "unknown" ? "privilege_probe_failed" : privilegeState === "unavailable" ? "privilege_unavailable_or_interactive" : "" };
  if (checks.linux !== (values.get("platform") === "linux") || checks.supported_arch !== (values.get("arch") !== "unsupported")) throw new SSHError("invalid_response");
  return { platform: values.get("platform")!, arch: values.get("arch")!, privilege, agent_installation: { state: installation as "present" | "absent" | "unknown" }, checks, ready: Object.values(checks).every(Boolean),
    discovery: optionalAt < 0 ? unavailableSSHDiscovery() : parseDiscovery(lines.slice(optionalAt + 1), observedAt) };
}
