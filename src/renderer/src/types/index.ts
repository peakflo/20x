// ── Settings types ──────────────────────────────────────────

export enum SettingsTab {
  GENERAL = 'general',
  APPEARANCE = 'appearance',
  AGENTS = 'agents',
  HARNESSES = 'harnesses',
  TOOLS_MCP = 'tools-mcp',
  SECRETS = 'secrets',
  MEMORY = 'memory',
  VOICE = 'voice',
  INTEGRATIONS = 'integrations',
  CONNECTORS = 'connectors',
  ENTERPRISE = 'enterprise',
  PLUGINS = 'plugins',
  USAGE = 'usage',
  ADVANCED = 'advanced'
}

export const SETTINGS_TABS: { value: SettingsTab; label: string; icon: string }[] = [
  { value: SettingsTab.GENERAL, label: 'General', icon: 'Settings' },
  { value: SettingsTab.APPEARANCE, label: 'Appearance', icon: 'Palette' },
  { value: SettingsTab.AGENTS, label: 'Agents', icon: 'Users' },
  { value: SettingsTab.HARNESSES, label: 'Harnesses', icon: 'Terminal' },
  { value: SettingsTab.TOOLS_MCP, label: 'Tools & MCP', icon: 'Server' },
  { value: SettingsTab.SECRETS, label: 'Secrets', icon: 'KeyRound' },
  { value: SettingsTab.MEMORY, label: 'Memory', icon: 'BrainCircuit' },
  { value: SettingsTab.VOICE, label: 'Voice', icon: 'Mic' },
  { value: SettingsTab.INTEGRATIONS, label: 'Integrations', icon: 'Workflow' },
  { value: SettingsTab.CONNECTORS, label: 'Connectors', icon: 'Cable' },
  { value: SettingsTab.ENTERPRISE, label: 'Enterprise', icon: 'Building2' },
  { value: SettingsTab.PLUGINS, label: 'Plugins', icon: 'Puzzle' },
  { value: SettingsTab.USAGE, label: 'Usage', icon: 'Gauge' },
  { value: SettingsTab.ADVANCED, label: 'Advanced', icon: 'Wrench' }
]

// ── Agent types ─────────────────────────────────────────────

export enum CodingAgentType {
  OPENCODE = 'opencode',
  CLAUDE_CODE = 'claude-code',
  CODEX = 'codex',
  CURSOR = 'cursor',
  PI = 'pi',
  /** A configured ACP (Agent Client Protocol) registry or local-command agent instance. */
  ACP = 'acp'
}

export type AgentPermissionMode = 'ask' | 'allow'
export type AgentSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export type ClaudeAuthMethod = 'subscription' | 'api_key'

/**
 * The fixed harness choices. `CodingAgentType.ACP` deliberately has no entry
 * here: unlike these, an ACP agent isn't one fixed harness — each configured
 * ACP agent instance (registry install or local command) is its own harness
 * dropdown entry, built from `acp_agent_instances` at render time (see the
 * agent form's harness dropdown), the same way a Claude Code/Codex harness
 * instance ("Codex · Work") is appended rather than hardcoded here.
 */
export const CODING_AGENTS: { value: CodingAgentType; label: string }[] = [
  { value: CodingAgentType.OPENCODE, label: 'OpenCode' },
  { value: CodingAgentType.CLAUDE_CODE, label: 'Claude Code' },
  { value: CodingAgentType.CODEX, label: 'Codex' },
  { value: CodingAgentType.CURSOR, label: 'Cursor' },
  { value: CodingAgentType.PI, label: 'Pi' }
]

/**
 * Fallback shown in the model picker before Cursor's live catalog loads (or
 * if it fails to) — see AgentForm.tsx's `fetchCursorModels`, backed by
 * CursorSdkAdapter.getProviders (`Cursor.models.list`). Not the only source
 * of Cursor models anymore; kept small and hardcoded only so the picker is
 * never empty.
 */
export const CURSOR_MODELS: { id: string; name: string }[] = [
  { id: 'composer-2.5', name: 'Composer 2.5' },
  { id: 'grok-4.7', name: 'Grok 4.7' },
  { id: 'grok-4.6', name: 'Grok 4.6' },
  { id: 'grok-4.5', name: 'Grok 4.5' }
]

