import {fixturePrivateKey} from "./helpers/ssh-key.js";
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {DB} from '../src/shared/sqlite.js';
import {Router,fail} from '../src/shared/http.js';
import {cipher} from '../src/shared/crypto.js';
import {parseJSON} from '../src/shared/json.js';
import {registerManagedMachines, type ManagedMachinesOptions, type SSHRunner} from '../src/server/managed-machines.js';
import {monitoringTools} from '../src/assistant/tools.js';
import {SSHError} from '../src/server/machine-ssh.js';
import {NodeStore,normalizeTask} from '../src/server/nodes-model.js';
import type {Dependencies} from '../src/shared/types.js';

const checkOutput='LMSSH=1\nplatform=linux\narch=amd64\nlinux=1\nsupported_arch=1\ncurl=1\ntar=1\ngzip=1\nsha256sum=1\nsystemd=1\nprivilege_state=root\ninstall_privilege=1\nplatform_https=1\nagent_installation=absent\n';
const master=Buffer.alloc(32,9), now=new Date('2026-10-19T00:00:00.000Z');
async function fixture(t:any,overrides:Partial<Dependencies>={},sshRunnerOverride?:SSHRunner,humanAdminSession=false,machineOptions:Partial<ManagedMachinesOptions>={}){
 const db=new DB(':memory:'), router=new Router(), encryption=cipher(master), user={id:'admin',name:'Admin',role:'admin'};
 if(humanAdminSession){db.exec("CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT NOT NULL,active INTEGER NOT NULL)");db.run("INSERT INTO users VALUES('admin','admin',1)");}
 // managed-machines joins the node registry to derive the linked Agent status.
 // Keep this fixture self-contained instead of relying on the full app
 // bootstrap, which registers the nodes module before managed machines.
 db.exec("CREATE TABLE agents(id TEXT PRIMARY KEY,last_seen TEXT NOT NULL DEFAULT '',heartbeat TEXT NOT NULL DEFAULT '{}')");
 let issued:any;
 const agentCredentials={
  has:()=>true,
  authenticate:()=>({credential_id:'c',agent_id:'a',audience:'control',scope:'agent.control',expires_at:'',last_used_at:''}),
  canDownloadWithEnrollmentToken:()=>true,
  issueEnrollment:(input:any)=>{issued={...input,enrollment_id:'enroll-1',token_display_once:'lm_enroll_secret',token_expires_at:new Date(now.getTime()+900000).toISOString(),install_command_hint:''};if(input.deployment_id)db.run("UPDATE machine_deployments SET enrollment_id='enroll-1',execution_stage='enrollment_issued' WHERE id=? AND status='running' AND execution_stage='enrollment_issuing' AND resolved_at=''",input.deployment_id);return issued;},
  enrollmentStatus:()=>({status:'active',agent_id:'agent-1',used_at:now.toISOString()}),
  cancelEnrollment:(enrollmentID:string)=>{issued.cancelled=enrollmentID},
 } as any;
 let sshInput:any;
 const sshRunner:SSHRunner=async(input)=>{sshInput=input;return {stdout:input.enrollmentToken?`ok ${input.enrollmentToken} ${input.privateKey}`:checkOutput,stderr:`warning ${input.privateKey}`,stages:['checking_host_key','remote_command_completed']}};
 const deps={db,router,...encryption,now:()=>now,auth:{master,user:()=>user,requireAdmin:(ctx:any)=>{if(ctx.user.role!=='admin')fail(403,'administrator required')},validateKey:()=>{throw Error('unused')}},externalURL:'https://monitor.example.com',logger:{info(){},warn(){},error(){}},cat:{list:async()=>[]},query:async()=>({request_id:'',results:[]}),referencedTables:async()=>[],ch:{exec:async()=>{},query:async()=>({meta:[],data:[],rows:0}),insert:async()=>{}},reader:{exec:async()=>{},query:async()=>({meta:[],data:[],rows:0}),insert:async()=>{}},...overrides} as unknown as Dependencies;
 router.auth=deps.auth;
 const machines=registerManagedMachines(deps,{agentCredentials,sshRunner:sshRunnerOverride??sshRunner,installationReadinessTimeoutMs:0,...machineOptions});
 const server=createServer(async(req,res)=>{if(!(await router.handle(req,res))){res.writeHead(404);res.end()}});server.listen(0,'127.0.0.1');await once(server,'listening');const url=`http://127.0.0.1:${(server.address() as any).port}`;
 t.after(()=>{machines.close?.();server.close();db.close()});
 const rawRequest=async(path:string,method='GET',body?:any,signal?:AbortSignal)=>{const response=await fetch(url+'/api/v1'+path,{method,signal,headers:{...(humanAdminSession?{cookie:'lm_session=fixture'}:{}),...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});const raw=await response.text();return {status:response.status,raw,data:raw?parseJSON(raw):undefined};};
 // Legacy-pin scenarios are seeded directly into the isolated database; the
 // production API deliberately rejects all client-supplied host identity.
 const request=async(path:string,method='GET',body?:any)=>{
  const pin=body?.fixture_host_pin;const input=body&&Object.hasOwn(body,'fixture_host_pin')?Object.fromEntries(Object.entries(body).filter(([key])=>key!=='fixture_host_pin')):body;
  const result=await rawRequest(path,method,input);
  if(path==='/machines'&&method==='POST'&&result.status===201){const account=await rawRequest('/machines/'+result.data.id+'/accounts','POST',{username:'deploy',make_default:true});assert.equal(account.status,201,account.raw);result.data=machines.get(result.data.id);}
  if(pin!==undefined&&result.status<300){const mid=method==='POST'?result.data.id:path.split('/')[2];db.run("UPDATE managed_machines SET host_key_fingerprint=?,host_key_public_key='',host_key_observed_at='' WHERE id=?",pin,mid);result.data=machines.get(mid);result.raw=JSON.stringify(result.data)}
  return result;
 };
 return {db,request,rawRequest,machines,user,deps,agentCredentials,accountID:(mid:string)=>machines.get(mid).default_account_id,get issued(){return issued},get sshInput(){return sshInput}};
}

test('managed machines validate host input and never return credential secrets',async t=>{
 const f=await fixture(t);
 assert.equal((await f.request('/machines','POST',{name:'bad',address:'http://evil'})).status,400);
 const created=await f.request('/machines','POST',{name:'prod-1',address:'10.0.0.12',port:22,connection_method:'direct_ssh',fixture_host_pin:'SHA256:abcdefghijklmnop'});
 assert.equal(created.status,201,created.raw);const machine=created.data;
 const key=fixturePrivateKey();
 const credential=await f.request(`/machines/${machine.id}/accounts/${f.accountID(machine.id)}/credentials`,'POST',{method:'ssh_key',secret:key,retention:'temporary'});
 assert.equal(credential.status,201,credential.raw);assert.ok(!credential.raw.includes('PRIVATE KEY'));assert.ok(credential.data.secret_fingerprint);assert.equal(credential.data.retention,'temporary');
 const detail=await f.request(`/machines/${machine.id}`);assert.equal(detail.status,200);assert.ok(!detail.raw.includes('PRIVATE KEY'));assert.equal(detail.data.credentials.length,1);
 const assistant=f.machines.assistantGet(machine.id);assert.ok(!('host_key_fingerprint' in assistant));assert.ok(!JSON.stringify(assistant).includes('SHA256:'));
});

test('host reads use persisted Agent observations without SSH or duplicate network reads',async t=>{
 let sshCalls=0;
 const f=await fixture(t,{},async()=>{sshCalls++;throw Error('unexpected SSH');});
 const created=await f.request('/machines','POST',{name:'heartbeat-host',address:'192.0.2.10'});
 assert.equal(created.status,201,created.raw);
 const older=new Date(now.getTime()-120_000).toISOString();
 f.db.run('UPDATE managed_machines SET agent_id=?,agent_last_seen=? WHERE id=?','observed-agent',older,created.data.id);
 f.db.run('INSERT INTO agents(id,last_seen,heartbeat) VALUES(?,?,?)','observed-agent',now.toISOString(),'{}');
 const get=f.db.get.bind(f.db);let networkReads=0;
 f.db.get=((sql:string,...args:any[])=>{if(sql.includes('SELECT * FROM machine_network_observations WHERE machine_id=?'))networkReads++;return get(sql,...args)}) as typeof f.db.get;
 const list=await f.request('/machines');
 assert.equal(list.status,200,list.raw);
 assert.equal(list.data.length,1);
 assert.equal(list.data[0].agent_status,'online');
 assert.equal(list.data[0].agent_observed_at,now.toISOString());
 assert.equal(networkReads,1,'the list should reuse its network snapshot for service addresses');
 const detail=await f.request(`/machines/${created.data.id}`);
 assert.equal(detail.status,200,detail.raw);
 assert.equal(detail.data.machine.agent_observed_at,now.toISOString());
 assert.equal(sshCalls,0);
});

test('password credentials can run one fixed SSH check once, then are revoked and cannot deploy',async t=>{
 let sshInput:any;
 const f=await fixture(t,{},async input=>{sshInput=input;return {stdout:checkOutput,stderr:'',stages:['checking_host_key','remote_command_completed']}});
 const created=await f.request('/machines','POST',{name:'prod-2',address:'host.example.com',connection_method:'direct_ssh',fixture_host_pin:'SHA256:abcdefghijklmnop'});const machine=created.data;
 const password=await f.request(`/machines/${machine.id}/accounts/${f.accountID(machine.id)}/credentials`,'POST',{method:'password',secret:'temporary-password',retention:'one_time'});assert.equal(password.status,201);assert.equal(password.data.retention,'one_time');assert.match(password.data.warning,/可随时撤销/);
 const checked=await f.request(`/machines/${machine.id}/ssh-check`,'POST',{credential_id:password.data.credential_id});assert.equal(checked.status,200,checked.raw);assert.equal(checked.data.connected,true);assert.equal(checked.data.ready,true);assert.equal(sshInput.password,'temporary-password');assert.equal(sshInput.privateKey,'');
 const detail=await f.request(`/machines/${machine.id}`);assert.equal(detail.data.credentials[0].revoked_at!==null,true);assert.equal(detail.data.credentials[0].last_used_at!==null,true);
 const reused=await f.request(`/machines/${machine.id}/ssh-check`,'POST',{credential_id:password.data.credential_id});assert.equal(reused.status,409);assert.match(reused.raw,/撤销/);
 const deployment=await f.request(`/machines/${machine.id}/deployments/plan`,'POST',{check_id:checked.data.id,credential_id:password.data.credential_id,version:'0.1.0',arch:'amd64'});assert.equal(deployment.status,409);assert.match(deployment.raw,/撤销|凭据/);
});

test('password credential preserves intentional leading/trailing whitespace during SSH check',async t=>{
 let received='';const f=await fixture(t,{},async input=>{received=input.password??'';return {stdout:checkOutput,stderr:'',stages:[]}});
 const created=await f.request('/machines','POST',{name:'password-space',address:'host.example.com',connection_method:'direct_ssh',fixture_host_pin:'SHA256:abcdefghijklmnop'});
 const original='  password with spaces \t';const password=await f.request(`/machines/${created.data.id}/accounts/${f.accountID(created.data.id)}/credentials`,'POST',{method:'password',secret:original,retention:'one_time'});assert.equal(password.status,201);
 const checked=await f.request(`/machines/${created.data.id}/ssh-check`,'POST',{credential_id:password.data.credential_id});assert.equal(checked.status,200,checked.raw);assert.equal(received,original);
});

test('SSH privilege evidence binds the checked target and credential without confusing the login name with UID',async t=>{
 for(const state of ['root','sudo_noninteractive','unavailable','unknown']){
  const output=checkOutput.replace('privilege_state=root','privilege_state='+state).replace('install_privilege=1','install_privilege='+(['root','sudo_noninteractive'].includes(state)?'1':'0'));
  const f=await fixture(t,{},async()=>({stdout:output,stderr:'',stages:[]})),h=await host(f,'privilege-'+state);
  const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{});assert.equal(checked.status,200,checked.raw);
  const evidence=checked.data.privilege;
  assert.equal(evidence.state,state);assert.equal(checked.data.connected,true);
  assert.equal(checked.data.ready,['root','sudo_noninteractive'].includes(state));
  assert.equal(evidence.checked_at,checked.data.checked_at);assert.equal(evidence.expires_at,checked.data.expires_at);
  for(const field of ['machine_revision','credential_binding_revision','endpoint_fingerprint'])assert.match(evidence[field],/^[a-f0-9]{64}$/);
  assert.equal(evidence.reason_code,state==='unavailable'?'privilege_unavailable_or_interactive':state==='unknown'?'privilege_probe_failed':'');
  const saved=f.db.get<any>('SELECT result_json,target_revision FROM machine_ssh_checks WHERE id=?',checked.data.id)!;
  assert.deepEqual(JSON.parse(saved.result_json).privilege,evidence);assert.equal(evidence.machine_revision,saved.target_revision);
  assert.ok(!JSON.stringify(evidence).includes(h.key));
 }
});

test('registration assigns immutable platform IDs while user names remain editable and need not be unique',async t=>{
 const f=await fixture(t),name="生产主机 'one' $(printf ignored)";
 const created=await f.request('/machines','POST',{name,address:'host.example.com'});assert.equal(created.status,201,created.raw);
 const mid=created.data.id;assert.match(mid,/^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/);assert.equal(created.data.name,name);assert.equal(f.machines.get(mid).name,name);
 assert.equal(Object.hasOwn(created.data,'sdk_environment'),false);assert.equal(Object.hasOwn(f.machines.get(mid),'sdk_environment'),false);
 const sameName=await f.request('/machines','POST',{name,address:'other.example.com'});assert.equal(sameName.status,201,sameName.raw);assert.equal(sameName.data.name,name);assert.notEqual(sameName.data.id,mid);
 const listed=await f.request('/machines');assert.equal(listed.status,200);assert.deepEqual(new Set(listed.data.map((machine:any)=>machine.id)),new Set([mid,sameName.data.id]));assert.ok(listed.data.every((machine:any)=>!Object.hasOwn(machine,'sdk_environment')));
 const renamed=await f.request(`/machines/${mid}`,'PUT',{name:'新名称'});assert.equal(renamed.status,200,renamed.raw);assert.equal(renamed.data.id,mid);assert.equal(renamed.data.name,'新名称');assert.equal(f.machines.get(sameName.data.id).name,name);
 for(const requestedID of ['user-selected-id',mid,null]) {
  assert.equal((await f.request('/machines','POST',{id:requestedID,name:'manual-id',address:'manual.example.com'})).status,400);
  assert.equal((await f.request(`/machines/${mid}`,'PUT',{id:requestedID,name:'ignored-new-name'})).status,400);
 }
 assert.equal(f.machines.get(mid).id,mid);assert.equal(f.machines.get(mid).name,'新名称');
 for(const bad of ['line\nbreak','\tleading','trailing\r','control\u0000','delete\u007f','c1\u0085']) {
  assert.equal((await f.request('/machines','POST',{name:bad,address:'other.example.com'})).status,400,JSON.stringify(bad));
  assert.equal((await f.request(`/machines/${mid}`,'PUT',{name:bad})).status,400,JSON.stringify(bad));
 }
 f.user.role='member';assert.equal((await f.request('/machines')).status,403);assert.equal((await f.request(`/machines/${mid}`)).status,403);
});

