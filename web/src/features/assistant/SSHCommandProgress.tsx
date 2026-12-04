import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Input, Modal, Space, Tag } from '../../shared/ui';
import { api, post } from '../../shared/api';
import { useI18n, type Translator } from '../../shared/i18n';
import { createUUID } from '../../shared/uuid';

type Reference = { id: string; session_id: string };
type Command = Reference & {
  machine_id: string; machine_name: string; address: string; port: number; ssh_username: string; credential_id: string;
  run_as: 'login' | 'root'; timeout_seconds: number; revision: string; script: string; reason: string;
  status: 'awaiting_approval' | 'running' | 'cancelled' | 'succeeded' | 'failed' | 'unknown';
  expires_at: string; code: string; exit_code: number | null; output_available: boolean;
  batch_id?: string;
};
type Output = { id: string; stdout: string; stderr: string; truncated: boolean };
type Share = (sessionID: string, message: string) => void;
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const sshPath = (reference: Reference) => `/assistant/sessions/${encodeURIComponent(reference.session_id)}/ssh-commands/${encodeURIComponent(reference.id)}`;
const account = (command: Command, t: Translator) => command.run_as === 'root'
  ? t(`${command.ssh_username} 登录 · 以 root 执行`, `SSH login ${command.ssh_username} · run as root`)
  : t(`以登录账户 ${command.ssh_username} 执行`, `Run as login ${command.ssh_username}`);
const commandStatus = (status: Command['status'], t: Translator) => ({
  awaiting_approval: t('待审阅', 'Awaiting review'), running: t('执行中', 'Running'), cancelled: t('已取消', 'Cancelled'),
  succeeded: t('退出成功', 'Exited successfully'), failed: t('失败', 'Failed'), unknown: t('结果待核对', 'Outcome needs verification'),
})[status];

function CommandDetails({command}: {command: Command}) {
  const {t} = useI18n();
  return <>
    <p><strong>{command.machine_name}</strong> · {command.address}:{command.port} · {account(command,t)}</p>
    <p className="lm-assistant-code-task-meta">{t('主机 ID','Machine ID')} <code>{command.machine_id}</code>
      {' · '}{t('SSH 凭据 ID','SSH credential ID')} <code>{command.credential_id}</code>
    </p>
    <p>{command.reason} · {t(`最长 ${command.timeout_seconds} 秒`, `Up to ${command.timeout_seconds} seconds`)}</p>
    <pre className="lm-assistant-tool-json lm-assistant-native-preview">{command.script}</pre>
  </>;
}

function CommandOutput({reference, output, onShare, onClose}: {reference: Reference; output: Output; onShare: Share; onClose: () => void}) {
  const {t} = useI18n();
  const [excerpt, setExcerpt] = useState('');
  return <Modal title={t('SSH 命令输出','SSH command output')} open
    okText={t('填入对话草稿','Add to conversation draft')} cancelText={t('关闭','Close')}
    okButtonProps={{disabled:!excerpt.trim()}} onCancel={onClose}
    onOk={()=>{
      const header = t(`SSH 命令 ${reference.id} 的输出摘录（供分析）`, `Output excerpt from SSH command ${reference.id} (for analysis)`);
      onShare(reference.session_id, header+'\n'+excerpt.trim().split('\n').map(line=>'> '+line).join('\n'));
      onClose();
    }}>
    {output.truncated&&<p>{t('输出已截断','Output truncated')}</p>}
    <strong>{t('标准输出','Standard output')}</strong>
    <pre className="lm-assistant-tool-json lm-assistant-native-preview">{output.stdout||'—'}</pre>
    <strong>{t('标准错误','Standard error')}</strong>
    <pre className="lm-assistant-tool-json lm-assistant-native-preview">{output.stderr||'—'}</pre>
    <label htmlFor={`ssh-excerpt-${reference.id}`}>{t('交给助手分析的片段','Excerpt for the assistant')}</label>
    <Input.TextArea id={`ssh-excerpt-${reference.id}`} rows={3} maxLength={2000} value={excerpt} onChange={event=>setExcerpt(event.target.value)}/>
  </Modal>;
}