export enum ClaudeModel {
  FABLE_5_2 = 'claude-fable-5-2',
  FABLE_5_1 = 'claude-fable-5-1',
  FABLE_5 = 'claude-fable-5',
  OPUS_5_5 = 'claude-opus-5-5',
  OPUS_5 = 'claude-opus-5',
  SONNET_5_5 = 'claude-sonnet-5-5',
  SONNET_5 = 'claude-sonnet-5',
  OPUS_4_8 = 'claude-opus-4-8',
  OPUS_4_7 = 'claude-opus-4-7',
  SONNET_4_6 = 'claude-sonnet-4-6',
  SONNET_4_5 = 'claude-sonnet-4-5',
  OPUS_4_6 = 'claude-opus-4-6',
  HAIKU_5_5 = 'claude-haiku-5-5',
  HAIKU_4_5 = 'claude-haiku-4-5',
  SONNET_3_7 = 'claude-3-7-sonnet-20250219',
  SONNET_3_5_OCT = 'claude-3-5-sonnet-20241022',
  SONNET_3_5_JUN = 'claude-3-5-sonnet-20240620'
}

export const CLAUDE_MODELS: { id: ClaudeModel; name: string }[] = [
  { id: ClaudeModel.FABLE_5_2, name: 'Claude Fable 5.2' },
  { id: ClaudeModel.FABLE_5_1, name: 'Claude Fable 5.1' },
  { id: ClaudeModel.FABLE_5, name: 'Claude Fable 5' },
  { id: ClaudeModel.OPUS_5_5, name: 'Claude Opus 5.5' },
  { id: ClaudeModel.OPUS_5, name: 'Claude Opus 5' },
  { id: ClaudeModel.SONNET_5_5, name: 'Claude Sonnet 5.5' },
  { id: ClaudeModel.SONNET_5, name: 'Claude Sonnet 5' },
  { id: ClaudeModel.OPUS_4_8, name: 'Claude Opus 4.8' },
  { id: ClaudeModel.OPUS_4_7, name: 'Claude Opus 4.7' },
  { id: ClaudeModel.SONNET_4_6, name: 'Claude Sonnet 4.6' },
  { id: ClaudeModel.SONNET_4_5, name: 'Claude Sonnet 4.5' },
  { id: ClaudeModel.OPUS_4_6, name: 'Claude Opus 4.6' },
  { id: ClaudeModel.HAIKU_5_5, name: 'Claude Haiku 5.5' },
  { id: ClaudeModel.HAIKU_4_5, name: 'Claude Haiku 4.5' },
  { id: ClaudeModel.SONNET_3_7, name: 'Claude 3.7 Sonnet' },
  { id: ClaudeModel.SONNET_3_5_OCT, name: 'Claude 3.5 Sonnet (Oct)' },
  { id: ClaudeModel.SONNET_3_5_JUN, name: 'Claude 3.5 Sonnet (Jun)' }
]

export enum CodexModel {
  GPT_6_2_ASTRA = 'gpt-6.2-astra',
  GPT_6_2_SOL = 'gpt-6.2-sol',
  GPT_6_ASTRA = 'gpt-6-astra',
  GPT_6_1_SOL = 'gpt-6.1-sol',
  GPT_6_SOL = 'gpt-6-sol',
  GPT_6_LUNA = 'gpt-6-luna',
  GPT_5_6_SOL = 'gpt-5.6-sol',
  GPT_5_6_TERRA = 'gpt-5.6-terra',
  GPT_5_6_LUNA = 'gpt-5.6-luna',
  GPT_5_5 = 'gpt-5.5',
  GPT_5_4 = 'gpt-5.4',
  GPT_5_4_MINI = 'gpt-5.4-mini',
  GPT_5_3_CODEX_SPARK = 'gpt-5.3-codex-spark'
}