test('explicit reusable passwords survive checks and terminal release, then follow expiry or revocation',async t=>{
 for(const retention of ['temporary','managed','permanent']) {
  let clock=now;const f=await fixture(t,{now:()=>clock}),h=await host(f,'reusable-'+retention);
  const created=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method:'password',secret:'  reusable '+retention+' \t',retention,...retention==='permanent'?{confirm_permanent:true}:{expires_in_seconds:60,...retention==='managed'?{confirm_managed:true}:{}}});assert.equal(created.status,201,created.raw);const cid=created.data.credential_id;
  assert.equal(f.machines.get(h.id).active_reusable_ssh_credential_count,2);
  const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:cid});assert.equal(checked.status,200,checked.raw);assert.equal(checked.data.ready,true);assert.equal(f.sshInput.password,'  reusable '+retention+' \t');assert.notEqual(credentialRow(f,cid).secret_encrypted,'');
  const lease=f.machines.acquireTerminal(h.id,cid,()=>{});assert.equal(lease.password,'  reusable '+retention+' \t');lease.release();assert.equal(lease.password,'');assert.notEqual(credentialRow(f,cid).secret_encrypted,'');
  assert.ok(f.machines.assistantGet(h.id).ssh_credentials.some(c=>c.id===cid));
  if(retention==='temporary') {clock=new Date(now.getTime()+60_000);assert.equal((await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:cid})).status,409);assert.equal(credentialRow(f,cid).clear_reason,'expired');}
  else {assert.equal((await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${cid}`,'DELETE')).status,200);assert.equal(credentialRow(f,cid).clear_reason,'revoked');}
  assert.equal(credentialRow(f,cid).secret_encrypted,'');assert.equal(credentialRow(f,cid).secret_fingerprint,'');
 }
});

test('reusable password installs through the fixed approved plan, redacts secrets and applies its retention policy',async t=>{
 for(const retention of ['temporary','managed','permanent']) {
  const calls:any[]=[],secret='  deploy-secret '+retention+' \t';
  const f=await fixture(t,{},async input=>{calls.push(input);return {stdout:input.enrollmentToken?`installed ${input.enrollmentToken} ${input.password}`:checkOutput,stderr:input.enrollmentToken?`echo ${input.password}`:'',stages:['remote_command_completed']}});
  const made=await f.request('/machines','POST',{name:"主机 'user name'",address:'host.example.com',connection_method:'direct_ssh',fixture_host_pin:'SHA256:abcdefghijklmnop'});const mid=made.data.id;
  const added=await f.request(`/machines/${mid}/accounts/${f.accountID(mid)}/credentials`,'POST',{method:'password',secret,retention,...retention==='permanent'?{confirm_permanent:true}:retention==='managed'?{confirm_managed:true}:{}});assert.equal(added.status,201,added.raw);const cid=added.data.credential_id;
  const machine=f.machines.get(mid);assert.equal(machine.active_ssh_key_count,0);assert.equal(machine.active_reusable_ssh_credential_count,1);assert.equal(machine.capabilities.deploy_agent.available,true);assert.equal(machine.capabilities.uninstall_agent.available,true);
  const checked=await f.request(`/machines/${mid}/ssh-check`,'POST',{credential_id:cid});assert.equal(checked.status,200,checked.raw);
  const plan=await f.request(`/machines/${mid}/deployments/plan`,'POST',{check_id:checked.data.id,credential_id:cid,version:'0.1.0',arch:'amd64'});assert.equal(plan.status,201,plan.raw);assert.equal(plan.data.plan.credential.method,'password');assert.ok(!plan.raw.includes(secret));
  assert.equal((await f.request(`/machines/${mid}/deployments/${plan.data.id}/apply`,'POST',{confirm:false})).status,400);
  const applied=await f.request(`/machines/${mid}/deployments/${plan.data.id}/apply`,'POST',{confirm:true});assert.equal(applied.status,200,applied.raw);assert.equal(applied.data.status,'succeeded');
  const installed=calls.find(c=>c.enrollmentToken);assert.equal(installed.password,secret);assert.equal(installed.privateKey,'');assert.equal(installed.enrollmentToken,'lm_enroll_secret');assert.ok(!installed.command.includes(secret));assert.ok(!installed.command.includes(installed.enrollmentToken));
  assert.ok(!installed.command.includes(mid));assert.ok(!installed.command.includes('--machine-id'));assert.ok(!installed.command.includes('--machine-name'));assert.ok(!applied.raw.includes(secret));assert.ok(!applied.raw.includes('lm_enroll_secret'));assert.equal(f.machines.get(mid).agent_id,'agent-1');
  const stored=credentialRow(f,cid);assert.equal(stored.secret_fingerprint,'');if(retention==='temporary'){assert.equal(stored.secret_encrypted,'');assert.equal(stored.clear_reason,'agent_activated')}else{assert.notEqual(stored.secret_encrypted,'');assert.equal(stored.clear_reason,'')}
 }
});

test('renaming a host invalidates an approved installation snapshot before identity issuance',async t=>{
 const f=await fixture(t),h=await host(f,'name-snapshot');
 const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:h.credential});const plan=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:checked.data.id,credential_id:h.credential,version:'0.1.0',arch:'amd64'});assert.equal(plan.status,201,plan.raw);
 assert.equal((await f.request(`/machines/${h.id}`,'PUT',{name:'revised-name'})).status,200);
 const applied=await f.request(`/machines/${h.id}/deployments/${plan.data.id}/apply`,'POST',{confirm:true});assert.equal(applied.status,409,applied.raw);assert.equal(f.issued,undefined);
});

test('installation rechecks the reviewed display name independently of the SSH connection revision',async t=>{
 const f=await fixture(t),h=await host(f,'reviewed-label');
 const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{}),plan=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:checked.data.id,version:'0.1.0',arch:'amd64'});
 assert.equal(plan.status,201,plan.raw);
 // Simulate another trusted database writer changing metadata without using
 // this process's mutation handler. Approval still belongs to the saved name.
 f.db.run("UPDATE managed_machines SET name='concurrent-display-label' WHERE id=?",h.id);
 const applied=await f.request(`/machines/${h.id}/deployments/${plan.data.id}/apply`,'POST',{confirm:true});
 assert.equal(applied.status,409,applied.raw);assert.match(applied.raw,/名称/);assert.equal(f.issued,undefined);
 const revised=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:checked.data.id,version:'0.1.0',arch:'amd64'});
 assert.equal(revised.status,201,revised.raw);assert.equal(revised.data.plan.machine.name,'concurrent-display-label');
});

test('installation validates the complete retained host label union before issuing an Agent identity',async t=>{
 let installations=0;const f=await fixture(t,{},async input=>{if(input.enrollmentToken)installations++;return {stdout:checkOutput,stderr:'',stages:[]};});
 const h=await host(f,'label-union'),tasks=new NodeStore(f.db,()=>now);
 tasks.label('Existing label','existing',true);tasks.label('Install label','install',true);
 tasks.setHostLabels(h.id,['existing']);
 // Native tasks model retained user definitions from before script-only creation.
 f.db.transaction(()=>{
  tasks.saveTask(normalizeTask({id:'existing-metrics',name:'Existing metrics',type:'host',enabled:true,label_ids:['existing'],config:{collect_interval_seconds:15,host_collectors:['memory']}}));
  tasks.saveTask(normalizeTask({id:'install-metrics',name:'Install metrics',type:'host',enabled:true,label_ids:['install'],config:{collect_interval_seconds:30,host_collectors:['memory']}}));
  tasks.validateAll();
 });
 const check=await f.request(`/machines/${h.id}/ssh-check`,'POST',{});
 const plan=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:check.data.id,version:'0.1.0',arch:'amd64',initial_label_id:'install'});assert.equal(plan.status,201,plan.raw);
 const applied=await f.request(`/machines/${h.id}/deployments/${plan.data.id}/apply`,'POST',{confirm:true});
 assert.equal(applied.status,502,applied.raw);assert.match(applied.raw,/间隔/);assert.equal(f.issued,undefined);assert.equal(installations,0);
 assert.deepEqual(tasks.hostLabels(h.id),['existing']);assert.equal(f.db.get<any>('SELECT status FROM machine_deployments WHERE id=?',plan.data.id)?.status,'failed');
 tasks.task({...tasks.getTask('install-metrics'),config:{collect_interval_seconds:15,host_collectors:['memory']}},'install-metrics',false);
 const safePlan=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:check.data.id,version:'0.1.0',arch:'amd64',initial_label_id:'install'});
 const installed=await f.request(`/machines/${h.id}/deployments/${safePlan.data.id}/apply`,'POST',{confirm:true});
 assert.equal(installed.status,200,installed.raw);assert.equal(installations,1);assert.deepEqual(tasks.hostLabels(h.id),['existing','install']);
});

test('host deletion requires credentials and pending deployments to be cleared first',async t=>{
 const f=await fixture(t),h=await host(f,'delete-guard');
 const blockedByCredential=await f.request(`/machines/${h.id}`,'DELETE');
 assert.equal(blockedByCredential.status,409,blockedByCredential.raw);assert.match(blockedByCredential.raw,/解绑本主机的有效连接凭据/);
 await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${h.credential}`,'DELETE');
 const deleted=await f.request(`/machines/${h.id}`,'DELETE');
 assert.equal(deleted.status,200,deleted.raw);assert.deepEqual(deleted.data,{ok:true});
 assert.equal((await f.request(`/machines/${h.id}`)).status,404);
 assert.equal(f.db.get(`SELECT id FROM machine_credentials WHERE machine_id=?`,h.id),undefined);
});

test('unlinking a host credential cancels its pending plan and permits host deletion',async t=>{
 const f=await fixture(t),h=await host(f,'delete-plan');
 const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{});assert.equal(checked.status,200,checked.raw);
 const plan=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:checked.data.id,credential_id:h.credential,version:'0.1.0',arch:'amd64'});
 assert.equal(plan.status,201,plan.raw);assert.equal(plan.data.status,'awaiting_approval');
 await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${h.credential}`,'DELETE');
 assert.equal(f.db.get<any>('SELECT status FROM machine_deployments WHERE id=?',plan.data.id)?.status,'cancelled');
 const deleted=await f.request(`/machines/${h.id}`,'DELETE');
 assert.equal(deleted.status,200,deleted.raw);
});

test('cancelled plans are idempotent, block members and permit complete host cleanup',async t=>{
 let clock=now;const f=await fixture(t,{now:()=>clock}),h=await host(f,'delete-cleanup');
 const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{});
 const plan=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:checked.data.id,credential_id:h.credential,version:'0.1.0',arch:'amd64'});
 assert.equal(plan.status,201,plan.raw);
 f.user.role='member';
 assert.equal((await f.request(`/machines/${h.id}`,'DELETE')).status,403);
 assert.equal((await f.request(`/machines/${h.id}/deployments/${plan.data.id}/cancel`,'POST',{})).status,403);
 f.user.role='admin';
 clock=new Date(now.getTime()+900_001);
 const cancelled=await f.request(`/machines/${h.id}/deployments/${plan.data.id}/cancel`,'POST',{});
 assert.equal(cancelled.status,200,cancelled.raw);assert.equal(cancelled.data.status,'cancelled');
 const repeated=await f.request(`/machines/${h.id}/deployments/${plan.data.id}/cancel`,'POST',{});
 assert.equal(repeated.status,200,repeated.raw);assert.equal(repeated.data.status,'cancelled');
 await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${h.credential}`,'DELETE');
 const deleted=await f.request(`/machines/${h.id}`,'DELETE');
 assert.equal(deleted.status,200,deleted.raw);
 for(const table of ['managed_machines','machine_credentials','machine_ssh_checks','machine_deployments']){
  const key=table==='managed_machines'?'id':'machine_id';
  assert.equal(f.db.get(`SELECT id FROM ${table} WHERE ${key}=?`,h.id),undefined,table+' should be cleared');
 }
});

test('busy lane reports holder and since, and an admin release with confirm and reason clears it',async t=>{
 const f=await fixture(t),h=await host(f,'busy-lane');
 const lease=f.machines.acquireTerminal(h.id,h.credential,()=>{});
 const busy=await f.request(`/machines/${h.id}/busy`);
 assert.equal(busy.status,200,busy.raw);assert.equal(busy.data.busy,true);assert.equal(busy.data.holder,'terminal');assert.match(busy.data.since,/T/);
 const blocked=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{});
 assert.equal(blocked.status,409,blocked.raw);assert.match(blocked.raw,/终端操作进行中/);
 assert.equal((await f.request(`/machines/${h.id}/busy/release`,'POST',{})).status,400);
 assert.equal((await f.request(`/machines/${h.id}/busy/release`,'POST',{confirm:true})).status,400);
 const released=await f.request(`/machines/${h.id}/busy/release`,'POST',{confirm:true,reason:'terminal process confirmed dead'});
 assert.equal(released.status,200,released.raw);assert.equal(released.data.released,true);assert.equal(released.data.holder,'terminal');
 const idle=await f.request(`/machines/${h.id}/busy`);assert.equal(idle.data.busy,false);
 const again=await f.request(`/machines/${h.id}/busy/release`,'POST',{confirm:true,reason:'repeat'});
 assert.equal(again.status,200);assert.equal(again.data.released,false);
 lease.release();
});

test('busy projection and legacy bootstrap reconciliation expose durable fences',async t=>{
 const clock=now;const f=await fixture(t,{now:()=>clock},undefined,true),h=await host(f,'legacy-bootstrap-fence');
 f.db.run('UPDATE managed_machines SET agent_id=? WHERE id=?','legacy-agent',h.id);
 f.db.exec(`CREATE TABLE machine_executor_bootstraps(id TEXT PRIMARY KEY,machine_id TEXT NOT NULL,agent_id TEXT NOT NULL,status TEXT NOT NULL,executor_id TEXT NOT NULL DEFAULT '',install_generation INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE privileged_executors(id TEXT PRIMARY KEY,machine_id TEXT NOT NULL,agent_id TEXT NOT NULL,state TEXT NOT NULL,install_generation INTEGER NOT NULL,last_seen TEXT NOT NULL);
  CREATE TABLE privileged_audit(id TEXT PRIMARY KEY,machine_id TEXT NOT NULL,job_id TEXT NOT NULL DEFAULT '',actor_id TEXT NOT NULL,event TEXT NOT NULL,created_at TEXT NOT NULL,detail_json TEXT NOT NULL DEFAULT '{}');`);
 f.db.run('INSERT INTO machine_executor_bootstraps VALUES(?,?,?,?,?,?)','legacy-bootstrap',h.id,'legacy-agent','unknown','old-executor',3);
 f.db.run('INSERT INTO privileged_executors VALUES(?,?,?,?,?,?)','current-executor',h.id,'legacy-agent','active',4,clock.toISOString());
 const busy=await f.request(`/machines/${h.id}/busy`);
 assert.equal(busy.status,200,busy.raw);assert.equal(busy.data.busy,false);assert.deepEqual(busy.data.maintenance_blockers,[{kind:'executor_bootstrap',id:'legacy-bootstrap',state:'unknown'}]);
 assert.equal((await f.request(`/machines/${h.id}/executor-bootstraps/legacy-bootstrap/reconcile`,'POST',{confirm:true})).status,400);
 assert.equal((await f.request(`/machines/${h.id}/executor-bootstraps/legacy-bootstrap/reconcile`,'POST',{confirm:true,reason:''})).status,400);
 const closed=await f.request(`/machines/${h.id}/executor-bootstraps/legacy-bootstrap/reconcile`,'POST',{confirm:true,reason:'current signed executor heartbeat supersedes legacy uncertain bootstrap'});
 assert.equal(closed.status,200,closed.raw);assert.equal(closed.data.status,'unknown');assert.equal(closed.data.resolved_by,'admin');
 const after=await f.request(`/machines/${h.id}/busy`);
 assert.deepEqual(after.data.maintenance_blockers,[]);
});

test('completed deployment plans cannot be cancelled and an active terminal blocks cancellation',async t=>{
 const f=await fixture(t),h=await host(f,'cancel-guard');
 const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{});
 const plan=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:checked.data.id,credential_id:h.credential,version:'0.1.0',arch:'amd64'});
 const lease=f.machines.acquireTerminal(h.id,h.credential,()=>{});
 const busy=await f.request(`/machines/${h.id}/deployments/${plan.data.id}/cancel`,'POST',{});
 assert.equal(busy.status,409,busy.raw);assert.match(busy.raw,/终端|检查|部署正在进行/);
 lease.release();
 const applied=await f.request(`/machines/${h.id}/deployments/${plan.data.id}/apply`,'POST',{confirm:true});assert.equal(applied.status,200,applied.raw);
 const completed=await f.request(`/machines/${h.id}/deployments/${plan.data.id}/cancel`,'POST',{});
 assert.equal(completed.status,409,completed.raw);assert.match(completed.raw,/尚未执行/);
});

test('host APIs accept only direct SSH and credentials require an explicit supported method',async t=>{
 const f=await fixture(t),input={name:'prod-direct',address:'host.example.com'};
 const created=await f.request('/machines','POST',input);assert.equal(created.status,201,created.raw);const machine=created.data;assert.equal(machine.connection_method,'direct_ssh');
 for(const connection_method of ['manual_script','bastion','ssm','unknown','']) {
  assert.equal((await f.request('/machines','POST',{...input,connection_method})).status,400,connection_method);
  assert.equal((await f.request(`/machines/${machine.id}`,'PUT',{connection_method})).status,400,connection_method);
 }
 for(const body of [{},{secret:'not-a-method'},{method:'manual_script'},{method:'unknown',secret:'unused'}])assert.equal((await f.request(`/machines/${machine.id}/accounts/${f.accountID(machine.id)}/credentials`,'POST',body)).status,400,JSON.stringify(body));
 assert.equal(f.machines.get(machine.id).connection_method,'direct_ssh');assert.equal(f.machines.get(machine.id).credential_count,0);assert.equal(f.sshInput,undefined);
});

test('credential decryption failure closes a deployment as failed',async t=>{
 let corrupt=false;const f=await fixture(t,{decrypt:value=>{if(corrupt)throw Error('corrupt credential envelope');return cipher(master).decrypt(value)}});const created=await f.request('/machines','POST',{name:'prod-broken',address:'host.example.com',connection_method:'direct_ssh',fixture_host_pin:'SHA256:abcdefghijklmnop'});assert.equal(created.status,201,created.raw);const machine=created.data;const key=fixturePrivateKey();const credential=await f.request(`/machines/${machine.id}/accounts/${f.accountID(machine.id)}/credentials`,'POST',{method:'ssh_key',secret:key,retention:'temporary'});
 const checked=await f.request(`/machines/${machine.id}/ssh-check`,'POST',{credential_id:credential.data.credential_id});assert.equal(checked.data.ready,true,checked.raw);const plan=await f.request(`/machines/${machine.id}/deployments/plan`,'POST',{check_id:checked.data.id,credential_id:credential.data.credential_id,version:'0.1.0',arch:'amd64'});assert.equal(plan.status,201,plan.raw);
 corrupt=true;const applied=await f.request(`/machines/${machine.id}/deployments/${plan.data.id}/apply`,'POST',{confirm:true});assert.equal(applied.status,502,applied.raw);assert.equal(f.machines.assistantDeployment(plan.data.id).status,'failed');
});

test('interrupted dispatched SSH installation preserves its enrollment and records an unknown outcome',async t=>{
 const f=await fixture(t,{},async input=>{if(input.enrollmentToken)throw Error('ssh unavailable');return {stdout:checkOutput,stderr:'',stages:[]}});const created=await f.request('/machines','POST',{name:'prod-ssh-fail',address:'host.example.com',connection_method:'direct_ssh',fixture_host_pin:'SHA256:abcdefghijklmnop'});assert.equal(created.status,201,created.raw);const machine=created.data;const key=fixturePrivateKey();const credential=await f.request(`/machines/${machine.id}/accounts/${f.accountID(machine.id)}/credentials`,'POST',{method:'ssh_key',secret:key,retention:'temporary'});
 const checked=await f.request(`/machines/${machine.id}/ssh-check`,'POST',{credential_id:credential.data.credential_id});assert.equal(checked.data.ready,true,checked.raw);const plan=await f.request(`/machines/${machine.id}/deployments/plan`,'POST',{check_id:checked.data.id,credential_id:credential.data.credential_id,version:'0.1.0',arch:'amd64'});assert.equal(plan.status,201,plan.raw);
 const applied=await f.request(`/machines/${machine.id}/deployments/${plan.data.id}/apply`,'POST',{confirm:true});assert.equal(applied.status,502,applied.raw);assert.equal(f.issued.cancelled,undefined);
 const saved=f.machines.assistantDeployment(plan.data.id);assert.equal(saved.status,'unknown');assert.equal(saved.enrollment_id,'enroll-1');assert.equal(saved.execution_stage,'bootstrap_dispatched');
});

