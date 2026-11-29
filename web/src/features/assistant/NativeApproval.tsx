import {useEffect, useRef, useState} from 'react';
import {Alert, Button, Checkbox, Modal, Space, Tag} from '../../shared/ui';
import {api, post} from '../../shared/api';
import {useI18n, type Translator} from '../../shared/i18n';
import MachineAgentRolloutDialog from '../../app/MachineAgentRolloutDialog';
import AgentUpdateProgress from './AgentUpdateProgress';

type Kind = 'install' | 'service' | 'operation' | 'task' | 'rollout';
type Ref = {kind: Kind; id: string; machineID?: string};
type NativeRecord = Record<string, any>;
const asRecord = (value: unknown): NativeRecord | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as NativeRecord : undefined;
const nativeID = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;

const toolKinds: Record<string, Kind> = {
  propose_agent_install: 'install', get_agent_installation: 'install',
  propose_service_deployment: 'service', get_service_deployment: 'service',
  propose_operations_action: 'operation', get_operations_run: 'operation',
  propose_task_action: 'task', get_task_proposal: 'task',
  propose_agent_rollout: 'rollout', get_agent_rollout: 'rollout',
};

export function nativeApprovalRef(tool: string, value: unknown): Ref | undefined {
  const kind = toolKinds[tool], root = asRecord(value);
  if (!kind || !root) return undefined;
  const record = asRecord(root.run ?? root.proposal ?? root.deployment ?? root.installation ?? root.rollout) ?? root;
  const id = nativeID(record.id), machineID = nativeID(record.machine_id);
  if (!id || (kind === 'install' && !machineID)) return undefined;
  return {kind, id, machineID};
}

export function nativeApprovalPath({kind, id, machineID}: Ref) {
  const record = encodeURIComponent(id);
  return {
    install: `/machines/${encodeURIComponent(machineID ?? '')}/deployments/${record}`,
    service: `/deployments/${record}`,
    operation: `/operations/runs/${record}`,
    task: `/assistant/task-proposals/${record}`,
    rollout: `/agent-rollouts/${record}`,
  }[kind];
}

const active = new Set(['queued','running','leased','accepted','agent_ready','staging','activating','verifying','rollback_pending','rolling_back']);
const statusOf = (r?: NativeRecord) => String(r?.status ?? r?.state ?? '');
const titles = (t: Translator): Record<Kind, string> => ({
  install: t('安装 Agent', 'Install Agent'), service: t('业务部署', 'Service deployment'),
  operation: t('运维操作', 'Operations action'), task: t('任务提案', 'Task proposal'), rollout: t('Agent 升级批次', 'Agent upgrade rollout'),
});
const statusText = (value: string, t: Translator) => ({
  awaiting_approval: t('待审阅', 'Awaiting review'), queued: t('等待执行', 'Queued'), running: t('执行中', 'Running'),
  agent_ready: t('等待执行', 'Queued'), staging: t('准备制品', 'Staging'), activating: t('正在切换', 'Activating'), verifying: t('正在核对', 'Verifying'),
  succeeded: t('已核验成功', 'Verified success'), applied: t('提案已应用', 'Proposal applied'), cancelled: t('已取消', 'Cancelled'),
  failed: t('失败', 'Failed'), unknown: t('结果待核对', 'Outcome needs verification'), paused: t('已暂停', 'Paused'), rolled_back: t('已回退', 'Rolled back'),
})[value] ?? value;

function preview(kind: Kind, value: NativeRecord) {
  if (kind === 'task') return { operation: value.operation, before: value.before, after: value.after, preview: value.preview, input: value.input };
  if (kind === 'operation' && value.preview) return { resource_revision: value.resource_revision, ...value.preview };
  if (kind === 'service' && value.plan) return { target: value.target_snapshot, ...value.plan };
  return value.plan;
}

function validate(ref: Ref, value: unknown) {
  const record = asRecord(ref.kind === 'operation' ? asRecord(value)?.run : value);
  if (!record || record.id !== ref.id || !statusOf(record) || ref.kind === 'install' && record.machine_id !== ref.machineID)
    throw Error('native review record mismatch');
  return record;
}

