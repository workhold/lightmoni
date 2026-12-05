import { createUUID } from '../../shared/uuid';
import CatalogPreview from './CatalogPreview';
import LogoCredits from './LogoCredits';
import ApplicationLogo from './ApplicationLogo';
import { useEffect, useState, useRef } from 'react';
import { Alert, Button, Drawer, Empty, Form, Input, Select, Space, Spin, Table, Tabs, Tag } from '../../shared/ui';
import { api } from '../../shared/api';
import { useI18n } from '../../shared/i18n';
import type { CatalogSync, CatalogTemplate, Machine, Resource, Spec } from './model';
import { errorText, time } from './model';
import CatalogInstallFields from './CatalogInstallFields';
type Props = {
  open: boolean;
  onClose: () => void;
  resources: Resource[];
  machines: Machine[];
  clusterId?: string;
  onInstalled: (resource: Resource, deploymentError?: string) => Promise<void>;
  catalogSync?: CatalogSync;
  onCatalogChanged?: () => void;
  openrestyOnly?: boolean;
  embedded?: boolean;
};
const syncErrors: Record<string,[string,string]> = {
  catalog_download_failed: ['暂时无法访问目录源，当前目录仍可用。','The catalog source is unavailable. The current catalog remains available.'],
  catalog_cache_invalid: ['离线缓存校验失败，正在使用内置目录。','The offline cache failed verification. The bundled catalog is in use.'],
  invalid_catalog_bundle: ['无法读取此目录包。','This catalog package could not be read.'],
  invalid_catalog_signature: ['目录签名校验失败。','Catalog signature verification failed.'],
  invalid_catalog_manifest: ['目录包内容格式不正确。','The catalog package has invalid content.'],
  catalog_revision_older: ['目录包的修订低于当前目录。','This package is older than the active catalog.'],
  catalog_revision_conflict: ['同一修订的目录内容有冲突。','Catalog contents conflict for the same revision.'],
  catalog_history_changed: ['目录包改动了已发布的应用或版本。','The package changes previously published applications or versions.'],
  catalog_bundle_too_large: ['目录包不能超过 512 KiB。','The catalog package must be 512 KiB or smaller.'],
  unsupported_catalog_manifest: ['当前 Moni 版本无法读取此目录格式。','This version of Moni cannot read this catalog format.'],
  incompatible_catalog_template: ['目录与当前 Moni 的内置应用配方不兼容。','The catalog is incompatible with a built-in recipe in this version of Moni.'],
};

