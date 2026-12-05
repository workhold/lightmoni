import {useEffect, useRef, useState} from 'react';
import {Alert, Button, Checkbox, Modal, Popconfirm, Space, Tag, Upload} from '../../shared/ui';
import {api, post} from '../../shared/api';
import {useI18n, type Translator} from '../../shared/i18n';
import {RELEASE_ARTIFACT_MAX_BYTES, uploadServiceArtifact} from '../../shared/release-artifact';
import {createUUID} from '../../shared/uuid';
import './platform-plan.css';

type PlanRef = {id: string; sessionID: string};
type Receipt = {id?: string; reference?: string; status: string; review_url?: string; code?: string};
type Item = {action: string; target: string; current: unknown; change: Record<string, unknown>; receipt?: Receipt; error?: string};
type Plan = {id: string; session_id: string; revision: string; status: string; expires_at: string; reason: string; items: Item[]; approval_available?: boolean};

const isID = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export function platformPlanReference(name: string, value: unknown): PlanRef | undefined {
  if (!['propose_platform_changes', 'get_platform_plan'].includes(name)) return;
  const {id, session_id} = (value as {proposal?: Partial<Plan>} | undefined)?.proposal ?? {};
  if (isID(id) && isID(session_id)) return {id, sessionID: session_id};
}

const actionText = (action: string, t: Translator) => ({
  'ssh_account.create': t('登记 SSH 账户', 'Register SSH account'),
  'ssh_account.set_default': t('切换默认 SSH 账户', 'Select default SSH account'),
  'ssh_account.set_default_credential': t('切换默认凭据', 'Select default credential'),
  'ssh_account.remove': t('移除 SSH 账户', 'Remove SSH account'),
  'machine.close_ssh_session': t('关闭 SSH 会话', 'Close SSH session'),
  'docker.install': t('安装 Docker', 'Install Docker'),
  'docker.verify': t('核对 Docker 安装', 'Verify Docker installation'),
  'service.create': t('登记服务', 'Register service'),
  'service.target.create': t('添加部署目标', 'Create deployment target'),
  'service.target.repair': t('修复部署目标并重新预检', 'Repair and recheck deployment target'),
  'service.release.create': t('登记发行', 'Register release'),
  'schedule.create': t('创建定时计划', 'Create schedule'),
  'schedule.update': t('更新定时计划', 'Update schedule'),
  'dashboard.create': t('保存大盘', 'Save dashboard'),
  'dashboard.update': t('更新大盘', 'Update dashboard'),
  'agent.uninstall.plan': t('准备 Agent 卸载计划', 'Prepare Agent uninstall'),
  'agent.update.plan': t('准备 Agent 升级或回滚', 'Prepare Agent upgrade or rollback'),
  'agent.rollout.plan': t('准备 Agent 升级批次', 'Prepare Agent rollout'),
  'agent.rollout.group': t('合并待审批的 Agent 升级', 'Group pending Agent upgrades'),
} as Record<string, string>)[action] ?? action;

const statusText = (status: string, t: Translator) => ({
  awaiting_approval: t('待审阅', 'Awaiting review'), running: t('执行中', 'Running'),
  awaiting_native_approval: t('待审阅原生计划', 'Awaiting native plan review'),
  submitted: t('已派发，等待回执', 'Dispatched, awaiting receipt'),
  applied: t('已应用', 'Applied'), succeeded: t('已完成', 'Completed'),
  failed: t('失败', 'Failed'), unknown: t('结果待核对', 'Outcome needs verification'),
  cancelled: t('已取消或过期', 'Cancelled or expired'),
} as Record<string, string>)[status] ?? status;

function itemLabel(item: Item) {
  const current = item.current as {name?: string; title?: string; machine?: {name?: string}; service?: {name?: string}} | null;
  const value = item.change.name ?? item.change.title ?? item.change.version ?? item.change.username
    ?? current?.machine?.name ?? current?.service?.name ?? current?.name ?? current?.title;
  return typeof value === 'string' ? value : undefined;
}

function ReleaseUpload({receipt, onUploaded}: {receipt: Receipt; onUploaded: () => void}) {
  const {t} = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <Space wrap>
    <Upload accept=".tar.gz,application/gzip" showUploadList={false} disabled={busy} beforeUpload={file => {
      if (!file.size || file.size > RELEASE_ARTIFACT_MAX_BYTES) {
        setError(t('请选择 64 MiB 以内的非空制品', 'Choose a non-empty artifact up to 64 MiB'));
        return Upload.LIST_IGNORE;
      }
      if (!globalThis.crypto?.subtle) {
        setError(t('上传需要 HTTPS 或 localhost', 'Upload requires HTTPS or localhost'));
        return Upload.LIST_IGNORE;
      }
      setBusy(true);
      setError('');
      void uploadServiceArtifact(receipt.reference!, receipt.id!, file).then(onUploaded)
        .catch(problem => setError(problem instanceof Error ? problem.message : t('上传失败', 'Upload failed')))
        .finally(() => setBusy(false));
      return Upload.LIST_IGNORE;
    }}><Button size="small" loading={busy}>{t('上传并校验制品', 'Upload and verify artifact')}</Button></Upload>
    {error&&<Alert showIcon type="error" title={error}/>}
  </Space>;
}