test('deployment plan requires host pinning and apply keeps tokens out of command/output',async t=>{
 const f=await fixture(t);const created=await f.request('/machines','POST',{name:'prod-3',address:'host.example.com',connection_method:'direct_ssh'});const machine=created.data;const key=fixturePrivateKey();const credential=await f.request(`/machines/${machine.id}/accounts/${f.accountID(machine.id)}/credentials`,'POST',{method:'ssh_key',secret:key,retention:'temporary'});
 const unpinned=await f.request(`/machines/${machine.id}/ssh-check`,'POST',{credential_id:credential.data.credential_id});assert.equal(unpinned.status,200);assert.equal(unpinned.data.ready,false);assert.equal(unpinned.data.error_code,'host_key_mismatch');
 await f.request(`/machines/${machine.id}`,'PUT',{fixture_host_pin:'SHA256:abcdefghijklmnop'});
 const checked=await f.request(`/machines/${machine.id}/ssh-check`,'POST',{credential_id:credential.data.credential_id});assert.equal(checked.data.ready,true,checked.raw);const plan=await f.request(`/machines/${machine.id}/deployments/plan`,'POST',{check_id:checked.data.id,credential_id:credential.data.credential_id,version:'0.1.0',arch:'amd64'});assert.equal(plan.status,201,plan.raw);assert.equal(plan.data.status,'awaiting_approval');assert.match(plan.raw,/密码建议只使用一次/);
 const applied=await f.request(`/machines/${machine.id}/deployments/${plan.data.id}/apply`,'POST',{confirm:true});assert.equal(applied.status,200,applied.raw);assert.equal(applied.data.status,'succeeded');assert.equal(f.issued.token_display_once,'lm_enroll_secret');assert.ok(!f.sshInput.command.includes(f.issued.token_display_once));assert.equal(f.sshInput.enrollmentToken,f.issued.token_display_once);assert.ok(!applied.raw.includes(f.issued.token_display_once));assert.ok(!applied.raw.includes('PRIVATE KEY'));assert.equal(applied.data.receipt.agent_id,'agent-1');
 const assistantReceipt=f.machines.assistantDeployment(plan.data.id);assert.equal(assistantReceipt.status,'succeeded');assert.equal((assistantReceipt.receipt as any).stdout,undefined);assert.equal((assistantReceipt.receipt as any).stderr,undefined);
 const machineAfter=f.machines.get(machine.id);assert.equal(machineAfter.agent_id,'agent-1');assert.equal(machineAfter.agent_status,'online');
});

async function host(f:Awaited<ReturnType<typeof fixture>>,name='fixture'){
 const created=await f.request('/machines','POST',{name,address:'host.example.com',connection_method:'direct_ssh',fixture_host_pin:'SHA256:abcdefghijklmnop'});
 assert.equal(created.status,201,created.raw);
 const key=fixturePrivateKey();
 const credential=await f.request(`/machines/${created.data.id}/accounts/${f.accountID(created.data.id)}/credentials`,'POST',{method:'ssh_key',secret:key,retention:'temporary'});
 assert.equal(credential.status,201,credential.raw);
 return {id:created.data.id,credential:credential.data.credential_id,key};
}

function seedAgentOperation(f:Awaited<ReturnType<typeof fixture>>,machineID:string,kind:'install'|'uninstall',input:{id:string;status:string;created_at:string;execution_stage?:string;started_at?:string;finished_at?:string;resolved_at?:string;error?:string}){
 const common=[input.id,machineID,'projection-hidden-credential',input.status,JSON.stringify({private_plan:'projection-hidden-plan'}),JSON.stringify({stdout:'projection-hidden-output'}),input.error??'',input.created_at,'admin',input.started_at??'',input.finished_at??''];
 if(kind==='install')f.db.run('INSERT INTO machine_deployments(id,machine_id,credential_id,status,plan_json,receipt_json,error,created_at,created_by,started_at,finished_at,version,arch,execution_stage,resolved_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',...common,'0.1.0','amd64',input.execution_stage??'',input.resolved_at??'');
 else f.db.run('INSERT INTO machine_uninstallations(id,machine_id,credential_id,status,plan_json,receipt_json,error,created_at,created_by,started_at,finished_at,agent_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',...common,'');
}

test('Agent operation summaries isolate hosts and expose only progress fields to administrators',async t=>{
 const f=await fixture(t),hosts=[];
 for(const name of ['install-progress','uninstall-progress','no-progress'])hosts.push((await f.request('/machines','POST',{name,address:name+'.example.test'})).data);
 const [install,uninstall,empty]=hosts,created='2026-10-19T00:01:00.000Z',started='2026-10-19T00:02:00.000Z';
 assert.equal(f.machines.get(empty.id).agent_operation,null);
 seedAgentOperation(f,install.id,'install',{id:'install-a',status:'running',created_at:created,started_at:started,execution_stage:'bootstrap_dispatched',error:'token lm_enroll_fixtureSecret'});
 seedAgentOperation(f,uninstall.id,'uninstall',{id:'uninstall-b',status:'running',created_at:created,started_at:started});
 const listed=await f.request('/machines');assert.equal(listed.status,200,listed.raw);
 const byID=new Map<string,any>(listed.data.map((value:any)=>[value.id,value]));
 assert.deepEqual(byID.get(install.id).agent_operation,{id:'install-a',machine_id:install.id,kind:'install',status:'running',execution_stage:'bootstrap_dispatched',created_at:created,started_at:started,finished_at:'',error:'token [redacted-token]',resolved_at:''});
 assert.deepEqual(byID.get(uninstall.id).agent_operation,{id:'uninstall-b',machine_id:uninstall.id,kind:'uninstall',status:'running',execution_stage:'',created_at:created,started_at:started,finished_at:'',error:'',resolved_at:''});
 assert.equal(byID.get(empty.id).agent_operation,null);
 assert.doesNotMatch(listed.raw,/projection-hidden|plan_json|receipt_json|stdout|stderr|secret_encrypted|lm_enroll_fixtureSecret/);
 const detailed=await f.request('/machines/'+install.id);assert.equal(detailed.status,200,detailed.raw);assert.deepEqual(detailed.data.machine.agent_operation,byID.get(install.id).agent_operation);
 f.user.role='member';for(const path of ['/machines','/machines/'+install.id]){const denied=await f.request(path);assert.equal(denied.status,403);assert.doesNotMatch(denied.raw,/install-a|bootstrap_dispatched|projection-hidden/);}
});

test('Agent operation summaries prefer every unresolved active installation over newer terminal history',async t=>{
 for(const status of ['awaiting_approval','running','unknown']){
  const f=await fixture(t),h=(await f.request('/machines','POST',{name:'active-'+status,address:'active.example.test'})).data;
  seedAgentOperation(f,h.id,'install',{id:'active-install',status,created_at:'2026-10-18T00:00:00.000Z',execution_stage:status==='awaiting_approval'?'planned':'bootstrap_dispatched'});
  seedAgentOperation(f,h.id,'uninstall',{id:'newer-terminal',status:'succeeded',created_at:now.toISOString(),finished_at:now.toISOString()});
  assert.equal(f.machines.get(h.id).agent_operation?.id,'active-install',status);
  f.db.run('UPDATE machine_deployments SET resolved_at=? WHERE id=?',now.toISOString(),'active-install');
  assert.equal(f.machines.get(h.id).agent_operation?.id,'newer-terminal','resolved '+status);
 }
});

test('Agent operation summaries prefer active uninstallations and otherwise select the latest terminal state',async t=>{
 for(const status of ['awaiting_approval','running','unknown']){
  const f=await fixture(t),h=(await f.request('/machines','POST',{name:'uninstall-'+status,address:'uninstall.example.test'})).data;
  seedAgentOperation(f,h.id,'uninstall',{id:'active-uninstall',status,created_at:'2026-10-18T00:00:00.000Z'});
  seedAgentOperation(f,h.id,'install',{id:'newer-install',status:'failed',created_at:now.toISOString(),finished_at:now.toISOString()});
  assert.equal(f.machines.get(h.id).agent_operation?.id,'active-uninstall',status);
  for(const terminal of ['failed','cancelled','succeeded']){
   f.db.run('UPDATE machine_uninstallations SET status=?,created_at=?,finished_at=? WHERE id=?',terminal,'2026-10-20T00:00:00.000Z',now.toISOString(),'active-uninstall');
   const operation=f.machines.get(h.id).agent_operation;assert.equal(operation?.kind,'uninstall');assert.equal(operation?.status,terminal);assert.equal(operation?.execution_stage,'');assert.equal(operation?.finished_at,now.toISOString());
  }
 }
});

test('Agent operation summary ordering is stable for tied timestamps and cross-table identifiers',async t=>{
 const f=await fixture(t),h=(await f.request('/machines','POST',{name:'tied-progress',address:'tied.example.test'})).data;
 seedAgentOperation(f,h.id,'uninstall',{id:'same-operation',status:'failed',created_at:now.toISOString()});
 seedAgentOperation(f,h.id,'install',{id:'same-operation',status:'succeeded',created_at:now.toISOString(),execution_stage:'bootstrap_dispatched'});
 for(let index=0;index<3;index++){const operation=f.machines.get(h.id).agent_operation;assert.equal(operation?.id,'same-operation');assert.equal(operation?.kind,'install');}
 seedAgentOperation(f,h.id,'uninstall',{id:'z-terminal',status:'cancelled',created_at:now.toISOString()});
 assert.equal(f.machines.get(h.id).agent_operation?.id,'z-terminal');
 seedAgentOperation(f,h.id,'install',{id:'a-active',status:'running',created_at:now.toISOString(),execution_stage:'preflight'});
 seedAgentOperation(f,h.id,'uninstall',{id:'b-active',status:'unknown',created_at:now.toISOString()});
 assert.equal(f.machines.get(h.id).agent_operation?.id,'b-active');
});

test('AI host projections are bounded and omit UI-only host evidence',async t=>{
 const f=await fixture(t),h=await host(f);
 const listed=f.machines.assistantList();
 assert.equal(listed.length,1);
 const serialized=JSON.stringify([listed,f.machines.assistantGet(h.id)]);
 for(const key of ['accounts','network','host_key_fingerprint','host_key_public_key','last_check'])
  assert.ok(!serialized.includes('"'+key+'"'),key+' must not enter AI host projections');
 for(const item of [listed[0],f.machines.assistantGet(h.id)]) {
  assert.equal(item.id,h.id);assert.equal(item.active_reusable_ssh_credential_count,1);
  assert.ok(item.capabilities.ssh_check);assert.ok('docker_environment' in item);
 }
 assert.deepEqual(f.machines.assistantGet(h.id).ssh_credentials.map((c:any)=>c.id),[h.credential]);
});
test('AI preflight really calls SSH, saves an auditable result and creates the exact reviewable plan',async t=>{
 const f=await fixture(t),h=await host(f),tools=monitoringTools(f.deps,{machines:f.machines});
 const execute=(name:string,input:any,user=f.user)=>tools.find(tool=>tool.name===name)!.execute(input,new AbortController().signal,user);
 const metadata:any=await execute('get_managed_machine',{machine_id:h.id});
 assert.deepEqual(metadata.ssh_credentials.map((c:any)=>c.id),[h.credential]);
 assert.ok(!('host_key_fingerprint' in metadata));assert.ok(!JSON.stringify(metadata).includes(h.key));assert.ok(!JSON.stringify(metadata).includes('SHA256:'));
 const checked:any=await execute('check_managed_machine_ssh',{machine_id:h.id});
 assert.equal(checked.ready,true);assert.equal(checked.connected,true);assert.equal(f.sshInput.privateKey,h.key);
 assert.equal(f.sshInput.enrollmentToken,undefined);assert.equal(f.issued,undefined);
 assert.equal(f.sshInput.timeoutMs,60_000);assert.match(f.sshInput.command,/systemctl/);
 const proposed:any=await execute('propose_agent_install',{machine_id:h.id,check_id:checked.id,version:'0.1.0',arch:checked.arch});
 assert.equal(proposed.status,'awaiting_approval');assert.equal(proposed.plan.preflight.id,checked.id);
 assert.equal(proposed.review_url,`/machines?machine=${h.id}&deployment=${proposed.id}`);
 assert.equal(f.db.get<any>('SELECT created_by FROM machine_deployments WHERE id=?',proposed.id)?.created_by,'admin');
 const review=await f.request(`/machines/${h.id}/deployments/${proposed.id}`);assert.equal(review.data.id,proposed.id);
 assert.equal(review.data.status,'awaiting_approval');assert.equal(f.issued,undefined);
 for(const value of [checked,proposed,f.db.all('SELECT * FROM machine_ssh_checks')]){
  const serialized=JSON.stringify(value);assert.ok(!serialized.includes(h.key));assert.ok(!serialized.includes('SHA256:abcdefghijklmnop'));assert.ok(!serialized.includes('"stderr"'));assert.ok(!serialized.includes('"stdout"'));
 }
});

test('SSH tools and HTTP reject members and arbitrary host/command/secret parameters',async t=>{
 const f=await fixture(t),h=await host(f),tools=monitoringTools(f.deps,{machines:f.machines});
 for(const name of ['check_managed_machine_ssh','propose_agent_install','get_managed_machine','list_managed_machines']){
  const tool=tools.find(tool=>tool.name===name)!;
  await assert.rejects(()=>tool.execute({machine_id:h.id},new AbortController().signal,{...f.user,role:'member'}),/administrator/);
 }
 const tool=tools.find(tool=>tool.name==='check_managed_machine_ssh')!;
 await assert.rejects(()=>tool.execute({machine_id:h.id,command:'rm -rf /'},new AbortController().signal,f.user),/unexpected|unknown|invalid/);
 for(const input of [{command:'id'},{address:'evil.example'},{private_key:h.key}])assert.equal((await f.request(`/machines/${h.id}/ssh-check`,'POST',input)).status,400);
 assert.equal(f.sshInput,undefined);
 f.user.role='member';assert.equal((await f.request(`/machines/${h.id}/ssh-check`,'POST',{})).status,403);
});

test('SSH login success with missing prerequisites is not an installable host; raw output is never returned',async t=>{
 const f=await fixture(t,{},async()=>({stdout:checkOutput.replace('systemd=1','systemd=0'),stderr:'private raw stderr',stages:[]})),h=await host(f);
 const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{});
 assert.equal(checked.status,200);assert.equal(checked.data.connected,true);assert.equal(checked.data.ready,false);assert.equal(checked.data.checks.systemd,false);assert.equal(checked.data.error_code,'prerequisites_missing');assert.ok(!checked.raw.includes('private raw stderr'));
 assert.equal((await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:checked.data.id,version:'0.1.0',arch:'amd64'})).status,409);
});

test('preflight errors and malformed host output return fixed codes without leaking secrets',async t=>{
 for(const scenario of ['host_key_mismatch','timed_out','raw-error','malformed']){
  const f=await fixture(t,{},async()=>{
   if(scenario==='raw-error')throw Error('-----BEGIN PRIVATE KEY----- raw-password');
   if(scenario==='malformed')return {stdout:checkOutput+'password=secret\n',stderr:'',stages:[]};
   throw new SSHError(scenario as 'host_key_mismatch'|'timed_out');
  }),h=await host(f,scenario);
  const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{});
  assert.equal(checked.status,200);assert.equal(checked.data.ready,false);
  assert.equal(checked.data.error_code,scenario==='raw-error'?'ssh_failed':scenario==='malformed'?'invalid_response':scenario);
  assert.ok(!checked.raw.includes('PRIVATE KEY'));assert.ok(!checked.raw.includes('password'));assert.ok(!checked.raw.includes('stdout'));
 }
});

test('default selection and revoked, expired, cross-host and unsupported SSH credentials',async t=>{
 const f=await fixture(t),h=await host(f),other=await host(f,'other');
 const second=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method:'ssh_key',secret:fixturePrivateKey(),retention:'temporary'});
 assert.equal(f.machines.get(h.id).accounts[0].default_credential_id,second.data.credential_id);
 assert.equal((await f.request(`/machines/${other.id}/ssh-check`,'POST',{credential_id:h.credential})).status,404);
 await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${h.credential}`,'DELETE');
 assert.equal((await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:h.credential})).status,409);
 f.db.run('UPDATE machine_credentials SET expires_at=? WHERE id=?',now.toISOString(),second.data.credential_id);
 assert.equal((await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:second.data.credential_id})).status,409);
 assert.equal((await f.request(`/machines/${other.id}`,'PUT',{connection_method:'bastion'})).status,400);
 f.db.run("UPDATE managed_machines SET connection_method='bastion' WHERE id=?",other.id);
 assert.equal((await f.request(`/machines/${other.id}/ssh-check`,'POST',{})).status,400);
 assert.equal(f.db.get<any>('SELECT connection_method FROM managed_machines WHERE id=?',other.id)?.connection_method,'bastion');
 assert.equal(f.sshInput,undefined);
});

test('checks and plans bind target, architecture, credential and expiry before enrollment issuance',async t=>{
 let clock=now;const f=await fixture(t,{now:()=>clock}),h=await host(f);
 const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{});
 const input={check_id:checked.data.id,credential_id:h.credential,version:'0.1.0',arch:'amd64'};
 assert.equal((await f.request(`/machines/${h.id}/deployments/plan`,'POST',{...input,arch:'arm64'})).status,409);
 const other=await host(f,'other');assert.equal((await f.request(`/machines/${other.id}/deployments/plan`,'POST',input)).status,404);
 const plan=await f.request(`/machines/${h.id}/deployments/plan`,'POST',input);assert.equal(plan.status,201,plan.raw);
 assert.equal((await f.request(`/machines/${h.id}/deployments/${plan.data.id}/apply`,'POST',{confirm:true,command:'arbitrary command'})).status,400);
 assert.equal((await f.request(`/machines/${h.id}/deployments/${plan.data.id}/apply`,'POST',{confirm:false})).status,400);
 await f.request(`/machines/${h.id}`,'PUT',{address:'changed.example.test'});
 assert.equal((await f.request(`/machines/${h.id}/deployments/${plan.data.id}/apply`,'POST',{confirm:true})).status,409);
 assert.equal((await f.request(`/machines/${h.id}/deployments/plan`,'POST',input)).status,404);
 await f.request(`/machines/${h.id}`,'PUT',{address:'host.example.com'});
 clock=new Date(now.getTime()+900_000);
 assert.equal((await f.request(`/machines/${h.id}/deployments/plan`,'POST',input)).status,404);
 assert.equal((await f.request(`/machines/${h.id}/deployments/${plan.data.id}/apply`,'POST',{confirm:true})).status,409);
 assert.equal(f.machines.assistantDeployment(plan.data.id).status,'cancelled');
 assert.equal(f.issued,undefined);
});

test('in-flight check is exclusive per host and cancellation releases its lock',async t=>{
 let entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve});
 const f=await fixture(t,{},async input=>{entered();await new Promise((_,reject)=>input.signal.addEventListener('abort',()=>reject(new SSHError('cancelled')),{once:true}));throw Error('unreachable')}),h=await host(f);
 const controller=new AbortController();const pending=f.machines.checkSSH(h.id,{},f.user.id,controller.signal);await started;
 assert.equal((await f.request(`/machines/${h.id}/ssh-check`,'POST',{})).status,409);
 assert.equal((await f.request(`/machines/${h.id}`,'PUT',{address:'changed.example.test'})).status,409);
 assert.equal((await f.request(`/machines/${h.id}`,'DELETE')).status,409);
 assert.equal((await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${h.credential}`,'DELETE')).status,200);
 controller.abort();assert.equal((await pending).error_code,'cancelled');
 assert.equal((await f.request(`/machines/${h.id}`,'PUT',{address:'host.example.com'})).status,200);
});


