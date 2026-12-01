import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Input, Modal, Space, Tag } from '../../shared/ui';
import { api, post } from '../../shared/api';
import { useI18n } from '../../shared/i18n';
import { createUUID } from '../../shared/uuid';

type Reference = { id: string; session_id: string };
type Command = Reference & {
  machine_id: string; machine_name: string; address: string; port: number; ssh_username: string; credential_id: string;
  run_as: 'login' | 'root'; timeout_seconds: number; revision: string; script: string; reason: string;
  status: 'awaiting_approval' | 'running' | 'cancelled' | 'succeeded' | 'failed' | 'unknown';
  expires_at: string; code: string; exit_code: number | null; output_available: boolean;
};
type Output = { id: string; stdout: string; stderr: string; truncated: boolean };
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

export function sshCommandRef(tool: string, result: unknown): Reference | undefined {
  if (tool !== 'propose_ssh_command' && tool !== 'get_ssh_command') return;
  const value = (result as { proposal?: Partial<Reference> } | undefined)?.proposal;
  if (id(value?.id) && id(value?.session_id)) return {id: value.id, session_id: value.session_id};
}

export default function SSHCommandProgress({reference, onShare}: {
  reference: Reference;
  onShare(sessionID: string, message: string): void;
}) {
  const {t} = useI18n();
  const path = `/assistant/sessions/${encodeURIComponent(reference.session_id)}/ssh-commands/${encodeURIComponent(reference.id)}`;
  const [record, setRecord] = useState<Command>();
  const [review, setReview] = useState<Command>();
  const [confirmed, setConfirmed] = useState(false);
  const [output, setOutput] = useState<Output>();
  const [excerpt, setExcerpt] = useState('');
  const [error, setError] = useState('');
  const [readError, setReadError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const request = useRef<{revision: string; id: string}>(undefined);
  const title = t('SSH 命令', 'SSH command');
  const load = async (signal?: AbortSignal) => {
    const next = await api<Command>(path, {signal});
    if (next.id !== reference.id || next.session_id !== reference.session_id || !/^[a-f0-9]{64}$/.test(next.revision)
      || typeof next.script !== 'string' || !['login','root'].includes(next.run_as))
      throw Error(t('无法核对原命令', 'Unable to verify the original command'));
    return next;
  };

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    const read = async () => {
      try {
        const next = await load(controller.signal);
        if (controller.signal.aborted) return;
        setRecord(next);
        setReadError(false);
        running = next.status === 'running';
      } catch {
        if (!controller.signal.aborted) setReadError(true);
      }
      if (!controller.signal.aborted && running) timer = setTimeout(read, 2000);
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, refresh, t]);

  async function act(action: 'apply' | 'cancel' | 'output') {
    if (!record || submitting.current || readError || (action === 'apply' && (!confirmed || !review))) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      if (action === 'output') {
        const next = await api<Output>(path + '/output');
        if (next.id !== reference.id) throw Error(t('无法核对命令输出', 'Unable to verify command output'));
        setExcerpt('');
        setOutput(next);
        return;
      }
      if (action === 'cancel') {
        await post(path + '/cancel', {});
        return;
      }

      const latest = await load();
      if (!review || latest.revision !== review.revision || latest.script !== review.script ||
          latest.status !== 'awaiting_approval' || Date.parse(latest.expires_at) <= Date.now())
        throw Error(t('原计划已变化或过期，请重新审阅', 'The original plan changed or expired. Review it again.'));
      if (request.current?.revision !== latest.revision) request.current = {revision: latest.revision, id: createUUID()};
      await post(path + '/apply', {confirm: true, expected_revision: latest.revision, request_id: request.current.id});
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : t('操作失败', 'Operation failed'));
    } finally {
      submitting.current = false;
      setBusy(false);
      if (action === 'apply') { setReview(undefined); setConfirmed(false); }
      if (action !== 'output') setRefresh(current => current + 1);
    }
  }

  const pending = record?.status === 'awaiting_approval', running = record?.status === 'running';
  const expired = pending && Date.parse(record.expires_at) <= Date.now();
  const status = record && ({
    awaiting_approval: expired ? t('计划已过期', 'Plan expired') : t('待审阅', 'Awaiting review'),
    running: t('执行中', 'Running'), cancelled: t('已取消', 'Cancelled'), succeeded: t('退出成功', 'Exited successfully'),
    failed: t('失败', 'Failed'), unknown: t('结果待核对', 'Outcome needs verification'),
  })[record.status];
  const account = (command: Command) => command.run_as === 'root'
    ? t(`${command.ssh_username} 登录 · 以 root 执行`, `SSH login ${command.ssh_username} · run as root`)
    : t(`以登录账户 ${command.ssh_username} 执行`, `Run as login ${command.ssh_username}`);
  const messages: Record<string, string> = {
    ssh_command_target_changed: t('主机或 SSH 凭据已变化，请生成新计划','The host or SSH credential changed. Create a new plan.'),
    host_key_mismatch: t('SSH 主机密钥与登记记录不一致','The SSH host key differs from the registered key'),
    timed_out: t('SSH 命令超时','The SSH command timed out'),
    ssh_failed: t('SSH 连接或命令通道失败','The SSH connection or command channel failed'),
    ssh_center_restarted: t('执行期间中心重启','The center restarted during execution'),
  };
  const problem = error || record?.code;
  const detail = readError ? t('暂时无法读取 SSH 命令','Unable to read SSH command') : problem ? messages[problem] : undefined;
  return <section className="lm-assistant-alert-proposal lm-assistant-native-review" aria-label={title} aria-busy={busy||(!record&&!readError)}>
    <div className="lm-assistant-code-task-header">
      <Space wrap><strong>{title}</strong><Tag color={running?'processing':record?.status==='succeeded'?'success':undefined}>{status??t('读取原记录','Reading original record')}</Tag></Space>
      <Button type="text" size="small" disabled={busy} onClick={()=>setRefresh(current=>current+1)}>{t('刷新记录','Refresh record')}</Button>
    </div>
    {record&&<p className="lm-assistant-code-task-meta">{record.machine_name} · {account(record)}
      {record.exit_code!==null&&<> · {t('退出码','Exit code')} {record.exit_code}</>}
    </p>}
    {record?.status==='unknown'
      ? <Alert showIcon type="warning" title={t('缺少退出状态，请核对远端实际结果','Verify the remote result. No exit status was received.')} description={detail??error}/>
      : (detail||error)&&<Alert showIcon type="warning" title={detail??error}/>}
    <Space wrap>
      {pending&&!expired&&<Button type="primary" disabled={busy||readError} onClick={()=>{setReview(record);setConfirmed(false);}}>{t('审阅 SSH 命令','Review SSH command')}</Button>}
      {(pending||running)&&<Button disabled={busy||readError} onClick={()=>void act('cancel')}>{running?t('断开 SSH 连接','Disconnect SSH'):t('取消计划','Cancel plan')}</Button>}
      {record?.output_available&&<Button disabled={busy||readError} onClick={()=>void act('output')}>{t('查看命令输出','View command output')}</Button>}
    </Space>
    <Modal title={t('审阅 SSH 命令','Review SSH command')} open={!!review} destroyOnHidden
      okText={t('确认执行','Confirm execution')} cancelText={t('返回','Back')} confirmLoading={busy}
      okButtonProps={{disabled:!confirmed||!pending||expired||readError}} cancelButtonProps={{disabled:busy}}
      onOk={()=>void act('apply')} onCancel={()=>{if(!submitting.current)setReview(undefined);}}>
      {review&&<>
        <p><strong>{review.machine_name}</strong> · {review.address}:{review.port} · {account(review)}</p>
        <p className="lm-assistant-code-task-meta">{t('主机 ID','Machine ID')} <code>{review.machine_id}</code>
          {' · '}{t('SSH 凭据 ID','SSH credential ID')} <code>{review.credential_id}</code>
        </p>
        <p>{review.reason} · {t(`最长 ${review.timeout_seconds} 秒`, `Up to ${review.timeout_seconds} seconds`)}</p>
        <pre className="lm-assistant-tool-json lm-assistant-native-preview">{review.script}</pre>
        <Checkbox checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}>
          {t('我已审阅目标、账户权限和完整脚本','I reviewed the target, account permissions and complete script')}
        </Checkbox>
      </>}
    </Modal>
    <Modal title={t('SSH 命令输出','SSH command output')} open={!!output} destroyOnHidden
      okText={t('填入对话草稿','Add to conversation draft')} cancelText={t('关闭','Close')}
      okButtonProps={{disabled:!excerpt.trim()}} onCancel={()=>setOutput(undefined)}
      onOk={()=>{
        if (!excerpt.trim()) return;
        const header = t(`SSH 命令 ${reference.id} 的输出摘录（供分析）`, `Output excerpt from SSH command ${reference.id} (for analysis)`);
        onShare(reference.session_id, header+'\n'+excerpt.trim().split('\n').map(line=>'> '+line).join('\n'));
        setOutput(undefined);
      }}>
      {output&&<>
        {output.truncated&&<p>{t('输出已截断','Output truncated')}</p>}
        <strong>{t('标准输出','Standard output')}</strong>
        <pre className="lm-assistant-tool-json lm-assistant-native-preview">{output.stdout||'—'}</pre>
        <strong>{t('标准错误','Standard error')}</strong>
        <pre className="lm-assistant-tool-json lm-assistant-native-preview">{output.stderr||'—'}</pre>
        <label htmlFor={`ssh-excerpt-${reference.id}`}>{t('交给助手分析的片段','Excerpt for the assistant')}</label>
        <Input.TextArea id={`ssh-excerpt-${reference.id}`} rows={3} maxLength={2000} value={excerpt} onChange={event=>setExcerpt(event.target.value)}/>
      </>}
    </Modal>
  </section>;
}
