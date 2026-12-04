import type { SQLQuery, TimeRange } from '../../shared/types';

export type ModelProtocol = 'openai-chat-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai';
export type ModelProtocolSelection = ModelProtocol | 'auto';
export type ReasoningEffort = 'provider-default' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
export type ModelProtocolSource = 'manual' | 'official-host' | 'endpoint-path' | 'catalog' | 'default';
export interface AssistantConfig { base_url: string; model: string; has_key: boolean; enabled: boolean; runtime?: string; protocol?: ModelProtocol; max_input_tokens?: number; max_output_tokens?: number; max_steps?: number; reasoning_effort?: ReasoningEffort; code_tasks_enabled?: boolean; code_workspace?: string }
export interface ModelDiscoveryInput { base_url: string; api_key: string; use_saved_key: boolean; protocol: ModelProtocolSelection }
export interface ModelDiscoveryResult { base_url: string; protocol: ModelProtocol; protocol_options: ModelProtocol[]; protocol_source: ModelProtocolSource; requires_confirmation: boolean; capabilities_verified: false; models: {id: string; label?: string}[]; truncated: boolean }
export interface ModelConnectionTestResult { ok: true; base_url: string; protocol: ModelProtocol; model: string; latency_ms: number }
export interface AssistantEvent { sequence: number; session_id: string; turn_id: string; type: string; timestamp: string; data: Record<string, unknown> }
export interface Attachment { kind: 'image' | 'pdf'; name: string; mime_type: string; pages?: number; data?: string; text?: string }
export interface AssistantMessage { role: 'user' | 'assistant' | 'tool'; content: string; attachments?: Attachment[]; tool_calls?: unknown[]; tool_call_id?: string }
export interface AssistantSession { id: string; user_id: string; title: string; category?: string; archived_at?: string; created_at: string; updated_at: string; status?: 'running' | 'needs_action' | 'failed' | 'idle'; messages: AssistantMessage[] | null; events: AssistantEvent[] | null }
export interface AssistantContext { table?: string; service?: string; services?: string[]; filters?: unknown[]; range?: TimeRange; dashboard_id?: string; selected_logs?: unknown[]; code_workspace?: string;
  page?: {path: string; title: string}; dashboard_title?: string;
  panels?: {id: string; title: string; type: string; queries: SQLQuery[]}[];
  variables?: Record<string, string|string[]>;
  query?: {sql: string; params?: Record<string, unknown>; range?: TimeRange; parameter_error?: string; lookback_hours?: number};
  log_query?: {keyword: string; mode: string; sql?: string; params?: Record<string, unknown>; sort: string; syntax?: string};
  status?: {loading?: boolean; error?: string; result_rows?: number; truncated?: boolean};
  alerts?: {tab: string; filters?: {group_id?: string; table_id?: string; service?: string; enabled?: string; rule_id?: string}; response_filters?: {group_id?: string; state?: string; priority?: string}; editing_rule_id?: string; selected_event_id?: string; selected_incident_id?: string; editing_silence_id?: string};
  context_truncated?: boolean;
}
export interface DraftPanel { id?: string; title: string; type: string; queries: SQLQuery[]; options?: Record<string, unknown>; grid?: Record<string, number> }
export interface DashboardDraft { title: string; description?: string; panels: DraftPanel[]; range?: TimeRange }
export interface CodeTaskResult {
  workspace?: string;
  id: string;
  status: 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'cancelled';
  summary: string;
  diff: string;
  changed_files: string[];
  checks: { command: string; status: 'passed' | 'failed' | 'skipped'; output: string }[];
  steps: { index: number; action: string; status: 'started' | 'completed' | 'failed' | 'cancelled' }[];
  created_at: string;
  expires_at: string;
}
export type AlertChangeOperation = 'rule.create' | 'rule.update' | 'rule.silence' | 'silence.create' | 'silence.update' | 'silence.end';
export interface AlertChangeProposal {
  id: string;
  session_id: string;
  operation: AlertChangeOperation;
  target_id: string;
  status: 'awaiting_approval' | 'completed';
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  summary: string;
  impact: string[];
  reason: string;
  created_at: string;
  expires_at: string;
  applied_at?: string;
  result?: unknown;
}
export interface ToolTrace { callId: string; name: string; input: unknown; result?: unknown; status: 'running' | 'success' | 'error' | 'cancelled'; startedAt?: string; endedAt?: string }
export interface TurnView { id: string; text: string; attachments: Attachment[]; answer: string; tools: ToolTrace[]; timestamp: string; startedAt?: string; endedAt?: string; status: 'running' | 'completed' | 'failed' | 'cancelled'; error?: string; compacting?: boolean; compacted?: boolean; degraded?: boolean; usage?: {input_tokens?: number; output_tokens?: number; total_tokens?: number}; compactionUsage?: {input_tokens?: number; output_tokens?: number; total_tokens?: number};
  sshBatch?: {id: string; session_id: string; command_ids: string[]};
  agentRollout?: {id: string; update_ids: string[]};
  batchError?: boolean;
}