const credentialRow = (f: Awaited<ReturnType<typeof fixture>>, credentialID: string) => f.db.get<any>('SELECT * FROM effective_machine_credentials WHERE id=?', credentialID)!;
const credentialEvents = (f: Awaited<ReturnType<typeof fixture>>, credentialID: string) => f.db.all<any>('SELECT * FROM machine_credential_events WHERE credential_id=? ORDER BY created_at,id', credentialID);

test('SSH accounts isolate login identity and never fall back across defaults or shared secrets',async t=>{
 const f=await fixture(t),h=await host(f,'account-defaults');
 const mid=h.id,deploy=f.accountID(mid);
 assert.equal(Object.hasOwn(f.machines.get(mid),'username'),false);assert.equal(Object.hasOwn(f.machines.get(mid),'default_credential_id'),false);
 assert.equal((await f.rawRequest('/machines','POST',{name:'old-input',address:'old.example.test',username:'root'})).status,400);
 for(const [path,method] of [[`/machines/${mid}/credentials`,'GET'],[`/machines/${mid}/credentials`,'POST'],[`/machines/${mid}/default-credential`,'PUT']] as const)assert.equal((await f.rawRequest(path,method,method==='GET'?undefined:{})).status,404);
 const root=await f.rawRequest(`/machines/${mid}/accounts`,'POST',{username:'root'});assert.equal(root.status,201,root.raw);
 const source=credentialRow(f,h.credential).connection_credential_id;
 const bound=await f.rawRequest(`/machines/${mid}/accounts/${root.data.id}/credentials`,'POST',{connection_credential_id:source});assert.equal(bound.status,201,bound.raw);assert.notEqual(bound.data.id,h.credential);assert.equal(bound.data.username,'root');
 assert.equal((await f.rawRequest(`/machines/${mid}/accounts/${root.data.id}/default-credential`,'PUT',{credential_id:h.credential})).status,404);
 assert.equal((await f.rawRequest(`/machines/${mid}/accounts/${root.data.id}/credentials/${h.credential}`,'DELETE')).status,404);
 assert.equal((await f.rawRequest(`/machines/${mid}/accounts/${root.data.id}`,'PUT',{username:'admin'})).status,404);
 const checked=await f.rawRequest(`/machines/${mid}/ssh-check`,'POST',{credential_id:bound.data.id});assert.equal(checked.data.username,'root');assert.equal(f.sshInput.machine.username,'root');assert.equal(f.sshInput.machine.account_id,root.data.id);
 assert.equal(f.machines.get(mid).default_account_id,deploy);
 await f.rawRequest(`/machines/${mid}/accounts/${deploy}/credentials/${h.credential}`,'DELETE');
 assert.equal((await f.rawRequest(`/machines/${mid}/ssh-check`,'POST',{})).status,409);
 assert.equal((await f.rawRequest(`/machines/${mid}/ssh-check`,'POST',{credential_id:bound.data.id})).status,200);
 await f.rawRequest(`/machines/${mid}/default-account`,'PUT',{account_id:root.data.id});
 assert.equal((await f.rawRequest(`/machines/${mid}/ssh-check`,'POST',{})).data.username,'root');
});

test('deleted SSH accounts retain history and a recreated username inherits no credentials or checks',async t=>{
 const f=await fixture(t),h=await host(f,'account-removal'),old=f.accountID(h.id);
 assert.equal((await f.rawRequest(`/machines/${h.id}/ssh-check`,'POST',{})).status,200);
 const lease=f.machines.acquireTerminal(h.id,h.credential,()=>{});
 assert.equal((await f.rawRequest(`/machines/${h.id}/accounts/${old}`,'DELETE')).status,409);lease.release();
 assert.equal((await f.rawRequest(`/machines/${h.id}/accounts/${old}`,'DELETE')).status,200);
 const missing=await f.rawRequest(`/machines/${h.id}/ssh-check`,'POST',{credential_id:h.credential});assert.equal(missing.status,404,missing.raw);
 assert.equal(f.machines.get(h.id).default_account_id,'');assert.equal(f.machines.get(h.id).accounts.length,0);
 assert.equal(f.db.get<any>('SELECT count(*) n FROM machine_credential_events WHERE credential_id=?',h.credential)?.n,2);
 assert.ok(f.db.get<any>('SELECT deleted_at FROM machine_ssh_accounts WHERE id=?',old)?.deleted_at);
 const recreated=await f.rawRequest(`/machines/${h.id}/accounts`,'POST',{username:'deploy',make_default:true});assert.equal(recreated.status,201,recreated.raw);assert.notEqual(recreated.data.id,old);assert.equal(recreated.data.credentials.length,0);assert.equal(recreated.data.last_check,null);assert.equal(recreated.data.recommended,false);
 assert.equal((await f.rawRequest(`/machines/${h.id}/ssh-check`,'POST',{})).status,409);
 assert.equal((await f.rawRequest(`/machines/${h.id}/accounts`,'POST',{username:'deploy'})).status,409);
});

test('account permission recommendations require actual fresh privilege evidence and exact credential revision',async t=>{
 let clock=now,state='unavailable';const f=await fixture(t,{now:()=>clock},async input=>({stdout:checkOutput.replace('privilege_state=root','privilege_state='+state).replace('install_privilege=1','install_privilege='+(state==='unavailable'?'0':'1')),stderr:'',stages:[]})),h=await host(f,'account-recommendations');
 const checked=await f.rawRequest(`/machines/${h.id}/ssh-check`,'POST',{});assert.equal(checked.status,200);assert.equal(checked.data.permission_recovery.reason,'ssh_privilege_required');assert.equal(checked.data.permission_recovery.accounts[0].recommended,false);
 state='sudo_noninteractive';const ready=await f.rawRequest(`/machines/${h.id}/ssh-check`,'POST',{});assert.equal(ready.data.ready,true);
 let account=f.machines.get(h.id).accounts[0];assert.equal(account.check_fresh,true);assert.equal(account.recommended,true);assert.equal(account.recommended_credential_id,h.credential);
 f.db.run('UPDATE machine_credentials SET expires_at=? WHERE id=?',new Date(clock.getTime()+120000).toISOString(),h.credential);
 account=f.machines.get(h.id).accounts[0];assert.equal(account.check_fresh,false);assert.equal(account.recommended,false);assert.equal(account.recommended_credential_id,'');
 assert.equal((await f.rawRequest(`/machines/${h.id}/deployments/plan`,'POST',{check_id:ready.data.id,credential_id:h.credential,version:'0.1.0',arch:'amd64'})).status,409);
 clock=new Date(clock.getTime()+16*60000);assert.equal(f.machines.get(h.id).accounts[0].recommended,false);
});

test('AI install proposals and approved installs keep the checked account when defaults change',async t=>{
 const f=await fixture(t),h=await host(f,'frozen-account'),checked=await f.rawRequest(`/machines/${h.id}/ssh-check`,'POST',{});assert.equal(checked.data.ready,true);
 const root=await f.rawRequest(`/machines/${h.id}/accounts`,'POST',{username:'root',make_default:true});assert.equal(root.status,201);
 const rootCredential=await f.rawRequest(`/machines/${h.id}/accounts/${root.data.id}/credentials`,'POST',{method:'password',secret:'other-account-secret',retention:'temporary'});assert.equal(rootCredential.status,201);
 const proposed=f.machines.assistantPlan(h.id,{check_id:checked.data.id,version:'0.1.0',arch:'amd64'},f.user.id) as any;
 assert.equal(proposed.plan.ssh_account.id,checked.data.account_id);assert.equal(proposed.plan.ssh_account.username,'deploy');assert.equal(proposed.plan.credential.id,h.credential);
 assert.equal((await f.rawRequest(`/machines/${h.id}/deployments/${proposed.id}/apply`,'POST',{confirm:true})).status,200);assert.equal(f.sshInput.machine.username,'deploy');assert.equal(f.sshInput.credentialID,h.credential);
});

test('unknown maintenance prevents account deletion but permits explicit new credentials for readonly recovery',async t=>{
 const f=await fixture(t),h=await host(f,'unknown-account'),account=f.accountID(h.id);
 f.db.run("INSERT INTO machine_deployments(id,machine_id,credential_id,status,version,arch,plan_json,created_at,created_by,execution_stage) VALUES('unknown-operation',?,?,'unknown','0.1.0','amd64','{}',?,'admin','bootstrap_dispatched')",h.id,h.credential,now.toISOString());
 assert.equal((await f.rawRequest(`/machines/${h.id}/accounts/${account}`,'DELETE')).status,409);
 const recovery=await f.rawRequest(`/machines/${h.id}/accounts`,'POST',{username:'rescue'});assert.equal(recovery.status,201);
 const added=await f.rawRequest(`/machines/${h.id}/accounts/${recovery.data.id}/credentials`,'POST',{method:'password',secret:'rescue-secret',retention:'temporary'});assert.equal(added.status,201,added.raw);
 assert.equal((await f.rawRequest(`/machines/${h.id}/ssh-check`,'POST',{credential_id:added.data.id})).data.username,'rescue');
 assert.equal(f.db.get<any>("SELECT credential_id FROM machine_deployments WHERE id='unknown-operation'")?.credential_id,h.credential);
});

test('automatic installation checks root first, records every failed account and freezes the successful account',async t=>{
 const attempted:string[]=[];const f=await fixture(t,{},async input=>{attempted.push(input.machine.username);return {stdout:input.machine.username==='root'?checkOutput.replace('privilege_state=root','privilege_state=unavailable').replace('install_privilege=1','install_privilege=0'):checkOutput.replace('privilege_state=root','privilege_state=sudo_noninteractive'),stderr:'',stages:[]}}),h=await host(f,'auto-install');
 const root=await f.rawRequest(`/machines/${h.id}/accounts`,'POST',{username:'root'});const key=await f.rawRequest(`/machines/${h.id}/accounts/${root.data.id}/credentials`,'POST',{method:'password',secret:'root-login-secret',retention:'temporary'});assert.equal(key.status,201);
 const checked=await f.rawRequest(`/machines/${h.id}/installation-preflight`,'POST',{selection:'auto'});assert.equal(checked.status,200,checked.raw);assert.equal(checked.data.ready,true);assert.deepEqual(attempted,['root','deploy']);
 const selection=checked.data.installation_selection;assert.equal(selection.mode,'auto');assert.equal(selection.selected_credential_id,h.credential);assert.equal(selection.attempts.length,2);assert.equal(selection.attempts[0].privilege_state,'unavailable');assert.equal(selection.attempts[1].privilege_state,'sudo_noninteractive');
 assert.equal(f.machines.get(h.id).default_account_id,f.accountID(h.id));assert.ok(!checked.raw.includes('root-login-secret'));
 const audit=await f.rawRequest(`/machines/${h.id}/installation-preflights`);assert.equal(audit.data[0].status,'succeeded');assert.equal(audit.data[0].attempts.length,2);assert.ok(audit.data[0].attempts.every((attempt:any)=>attempt.status==='completed'));
 await f.rawRequest(`/machines/${h.id}/default-account`,'PUT',{account_id:root.data.id});
 const plan=f.machines.assistantPlan(h.id,{check_id:checked.data.id,version:'0.1.0',arch:'amd64'},f.user.id) as any;assert.equal(plan.plan.ssh_account.username,'deploy');assert.equal(plan.plan.credential.id,h.credential);
});

test('manual installation checks never switch accounts, while automatic checks stop on identity and host prerequisite failure',async t=>{
 for(const scenario of ['manual','host_key_mismatch','timed_out','missing-curl','ssh_failed']){
  const attempted:string[]=[];const f=await fixture(t,{},async input=>{attempted.push(input.machine.username);if(input.machine.username==='root'&&scenario!=='manual'&&scenario!=='missing-curl')throw new SSHError(scenario as 'ssh_failed'|'host_key_mismatch'|'timed_out');return {stdout:input.machine.username==='root'?checkOutput.replace('privilege_state=root','privilege_state=unavailable').replace('install_privilege=1','install_privilege=0').replace('curl=1',scenario==='missing-curl'?'curl=0':'curl=1'):checkOutput,stderr:'',stages:[]}}),h=await host(f,'auto-'+scenario);
  const root=await f.rawRequest(`/machines/${h.id}/accounts`,'POST',{username:'root'}),key=await f.rawRequest(`/machines/${h.id}/accounts/${root.data.id}/credentials`,'POST',{method:'password',secret:'root-login',retention:'temporary'});
  const result=await f.rawRequest(`/machines/${h.id}/installation-preflight`,'POST',scenario==='manual'?{selection:'manual',credential_id:key.data.id}:{selection:'auto'});assert.equal(result.status,200,result.raw);
  assert.deepEqual(attempted,scenario==='ssh_failed'?['root','deploy']:['root']);assert.equal(result.data.ready,scenario==='ssh_failed');
  if(scenario==='timed_out'){assert.equal(result.data.error_code,'timed_out');assert.equal(result.data.installation_selection.attempts.length,1);assert.equal(result.data.installation_selection.selected_credential_id,'');}
  assert.equal((await f.rawRequest(`/machines/${h.id}/installation-preflight`,'POST',{selection:'auto',credential_id:key.data.id})).status,400);assert.equal((await f.rawRequest(`/machines/${h.id}/installation-preflight`,'POST',{selection:'manual'})).status,400);
 }
});

test('automatic installation selection refuses a changed endpoint instead of testing another account against it',async t=>{
 let f:any;const attempted:string[]=[];f=await fixture(t,{},async input=>{attempted.push(input.machine.username);f.db.run("UPDATE managed_machines SET address='changed.example.test',ssh_target_generation=ssh_target_generation+1 WHERE id=?",input.machine.id);throw new SSHError('ssh_failed');});const h=await host(f,'auto-target-change');
 const root=await f.rawRequest(`/machines/${h.id}/accounts`,'POST',{username:'root'});await f.rawRequest(`/machines/${h.id}/accounts/${root.data.id}/credentials`,'POST',{method:'password',secret:'root-login',retention:'temporary'});
 const result=await f.rawRequest(`/machines/${h.id}/installation-preflight`,'POST',{selection:'auto'});assert.equal(result.status,409,result.raw);assert.equal(attempted.length,1);assert.equal(f.db.get<any>('SELECT status FROM machine_installation_selections')?.status,'failed');
});

test('installation without reusable credentials returns actionable diagnostics and a failed selection audit without SSH',async t=>{
 for(const scenario of ['missing','expired','revoked','single-use'] as const){
  let calls=0;
  const f=await fixture(t,{},async()=>{calls++;return {stdout:checkOutput,stderr:'',stages:[]}});
  const h=await f.request('/machines','POST',{name:'credentials-'+scenario,address:'host.example.test',connection_method:'direct_ssh'});assert.equal(h.status,201,h.raw);
  if(scenario!=='missing'){
   const c=await f.rawRequest(`/machines/${h.data.id}/accounts/${f.accountID(h.data.id)}/credentials`,'POST',{method:'password',secret:'never-return-this-password',retention:scenario==='single-use'?'one_time':'temporary'});assert.equal(c.status,201,c.raw);
   if(scenario==='expired')f.db.run("UPDATE machine_credentials SET expires_at='2020-01-01T00:00:00.000Z' WHERE id=?",c.data.id);
   if(scenario==='revoked')assert.equal((await f.rawRequest(`/machines/${h.data.id}/accounts/${f.accountID(h.data.id)}/credentials/${c.data.id}`,'DELETE')).status,200);
  }
  const result=await f.rawRequest(`/machines/${h.data.id}/installation-preflight`,'POST',{selection:'auto'});
  assert.equal(result.status,409,result.raw);assert.equal(result.data.code,'installation_account_required');assert.equal(result.data.installation_recovery.machine_id,h.data.id);
  assert.equal(result.data.installation_recovery.reason,({missing:'no_credentials',expired:'credentials_expired',revoked:'credentials_revoked','single-use':'credentials_unavailable'})[scenario]);
  assert.equal(result.data.installation_recovery.next_step,scenario==='missing'?'add_account':'update_credentials');assert.equal(calls,0);assert.ok(!result.raw.includes('never-return-this-password'));
  const audit=await f.rawRequest(`/machines/${h.data.id}/installation-preflights`);assert.equal(audit.data[0].id,result.data.installation_recovery.selection_id);assert.equal(audit.data[0].status,'failed');assert.deepEqual(audit.data[0].attempts,[]);
 }
});

test('failed installation account checks distinguish insufficient privilege, connection and host prerequisites without dispatch',async t=>{
 for(const scenario of ['privilege','connection','prerequisites'] as const){
  let calls=0;const f=await fixture(t,{},async()=>{calls++;if(scenario==='connection')throw new SSHError('ssh_failed');return {stdout:checkOutput.replace('privilege_state=root','privilege_state=unavailable').replace('install_privilege=1','install_privilege=0').replace('curl=1',scenario==='prerequisites'?'curl=0':'curl=1'),stderr:'',stages:[]}}),h=await host(f,'recovery-'+scenario);
  const root=await f.rawRequest(`/machines/${h.id}/accounts`,'POST',{username:'root'});await f.rawRequest(`/machines/${h.id}/accounts/${root.data.id}/credentials`,'POST',{method:'password',secret:'secret-root-password',retention:'temporary'});
  const result=await f.rawRequest(`/machines/${h.id}/installation-preflight`,'POST',{selection:'auto'});assert.equal(result.status,200,result.raw);assert.equal(result.data.ready,false);
  assert.equal(result.data.installation_recovery.reason,({privilege:'insufficient_privilege',connection:'connection_failed',prerequisites:'host_prerequisites'})[scenario]);
  assert.equal(calls,scenario==='prerequisites'?1:2);assert.equal(result.data.installation_selection.selected_credential_id,'');assert.equal(f.db.get<any>('SELECT count(*) n FROM machine_deployments')?.n,0);assert.ok(!result.raw.includes('secret-root-password'));
 }
});

