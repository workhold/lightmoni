import { randomUUID } from "node:crypto";

export type BusyLaneEntry = { holder: string; since: number; revision: string };
export type BusyLane = Map<string, BusyLaneEntry>;

export const holdBusy = (lane: BusyLane, machineID: string, holder: string, at: number) => {
  const entry = { holder, since: at, revision: randomUUID() };
  lane.set(machineID, entry);
  return entry;
};

const labels: Record<string, string> = {
  terminal: "终端",
  "file-session": "文件会话",
  "ssh-check": "SSH 检查",
  "ssh-diagnostics": "SSH 诊断",
  "ssh-command": "SSH 命令",
  installation: "安装检查",
  deployment: "部署",
  "agent-update": "Agent 维护",
  "agent-runtime": "Agent 运行时",
  uninstallation: "卸载",
  docker: "Docker 安装",
  "state-recovery": "状态恢复",
  "installation-recovery": "安装核对",
};

export const busyLaneLabel = (holder: string) => labels[holder] ?? holder;