export function sshCommandRef(tool: string, result: unknown): Reference | undefined {
  if (tool !== 'propose_ssh_command' && tool !== 'get_ssh_command') return;
  const value = (result as { proposal?: Partial<Reference> } | undefined)?.proposal;
  if (id(value?.id) && id(value?.session_id)) return {id: value.id, session_id: value.session_id};
}

export default function SSHCommandProgress({reference, onShare, approvalDeferred = false}: {
  reference: Reference;
  onShare: Share;
  approvalDeferred?: boolean;
}) {
  const {t} = useI18n();
  const path = sshPath(reference);
  const [record, setRecord] = useState<Command>();
  const [review, setReview] = useState<Command>();
  const [confirmed, setConfirmed] = useState(false);
  const [output, setOutput] = useState<Output>();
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
  const status = record && (expired ? t('计划已过期','Plan expired') : commandStatus(record.status,t));
  const messages: Record<string, string> = {
    ssh_command_target_changed: t('主机或 SSH 凭据已变化，请生成新计划','The host or SSH credential changed. Create a new plan.'),
    host_key_mismatch: t('SSH 主机密钥与登记记录不一致','The SSH host key differs from the registered key'),
    timed_out: t('SSH 命令超时','The SSH command timed out'),
    ssh_failed: t('SSH 连接或命令通道失败','The SSH connection or command channel failed'),
    ssh_center_restarted: t('执行期间中心重启','The center restarted during execution'),
  };
  const problem = error || record?.code;
  const detail = readError ? t('暂时无法读取 SSH 命令','Unable to read SSH command') : problem ? messages[problem] : undefined;
  if (record?.batch_id) return <SSHCommandBatchProgress reference={{id:record.batch_id,session_id:reference.session_id}} onShare={onShare}/>;
  return <section className="lm-assistant-alert-proposal lm-assistant-native-review" aria-label={title} aria-busy={busy||(!record&&!readError)}>
    <div className="lm-assistant-code-task-header">
      <Space wrap><strong>{title}</strong><Tag color={running?'processing':record?.status==='succeeded'?'success':undefined}>{status??t('读取原记录','Reading original record')}</Tag></Space>
      <Button type="text" size="small" disabled={busy} onClick={()=>setRefresh(current=>current+1)}>{t('刷新记录','Refresh record')}</Button>
    </div>
    {record&&<p className="lm-assistant-code-task-meta">{record.machine_name} · {account(record,t)}
      {record.exit_code!==null&&<> · {t('退出码','Exit code')} {record.exit_code}</>}
    </p>}
    {record?.status==='unknown'
      ? <Alert showIcon type="warning" title={t('缺少退出状态，请核对远端实际结果','Verify the remote result. No exit status was received.')} description={detail??error}/>
      : (detail||error)&&<Alert showIcon type="warning" title={detail??error}/>}
    <Space wrap>
      {pending&&!expired&&!approvalDeferred&&<Button type="primary" disabled={busy||readError} onClick={()=>{setReview(record);setConfirmed(false);}}>{t('审阅 SSH 命令','Review SSH command')}</Button>}
      {(pending||running)&&!approvalDeferred&&<Button disabled={busy||readError} onClick={()=>void act('cancel')}>{running?t('断开 SSH 连接','Disconnect SSH'):t('取消计划','Cancel plan')}</Button>}
      {record?.output_available&&<Button disabled={busy||readError} onClick={()=>void act('output')}>{t('查看命令输出','View command output')}</Button>}
    </Space>
    <Modal title={t('审阅 SSH 命令','Review SSH command')} open={!!review} destroyOnHidden
      okText={t('确认执行','Confirm execution')} cancelText={t('返回','Back')} confirmLoading={busy}
      okButtonProps={{disabled:!confirmed||!pending||expired||readError}} cancelButtonProps={{disabled:busy}}
      onOk={()=>void act('apply')} onCancel={()=>{if(!submitting.current)setReview(undefined);}}>
      {review&&<>
        <CommandDetails command={review}/>
        <Checkbox checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}>
          {t('我已审阅目标、账户权限和完整脚本','I reviewed the target, account permissions and complete script')}
        </Checkbox>
      </>}
    </Modal>
    {output&&<CommandOutput reference={reference} output={output} onShare={onShare} onClose={()=>setOutput(undefined)}/>}
  </section>;
}

