import { test } from "node:test";
import assert from "node:assert/strict";
import { agentUpdateTools, type AgentUpdateAssistantStore } from "../src/assistant/agent-updates.js";

test("AI update tools only draft a pinned review and query receipts; no execution surface", async () => {
  const calls: any[] = [], sha = "a".repeat(64), signal = new AbortController().signal;
  const store: AgentUpdateAssistantStore = {
    listReleases: () => [{ version: "0.1.0", sha256: sha }],
    assistantPlan: async (...args) => { calls.push(args); return { id: "u1", status: "awaiting_approval", review_url: "/machines?machine=m1&update=u1" }; },
    assistantGet: () => ({ id: "u1", status: "unknown" }),
  };
  const tools = agentUpdateTools(store), admin = { id: "alice", role: "admin" };
  assert.deepEqual(tools.map(t => [t.name, t.effect]), [["list_agent_releases", "read"], ["propose_agent_update", "draft"], ["get_agent_update", "read"]]);
  assert.equal((await tools[0].execute({}, signal, admin)).releases[0].sha256, sha);
  assert.match(tools[1].description, /Before every update batch/);
  assert.match(tools[1].description, /existing maintenance or host-task conflicts are not retryable/);
  const proposal = await tools[1].execute({ machine_id: "m1", action: "upgrade", target_sha256: sha }, signal, admin);
  assert.equal(proposal.status, "awaiting_approval");
  assert.deepEqual(calls[0], ["m1", { action: "upgrade", target_sha256: sha }, "alice", signal]);
  await tools[1].execute({ machine_id: "m1", action: "rollback", credential_id: "c1" }, signal, admin);
  assert.deepEqual(calls[1][1], { action: "rollback", credential_id: "c1" });
  assert.equal((await tools[2].execute({ machine_id: "m1", update_id: "u1" }, signal, admin)).status, "unknown");
});

test("AI update tools reject members, command injection fields, and unpinned releases before invoking store", async () => {
  let invoked = 0;
  const store: AgentUpdateAssistantStore = { listReleases: () => { invoked++; return []; }, assistantPlan: async () => { invoked++; return {}; }, assistantGet: () => { invoked++; return {}; } };
  const tools = agentUpdateTools(store), signal = new AbortController().signal, admin = { id: "alice", role: "admin" };
  for (const tool of tools) await assert.rejects(tool.execute({}, signal, { id: "member", role: "member" }), /administrator required/);
  await assert.rejects(tools[0].execute({ command: "env" }, signal, admin), /invalid input/);
  for (const input of [
    { machine_id: "m1", action: "upgrade" },
    { machine_id: "m1", action: "upgrade", target_sha256: "latest" },
    { machine_id: "m1", action: "rollback", target_sha256: "a".repeat(64) },
    { machine_id: "m1", action: "upgrade", target_sha256: "a".repeat(64), confirm: true },
    { machine_id: "m1", action: "shell", command: "id" },
  ]) await assert.rejects(tools[1].execute(input, signal, admin));
  assert.equal(invoked, 0);
});

test('assistant rollout tools read and prepare records without exposing any approval action', async () => {
  const prepared={id:'rollout-1',status:'awaiting_approval',items:[{machine_id:'m1'}]};
  const store:AgentUpdateAssistantStore={listReleases:()=>[],assistantPlan:async()=>({}),assistantGet:()=>({}),
    assistantPlanRollout:async(ids,actor)=>{assert.deepEqual(ids,['m1']);assert.equal(actor,'admin');return prepared;},
    assistantGetRollout:id=>{assert.equal(id,prepared.id);return prepared;}};
  const tools=agentUpdateTools(store), actor={id:'admin',role:'admin'}, signal=new AbortController().signal;
  const plan=tools.find(tool=>tool.name==='propose_agent_rollout')!;
  const read=tools.find(tool=>tool.name==='get_agent_rollout')!;
  assert.equal(plan.effect,'draft');
  assert.equal(read.effect,'read');
  assert.deepEqual(await plan.execute({machine_ids:['m1']},signal,actor),prepared);
  assert.deepEqual(await read.execute({rollout_id:prepared.id},signal,actor),prepared);
  await assert.rejects(plan.execute({machine_ids:['m1'],confirm:true},signal,actor),/invalid input/);
});

test("explicit grouping accepts only references to the existing Agent upgrade drafts", async () => {
  const refs = [{machine_id:"m1",update_id:"u1"},{machine_id:"m2",update_id:"u2"}];
  let called = false;
  const store: AgentUpdateAssistantStore = {
    listReleases: () => [], assistantPlan: async () => ({}), assistantGet: () => ({}),
    assistantGroupUpgrades: (updates, actor, requireAll) => {
      assert.deepEqual(updates, refs);
      assert.equal(actor,"alice");
      assert.equal(requireAll,true);
      called = true;
      return {id:"batch-1",update_ids:["u1","u2"]};
    },
  };
  const tool=agentUpdateTools(store).find(candidate=>candidate.name==="group_agent_upgrades")!;
  const actor={id:"alice",role:"admin"}, signal=new AbortController().signal;
  assert.equal(tool.effect,"draft");
  await assert.rejects(tool.execute({updates:refs,confirm:true},signal,actor),/invalid input/);
  await assert.rejects(tool.execute({updates:refs},signal,{...actor,role:"member"}),/administrator required/);
  assert.equal(called,false);
  assert.deepEqual(await tool.execute({updates:refs},signal,actor),{id:"batch-1",update_ids:["u1","u2"],status:"awaiting_approval"});
});