export const CODEX_MODELS: { id: CodexModel; name: string }[] = [
  { id: CodexModel.GPT_6_2_ASTRA, name: 'GPT-6.2 Astra (Recommended)' },
  { id: CodexModel.GPT_6_2_SOL, name: 'GPT-6.2 Sol' },
  { id: CodexModel.GPT_6_ASTRA, name: 'GPT-6 Astra' },
  { id: CodexModel.GPT_6_1_SOL, name: 'GPT-6.1 Sol' },
  { id: CodexModel.GPT_6_SOL, name: 'GPT-6 Sol' },
  { id: CodexModel.GPT_6_LUNA, name: 'GPT-6 Luna' },
  { id: CodexModel.GPT_5_6_SOL, name: 'GPT-5.6 Sol' },
  { id: CodexModel.GPT_5_6_TERRA, name: 'GPT-5.6 Terra' },
  { id: CodexModel.GPT_5_6_LUNA, name: 'GPT-5.6 Luna' },
  { id: CodexModel.GPT_5_5, name: 'GPT-5.5' },
  { id: CodexModel.GPT_5_4, name: 'GPT-5.4' },
  { id: CodexModel.GPT_5_4_MINI, name: 'GPT-5.4 Mini' },
  { id: CodexModel.GPT_5_3_CODEX_SPARK, name: 'GPT-5.3 Codex Spark' }
]

export interface McpServerConfig {
  name: string
  command: string
  args: string[]
}

export interface McpServerTool {
  name: string
  description: string
}

export interface McpOAuthRegistration {
  resource_url: string
  authorization_server_url: string
  authorization_endpoint: string
  token_endpoint: string
  registration_endpoint?: string
  revocation_endpoint?: string
  scopes?: string
  code_challenge_methods_supported?: string[]
  client_id: string
  client_secret?: string
  registration_method: 'dcr' | 'manual'
  discovered_at: string
}

export interface McpServer {
  id: string
  name: string
  type: 'local' | 'remote'
  command: string
  args: string[]
  url: string
  headers: Record<string, string>
  environment: Record<string, string>
  tools: McpServerTool[]
  oauth_metadata: McpOAuthRegistration | Record<string, never>
  created_at: string
  updated_at: string
}

export interface AgentMcpServerEntry {
  serverId: string
  enabledTools?: string[]
}

import type { ReasoningEffort } from '@shared/reasoning-effort'
import type { SpeedMode } from '@shared/ultrafast'
export type { ReasoningEffort }
export type { SpeedMode }

export interface CreateMcpServerDTO {
  name: string
  type?: 'local' | 'remote'
  command?: string
  args?: string[]
  url?: string
  headers?: Record<string, string>
  environment?: Record<string, string>
}

export interface UpdateMcpServerDTO {
  name?: string
  type?: 'local' | 'remote'
  command?: string
  args?: string[]
  url?: string
  headers?: Record<string, string>
  environment?: Record<string, string>
}

export interface AgentConfig {
  coding_agent?: CodingAgentType
  model?: string
  reasoning_effort?: ReasoningEffort
  speed_mode?: SpeedMode
  auth_method?: ClaudeAuthMethod
  /** Harness instance (subscription login) the agent runs under. Unset means the harness default. */
  harness_instance_id?: string
  /** ACP agent instance this agent runs (one row of `acp_agent_instances`). Required when coding_agent is 'acp'. */
  acp_instance_id?: string
  permission_mode?: AgentPermissionMode
  sandbox_mode?: AgentSandboxMode
  system_prompt?: string
  mcp_servers?: Array<string | AgentMcpServerEntry>
  skill_ids?: string[]
  secret_ids?: string[]
  /** Lets this agent use the mastermind memory tools even when it isn't the Mastermind session. Off by default. */
  memory_trusted?: boolean
  max_parallel_sessions?: number  // Default: 1, range: 1-10
  api_keys?: {
    openai?: string  // For Codex
    anthropic?: string  // For Claude Code
    cursor?: string  // For Cursor
  }
}

export interface Agent {
  id: string
  name: string
  server_url: string
  config: AgentConfig
  is_default: boolean
  created_at: string
  updated_at: string
}

export interface CreateAgentDTO {
  name: string
  server_url?: string
  config?: AgentConfig
  is_default?: boolean
}

export interface UpdateAgentDTO {
  name?: string
  server_url?: string
  config?: AgentConfig
  is_default?: boolean
}

// ── Output field types ──────────────────────────────────────

export type OutputFieldType =
  | 'text'
  | 'number'
  | 'email'
  | 'textarea'
  | 'list'
  | 'date'
  | 'file'
  | 'boolean'
  | 'country'
  | 'currency'
  | 'url'

