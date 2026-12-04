import IconAction from './ops/IconAction';
import {useCallback,useEffect,useRef,useState} from 'react';
import {useNavigate,useParams,useSearchParams} from 'react-router-dom';
import {ArrowLeftOutlined,ReloadOutlined} from '@ant-design/icons';
import {Alert,Empty,Select,Space,Spin,Table,Tabs,Tag} from '../shared/ui';
import {api} from '../shared/api';
import {useI18n} from '../shared/i18n';
import {errorText,time,type Spec} from './ops/model';
import SystemLogDrawer from './ops/SystemLogDrawer';
import './operations.css';
import SDKTelemetry from './SDKTelemetry';
import Plot from './TelemetryPlot';
import TelemetryCollectionStatus from './TelemetryCollectionStatus';

type MonitoringRead = (signal:AbortSignal) => Promise<Spec>;

function useMonitoringRead(read:MonitoringRead) {
 const [state,setState]=useState<{read?:MonitoringRead;data?:Spec;loading:boolean;error?:string}>({loading:true});
 const refresh=useRef<()=>void>(()=>{});
 useEffect(()=>{
  const controller=new AbortController();
  let pending=false;
  const load=async()=>{
   if(pending||controller.signal.aborted)return;
   pending=true;
   setState(previous=>({...(previous.read===read?previous:{read}),loading:true}));
   try{
    const data=await read(AbortSignal.any([controller.signal,AbortSignal.timeout(45000)]));
    if(!controller.signal.aborted)setState({read,data,loading:false});
   }catch(error){
    if(!controller.signal.aborted)setState(previous=>({...previous,loading:false,error:errorText(error)}));
   }finally{
    pending=false;
   }
  };
  refresh.current=()=>void load();
  void load();
  const timer=setInterval(()=>{if(!document.hidden)void load();},15000);
  return ()=>{clearInterval(timer);controller.abort();};
 },[read]);
 return {...(state.read===read?state:{loading:true}),reload:()=>refresh.current()};
}