type CommandBatch = Reference & {revision: string; status: Command['status']; code: string; commands: Command[]};
const batchReady = (record: CommandBatch) => record.status === 'awaiting_approval' &&
  record.commands.every(command => command.status === 'awaiting_approval' && Date.parse(command.expires_at) > Date.now());

export function SSHCommandBatchProgress({reference, onShare}: {reference: Reference; onShare: Share}) {
  const {t} = useI18n();
  const path = `/assistant/sessions/${encodeURIComponent(reference.session_id)}/ssh-command-batches/${encodeURIComponent(reference.id)}`;
  const [record, setRecord] = useState<CommandBatch>();
  const [review, setReview] = useState<CommandBatch>();
  const [output, setOutput] = useState<Output>();
  const [confirmed, setConfirmed] = useState(false);
  const [readError, setReadError] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const acting = useRef(false);
  const request = useRef<{revision:string;id:string}>(undefined);
  const title = t('SSH 命令批次','SSH command batch');
  const load = async (signal?: AbortSignal) => {
    const next = await api<CommandBatch>(path, {signal});
    if (next.id !== reference.id || next.session_id !== reference.session_id || !/^[a-f0-9]{64}$/.test(next.revision) ||
      !Array.isArray(next.commands) || next.commands.length < 2 ||
      next.commands.some(command => !id(command.id) || command.session_id !== next.session_id || command.batch_id !== next.id ||
        typeof command.script !== 'string' || !['login','root'].includes(command.run_as)))
      throw Error(t('无法核对原批次','Unable to verify the original batch'));
    return next;
  };
  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = false;
    const read = async () => {
      try {
        const next = await load(controller.signal);
        if (controller.signal.aborted) return;
        setRecord(next);
        setReadError(false);
        active = next.status === 'running' || next.commands.some(command => command.status === 'running');
      } catch {
        if (!controller.signal.aborted) setReadError(true);
      }
      if (!controller.signal.aborted && active) timer = setTimeout(read, 2000);
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, busy, refresh, t]);

  const act = async (operation: 'apply' | 'cancel' | 'output', command?: Command) => {
    if (acting.current || readError || !record) return;
    if (operation === 'apply' && (!review || !confirmed || !batchReady(review))) return;
    acting.current = true;
    setBusy(true);
    setError('');
    try {
      if (operation === 'output' && command) {
        const next = await api<Output>(sshPath(command)+'/output');
        if (next.id !== command.id) throw Error(t('无法核对命令输出', 'Unable to verify command output'));
        setOutput(next);
      }
      if (operation === 'cancel') await post(path+'/cancel', {});
      if (operation === 'apply' && review) {
        const latest = await load();
        if (latest.revision !== review.revision || !batchReady(latest))
          throw Error(t('批次已变化或过期，请重新审阅','The batch changed or expired. Review it again.'));
        if (request.current?.revision !== review.revision) request.current = {revision:review.revision,id:createUUID()};
        await post(path+'/apply', {confirm:true,expected_revision:review.revision,request_id:request.current.id});
      }
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : t('操作失败','Operation failed'));
    } finally {
      if (operation === 'apply') setReview(undefined);
      acting.current = false;
      setBusy(false);
    }
  };
  const pending = record?.status === 'awaiting_approval';
  const ready = record && batchReady(record);
  const running = record?.status === 'running';
  const messages: Record<string,string> = {
    ssh_command_target_changed: t('主机或 SSH 凭据已变化','The host or SSH credential changed'),
    ssh_command_plan_changed: t('批次已变化，请刷新后审阅','The batch changed. Refresh it before reviewing.'),
    ssh_command_nonzero: t('有命令返回非零退出码，剩余命令未执行','A command exited with a nonzero code. Remaining commands were skipped.'),
    ssh_exit_unverified: t('请核对原命令在远端的实际结果','Verify the command’s actual result on the host'),
    ssh_center_restarted: t('执行期间中心重启，剩余命令未执行','The center restarted. Remaining commands were skipped.'),
  };
  const problem = error || record?.code;
  return <section className="lm-assistant-alert-proposal lm-assistant-native-review" aria-label={title} aria-busy={busy||(!record&&!readError)}>
    <div className="lm-assistant-code-task-header">
      <Space wrap><strong>{title}</strong><Tag color={running?'processing':record?.status==='succeeded'?'success':undefined}>
        {record ? pending&&!ready ? t('批次已过期','Batch expired') : commandStatus(record.status,t) : t('读取原记录','Reading original record')}
      </Tag></Space>
      <Button type="text" size="small" disabled={busy} onClick={()=>setRefresh(value=>value+1)}>{t('刷新记录','Refresh record')}</Button>
    </div>
    {readError&&<Alert type="warning" showIcon title={t('暂时无法读取 SSH 批次','Unable to read the SSH batch')}/>}
    {problem&&<Alert type="warning" showIcon title={messages[problem]??problem}/>}
    {record&&<ol className="lm-assistant-ssh-batch">
      {record.commands.map((command,index)=><li key={command.id}><Space wrap>
        <strong>{command.machine_name}</strong><span>{command.reason}</span>
        {!pending&&<Tag>{command.code==='ssh_batch_not_started'?t('未执行','Not started'):
          command.status==='awaiting_approval'?t('等待执行','Queued'):commandStatus(command.status,t)}</Tag>}
        {command.exit_code!==null&&<span>{t('退出码','Exit code')} {command.exit_code}</span>}
        {command.output_available&&<Button size="small" disabled={busy||readError}
          aria-label={t(`查看第 ${index+1} 条命令的输出`,`View output from command ${index+1}`)}
          onClick={()=>void act('output', command)}>{t('查看输出','View output')}</Button>}
      </Space></li>)}
    </ol>}
    <Space wrap>
      {ready&&<Button type="primary" disabled={busy||readError} onClick={()=>{setReview(record);setConfirmed(false);}}>
        {t('审阅 SSH 批次','Review SSH batch')}
      </Button>}
      {(pending||running)&&<Button disabled={busy||readError} onClick={()=>void act('cancel')}>
        {running?t('取消后续命令','Cancel remaining commands'):t('取消批次','Cancel batch')}
      </Button>}
    </Space>
    <Modal title={t('审阅 SSH 批次','Review SSH batch')} open={!!review} destroyOnHidden width={820}
      okText={t('统一授权并执行','Approve and execute batch')} cancelText={t('返回','Back')} confirmLoading={busy}
      okButtonProps={{disabled:!confirmed||!ready||readError}} cancelButtonProps={{disabled:busy}}
      onOk={()=>void act('apply')} onCancel={()=>{if(!acting.current)setReview(undefined);}}>
      {review&&<>
        <p>{t('命令按以下顺序执行。任一命令失败或结果未知时，停止后续命令。','Commands run in the order shown. A failure or unknown outcome stops the remaining commands.')}</p>
        <ol className="lm-assistant-ssh-batch lm-assistant-ssh-batch-review">
          {review.commands.map(command=><li key={command.id}><CommandDetails command={command}/></li>)}
        </ol>
        <Checkbox checked={confirmed} disabled={busy} onChange={event=>setConfirmed(event.target.checked)}>
          {t('我已审阅所有目标、账户和完整脚本','I reviewed all targets, accounts, and complete scripts')}
        </Checkbox>
      </>}
    </Modal>
    {output&&<CommandOutput reference={{id:output.id,session_id:reference.session_id}} output={output} onShare={onShare} onClose={()=>setOutput(undefined)}/>}
  </section>;
}