export interface OutputField {
  id: string
  name: string
  type: OutputFieldType
  multiple?: boolean
  options?: string[]
  required?: boolean
  value?: unknown
}

export const OUTPUT_FIELD_TYPES: { value: OutputFieldType; label: string }[] = [
  { value: 'text', label: 'Text' },
  { value: 'number', label: 'Number' },
  { value: 'email', label: 'Email' },
  { value: 'textarea', label: 'Textarea' },
  { value: 'list', label: 'List' },
  { value: 'date', label: 'Date' },
  { value: 'file', label: 'File' },
  { value: 'boolean', label: 'Boolean' },
  { value: 'country', label: 'Country' },
  { value: 'currency', label: 'Currency' },
  { value: 'url', label: 'URL' }
]

// ── Re-export shared constants & types ──────────────────────
import { TaskStatus, TASK_STATUSES, HeartbeatStatus, PluginActionId } from '@shared/constants'
export { TaskStatus, TASK_STATUSES, HeartbeatStatus, PluginActionId }
export type { SourceUser, ReassignResult } from '@shared/types'

// ── Task types ──────────────────────────────────────────────

export type TaskType = 'coding' | 'manual' | 'review' | 'approval' | 'general'

export type TaskPriority = 'critical' | 'high' | 'medium' | 'low'

export interface FileAttachment {
  id: string
  filename: string
  size: number
  mime_type: string
  added_at: string
}

export interface RecurrencePatternObject {
  type: 'daily' | 'weekly' | 'monthly' | 'custom'
  interval: number
  time: string
  weekdays?: number[]
  monthDay?: number
  endDate?: string
  maxOccurrences?: number
}

/** A cron expression string OR a legacy JSON object */
export type RecurrencePattern = RecurrencePatternObject | string

export interface WorkfloTask {
  server_pending_edits?: Record<string, unknown>
  server_managed?: boolean
  server_execution_mode?: 'human' | 'autonomous'
  server_cron?: string | null
  server_space_name?: string | null
  server_triage_reason?: string | null
  server_sync_pending?: boolean
  server_sync_error?: string
  id: string
  title: string
  description: string
  type: TaskType
  priority: TaskPriority
  status: TaskStatus
  assignee: string
  due_date: string | null
  labels: string[]
  attachments: FileAttachment[]
  repos: string[]
  output_fields: OutputField[]
  agent_id: string | null
  session_id: string | null
  external_id: string | null
  source_id: string | null
  source: string
  skill_ids: string[] | null
  snoozed_until: string | null
  resolution: string | null
  feedback_rating: number | null
  feedback_comment: string | null
  is_recurring: boolean
  recurrence_pattern: RecurrencePattern | null
  recurrence_parent_id: string | null
  last_occurrence_at: string | null
  next_occurrence_at: string | null
  heartbeat_enabled?: boolean
  heartbeat_interval_minutes?: number | null
  heartbeat_last_check_at?: string | null
  heartbeat_next_check_at?: string | null
  auto_start_agent: boolean
  auto_complete_without_review: boolean
  /** null = the user has not been asked yet; true = close it at the source; false = manual. */
  complete_at_source: boolean | null
  /** When the task last moved into ready_for_review (main process owned). */
  review_entered_at?: string | null
  /** When the user last looked at it in review; null = unseen. See @shared/review-seen. */
  review_seen_at?: string | null
  parent_task_id: string | null
  sort_order: number
  created_at: string
  updated_at: string
}

export interface CreateTaskDTO {
  title: string
  description?: string
  type?: TaskType
  priority?: TaskPriority
  status?: TaskStatus
  assignee?: string
  due_date?: string | null
  labels?: string[]
  attachments?: FileAttachment[]
  repos?: string[]
  output_fields?: OutputField[]
  is_recurring?: boolean
  recurrence_pattern?: RecurrencePattern | null
  recurrence_parent_id?: string | null
  auto_start_agent?: boolean
  auto_complete_without_review?: boolean
  complete_at_source?: boolean | null
  parent_task_id?: string | null
}