export default function PlatformPlanProgress({reference, approvalDeferred = false}: {reference: {id: string; sessionID?: string}; approvalDeferred?: boolean}) {
  const {t} = useI18n();
  const planID = encodeURIComponent(reference.id);
  const path = reference.sessionID
    ? `/assistant/sessions/${encodeURIComponent(reference.sessionID)}/platform-plans/${planID}`
    : `/mcp-access/platform-plans/${planID}`;
  const [record, setRecord] = useState<Plan>();
  const [review, setReview] = useState<Plan>();
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState(false);
  const [error, setError] = useState('');
  const [iteration, setIteration] = useState(0);
  const submission = useRef<{revision: string; id: string}>(undefined);
  const submitting = useRef(false);
  const refresh = () => setIteration(value => value + 1);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const value = await api<Plan>(path, {signal: controller.signal});
        if (controller.signal.aborted) return;
        if (value.id !== reference.id || value.session_id !== (reference.sessionID ?? '') || !Array.isArray(value.items))
          throw Error('Platform plan record mismatch');
        setRecord(value);
        setReadError(false);
        if (['running', 'submitted'].includes(value.status)) timer = setTimeout(read, 2500);
      } catch {
        if (!controller.signal.aborted) setReadError(true);
      }
    };
    void read();
    return () => {controller.abort(); clearTimeout(timer);};
  }, [path, reference.id, reference.sessionID, busy, iteration]);

  const pending = record?.status === 'awaiting_approval' && Date.parse(record.expires_at) > Date.now();
  const ready = pending && !approvalDeferred && !readError;
  const canApprove = ready && record.approval_available !== false;
  const closeReview = () => {setChecked(false); setReview(undefined);};
  const act = async (action: 'apply' | 'cancel') => {
    if (!ready || submitting.current || action === 'apply' && (!canApprove || !review || !checked || review.revision !== record.revision)) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      if (action === 'apply' && review) {
        if (submission.current?.revision !== review.revision)
          submission.current = {revision: review.revision, id: createUUID()};
        await post(path + '/apply', {confirm: true, expected_revision: review.revision, request_id: submission.current.id});
      } else await post(path + '/cancel', {});
      closeReview();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : t('无法确认操作结果', 'Unable to confirm the operation result'));
      closeReview();
    } finally {
      submitting.current = false;
      setBusy(false);
      refresh();
    }
  };

  const title = t('平台变更批次', 'Platform changes');
  return <section className="lm-platform-plan lm-assistant-alert-proposal lm-assistant-native-review" aria-label={title} aria-busy={busy||!record&&!readError}>
    <div className="lm-content-toolbar lm-assistant-code-task-header">
      <Space wrap><strong>{title}</strong>{record&&<Tag color={record.status==='succeeded'?'success':record.status==='failed'?'error':undefined}>{statusText(record.status,t)}</Tag>}</Space>
      <Button size="small" type="text" disabled={busy} onClick={refresh}>{t('刷新记录','Refresh record')}</Button>
    </div>
    {(readError||error)&&<Alert showIcon type="warning" title={error||t('暂时无法读取平台变更记录','Unable to read platform changes')}/>}
    {pending&&record.approval_available===false&&<Alert showIcon type="warning" title={t('原 MCP 授权已失效，请重新提交提案。','The MCP grant has expired or been revoked. Submit a new proposal.')}/>}
    {record&&<ol>
      {record.items.map((item,index) => {
        const label = itemLabel(item);
        const receipt = item.receipt;
        const url = receipt?.review_url;
        return <li key={item.target||index}>
          <Space wrap>
            <span>{actionText(item.action,t)}{label&&` · ${label}`}</span>
            {receipt&&<Tag>{statusText(receipt.status,t)}</Tag>}
            {receipt?.code==='ready'&&<Tag color="success">{t('制品已就绪','Artifact ready')}</Tag>}
            {receipt?.code==='pending_artifact'&&receipt.id&&receipt.reference&&<ReleaseUpload receipt={receipt} onUploaded={refresh}/>}
            {url?.startsWith('/')&&!url.startsWith('//')&&!url.includes('\\')&&<Button type="link" size="small" href={url}>{t('打开原记录','Open original record')}</Button>}
          </Space>
          {item.error&&<Alert type="warning" showIcon title={item.error}/>}
          {receipt?.code&&['failed','unknown'].includes(receipt.status)&&<Alert type="warning" showIcon title={receipt.code}/>}
        </li>;
      })}
    </ol>}
    {pending&&<Space wrap>
      <Button type="primary" disabled={!canApprove||busy} onClick={() => {setReview(record); setChecked(false);}}>
        {t('审阅批次','Review batch')}
      </Button>
      <Popconfirm title={t('取消整批平台变更？','Cancel all changes in this batch?')} onConfirm={() => void act('cancel')}>
        <Button disabled={!ready||busy}>{t('取消计划','Cancel plan')}</Button>
      </Popconfirm>
    </Space>}
    {review&&<Modal open title={title} okText={t('统一授权并执行','Approve and execute batch')} cancelText={t('返回','Back')}
      confirmLoading={busy} okButtonProps={{disabled:!checked||!canApprove||review.revision!==record?.revision}}
      cancelButtonProps={{disabled:busy}} onOk={() => void act('apply')} onCancel={() => {if (!submitting.current) closeReview();}}>
      <p>{review.reason}</p>
      <ol>{review.items.map(item => <li key={item.target}>
        <strong>{actionText(item.action,t)}{itemLabel(item)&&` · ${itemLabel(item)}`}</strong>
        <details open><summary>{t('目标与变更','Target and changes')}</summary>
          <pre className="lm-platform-plan-preview lm-assistant-tool-json lm-assistant-native-preview">{JSON.stringify({[t('当前','Current')]:item.current,[t('变更','Change')]:item.change},null,2)}</pre>
        </details>
      </li>)}</ol>
      <Checkbox checked={checked} disabled={busy} onChange={event => setChecked(event.target.checked)}>
        {t('我已审阅以上目标及变更','I reviewed the targets and changes above')}
      </Checkbox>
    </Modal>}
  </section>;
}