export default function NativeApproval({reference, canApprove}: {reference: Ref; canApprove: boolean}) {
  const {t}=useI18n();
  const {kind,id}=reference, path=nativeApprovalPath(reference), label=titles(t)[kind];
  const [record,setRecord]=useState<NativeRecord>();
  const [review,setReview]=useState<NativeRecord>();
  const [checked,setChecked]=useState(false);
  const [rolloutOpen,setRolloutOpen]=useState(false);
  const [loading,setLoading]=useState(false);
  const [busy,setBusy]=useState(false);
  const [readError,setReadError]=useState('');
  const [actionError,setActionError]=useState('');
  const [revision,setRevision]=useState(0);
  const submitting=useRef(false);
  const refresh=()=>setRevision(current=>current+1);

  useEffect(()=>{
    if(!canApprove||busy)return;
    const control=new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, pending=false;
    const read=async()=>{
      try {
        const next=validate(reference,await api(path,{signal:control.signal}));
        if(control.signal.aborted)return;
        setRecord(next);setReadError('');
        pending=active.has(statusOf(next));
      } catch {
        if(!control.signal.aborted)setReadError(t('暂时无法核对原记录','Unable to verify the original record'));
      } finally {
        if(!control.signal.aborted)setLoading(false);
      }
      if(!control.signal.aborted&&pending)timer=setTimeout(read,4000);
    };
    setLoading(true);
    void read();
    return ()=>{control.abort();clearTimeout(timer);};
  },[path,canApprove,busy,revision,t]);

  const current=record?.id===id?record:undefined, status=statusOf(current);
  const expires=Date.parse(String(current?.expires_at??current?.plan?.expires_at??''));
  const expired=Number.isFinite(expires)&&expires<=Date.now();
  const reviewable=status==='awaiting_approval'&&!expired&&!readError&&!!(current&&preview(kind,current));
  async function act(action: 'approve' | 'cancel' | 'reconcile') {
    if(!canApprove||!current||submitting.current||loading||readError)return;
    if(action==='approve'&&(!review||!checked||!reviewable))return;
    submitting.current=true;setBusy(true);setActionError('');
    try {
      const latest=validate(reference,await api(path));
      if(action==='approve') {
        if(statusOf(latest)!=='awaiting_approval'||!preview(kind,latest)||JSON.stringify(preview(kind,review!))!==JSON.stringify(preview(kind,latest)))
          throw Error(t('原计划已变化，请重新审阅','The original plan changed. Review it again.'));
        const endpoint=kind==='service'||kind==='operation'?'approve':'apply';
        const body=kind==='operation'?{revision:latest.resource_revision}
          :kind==='service'?{confirm:true,expected_state:'awaiting_approval'}:{confirm:true};
        await post(`${path}/${endpoint}`,body);
      } else if(action==='reconcile'&&kind==='install'&&statusOf(latest)==='unknown') {
        await post(`${path}/reconcile`,{});
      } else if(action==='cancel'&&statusOf(latest)==='awaiting_approval') {
        await post(`${path}/cancel`,kind==='service'?{confirm:true}:{});
      }
    } catch(problem) {
      setActionError(problem instanceof Error?problem.message:t('执行结果待核对','Verify the operation result'));
    } finally {
      submitting.current=false;setBusy(false);setReview(undefined);setChecked(false);refresh();
    }
  }
  if(!canApprove)return null;
  const destination=current?.plan?.machine?.name ?? current?.target_snapshot?.machine_name ?? current?.preview?.resource?.name;
  const release=review?.plan?.release?.version??review?.plan?.version;
  const steps=Array.isArray(review?.plan?.steps)?review.plan.steps:[];
  const pendingText=expired&&status==='awaiting_approval'?t('计划已过期','Plan expired'):statusText(status,t);
  return <section className="lm-assistant-alert-proposal lm-assistant-native-review" aria-label={label}>
    <div className="lm-assistant-code-task-header">
      <Space wrap><strong>{label}</strong><Tag color={status==='succeeded'||status==='applied'?'success':active.has(status)?'processing':undefined}>{current?pendingText:t('正在核对','Verifying')}</Tag></Space>
      <Button type="text" size="small" disabled={busy} loading={loading} onClick={refresh}>{t('刷新记录','Refresh record')}</Button>
    </div>
    {!!destination&&<p className="lm-assistant-code-task-meta">{String(destination)}</p>}
    {(readError||actionError)&&<Alert type="warning" showIcon title={readError||actionError}/>}
    {typeof current?.error==='string'&&current.error&&<Alert type="warning" showIcon title={current.error}/>}
    <Space wrap>
      {current&&kind==='rollout'&&<Button type="primary" onClick={()=>setRolloutOpen(true)}>{t('审阅升级批次','Review upgrade rollout')}</Button>}
      {current&&kind!=='rollout'&&reviewable&&<Button type="primary" disabled={busy||loading} onClick={()=>{setReview(current);setChecked(false);}}>{t('审阅并确认','Review and confirm')}</Button>}
      {reviewable&&['install','service','operation'].includes(kind)&&<Button disabled={busy||loading} onClick={()=>void act('cancel')}>{t('取消计划','Cancel plan')}</Button>}
      {kind==='install'&&status==='unknown'&&!current?.resolved_at&&<Button loading={busy} disabled={loading||!!readError} onClick={()=>void act('reconcile')}>{t('只读核对首装结果','Verify installation read-only')}</Button>}
    </Space>
    {rolloutOpen&&<MachineAgentRolloutDialog existingID={id} onClose={()=>{setRolloutOpen(false);refresh();}}
      onRefresh={async()=>{refresh();}} renderHostReview={update=><AgentUpdateProgress value={update} canApprove={canApprove}/>}/>}
    {kind!=='rollout'&&<Modal open={!!review} title={label} okText={t('确认执行','Confirm execution')} cancelText={t('返回','Back')}
      confirmLoading={busy} okButtonProps={{disabled:!checked||!reviewable||loading}} cancelButtonProps={{disabled:busy}}
      onOk={()=>void act('approve')} onCancel={()=>{if(!submitting.current){setReview(undefined);setChecked(false);}}} destroyOnHidden>
      {review&&<>
        {(destination||release||review.operation)&&<p><strong>{[destination,release,review.operation].filter(Boolean).join(' · ')}</strong></p>}
        {!!steps.length&&<ol>{steps.map((step: unknown,index: number)=><li key={index}>{String(step)}</li>)}</ol>}
        <details open={!steps.length}><summary>{t('计划内容与影响','Reviewed configuration and impact')}</summary>
          <pre className="lm-assistant-tool-json lm-assistant-native-preview">{JSON.stringify(preview(kind,review),null,2)}</pre>
        </details>
        <Checkbox checked={checked} disabled={busy} onChange={event=>setChecked(event.target.checked)}>{t('我已审阅目标、配置和操作影响','I reviewed the targets, configuration, and operation effects')}</Checkbox></>}
    </Modal>}
  </section>;
}