export interface UpdateTaskDTO {
  title?: string
  description?: string
  type?: TaskType
  priority?: TaskPriority
  status?: TaskStatus
  assignee?: string
  due_date?: string | null
  labels?: string[]
  attachments?: FileAttachment[]
  repos?: string[]
  output_fields?: OutputField[]
  resolution?: string | null
  agent_id?: string | null
  skill_ids?: string[] | null
  snoozed_until?: string | null
  feedback_rating?: number | null
  feedback_comment?: string | null
  is_recurring?: boolean
  recurrence_pattern?: RecurrencePattern | null
  last_occurrence_at?: string | null
  next_occurrence_at?: string | null
  heartbeat_enabled?: boolean
  heartbeat_interval_minutes?: number | null
  heartbeat_last_check_at?: string | null
  heartbeat_next_check_at?: string | null
  auto_start_agent?: boolean
  auto_complete_without_review?: boolean
  complete_at_source?: boolean | null
  parent_task_id?: string | null
  sort_order?: number
}

// ── Heartbeat log types ─────────────────────────────────────

export interface HeartbeatLog {
  id: string
  task_id: string
  status: HeartbeatStatus
  summary: string | null
  session_id: string | null
  created_at: string
}

export const TASK_TYPES: { value: TaskType; label: string }[] = [
  { value: 'general', label: 'General' },
  { value: 'coding', label: 'Coding' },
  { value: 'manual', label: 'Manual' },
  { value: 'review', label: 'Review' },
  { value: 'approval', label: 'Approval' }
]

