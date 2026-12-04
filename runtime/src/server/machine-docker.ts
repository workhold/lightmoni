import {blockingAgentJobSQL} from './agent-job-fence.js';
import { id } from '../shared/crypto.js';
import { fail, HTTPError } from '../shared/http.js';
import type { Context, Dependencies, Handler } from '../shared/types.js';
import type { MachineSummary, SSHMachineTarget } from './managed-machines.js';
import { SSHError, assertSSHAccount, sshAccountSnapshot, sshCredentialRevision, type SSHRunner } from './machine-ssh.js';
import { dockerInstallScript } from './docker-install-script.js';
import { assertNoDockerInstallation } from './machine-docker-guard.js';
import { hasActiveTaskRuns } from './agent-hosts.js';
import { assertNoPendingAgentUpdate } from './machine-agent-updates-guard.js';
import { assertNoPendingMachineInstallation } from './machine-installations-guard.js';
import { assertNoPrivilegedExecution } from './privileged-execution-guard.js';
import { holdBusy, type BusyLane } from './machine-busy-lane.js';
interface Access {
 get(id:string):MachineSummary; revision(machine:MachineSummary):string; idle(id:string):void; busy:BusyLane;
 credential(id:string,credentialID?:string):{machine:SSHMachineTarget;credential:any};
 authentication(id:string,credential:any):{privateKey:string;password?:string};
 markCredentialUsed(id:string):void;runner:SSHRunner;safe(fn:Handler):Handler;
}
const quote=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'";
const privileged=(s:string,start=false)=>`if test "$(id -u)" = 0; then /bin/sh -c ${quote(s)}; elif sudo -n true >/dev/null 2>&1; then sudo -n /bin/sh -c ${quote(s)}; else printf '%s' '{"state":"${start?'failed':'unknown'}","phase":"${start?'checking_system':'unknown'}","code":"docker_install_privilege_required"}'; fi`;
export const DOCKER_INSTALL_CODES=['','docker_install_failed','docker_install_interrupted','docker_install_privilege_required','docker_install_unsupported','docker_install_busy','docker_install_package_conflict','docker_install_package_failed','docker_install_service_failed','docker_install_verification_failed','docker_install_result_unavailable','docker_install_not_started','docker_install_status_missing','docker_install_evidence_untrusted','docker_install_target_changed','host_key_mismatch','ssh_failed','timed_out','cancelled'];
const phases=['checking_system','installing_packages','starting_docker','verifying_docker','verified','connecting','unknown'];
export function parseDockerInstallStatus(output:string) {
 let v:any;try{if(Buffer.byteLength(output)>2048)throw Error();v=JSON.parse(output);}catch{throw Error('docker_install_result_unavailable');}
 if(!['running','succeeded','failed','unknown'].includes(v?.state)||!phases.includes(v.phase)||!DOCKER_INSTALL_CODES.includes(v.code)||v.state==='succeeded'&&(v.phase!=='verified'||v.code!==''))throw Error('docker_install_result_unavailable');
 return {state:String(v.state),phase:String(v.phase),code:String(v.code)};
}
function remote(operationID:string,start:boolean) {
 if(!/^[a-f0-9]{32}$/.test(operationID))throw Error('invalid_docker_installation');
 const directory='/var/lib/lightmoni-docker-installations',path=directory+'/'+operationID,unit='lightmoni-docker-'+operationID;
 // Root-only directories cannot be redirected through an Agent-writable path.
 const safe=`set -eu\numask 077\n${start?`[ ! -L ${directory} ]\nif [ ! -e ${directory} ]; then mkdir -m 0700 ${directory}; fi\n[ "$(stat -c '%u:%a' ${directory})" = '0:700' ]\n[ -d ${directory} ]\n`:""}`;
 if(!start)return privileged(safe+`if [ -L ${directory} ]; then printf '%s' '{"state":"failed","phase":"unknown","code":"docker_install_evidence_untrusted"}'; exit 0; fi
if [ ! -e ${directory} ] || [ ! -d ${directory} ]; then printf '%s' '{"state":"failed","phase":"unknown","code":"docker_install_not_started"}'; exit 0; fi
if [ "$(stat -c '%u:%a' ${directory})" != '0:700' ]; then printf '%s' '{"state":"failed","phase":"unknown","code":"docker_install_evidence_untrusted"}'; exit 0; fi
if [ -L ${path} ]; then printf '%s' '{"state":"failed","phase":"unknown","code":"docker_install_evidence_untrusted"}'; exit 0; fi
if [ ! -e ${path} ] || [ ! -d ${path} ]; then printf '%s' '{"state":"failed","phase":"unknown","code":"docker_install_not_started"}'; exit 0; fi
if [ "$(stat -c '%u:%a' ${path})" != '0:700' ]; then printf '%s' '{"state":"failed","phase":"unknown","code":"docker_install_evidence_untrusted"}'; exit 0; fi
if [ ! -f ${path}/status.json ]; then printf '%s' '{"state":"failed","phase":"unknown","code":"docker_install_status_missing"}'; else cat ${path}/status.json; fi`);
 return privileged(safe+`[ ! -e ${path} ] && [ ! -L ${path} ]\nmkdir -m 0700 ${path}\nprintf '%s' ${quote(Buffer.from(dockerInstallScript).toString('base64'))} | base64 -d > ${path}/install.sh\nprintf '%s' '{"state":"running","phase":"checking_system","code":""}' > ${path}/status.json\nsystemd-run --quiet --unit=${unit} --property=Type=exec --property=RuntimeMaxSec=900 /bin/sh ${path}/install.sh ${path}\ncat ${path}/status.json`,true);
}
export const dockerInstallCommand=(id:string)=>remote(id,true);
export const dockerInstallStatusCommand=(id:string)=>remote(id,false);
export function registerMachineDocker(deps:Dependencies,access:Access) {
 const {db,router}=deps,now=()=>deps.now().toISOString(),workers=new Map<string,Promise<void>>(),controller=new AbortController();
 db.exec(`CREATE TABLE IF NOT EXISTS machine_docker_installations(
 id TEXT PRIMARY KEY,machine_id TEXT NOT NULL REFERENCES managed_machines(id) ON DELETE CASCADE,agent_id TEXT NOT NULL,
 request_id TEXT NOT NULL,credential_id TEXT NOT NULL,state TEXT NOT NULL,phase TEXT NOT NULL,code TEXT NOT NULL,
 created_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,ssh_account_json TEXT NOT NULL,credential_revision TEXT NOT NULL,target_revision TEXT NOT NULL,verification_json TEXT NOT NULL DEFAULT '{}',
 UNIQUE(machine_id,request_id));
 CREATE UNIQUE INDEX IF NOT EXISTS machine_docker_install_lane ON machine_docker_installations(machine_id) WHERE state IN ('running','unknown');`);
 db.run("UPDATE machine_docker_installations SET state='unknown',phase='unknown',code='docker_install_result_unavailable' WHERE state='running'");
 // A replacement Agent invalidates the exact execution identity approved by the
 // old installation. Close its fence as failed; never replay it on a new Agent.
 if(db.get("SELECT 1 FROM pragma_table_info('managed_machines') WHERE name='agent_id'")) {
  for(const stale of db.all<any>(`SELECT i.id FROM machine_docker_installations i JOIN managed_machines m ON m.id=i.machine_id WHERE i.state IN ('running','unknown') AND i.agent_id<>'' AND m.agent_id<>i.agent_id`))
   db.run("UPDATE machine_docker_installations SET state='failed',phase='unknown',code='docker_install_target_changed',updated_at=? WHERE id=?",now(),stale.id);
 }
 const view=(r:any)=>r?{id:r.id,machine_id:r.machine_id,ssh_account:JSON.parse(r.ssh_account_json),credential_id:r.credential_id,verification:JSON.parse(r.verification_json),state:r.state,phase:r.phase,code:r.code,created_by:r.created_by,created_at:r.created_at,updated_at:r.updated_at}:undefined;
 const human=(ctx:Context)=>{
  deps.auth.requireAdmin(ctx);
  const current=deps.auth.user(ctx.req);
  if(ctx.req.headers.authorization||!ctx.req.headers.cookie?.split(';').some(part=>part.trim().startsWith('lm_session='))||current?.id!==ctx.user.id||current.role!=='admin'||!db.get("SELECT id FROM users WHERE id=? AND role='admin' AND active=1",ctx.user.id))fail(403,'human_admin_session_required');
 };
 const row=(mid:string,op:string)=>{const r=db.get<any>('SELECT * FROM machine_docker_installations WHERE machine_id=? AND id=?',mid,op);if(!r)fail(404,'docker_installation_not_found');return r;};
 const update=(op:string,v:{state:string;phase:string;code:string})=>db.run('UPDATE machine_docker_installations SET state=?,phase=?,code=?,updated_at=? WHERE id=?',v.state,v.phase,v.code,now(),op);
 const targetChanged=(error:unknown)=>error instanceof HTTPError&&error.message==='docker_install_target_changed';
 const failureFor=(error:unknown)=>targetChanged(error)?{state:'failed',phase:'unknown',code:'docker_install_target_changed'}:{state:'unknown',phase:'unknown',code:error instanceof SSHError?error.code:'docker_install_result_unavailable'};
 const read=async(r:any,start=false,verificationCredentialID?:string)=>{
   const {machine,credential}=access.credential(r.machine_id,verificationCredentialID??r.credential_id);
   if(!verificationCredentialID){assertSSHAccount(machine,JSON.parse(r.ssh_account_json));if(sshCredentialRevision(credential)!==r.credential_revision)fail(409,"ssh_credential_changed");}
   const selectedAccount=sshAccountSnapshot(machine),selectedRevision=sshCredentialRevision(credential);
   if(access.revision(machine)!==r.target_revision||machine.agent_id!==r.agent_id)fail(409,'docker_install_target_changed');
   const output=await access.runner({machine,credentialID:credential.id,...access.authentication(machine.id,credential),command:remote(r.id,start),signal:controller.signal,port:machine.port,timeoutMs:60000});
   access.markCredentialUsed(credential.id);const live=access.credential(r.machine_id,credential.id);assertSSHAccount(live.machine,selectedAccount);if(sshCredentialRevision(live.credential)!==selectedRevision||access.revision(live.machine)!==r.target_revision)fail(409,"ssh_credential_changed");if(verificationCredentialID)db.run("UPDATE machine_docker_installations SET verification_json=? WHERE id=?",JSON.stringify({approved_ssh_account:JSON.parse(r.ssh_account_json),verification_ssh_account:selectedAccount,verification_credential_id:credential.id,verification_credential_revision:selectedRevision,verified_at:now()}),r.id);const status=parseDockerInstallStatus(output.stdout);update(r.id,status);return status;
 };
 const launch=(r:any,start=true)=>{
  holdBusy(access.busy, r.machine_id, "docker", deps.now().getTime());
  const work=(async()=>{try{
    let result=await read(r,start);
    for(let i=0;i<185&&result.state==='running';i++){
      await new Promise<void>(resolve=>{const timer=setTimeout(done,5000);function done(){clearTimeout(timer);controller.signal.removeEventListener('abort',done);resolve();}controller.signal.addEventListener('abort',done,{once:true});if(controller.signal.aborted)done();});
      controller.signal.throwIfAborted();result=await read(r);
    }
    if(result.state==='running')throw Error('docker_install_result_unavailable');
  }catch(error){update(r.id,failureFor(error));}
  finally{access.busy.delete(r.machine_id);workers.delete(r.id);}})();workers.set(r.id,work);
 };
 const latest = (machineID: string) => view(db.get<any>(
  "SELECT * FROM machine_docker_installations WHERE machine_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1", machineID,
 ));
 const get = (machineID: string, operationID: string) => view(row(machineID, operationID))!;
 const dispatch = (machineID: string, actorID: string, requestID: string, credentialID?: string) => {
  const result=db.transaction(()=>{
   if (!db.get("SELECT id FROM users WHERE id=? AND role='admin' AND active=1", actorID)) fail(403, 'human_admin_session_required');
   const machine=access.get(machineID),old=db.get<any>('SELECT * FROM machine_docker_installations WHERE machine_id=? AND request_id=?',machine.id,requestID);
   if(old){if(credentialID&&credentialID!==old.credential_id)fail(409,'docker_install_request_conflict');return {record:old,created:false};}
   access.idle(machine.id);assertNoDockerInstallation(db,machine.id,machine.agent_id);
   assertNoPrivilegedExecution(db,machine.id,machine.agent_id);
   assertNoPendingAgentUpdate(db,machine.agent_id,machine.id);assertNoPendingMachineInstallation(db,machine.id,machine.agent_id);
   if(!machine.capabilities.update_agent.available&&machine.capabilities.update_agent.reason!=='agent_not_linked')fail(409,'docker_install_host_unavailable');
   if(hasActiveTaskRuns(db,machine.agent_id,machine.id))fail(409,'docker_install_host_busy');
   if(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_jobs'")&&machine.agent_id&&db.get(`SELECT id FROM agent_jobs WHERE agent_id=? AND ${blockingAgentJobSQL(db)} LIMIT 1`,machine.agent_id))fail(409,'docker_install_host_busy');
   const selected=access.credential(machine.id,credentialID),{credential}=selected,op=id();
   db.run('INSERT INTO machine_docker_installations(id,machine_id,agent_id,request_id,credential_id,state,phase,code,created_by,created_at,updated_at,ssh_account_json,credential_revision,target_revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',op,machine.id,machine.agent_id,requestID,credential.id,'running','connecting','',actorID,now(),now(),JSON.stringify(sshAccountSnapshot(selected.machine)),sshCredentialRevision(credential),access.revision(machine));
   return {record:row(machine.id,op),created:true};
  });
  if(result.created)launch(result.record);
  return { installation: view(result.record)!, created: result.created };
 };
 const verify = async (machineID: string, operationID: string, credentialID?: string) => {
  const r = row(machineID, operationID);
  if (workers.has(r.id)) return view(r)!;
  access.credential(r.machine_id, credentialID ?? r.credential_id);
  if(access.busy.has(r.machine_id))fail(409,'docker_install_host_busy');holdBusy(access.busy,r.machine_id,"docker",deps.now().getTime());
  try {
   const machine = access.get(r.machine_id);
   if (machine.agent_id !== r.agent_id || access.revision(machine) !== r.target_revision)
    update(r.id, { state: 'failed', phase: 'unknown', code: 'docker_install_target_changed' });
   else await read(r, false, credentialID);
  } catch (error) {
   update(r.id, failureFor(error));
  } finally {
   access.busy.delete(r.machine_id);
  }
  return get(machineID, operationID);
 };
 const path='/api/v1/machines/:id';
 router.get(path+'/docker-environment',access.safe(ctx=>{
  deps.auth.requireAdmin(ctx);const machine=access.get(ctx.params.id);ctx.json({machine,installation:latest(machine.id)});
 }));
 router.post(path+'/docker-installations',access.safe(async ctx=>{
  human(ctx);const body=await ctx.body<any>();
  if(!body||Array.isArray(body)||Object.keys(body).some(k=>!['confirmed','request_id','credential_id'].includes(k))||body.confirmed!==true||typeof body.request_id!=='string'||!/^[a-zA-Z0-9-]{16,64}$/.test(body.request_id)||body.credential_id!==undefined&&typeof body.credential_id!=='string')fail(400,'invalid_docker_installation');
  human(ctx);
  const result=dispatch(ctx.params.id,ctx.user.id,body.request_id,body.credential_id);
  ctx.json(result.installation,result.created?202:200);
 }));
 router.post(path+'/docker-installations/:operationID/verify',access.safe(async ctx=>{
  deps.auth.requireAdmin(ctx);
  const body=await ctx.body<any>();if(!body||Array.isArray(body)||Object.keys(body).some(k=>k!=='credential_id')||body.credential_id!==undefined&&typeof body.credential_id!=='string')fail(400,'invalid_docker_verification');
  ctx.json(await verify(ctx.params.id,ctx.params.operationID,body.credential_id));
 }));
 return { latest, get, dispatch, verify, async close(){controller.abort();await Promise.allSettled([...workers.values()]);} };
}