export default function CatalogDrawer({
  open, onClose, resources, machines, clusterId, onInstalled, catalogSync, onCatalogChanged,
  openrestyOnly = false, embedded = false,
}: Props) {
 const requestID=useRef(createUUID());
 const [category,setCategory]=useState('all'),[keyword,setKeyword]=useState('');
 const {t}=useI18n(),[templates,setTemplates]=useState<CatalogTemplate[]>([]),[loading,setLoading]=useState(false),[error,setError]=useState(''),[template,setTemplate]=useState<CatalogTemplate>(),[busy,setBusy]=useState(false),[advanced,setAdvanced]=useState(false),[refresh,setRefresh]=useState(0),[form]=Form.useForm();
 const fileInput = useRef<HTMLInputElement>(null);
 const [sync, setSync] = useState<CatalogSync>();
 const [syncAction, setSyncAction] = useState<'refresh' | 'import'>();
 const [syncResult, setSyncResult] = useState<{ changed?: boolean; error?: string }>();
 const [loadError, setLoadError] = useState('');
 const report = (code: string) => syncErrors[code] ? t(...syncErrors[code]) : code;

 useEffect(() => {
   if (!open) return;
   setCategory('all');
   setKeyword('');
   setTemplate(undefined);
   setError('');
   setSyncResult(undefined);
 }, [open, openrestyOnly]);

 useEffect(() => {
   if (catalogSync) setSync(catalogSync);
 }, [catalogSync]);

 useEffect(() => {
   if (!open) return;
   const controller = new AbortController();
   setLoading(true);
   setLoadError('');
   api<{templates: CatalogTemplate[]; sync?: CatalogSync}>('/ops/catalog', { signal: controller.signal }).then(data => {
     if (controller.signal.aborted) return;
     const items = data.templates ?? [];
     setTemplates(items);
     if (data.sync) setSync(data.sync);
     if (openrestyOnly) {
       const entry = items.find(item => item.id === 'openresty' || item.spec?.role === 'openresty');
       if (entry) setTemplate(selected => selected ?? entry);
       else setLoadError('openresty_template_unavailable');
     }
   }).catch(reason => {
     if (!controller.signal.aborted) setLoadError(errorText(reason));
   }).finally(() => {
     if (!controller.signal.aborted) setLoading(false);
   });
   return () => controller.abort();
 }, [open, openrestyOnly, refresh, catalogSync?.revision]);

 async function updateCatalog(action: 'refresh' | 'import', file?: File) {
   if (syncAction) return;
   if (file && file.size > 512 * 1024) {
     setSyncResult({ error: 'catalog_bundle_too_large' });
     return;
   }
   setSyncAction(action);
   setSyncResult(undefined);
   try {
     const result = await api<{sync: CatalogSync}>('/ops/catalog/' + action, {
       method: 'POST',
       ...(file ? { body: await file.text() } : {}),
     });
     const changed = result.sync.revision !== sync?.revision;
     setSync(result.sync);
     setSyncResult({ changed, error: result.sync.error });
     if (changed) {
       setRefresh(value => value + 1);
       onCatalogChanged?.();
     }
   } catch (reason) {
     setSyncResult({ error: errorText(reason) });
   } finally {
     setSyncAction(undefined);
   }
 }

 const sources = {
   bundled: t('内置目录', 'Bundled catalog'),
   online: t('已同步目录', 'Synced catalog'),
   imported: t('离线导入目录', 'Imported catalog'),
 };
 const directoryState = syncResult?.error ?? sync?.error;
 const statusControls = !openrestyOnly && sync && <div className="lm-catalog-sync">
   <Space wrap size={[8, 8]}>
     <Button loading={syncAction === 'refresh'} disabled={!!syncAction || !sync.online_enabled} onClick={() => void updateCatalog('refresh')}>
       {t('检查更新', 'Check for updates')}
     </Button>
     <Button loading={syncAction === 'import'} disabled={!!syncAction} onClick={() => fileInput.current?.click()}>
       {t('导入离线目录', 'Import offline catalog')}
     </Button>
     <input ref={fileInput} type="file" accept=".json,application/json" hidden onChange={event => {
       const file = event.currentTarget.files?.[0];
       event.currentTarget.value = '';
       if (file) void updateCatalog('import', file);
     }}/>
     <span className="lm-ops-note" role="status">
       {sources[sync.source]} · {t('修订', 'Revision')} {sync.revision}
       {sync.checking && ' · ' + t('正在检查', 'Checking')}
       {!sync.online_enabled && ' · ' + t('联网检查已关闭', 'Online checks disabled')}
       {sync.checked_at && ' · ' + t('上次检查', 'Last checked') + ' ' + time(sync.checked_at)}
       {syncResult?.changed === true && ' · ' + t('目录已更新', 'Catalog updated')}
       {syncResult?.changed === false && !directoryState && ' · ' + t('目录无变化', 'Catalog unchanged')}
     </span>
   </Space>
   {directoryState && <Alert showIcon type="warning" title={report(directoryState)}/>}
 </div>;
 useEffect(()=>{if(!template)return;setAdvanced(false);requestID.current=createUUID();form.resetFields();form.setFieldsValue({automatic_placement:!clusterId,name:template.name,version:template.version,spec:{source:{type:'store',template_id:template.id},deployments:[{cluster_id:clusterId,machine_ids:[],replicas:1,cpu:template.resources?.cpu??(template.id==='mysql'?1:.25),memory_mb:template.resources?.memory_mb??(template.id==='mysql'?512:128)}],deployment_mode:template.managed_recommended?'managed':'manual',role:template.spec?.role??(template.id==='openresty'?'openresty':'generic'),service_name:'',stateful:Boolean(template.spec?.stateful)},listen_ip:template.spec?.ports?.[0]?.host_ip??'0.0.0.0',parameters:Object.fromEntries((template.parameters??[]).map(p=>[p.key,p.default]))})},[template,clusterId,form]);
 const errorMessages:Record<string,[string,string]>={duplicate_application_deployment:['部署集群重复。请移除重复的安装位置；同一集群的多台机器请在一处选择。','A cluster is selected more than once. Remove the duplicate target and select its machines in one deployment.'],quick_install_no_available_machine:['没有资源足够的在线机器，请检查集群容量和 Agent 状态','No online machine has enough resources. Check cluster capacity and Agent status'],quick_install_domain_not_hosted:['此域名尚未托管，请先在域名管理添加托管区域','Add this domain in DNS management first'],quick_install_acme_account_required:['请先在证书管理配置 ACME 账号；之后安装会自动申请证书','Configure an ACME account in Certificates; installation will then request certificates automatically'],quick_install_cname_subdomain_required:['请使用子域名，域名根记录不能直接使用 CNAME','Use a subdomain; the zone apex cannot use a standard CNAME'],catalog_parameter_required:['请填写必需的安装参数','Enter all required installation parameters'],invalid_catalog_parameter:['安装参数格式不正确，请检查长度、地址和选项','Check parameter lengths, addresses and options'],catalog_fixed_host_port_required:['此应用需要固定宿主端口，不能使用自动分配','This application requires fixed published ports'],catalog_nacos_grpc_port_offset:['Nacos gRPC 端口必须等于 API 端口 +1000','The Nacos gRPC port must equal the API port +1000'],catalog_rocketmq_fixed_broker_ports:['RocketMQ Broker 端口须使用 10911、10909 和 10912','RocketMQ requires broker ports 10911, 10909 and 10912'],catalog_stable_host_ports_required:['各部署的端口必须与应用广播地址一致','Deployment ports must match the advertised endpoint'],catalog_deployment_mode_unsupported:['此应用需要手动指定机器','Choose machines for this application'],catalog_architecture_unsupported:['目标机器的 CPU 架构不支持此应用','The target CPU architecture is not supported'],catalog_bucket_names_must_differ:['公开和私有 Bucket 必须使用不同名称','Use different names for public and private buckets']};
 const installError=(e:unknown)=>{const code=errorText(e);return errorMessages[code]?t(...errorMessages[code]):code};
 async function install(_values:Spec){if(!template||busy)return;const values=form.getFieldsValue(true);setBusy(true);setError('');try{const result=await api<{resource:Resource;deployment_error?:string}>('/ops/catalog/'+encodeURIComponent(template.id)+'/install',{method:'POST',body:JSON.stringify({name:values.name,service_name:values.spec.service_name,deployment_mode:values.spec.deployment_mode,deployments:values.automatic_placement===false?values.spec.deployments:undefined,domain:values.domain,request_id:requestID.current,version:values.version,parameters:values.parameters,host_ports:values.host_ports,listen_ip:template.id==='openresty'?undefined:values.listen_ip,confirmed:true})});await onInstalled(result.resource,result.deployment_error);setTemplate(undefined)}catch(e){setError(installError(e))}finally{setBusy(false)}}
 const descriptions:Record<string,string>={registry:'A private image registry with persistent data. Use Private images to install the system image cache.',mysql:'MySQL with an independent data directory for each installation.',redis:'Independent Redis installations with AOF enabled and persistent local data.',openresty:'A shared website gateway deployed per cluster on host ports 80 and 443.'};
 const describe=(item:CatalogTemplate)=>t((item.description??'').replace('Redis、MongoDB 等。','Redis、MongoDB。'),item.description_en??descriptions[item.id]??item.description??'');
 const candidates=templates.filter(item=>!openrestyOnly||item.id==='openresty'||item.spec?.role==='openresty');
 const categoryNames:Record<string,[string,string]>={database:['数据库','Databases'],middleware:['中间件','Middleware'],devops:['DevOps','DevOps'],ai:['AI 项目','AI projects'],cache:['缓存','Caching'],web:['网站与网关','Web & gateways'],monitoring:['监控','Monitoring'],search:['搜索服务','Search services'],storage:['云存储','Cloud storage'],tools:['工具','Tools'],other:['其他','Other']};
 const categories=[...new Set(candidates.map(item=>item.category||'other'))].sort((a,b)=>['database','middleware','devops','ai','tools','web','search','storage'].indexOf(a)-['database','middleware','devops','ai','tools','web','search','storage'].indexOf(b));
 const filtered=candidates.filter(item=>(category==='all'||(item.category||'other')===category)&&(!keyword||[item.name,item.description??'',item.description_en??'',item.id].some(v=>v.toLowerCase().includes(keyword.toLowerCase()))));
 const storeContent=<Spin spinning={loading}>{loadError&&!template&&<Alert type="error" showIcon title={t('无法读取应用商店','Unable to load application store')} description={loadError} action={<Button onClick={()=>setRefresh(n=>n+1)}>{t('重试','Retry')}</Button>}/>}{statusControls}<div className="lm-ops-catalog-filters"><Input.Search allowClear aria-label={t('搜索应用商店','Search application store')} placeholder={t('搜索应用名称或用途','Search by application name or purpose')} value={keyword} onChange={e=>setKeyword(e.target.value)}/><div className="lm-catalog-category-tabs"><Tabs activeKey={category} onChange={setCategory} items={[{key:'all',label:t('全部','All')+` (${candidates.length})`},...categories.map(c=>({key:c,label:(categoryNames[c]?t(...categoryNames[c]):c)+` (${candidates.filter(i=>(i.category||'other')===c).length})`}))]}/></div><Select className="lm-catalog-category-select" aria-label={t('应用分类','Application category')} value={category} onChange={setCategory} options={[{value:'all',label:t('全部','All')+` (${candidates.length})`},...categories.map(c=>({value:c,label:(categoryNames[c]?t(...categoryNames[c]):c)+` (${candidates.filter(i=>(i.category||'other')===c).length})`}))]}/></div><div className="lm-catalog-apps" role="list">{filtered.map(item=>{
 const installed=resources.filter(r=>r.kind==='application'&&r.spec.source?.template_id===item.id).length;
 const singleton=(item.id==='openresty'||item.spec?.role==='openresty')&&resources.some(r=>r.kind==='application'&&r.spec.role==='openresty');
 return <article key={item.id} className="lm-catalog-app" role="listitem" aria-label={item.name}><div className="lm-app-card-heading"><ApplicationLogo name={item.name} templateID={item.id}/><div><h3>{item.name}</h3><span className="lm-ops-note">{item.version}</span></div>{installed>0&&<Tag>{t('已安装','Installed')} · {installed}</Tag>}</div><p>{describe(item)}</p><div className="lm-catalog-app-bottom"><Tag>{item.managed_recommended?t('适合托管','Managed recommended'):t('指定机器','Choose machines')}</Tag><Button type="primary" disabled={singleton} onClick={()=>{setTemplate(item);setError('')}}>{singleton?t('已安装','Installed'):t('安装','Install')}</Button></div></article>;
 })}</div>{!filtered.length&&<Empty description={t('没有匹配的应用，请调整分类或搜索','No matching applications; change category or search')}/>}<LogoCredits/></Spin>;
 return <>{embedded&&storeContent}<Drawer open={embedded?!!template:open} title={openrestyOnly?t('安装 OpenResty','Install OpenResty'):t('应用商店','Application store')} size={1000} className="lm-ops-catalog" onClose={()=>{if(!busy){setTemplate(undefined);setError('');onClose()}}} destroyOnHidden>
  {error&&template&&<Alert type="error" showIcon title={t('安装未完成，输入已保留','Installation did not complete; input preserved')} description={error}/>}
  {template?<>{!openrestyOnly&&<Button onClick={()=>{setTemplate(undefined);setError('')}} disabled={busy}>{t('返回应用商店','Back to store')}</Button>}<div className="lm-app-logo-title"><ApplicationLogo name={template.name} templateID={template.id}/><h2>{template.name}</h2></div><p className="lm-ops-note">{describe(template)}</p>{template.notes&&<Alert type="info" showIcon title={t('安装要求','Installation requirements')} description={t(template.notes,template.notes_en??template.notes)}/>}<Space wrap className="lm-catalog-links" style={{marginBottom:16}}>{template.homepage&&<a href={template.homepage} target="_blank" rel="noreferrer">{t('官方网站','Official website')}</a>}{template.repository&&<a href={template.repository} target="_blank" rel="noreferrer">{t('源代码','Source code')}</a>}{template.documentation&&<a href={template.documentation} target="_blank" rel="noreferrer">{t('官方部署文档','Official deployment documentation')}</a>}</Space><Form name="ops-install" form={form} layout="vertical" className="lm-ops-form" disabled={busy} onFinish={install} onFinishFailed={()=>setAdvanced(true)}><div className="lm-ops-grid"><Form.Item name="name" label={t('展示名','Display name')} rules={[{required:true}]}><Input maxLength={128}/></Form.Item><Form.Item name="version" label={t('应用版本','Application version')} rules={[{required:true}]}><Select options={(template.versions?.length?template.versions:[template.version]).map(v=>({value:v,label:v}))}/></Form.Item></div><CatalogInstallFields template={template} resources={resources} machines={machines} advanced={advanced} onAdvanced={setAdvanced}/><CatalogPreview template={template}/><div className="lm-ops-footer"><Button onClick={()=>openrestyOnly?onClose():setTemplate(undefined)} disabled={busy}>{t('取消','Cancel')}</Button><Button type="primary" htmlType="submit" aria-label={t('开始安装','Start installation')} loading={busy}>{t('开始安装','Start installation')}</Button></div></Form></>:storeContent}
 </Drawer></>;
}