test('manual installation with expired, revoked or single-use credentials returns repair guidance without selecting another account',async t=>{
 for(const scenario of ['expired','revoked','single-use'] as const){
  let calls=0;const f=await fixture(t,{},async()=>{calls++;return {stdout:checkOutput,stderr:'',stages:[]}}),h=await host(f,'manual-invalid-'+scenario);
  const root=await f.rawRequest(`/machines/${h.id}/accounts`,'POST',{username:'root'});await f.rawRequest(`/machines/${h.id}/accounts/${root.data.id}/credentials`,'POST',{method:'password',secret:'active-but-not-selected',retention:'temporary'});
  let credentialID=h.credential;
  if(scenario==='expired')f.db.run("UPDATE machine_credentials SET expires_at='2020-01-01T00:00:00.000Z' WHERE id=?",credentialID);
  if(scenario==='revoked')assert.equal((await f.rawRequest(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${credentialID}`,'DELETE')).status,200);
  if(scenario==='single-use'){const saved=await f.rawRequest(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method:'password',secret:'single-use-only',retention:'one_time'});credentialID=saved.data.id;}
  const result=await f.rawRequest(`/machines/${h.id}/installation-preflight`,'POST',{selection:'manual',credential_id:credentialID});
  assert.equal(result.status,409,result.raw);assert.equal(result.data.installation_recovery.reason,scenario==='single-use'?'credentials_unavailable':'credentials_'+scenario);assert.equal(calls,0);
  const audit=f.db.get<any>('SELECT * FROM machine_installation_selections WHERE id=?',result.data.installation_recovery.selection_id);assert.equal(audit.mode,'manual');assert.equal(audit.status,'failed');assert.equal(audit.selected_credential_id,'');
 }
});

test('invalid SSH check output does not suggest root, while mixed account failures retain confirmed privilege diagnosis',async t=>{
 for(const scenario of ['invalid-response','mixed'] as const){
  const f=await fixture(t,{},async input=>{if(scenario==='invalid-response')return {stdout:'incomplete SSH output',stderr:'',stages:[]};if(input.machine.username==='root')return {stdout:checkOutput.replace('privilege_state=root','privilege_state=unavailable').replace('install_privilege=1','install_privilege=0'),stderr:'',stages:[]};throw new SSHError('ssh_failed')}),h=await host(f,'diagnosis-'+scenario);
  const root=await f.rawRequest(`/machines/${h.id}/accounts`,'POST',{username:'root'});await f.rawRequest(`/machines/${h.id}/accounts/${root.data.id}/credentials`,'POST',{method:'password',secret:'root-secret',retention:'temporary'});
  const result=await f.rawRequest(`/machines/${h.id}/installation-preflight`,'POST',{selection:'auto'});assert.equal(result.status,200,result.raw);assert.equal(result.data.ready,false);
  assert.equal(result.data.installation_recovery.reason,scenario==='invalid-response'?'check_failed':'insufficient_privilege');
  if(scenario==='invalid-response'){assert.equal(result.data.error_code,'invalid_response');assert.equal(result.data.permission_recovery,undefined);assert.equal(result.data.installation_selection.attempts.length,1)}
  else {assert.equal(result.data.installation_selection.attempts.length,2);assert.equal(result.data.installation_selection.attempts[0].privilege_state,'unavailable');assert.equal(result.data.error_code,'ssh_failed')}
 }
});

test('credential policies default both login methods to permanent while preserving explicit finite API limits', async t => {
 const f=await fixture(t), h=await host(f,'retention-policy');
 const original=credentialRow(f,h.credential);
 assert.equal(original.retention,'temporary');assert.equal(original.policy_source,'explicit');
 assert.equal(Date.parse(original.expires_at)-Date.parse(original.created_at),3_600_000);
 for(const method of ['ssh_key','password']) {
  const secret=method==='ssh_key'?h.key:'managed-password';
  const add=(body:any)=>f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method,secret:method==='ssh_key'?fixturePrivateKey():secret,...body});
  for(const body of [
   {retention:'managed'},{confirm_managed:false},{confirm_managed:'true'},
   {retention:'managed',confirm_managed:true,expires_in_seconds:31_536_001},
   {retention:'temporary',expires_in_seconds:59},{retention:'temporary',expires_in_seconds:3601},
   {retention:'none'},{retention:'unknown'},{retention:null},{retention:'temporary',confirm_managed:true},
   {confirm_managed:true,confirm_permanent:true},{confirm_managed:true,confirm_permanent:'true'},
  ]) assert.equal((await add(body)).status,400,method+JSON.stringify(body));
  const managed=await add({confirm_managed:true});assert.equal(managed.status,201,managed.raw);
  const saved=credentialRow(f,managed.data.credential_id);assert.equal(saved.retention,'managed');assert.equal(saved.policy_source,'default');
  assert.equal(Date.parse(saved.expires_at)-Date.parse(saved.created_at),21_600_000);
  assert.equal(method==='password'?saved.secret_fingerprint:'', '');
  const explicit=await add({retention:'managed',confirm_managed:true});assert.equal(explicit.status,201,explicit.raw);assert.equal(explicit.data.policy_source,'explicit');assert.equal(Date.parse(explicit.data.expires_at)-now.getTime(),21_600_000);
  for(const seconds of [60,31_536_000]) assert.equal((await add({retention:'managed',confirm_managed:true,expires_in_seconds:seconds})).status,201);
  const temporary=await add({retention:'temporary'});assert.equal(temporary.status,201,temporary.raw);assert.equal(Date.parse(temporary.data.expires_at)-now.getTime(),method==='password'?900_000:3_600_000);
  if(method==='password') {const oneTime=await add({retention:'one_time'});assert.equal(oneTime.status,201,oneTime.raw);assert.equal(Date.parse(oneTime.data.expires_at)-now.getTime(),900_000);assert.equal(oneTime.data.secret_fingerprint,'')}
  else assert.equal((await add({retention:'one_time'})).status,400);
 }
 for(const body of [{method:'manual_script'},{method:'manual_script',secret:'must-not-be-saved'},{method:'manual_script',retention:'managed',confirm_managed:true}]) assert.equal((await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',body)).status,400);
});

test('permanent passwords and keys need no extra consent and never accept a finite deadline',async t=>{
 const f=await fixture(t),h=await host(f,'permanent-consent');
 for(const method of ['ssh_key','password']) {
  const secret=method==='ssh_key'?h.key:'permanent-password';
  const add=(body:any)=>f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method,secret:method==='ssh_key'?fixturePrivateKey():secret,retention:'permanent',...body});
  for(const body of [{confirm_permanent:false},{confirm_permanent:'true'},{confirm_managed:true},{confirm_permanent:true,confirm_managed:true},{confirm_permanent:true,expires_in_seconds:21600},{confirm_permanent:true,expires_in_seconds:null}]) assert.equal((await add(body)).status,400,method+JSON.stringify(body));
  const added=await add({confirm_permanent:true});assert.equal(added.status,201,added.raw);assert.equal(added.data.retention,'permanent');assert.equal(added.data.expires_at,'');assert.match(added.data.warning,/永久保存/);assert.match(added.data.warning,/可随时撤销/);
  const stored=credentialRow(f,added.data.credential_id);assert.equal(stored.expires_at,'');assert.notEqual(stored.secret_encrypted,'');assert.ok(!added.raw.includes(secret));
  if(method==='password')assert.equal(stored.secret_fingerprint,'');
 }
});

test('permanent credentials survive years of cleanup and restart, then revocation closes terminals and cancels plans',async t=>{
 t.mock.timers.enable({apis:['setInterval']});
 for(const method of ['ssh_key','password']) {
  let clock=now;const f=await fixture(t,{now:()=>clock}),h=await host(f,'permanent-lifecycle-'+method);
  await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${h.credential}`,'DELETE');
  const secret=method==='ssh_key'?fixturePrivateKey():'permanent-lifecycle-password';
  const added=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method,secret,retention:'permanent',confirm_permanent:true});assert.equal(added.status,201,added.raw);const cid=added.data.credential_id;
  clock=new Date('2036-10-19T00:00:00.000Z');t.mock.timers.tick(30_000);
  const restarted=registerManagedMachines({...f.deps,router:new Router()});t.after(()=>restarted.close?.());
  assert.notEqual(credentialRow(f,cid).secret_encrypted,'');assert.equal(credentialRow(f,cid).clear_reason,'');
  const summary=f.machines.get(h.id);assert.equal(summary.active_credential_count,1);assert.equal(summary.active_reusable_ssh_credential_count,1);assert.equal(summary.capabilities.deploy_agent.available,true);
  assert.deepEqual(f.machines.assistantGet(h.id).ssh_credentials,[{id:cid,account_id:f.accountID(h.id),username:'deploy',account_revision:1,method,expires_at:''}]);
  assert.equal((await f.request(`/machines/${h.id}`,'DELETE')).status,409);
  const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{});assert.equal(checked.status,200,checked.raw);
  const planned=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:checked.data.id,credential_id:cid,version:'0.1.0',arch:'amd64'});assert.equal(planned.status,201,planned.raw);assert.equal(planned.data.plan.credential.expires_at,'');
  let invalidated=0;const lease=f.machines.acquireTerminal(h.id,cid,()=>{invalidated++;lease.release()});assert.equal(lease.valid(),true);
  t.mock.timers.tick(30_000);assert.equal(lease.valid(),true);assert.equal(invalidated,0);
  assert.equal((await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${cid}`,'DELETE')).status,200);
  assert.equal(invalidated,1);assert.equal(lease.valid(),false);assert.equal(lease.privateKey,'');assert.equal(lease.password,'');
  assert.equal(credentialRow(f,cid).secret_encrypted,'');assert.equal(credentialRow(f,cid).clear_reason,'revoked');
  assert.equal(f.db.get<any>('SELECT status FROM machine_deployments WHERE id=?',planned.data.id)?.status,'cancelled');
  assert.equal(f.machines.get(h.id).active_credential_count,0);assert.deepEqual(f.machines.assistantGet(h.id).ssh_credentials,[]);
  assert.equal((await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:cid})).status,409);
  assert.equal((await f.request(`/machines/${h.id}`,'DELETE')).status,200);
 }
});

test('malformed finite deadlines and inconsistent permanent rows are invalid on every credential path',async t=>{
 for(const [retention,expires] of [['managed','not-a-date'],['temporary',''],['one_time','invalid'],['permanent','2036-10-19T00:00:00.000Z'],['unknown','2036-10-19T00:00:00.000Z']]) {
  const f=await fixture(t),h=await host(f,'invalid-deadline');
  f.db.run('UPDATE machine_credentials SET retention=?,expires_at=? WHERE id=?',retention,expires,h.credential);
  const summary=f.machines.get(h.id);assert.equal(summary.active_credential_count,0);assert.equal(summary.capabilities.terminal.available,false);
  assert.equal(credentialRow(f,h.credential).secret_encrypted,'');assert.equal(credentialRow(f,h.credential).clear_reason,'expired');
  assert.deepEqual(f.machines.assistantGet(h.id).ssh_credentials,[]);
  assert.equal((await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:h.credential})).status,409);
  assert.throws(()=>f.machines.acquireTerminal(h.id,h.credential,()=>{}));assert.equal(f.sshInput,undefined);
  assert.equal((await f.request(`/machines/${h.id}`,'DELETE')).status,200);
 }
});

test('revocation clears the envelope idempotently, closes a lease and keeps secret-free metadata', async t => {
 let clock=now;const f=await fixture(t,{now:()=>clock}), h=await host(f,'revoke-clear');
 const other=await host(f,'revoke-other');let invalidated=0;
 const lease=f.machines.acquireTerminal(h.id,h.credential,()=>{invalidated++;lease.release()});
 assert.equal(lease.valid(),true);assert.equal(f.machines.get(h.id).capabilities.terminal.reason,'host_busy');
 f.user.role='member';assert.equal((await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${h.credential}`,'DELETE')).status,403);assert.notEqual(credentialRow(f,h.credential).secret_encrypted,'');
 for(const path of [`/machines/${h.id}`,`/machines/${h.id}/accounts`]) assert.equal((await f.request(path)).status,403);
 f.user.role='admin';assert.equal((await f.request(`/machines/${other.id}/accounts/${f.accountID(other.id)}/credentials/${h.credential}`,'DELETE')).status,404);
 assert.equal((await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${h.credential}`,'DELETE')).status,200);
 assert.equal(lease.valid(),false);assert.equal(lease.privateKey,'');assert.equal(invalidated,1);
 const cleared=credentialRow(f,h.credential);assert.equal(cleared.secret_encrypted,'');assert.equal(cleared.clear_reason,'revoked');assert.equal(cleared.secret_cleared_at,now.toISOString());
 clock=new Date(now.getTime()+2000);assert.equal((await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${h.credential}`,'DELETE')).status,200);
 assert.equal(credentialRow(f,h.credential).secret_cleared_at,cleared.secret_cleared_at);assert.equal(credentialEvents(f,h.credential).filter(e=>e.event==='revoked').length,1);
 const exposed=(await f.request(`/machines/${h.id}`)).raw+JSON.stringify(credentialEvents(f,h.credential))+JSON.stringify(f.machines.assistantGet(h.id));
 assert.ok(!exposed.includes(h.key));assert.ok(!exposed.includes('secret_encrypted'));assert.ok(!JSON.stringify(credentialEvents(f,h.credential)).includes('secret_fingerprint'));
 assert.equal(credentialEvents(f,h.credential).find(e=>e.event==='revoked')?.actor_id,'admin');
});

test('timer clears expired secrets and pending plans without reads, invalidates leases, and stops on close', async t => {
 t.mock.timers.enable({apis:['setInterval']});let clock=now;
 const f=await fixture(t,{now:()=>clock}), h=await host(f,'timer-expiry');
 const check=await f.request(`/machines/${h.id}/ssh-check`,'POST',{});
 const planned=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:check.data.id,credential_id:h.credential,version:'0.1.0',arch:'amd64'});
 f.db.run('UPDATE machine_credentials SET expires_at=? WHERE id=?',new Date(now.getTime()+60_000).toISOString(),h.credential);
 let invalidated=0;const lease=f.machines.acquireTerminal(h.id,h.credential,()=>{invalidated++;lease.release()});
 clock=new Date(now.getTime()+59_999);t.mock.timers.tick(30_000);assert.notEqual(credentialRow(f,h.credential).secret_encrypted,'');assert.equal(lease.valid(),true);
 clock=new Date(now.getTime()+60_000);t.mock.timers.tick(30_000);
 assert.equal(credentialRow(f,h.credential).secret_encrypted,'');assert.equal(credentialRow(f,h.credential).clear_reason,'expired');assert.equal(invalidated,1);assert.equal(lease.valid(),false);
 assert.equal(f.db.get<any>('SELECT status FROM machine_deployments WHERE id=?',planned.data.id)?.status,'cancelled');
 assert.equal(credentialEvents(f,h.credential).filter(e=>e.event==='expired').length,1);
 const later=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method:'ssh_key',secret:fixturePrivateKey(),expires_in_seconds:60,retention:'temporary'});assert.equal(later.status,201);
 f.machines.close?.();clock=new Date(clock.getTime()+60_000);t.mock.timers.tick(60_000);
 assert.notEqual(credentialRow(f,later.data.credential_id).secret_encrypted,'','closed module no longer runs cleanup');
});

test('using an expired credential clears it immediately before any SSH attempt', async t => {
 let clock=now;const f=await fixture(t,{now:()=>clock}), h=await host(f,'expiry-use');
 clock=new Date(now.getTime()+3_600_000);
 const attempt=await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:h.credential});assert.equal(attempt.status,409);assert.match(attempt.raw,/过期/);assert.equal(f.sshInput,undefined);
 assert.equal(credentialRow(f,h.credential).secret_encrypted,'');assert.equal(credentialRow(f,h.credential).clear_reason,'expired');
 assert.equal(f.machines.get(h.id).active_ssh_key_count,0);assert.equal(f.machines.get(h.id).capabilities.deploy_agent.reason,'reusable_ssh_credential_required');
});

test('password failures, cancellation and unused terminal closure consume and erase the password', async t => {
 for(const outcome of ['failed','cancelled','terminal']){
  const f=await fixture(t,{},async()=>{throw new SSHError('authentication_failed')}),h=await host(f,'password-'+outcome);
  const added=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method:'password',secret:'one-use-'+outcome,retention:'one_time'});const cid=added.data.credential_id;
  if(outcome==='terminal') { const lease=f.machines.acquireTerminal(h.id,cid,()=>{});assert.equal(lease.valid(),true);lease.release();assert.equal(lease.password,'');assert.equal(lease.valid(),false); }
  else { const abort=new AbortController();if(outcome==='cancelled')abort.abort();const result=await f.machines.checkSSH(h.id,{credential_id:cid},f.user.id,abort.signal);assert.equal(result.error_code,outcome==='cancelled'?'cancelled':'authentication_failed'); }
  const saved=credentialRow(f,cid);assert.equal(saved.secret_encrypted,'');assert.equal(saved.clear_reason,'consumed');assert.ok(saved.revoked_at);assert.equal(credentialEvents(f,cid).filter(e=>e.event==='consumed').length,1);
 }
});

test('capabilities allow automatic identity discovery and distinguish credentials and busy state', async t => {
 const f=await fixture(t);const made=await f.request('/machines','POST',{name:'capabilities',address:'host.example.com'}),mid=made.data.id;
 let machine=f.machines.get(mid);assert.equal(machine.connection_method,'direct_ssh');assert.equal(machine.capabilities.terminal.reason,'ssh_credential_required');assert.equal(machine.ssh_recovery_available,false);
 await f.request(`/machines/${mid}`,'PUT',{connection_method:'direct_ssh'});assert.equal(f.machines.get(mid).capabilities.ssh_check.reason,'ssh_credential_required');
 await f.request(`/machines/${mid}`,'PUT',{fixture_host_pin:'SHA256:abcdefghijklmnop'});
 const script=await f.request(`/machines/${mid}/accounts/${f.accountID(mid)}/credentials`,'POST',{method:'manual_script'});assert.equal(script.status,400);
 machine=f.machines.get(mid);assert.equal(machine.active_credential_count,0);assert.equal(machine.active_ssh_credential_count,0);assert.equal(machine.capabilities.terminal.reason,'ssh_credential_required');assert.equal(machine.capabilities.deploy_agent.reason,'reusable_ssh_credential_required');
 const password=await f.request(`/machines/${mid}/accounts/${f.accountID(mid)}/credentials`,'POST',{method:'password',secret:'temporary',retention:'one_time'});const pid=password.data.credential_id;
 machine=f.machines.get(mid);assert.equal(machine.active_ssh_credential_count,1);assert.equal(machine.active_ssh_key_count,0);assert.equal(machine.active_reusable_ssh_credential_count,0);assert.equal(machine.ssh_recovery_available,true);assert.equal(machine.capabilities.terminal.available,true);assert.equal(machine.capabilities.ssh_check.available,true);assert.equal(machine.capabilities.deploy_agent.reason,'reusable_ssh_credential_required');
 const lease=f.machines.acquireTerminal(mid,pid,()=>{});for(const value of Object.values(f.machines.get(mid).capabilities)) assert.equal(value.reason,'host_busy');lease.release();
 const key=await f.request(`/machines/${mid}/accounts/${f.accountID(mid)}/credentials`,'POST',{method:'ssh_key',secret:fixturePrivateKey(),retention:'temporary'});
 machine=f.machines.get(mid);assert.equal(machine.active_ssh_key_count,1);assert.equal(machine.capabilities.deploy_agent.available,true);
 await f.request(`/machines/${mid}/accounts/${f.accountID(mid)}/credentials/${key.data.credential_id}`,'DELETE');assert.equal(f.machines.get(mid).ssh_recovery_available,false);
});

