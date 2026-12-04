import {chromium,expect} from '@playwright/test';
import {createServer} from 'node:http';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve,extname} from 'node:path';

const publicDirectory=process.env.LIGHTMONI_ASSISTANT_PUBLIC_DIR || resolve(import.meta.dirname,'../../../../runtime/public');
const output=process.env.LIGHTMONI_ASSISTANT_EVIDENCE || resolve(import.meta.dirname,'../../../../specs/188-ai-assistant-conversation/evidence');
await mkdir(output,{recursive:true});
const user={id:'fixture-user',name:'Fixture',role:'admin'};
const config={enabled:true,model:'fixture-model',base_url:'https://fixture.invalid/v1',has_key:false,code_tasks_enabled:false};
const now='2026-11-19T00:00:00Z';
const sessions=new Map([
 ['needs-review',{id:'needs-review',user_id:user.id,title:'Approval needed',category:'Review',created_at:now,updated_at:now,status:'needs_action',messages:[],events:[]}],
 ['failed',{id:'failed',user_id:user.id,title:'Failed analysis',category:'',created_at:now,updated_at:now,status:'failed',messages:[],events:[]}],
 ['partial',{id:'partial',user_id:user.id,title:'Running category',category:'Partial',created_at:now,updated_at:now,status:'running',messages:[],events:[]}],
]);
const turns=[];const cancels=[];const active=new Map();active.set('partial',{});const errors=[];
const runtimeActions=[];
const sshCommands=new Map(), sshActions=[];
const sshBatches=new Map(), batchActions=[], rolloutActions=[];
const platformPlans=new Map(), platformActions=[], artifactUploads=[];
const rollout={id:'fixture-upgrade-rollout',status:'awaiting_approval',created_at:now,review_revision:'9'.repeat(64),
 items:Array.from({length:5},(_,index)=>{
  const machine_id='fixture-upgrade-host-'+index, machine_name='Upgrade host '+(index+1), update_id='fixture-upgrade-'+index;
  return {machine_id,machine_name,update_id,status:'awaiting_approval',update:{
   id:update_id,machine_id,action:'upgrade',status:'awaiting_approval',created_at:now,plan:{
    machine:{id:machine_id,name:machine_name,address:'host-'+index+'.example.test',port:22},
    ssh_account:{id:'fixture-account',username:'root',revision:1},current:{version:'0.1.0'},
    target:{version:'0.1.1',arch:'amd64',sha256:'8'.repeat(64)},steps:['Switch runtime'],expires_at:new Date(Date.now()+600_000).toISOString(),
   },
  }};
 })};