export default function ApplicationMonitoring(){
 const {id}=useParams(),{t}=useI18n(),navigate=useNavigate(),[params,setParams]=useSearchParams();
 useEffect(()=>{window.scrollTo({top:0});},[id]);
 const cluster=params.get('cluster_id')??'',deployment=params.get('deployment_id')??'',container=params.get('container_id')??'',machine=params.get('machine_id')??'';
 const requestedMinutes=Number(params.get('minutes')??60);
 const minutes=Number.isFinite(requestedMinutes)&&requestedMinutes>0&&requestedMinutes<=1440?requestedMinutes:60;
 const tab=params.get('tab')??'load',section=['web','logs','sdk'].includes(tab)?tab:'load';
 const resource='/ops/resources/'+encodeURIComponent(id??'');
 const readManifest=useCallback((signal:AbortSignal)=>api<Spec>(resource+'/monitoring',{signal}),[resource]);
 const readTelemetry=useCallback(async(signal:AbortSignal)=>{
  const to=new Date(),from=new Date(to.getTime()-minutes*60000);
  const p=new URLSearchParams({section,from:from.toISOString(),to:to.toISOString()});
  for(const [key,value] of Object.entries({cluster_id:cluster,deployment_id:deployment,container_id:container,machine_id:machine})){
   if(value)p.set(key,value);
  }
  const data=await api<Spec>(resource+'/telemetry?'+p,{signal});
  const results=Object.values<Spec>(data.results??{});
  if(results.length&&results.every(result=>result.status==='error'))
   throw Error(results.map(result=>result.error).filter(Boolean).join(' · '));
  return data;
 },[resource,section,cluster,deployment,container,machine,minutes]);
 const {data:manifest,loading:manifestLoading,error:manifestError,reload:reloadManifest}=useMonitoringRead(readManifest);
 const {data,loading,error,reload:reloadTelemetry}=useMonitoringRead(readTelemetry);
 const load=()=>{reloadManifest();reloadTelemetry();};
 const change=(values:Record<string,string>)=>setParams(previous=>{const next=new URLSearchParams(previous);for(const [key,value] of Object.entries(values)){if(value)next.set(key,value);else next.delete(key);}return next;});
 const resultErrors=Object.values(data?.results??{}).filter((r:any)=>r.status==='error').map((r:any)=>r.error);
 const loadRows:Spec[]=data?.results?.load?.rows??[],webRows:Spec[]=data?.results?.web?.rows??[],instances=(manifest?.application.status.instances??[]).filter((i:Spec)=>(!cluster||i.cluster_id===cluster)&&(!machine||i.machine_id===machine)&&!i.retired);
 const containers=(manifest?.hosts??[]).flatMap((h:Spec)=>h.containers).filter((c:Spec)=>(!cluster||c.cluster_id===cluster)&&(!deployment||c.deployment_id===deployment));
 const webSeries=(key:string)=>webRows.map(r=>({...r,value:r[key],series_label:((manifest?.websites??[]).find((w:Spec)=>w.id===r.website_id)?.name??r.website_id)+' · '+((manifest?.deployments??[]).find((d:Spec)=>d.cluster_id===r.cluster_id)?.cluster_name??r.cluster_id)}));
 const rates=(name:string)=>{const last=new Map<string,Spec>();return loadRows.filter(r=>r.name===name).flatMap(r=>{const p=last.get(r.container_id);last.set(r.container_id,r);const elapsed=p?(Date.parse(r.time)-Date.parse(p.time))/1000:0;return p&&elapsed>0&&Number(r.value)>=Number(p.value)?[{...r,value:(Number(r.value)-Number(p.value))/elapsed}]:[]})};
 return <div className="lm-page lm-operations-page">
  {manifestError&&<Alert showIcon type="warning" title={t('采集状态与容器清单暂时无法更新','Collection status and container inventory could not be refreshed')} description={manifestError}/>}
  {error&&<Alert showIcon type={data?'warning':'error'} title={data?t('正在显示上次读到的监控数据','Showing the last monitoring data received'):t('监控加载失败','Monitoring could not be loaded')} description={error}/>}{resultErrors.map((e,i)=><Alert key={i} showIcon type="error" title={String(e)}/>)}
  <div className="lm-application-filters"><div className="lm-compact-resource"><IconAction label={t('返回应用','Back to applications')} type="text" icon={<ArrowLeftOutlined aria-hidden/>} onClick={()=>navigate('/applications')}/><strong>{manifest?.application.name??t('应用监控','Application monitoring')}</strong><span className="lm-ops-note">{manifest?.application.spec.service_name}</span></div><Space><SystemLogDrawer resourceId={id}/><IconAction label={t('刷新','Refresh')} icon={<ReloadOutlined aria-hidden/>} loading={loading||manifestLoading} onClick={load}/></Space><Select aria-label={t('监控集群','Monitoring cluster')} allowClear placeholder={t('全部集群','All clusters')} value={cluster||undefined} onChange={v=>change({cluster_id:v??'',deployment_id:'',container_id:''})} options={(manifest?.deployments??[]).map((d:Spec)=>({value:d.cluster_id,label:d.cluster_name??d.cluster_id}))}/><Select aria-label={t('监控部署','Monitoring deployment')} allowClear placeholder={t('全部部署实例','All deployment instances')} value={deployment||undefined} onChange={v=>change({deployment_id:v??'',container_id:''})} options={instances.map((i:Spec)=>({value:i.id,label:(manifest?.hosts.find((h:Spec)=>h.id===i.machine_id)?.name??i.machine_id)+' · '+i.id.slice(0,8)}))}/><Select aria-label={t('监控容器','Monitoring container')} allowClear placeholder={t('全部容器','All containers')} value={container||undefined} onChange={v=>change({container_id:v??''})} options={containers.map((c:Spec)=>({value:c.id,label:c.name}))}/><Select aria-label={t('监控时间范围','Monitoring time range')} value={minutes} onChange={v=>change({minutes:String(v)})} options={[{value:15,label:t('最近 15 分钟','Last 15 minutes')},{value:60,label:t('最近 1 小时','Last hour')},{value:360,label:t('最近 6 小时','Last 6 hours')},{value:1440,label:t('最近 24 小时','Last 24 hours')}]}/></div>
  {(manifest?.hosts??[]).filter((h:Spec)=>h.state!=='ready').map((h:Spec)=><Alert key={h.id} showIcon type="warning" title={h.name+' · '+t('采集不可用或观测已过期','Collection unavailable or observation stale')}/>)}
  <TelemetryCollectionStatus hosts={manifest?.hosts??[]}/>
  {data?.waiting&&<Alert type="info" showIcon title={t('等待首次上报','Waiting for the first observation')} description={t('Agent 会自动采集应用容器的负载与日志。','Agent automatically collects application container load and logs.')}/>}
  {Object.values(data?.results??{}).some((r:any)=>r.truncated)&&<Alert type="warning" showIcon title={t('数据量较大，请缩短时间或选择部署、容器','Large result; shorten the range or select a deployment or container')}/>}
  <Spin spinning={loading&&!data}><Tabs activeKey={section} onChange={v=>change({tab:v})} items={[{key:'sdk',label:t('SDK 指标与日志','SDK metrics and logs'),children:<SDKTelemetry data={data}/>},{key:'load',label:t('容器负载','Container load'),children:<><div className="lm-application-charts"><Plot title="CPU (%)" unit="percent" rows={loadRows.filter(r=>r.name==='container.cpu.percent')} range={data?.range}/><Plot title={t('内存使用 (Bytes)','Memory usage (Bytes)')} unit="bytes" rows={loadRows.filter(r=>r.name==='container.memory.used')} range={data?.range}/><Plot title={t('网络接收 (Bytes/s)','Network receive (Bytes/s)')} unit="Bps" rows={rates('container.network.receive_bytes')} range={data?.range}/><Plot title={t('网络发送 (Bytes/s)','Network transmit (Bytes/s)')} unit="Bps" rows={rates('container.network.transmit_bytes')} range={data?.range}/><Plot title={t('磁盘读取 (Bytes/s)','Disk read (Bytes/s)')} unit="Bps" rows={rates('container.disk.read_bytes')} range={data?.range}/><Plot title={t('磁盘写入 (Bytes/s)','Disk write (Bytes/s)')} unit="Bps" rows={rates('container.disk.write_bytes')} range={data?.range}/></div><Table<Spec> rowKey="id" size="small" dataSource={containers} pagination={{pageSize:10}} scroll={{x:670}} columns={[{title:t('容器','Container'),dataIndex:'name',width:160,fixed:'left'},{title:t('状态','State'),dataIndex:'state',width:90,fixed:'left',render:v=><Tag>{v}</Tag>},{title:t('镜像','Image'),dataIndex:'image',width:180},{title:t('部署实例','Deployment instance'),dataIndex:'deployment_id',width:240}]}/></>},{key:'web',label:t('网站流量','Website traffic'),children:<><p className="lm-ops-note">{t('关联网站按集群汇总；QPS 根据入口访问日志计算。','Related websites are grouped by cluster; QPS comes from gateway access logs.')}</p><div className="lm-application-charts"><Plot title={t('网站 QPS（分钟均值）','Website QPS (minute average)')} emptyText={t('此时间范围内暂无网站请求数据','No website request data in this time range')} unit="reqps" rows={webSeries('qps')} range={data?.range}/><Plot title={t('请求耗时 (秒)','Request duration (s)')} emptyText={t('此时间范围内暂无网站请求数据','No website request data in this time range')} unit="s" rows={webSeries('duration')} range={data?.range}/></div></>},{key:'logs',label:t('应用日志','Application logs'),children:<Table<Spec> rowKey="event_id" size="small" dataSource={data?.results?.logs?.rows??[]} pagination={{pageSize:20}} scroll={{x:850}} locale={{emptyText:<Empty description={t('此时间范围内暂无应用日志','No application logs in this time range')}/>}} columns={[{title:t('时间','Time'),dataIndex:'event_time',width:180,render:time},{title:t('容器','Container'),dataIndex:'container_name',width:160},{title:t('级别','Level'),dataIndex:'severity',width:90},{title:t('日志内容','Log message'),dataIndex:'body',render:v=><pre className="lm-application-log">{v}</pre>}]}/>} ]}/></Spin>
 </div>;
}