test('Agent activation clears only its own temporary secrets, preserves managed and permanent logins, and cancels spare plans', async t => {
 const f=await fixture(t),h=await host(f,'activated-policy'),other=await host(f,'activation-other');
 const managed=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method:'ssh_key',secret:fixturePrivateKey(),retention:'managed',confirm_managed:true});
 const legacy=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method:'ssh_key',secret:fixturePrivateKey(),retention:'managed',confirm_managed:true});f.db.run("UPDATE machine_credentials SET policy_source='legacy' WHERE id=?",legacy.data.credential_id);
 const permanentKey=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method:'ssh_key',secret:fixturePrivateKey(),retention:'permanent',confirm_permanent:true});assert.equal(permanentKey.status,201,permanentKey.raw);
 const permanentPassword=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method:'password',secret:'permanent-activation-password',retention:'permanent',confirm_permanent:true});assert.equal(permanentPassword.status,201,permanentPassword.raw);
 const managedPassword=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method:'password',secret:'managed-activation-password',confirm_managed:true});assert.equal(managedPassword.status,201,managedPassword.raw);
 const temporary=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method:'ssh_key',secret:fixturePrivateKey(),retention:'temporary'});
 const password=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method:'password',secret:'activation-password',retention:'one_time'});
 const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:h.credential});
 const input={check_id:checked.data.id,credential_id:h.credential,version:'0.1.0',arch:'amd64'};
 const first=await f.request(`/machines/${h.id}/deployments/plan`,'POST',input),second=await f.request(`/machines/${h.id}/deployments/plan`,'POST',input);
 const applied=await f.request(`/machines/${h.id}/deployments/${first.data.id}/apply`,'POST',{confirm:true});assert.equal(applied.status,200,applied.raw);
 for(const cid of [h.credential,temporary.data.credential_id,password.data.credential_id]){assert.equal(credentialRow(f,cid).secret_encrypted,'');assert.equal(credentialRow(f,cid).clear_reason,'agent_activated');assert.equal(credentialEvents(f,cid).filter(e=>e.event==='agent_activated').length,1);}
 for(const cid of [managed.data.credential_id,legacy.data.credential_id,permanentKey.data.credential_id,permanentPassword.data.credential_id,managedPassword.data.credential_id,other.credential]){assert.notEqual(credentialRow(f,cid).secret_encrypted,'');assert.equal(credentialRow(f,cid).clear_reason,'');}
 assert.equal(f.db.get<any>('SELECT status FROM machine_deployments WHERE id=?',first.data.id)?.status,'succeeded');assert.equal(f.db.get<any>('SELECT status FROM machine_deployments WHERE id=?',second.data.id)?.status,'cancelled');
 assert.equal(f.machines.get(h.id).agent_id,'agent-1');assert.equal(f.machines.get(h.id).active_ssh_key_count,3);assert.equal(f.machines.get(h.id).active_reusable_ssh_credential_count,5);
});

test('without active enrollment proof, failed installation retains an unexpired temporary key for retry', async t => {
 const f=await fixture(t),h=await host(f,'activation-proof');f.agentCredentials.enrollmentStatus=()=>({status:'pending',agent_id:''});
 const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:h.credential});
 const planned=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:checked.data.id,credential_id:h.credential,version:'0.1.0',arch:'amd64'});
 const applied=await f.request(`/machines/${h.id}/deployments/${planned.data.id}/apply`,'POST',{confirm:true});assert.equal(applied.status,502);assert.equal(f.machines.get(h.id).agent_id,'');assert.notEqual(credentialRow(f,h.credential).secret_encrypted,'');assert.equal(credentialRow(f,h.credential).clear_reason,'');
 assert.equal((await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:h.credential})).status,200);
});

test('expiry clears database secrets but leaves a bounded running install intact while cancelling only pending plans', async t => {
 t.mock.timers.enable({apis:['setInterval']});let clock=now;let entered!:()=>void,finish!:()=>void;
 const started=new Promise<void>(resolve=>{entered=resolve}),gate=new Promise<void>(resolve=>{finish=resolve});
 const f=await fixture(t,{now:()=>clock},async input=>{if(input.enrollmentToken){entered();await gate;}return {stdout:input.enrollmentToken?'installed':checkOutput,stderr:'',stages:[]}}),h=await host(f,'running-expiry');
 f.db.run('UPDATE machine_credentials SET expires_at=? WHERE id=?',new Date(now.getTime()+60_000).toISOString(),h.credential);
 const check=await f.request(`/machines/${h.id}/ssh-check`,'POST',{}),input={check_id:check.data.id,credential_id:h.credential,version:'0.1.0',arch:'amd64'};
 const running=await f.request(`/machines/${h.id}/deployments/plan`,'POST',input),pending=await f.request(`/machines/${h.id}/deployments/plan`,'POST',input);
 const application=f.request(`/machines/${h.id}/deployments/${running.data.id}/apply`,'POST',{confirm:true});await started;
 clock=new Date(now.getTime()+60_000);t.mock.timers.tick(30_000);
 assert.equal(credentialRow(f,h.credential).secret_encrypted,'');assert.equal(credentialRow(f,h.credential).clear_reason,'expired');assert.equal(f.db.get<any>('SELECT status FROM machine_deployments WHERE id=?',running.data.id)?.status,'running');assert.equal(f.db.get<any>('SELECT status FROM machine_deployments WHERE id=?',pending.data.id)?.status,'cancelled');assert.equal(f.machines.get(h.id).capabilities.deploy_agent.reason,'host_busy');
 finish();const completed=await application;assert.equal(completed.status,200,completed.raw);assert.equal(f.db.get<any>('SELECT status FROM machine_deployments WHERE id=?',running.data.id)?.status,'succeeded');assert.equal(credentialRow(f,h.credential).clear_reason,'expired');
});

const probeOutput=(agentID='node-known',removed=false,options:{running?:boolean;lock?:boolean;complete?:boolean;managed?:boolean;identity?:string;purged?:boolean;unsafe?:boolean;operation?:boolean;digest?:string}={})=>`LMREMOVE=1\nagent_id=${options.purged||options.identity&&options.identity!=='valid'?'-':agentID}\nidentity_state=${options.purged?'missing':options.identity||'valid'}\nidentity_sha256=${options.purged||options.identity==='missing'?'-':'c'.repeat(64)}\nprogram_sha256=${options.digest||(removed?'b':'a').repeat(64)}\ninstallation=${removed?'absent':'present'}\nprogram_complete=${options.complete??!removed?1:0}\nunit_managed=${options.managed===false?0:1}\nservice_running=${options.running??!removed?1:0}\nlifecycle_locked=${options.lock?1:0}\noperation_lock=${options.operation?1:0}\npaths_safe=${options.unsafe?0:1}\nconfig_present=${options.purged?0:1}\ndata_present=${options.purged?0:1}\nagent_state_present=${options.purged?0:1}\nbusiness_data_retained=0\nhelper_present=0\n`;
async function uninstallHost(f:Awaited<ReturnType<typeof fixture>>,linked=true){
 const h=await host(f,'uninstall-'+Math.random().toString(36).slice(2));
 f.db.exec("CREATE TABLE IF NOT EXISTS agent_credentials(id TEXT PRIMARY KEY,agent_id TEXT,audience TEXT,revoked_at TEXT,revoke_reason TEXT DEFAULT '')");
 f.db.run("INSERT INTO agent_credentials(id,agent_id,audience) VALUES(?,?,?)",'node-control','node-known','control');
 f.db.run("INSERT INTO agent_credentials(id,agent_id,audience) VALUES(?,?,?)",'node-data','node-known','data');
 f.db.exec("CREATE TABLE IF NOT EXISTS agent_enrollments(id TEXT PRIMARY KEY,agent_id TEXT,machine_id TEXT,status TEXT)");
 f.db.run("INSERT INTO agent_enrollments VALUES('known-enrollment','node-known',?,'active')",h.id);
 if(linked)f.db.run("UPDATE managed_machines SET agent_id='node-known' WHERE id=?",h.id);
 const check=await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:h.credential});assert.equal(check.status,200,check.raw);
 return {...h,check:check.data.id};
}
const uninstallPlan=(f:Awaited<ReturnType<typeof fixture>>,h:{id:string;credential:string;check:string})=>f.request(`/machines/${h.id}/uninstallations/plan`,'POST',{check_id:h.check,credential_id:h.credential});

test('forced uninstall preserves historical unknown work and still rejects new work or remote locks',async t=>{
 let removed=false,lock=false;
 const f=await fixture(t,{},async input=>{
  if(input.command.includes('systemctl stop'))removed=true;
  return {stdout:input.command.includes('LMREMOVE')?probeOutput('node-known',removed,{lock}):checkOutput,stderr:'',stages:[]};
 },true);
 const h=await uninstallHost(f);
 f.db.exec('CREATE TABLE agent_jobs(id TEXT,agent_id TEXT,state TEXT)');
 f.db.run("INSERT INTO agent_jobs VALUES('old-inspection','node-known','unknown')");
 assert.equal((await uninstallPlan(f,h)).status,409);
 const path=`/machines/${h.id}/uninstallations/plan`,input={check_id:h.check,credential_id:h.credential,mode:'standard',force_unknown:true,force_reason:'Checked host; inspection is no longer running'};
 lock=true;assert.equal((await f.request(path,'POST',input)).status,409,'remote lifecycle lock blocks force planning');lock=false;
 const planned=await f.request(path,'POST',input);assert.equal(planned.status,201,planned.raw);
 assert.deepEqual(planned.data.plan.force_unknown.blockers,[{kind:'agent_job',id:'old-inspection',state:'unknown'}]);
 const applyPath=`/machines/${h.id}/uninstallations/${planned.data.id}/apply`;
 f.db.run("INSERT INTO agent_jobs VALUES('new-inspection','node-known','unknown')");
 assert.equal((await f.request(applyPath,'POST',{confirm:true})).status,409);
 f.db.run("DELETE FROM agent_jobs WHERE id='new-inspection'");
 const applied=await f.request(applyPath,'POST',{confirm:true});assert.equal(applied.status,200,applied.raw);
 assert.equal(applied.data.status,'succeeded');
 assert.equal(f.db.get<any>("SELECT state FROM agent_jobs WHERE id='old-inspection'")?.state,'unknown');
});

test('forced uninstall reconciliation accepts later resolution of the reviewed old job',async t=>{
 let removed=false,destructive=0;
 const f=await fixture(t,{},async input=>{
  if(input.command.includes('systemctl stop')){destructive++;removed=true;throw new SSHError('timed_out');}
  return {stdout:input.command.includes('LMREMOVE')?probeOutput('node-known',removed):checkOutput,stderr:'',stages:[]};
 },true);
 const h=await uninstallHost(f);
 f.db.exec('CREATE TABLE agent_jobs(id TEXT,agent_id TEXT,state TEXT)');
 f.db.run("INSERT INTO agent_jobs VALUES('old-inspection','node-known','unknown')");
 const planned=await f.request(`/machines/${h.id}/uninstallations/plan`,'POST',{check_id:h.check,credential_id:h.credential,mode:'standard',force_unknown:true,force_reason:'Reviewed historical inspection'});
 assert.equal(planned.status,201,planned.raw);
 const path=`/machines/${h.id}/uninstallations/${planned.data.id}`;
 assert.equal((await f.request(path+'/apply','POST',{confirm:true})).status,502);
 f.db.run("UPDATE agent_jobs SET state='failed' WHERE id='old-inspection'");
 const reconciled=await f.request(path+'/reconcile','POST',{});
 assert.equal(reconciled.status,200,reconciled.raw);
 assert.equal(reconciled.data.status,'succeeded');
 assert.equal(destructive,1);
});

test('uninstall probes and removal record use in both the host binding and shared credential library',async t=>{
 let clock=now,removed=false;
 const f=await fixture(t,{now:()=>clock},async input=>{if(input.command.includes('systemctl stop'))removed=true;return {stdout:input.command.includes('LMREMOVE')?probeOutput('node-known',removed):checkOutput,stderr:'',stages:[]};});
 const h=await uninstallHost(f);
 const source=f.db.get<any>('SELECT connection_credential_id FROM machine_credentials WHERE id=?',h.credential)!.connection_credential_id;
 const used=()=>({binding:f.db.get<any>('SELECT last_used_at FROM machine_credentials WHERE id=?',h.credential)!.last_used_at,source:f.db.get<any>('SELECT last_used_at FROM connection_credentials WHERE id=?',source)!.last_used_at});
 assert.deepEqual(used(),{binding:clock.toISOString(),source:clock.toISOString()});
 clock=new Date(clock.getTime()+1000);const planned=await uninstallPlan(f,h);assert.equal(planned.status,201,planned.raw);
 assert.deepEqual(used(),{binding:clock.toISOString(),source:clock.toISOString()});
 clock=new Date(clock.getTime()+1000);const applied=await f.request(`/machines/${h.id}/uninstallations/${planned.data.id}/apply`,'POST',{confirm:true});assert.equal(applied.status,200,applied.raw);
 assert.deepEqual(used(),{binding:clock.toISOString(),source:clock.toISOString()});
});

test('fixed uninstall plan is reviewed, preserves data, revokes both node credentials and retains history',async t=>{
 let removed=false, destructive=0;const f=await fixture(t,{},async input=>{
  if(input.command.includes('systemctl stop')){destructive++;removed=true;return {stdout:probeOutput('node-known',removed),stderr:'',stages:[]};}
  return {stdout:input.command.includes('LMREMOVE')?probeOutput('node-known',removed):checkOutput,stderr:'',stages:[]};
 });
 const h=await uninstallHost(f),planned=await uninstallPlan(f,h);assert.equal(planned.status,201,planned.raw);assert.equal(destructive,0);assert.equal(planned.data.plan.agent_id,'node-known');
 assert.equal((await f.request(`/machines/${h.id}`,'PUT',{name:'blocked'})).status,409);
 assert.equal((await f.request(`/machines/${h.id}`,'DELETE')).status,409);
 assert.equal((await f.request(`/machines/${h.id}/uninstallations/${planned.data.id}/apply`,'POST',{})).status,400);
 const result=await f.request(`/machines/${h.id}/uninstallations/${planned.data.id}/apply`,'POST',{confirm:true});assert.equal(result.status,200,result.raw);assert.equal(result.data.status,'succeeded');assert.equal(result.data.receipt.revoked_credentials,2);assert.equal(result.data.receipt.data_retained,true);assert.equal(destructive,1);
 assert.equal(f.db.all<any>("SELECT * FROM agent_credentials WHERE revoked_at IS NOT NULL").length,2);
 assert.equal(f.db.get<any>("SELECT state FROM agent_lifecycle WHERE agent_id='node-known'")?.state,'removed');
 assert.equal(f.db.all("SELECT * FROM agent_lifecycle_events WHERE agent_id='node-known'").length,1);
 const detail=await f.request(`/machines/${h.id}`);assert.equal(detail.data.machine.agent_status,'removed');assert.equal(detail.data.uninstallations.length,1);
 assert.equal((await f.request(`/machines/${h.id}/uninstallations/${planned.data.id}/apply`,'POST',{confirm:true})).status,409);assert.equal(destructive,1);
});