const runtimePlans=new Map([
 ['review-runtime',{status:'awaiting_approval',expires_at:new Date(Date.now()+600_000).toISOString(),revision:'a'.repeat(64)}],
 ['expired-runtime',{status:'awaiting_approval',expires_at:now,revision:'b'.repeat(64)}],
 ['unknown-runtime',{status:'unknown',expires_at:now,revision:'c'.repeat(64)}],
].map(([id,record])=>[id,{...record,id,plan:{
 machine:{id:`host-${id}`,name:`Host ${id}`,agent_id:`agent-${id}`},
 from_mode:'user',runtime_mode:'root',previous_generation:3,permission_generation:4,
 credential_id:'original-binding',ssh_account:{id:'account',username:'fixture',revision:1},
 steps:['Change Agent permission mode'],
}}]));
let nextSession=0,nextTurn=0;
function json(res,value,status=200){res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));}
function writeEvent(session,turn,res,type,data={}){
 const event={sequence:session.events.length,session_id:session.id,turn_id:turn,type,timestamp:now,data};
 session.events.push(event);res.write(`data: ${JSON.stringify(event)}\n\n`);
}
const server=createServer(async(req,res)=>{
 const url=new URL(req.url,'http://127.0.0.1'),path=url.pathname;
 if(path.startsWith('/api/v1/')){
  if(req.method==='GET'&&path==='/api/v1/setup')return json(res,{required:false});
  if(req.method==='GET'&&path==='/api/v1/auth/providers')return json(res,[]);
  if(req.method==='GET'&&path==='/api/v1/auth/me')return json(res,user);
  if(req.method==='GET'&&path==='/api/v1/catalog/tables')return json(res,[]);
  const platform=path.match(/^\/api\/v1\/assistant\/sessions\/([^/]+)\/platform-plans\/([^/]+)(?:\/(apply))?$/);
  if(platform){
   const [,session,id,action]=platform,record=platformPlans.get(session);
   if(record?.id!==id)return json(res,{error:'Platform changes not found'},404);
   if(req.method==='GET'&&!action)return json(res,record);
   if(req.method==='POST'&&action==='apply'){
    let raw='';for await(const chunk of req)raw+=chunk;platformActions.push(JSON.parse(raw));
    record.status='succeeded';
    record.items[0].receipt={id:'fixture-board',status:'applied',review_url:'/dashboards/fixture-board'};
    record.items[1].receipt={id:'fixture-release',reference:'fixture-service',status:'applied',code:'pending_artifact'};
    return json(res,record,202);
   }
  }
  if(req.method==='PUT'&&path==='/api/v1/services/fixture-service/releases/fixture-release/artifact'){
   const chunks=[];for await(const chunk of req)chunks.push(chunk);
   artifactUploads.push({size:Buffer.concat(chunks).length,digest:req.headers['x-artifact-sha256']});
   for(const record of platformPlans.values())record.items[1].receipt.code='ready';
   return json(res,{status:'ready'});
  }
  const batchMatch=path.match(/^\/api\/v1\/assistant\/sessions\/([^/]+)\/ssh-command-batches\/([^/]+)(?:\/(apply))?$/);
  if(batchMatch){
   const [,session,id,action]=batchMatch, record=sshBatches.get(session);
   if(!record||record.id!==id)return json(res,{error:'SSH batch not found'},404);
   if(req.method==='GET'&&!action)return json(res,record);
   if(req.method==='POST'&&action==='apply'){
    let raw='';for await(const chunk of req)raw+=chunk;batchActions.push(JSON.parse(raw));
    record.status='succeeded';
    for(const command of record.commands)Object.assign(command,{status:'succeeded',exit_code:0,output_available:true});
    return json(res,record,202);
   }
  }
  if(req.method==='GET'&&path==='/api/v1/agent-rollouts/'+rollout.id)return json(res,rollout);
  const upgrade=rollout.items.find(item=>path==='/api/v1/machines/'+item.machine_id+'/agent-updates/'+item.update_id);
  if(req.method==='GET'&&upgrade)return json(res,upgrade.update);
  if(req.method==='POST'&&path==='/api/v1/agent-rollouts/'+rollout.id+'/apply'){
   let raw='';for await(const chunk of req)raw+=chunk;rolloutActions.push(JSON.parse(raw));
   rollout.status='succeeded';
   for(const item of rollout.items)item.status=item.update.status='succeeded';
   return json(res,rollout,202);
  }
  const sshMatch=path.match(/^\/api\/v1\/assistant\/sessions\/([^/]+)\/ssh-commands\/([^/]+)(?:\/(apply|output))?$/);
  if(sshMatch){
   const [,session,id,action]=sshMatch;
   const single=sshCommands.get(session);
   const record=single?.id===id?single:sshBatches.get(session)?.commands.find(command=>command.id===id);
   if(!record||record.id!==id)return json(res,{error:'SSH command not found'},404);
   if(req.method==='GET'&&!action)return json(res,record);
   if(req.method==='GET'&&action==='output')return json(res,{id,stdout:'verified fixture output',stderr:'',truncated:false});
   if(req.method==='POST'&&action==='apply'){
    let raw='';for await(const chunk of req)raw+=chunk;
    sshActions.push(JSON.parse(raw));
    Object.assign(record,{status:'succeeded',exit_code:0,output_available:true});
    return json(res,record,202);
   }
  }
  const runtimeMatch=path.match(/^\/api\/v1\/machines\/([^/]+)\/agent-runtime\/plans\/([^/]+)(?:\/(apply|cancel|reconcile))?$/);
  if(runtimeMatch){
   const [,host,id,action]=runtimeMatch, record=runtimePlans.get(id);
   if(!record||record.plan.machine.id!==host)return json(res,{error:'runtime entry mismatch'},404);
   if(req.method==='GET'&&!action)return json(res,record);
   if(req.method==='POST'&&action){
    let raw='';for await(const chunk of req)raw+=chunk;
    runtimeActions.push({id,action,body:JSON.parse(raw)});
    record.status=action==='cancel'?'cancelled':'succeeded';
    return json(res,record);
   }
  }
  if(req.method==='GET'&&path==='/api/v1/machines/host-unknown-runtime/accounts')
   return json(res,[{machine_id:'host-unknown-runtime',credentials:[
    {id:'original-binding',method:'password',retention:'temporary',expires_at:now,username:'fixture'},
    {id:'replacement-binding',method:'password',retention:'permanent',expires_at:'',username:'fixture',name:'Replacement account'},
   ]}]);
  if(req.method==='GET'&&path==='/api/v1/assistant/config')return json(res,config);
  if(req.method==='GET'&&path==='/api/v1/assistant/sessions')return json(res,{items:[...sessions.values()].map(s=>({...s,status:active.has(s.id)?'running':s.status,messages:null,events:null}))});
  if(req.method==='POST'&&path==='/api/v1/assistant/sessions'){
   let raw='';for await(const chunk of req)raw+=chunk;const input=JSON.parse(raw);
   const id=`new-${++nextSession}`,session={id,user_id:user.id,title:input.title,category:input.category||'',created_at:now,updated_at:now,status:'idle',messages:[],events:[]};sessions.set(id,session);return json(res,session,201);
  }
  let categoryMatch=path.match(/^\/api\/v1\/assistant\/categories\/([^/]+)$/);
  if(categoryMatch&&req.method==='DELETE'){
   const category=decodeURIComponent(categoryMatch[1]);
   const values=[...sessions.values()];const skipped=values.filter(session=>active.has(session.id));const updated=values.filter(session=>session.category===category&&!active.has(session.id));
   for(const session of updated)session.category='';
   return json(res,{category,updated_count:updated.length,skipped_count:skipped.length,skipped_session_ids:skipped.map(session=>session.id)});
  }
  let renameMatch=path.match(/^\/api\/v1\/assistant\/categories\/([^/]+)$/);
  if(renameMatch&&req.method==='PATCH'){
   const category=decodeURIComponent(renameMatch[1]);let raw='';for await(const chunk of req)raw+=chunk;const next=JSON.parse(raw).category.trim();
   const values=[...sessions.values()];const skipped=values.filter(session=>session.category===category&&active.has(session.id));const updated=values.filter(session=>session.category===category&&!active.has(session.id));
   for(const session of updated)session.category=next;
   return json(res,{category,new_category:next,updated_count:updated.length,skipped_count:skipped.length,skipped_session_ids:skipped.map(session=>session.id)});
  }
  let match=path.match(/^\/api\/v1\/assistant\/sessions\/([^/]+)$/);
  if(match){const session=sessions.get(match[1]);if(!session)return json(res,{error:'not found'},404);
   if(req.method==='PATCH'){let raw='';for await(const chunk of req)raw+=chunk;const input=JSON.parse(raw);session.title=input.title??session.title;session.category=input.category??session.category;return json(res,session);}
   if(req.method==='DELETE'){sessions.delete(match[1]);return json(res,{deleted:true});}
  }
  match=path.match(/^\/api\/v1\/assistant\/sessions\/([^/]+)(?:\/(turns|cancel))?$/);
  if(match){const session=sessions.get(match[1]);if(!session)return json(res,{error:'not found'},404);
   if(req.method==='GET'&&!match[2])return json(res,session);
   if(req.method==='POST'&&match[2]==='cancel'){
    cancels.push(session.id);const running=active.get(session.id);
    if(running){writeEvent(session,running.turn,running.res,'turn.cancelled',{error:'request cancelled'});running.res.end();active.delete(session.id);session.status='idle';}
    return json(res,{cancelled:!!running});
   }
   if(req.method==='POST'&&match[2]==='turns'){
    let raw='';for await(const chunk of req)raw+=chunk;const input=JSON.parse(raw);turns.push({session_id:session.id,...input});
    const turn=`turn-${++nextTurn}`;
   const completed={};
    res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
    writeEvent(session,turn,res,'user.message',{text:input.text,attachments:(input.attachments??[]).map(({kind,name,mime_type,pages})=>({kind,name,mime_type,pages}))});
    writeEvent(session,turn,res,'turn.started');
    if(input.text==='first'||input.text==='hold stop'){active.set(session.id,{turn,res});return;}
    if(input.text==='ssh test'){
      writeEvent(session,turn,res,'tool.call',{call_id:'ssh-call',tool:'check_managed_machine_ssh',input:{machine_id:'fixture-host'}});
      writeEvent(session,turn,res,'tool.result',{call_id:'ssh-call',tool:'check_managed_machine_ssh',status:'success',value:{connected:true,ready:true}});
    }
    if(input.text==='platform batch approval'){
      const id='fixture-platform-plan',tool='propose_platform_changes',call_id='platform-call';
      const record={id,session_id:session.id,status:'awaiting_approval',revision:'b'.repeat(64),
       expires_at:new Date(Date.now()+300_000).toISOString(),reason:'Review the two requested configuration changes',items:[
        {action:'dashboard.update',target:'dashboard:fixture-board',current:{id:'fixture-board',title:'Original board',revision:3},change:{patch:{title:'Reviewed board'}}},
        {action:'service.release.create',target:'release:fixture-service:2.0.0',current:{name:'Fixture service'},change:{version:'2.0.0',source_ref:'fixture-build'}},
      ]};
      platformPlans.set(session.id,record);
      writeEvent(session,turn,res,'tool.call',{call_id,tool,input:{changes:record.items.map(({action})=>({action}))}});
      writeEvent(session,turn,res,'tool.result',{call_id,tool,status:'success',value:{proposal:{id,session_id:session.id,status:record.status}}});
    }
    if(input.text==='runtime maintenance'){
      for(const [id,record] of runtimePlans){
        const tool='get_agent_runtime_maintenance', machine_id=record.plan.machine.id;
        writeEvent(session,turn,res,'tool.call',{call_id:id,tool,input:{machine_id}});
        writeEvent(session,turn,res,'tool.result',{call_id:id,tool,status:'success',value:{
          requested_machine_id:'target-host',
          maintenance:{id,machine_id,agent_id:record.plan.machine.agent_id,status:record.status},
        }});
      }
    }
    if(input.text==='ssh command'){
      const tool='propose_ssh_command', call_id='ssh-command-call', id='fixture-command';
      const record={id,session_id:session.id,machine_id:'fixture-host',machine_name:'Fixture host',address:'192.0.2.1',port:22,
        ssh_username:'fixture',credential_id:'fixture-credential',run_as:'root',timeout_seconds:120,revision:'e'.repeat(64),script:'printf "%s" "approved fixture"',
        reason:'Inspect fixture',status:'awaiting_approval',expires_at:new Date(Date.now()+300_000).toISOString(),exit_code:null,output_available:false};
      sshCommands.set(session.id,record);
      writeEvent(session,turn,res,'tool.call',{call_id,tool,input:{machine_id:record.machine_id,script_omitted:true}});
      writeEvent(session,turn,res,'tool.result',{call_id,tool,status:'success',value:{proposal:{id,session_id:session.id,status:record.status}}});
    }
    if(input.text==='combined host approvals'){
      const id='fixture-ssh-batch';
      const commands=Array.from({length:2},(_,index)=>({
        id:'fixture-batched-command-'+index,batch_id:id,session_id:session.id,machine_id:'fixture-batch-host-'+index,
        machine_name:'SSH batch host '+(index+1),address:'ssh-'+index+'.example.test',port:22,
        ssh_username:index===0?'root':'operator',run_as:index===0?'root':'login',credential_id:'batch-credential-'+index,
        revision:'a'.repeat(64),status:'awaiting_approval',expires_at:new Date(Date.now()+300_000).toISOString(),
        timeout_seconds:120,reason:'Verify batch sample '+index,script:'echo exact-script-'+index,exit_code:null,output_available:false,
      }));
      sshBatches.set(session.id,{id,session_id:session.id,commands,revision:'f'.repeat(64),status:'awaiting_approval'});
      for(const command of commands){
        const tool='propose_ssh_command', call_id=command.id;
        writeEvent(session,turn,res,'tool.call',{call_id,tool,input:{machine_id:command.machine_id,script_omitted:true}});
        writeEvent(session,turn,res,'tool.result',{call_id,tool,status:'success',value:{proposal:{id:command.id,session_id:session.id,status:command.status}}});
      }
      for(const item of rollout.items){
        const tool='propose_agent_update',call_id=item.update_id;
        writeEvent(session,turn,res,'tool.call',{call_id,tool,input:{machine_id:item.machine_id,action:'upgrade'}});
        writeEvent(session,turn,res,'tool.result',{call_id,tool,status:'success',value:item.update});
      }
      completed.ssh_batch={id,command_ids:commands.map(command=>command.id)};
      completed.agent_rollout={id:rollout.id,update_ids:rollout.items.map(item=>item.update_id)};
    }
    writeEvent(session,turn,res,'assistant.message',{step:1,text:'## Final answer\n\nDone. `verified`'});
    writeEvent(session,turn,res,'turn.completed',completed);res.end();session.status='idle';return;
   }
  }
  errors.push(`${req.method} ${path}`);return json(res,{error:'unexpected fixture request'},404);
 }
 const file=path.startsWith('/assets/')?resolve(publicDirectory,'.'+path):resolve(publicDirectory,'index.html');
 const contentType={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2'}[extname(file)]??'application/octet-stream';
 try{const body=await readFile(file);res.writeHead(200,{'content-type':contentType});res.end(body);}catch{res.writeHead(404);res.end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin=`http://127.0.0.1:${server.address().port}`;
let browser;try{browser=await chromium.launch({headless:true})}catch{browser=await chromium.launch({headless:true,channel:'chrome'})}
const context=await browser.newContext({viewport:{width:1440,height:900},reducedMotion:'reduce',permissions:['clipboard-read','clipboard-write']});
const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
const screenshot=async name=>page.screenshot({path:resolve(output,name),fullPage:true,animations:'disabled'});
function pdf(){
 const stream='BT /F1 14 Tf 20 180 Td (PDF fixture text) Tj ET';
 const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
 let source='%PDF-1.4\n';const offsets=[0];for(const [index,obj] of objects.entries()){offsets.push(Buffer.byteLength(source));source+=`${index+1} 0 obj\n${obj}\nendobj\n`;}
 const start=Buffer.byteLength(source);source+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;for(const offset of offsets.slice(1))source+=`${String(offset).padStart(10,'0')} 00000 n \n`;
 source+=`trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;return Buffer.from(source);
}
try{
 await page.goto(origin+'/assistant?view=qa');const assistant=page.locator('.lm-assistant');await expect(assistant).toBeVisible();
 const box=assistant.locator('.lm-assistant-composer textarea');
 await expect(box).toBeEnabled();
 await expect(assistant.locator('.lm-inspector')).toHaveCount(0);
 await screenshot('desktop-welcome.png');
 await expect(assistant.locator('.lm-assistant-header,.lm-assistant-context')).toHaveCount(0);
 await assistant.getByRole('button',{name:'分析范围与设置'}).click();
 active.set('partial',{});sessions.get('partial').category='Partial';
 const partialRename=await page.evaluate(async()=>{const response=await fetch('/api/v1/assistant/categories/'+encodeURIComponent('Partial'),{method:'PATCH',body:JSON.stringify({category:'PartialRenamed'})});return {status:response.status,...await response.json()};});
 expect(partialRename.status).toBe(200);expect(partialRename.updated_count).toBe(0);expect(partialRename.skipped_count).toBe(1);expect([...sessions.values()].find(session=>session.id==='partial')?.category).toBe('Partial');
 active.delete('partial');sessions.get('partial').category='';
 active.set('partial',{});sessions.get('partial').category='Partial';
 const partialDelete=await page.evaluate(async()=>{const response=await fetch('/api/v1/assistant/categories/'+encodeURIComponent('Partial'),{method:'DELETE'});return {status:response.status,...await response.json()};});
 expect(partialDelete.status).toBe(200);expect(partialDelete.updated_count).toBe(0);expect(partialDelete.skipped_count).toBe(1);expect([...sessions.values()].find(session=>session.id==='partial')?.category).toBe('Partial');
 active.delete('partial');sessions.get('partial').category='';
 await expect(page.locator('.lm-assistant-scope:visible')).toContainText('fixture-model');
 await expect.poll(()=>page.locator('.ant-popover:visible').last().evaluate(element=>getComputedStyle(element).opacity)).toBe('1');
 await screenshot('desktop-scope.png');
 await page.keyboard.press('Escape');
 await expect(assistant.locator('.lm-assistant-session').filter({hasText:'Approval needed'})).toContainText('待确认');
 await expect(assistant.locator('.lm-assistant-session').filter({hasText:'Failed analysis'})).toContainText('失败');
 const composer=await assistant.locator('.lm-assistant-composer-wrap').boundingBox();expect(composer.width).toBeLessThanOrEqual(840);
 await assistant.getByRole('button',{name:/分析异常日志/}).click();
 await expect(box).toBeFocused();await expect(box).toHaveValue(/主要错误/);
 await box.fill('/');await expect(assistant.getByRole('listbox',{name:'助手命令'})).toBeVisible();
 await box.press('ArrowDown');await expect(assistant.getByRole('option',{name:/history/})).toHaveAttribute('aria-selected','true');
 await box.press('Escape');await expect(assistant.getByRole('listbox',{name:'助手命令'})).toHaveCount(0);
 await box.fill('/art');await box.press('Enter');
 await expect(assistant.locator('.lm-inspector')).toBeVisible();await expect(assistant.locator('.lm-inspector-tabs button').filter({hasText:'产物'})).toHaveAttribute('aria-current','page');
 await assistant.getByRole('button',{name:'上下文与产物'}).click();
 await box.fill('输入法测试');
 await box.dispatchEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true});
 await box.press('Shift+Enter');await expect(box).toHaveValue('输入法测试\n');expect(turns).toHaveLength(0);
 await box.fill('first');await page.evaluate(()=>{const send=document.querySelector('.lm-assistant-send-button');send.click();send.click();});
 await expect.poll(()=>nextSession).toBe(1);await expect(page).toHaveURL(/view=qa&session=new-1$/);
 await expect(assistant.getByRole('button',{name:'停止当前响应'})).toBeVisible();
 await expect(assistant.getByRole('button',{name:'停止当前响应'})).toHaveCount(1);
 await expect(assistant.locator('.lm-assistant-session').filter({hasText:'first'}).locator('.lm-assistant-session-status.running')).toBeVisible();
 await box.fill('second');await page.getByRole('button',{name:/加入队列|Queue turn/}).click();
 await box.fill('third');await page.getByRole('button',{name:/加入队列|Queue turn/}).click();
 await expect(assistant.locator('.lm-assistant-queue-item')).toHaveCount(2);
 await assistant.locator('.lm-assistant-queue-item').filter({hasText:'third'}).getByRole('button',{name:'打断并发送'}).click();
 await expect.poll(()=>turns.length).toBe(3);
 expect(turns.map(turn=>turn.text)).toEqual(['first','third','second']);expect(cancels.length).toBe(1);
 await expect(assistant.locator('.lm-assistant-queue-item')).toHaveCount(0);
 await box.fill('hold stop');await assistant.getByRole('button',{name:'发送',exact:true}).click();
 await expect(assistant.getByRole('button',{name:'停止当前响应'})).toBeVisible();
 await assistant.getByRole('button',{name:'停止当前响应'}).click();
 await expect.poll(()=>cancels.length).toBe(2);
 await expect(assistant.getByRole('button',{name:'发送',exact:true})).toBeVisible();
 await box.fill('ssh test');await assistant.getByRole('button',{name:'发送',exact:true}).click();
 await expect(assistant.locator('.lm-assistant-activity-trigger').last()).toHaveAttribute('aria-expanded','false');
 await assistant.locator('.lm-assistant-activity-trigger').last().click();
 await assistant.locator('.lm-assistant-tools .ant-collapse-header').last().click();
 await expect(assistant.locator('.lm-assistant-terminal').last()).toContainText('ssh fixture-host');
 await expect(assistant.locator('.lm-assistant-answer').last()).toContainText('Final answer');
 await assistant.getByRole('button',{name:'复制回答'}).last().click();
 await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toContain('Final answer');
 await assistant.getByRole('button',{name:'复用提问'}).last().click();await expect(box).toHaveValue('ssh test');
 await box.fill('待保留草稿');
 await assistant.getByRole('button',{name:'上下文与产物'}).click();
 await expect(assistant.locator('.lm-inspector')).toBeVisible();
 await assistant.locator('.lm-inspector-tabs button').filter({hasText:'上下文'}).click();
 await expect(assistant.locator('.lm-inspector-chips')).toContainText('助手页');
 await assistant.locator('.lm-inspector-tabs button').filter({hasText:'产物'}).click();
 await expect(assistant.locator('.lm-inspector-item')).toHaveCount(1);
 await assistant.locator('.lm-inspector-item').first().click();
 await expect(assistant.locator('.lm-inspector-detail')).toContainText('主机检查');
 await screenshot('desktop-light.png');
 const failedRow=assistant.locator('.lm-assistant-session-row').filter({hasText:'Failed analysis'});
 await failedRow.getByRole('button',{name:'Failed analysis'}).click();
 await expect(page).toHaveURL(/session=failed$/);
 await page.goBack();await expect(box).toHaveValue('待保留草稿');
 await page.goForward();await expect(assistant.getByRole('heading',{name:'Failed analysis'})).toBeVisible();
 await assistant.getByRole('button',{name:'编辑对话'}).click();
 const headerCategory=page.getByRole('combobox',{name:'对话分类',exact:true});
 await headerCategory.click();await headerCategory.pressSequentially('客户系统');
 await headerCategory.press('Enter');
 await expect.poll(()=>[...sessions.values()].find(session=>session.title==='Failed analysis')?.category).toBe('客户系统');
 await expect(assistant.locator('.lm-assistant-history-group').filter({hasText:'客户系统'})).toContainText('Failed analysis');
 const managerButton=assistant.getByRole('button',{name:'管理分类'});
 await page.emulateMedia({reducedMotion:'no-preference'});
 await managerButton.click();await expect(page.locator('.ant-modal').filter({hasText:'管理分类'})).toBeVisible();
 await page.waitForTimeout(500);await screenshot('category-manager-rename.png');
 const manager=page.locator('.ant-modal').filter({hasText:'管理分类'});
 await manager.getByRole('button',{name:'删除分类 监控'}).click();
 const confirm=page.locator('.ant-modal').filter({hasText:'该分类当前没有对话'});
 await expect(confirm).toBeVisible();
 await confirm.getByRole('button',{name:'删除分类',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>localStorage.getItem('lightmoni.assistant.hiddenCategories.fixture-user'))).toBe(JSON.stringify(['monitoring']));
 await manager.getByRole('button',{name:'重命名分类 Agent 与主机'}).click();
 const fixedRename=page.locator('.ant-modal').filter({hasText:'重命名分类'});
 await expect(fixedRename).toBeVisible();
 await fixedRename.getByRole('textbox',{name:'新分类名'}).fill('Host Ops');
 await fixedRename.getByRole('button',{name:'重命名',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>localStorage.getItem('lightmoni.assistant.hiddenCategories.fixture-user'))).toBe(JSON.stringify(['monitoring','agents-hosts']));
 await expect.poll(()=>page.evaluate(()=>localStorage.getItem('lightmoni.assistant.customCategories.fixture-user'))).toBe(JSON.stringify(['Host Ops']));
 await page.keyboard.press('Escape');await expect(fixedRename).toBeHidden();
 await manager.getByRole('button',{name:'删除分类 Review'}).click();
 const reviewConfirm=page.locator('.ant-modal').filter({hasText:'有 1 个对话将变为未分类'});
 await expect(reviewConfirm).toBeVisible();
 await reviewConfirm.getByRole('button',{name:'删除分类',exact:true}).click();
 await expect.poll(()=>[...sessions.values()].find(session=>session.title==='Approval needed')?.category).toBe('');
 await expect(assistant.locator('.lm-assistant-history-group').filter({hasText:'未分类'})).toContainText('Approval needed');
 await manager.getByRole('button',{name:'关闭'}).click();await expect(manager).toBeHidden();
 await page.emulateMedia({reducedMotion:'reduce'});
 await page.reload();await expect(assistant).toBeVisible();
 await expect(assistant.getByRole('heading',{name:'Failed analysis'})).toBeVisible();
 await assistant.getByRole('button',{name:'设置新对话分类'}).click();
 const suggestionField=page.getByRole('combobox',{name:'新对话分类'});
 await suggestionField.click();await suggestionField.pressSequentially('监控');
 await expect(page.locator('.ant-select-dropdown').last()).toContainText('创建新分类：监控');
 await suggestionField.press('Escape');
 await assistant.getByRole('button',{name:'新对话',exact:true}).click();
 await assistant.getByRole('button',{name:'设置新对话分类'}).click();
 const newCategoryField=page.getByRole('combobox',{name:'新对话分类'});
 await newCategoryField.click({clickCount:3});await newCategoryField.pressSequentially('新客户系统');
 await expect(page.locator('.ant-select-dropdown').last()).toContainText('创建新分类：新客户系统');
 await newCategoryField.press('Enter');
 const tempBox=assistant.locator('.lm-assistant-composer textarea');await tempBox.fill('temporary');
 await assistant.getByRole('button',{name:'发送',exact:true}).click();
 await expect.poll(()=>nextSession).toBe(2);
 const reviewRow=assistant.locator('.lm-assistant-session-row').filter({hasText:'temporary'});
 await reviewRow.getByRole('button',{name:'删除对话'}).click();
 await expect(page.getByText('删除该对话？')).toBeVisible();
 await page.getByRole('button',{name:/^删\s*除$/}).click();
 await expect.poll(()=>nextSession===2 && ![...sessions.values()].some(session=>session.title==='temporary')).toBe(true);
 await expect(assistant.locator('.lm-assistant-session-row').filter({hasText:'temporary'})).toHaveCount(0);
 await assistant.locator('.lm-assistant-session-row').filter({hasText:'Failed analysis'}).getByRole('button',{name:'Failed analysis'}).click();
 await assistant.getByRole('button',{name:'编辑对话'}).click();
 const headerTitle=page.getByRole('textbox',{name:'对话标题',exact:true});
 await expect(headerTitle).toBeVisible();
 await headerTitle.fill('Failed incident');
 await headerTitle.press('Enter');
 await expect.poll(()=>[...sessions.values()].find(session=>session.title==='Failed incident')?.title).toBe('Failed incident');
 const renameManagerButton=assistant.getByRole('button',{name:'管理分类'});
 await renameManagerButton.click();
 const renameManager=page.locator('.ant-modal').filter({hasText:'管理分类'});
 await renameManager.getByRole('button',{name:/重命名分类 客户系统/}).click();
 const renameDialog=page.locator('.ant-modal').filter({hasText:'重命名分类'});
 await expect(renameDialog).toBeVisible();
 await renameDialog.getByRole('textbox',{name:'新分类名'}).fill('客户系统A');
 await renameDialog.getByRole('button',{name:'重命名',exact:true}).click();
 await expect.poll(()=>[...sessions.values()].find(session=>session.title==='Failed incident')?.category).toBe('客户系统A');
 await renameManager.getByRole('button',{name:'关闭'}).click();await expect(renameManager).toBeHidden();
 const png=await page.evaluate(()=>{const canvas=document.createElement('canvas');canvas.width=1;canvas.height=1;canvas.getContext('2d').fillRect(0,0,1,1);return canvas.toDataURL('image/png').split(',')[1]});
 await assistant.locator('.lm-assistant-file-input').setInputFiles([{name:'screen.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')},{name:'report.pdf',mimeType:'application/pdf',buffer:pdf()}]);
 await expect(assistant.locator('.lm-assistant-attachments .lm-assistant-attachment')).toHaveCount(2);
 await box.fill('analyze attachment');await assistant.getByRole('button',{name:'发送',exact:true}).click();
 await expect.poll(()=>turns.filter(turn=>turn.text==='analyze attachment').length).toBe(1);
 const attached=turns.find(turn=>turn.text==='analyze attachment').attachments;expect(attached.map(item=>item.kind)).toEqual(['image','pdf']);
 expect(attached[0].data.length).toBeGreaterThan(10);expect(attached[1].text).toContain('PDF fixture text');
 await page.setViewportSize({width:375,height:812});
 await page.evaluate(()=>{localStorage.setItem('lightmoni.appearance','dark');window.dispatchEvent(new StorageEvent('storage',{key:'lightmoni.appearance'}));});
 await page.reload();
 await expect(assistant.getByRole('heading',{name:'Failed incident'})).toBeVisible();
 await expect.poll(()=>page.evaluate(()=>document.documentElement.dataset.theme)).toBe('dark');
 await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
 const mobileBox=await assistant.locator('.lm-assistant-composer-wrap').boundingBox();expect(mobileBox.width).toBeLessThanOrEqual(375);
 expect(mobileBox.y+mobileBox.height).toBeLessThanOrEqual(812);
 await screenshot('mobile-dark.png');
 await assistant.getByRole('button',{name:'对话历史',exact:true}).click();
 const historyDrawer=page.getByRole('dialog',{name:'对话历史'});
 await expect(historyDrawer.getByRole('searchbox').or(historyDrawer.getByRole('textbox',{name:'搜索对话'}))).toBeVisible();
 await historyDrawer.getByRole('button',{name:'关闭'}).click();
 await assistant.getByRole('button',{name:'分析范围与设置'}).click();
 const scopeDrawer=page.getByRole('dialog',{name:'分析范围与设置'});
 await expect(scopeDrawer).toBeVisible();
 await expect.poll(async()=>{
  const rect=await scopeDrawer.locator('.lm-assistant-scope').boundingBox();
  return !!rect&&rect.x>=0&&rect.x+rect.width<=375;
 }).toBe(true);
 await screenshot('mobile-scope-dark.png');
 await page.keyboard.press('Escape');
 await page.setViewportSize({width:1440,height:900});
 await box.fill('runtime maintenance');
 await assistant.getByRole('button',{name:'发送',exact:true}).click();
 const runtimeCard=id=>assistant.getByRole('region',{name:'Agent 运行权限维护'}).filter({hasText:`Host ${id}`});
 const approval=runtimeCard('review-runtime'), expired=runtimeCard('expired-runtime'), unknown=runtimeCard('unknown-runtime');
 await expect(approval.getByRole('button',{name:'审阅并确认'})).toBeEnabled();
 await expect(expired.getByText('计划已过期')).toBeVisible();
 await expect(expired.getByRole('button',{name:'审阅并确认'})).toHaveCount(0);
 await expect(unknown.getByRole('button',{name:'通过 SSH 只读核对'})).toBeDisabled();
 expect(runtimeActions).toHaveLength(0);

 await approval.getByRole('button',{name:'审阅并确认'}).click();
 const approvalDialog=page.getByRole('dialog',{name:'Agent 运行权限维护'});
 await expect(approvalDialog).toContainText('仅监控 → 完整管理');
 await expect(approvalDialog.getByRole('button',{name:'确认执行'})).toBeDisabled();
 await approvalDialog.getByRole('checkbox').check();
 runtimePlans.get('review-runtime').revision='d'.repeat(64);
 await approvalDialog.getByRole('button',{name:'确认执行'}).click();
 await expect(approval.getByText('原计划已变化，请重新审阅')).toBeVisible();
 expect(runtimeActions).toHaveLength(0);
 await approval.getByRole('button',{name:'审阅并确认'}).click();
 await approvalDialog.getByRole('checkbox').check();
 await approvalDialog.getByRole('button',{name:'确认执行'}).click();
 await expect(approval.getByText('已核验成功')).toBeVisible();
 expect(runtimeActions[0]).toEqual({id:'review-runtime',action:'apply',body:{
  confirm:true,expected_revision:'d'.repeat(64),request_id:expect.stringMatching(/^[a-f0-9-]{36}$/),
 }});

 await expired.getByRole('button',{name:'取消尚未执行的计划'}).click();
 expect(runtimeActions).toHaveLength(1);
 await page.getByRole('dialog',{name:'取消尚未执行的计划'}).getByRole('button',{name:'确认取消计划'}).click();
 await expect(expired.getByText('已取消')).toBeVisible();
 expect(runtimeActions[1]).toEqual({id:'expired-runtime',action:'cancel',body:{confirm:true}});

 await unknown.getByRole('combobox',{name:'核对用 SSH 凭据'}).click();
 await page.getByText('fixture · Replacement account',{exact:true}).click();
 await unknown.getByRole('button',{name:'通过 SSH 只读核对'}).click();
 await expect(unknown.getByText('已核验成功')).toBeVisible();
 expect(runtimeActions[2]).toEqual({id:'unknown-runtime',action:'reconcile',body:{credential_id:'replacement-binding'}});
 await page.reload();
 await expect(expired.getByText('已取消')).toBeVisible();
 await expect(unknown.getByText('已核验成功')).toBeVisible();
 await expect(unknown.getByRole('button',{name:'通过 SSH 只读核对'})).toHaveCount(0);
 expect(runtimeActions).toHaveLength(3);
 await screenshot('runtime-maintenance.png');
 await box.fill('ssh command');
 await assistant.getByRole('button',{name:'发送',exact:true}).click();
 const commandCard=assistant.getByRole('region',{name:'SSH 命令',exact:true});
 await expect(commandCard.getByText('Fixture host', {exact:false})).toBeVisible();
 expect(sshActions).toHaveLength(0);
 await commandCard.getByRole('button',{name:'审阅 SSH 命令'}).click();
 const commandReview=page.getByRole('dialog',{name:'审阅 SSH 命令'});
 await expect(commandReview).toContainText('以 root 执行');
 await expect(commandReview).toContainText('fixture-credential');
 await expect(commandReview).toContainText('printf "%s" "approved fixture"');
 await expect(commandReview.getByRole('button',{name:'确认执行'})).toBeDisabled();
 await screenshot('ssh-command-review.png');
 await commandReview.getByRole('checkbox').check();
 await commandReview.getByRole('button',{name:'确认执行'}).click();
 await expect(commandCard.getByText('退出成功')).toBeVisible();
 expect(sshActions).toEqual([{confirm:true,expected_revision:'e'.repeat(64),request_id:expect.stringMatching(/^[a-f0-9-]{36}$/)}]);
 await commandCard.getByRole('button',{name:'查看命令输出'}).click();
 const commandOutput=page.getByRole('dialog',{name:'SSH 命令输出'});
 await expect(commandOutput).toContainText('verified fixture output');
 await commandOutput.getByRole('textbox',{name:'交给助手分析的片段'}).fill('fixture output excerpt');
 await commandOutput.getByRole('button',{name:'填入对话草稿'}).click();
 await expect(box).toHaveValue(/fixture output excerpt/);
 await expect(commandOutput).toBeHidden();
 expect(turns.at(-1).text).toBe('ssh command');
 await screenshot('ssh-command.png');
 await box.fill('combined host approvals');
 await assistant.getByRole('button',{name:'发送',exact:true}).click();
 const batchCard=assistant.getByRole('region',{name:'SSH 命令批次',exact:true});
 await expect(batchCard).toHaveCount(1);
 await expect(assistant.getByRole('button',{name:'审阅 SSH 命令',exact:true})).toHaveCount(0);
 await batchCard.getByRole('button',{name:'审阅 SSH 批次'}).click();
 const batchReview=page.getByRole('dialog',{name:'审阅 SSH 批次'});
 await expect(batchReview).toBeVisible();
 await expect.poll(async()=>(await batchReview.boundingBox())?.width??0).toBeGreaterThan(700);
 await expect(batchReview).toContainText('echo exact-script-0');
 await expect(batchReview).toContainText('echo exact-script-1');
 await expect(batchReview).toContainText('以 root 执行');
 await expect(batchReview).toContainText('以登录账户 operator 执行');
 await expect(batchReview.getByRole('button',{name:'统一授权并执行'})).toBeDisabled();
 expect(batchActions).toHaveLength(0);
 await page.setViewportSize({width:390,height:844});
 await expect.poll(async()=>(await batchReview.boundingBox())?.width??0).toBeGreaterThan(320);
 const mobileReview=await batchReview.boundingBox();
 expect(mobileReview.x).toBeGreaterThanOrEqual(0);
 expect(mobileReview.x+mobileReview.width).toBeLessThanOrEqual(390);
 await expect(batchReview.getByRole('checkbox')).toBeVisible();
 await page.setViewportSize({width:1440,height:900});
 await batchReview.getByRole('checkbox').check();
 await batchReview.getByRole('button',{name:'统一授权并执行'}).hover();
 await page.screenshot({path:resolve(output,'ssh-batch-review.png')});
 await batchReview.getByRole('button',{name:'统一授权并执行'}).click();
 await expect(batchCard.getByText('退出码 0',{exact:true})).toHaveCount(2);
 expect(batchActions).toEqual([{confirm:true,expected_revision:'f'.repeat(64),request_id:expect.stringMatching(/^[a-f0-9-]{36}$/)}]);
 await batchCard.getByRole('button',{name:'查看第 2 条命令的输出'}).click();
 await expect(commandOutput).toContainText('verified fixture output');
 await commandOutput.getByRole('button',{name:'关闭'}).click();
 await expect(assistant.getByRole('button',{name:'确认升级',exact:true})).toHaveCount(0);
 const agentReviewButton=assistant.getByRole('button',{name:'审阅升级批次',exact:true});
 await expect(agentReviewButton).toHaveCount(1);
 await agentReviewButton.click();
 const agentBatch=page.getByRole('dialog',{name:'Agent 升级批次'});
 await expect(agentBatch.locator('[data-rollout-host]')).toHaveCount(5);
 await expect(agentBatch.getByRole('button',{name:'统一授权并升级'})).toBeDisabled();
 expect(rolloutActions).toHaveLength(0);
 await screenshot('agent-batch-review.png');
 await agentBatch.getByRole('checkbox').check();
 await agentBatch.getByRole('button',{name:'统一授权并升级'}).click();
 await expect(agentBatch).toContainText('已处理 5 / 5 台');
 expect(rolloutActions).toEqual([{confirm:true,expected_revision:'9'.repeat(64)}]);
 await agentBatch.getByRole('button',{name:'关闭',exact:true}).click();
 await page.reload();
 await expect(batchCard.getByText('退出码 0',{exact:true})).toHaveCount(2);
 await expect(agentReviewButton).toHaveCount(1);
 await box.fill('platform batch approval');
 await assistant.getByRole('button',{name:'发送',exact:true}).click();
 const platformCard=assistant.getByRole('region',{name:'平台变更批次',exact:true});
 await platformCard.getByRole('button',{name:'审阅批次',exact:true}).click();
 const platformReview=page.getByRole('dialog',{name:'平台变更批次',exact:true});
 await expect(platformReview).toContainText('Original board');
 await expect(platformReview).toContainText('Reviewed board');
 await expect(platformReview).toContainText('fixture-build');
 await expect(platformReview.getByRole('button',{name:'统一授权并执行'})).toBeDisabled();
 expect(platformActions).toHaveLength(0);
 await page.setViewportSize({width:390,height:844});
 await expect.poll(async()=>{const rect=await platformReview.boundingBox();return !!rect&&rect.x>=0&&rect.x+rect.width<=390;}).toBe(true);
 await platformReview.getByRole('checkbox').check();
 await platformReview.getByRole('button',{name:'统一授权并执行'}).click();
 await expect(platformCard.getByText('已应用',{exact:true})).toHaveCount(2);
 expect(platformActions).toEqual([{confirm:true,expected_revision:'b'.repeat(64),request_id:expect.stringMatching(/^[a-f0-9-]{36}$/)}]);
 await platformCard.locator('input[type=file]').setInputFiles({name:'fixture.tar.gz',mimeType:'application/gzip',buffer:Buffer.from('fixture')});
 await expect(platformCard.getByText('制品已就绪',{exact:true})).toBeVisible();
 expect(artifactUploads).toEqual([{size:7,digest:expect.stringMatching(/^[a-f0-9]{64}$/)}]);
 await page.reload();
 await expect(platformCard.getByText('制品已就绪',{exact:true})).toBeVisible();
 user.role='member';
 await page.reload();
 await expect(assistant.locator('.lm-assistant-answer').last()).toContainText('Final answer');
 await expect(assistant.getByRole('region',{name:'Agent 运行权限维护'})).toHaveCount(0);
 await expect(assistant.getByRole('region',{name:'SSH 命令',exact:true})).toHaveCount(0);
 await expect(batchCard).toHaveCount(0);
 await expect(platformCard).toHaveCount(0);
 expect(runtimeActions).toHaveLength(3);
 if(errors.length)throw Error(JSON.stringify(errors));
 const result={passed:true,turn_order:turns.map(item=>item.text),cancel_count:cancels.length,composer_width:composer.width,mobile_composer_width:mobileBox.width,mobile_theme:await page.evaluate(()=>document.documentElement.dataset.theme),attachment_kinds:attached.map(item=>item.kind),runtime_actions:runtimeActions.map(item=>item.action),platform_approvals:platformActions.length,artifact_uploads:artifactUploads.length,page_errors:errors};
 await writeFile(resolve(output,'browser.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result));
}finally{await context.close();await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
