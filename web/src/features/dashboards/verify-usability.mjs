import { mediaDirectory } from '../../../../scripts/qa-artifacts.mjs';
import {chromium,expect} from '@playwright/test';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';

const base=process.env.LIGHTMONI_UI_URL??'http://localhost:5178',run=process.env.LIGHTMONI_QA_RUN??'1';
const output=resolve(import.meta.dirname,'../../../../docs/evidence/usability-polish');
await mkdir(output,{recursive:true});
const mediaOutput=mediaDirectory(output);
let browser;try{browser=await chromium.launch({headless:true});}catch{browser=await chromium.launch({headless:true,channel:'chrome'});}
const context=await browser.newContext({viewport:{width:1440,height:1000},recordVideo:run==='1'?{dir:mediaOutput,size:{width:1440,height:1000}}:undefined});
await context.addInitScript(()=>{localStorage.setItem('lightmoni.nav.collapsed','false');if(!localStorage.getItem('lightmoni.appearance'))localStorage.setItem('lightmoni.appearance','dark');});
const page=await context.newPage(),errors=[],checks=[],owned=new Set(),cleanup=[];
page.on('pageerror',e=>errors.push(e.message));
page.on('dialog',async dialog=>{errors.push('unexpected native dialog: '+dialog.type());await dialog.dismiss();});
// Port 5173 belongs to another project. In development, this QA browser relays
// mutations to the real center using its configured Origin; production is direct.
const center=process.env.LIGHTMONI_QA_CENTER_URL??'http://localhost:18380';
await page.route('**/api/v1/**',async route=>{if(new URL(base).origin===new URL(center).origin||['GET','HEAD','OPTIONS'].includes(route.request().method()))return route.continue();const url=new URL(route.request().url()),response=await route.fetch({url:center+url.pathname+url.search,headers:{...route.request().headers(),origin:new URL(center).origin}});await route.fulfill({response});});
async function json(path,options){const response=await context.request.fetch(base+'/api/v1'+path,options);if(!response.ok())throw new Error(path+': '+response.status()+' '+await response.text());return response.json();}
async function shot(name,fullPage=true){await page.screenshot({path:resolve(mediaOutput,`${run}-${name}.png`),fullPage,animations:'disabled'});}
async function noOverflow(){expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);}
const unique=run+'-'+Date.now(),originalTitle='操作体验 QA '+unique,savedTitle='保存体验 QA '+unique,copyTitle='副本体验 QA '+unique;
let releaseList,releaseSave;
try{
 await json('/auth/login',{method:'POST',data:{name:process.env.LIGHTMONI_TEST_USER??'local-admin',password:process.env.LIGHTMONI_TEST_PASSWORD??'local-demo-password'}});
 const panel={id:crypto.randomUUID(),title:'查询预览 QA',type:'stat',queries:[{refId:'A',sql:'SELECT 1 AS value'}],options:{y:'value'},grid:{x:0,y:0,w:12,h:7}};
 const fixture=await json('/dashboards',{method:'POST',data:{title:originalTitle,description:'检索标记 '+unique,panels:[panel],variables:[],range:{from:'now-1h',to:'now'},refresh:0}});owned.add(fixture.id);
 let rejectList=false,rejectCatalog=true,holdList=true,catalogRequests=0;
 const listGate=new Promise(resolve=>{releaseList=resolve;});
 await page.route('**/api/v1/dashboards',async route=>{if(route.request().method()!=='GET')return route.fallback();if(holdList)await listGate;if(rejectList)return route.fulfill({status:503,json:{error:'QA 列表暂不可用'}});await route.fallback().catch(()=>{});});
 await page.route('**/api/v1/catalog/tables',route=>{
  catalogRequests++;
  return rejectCatalog?route.fulfill({status:503,json:{error:'QA 数据目录暂不可用'}}):route.fallback();
 });
 await page.goto(base+'/overview');
 await expect(page.getByRole('link',{name:'打开监控大盘'})).toBeVisible();
 await expect(page.getByText('已接入的数据',{exact:true})).toHaveCount(0);
 await page.goto(base+'/dashboards');await expect(page.getByText('读取中',{exact:true})).toBeVisible();await expect(page.locator('.lm-dashboard-list .ant-spin')).toBeVisible();
 holdList=false;releaseList();await expect(page.getByRole('button',{name:originalTitle,exact:true})).toBeVisible();
 await expect(page.getByRole('heading',{name:'从采集数据快速开始',exact:true})).toHaveCount(0);
 await expect(page.getByRole('button',{name:'新建大盘',exact:true})).toBeVisible();
 expect(catalogRequests).toBe(0);
 checks.push('概览保留导航；大盘仅展示列表操作且不请求模板目录');
 rejectList=true;await page.getByRole('button',{name:'刷新列表',exact:true}).click();await expect(page.getByText('QA 列表暂不可用',{exact:true})).toBeVisible();await expect(page.getByRole('button',{name:originalTitle,exact:true})).toBeVisible();rejectList=false;await page.getByRole('button',{name:'重试列表',exact:true}).click();await expect(page.getByText('QA 列表暂不可用',{exact:true})).toHaveCount(0);checks.push('刷新失败保留现有列表；列表重试实际重新读取');
 const search=page.getByLabel('搜索大盘',{exact:true});await search.fill('  检索标记 '+unique+'  ');await expect(page.locator('.lm-dashboard-list .ant-table-row')).toHaveCount(1);await search.fill('missing-'+unique);await expect(page.getByText('没有匹配的大盘',{exact:true})).toBeVisible();await page.getByRole('button',{name:'清除搜索',exact:true}).click();await expect(page.getByRole('button',{name:originalTitle,exact:true})).toBeVisible();checks.push('名称/描述搜索忽略首尾空格；无结果提供清除搜索');await shot('list-desktop');
 await page.getByRole('button',{name:'收起导航',exact:true}).click();for(const width of [750,390]){await page.setViewportSize({width,height:900});await noOverflow();await expect(page.locator('.lm-dashboard-list th')).toHaveCount(3);if(width===390)expect(await page.locator('.lm-dashboard-list .ant-table-content').evaluate(node=>node.scrollWidth>node.clientWidth)).toBe(true);await shot('list-'+width);if(width===390)await shot('list-390-viewport',false);}
 checks.push('750/390px 页面无横向溢出，窄屏表格内部可滚动');
 await page.setViewportSize({width:1440,height:1000});let rejectDetail=true,detailRequests=0;
 await page.route('**/api/v1/dashboards/'+fixture.id,route=>{if(route.request().method()!=='GET')return route.fallback();detailRequests++;return rejectDetail?route.fulfill({status:503,json:{error:'QA 详情读取失败'}}):route.fallback();});
 await page.getByRole('button',{name:originalTitle,exact:true}).click();await expect(page.getByText('QA 详情读取失败',{exact:true})).toBeVisible();const beforeRetry=detailRequests;rejectDetail=false;await page.getByRole('button',{name:/^重\s*试$/}).click();await expect(page.getByRole('heading',{name:originalTitle,exact:true})).toBeVisible();expect(detailRequests).toBeGreaterThan(beforeRetry);await expect(page.locator('.lm-dashboard-stat strong')).toHaveText('1.00');checks.push('详情失败后重试发起新的 GET，真实查询结果恢复');
 await expect(page.getByText('数据表与模板读取失败：QA 数据目录暂不可用',{exact:true})).toBeVisible();
 rejectCatalog=false;
 await page.getByRole('button',{name:'重试数据目录',exact:true}).click();
 await expect(page.getByText('数据表与模板读取失败：QA 数据目录暂不可用',{exact:true})).toHaveCount(0);
 checks.push('大盘详情仍读取数据和模板，目录故障可以重试');
 await page.getByRole('button',{name:'编辑 查询预览 QA',exact:true}).click();await page.getByRole('textbox',{name:'面板名称',exact:true}).fill('保留的未保存输入');await page.getByRole('button',{name:'应用到大盘',exact:true}).click();await expect(page.getByText('未保存更改',{exact:true})).toBeVisible();await page.getByRole('button',{name:'所有大盘',exact:true}).click();await expect(page.getByRole('dialog',{name:'有未保存的大盘更改',exact:true})).toBeVisible();await page.getByRole('button',{name:'继续编辑',exact:true}).click();await page.reload();await expect(page.getByText('保留的未保存输入',{exact:true}).first()).toBeVisible();await expect(page.getByText('未保存更改',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'保存更改',exact:true}).click();const saveDialog=page.getByRole('dialog',{name:'保存大盘',exact:true}),title=saveDialog.getByRole('textbox',{name:'大盘名称',exact:true});await title.fill(savedTitle);
 let rejectSave=true,holdSave=false;const saveGate=new Promise(resolve=>{releaseSave=resolve;});
 await page.route('**/api/v1/dashboards/'+fixture.id,async route=>{if(route.request().method()!=='PUT')return route.fallback();if(rejectSave)return route.fulfill({status:503,json:{error:'QA 保存暂不可用'}});if(holdSave)await saveGate;return route.fallback();});
 await saveDialog.getByRole('button',{name:/确认保存$/}).click();await expect(saveDialog.getByText('QA 保存暂不可用',{exact:true})).toBeVisible();await expect(title).toHaveValue(savedTitle);await expect(title).toBeEnabled();rejectSave=false;holdSave=true;await saveDialog.getByRole('button',{name:/确认保存$/}).click();await expect(title).toBeDisabled();await expect(saveDialog.getByRole('button',{name:/^取\s*消$/})).toBeDisabled();releaseSave();await expect(saveDialog).toBeHidden();await expect(page.getByText('大盘已保存',{exact:true})).toBeVisible();
 const saved=await json('/dashboards/'+fixture.id);expect(saved.title).toBe(savedTitle);expect(saved.panels[0].title).toBe('保留的未保存输入');expect(saved.revision).toBe(2);await page.reload();await expect(page.getByRole('heading',{name:savedTitle,exact:true})).toBeVisible();await expect(page.getByText('未保存更改',{exact:true})).toHaveCount(0);checks.push('离开提示与刷新草稿保留；保存失败保留输入，保存中锁定表单，成功提示且真实读回');await shot('saved-dashboard');
 await page.goto(`${base}/dashboards/${fixture.id}?panel=${panel.id}&tab=alerts&from=now-1h&to=now`);await expect(page.getByRole('textbox',{name:'面板名称',exact:true})).toBeVisible();await page.getByRole('button',{name:'放弃修改',exact:true}).click();await page.getByRole('button',{name:'更多大盘操作',exact:true}).click();await page.getByRole('menuitem',{name:/复制大盘/}).click();const copyDialog=page.getByRole('dialog',{name:'另存为独立副本',exact:true});await copyDialog.getByRole('textbox',{name:'大盘名称',exact:true}).fill(copyTitle);const copyResponse=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname.endsWith('/copy'));await copyDialog.getByRole('button',{name:/确认保存$/}).click();const copied=await(await copyResponse).json();owned.add(copied.id);await expect(copyDialog).toBeHidden();await expect(page.getByRole('heading',{name:copyTitle,exact:true})).toBeVisible();const copyID=new URL(page.url()).pathname.split('/').at(-1);owned.add(copyID);expect(copyID).not.toBe(fixture.id);expect(new URL(page.url()).searchParams.has('panel')).toBe(false);expect(new URL(page.url()).searchParams.has('tab')).toBe(false);expect(new URL(page.url()).searchParams.get('from')).toBe('now-1h');expect((await json('/dashboards/'+copyID)).panels[0].id).not.toBe(panel.id);checks.push('从告警深链接复制大盘时移除旧面板定位，保留时间筛选');
 await page.getByRole('button',{name:'所有大盘',exact:true}).click();await search.fill(copyTitle);await page.locator('.lm-dashboard-list .ant-table-row').getByRole('button',{name:/^删\s*除$/}).click();const copy=await json('/dashboards/'+copyID);await json('/dashboards/'+copyID,{method:'PUT',data:{...copy,title:copyTitle+' · 已更新'}});await page.getByRole('dialog',{name:'删除大盘 · '+copyTitle,exact:true}).getByRole('button',{name:/删除大盘$/}).click();await expect(page.getByText('大盘已被更新，已读取最新版本。请检查名称后再次确认删除。',{exact:true})).toBeVisible();const latestDelete=page.getByRole('dialog',{name:'删除大盘 · '+copyTitle+' · 已更新',exact:true});await expect(latestDelete).toBeVisible();await expect(page.getByRole('dialog',{name:'大盘版本冲突',exact:true})).toHaveCount(0);await latestDelete.getByRole('button',{name:/删除大盘$/}).click();await expect(latestDelete).toBeHidden();await expect(page.getByText('大盘已删除',{exact:true})).toBeVisible();expect((await context.request.get(base+'/api/v1/dashboards/'+copyID)).status()).toBe(404);owned.delete(copyID);checks.push('真实删除版本冲突读取最新名称与版本，再次确认可删除；不出现保存覆盖操作');
 await search.fill('');await page.evaluate(()=>localStorage.setItem('lightmoni.appearance','light'));await page.reload();await expect(page.locator('html')).toHaveAttribute('data-theme','light');await shot('list-light');await page.locator('html').evaluate(node=>{node.style.zoom='2';});await expect(page.getByRole('button',{name:'新建大盘',exact:true})).toBeVisible();await shot('list-200');await page.locator('html').evaluate(node=>{node.style.zoom='';});
 await page.setViewportSize({width:390,height:900});await page.goto(base+'/data?tab=templates');await expect(page.locator('.lm-template-grid .lm-template').first()).toBeVisible();await noOverflow();await shot('data-templates-390');checks.push('共享模板在数据接入页同样适配窄屏；浅色主题与 200% 检查');
 await page.setViewportSize({width:1440,height:1000});await page.goto(base+'/logs');await expect(page.getByRole('heading',{name:'日志探索',exact:true})).toBeVisible();await page.goto(base+'/query?sql=SELECT%201');await expect(page).toHaveURL(base+'/');await page.goBack();await expect(page).toHaveURL(base+'/logs');checks.push('已移除工作台的旧链接替换历史记录，返回不会困在重定向中');
 expect(errors).toEqual([]);console.log(JSON.stringify({run,passed:true,checks}));
 await writeFile(resolve(output,`${run}-report.json`),JSON.stringify({run,passed:true,checks,errors,fixtures:'真实 SQLite/ClickHouse；仅延迟与 503 故障受控；临时大盘结束后按最新版本删除'},null,2)+'\n');
}catch(error){await shot('failure').catch(()=>{});await writeFile(resolve(output,`${run}-report.json`),JSON.stringify({run,passed:false,checks,errors,error:String(error)},null,2));console.error(error);process.exitCode=1;}
finally{
 releaseList?.();releaseSave?.();
 for(const id of owned){try{const d=await json('/dashboards/'+id);const removed=await json(`/dashboards/${id}?revision=${d.revision}`,{method:'DELETE'});if(!removed.deleted)throw new Error('cleanup did not delete fixture');cleanup.push(id);}catch(error){console.error('QA fixture cleanup failed:',id,String(error));process.exitCode=1;}}
 await writeFile(resolve(output,`${run}-cleanup.json`),JSON.stringify({deleted:cleanup},null,2));await context.close();if(run==='1'&&page.video())await page.video().saveAs(resolve(mediaOutput,'1-interactions.webm'));await browser.close();
}