test('managed and permanent logins authenticate fixed uninstall probes and removal without consuming secrets',async t=>{
 for(const retention of ['managed','permanent']) for(const method of ['password','ssh_key']) {
  const calls:any[]=[];let removed=false;
  const f=await fixture(t,{},async input=>{calls.push(input);if(input.command.includes('systemctl stop'))removed=true;return {stdout:input.command.includes('LMREMOVE')?probeOutput('node-known',removed):checkOutput,stderr:'',stages:[]}});
  const h=await uninstallHost(f);await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${h.credential}`,'DELETE');
  const secret=method==='ssh_key'?h.key:'retained-uninstall-password';
  const added=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method,secret,retention,...retention==='permanent'?{confirm_permanent:true}:{confirm_managed:true}});assert.equal(added.status,201,added.raw);
  const cid=added.data.credential_id,checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:cid});assert.equal(checked.status,200,checked.raw);
  assert.equal(f.machines.get(h.id).active_ssh_key_count,method==='ssh_key'?1:0);assert.equal(f.machines.get(h.id).capabilities.uninstall_agent.available,true);
  const planned=await uninstallPlan(f,{...h,credential:cid,check:checked.data.id});assert.equal(planned.status,201,planned.raw);
  const applied=await f.request(`/machines/${h.id}/uninstallations/${planned.data.id}/apply`,'POST',{confirm:true});assert.equal(applied.status,200,applied.raw);assert.equal(applied.data.status,'succeeded');
  assert.ok(calls.filter(call=>call.command.includes('LMAGENT')).every(call=>method==='ssh_key'?call.privateKey===secret&&!call.password:call.password===secret&&call.privateKey===''));
  assert.ok(!planned.raw.includes(secret));assert.ok(!applied.raw.includes(secret));assert.notEqual(credentialRow(f,cid).secret_encrypted,'');assert.equal(credentialRow(f,cid).clear_reason,'');
 }
});

test('unbound host must prove registered remote node and cannot uninstall a different or busy node',async t=>{
 let observed='node-known';const f=await fixture(t,{},async input=>({stdout:input.command.includes('LMREMOVE')?probeOutput(observed):checkOutput,stderr:'',stages:[]}));
 const h=await uninstallHost(f,false);observed='unregistered';assert.equal((await uninstallPlan(f,h)).status,409);
 observed='node-known';const good=await uninstallPlan(f,h);assert.equal(good.status,201,good.raw);assert.equal(f.machines.get(h.id).agent_id,'');
 await f.request(`/machines/${h.id}/uninstallations/${good.data.id}/cancel`,'POST',{});
 f.db.exec("CREATE TABLE agent_jobs(id TEXT,agent_id TEXT,state TEXT)");
 // An unclaimed queued job has no side effects and is fenced when claimed;
 // maintenance planning may proceed. Claimed/running/unknown work stays busy.
 f.db.run('INSERT INTO agent_jobs VALUES(?,?,?)','job','node-known','queued');
 const deferred=await uninstallPlan(f,h);assert.equal(deferred.status,201,deferred.raw);
 assert.equal((await f.request(`/machines/${h.id}/uninstallations/${deferred.data.id}/cancel`,'POST',{})).status,200);
 f.db.run('DELETE FROM agent_jobs');
 for(const state of ['leased','accepted','preflighting','staging','activating','verifying','unknown']){
  f.db.run('INSERT INTO agent_jobs VALUES(?,?,?)','job','node-known',state);assert.equal((await uninstallPlan(f,h)).status,409,state);f.db.run('DELETE FROM agent_jobs');
 }
 f.db.run("UPDATE managed_machines SET agent_id='different-agent' WHERE id=?",h.id);assert.equal((await uninstallPlan(f,h)).status,409);
});

test('unknown uninstall never blindly retries and read-only reconcile can complete actual removal',async t=>{
 let removed=false,destructive=0;const f=await fixture(t,{},async input=>{
  if(input.command.includes('systemctl stop')){destructive++;removed=true;throw new SSHError('timed_out');}
  return {stdout:input.command.includes('LMREMOVE')?probeOutput('node-known',removed):checkOutput,stderr:'',stages:[]};
 });
 const h=await uninstallHost(f),planned=await uninstallPlan(f,h);
 const apply=()=>f.request(`/machines/${h.id}/uninstallations/${planned.data.id}/apply`,'POST',{confirm:true});
 assert.equal((await apply()).status,502);assert.equal(f.db.get<any>('SELECT status FROM machine_uninstallations WHERE id=?',planned.data.id)?.status,'unknown');
 assert.equal(f.db.all('SELECT id FROM agent_credentials WHERE revoked_at IS NOT NULL').length,0);
 assert.equal((await apply()).status,409);assert.equal((await uninstallPlan(f,h)).status,409);assert.equal(destructive,1);
 const reconciled=await f.request(`/machines/${h.id}/uninstallations/${planned.data.id}/reconcile`,'POST',{});assert.equal(reconciled.status,200,reconciled.raw);assert.equal(reconciled.data.status,'succeeded');assert.equal(destructive,1);
});

test('reconcile fails closed on lock or partial state and can release a verified unchanged running node',async t=>{
 let state:{removed:boolean;running:boolean;lock:boolean;complete:boolean}={removed:false,running:true,lock:false,complete:true};
 const f=await fixture(t,{},async input=>{
  if(input.command.includes('systemctl stop'))throw new SSHError('timed_out');
  return {stdout:input.command.includes('LMREMOVE')?probeOutput('node-known',state.removed,state):checkOutput,stderr:'',stages:[]};
 });
 const h=await uninstallHost(f),planned=await uninstallPlan(f,h);
 await f.request(`/machines/${h.id}/uninstallations/${planned.data.id}/apply`,'POST',{confirm:true});
 const reconcile=()=>f.request(`/machines/${h.id}/uninstallations/${planned.data.id}/reconcile`,'POST',{});
 state.lock=true;assert.equal((await reconcile()).status,409);state.lock=false;state.complete=false;state.running=false;assert.equal((await reconcile()).status,409);
 state.complete=true;state.running=true;const restored=await reconcile();assert.equal(restored.status,200,restored.raw);assert.equal(restored.data.status,'failed');assert.equal(restored.data.receipt.credentials_revoked,false);
 assert.equal(f.db.all('SELECT id FROM agent_credentials WHERE revoked_at IS NOT NULL').length,0);
 assert.equal((await uninstallPlan(f,h)).status,201);
});

test('uninstall rejects members, changed identities, expired plans and revoked keys without destructive calls',async t=>{
 let clock=now,observed='node-known',destructive=0;const f=await fixture(t,{now:()=>clock},async input=>{if(input.command.includes('systemctl stop'))destructive++;return {stdout:input.command.includes('LMREMOVE')?probeOutput(observed):checkOutput,stderr:'',stages:[]};});
 const h=await uninstallHost(f);f.user.role='member';assert.equal((await uninstallPlan(f,h)).status,403);f.user.role='admin';
 const planned=await uninstallPlan(f,h);observed='other-node';assert.equal((await f.request(`/machines/${h.id}/uninstallations/${planned.data.id}/apply`,'POST',{confirm:true})).status,409);assert.equal(destructive,0);observed='node-known';
 const planned2=await uninstallPlan(f,h);clock=new Date(now.getTime()+900001);assert.equal((await f.request(`/machines/${h.id}/uninstallations/${planned2.data.id}/apply`,'POST',{confirm:true})).status,409);assert.equal(destructive,0);
 clock=now;await f.request(`/machines/${h.id}/uninstallations/${planned2.data.id}/cancel`,'POST',{});const planned3=await uninstallPlan(f,h);await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials/${h.credential}`,'DELETE');
 assert.equal(f.db.get<any>('SELECT status FROM machine_uninstallations WHERE id=?',planned3.data.id)?.status,'cancelled');assert.equal(destructive,0);
});

test('uninstallation rechecks its reviewed display name without issuing a destructive command',async t=>{
 let destructive=0;
 const f=await fixture(t,{},async input=>{if(input.command.includes('systemctl stop'))destructive++;return {stdout:input.command.includes('LMREMOVE')?probeOutput():checkOutput,stderr:'',stages:[]};});
 const h=await uninstallHost(f),planned=await uninstallPlan(f,h);assert.equal(planned.status,201,planned.raw);
 f.db.run("UPDATE managed_machines SET name='changed-after-review' WHERE id=?",h.id);
 const applied=await f.request(`/machines/${h.id}/uninstallations/${planned.data.id}/apply`,'POST',{confirm:true});
 assert.equal(applied.status,409,applied.raw);assert.match(applied.raw,/名称/);assert.equal(destructive,0);
});

test('fresh installation cannot replace discovered or newly appeared Agent before signing enrollment',async t=>{
 let present=true;const f=await fixture(t,{},async()=>({stdout:present?checkOutput.replace('agent_installation=absent','agent_installation=present'):checkOutput,stderr:'',stages:[]}));
 const h=await host(f,'fresh-guard');let check=await f.request(`/machines/${h.id}/ssh-check`,'POST',{});assert.equal(check.data.agent_installation.state,'present');
 assert.equal((await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:check.data.id,version:'0.1.0',arch:'amd64'})).status,409);
 present=false;check=await f.request(`/machines/${h.id}/ssh-check`,'POST',{});const planned=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:check.data.id,version:'0.1.0',arch:'amd64'});assert.equal(planned.status,201,planned.raw);
 present=true;assert.equal((await f.request(`/machines/${h.id}/deployments/${planned.data.id}/apply`,'POST',{confirm:true})).status,502);assert.equal(f.issued,undefined);
});

test('fresh installation rejects a changed architecture before issuing enrollment or invoking bootstrap',async t=>{
 let arch='amd64',bootstrap=0;
 const f=await fixture(t,{},async input=>{if(input.enrollmentToken){bootstrap++;return {stdout:'installed',stderr:'',stages:[]};}return {stdout:checkOutput.replace('arch=amd64',`arch=${arch}`),stderr:'',stages:[]};}),h=await host(f,'architecture-change');
 const check=await f.request(`/machines/${h.id}/ssh-check`,'POST',{}),planned=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:check.data.id,version:'0.1.0',arch:'amd64'});assert.equal(planned.status,201,planned.raw);
 arch='arm64';const applied=await f.request(`/machines/${h.id}/deployments/${planned.data.id}/apply`,'POST',{confirm:true});
 assert.equal(applied.status,502,applied.raw);assert.equal(f.issued,undefined);assert.equal(bootstrap,0);
});

test('interrupted post-activation installation preserves credentials for explicit health reconciliation',async t=>{
 const f=await fixture(t,{},async input=>{if(input.enrollmentToken)throw new SSHError('timed_out');return {stdout:checkOutput,stderr:'',stages:[]};}),h=await host(f,'failed-activated');
 f.db.exec("CREATE TABLE agent_enrollments(id TEXT PRIMARY KEY,agent_id TEXT); CREATE TABLE agent_credentials(id TEXT PRIMARY KEY,agent_id TEXT,revoked_at TEXT,revoke_reason TEXT)");
 f.db.run("INSERT INTO agent_enrollments VALUES('enroll-1','agent-1')");f.db.run("INSERT INTO agent_credentials VALUES('new','agent-1',NULL,'')");f.db.run("INSERT INTO agent_credentials VALUES('old','old-agent',NULL,'')");
 const check=await f.request(`/machines/${h.id}/ssh-check`,'POST',{}),plan=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:check.data.id,version:'0.1.0',arch:'amd64'});
 const result=await f.request(`/machines/${h.id}/deployments/${plan.data.id}/apply`,'POST',{confirm:true});assert.equal(result.status,502,result.raw);assert.match(result.raw,/核对/);
 assert.equal(f.machines.assistantDeployment(plan.data.id).status,'unknown');assert.equal(f.db.get<any>("SELECT revoked_at FROM agent_credentials WHERE id='new'")?.revoked_at,null);assert.equal(f.db.get<any>("SELECT revoked_at FROM agent_credentials WHERE id='old'")?.revoked_at,null);
});

test('cluster membership prevents deleting stable machine identity until explicitly detached',async t=>{
 const f=await fixture(t);
 const created=await f.request('/machines','POST',{name:'cluster-host',address:'10.0.0.30',port:22,connection_method:'direct_ssh'});
 assert.equal(created.status,201,created.raw);
 const machineID=created.data.id;
 f.db.exec('CREATE TABLE ops_platform_cluster_members(machine_id TEXT PRIMARY KEY,cluster_id TEXT NOT NULL)');
 f.db.run('INSERT INTO ops_platform_cluster_members VALUES(?,?)',machineID,'cluster-1');
 const blocked=await f.request('/machines/'+machineID,'DELETE');
 assert.equal(blocked.status,409,blocked.raw);
 assert.match(blocked.raw,/集群/);
 assert.ok(f.db.get('SELECT id FROM managed_machines WHERE id=?',machineID));
 f.db.run('DELETE FROM ops_platform_cluster_members WHERE machine_id=?',machineID);
 assert.equal((await f.request('/machines/'+machineID,'DELETE')).status,200);
});

async function recoveryHost(f:Awaited<ReturnType<typeof fixture>>,name='recovery'){
 const h=await host(f,name),checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{});assert.equal(checked.status,200,checked.raw);return {...h,check:checked.data.id};
}
const recoveryPlan=(f:Awaited<ReturnType<typeof fixture>>,h:{id:string;check:string;credential:string},extra:any={})=>f.request(`/machines/${h.id}/uninstallations/plan`,'POST',{check_id:h.check,credential_id:h.credential,mode:'recovery',reason:'已核对 SSH 主机，仅恢复卸载固定 Agent 路径',...extra});

test('assistant Agent removal prepares the native plan and only explicit approval removes it',async t=>{
 const {hostOperationTools}=await import('../src/assistant/platform-operations.js');
 let removed=false;
 const f=await fixture(t,{},async input=>{
  if(input.command.includes('systemctl stop'))removed=true;
  return {stdout:input.command.includes('LMREMOVE')?probeOutput('',removed,{identity:'missing',complete:false}):checkOutput,stderr:'',stages:[]};
 },true), h=await host(f,'assistant-removal');
 const tools=hostOperationTools(f.machines);
 const prepare=tools.find(tool=>tool.name==='propose_agent_uninstall')!;
 const read=tools.find(tool=>tool.name==='get_agent_uninstall')!;
 const signal=new AbortController().signal;
 const input={machine_id:h.id,credential_id:h.credential,mode:'recovery',reason:'Verify removal fixture'};
 await assert.rejects(prepare.execute({...input,force_unknown:true},signal,f.user),/invalid input/);
 const draft=await prepare.execute(input,signal,f.user);
 assert.equal(draft.status,'awaiting_approval');
 assert.equal(draft.purge,false);
 assert.equal(removed,false);
 const applied=await f.request(`/machines/${h.id}/uninstallations/${draft.id}/apply`,'POST',{confirm:true});
 assert.equal(applied.status,200,applied.raw);
 assert.equal(removed,true);
 assert.equal(applied.data.receipt.data_retained,true);
 assert.equal((await read.execute({machine_id:h.id,uninstallation_id:draft.id},signal,f.user)).status,'succeeded');
});

test('recovery handles an unregistered actual Agent without rebinding or revoking an unrelated prior identity',async t=>{
 let removed=false,purged=false;const f=await fixture(t,{},async input=>{if(input.command.includes('systemctl stop')){removed=true;purged=true;}return {stdout:input.command.includes('LMREMOVE')?probeOutput('foreign-agent',removed,{purged}):checkOutput,stderr:'',stages:[]};}),h=await recoveryHost(f);
 f.db.exec("CREATE TABLE agent_credentials(id TEXT PRIMARY KEY,agent_id TEXT,audience TEXT,revoked_at TEXT,revoke_reason TEXT)");f.db.run("INSERT INTO agent_credentials VALUES('prior-control','prior-agent','control',NULL,'')");f.db.run("UPDATE managed_machines SET agent_id='prior-agent' WHERE id=?",h.id);
 assert.equal((await uninstallPlan(f,h)).status,409);assert.equal((await recoveryPlan(f,h,{reason:''})).status,400);assert.equal((await recoveryPlan(f,h,{purge:'true'})).status,400);
 const plan=await recoveryPlan(f,h,{purge:true});assert.equal(plan.status,201,plan.raw);assert.equal(plan.data.plan.observation.agent_id,'foreign-agent');assert.equal(plan.data.plan.credential_revocation_scope.eligible,false);
 const result=await f.request(`/machines/${h.id}/uninstallations/${plan.data.id}/apply`,'POST',{confirm:true});assert.equal(result.status,200,result.raw);assert.equal(result.data.receipt.data_removed,true);assert.equal(result.data.receipt.credentials_revoked,false);assert.equal(result.data.receipt.revoked_credentials,0);assert.equal(f.machines.get(h.id).agent_id,'prior-agent');assert.equal(f.db.get<any>("SELECT revoked_at FROM agent_credentials WHERE id='prior-control'")!.revoked_at,null);
});

test('recovery accepts missing and damaged identity with partial programs and retains existing data by default',async t=>{
 for(const identity of ['missing','invalid']){let removed=false;const f=await fixture(t,{},async input=>{if(input.command.includes('systemctl stop'))removed=true;return {stdout:input.command.includes('LMREMOVE')?probeOutput('',removed,{identity,complete:false}):checkOutput,stderr:'',stages:[]};}),h=await recoveryHost(f,identity);
  const plan=await recoveryPlan(f,h);assert.equal(plan.status,201,plan.raw);assert.equal(plan.data.agent_id,'');assert.equal(plan.data.plan.purge,false);
  const result=await f.request(`/machines/${h.id}/uninstallations/${plan.data.id}/apply`,'POST',{confirm:true});assert.equal(result.status,200,result.raw);assert.equal(result.data.receipt.data_retained,true);assert.equal(result.data.receipt.credentials_revoked,false);assert.equal(f.machines.get(h.id).agent_id,'');
 }
});

test('recovery refuses another host actual identity, unsafe paths, operation locks and changed approved evidence',async t=>{
 let options:any={},observed='node-known',destructive=0;const f=await fixture(t,{},async input=>{if(input.command.includes('systemctl stop'))destructive++;return {stdout:input.command.includes('LMREMOVE')?probeOutput(observed,false,options):checkOutput,stderr:'',stages:[]};}),h=await uninstallHost(f);
 const another=await f.request('/machines','POST',{name:'Another host',address:'another.example.test'});f.db.run("UPDATE managed_machines SET agent_id='foreign-owned' WHERE id=?",another.data.id);observed='foreign-owned';assert.equal((await recoveryPlan(f,h)).status,409);
 observed='node-known';for(const bad of [{unsafe:true},{operation:true},{lock:true},{managed:false},{identity:'unsafe'}]){options=bad;assert.equal((await recoveryPlan(f,h)).status,409,JSON.stringify(bad));}
 options={};const plan=await recoveryPlan(f,h);assert.equal(plan.status,201,plan.raw);options={digest:'d'.repeat(64)};
 const result=await f.request(`/machines/${h.id}/uninstallations/${plan.data.id}/apply`,'POST',{confirm:true});assert.equal(result.status,409,result.raw);assert.equal(destructive,0);
});

test('revocation requires current binding, actual identity and enrollment ownership and only affects control/data',async t=>{
 for(const owned of [true,false]){let removed=false;const f=await fixture(t,{},async input=>{if(input.command.includes('systemctl stop'))removed=true;return {stdout:input.command.includes('LMREMOVE')?probeOutput('node-known',removed):checkOutput,stderr:'',stages:[]};}),h=await uninstallHost(f);
  f.db.run("INSERT INTO agent_credentials(id,agent_id,audience) VALUES('other-audience','node-known','other')");
  if(!owned)f.db.run("UPDATE agent_enrollments SET machine_id='another-host'");
  const plan=await recoveryPlan(f,h);assert.equal(plan.status,201,plan.raw);assert.equal(plan.data.plan.credential_revocation_scope.eligible,owned);
  const result=await f.request(`/machines/${h.id}/uninstallations/${plan.data.id}/apply`,'POST',{confirm:true});assert.equal(result.status,200,result.raw);assert.equal(result.data.receipt.credentials_revoked,owned);assert.equal(result.data.receipt.revoked_credentials,owned?2:0);assert.equal(f.db.get<any>("SELECT revoked_at FROM agent_credentials WHERE id='other-audience'")!.revoked_at,null);
 }
});