export const TASK_PRIORITIES: { value: TaskPriority; label: string }[] = [
  { value: 'critical', label: 'Critical' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' }
]


// ── Task Source types ────────────────────────────────────────

export interface TaskSource {
  id: string
  mcp_server_id: string
  name: string
  plugin_id: string
  config: Record<string, unknown>
  list_tool: string
  list_tool_args: Record<string, unknown>
  update_tool: string
  update_tool_args: Record<string, unknown>
  last_synced_at: string | null
  enabled: boolean
  created_at: string
  updated_at: string
}

export interface CreateTaskSourceDTO {
  mcp_server_id: string | null
  name: string
  plugin_id: string
  config?: Record<string, unknown>
  list_tool?: string
  list_tool_args?: Record<string, unknown>
  update_tool?: string
  update_tool_args?: Record<string, unknown>
}

export interface UpdateTaskSourceDTO {
  name?: string
  plugin_id?: string
  config?: Record<string, unknown>
  mcp_server_id?: string
  list_tool?: string
  list_tool_args?: Record<string, unknown>
  update_tool?: string
  update_tool_args?: Record<string, unknown>
  enabled?: boolean
}

export interface SyncResult {
  source_id: string
  imported: number
  updated: number
  errors: string[]
}

// ── Skill types ──────────────────────────────────────────────

export interface Skill {
  id: string
  name: string
  description: string
  content: string
  version: number
  confidence: number
  uses: number
  last_used: string | null
  tags: string[]
  created_at: string
  updated_at: string
}

export interface CreateSkillDTO {
  name: string
  description: string
  content: string
  confidence?: number
  uses?: number
  last_used?: string | null
  tags?: string[]
}

export interface UpdateSkillDTO {
  name?: string
  description?: string
  content?: string
  confidence?: number
  uses?: number
  last_used?: string | null
  tags?: string[]
}

// ── Secret types ──────────────────────────────────────────────

export interface Secret {
  id: string
  name: string
  description: string
  env_var_name: string
  // value intentionally omitted — never sent to renderer
  created_at: string
  updated_at: string
}

export interface CreateSecretDTO {
  name: string
  description: string
  env_var_name: string
  value: string
}

export interface UpdateSecretDTO {
  name?: string
  description?: string
  env_var_name?: string
  value?: string  // Only set if user wants to change the value
}

// ── Mastermind memory types ──────────────────────────────────
// Kept in sync with src/shared/mastermind-memory.ts (main-process source of truth).

export type MemoryKind = 'preference' | 'decision' | 'fact' | 'goal' | 'person' | 'procedure'

export const MEMORY_KIND_OPTIONS: MemoryKind[] = ['preference', 'decision', 'fact', 'goal', 'person', 'procedure']

export const MEMORY_SCOPE_GLOBAL = 'global'

export interface MastermindMemory {
  id: string
  scope: string
  kind: MemoryKind
  content: string
  source: string
  importance: number
  created_at: string
  updated_at: string
  last_used_at: string | null
  expires_at: string | null
  pinned: boolean
}

export interface CreateMemoryDTO {
  content: string
  kind: MemoryKind
  scope?: string
  source?: string
  importance?: number
  pinned?: boolean
  expires_at?: string | null
}

export interface UpdateMemoryDTO {
  content?: string
  kind?: MemoryKind
  scope?: string
  source?: string
  importance?: number
  pinned?: boolean
  expires_at?: string | null
}

export interface ListMemoriesFilterDTO {
  scope?: string
  kind?: MemoryKind
  limit?: number
}

// ── Plugin types ─────────────────────────────────────────────

export interface PluginMeta {
  id: string
  displayName: string
  description: string
  icon: string
  requiresMcpServer: boolean
  requiresOAuth?: boolean
  oauthProvider?: string
}

export type ConfigFieldType =
  | 'text'
  | 'number'
  | 'checkbox'
  | 'select'
  | 'dynamic-select'
  | 'key-value'
  | 'password'

export interface ConfigFieldOption {
  value: string
  label: string
}

export interface ConfigFieldSchema {
  key: string
  label: string
  type: ConfigFieldType
  placeholder?: string
  required?: boolean
  default?: unknown
  description?: string
  options?: ConfigFieldOption[]
  optionsResolver?: string
  multiSelect?: boolean
  dependsOn?: { field: string; value: unknown }
}

export interface PluginAction {
  id: string
  label: string
  icon?: string
  variant?: 'default' | 'destructive'
  requiresInput?: boolean
  inputLabel?: string
  inputPlaceholder?: string
  inputOptions?: ConfigFieldOption[]
}

export interface ActionResult {
  success: boolean
  error?: string
  taskUpdate?: Record<string, unknown>
}

// ── Claude Plugin Marketplace types ─────────────────────────

export interface MarketplaceSource {
  id: string
  name: string
  source_type: string
  source_url: string
  metadata: Record<string, unknown>
  auto_update: boolean
  created_at: string
  updated_at: string
}

export interface ClaudePluginManifest {
  name: string
  version?: string
  description?: string
  author?: { name: string; email?: string; url?: string }
  homepage?: string
  repository?: string
  license?: string
  keywords?: string[]
  commands?: string | string[]
  agents?: string | string[]
  skills?: string | string[]
  hooks?: string | Record<string, unknown>
  mcpServers?: string | Record<string, unknown>
  lspServers?: string | Record<string, unknown>
}

export interface ClaudePluginSource {
  source?: string
  repo?: string
  url?: string
  ref?: string
  sha?: string
  path?: string
  package?: string
  version?: string
  registry?: string
}

export interface InstalledPlugin {
  id: string
  name: string
  marketplace_id: string
  manifest: ClaudePluginManifest
  source: ClaudePluginSource
  scope: string
  enabled: boolean
  version: string
  installed_at: string
  updated_at: string
}

export interface DiscoverablePlugin {
  name: string
  description: string
  version: string
  author: string
  category: string
  tags: string[]
  homepage: string
  repository: string
  license: string
  marketplace_id: string
  marketplace_name: string
  source: ClaudePluginSource | string
  installed: boolean
  installed_plugin_id?: string
  enabled?: boolean
}

export interface PluginResources {
  skills: { id: string; name: string; description: string }[]
  mcpServers: { id: string; name: string; command: string; args: string[] }[]
  agents: { id: string; name: string; description: string }[]
  commands: string[]
}

export interface MarketplaceCatalog {
  name: string
  owner: { name: string; email?: string }
  metadata?: { description?: string; version?: string }
  plugins: Array<{
    name: string
    source: string | ClaudePluginSource
    description?: string
    version?: string
    author?: { name: string; email?: string }
    category?: string
    tags?: string[]
    keywords?: string[]
    homepage?: string
    repository?: string
    license?: string
  }>
}

// ── OAuth types ──────────────────────────────────────────────

export type OAuthProvider = 'linear'

export interface OAuthToken {
  id: string
  provider: OAuthProvider
  source_id: string
  access_token: string
  refresh_token: string | null
  expires_at: string
  scope: string | null
  token_type: string
  created_at: string
  updated_at: string
}
