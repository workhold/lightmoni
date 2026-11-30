import { SSHError } from "./machine-ssh.js";

export const SSH_DIAGNOSTIC_TIMEOUT_MS = 20_000;
const LOAD_STATES = ["loaded", "not-found", "masked", "error", "bad-setting", "unknown"] as const;
const ACTIVE_STATES = ["active", "inactive", "failed", "activating", "deactivating", "reloading", "maintenance", "refreshing", "unknown"] as const;

// The command takes no model input. Each probe emits a metric or a fixed state.
export const sshDiagnosticCommand = `LC_ALL=C
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL PATH
printf '%s\\n' 'LMHOST=1'
if [ "$(uname -s 2>/dev/null)" != Linux ]; then
  printf '%s\\n' 'platform=unsupported'
  exit 0
fi
printf '%s\\n' 'platform=linux'
df -Pk / 2>/dev/null | awk '
  NR == 2 && $5 ~ /^[0-9]+%$/ { sub(/%$/, "", $5); used = $5 }
  END { print "disk_root_used_percent=" (used != "" ? used : "unknown") }'
awk '
  $1 == "MemTotal:" && $2 ~ /^[0-9]+$/ { total = $2 }
  $1 == "MemAvailable:" && $2 ~ /^[0-9]+$/ { available = $2 }
  END {
    if (total > 0 && available != "" && available <= total)
      printf "memory_available_percent=%d\\n", 100 * available / total
    else print "memory_available_percent=unknown"
  }' /proc/meminfo 2>/dev/null || printf '%s\\n' 'memory_available_percent=unknown'
awk '
  NR == 1 && $1 ~ /^[0-9]+([.][0-9]+)?$/ { load = $1 }
  END { print "load_1m=" (load != "" ? load : "unknown") }
' /proc/loadavg 2>/dev/null || printf '%s\\n' 'load_1m=unknown'
unit_states() {
  systemctl show --no-pager --property=LoadState --property=ActiveState "$2" 2>/dev/null |
    awk -F= -v unit="$1" '
      NF == 2 && $1 == "LoadState" && $2 ~ /^(${LOAD_STATES.join("|")})$/ { load = $2 }
      NF == 2 && $1 == "ActiveState" && $2 ~ /^(${ACTIVE_STATES.join("|")})$/ { active = $2 }
      END {
        print unit "_load=" (load != "" ? load : "unknown")
        print unit "_active=" (active != "" ? active : "unknown")
      }'
}
unit_states agent lightmoni-agent.service
unit_states agent_helper lightmoni-agent-helper.service
unit_states docker docker.service`;

export function parseSSHDiagnostic(stdout: string) {
  const invalid = () => { throw new SSHError("invalid_response"); };
  if (Buffer.byteLength(stdout) > 1024) return invalid();
  const lines = stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.shift() !== "LMHOST=1") return invalid();
  if (lines.length === 1 && lines[0] === "platform=unsupported") return { platform: "unsupported" as const };
  if (lines.length !== 10 || lines.shift() !== "platform=linux") return invalid();

  const take = (name: string) => {
    const prefix = name + "=", line = lines.shift();
    if (!line?.startsWith(prefix)) return invalid();
    return line.slice(prefix.length);
  };
  const metric = (name: string, pattern: RegExp, max: number): number | null => {
    const value = take(name);
    if (value === "unknown") return null;
    if (!pattern.test(value) || Number(value) > max) return invalid();
    return Number(value);
  };
  const states = <T extends string>(name: string, allowed: readonly T[]) => {
    const value = take(name);
    const state = allowed.find(candidate => candidate === value);
    return state ?? invalid();
  };
  const unit = (name: string) => ({
    load_state: states(name + "_load", LOAD_STATES),
    active_state: states(name + "_active", ACTIVE_STATES),
  });
  return {
    platform: "linux" as const,
    disk_root_used_percent: metric("disk_root_used_percent", /^\d{1,5}$/, 10_000),
    memory_available_percent: metric("memory_available_percent", /^\d{1,3}$/, 100),
    load_1m: metric("load_1m", /^\d{1,7}(\.\d{1,4})?$/, 1_000_000),
    services: { agent: unit("agent"), agent_helper: unit("agent_helper"), docker: unit("docker") },
  };
}
