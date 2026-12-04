import {useEffect, useRef, useState} from 'react';
import {Alert, Button, Checkbox, Modal, Select, Space, Tag} from '../../shared/ui';
import {api, post} from '../../shared/api';
import {useI18n, type Translator} from '../../shared/i18n';
import {createUUID} from '../../shared/uuid';
import {agentRuntimePath, runtimePlanCanonical, runtimePlanExpired, runtimePlanMatches, type AgentRuntimePlan} from '../../app/agent-runtime-model';
import {reusableMachineCredential, sshAccountPath, type SSHAccount, type SSHCredential} from '../../app/machine-credentials';
import MachineAgentRolloutDialog from '../../app/MachineAgentRolloutDialog';
import AgentUpdateProgress from './AgentUpdateProgress';

type Kind = 'install' | 'uninstall' | 'service' | 'operation' | 'task' | 'rollout' | 'agent-runtime';
type Ref = {kind: Kind; id: string; machineID?: string; agentID?: string};
type NativeRecord = Record<string, any>;
const asRecord = (value: unknown): NativeRecord | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as NativeRecord : undefined;
const nativeID = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;

const toolKinds: Record<string, Kind> = {
  propose_agent_install: 'install', get_agent_installation: 'install',
  propose_agent_uninstall: 'uninstall', get_agent_uninstall: 'uninstall',
  propose_service_deployment: 'service', get_service_deployment: 'service',
  propose_operations_action: 'operation', get_operations_run: 'operation',
  propose_task_action: 'task', get_task_proposal: 'task',
  propose_agent_rollout: 'rollout', group_agent_upgrades: 'rollout', get_agent_rollout: 'rollout',
  get_agent_runtime_maintenance: 'agent-runtime',
};

export function nativeApprovalRef(tool: string, value: unknown): Ref | undefined {
  const kind = toolKinds[tool], root = asRecord(value);
  if (!kind || !root) return undefined;
  if (kind === 'agent-runtime') {
    const maintenance = asRecord(root.maintenance);
    const id = nativeID(maintenance?.id), machineID = nativeID(maintenance?.machine_id);
    const agentID = typeof maintenance?.agent_id === 'string' ? maintenance.agent_id : undefined;
    return id && machineID && agentID ? {kind, id, machineID, agentID} : undefined;
  }
  const record = asRecord(root.run ?? root.proposal ?? root.deployment ?? root.installation ?? root.rollout) ?? root;
  const id = nativeID(record.id), machineID = nativeID(record.machine_id);
  if (!id || (['install','uninstall'].includes(kind) && !machineID)) return undefined;
  return {kind, id, machineID};
}

export function nativeApprovalPath({kind, id, machineID}: Ref) {
  const record = encodeURIComponent(id);
  return {
    install: `/machines/${encodeURIComponent(machineID ?? '')}/deployments/${record}`,
    uninstall: `/machines/${encodeURIComponent(machineID ?? '')}/uninstallations/${record}`,
    service: `/deployments/${record}`,
    operation: `/operations/runs/${record}`,
    task: `/assistant/task-proposals/${record}`,
    rollout: `/agent-rollouts/${record}`,
    'agent-runtime': `${agentRuntimePath(machineID ?? '')}/plans/${record}`,
  }[kind];
}

