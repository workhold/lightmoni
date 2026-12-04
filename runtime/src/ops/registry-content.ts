import { fail, HTTPError } from '../shared/http.js';
import { operationExecutionCapabilities } from '../server/managed-executor-status.js';
import { requireSystemRegistry } from './system-applications.js';
import { registeredRegistryEndpoint } from './registry-runtime.js';
import { assertRegistryIdle, registryReferences, usageHash } from './registry-usage.js';
import { repositoryName, tagName, type RegistryReference } from '../operations/registry-images.js';
import type { PlatformRun, PlatformStore } from './types.js';
type Row=Record<string,any>;
const catalogFreshMS = 5 * 60_000;
const versionFreshMS = 60_000;
const retryMS = 30_000;
const historyMS = 7 * 24 * 60 * 60_000;
const terminal = new Set(['succeeded','failed','cancelled','expired','unknown']);

export function indexRegistryBrowse(store:PlatformStore) {
  store.deps.db.exec(`CREATE INDEX IF NOT EXISTS ops_registry_inspection_history
    ON ops_platform_runs(resource_id,resource_revision,agent_id,created_at DESC)
    WHERE action='registry.inspect';
    CREATE INDEX IF NOT EXISTS ops_registry_cleanup_history
    ON ops_platform_runs(created_at DESC,resource_id)
    WHERE action='registry.cleanup'`);
}

function target(store:PlatformStore,cid:string) {
  const app=requireSystemRegistry(store),d=app.spec.deployments.find((d:Row)=>d.cluster_id===cid);
  if(!d)fail(400,'registry_deployment_required');
  const machine=store.deps.db.get<Row>('SELECT id,agent_id FROM managed_machines WHERE id=?',d.machine_ids[0]);
  const endpoint=registeredRegistryEndpoint(store,cid);
  if(!machine?.agent_id||!endpoint)fail(409,'registry_deployment_not_started');
  const url=new URL(endpoint),aliases=new Set([url.host.toLowerCase()]);
  if(!url.port)aliases.add(url.hostname.toLowerCase()+':80');
  if(['127.0.0.1','[::1]'].includes(url.hostname))for(const host of ['localhost','127.0.0.1','[::1]'])aliases.add(host+':'+(url.port||'80'));
  const cfg=store.deps.db.get<Row>('SELECT * FROM ops_private_registry_settings WHERE id=1');
  if(cfg?.website_id){const site=store.get(cfg.website_id,'website');for(const b of site.spec.bindings??[])for(const domain of b.domains??[]){aliases.add(domain.toLowerCase());aliases.add(domain.toLowerCase()+':443');}}
  return {app,machine,endpoint,aliases:[...aliases].sort()};
}
function validateQuery(b:Row) {
  if (b.repository!==undefined&&!repositoryName(b.repository) || b.after!==undefined&&(!b.repository||!tagName(b.after)))
    fail(400,'invalid_registry_query');
}

function readConfig(store:PlatformStore,b:Row,current:ReturnType<typeof target>,cleanup=false) {
  const {machine,endpoint,aliases}=current;
  let references:RegistryReference[]=[];
  let usage_complete=true;
  if (cleanup || b.repository) {
    try{references=registryReferences(store,aliases);}catch(e){
      if(cleanup||!(e instanceof HTTPError)||e.message!=='registry_usage_unresolved')throw e;
      references=registryReferences(store,aliases,false);usage_complete=false;
    }
    if(!cleanup)references=references.filter(ref=>ref.repository===b.repository);
  }
  return {
    task:cleanup?'registry.cleanup':'registry.inspect',cluster_id:b.cluster_id,machine_id:machine.id,
    endpoint,aliases,references,usage_complete,usage_hash:usageHash(references),
    ...(!cleanup&&b.repository?{repository:b.repository,...(b.after?{after:b.after}:{})}:{}),
  };
}

export function queueRegistryContent(store:PlatformStore,b:Row,actor:string,cleanup=false) {
  return store.deps.db.transaction(()=>{
    const current=target(store,b.cluster_id),{app,machine}=current;
    if(cleanup){
      if(b.confirmed!==true)fail(400,'platform_confirmation_required');
      if(b.revision!==app.revision)fail(409,'platform_revision_conflict');
    }
    assertRegistryIdle(store.deps.db);
    if(!operationExecutionCapabilities(store.deps,machine.agent_id).includes('operations.platform.registry.v1'))fail(409,'registry_executor_upgrade_required');
    if(!cleanup)validateQuery(b);
    return store.queue(app,machine.agent_id,cleanup?'registry.cleanup':'registry.inspect',readConfig(store,b,current,cleanup),actor);
  });
}

interface BrowseSnapshot {
  result: PlatformRun['result'];
  observed_at: string;
  stale: boolean;
}

