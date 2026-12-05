import { useEffect, useId, useRef, useState, type ComponentRef } from 'react';
import { ThunderboltOutlined } from '@ant-design/icons';
import { ApiError, post } from './api';
import { useI18n } from './i18n';
import { Alert, Button, Input, Modal, Space } from './ui';

export type SQLAssistContext = {
  editor: 'panel' | 'variable' | 'logs';
  table_id?: string;
  parameter_names?: string[];
};

export default function SQLAssist({ context, value, onApply }: {
  context: SQLAssistContext;
  value: string;
  onApply: (sql: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState<{ sql: string; baseSQL: string }>();
  const [error, setError] = useState('');
  const request = useRef<AbortController | undefined>(undefined);
  const instructionInput = useRef<ComponentRef<typeof Input.TextArea>>(null);
  const instructionID = useId();
  const stale = !!draft && draft.baseSQL !== value;

  useEffect(() => () => request.current?.abort(), []);

  function close() {
    request.current?.abort();
    request.current = undefined;
    setOpen(false);
    setLoading(false);
  }

  async function generate() {
    if (!instruction.trim() || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError('');
    setDraft(undefined);
    try {
      const parameter_names = [...new Set(context.parameter_names)]
        .filter(name => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)).slice(0, 128);
      const response = await post<{ sql: string }>('/assistant/sql-draft', {
        ...context, parameter_names, instruction: instruction.trim(), sql: value,
      }, controller.signal);
      if (!controller.signal.aborted) setDraft({ sql: response.sql, baseSQL: value });
    } catch (cause) {
      if (controller.signal.aborted) return;
      const code = cause instanceof ApiError ? cause.details.code : undefined;
      switch (code) {
        case 'model_unavailable':
          setError(t('请先在管理后台的「模型管理」中配置并启用 AI 模型。', 'Configure and enable an AI model in Admin → Model management.'));
          break;
        case 'log_table_required':
          setError(t('请选择可用的日志表后重试。', 'Select an available log table and try again.'));
          break;
        case 'context_limit':
          setError(t('当前 SQL 或需求超出模型的输入限制。请缩短内容后重试。', 'The current SQL or request exceeds the model input limit. Shorten it and try again.'));
          break;
        case 'invalid_sql_draft':
          setError(t('模型未返回可用的只读 SQL。请补充表名或查询条件后重试。', 'The model did not return usable read-only SQL. Add a table name or query conditions and try again.'));
          break;
        case 'assistant_busy':
          setError(t('AI 助手正在处理其他请求，请稍后重试。', 'The AI assistant is busy. Try again shortly.'));
          break;
        default:
          setError(t('SQL 生成失败，请重试。', 'Could not generate SQL. Try again.'));
      }
    } finally {
      if (request.current === controller) {
        request.current = undefined;
        setLoading(false);
      }
    }
  }

  function apply() {
    if (!draft || stale) return;
    onApply(draft.sql);
    close();
  }

  return <>
    <Button
      className="lm-sql-assist-trigger"
      size="small"
      type="text"
      icon={<ThunderboltOutlined aria-hidden />}
      disabled={context.editor === 'logs' && !context.table_id}
      onClick={() => { setInstruction(''); setDraft(undefined); setError(''); setOpen(true); }}
    >
      {t('AI 帮写', 'AI draft')}
    </Button>
    <Modal
      open={open}
      title={t('AI 帮写 SQL', 'Draft SQL with AI')}
      width={680}
      centered
      mask={{ closable: false }}
      destroyOnHidden
      onCancel={close}
      afterOpenChange={visible => { if (visible) instructionInput.current?.focus(); }}
      footer={<Space wrap>
        <Button onClick={close}>{t('取消', 'Cancel')}</Button>
        <Button type={draft ? 'default' : 'primary'} onClick={() => void generate()} loading={loading} disabled={!instruction.trim()}>
          {draft ? t('重新生成', 'Regenerate') : t('生成 SQL', 'Generate SQL')}
        </Button>
        {draft && <Button type="primary" onClick={apply} disabled={stale}>{t('应用到编辑器', 'Apply to editor')}</Button>}
      </Space>}
    >
      <div className="lm-sql-assist-form">
        <label htmlFor={instructionID}>{t('查询需求', 'Query request')}</label>
        <Input.TextArea
          ref={instructionInput}
          id={instructionID}
          rows={3}
          maxLength={2000}
          disabled={loading}
          placeholder={value.trim()
            ? t('在现有查询中排除健康检查请求', 'Exclude health check requests from the current query')
            : context.editor === 'logs'
              ? t('查找级别为 ERROR 的日志', 'Find logs with ERROR severity')
              : t('按服务统计错误日志数', 'Count error logs by service')}
          value={instruction}
          onChange={event => { setInstruction(event.target.value); setDraft(undefined); setError(''); }}
        />
        {error && <Alert type="error" title={error} showIcon />}
        {stale && <Alert type="warning" title={t('编辑器内容已变化，请重新生成。', 'The editor changed. Generate a new draft.')} showIcon />}
        {draft && <div className="lm-sql-assist-result">
          <strong>{t('SQL 草稿', 'SQL draft')}</strong>
          <pre tabIndex={0} aria-label={t('SQL 草稿', 'SQL draft')}><code>{draft.sql}</code></pre>
        </div>}
      </div>
    </Modal>
  </>;
}