const active = new Set(['queued','running','leased','accepted','agent_ready','staging','activating','verifying','rollback_pending','rolling_back']);
const statusOf = (r?: NativeRecord) => String(r?.status ?? r?.state ?? '');
const titles = (t: Translator): Record<Kind, string> => ({
  install: t('安装 Agent', 'Install Agent'), service: t('业务部署', 'Service deployment'),
  uninstall: t('卸载 Agent', 'Uninstall Agent'),
  operation: t('运维操作', 'Operations action'), task: t('任务提案', 'Task proposal'), rollout: t('Agent 升级批次', 'Agent upgrade rollout'),
  'agent-runtime': t('Agent 运行权限维护', 'Agent runtime permission maintenance'),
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
  if (!record || record.id !== ref.id || !statusOf(record) || ['install','uninstall'].includes(ref.kind) && record.machine_id !== ref.machineID)
    throw Error('native review record mismatch');
  if (ref.kind === 'agent-runtime' && !runtimePlanMatches(record as AgentRuntimePlan, {id: ref.machineID!, agent_id: ref.agentID}))
    throw Error('runtime maintenance record mismatch');
  return record;
}

export default function NativeApproval({reference, canApprove}: {reference: Ref; canApprove: boolean}) {
  const {t}=useI18n();
  const {kind,id}=reference, path=nativeApprovalPath(reference), label=titles(t)[kind];
  const [record,setRecord]=useState<NativeRecord>();
  const [review,setReview]=useState<NativeRecord>();
  const [cancelReview,setCancelReview]=useState<NativeRecord>();
  const [sshCredentials,setSSHCredentials]=useState<SSHCredential[]>();
  const [reconcileCredential,setReconcileCredential]=useState<string>();
  const [credentialError,setCredentialError]=useState(false);
  const [checked,setChecked]=useState(false);
  const [rolloutOpen,setRolloutOpen]=useState(false);
  const [loading,setLoading]=useState(false);
  const [busy,setBusy]=useState(false);
  const [readError,setReadError]=useState('');
  const [actionError,setActionError]=useState('');
  const [revision,setRevision]=useState(0);
  const submitting=useRef(false);
  const runtimeRequest=useRef<{path:string;revision:string;id:string}>(undefined);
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
  const runtime = kind === 'agent-runtime';
  const uninstall = kind === 'uninstall';
  const expires=Date.parse(String(current?.expires_at??current?.plan?.expires_at??''));
  const expired=runtime&&current ? runtimePlanExpired(current as AgentRuntimePlan) : Number.isFinite(expires)&&expires<=Date.now();
  const reviewable=status==='awaiting_approval'&&!expired&&!readError&&!!(current&&preview(kind,current));
  const canCancelHostPlan=(runtime||uninstall)&&status==='awaiting_approval'&&!readError;
  const verifyingHost=canApprove&&(runtime||uninstall)&&status==='unknown';
  const originalCredential=current?.plan?.credential_id??current?.plan?.credential?.id;
  const verificationReady=sshCredentials?.some(credential=>credential.id===reconcileCredential&&reusableMachineCredential(credential));
  useEffect(()=>{
    if(!verifyingHost||!reference.machineID)return;
    const machineID=reference.machineID, control=new AbortController();
    setSSHCredentials(undefined);setCredentialError(false);
    api<SSHAccount[]>(sshAccountPath(machineID),{signal:control.signal}).then(accounts=>{
      if(control.signal.aborted)return;
      const usable=accounts.filter(account=>account.machine_id===machineID)
        .flatMap(account=>account.credentials)
        .filter(credential=>reusableMachineCredential(credential));
      setSSHCredentials(usable);
      setReconcileCredential(previous=>usable.some(credential=>credential.id===previous) ? previous :
        usable.find(credential=>credential.id===originalCredential)?.id);
    }).catch(()=>{if(!control.signal.aborted)setCredentialError(true);});
    return ()=>control.abort();
  },[verifyingHost,reference.machineID,originalCredential,revision]);

  async function act(action: 'approve' | 'cancel' | 'reconcile') {
    if(!canApprove||!current||submitting.current||loading||readError)return;
    if(action==='approve'&&(!review||!checked||!reviewable))return;
    if((runtime||uninstall)&&action==='cancel'&&(!canCancelHostPlan||!cancelReview))return;
    if((runtime||uninstall)&&action==='reconcile'&&(!verifyingHost||!verificationReady))return;
    submitting.current=true;setBusy(true);setActionError('');
    try {
      const latest=validate(reference,await api(path));
      if(runtime) {
        const original=action==='approve'?review:action==='cancel'?cancelReview:current;
        if(!original||original.revision!==latest.revision||runtimePlanCanonical(original.plan)!==runtimePlanCanonical(latest.plan))
          throw Error(t('原计划已变化，请重新审阅','The original plan changed. Review it again.'));
      }
      if(uninstall&&latest.plan?.force_unknown)
        throw Error(t('请在原记录审阅强制维护条件','Review forced maintenance in the original record'));
      if(action==='approve') {
        if(statusOf(latest)!=='awaiting_approval'||!preview(kind,latest)||JSON.stringify(preview(kind,review!))!==JSON.stringify(preview(kind,latest)))
          throw Error(t('原计划已变化，请重新审阅','The original plan changed. Review it again.'));
        const endpoint=kind==='service'||kind==='operation'?'approve':'apply';
        if(runtime) {
          if(runtimePlanExpired(latest as AgentRuntimePlan)) throw Error(t('计划已过期','Plan expired'));
          if(runtimeRequest.current?.path!==path||runtimeRequest.current.revision!==latest.revision)
            runtimeRequest.current={path,revision:latest.revision,id:createUUID()};
          await post(`${path}/apply`,{confirm:true,expected_revision:latest.revision,request_id:runtimeRequest.current.id});
        } else {
          const body=kind==='operation'?{revision:latest.resource_revision}
            :kind==='service'?{confirm:true,expected_state:'awaiting_approval'}:{confirm:true};
          await post(`${path}/${endpoint}`,body);
        }
      } else if(action==='reconcile'&&kind==='install'&&statusOf(latest)==='unknown') {
        await post(`${path}/reconcile`,{});
      } else if(action==='reconcile'&&(runtime||uninstall)&&statusOf(latest)==='unknown') {
        await post(`${path}/reconcile`,{credential_id:reconcileCredential});
      } else if(action==='cancel'&&statusOf(latest)==='awaiting_approval') {
        await post(`${path}/cancel`,kind==='service'||runtime?{confirm:true}:{});
      }
    } catch(problem) {
      setActionError(problem instanceof Error?problem.message:t('执行结果待核对','Verify the operation result'));
    } finally {
      submitting.current=false;setBusy(false);setReview(undefined);setCancelReview(undefined);setChecked(false);refresh();
    }
  }
  if(!canApprove)return null;
  const destination=current?.plan?.machine?.name ?? current?.target_snapshot?.machine_name ?? current?.preview?.resource?.name;
  const release=review?.plan?.release?.version??review?.plan?.version;
  const steps=Array.isArray(review?.plan?.steps)?review.plan.steps:[];
  const modeName=(mode: 'user'|'root')=>mode==='root' ? t('完整管理','Full management') : t('仅监控','Monitoring only');
  const pendingText=expired&&status==='awaiting_approval'?t('计划已过期','Plan expired'):statusText(status,t);
  return <section className="lm-assistant-alert-proposal lm-assistant-native-review" aria-label={label} aria-busy={busy||loading}>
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
      {canCancelHostPlan&&<Button disabled={busy||loading} onClick={()=>setCancelReview(current)}>{t('取消尚未执行的计划','Cancel unexecuted plan')}</Button>}
    </Space>
    {verifyingHost&&<Space wrap>
      <Select aria-label={t('核对用 SSH 凭据','SSH credential for verification')}
        placeholder={t('选择核对用 SSH 凭据','Select an SSH credential for verification')}
        loading={!sshCredentials&&!credentialError} disabled={busy||!sshCredentials?.length}
        value={sshCredentials ? reconcileCredential : undefined} onChange={setReconcileCredential}
        options={sshCredentials?.map(credential=>({value:credential.id,label:`${credential.username} · ${credential.name||credential.id}`}))}/>
      <Button loading={busy} disabled={loading||!!readError||!verificationReady} onClick={()=>void act('reconcile')}>
        {t('通过 SSH 只读核对','Verify read-only over SSH')}
      </Button>
      {credentialError&&<Alert type="warning" showIcon title={t('暂时无法读取登记凭据','Unable to read registered SSH credentials')}/>}
      {sshCredentials?.length===0&&<Button href={`/machines?machine=${encodeURIComponent(reference.machineID!)}&host_tab=execution`}>
        {t('查看主机的 SSH 凭据','View host SSH credentials')}
      </Button>}
    </Space>}
    {(runtime||uninstall)&&<Modal open={!!cancelReview} title={t('取消尚未执行的计划','Cancel unexecuted plan')}
      okText={t('确认取消计划','Confirm cancellation')} cancelText={t('返回','Back')}
      confirmLoading={busy} okButtonProps={{disabled:!canCancelHostPlan||loading,danger:true}} cancelButtonProps={{disabled:busy}}
      onOk={()=>void act('cancel')} onCancel={()=>{if(!submitting.current)setCancelReview(undefined);}} destroyOnHidden>
      <p>{t('取消后，此计划将结束对该主机的维护占用。','Cancelling closes this plan and releases its maintenance hold on the host.')}</p>
    </Modal>}
    {rolloutOpen&&<MachineAgentRolloutDialog existingID={id} onClose={()=>{setRolloutOpen(false);refresh();}}
      onRefresh={async()=>{refresh();}} renderHostReview={update=><AgentUpdateProgress value={update} canApprove={canApprove}/>}/>}
    {kind!=='rollout'&&<Modal open={!!review} title={label} okText={t('确认执行','Confirm execution')} cancelText={t('返回','Back')}
      confirmLoading={busy} okButtonProps={{disabled:!checked||!reviewable||loading,danger:uninstall}} cancelButtonProps={{disabled:busy}}
      onOk={()=>void act('approve')} onCancel={()=>{if(!submitting.current){setReview(undefined);setChecked(false);}}} destroyOnHidden>
      {review&&<>
        {(destination||release||review.operation)&&<p><strong>{[destination,release,review.operation].filter(Boolean).join(' · ')}</strong></p>}
        {runtime&&<p>{modeName(review.plan.from_mode)} → {modeName(review.plan.runtime_mode)}
          {' · '}{t('权限代次','Permission generation')} {review.plan.previous_generation} → {review.plan.permission_generation}
        </p>}
        {uninstall&&<Alert showIcon type={review.plan.purge?'warning':'info'}
          title={review.plan.purge?t('卸载并清除 Agent 配置、身份和缓存','Uninstall and purge Agent configuration, identity and cache'):t('卸载 Agent，保留配置与身份','Uninstall Agent and keep configuration and identity')}/>}
        {!!steps.length&&<ol>{steps.map((step: unknown,index: number)=><li key={index}>{String(step)}</li>)}</ol>}
        <details open={!steps.length}><summary>{t('计划内容与影响','Reviewed configuration and impact')}</summary>
          <pre className="lm-assistant-tool-json lm-assistant-native-preview">{JSON.stringify(preview(kind,review),null,2)}</pre>
        </details>
        <Checkbox checked={checked} disabled={busy} onChange={event=>setChecked(event.target.checked)}>{t('我已审阅目标、配置和操作影响','I reviewed the targets, configuration, and operation effects')}</Checkbox></>}
    </Modal>}
  </section>;
}