function recentRegistryReads(store:PlatformStore,b:Row,current:ReturnType<typeof target>) {
  const {db,now,decrypt}=store.deps;
  const {app,machine}=current;
  const config=readConfig(store,b,current);
  const at=now().getTime();
  const cleanup=db.get<{created_at:string}>(`SELECT created_at FROM ops_platform_runs
    WHERE resource_id=? AND action='registry.cleanup' ORDER BY created_at DESC,rowid DESC LIMIT 1`,app.id);
  const after=[new Date(at-historyMS).toISOString(),cleanup?.created_at??''].sort().at(-1)!;
  const rows=db.all<Row>(`SELECT id,job_id,state,updated_at,payload_cipher FROM ops_platform_runs
    WHERE action='registry.inspect' AND resource_id=? AND resource_revision=? AND agent_id=? AND created_at>?
    ORDER BY created_at DESC,rowid DESC LIMIT 100`,app.id,app.revision,machine.agent_id,after);
  const matching=rows.filter(row=>{
    const saved=JSON.parse(decrypt(row.payload_cipher)).resource.config;
    if(saved.cluster_id!==config.cluster_id||saved.machine_id!==config.machine_id||saved.endpoint!==config.endpoint
      ||saved.repository!==b.repository||saved.after!==b.after||JSON.stringify(saved.aliases)!==JSON.stringify(config.aliases))return false;
    return !b.repository||(saved.usage_complete!==false)===config.usage_complete
      && usageHash(saved.references.filter((ref:Row)=>ref.repository===b.repository))===config.usage_hash;
  });
  const signed=db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='privileged_jobs'");
  const success=signed&&matching.find(row=>row.state==='succeeded'&&db.get(
    "SELECT id FROM privileged_jobs WHERE id=? AND agent_id=? AND state='succeeded'",row.job_id,machine.agent_id));
  const latest=matching[0];
  const snapshot:BrowseSnapshot|null=success?{
    result:store.action(success.id).result,
    observed_at:success.updated_at,
    stale:at-Date.parse(success.updated_at)>=(b.repository?versionFreshMS:catalogFreshMS)||latest.id!==success.id,
  }:null;
  const active=matching.find(row=>!terminal.has(row.state));
  return {snapshot,active,latest,at,config};
}

export function registryCatalogSnapshot(store:PlatformStore,clusterID:string) {
  try {
    return recentRegistryReads(store,{cluster_id:clusterID},target(store,clusterID)).snapshot;
  }catch(e){
    if(!(e instanceof HTTPError))throw e;
    return null;
  }
}

export function browseRegistryContent(store:PlatformStore,b:Row,actor:string) {
  validateQuery(b);
  if(b.refresh!==undefined&&typeof b.refresh!=='boolean')fail(400,'invalid_registry_query');
  const {db}=store.deps;
  return db.transaction(()=>{
    assertRegistryIdle(db);
    const current=target(store,b.cluster_id),{app,machine}=current;
    const {snapshot,active,latest,at,config}=recentRegistryReads(store,b,current);
    if(active)return {snapshot,run:store.action(active.id),error:''};
    if(snapshot&&!snapshot.stale&&!b.refresh)return {snapshot,run:null,error:''};
    if(latest&&latest.state!=='succeeded'&&at-Date.parse(latest.updated_at)<retryMS&&!b.refresh)
      return {snapshot,run:null,error:store.action(latest.id).result.code??latest.state};
    try{
      if(!operationExecutionCapabilities(store.deps,machine.agent_id).includes('operations.platform.registry.v1'))
        fail(409,'registry_executor_upgrade_required');
      return {snapshot,run:store.queue(app,machine.agent_id,'registry.inspect',config,actor),error:''};
    }catch(e){
      if(!(e instanceof HTTPError))throw e;
      return {snapshot,run:null,error:e.message};
    }
  });
}

export function validateRegistryPayload(store:PlatformStore,c:Row,agentID:string,resourceID:string) {
  if(!['registry.inspect','registry.cleanup'].includes(c.task))return;
  const {app,machine,endpoint,aliases}=target(store,c.cluster_id);
  if(resourceID!==app.id||c.machine_id!==machine.id||agentID!==machine.agent_id||endpoint!==c.endpoint||JSON.stringify(aliases)!==JSON.stringify(c.aliases)||!operationExecutionCapabilities(store.deps,agentID).includes('operations.platform.registry.v1'))fail(403,'registry_target_changed');
  if(c.task==='registry.cleanup'){
    if(c.usage_hash!==usageHash(c.references))fail(403,'registry_usage_changed');
    const snapshot=new Set(c.references.map((r:Row)=>JSON.stringify(r)));
    if(registryReferences(store,aliases).some(r=>!snapshot.has(JSON.stringify(r))))fail(403,'registry_usage_changed');
    if(!store.deps.db.get("SELECT id FROM ops_platform_runs WHERE resource_id=? AND action='registry.cleanup' AND state NOT IN ('succeeded','failed','cancelled','expired')",app.id))fail(403,'registry_cleanup_fence_required');
  }
}