test('purge unknown reconciliation selects an explicit new credential and never repeats remote removal',async t=>{
 let removed=false,destructive=0;const used:string[]=[];const f=await fixture(t,{},async input=>{used.push(input.credentialID||'');if(input.command.includes('systemctl stop')){destructive++;removed=true;throw new SSHError('timed_out');}return {stdout:input.command.includes('LMREMOVE')?probeOutput('',removed,{identity:'missing',purged:removed}):checkOutput,stderr:'',stages:[]};}),h=await recoveryHost(f);
 const plan=await recoveryPlan(f,h,{purge:true});assert.equal(plan.status,201,plan.raw);const path=`/machines/${h.id}/uninstallations/${plan.data.id}`;assert.equal((await f.request(path+'/apply','POST',{confirm:true})).status,502);assert.equal((await f.request(path)).data.status,'unknown');
 assert.equal((await f.request(path+'/reconcile','POST',{credential_id:'not-a-credential'})).status,404);assert.equal((await f.request(path+'/apply','POST',{confirm:true})).status,409);
 const fresh=await f.request(`/machines/${h.id}/accounts/${f.accountID(h.id)}/credentials`,'POST',{method:'password',secret:'recovery-only-secret',retention:'temporary'});assert.equal(fresh.status,201,fresh.raw);
 const reconciled=await f.request(path+'/reconcile','POST',{credential_id:fresh.data.id});assert.equal(reconciled.status,200,reconciled.raw);assert.equal(reconciled.data.status,'succeeded');assert.equal(reconciled.data.receipt.data_removed,true);assert.equal(used.at(-1),fresh.data.id);assert.equal(destructive,1);assert.ok(!reconciled.raw.includes('recovery-only-secret'));
});

test('unknown uninstall after stop can release its fence with unchanged complete programs without replay',async t=>{
 let running=true,destructive=0;const f=await fixture(t,{},async input=>{if(input.command.includes('systemctl stop')){destructive++;running=false;throw new SSHError('timed_out');}return {stdout:input.command.includes('LMREMOVE')?probeOutput('node-known',false,{running}):checkOutput,stderr:'',stages:[]};}),h=await uninstallHost(f),plan=await uninstallPlan(f,h);assert.equal(plan.status,201,plan.raw);
 const path=`/machines/${h.id}/uninstallations/${plan.data.id}`;assert.equal((await f.request(path+'/apply','POST',{confirm:true})).status,502);
 const checked=await f.request(path+'/reconcile','POST',{});assert.equal(checked.status,200,checked.raw);assert.equal(checked.data.status,'failed');assert.equal(checked.data.receipt.remote_removed,false);assert.equal(checked.data.receipt.service_stopped,true);assert.equal(checked.data.receipt.credentials_revoked,false);assert.equal(destructive,1);
 assert.equal(f.db.all('SELECT id FROM agent_credentials WHERE revoked_at IS NOT NULL').length,0);assert.equal((await uninstallPlan(f,h)).status,201);
});

test('Docker environment installation is admin-confirmed, durable, idempotent and scoped to the host',async t=>{
 const calls:any[]=[];
 const f=await fixture(t,{},async input=>{calls.push(input);return {stdout:JSON.stringify({state:'succeeded',phase:'verified',code:''}),stderr:'private package output',stages:[]};},true);
 const m=(await f.request('/machines','POST',{name:'docker-host',address:'host.example.com',connection_method:'direct_ssh',fixture_host_pin:'SHA256:abcdefghijklmnop'})).data;
 const c=(await f.request(`/machines/${m.id}/accounts/${f.accountID(m.id)}/credentials`,'POST',{method:'password',secret:'docker-password',retention:'temporary'})).data;
 const path=`/machines/${m.id}/docker-installations`,body={request_id:'docker-fixture-request-001',credential_id:c.credential_id,confirmed:true};
 assert.equal((await f.request(path,'POST',{...body,confirmed:false})).status,400);
 f.user.role='member';assert.equal((await f.request(path,'POST',body)).status,403);f.user.role='admin';
 const created=await f.request(path,'POST',body);assert.equal(created.status,202,created.raw);
 for(let n=0;n<10;n++){const state=(await f.request(`/machines/${m.id}/docker-environment`)).data;if(state.installation?.state==='succeeded')break;await new Promise(resolve=>setTimeout(resolve,10));}
 const state=await f.request(`/machines/${m.id}/docker-environment`);assert.equal(state.data.installation.state,'succeeded',state.raw);assert.equal(state.data.machine.docker_environment.state,'unknown');
 const replay=await f.request(path,'POST',body);assert.equal(replay.data.id,created.data.id);assert.equal(calls.length,1);assert.equal(calls[0].password,'docker-password');assert.match(calls[0].command,/systemd-run/);assert.doesNotMatch(calls[0].command,/docker-password/);
 assert.doesNotMatch(state.raw,/docker-password|private package|secret_encrypted|stdout|stderr/);
 const stored=f.db.get<any>('SELECT * FROM machine_docker_installations WHERE id=?',created.data.id);assert.equal(stored.created_by,'admin');assert.equal(stored.credential_id,c.credential_id);
 assert.equal((await f.request('/machines/not-this-host/docker-installations/'+created.data.id+'/verify','POST',{})).status,404);
});

test('Docker installation rejects one-time credentials and unsafe remote results, and recovers through read-only verification',async t=>{
 let output='private raw output token=hidden',failSSH=false;
 const f=await fixture(t,{},async()=>{if(failSSH)throw new SSHError('host_key_mismatch');return {stdout:output,stderr:'secret stderr',stages:[]};},true);
 const m=(await f.request('/machines','POST',{name:'docker-recovery',address:'host.example.com',connection_method:'direct_ssh',fixture_host_pin:'SHA256:abcdefghijklmnop'})).data;
 const one=(await f.request(`/machines/${m.id}/accounts/${f.accountID(m.id)}/credentials`,'POST',{method:'password',secret:'one-time-secret',retention:'one_time'})).data;
 const path=`/machines/${m.id}/docker-installations`,body={request_id:'docker-fixture-request-002',confirmed:true};
 assert.equal((await f.request(path,'POST',{...body,credential_id:one.credential_id})).status,409);
 const c=(await f.request(`/machines/${m.id}/accounts/${f.accountID(m.id)}/credentials`,'POST',{method:'password',secret:'reusable-secret',retention:'temporary'})).data;
 const created=await f.request(path,'POST',{...body,credential_id:c.credential_id});assert.equal(created.status,202,created.raw);
 for(let n=0;n<20;n++){if(f.db.get<any>('SELECT state FROM machine_docker_installations WHERE id=?',created.data.id)?.state==='unknown')break;await new Promise(resolve=>setTimeout(resolve,10));}
 assert.equal((await f.request(path,'POST',{...body,request_id:'docker-fixture-request-003',credential_id:c.credential_id})).status,409);
 assert.equal((await f.request(`/machines/${m.id}`,'PUT',{name:'changed'})).status,409);
 output=JSON.stringify({state:'succeeded',phase:'verified',code:''});
 const verified=await f.request(path+'/'+created.data.id+'/verify','POST',{credential_id:c.credential_id});assert.equal(verified.data.state,'succeeded',verified.raw);assert.doesNotMatch(verified.raw,/token=|secret|stdout|stderr/);
 failSSH=true;
 const mismatch=await f.request(path+'/'+created.data.id+'/verify','POST',{});assert.equal(mismatch.data.state,'unknown');assert.equal(mismatch.data.code,'host_key_mismatch');
});

async function installationPlan(f:Awaited<ReturnType<typeof fixture>>,h:{id:string;credential:string},runtimeMode='user') {
 const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:h.credential});
 assert.equal(checked.status,200,checked.raw);
 const planned=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:checked.data.id,credential_id:h.credential,version:'0.1.0',arch:'amd64',runtime_mode:runtimeMode});
 assert.equal(planned.status,201,planned.raw);return planned.data;
}
function installRuntime(f:Awaited<ReturnType<typeof fixture>>,mid:string,mode='user') {
 f.db.run('INSERT INTO machine_agent_runtime VALUES(?,?,?,?,?)',mid,'agent-1',mode,1,now.toISOString());
}
function installHeartbeat(f:Awaited<ReturnType<typeof fixture>>,mode='user',generation=1,lastSeen=now.toISOString()) {
 f.db.run('INSERT OR REPLACE INTO agents(id,last_seen,heartbeat) VALUES(?,?,?)','agent-1',lastSeen,JSON.stringify({runtime:{mode,permission_generation:generation,uid:999,gid:987}}));
}

test('installation tolerates delayed activation and fresh runtime heartbeat with only one SSH bootstrap',async t=>{
 let bootstraps=0,observations=0;
 const f=await fixture(t,{},async input=>{if(input.enrollmentToken)bootstraps++;return {stdout:input.enrollmentToken?'installed':checkOutput,stderr:'',stages:['remote_command_completed']}},false,{installationReadinessTimeoutMs:100,installationReadinessPollIntervalMs:1});
 const h=await host(f,'late-readiness');installRuntime(f,h.id);
 f.agentCredentials.enrollmentStatus=()=>{
  observations++;
  if(observations===1)return {status:'pending',agent_id:''};
  if(observations===3)installHeartbeat(f,'root');
  if(observations===4)installHeartbeat(f,'user',2);
  if(observations===5)installHeartbeat(f,'user',1,'2026-10-18T23:59:59.000Z');
  if(observations>=6)installHeartbeat(f);
  return {status:'active',agent_id:'agent-1'};
 };
 const plan=await installationPlan(f,h),applied=await f.request(`/machines/${h.id}/deployments/${plan.id}/apply`,'POST',{confirm:true});
 assert.equal(applied.status,200,applied.raw);assert.equal(observations,6);assert.equal(bootstraps,1);
 assert.equal(f.machines.get(h.id).agent_id,'agent-1');assert.equal(f.issued.cancelled,undefined);
});

test('root installation waits for its signed executor after a valid heartbeat',async t=>{
 let connections=0;
 const f=await fixture(t,{},async input=>{if(input.enrollmentToken)connections=0;return {stdout:input.enrollmentToken?'installed':checkOutput,stderr:'',stages:['remote_command_completed']}},false,{installationReadinessTimeoutMs:100,installationReadinessPollIntervalMs:1}),h=await host(f,'late-executor');
 installRuntime(f,h.id,'root');installHeartbeat(f,'root');
 f.machines.registerExecutorBootstrap({getStatus:()=>({executor:{online:++connections>=3}})} as any);
 const plan=await installationPlan(f,h,'root'),applied=await f.request(`/machines/${h.id}/deployments/${plan.id}/apply`,'POST',{confirm:true});
 assert.equal(applied.status,200,applied.raw);assert.equal(connections,3);assert.equal(f.issued.cancelled,undefined);
});

for(const reason of ['activation_pending','runtime_heartbeat_pending','privileged_executor_pending'] as const) {
 test(`installation timeout retains identity and SSH material with safe ${reason} evidence`,async t=>{
  const f=await fixture(t),h=await host(f,reason);
  if(reason==='activation_pending')f.agentCredentials.enrollmentStatus=()=>({status:'pending',agent_id:''});
  else {installRuntime(f,h.id,reason==='privileged_executor_pending'?'root':'user');if(reason==='privileged_executor_pending')installHeartbeat(f,'root');}
  const plan=await installationPlan(f,h),applied=await f.request(`/machines/${h.id}/deployments/${plan.id}/apply`,'POST',{confirm:true});
  assert.equal(applied.status,502,applied.raw);
  const saved=f.machines.assistantDeployment(plan.id),receipt=saved.receipt as any;
  assert.equal(saved.status,'unknown');assert.ok(receipt.stages.includes(reason));assert.ok(receipt.stages.includes('remote_command_completed'));
  assert.match(saved.error,/超时/);assert.equal(f.issued.cancelled,undefined);assert.equal(credentialRow(f,h.credential).clear_reason,'');
  assert.doesNotMatch(JSON.stringify(receipt),/lm_enroll_secret|PRIVATE KEY|warning/);
  assert.equal((await f.request(`/machines/${h.id}/deployments/${plan.id}/apply`,'POST',{confirm:true})).status,409);
 });
}

test('recovery that changes an installation during readiness is never overwritten',async t=>{
 const f=await fixture(t,{},undefined,false,{installationReadinessTimeoutMs:100,installationReadinessPollIntervalMs:1}),h=await host(f,'readiness-recovery');
 const plan=await installationPlan(f,h);
 f.agentCredentials.enrollmentStatus=()=>{
  f.db.run("UPDATE machine_deployments SET status='unknown',error='saved recovery',receipt_json=? WHERE id=?",JSON.stringify({stages:['recovery_preserved']}),plan.id);
  return {status:'pending',agent_id:''};
 };
 const applied=await f.request(`/machines/${h.id}/deployments/${plan.id}/apply`,'POST',{confirm:true});assert.equal(applied.status,409,applied.raw);
 const saved=f.machines.assistantDeployment(plan.id);assert.equal(saved.error,'saved recovery');assert.deepEqual((saved.receipt as any).stages,['recovery_preserved']);
 assert.equal(f.machines.get(h.id).agent_id,'');assert.equal(f.issued.cancelled,undefined);
});

for(const code of ['timed_out','cancelled','ssh_failed','invalid_response'] as const) {
 test(`dispatched ${code} preserves a fixed SSH reason without arbitrary remote text`,async t=>{
  const f=await fixture(t,{},async input=>{if(input.enrollmentToken)throw new SSHError(code);return {stdout:checkOutput,stderr:'',stages:[]}}),h=await host(f,code);
  const plan=await installationPlan(f,h),applied=await f.request(`/machines/${h.id}/deployments/${plan.id}/apply`,'POST',{confirm:true});
  assert.equal(applied.status,502,applied.raw);const saved=f.machines.assistantDeployment(plan.id);
  assert.equal(saved.status,'unknown');assert.ok((saved.receipt as any).stages.includes(`ssh_${code}`));assert.match(saved.error,/SSH 安装/);assert.equal(f.issued.cancelled,undefined);
 });
}


test('disconnecting during installation readiness never interrupts detached execution',async t=>{
 let observe!:()=>void;const observed=new Promise<void>(resolve=>{observe=resolve});
 const f=await fixture(t,{},undefined,false,{installationReadinessTimeoutMs:30,installationReadinessPollIntervalMs:1}),h=await host(f,'cancel-readiness');
 f.agentCredentials.enrollmentStatus=()=>{observe();return {status:'pending',agent_id:''}};
 const plan=await installationPlan(f,h),controller=new AbortController();
 const applied=f.rawRequest(`/machines/${h.id}/deployments/${plan.id}/apply`,'POST',{confirm:true},controller.signal);
 await observed;controller.abort();await assert.rejects(applied,{name:'AbortError'});
 assert.equal(f.machines.assistantDeployment(plan.id).status,'running');
 let saved=f.machines.assistantDeployment(plan.id);
 for(let i=0;i<1000&&saved.status==='running';i++){await new Promise(resolve=>setTimeout(resolve,1));saved=f.machines.assistantDeployment(plan.id);}
 assert.equal(saved.status,'unknown');
 assert.ok((saved.receipt as any).stages.includes('activation_pending'));assert.equal(f.issued.cancelled,undefined);
 assert.equal((await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:h.credential})).status,200);
});

test('unexpected post-bootstrap confirmation errors disclose only a fixed safe reason',async t=>{
 const f=await fixture(t),h=await host(f,'safe-confirmation-error');
 f.agentCredentials.enrollmentStatus=()=>{throw Error('private upstream details lm_enroll_secret PRIVATE KEY')};
 const plan=await installationPlan(f,h),applied=await f.request(`/machines/${h.id}/deployments/${plan.id}/apply`,'POST',{confirm:true});
 assert.equal(applied.status,502,applied.raw);const saved=f.machines.assistantDeployment(plan.id);
 assert.ok((saved.receipt as any).stages.includes('installation_confirmation_failed'));
 assert.doesNotMatch(applied.raw+JSON.stringify(saved.receipt),/private upstream details|lm_enroll_secret|PRIVATE KEY/);
 assert.equal(f.issued.cancelled,undefined);
});

test('install plans inherit verified historical runtime mode without changing new-host defaults',async t=>{
 const f=await fixture(t),h=await host(f,'historical-user');
 f.db.run("INSERT INTO machine_agent_runtime(machine_id,agent_id,runtime_mode,permission_generation,updated_at) VALUES(?,?,'user',1,?)",h.id,'old-agent',f.deps.now().toISOString());
 const checked=await f.request(`/machines/${h.id}/ssh-check`,'POST',{credential_id:h.credential});assert.equal(checked.status,200,checked.raw);
 const plan=await f.request(`/machines/${h.id}/deployments/plan`,'POST',{check_id:checked.data.id,credential_id:h.credential,version:'0.1.0',arch:'amd64'});assert.equal(plan.status,201,plan.raw);
 assert.equal(plan.data.plan.runtime_mode,'user');assert.equal(f.machines.get(h.id).agent_runtime_mode,'user');
 const fresh=await host(f,'fresh-default'),freshCheck=await f.request(`/machines/${fresh.id}/ssh-check`,'POST',{credential_id:fresh.credential});
 const freshPlan=await f.request(`/machines/${fresh.id}/deployments/plan`,'POST',{check_id:freshCheck.data.id,credential_id:fresh.credential,version:'0.1.0',arch:'amd64'});
 assert.equal(freshPlan.data.plan.runtime_mode,'root');
});

test('host projections expose existing cluster membership without resource secrets',async t=>{
 const f=await fixture(t),clustered=await host(f,'clustered-host'),unassigned=await host(f,'unassigned-host');
 f.db.exec("CREATE TABLE ops_platform_cluster_members(machine_id TEXT PRIMARY KEY,cluster_id TEXT NOT NULL);CREATE TABLE ops_platform_resources(id TEXT,kind TEXT,name TEXT,spec_cipher TEXT)");
 f.db.run("INSERT INTO ops_platform_resources VALUES('cluster-prod','cluster','生产集群','not-for-host-projection')");
 f.db.run("INSERT INTO ops_platform_cluster_members VALUES(?,?)",clustered.id,'cluster-prod');
 const assigned=f.machines.get(clustered.id);
 assert.equal(assigned.cluster_id,'cluster-prod');assert.equal(assigned.cluster_name,'生产集群');
 assert.equal(Object.hasOwn(assigned,'spec_cipher'),false);
 const empty=f.machines.get(unassigned.id);assert.equal(empty.cluster_id,'');assert.equal(empty.cluster_name,'');
});
