import { useState, useEffect } from 'react'
import { Loader2, ChevronRight, Plus, X } from 'lucide-react'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { Textarea } from '@/components/ui/Textarea'
import { Label } from '@/components/ui/Label'
import { Checkbox } from '@/components/ui/Checkbox'
import { SearchableSelect } from '@/components/ui/SearchableSelect'
import { agentConfigApi } from '@/lib/ipc-client'
import { displayMcpServerName } from '@/lib/brand'
import { useHarnessInstanceStore } from '@/stores/harness-instance-store'
import { useAcpInstanceStore } from '@/stores/acp-instance-store'
import { useEnterpriseStore } from '@/stores/enterprise-store'
import { useAgentStore } from '@/stores/agent-store'
import { EnterpriseRunnerFields } from './EnterpriseRunnerFields'
import { ENTERPRISE_RUNNER_AGENT_TYPE, clampPermissionMode, type RunnerPermissionMode } from '@shared/enterprise-runners'
import { useMcpStore } from '@/stores/mcp-store'
import { useSkillStore } from '@/stores/skill-store'
import { SkillSelectorDialog } from '@/components/skills/SkillSelectorDialog'
import { SecretSelector } from '@/components/secrets/SecretSelector'
import { HarnessVersionWarning } from './HarnessVersionWarning'
import { CursorSettingsCard } from '@/components/settings/tabs/CursorSettingsCard'
import { CLAUDE_REASONING_EFFORT_VALUES, CODEX_REASONING_EFFORT_VALUES } from '@shared/reasoning-effort'
import { supportsUltrafast, ULTRAFAST_MODELS } from '@shared/ultrafast'
import { HARNESS_INSTANCE_PREFIX, harnessDropdownOptions } from '@shared/harness-instances'
import { ACP_INSTANCE_PREFIX, acpInstanceDropdownOptions, parseAcpInstanceDropdownValue } from '@shared/harness-instances'
import type { Agent, CreateAgentDTO, UpdateAgentDTO, AgentMcpServerEntry, ClaudeAuthMethod, AgentPermissionMode, AgentSandboxMode } from '@/types'
import type { ReasoningEffort } from '@/types'
import type { SpeedMode } from '@/types'
import { CodingAgentType, CODING_AGENTS, CLAUDE_MODELS, CODEX_MODELS, CURSOR_MODELS } from '@/types'

interface AgentFormProps {
  agent?: Agent
  onSubmit: (data: CreateAgentDTO | UpdateAgentDTO) => void
  onCancel: () => void
}

interface Model {
  id: string
  name: string
}

/** Display names of the models that support the faster tier, for hint copy. */
function ultrafastModelNames(harness: string): string {
  return (ULTRAFAST_MODELS[harness] ?? [])
    .map((id) => [...CLAUDE_MODELS, ...CODEX_MODELS].find((model) => String(model.id) === id)?.name ?? id)
    .join(', ')
}

/** Parse agent config mcp_servers into a map of serverId → enabledTools (undefined = all tools) */
function parseMcpSelection(entries?: Array<string | AgentMcpServerEntry>): Map<string, string[] | undefined> {
  const map = new Map<string, string[] | undefined>()
  if (!entries) return map
  for (const entry of entries) {
    if (typeof entry === 'string') {
      map.set(entry, undefined) // all tools
    } else {
      map.set(entry.serverId, entry.enabledTools)
    }
  }
  return map
}

/** An API-key login is billed per token and does not use a harness account. */
function usesApiKeyLogin(codingAgent: CodingAgentType | '', authMethod: string): boolean {
  return authMethod === 'api_key' && (codingAgent === CodingAgentType.CLAUDE_CODE || codingAgent === CodingAgentType.CODEX)
}

export function AgentForm({ agent, onSubmit, onCancel }: AgentFormProps) {
  const [name, setName] = useState(agent?.name ?? '')
  const [serverUrl, setServerUrl] = useState(agent?.server_url ?? 'http://localhost:4096')
  const [codingAgent, setCodingAgent] = useState<CodingAgentType | ''>(agent?.config.coding_agent ?? '')
  // The harness dropdown picks an account: the default of a harness, or a stored instance of it.
  const [harnessInstanceId, setHarnessInstanceId] = useState<string>(agent?.config.harness_instance_id ?? '')
  const harnessInstances = useHarnessInstanceStore((s) => s.instances)
  const loadHarnessInstances = useHarnessInstanceStore((s) => s.load)
  useEffect(() => { void loadHarnessInstances() }, [loadHarnessInstances])
  // An ACP agent IS its instance — picking one in the dropdown sets both codingAgent and this.
  const [acpInstanceId, setAcpInstanceId] = useState<string>(agent?.config.acp_instance_id ?? '')
  const acpInstances = useAcpInstanceStore((s) => s.instances)
  const loadAcpInstances = useAcpInstanceStore((s) => s.load)
  useEffect(() => { void loadAcpInstances() }, [loadAcpInstances])
  // Enterprise runner: a synced [Workflo] agent that runs on a Spaces runner.
  const enterpriseSignedIn = useEnterpriseStore((s) => s.isAuthenticated)
  const allAgents = useAgentStore((s) => s.agents)
  const syncedAgents = allAgents.filter((a) => a.config?.enterprise_agent_id)
  const [enterpriseAgentId, setEnterpriseAgentId] = useState<string>(agent?.config.enterprise_agent_id ?? '')
  const [runnerId, setRunnerId] = useState<string>(agent?.config.runner_id ?? '')
  const [runnerMode, setRunnerMode] = useState<RunnerPermissionMode | ''>(agent?.config.runner_permission_mode ?? '')
  const [runnerLimit, setRunnerLimit] = useState<RunnerPermissionMode | null>(null)
  const isRunnerAgent = codingAgent === CodingAgentType.ENTERPRISE_RUNNER
  const syncedLocalAgentId = isRunnerAgent
    ? (syncedAgents.find((a) => a.config.enterprise_agent_id === enterpriseAgentId)?.id ?? agent?.id ?? null)
    : null
  const [model, setModel] = useState(agent?.config.model ?? '')
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | ''>(agent?.config.reasoning_effort ?? '')
  const [speedMode, setSpeedMode] = useState<SpeedMode | ''>(agent?.config.speed_mode ?? '')
  const [systemPrompt, setSystemPrompt] = useState(agent?.config.system_prompt ?? '')
  const [maxParallelSessions, setMaxParallelSessions] = useState(agent?.config.max_parallel_sessions ?? 1)
  const [skillIds, setSkillIds] = useState<string[] | undefined>(agent?.config.skill_ids)
  const [showSkillSelector, setShowSkillSelector] = useState(false)
  const [secretIds, setSecretIds] = useState<string[]>(agent?.config.secret_ids ?? [])
  const [mcpSelection, setMcpSelection] = useState<Map<string, string[] | undefined>>(
    () => parseMcpSelection(agent?.config.mcp_servers)
  )
  const [expandedServers, setExpandedServers] = useState<Set<string>>(new Set())

  // Auth method state (Claude Code and Codex)
  const [authMethod, setAuthMethod] = useState<ClaudeAuthMethod>(
    agent?.config.auth_method ?? 'subscription'
  )
  const [permissionMode, setPermissionMode] = useState<AgentPermissionMode>(
    agent?.config.permission_mode ?? 'allow'
  )
  const [sandboxMode, setSandboxMode] = useState<AgentSandboxMode>(
    agent?.config.sandbox_mode ?? 'danger-full-access'
  )

  // API keys state
  const [openaiApiKey, setOpenaiApiKey] = useState(agent?.config.api_keys?.openai ?? '')
  const [anthropicApiKey, setAnthropicApiKey] = useState(agent?.config.api_keys?.anthropic ?? '')
  const [cursorApiKey, setCursorApiKey] = useState(agent?.config.api_keys?.cursor ?? '')

  // Environment variable detection state
  const [hasOpenaiEnv, setHasOpenaiEnv] = useState(false)
  const [hasAnthropicEnv, setHasAnthropicEnv] = useState(false)
  const [hasCursorEnv, setHasCursorEnv] = useState(false)

  const { servers: globalMcpServers, fetchServers: fetchMcpServers } = useMcpStore()
  const { skills, fetchSkills } = useSkillStore()
  const supportsReasoningEffort = codingAgent === CodingAgentType.CLAUDE_CODE || codingAgent === CodingAgentType.CODEX
  const ultrafastAvailable = supportsUltrafast(codingAgent || undefined, model.trim())
  const reasoningEffortValues = codingAgent === CodingAgentType.CLAUDE_CODE
    ? CLAUDE_REASONING_EFFORT_VALUES
    : CODEX_REASONING_EFFORT_VALUES
  const supportedReasoningEfforts = new Set<string>(reasoningEffortValues)

  useEffect(() => {
    fetchMcpServers()
    fetchSkills()

    // Check for environment variables
    window.electronAPI.env.get('OPENAI_API_KEY').then(value => {
      setHasOpenaiEnv(!!value)
    })
    window.electronAPI.env.get('ANTHROPIC_API_KEY').then(value => {
      setHasAnthropicEnv(!!value)
    })
    window.electronAPI.env.get('CURSOR_API_KEY').then(value => {
      setHasCursorEnv(!!value)
    })
  }, [])

  // Model fetching state
  const [availableModels, setAvailableModels] = useState<Model[]>([])
  const [isLoadingModels, setIsLoadingModels] = useState(false)
  const [modelError, setModelError] = useState<string | null>(null)

  // Fetch models when coding agent is selected
  useEffect(() => {
    if (codingAgent === CodingAgentType.OPENCODE) {
      fetchModels()
    } else if (codingAgent === CodingAgentType.CLAUDE_CODE) {
      // For Claude Code, show predefined Claude models
      setAvailableModels(CLAUDE_MODELS)
    } else if (codingAgent === CodingAgentType.CODEX) {
      // For Codex, fetch models dynamically from Codex CLI
      fetchCodexModels()
    } else if (codingAgent === CodingAgentType.CURSOR) {
      // Show the small hardcoded fallback immediately so the picker is never
      // empty, then replace it with the live catalog once it resolves.
      setAvailableModels(CURSOR_MODELS)
      setModel(CURSOR_MODELS[0].id)
      fetchCursorModels()
    } else if (codingAgent === CodingAgentType.PI) {
      fetchModels()
    } else if (codingAgent === CodingAgentType.ACP) {
      // Models are whatever the selected instance's config declares as
      // custom models (see Settings → Harnesses → ACP agents). Live model
      // discovery from the running agent's own config options happens once
      // a session exists, not here in the form.
      const instance = acpInstances.find((i) => i.id === acpInstanceId)
      const models = (instance?.custom_models ?? []).map((id) => ({ id, name: id }))
      setAvailableModels(models)
    } else {
      setAvailableModels([])
      setModel('')
    }
  }, [codingAgent, serverUrl, acpInstanceId, acpInstances])

  // Reset auth method for agents that don't expose a subscription/api_key choice
  useEffect(() => {
    const currentReasoningEfforts = new Set<string>(
      codingAgent === CodingAgentType.CLAUDE_CODE
        ? CLAUDE_REASONING_EFFORT_VALUES
        : CODEX_REASONING_EFFORT_VALUES
    )

    if (codingAgent !== CodingAgentType.CLAUDE_CODE && codingAgent !== CodingAgentType.CODEX && codingAgent !== CodingAgentType.CURSOR) {
      setAuthMethod('subscription')
      setReasoningEffort('')
    } else if (codingAgent === CodingAgentType.CURSOR) {
      setReasoningEffort('')
    } else if (reasoningEffort && !currentReasoningEfforts.has(reasoningEffort)) {
      setReasoningEffort('')
    }
  }, [codingAgent, reasoningEffort])

  useEffect(() => {
    if (!ultrafastAvailable) setSpeedMode('')
  }, [ultrafastAvailable])

  const fetchModels = async () => {
    setIsLoadingModels(true)
    setModelError(null)

    try {
      // Check if agentConfigApi is available (requires app restart after preload changes)
      if (!agentConfigApi || typeof agentConfigApi.getProviders !== 'function') {
        setModelError('API not available. Please restart the application.')
        setIsLoadingModels(false)
        return
      }

      const result = await agentConfigApi.getProviders(serverUrl, codingAgent)

      if (result && result.providers) {
        // Flatten all models from all providers
        const models: Model[] = []

        if (Array.isArray(result.providers) && result.providers.length > 0) {
          result.providers.forEach((provider: { id: string; name: string; models: unknown }) => {
            // Models can be either an array or an object with model IDs as keys
            if (provider.models) {
              if (Array.isArray(provider.models)) {
                // Handle array format
                provider.models.forEach((m: { id: string; name?: string }) => {
                  models.push({
                    id: `${provider.id}/${m.id}`,
                    name: `${provider.name} - ${m.name || m.id}`
                  })
                })
              } else if (typeof provider.models === 'object') {
                // Handle object format (model IDs as keys)
                // Use Object.entries so the map key serves as fallback model ID
                // (custom providers like routerAI may not have id on the value)
                Object.entries(provider.models as Record<string, unknown>).forEach(([key, m]) => {
                  const model = m as { id?: string; name?: string }
                  const modelId = model?.id || key
                  if (modelId) {
                    models.push({
                      id: `${provider.id}/${modelId}`,
                      name: `${provider.name} - ${model?.name || modelId}`
                    })
                  }
                })
              }
            }
          })
        }

        if (models.length > 0) {
          setAvailableModels(models)
        } else {
          setModelError('No models available from server. You can manually enter a model ID.')
        }
      } else {
        console.log('[AgentForm] No providers in result:', result)
        setModelError('Failed to load models from server')
      }
    } catch (error) {
      console.error('[AgentForm] Error fetching models:', error)
      setModelError(`Failed to load models: ${error instanceof Error ? error.message : 'Unknown error'}`)
    } finally {
      setIsLoadingModels(false)
    }
  }

  const fetchCodexModels = () => {
    // Use hardcoded models for Codex
    setAvailableModels(CODEX_MODELS)
  }

  /**
   * Fetches Cursor's live model catalog via the same generic
   * agentConfig:getProviders IPC path OpenCode/Pi use (CursorSdkAdapter.getProviders
   * is backed by `Cursor.models.list`, 30-minute-cached on success). Unlike
   * `fetchModels`, model ids are used bare (no `provider/` prefix) since
   * Cursor has a single flat model id space, matching what the adapter's
   * `AgentOptions.model.id` expects. Leaves the CURSOR_MODELS fallback in
   * place on failure or an empty catalog so the picker is never empty.
   */
  const fetchCursorModels = async () => {
    try {
      if (!agentConfigApi || typeof agentConfigApi.getProviders !== 'function') return
      const result = await agentConfigApi.getProviders(serverUrl, codingAgent)
      const cursorProvider = result?.providers?.find((p) => p.id === 'cursor')
      const rawModels = Array.isArray(cursorProvider?.models) ? cursorProvider.models : []
      const models: Model[] = rawModels
        .map((m) => (m && typeof m === 'object' ? (m as { id?: string; name?: string }) : null))
        .filter((m): m is { id: string; name?: string } => !!m?.id)
        .map((m) => ({ id: m.id, name: m.name || m.id }))
      if (models.length > 0) setAvailableModels(models)
    } catch (error) {
      console.error('[AgentForm] Error fetching Cursor models:', error)
    }
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return

    // Serialize mcp_servers selection
    const mcpServersConfig: Array<string | AgentMcpServerEntry> = []
    for (const [serverId, enabledTools] of mcpSelection) {
      if (enabledTools === undefined) {
        mcpServersConfig.push(serverId) // all tools
      } else {
        mcpServersConfig.push({ serverId, enabledTools })
      }
    }

    onSubmit({
      name: name.trim(),
      server_url: serverUrl.trim(),
      config: {
        coding_agent: codingAgent || undefined,
        enterprise_agent_id: isRunnerAgent ? (enterpriseAgentId || undefined) : undefined,
        runner_id: isRunnerAgent ? (runnerId || undefined) : undefined,
        runner_permission_mode: isRunnerAgent && runnerMode
          ? clampPermissionMode(runnerMode, runnerLimit ?? undefined)
          : undefined,
        // Only a subscription login has an account of its own. Clears the field otherwise.
        harness_instance_id: harnessInstanceId && (codingAgent === CodingAgentType.CLAUDE_CODE || codingAgent === CodingAgentType.CODEX)
          && !usesApiKeyLogin(codingAgent, authMethod)
          ? harnessInstanceId
          : undefined,
        acp_instance_id: codingAgent === CodingAgentType.ACP ? (acpInstanceId || undefined) : undefined,
        model: model.trim() || undefined,
        reasoning_effort: supportsReasoningEffort && supportedReasoningEfforts.has(reasoningEffort)
          ? reasoningEffort || undefined
          : undefined,
        speed_mode: ultrafastAvailable ? speedMode || undefined : undefined,
        auth_method: (codingAgent === CodingAgentType.CLAUDE_CODE || codingAgent === CodingAgentType.CODEX || codingAgent === CodingAgentType.CURSOR)
          ? authMethod
          : undefined,
        permission_mode: permissionMode,
        sandbox_mode: codingAgent === CodingAgentType.CODEX ? sandboxMode : undefined,
        system_prompt: systemPrompt.trim() || undefined,
        max_parallel_sessions: maxParallelSessions,
        mcp_servers: mcpServersConfig.length > 0 ? mcpServersConfig : undefined,
        skill_ids: skillIds,
        secret_ids: codingAgent !== CodingAgentType.CURSOR && secretIds.length > 0 ? secretIds : undefined,
        api_keys: {
          // Only persist the OpenAI key when Codex is in api_key mode
          openai: (codingAgent === CodingAgentType.CODEX && authMethod === 'api_key')
            ? (openaiApiKey.trim() || undefined)
            : undefined,
          // Only save anthropic key when in api_key mode
          anthropic: (codingAgent === CodingAgentType.CLAUDE_CODE && authMethod === 'api_key')
            ? (anthropicApiKey.trim() || undefined)
            : undefined,
          cursor: (codingAgent === CodingAgentType.CURSOR && authMethod === 'api_key')
            ? (cursorApiKey.trim() || undefined)
            : undefined
        }
      }
    })
  }

  const toggleMcpServer = (serverId: string) => {
    setMcpSelection((prev) => {
      const next = new Map(prev)
      if (next.has(serverId)) {
        next.delete(serverId)
        setExpandedServers((s) => { const n = new Set(s); n.delete(serverId); return n })
      } else {
        next.set(serverId, undefined) // all tools by default
      }
      return next
    })
  }

  const toggleExpand = (serverId: string) => {
    setExpandedServers((prev) => {
      const next = new Set(prev)
      if (next.has(serverId)) next.delete(serverId)
      else next.add(serverId)
      return next
    })
  }

  const toggleTool = (serverId: string, toolName: string, allToolNames: string[]) => {
    setMcpSelection((prev) => {
      const next = new Map(prev)
      const current = next.get(serverId)
      // If currently "all tools" (undefined), switch to explicit list minus this tool
      if (current === undefined) {
        next.set(serverId, allToolNames.filter((t) => t !== toolName))
      } else if (current.includes(toolName)) {
        const updated = current.filter((t) => t !== toolName)
        // If we just removed the last tool, uncheck the server entirely
        if (updated.length === 0) {
          next.delete(serverId)
          setExpandedServers((s) => { const n = new Set(s); n.delete(serverId); return n })
        } else {
          next.set(serverId, updated)
        }
      } else {
        const updated = [...current, toolName]
        // If all tools are now selected, switch back to undefined (all)
        next.set(serverId, updated.length === allToolNames.length ? undefined : updated)
      }
      return next
    })
  }

  const isToolEnabled = (serverId: string, toolName: string): boolean => {
    const entry = mcpSelection.get(serverId)
    if (entry === undefined) return true // all tools
    return entry.includes(toolName)
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="agent-name">Name</Label>
        <Input
          id="agent-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="My Agent"
          required
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="coding-agent">Coding Agent</Label>
        <select
          id="coding-agent"
          value={
            isRunnerAgent
              ? `${ENTERPRISE_RUNNER_AGENT_TYPE}:${enterpriseAgentId}`
              : harnessInstanceId
              ? `${HARNESS_INSTANCE_PREFIX}${harnessInstanceId}`
              : acpInstanceId
                ? `${ACP_INSTANCE_PREFIX}${acpInstanceId}`
                : codingAgent
          }
          onChange={(e) => {
            const value = e.target.value
            if (value.startsWith(`${ENTERPRISE_RUNNER_AGENT_TYPE}:`)) {
              const id = value.slice(ENTERPRISE_RUNNER_AGENT_TYPE.length + 1)
              setCodingAgent(CodingAgentType.ENTERPRISE_RUNNER)
              setEnterpriseAgentId(id)
              setHarnessInstanceId('')
              setAcpInstanceId('')
              if (!name.trim()) setName(syncedAgents.find((a) => a.config.enterprise_agent_id === id)?.name ?? '')
            } else if (value.startsWith(HARNESS_INSTANCE_PREFIX)) {
              const id = value.slice(HARNESS_INSTANCE_PREFIX.length)
              const instance = harnessInstances.find((i) => i.id === id)
              setCodingAgent((instance?.harness_type as CodingAgentType) ?? '')
              setHarnessInstanceId(id)
              setAcpInstanceId('')
            } else if (value.startsWith(ACP_INSTANCE_PREFIX)) {
              const id = parseAcpInstanceDropdownValue(value)
              setCodingAgent(CodingAgentType.ACP)
              setAcpInstanceId(id ?? '')
              setHarnessInstanceId('')
            } else {
              setCodingAgent(value as CodingAgentType | '')
              setHarnessInstanceId('')
              setAcpInstanceId('')
            }
          }}
          className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm cursor-pointer"
        >
          <option value="">Select a coding agent...</option>
          {harnessDropdownOptions(harnessInstances, CODING_AGENTS).map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
          {acpInstanceDropdownOptions(acpInstances).map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
          {enterpriseSignedIn && (
            <optgroup label="Enterprise runner">
              {syncedAgents.map((a) => (
                <option key={a.id} value={`${ENTERPRISE_RUNNER_AGENT_TYPE}:${a.config.enterprise_agent_id}`}>{a.name}</option>
              ))}
            </optgroup>
          )}
        </select>
        {codingAgent === CodingAgentType.ACP && acpInstances.length === 0 && (
          <p className="text-xs text-muted-foreground">
            No ACP agents configured yet. Add one in Settings → Harnesses.
          </p>
        )}
        {codingAgent && !isRunnerAgent && <HarnessVersionWarning codingAgent={codingAgent} />}
        {enterpriseSignedIn && syncedAgents.length === 0 && (
          <p className="text-xs text-muted-foreground" data-testid="enterprise-no-agents">No synced agents. Sync from Settings → Enterprise to list them under Enterprise runner.</p>
        )}
      </div>

      {isRunnerAgent && (
        <EnterpriseRunnerFields
          syncedAgentId={syncedLocalAgentId}
          runnerId={runnerId}
          onRunnerId={setRunnerId}
          mode={runnerMode || runnerLimit || 'ask'}
          onMode={setRunnerMode}
          onLimit={setRunnerLimit}
        />
      )}

      {/* Only OpenCode talks to a server; every other harness runs locally. */}
      {codingAgent === CodingAgentType.OPENCODE && (
        <div className="space-y-1.5">
          <Label htmlFor="agent-url">Server URL</Label>
          <Input
            id="agent-url"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            placeholder="http://localhost:4096"
          />
        </div>
      )}

      {(codingAgent === CodingAgentType.OPENCODE || codingAgent === CodingAgentType.CLAUDE_CODE || codingAgent === CodingAgentType.CODEX || codingAgent === CodingAgentType.CURSOR || codingAgent === CodingAgentType.PI) && (
        <>
          <div className="space-y-1.5">
            <Label htmlFor="agent-permission-mode">Permissions</Label>
            <select
              id="agent-permission-mode"
              value={permissionMode}
              onChange={(e) => setPermissionMode(e.target.value as AgentPermissionMode)}
              className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm cursor-pointer"
            >
              <option value="ask">Ask before tools/commands</option>
              <option value="allow">Allow automatically</option>
            </select>
            <p className="text-xs text-muted-foreground">
              {codingAgent === CodingAgentType.CODEX || codingAgent === CodingAgentType.CURSOR || codingAgent === CodingAgentType.PI
                ? `Allow automatically auto-approves ${codingAgent === CodingAgentType.CURSOR ? 'Cursor' : codingAgent === CodingAgentType.PI ? 'Pi' : 'Codex'} permission requests for this agent.`
                : 'Controls how this agent handles tool and command approval prompts.'}
            </p>
          </div>
          {codingAgent === CodingAgentType.CODEX && (
            <div className="space-y-1.5">
              <Label htmlFor="agent-sandbox-mode">Sandbox</Label>
              <select
                id="agent-sandbox-mode"
                value={sandboxMode}
                onChange={(e) => setSandboxMode(e.target.value as AgentSandboxMode)}
                className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm cursor-pointer"
              >
                <option value="read-only">Read only</option>
                <option value="danger-full-access">Full access</option>
                <option value="workspace-write">Workspace write</option>
              </select>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="agent-model">Model</Label>
          <div className="relative">
            {isLoadingModels ? (
              <div className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground border border-input rounded-md">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading models...
              </div>
            ) : modelError ? (
              <div className="space-y-2">
                <Input
                  id="agent-model"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="provider/model-id"
                />
                <p className="text-xs text-destructive">{modelError}</p>
                {modelError.includes('restart') && (
                  <p className="text-xs text-muted-foreground">
                    The application needs to be restarted to load the latest changes.
                  </p>
                )}
                <Button 
                  type="button" 
                  variant="ghost" 
                  size="sm" 
                  onClick={fetchModels}
                  className="text-xs"
                >
                  Retry
                </Button>
              </div>
            ) : availableModels.length > 0 ? (
              <SearchableSelect
                id="agent-model"
                value={model}
                onChange={setModel}
                placeholder="Select a model..."
                options={availableModels.map((m) => ({ value: m.id, label: m.name }))}
              />
            ) : (
              <div className="space-y-2">
                <Input
                  id="agent-model"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="provider/model-id"
                />
                <p className="text-xs text-muted-foreground">
                  No models fetched. You can manually enter a model ID (e.g., anthropic/claude-opus-5-6)
                </p>
              </div>
            )}
          </div>
          </div>
          {supportsReasoningEffort && (
            <div className="space-y-1.5">
              <Label htmlFor="agent-reasoning-effort">Reasoning Effort</Label>
              <select
                id="agent-reasoning-effort"
                value={reasoningEffort}
                onChange={(e) => setReasoningEffort(e.target.value as ReasoningEffort | '')}
                className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm cursor-pointer"
              >
                <option value="">Default</option>
                {reasoningEffortValues.map((effort) => (
                  <option key={effort} value={effort}>{effort}</option>
                ))}
              </select>
            </div>
          )}
          {supportsReasoningEffort && (
            <div className="space-y-1.5">
              <Label htmlFor="agent-speed-mode">Speed</Label>
              <select
                id="agent-speed-mode"
                value={ultrafastAvailable ? speedMode : ''}
                onChange={(e) => setSpeedMode(e.target.value as SpeedMode | '')}
                className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm cursor-pointer"
              >
                <option value="">Default</option>
                <option value="ultrafast" disabled={!ultrafastAvailable}>Ultrafast</option>
              </select>
              <p className="text-xs text-muted-foreground">
                {ultrafastAvailable
                  ? codingAgent === CodingAgentType.CLAUDE_CODE
                    ? 'Uses Claude fast mode for this model. Premium usage rates apply.'
                    : 'Uses the Codex ultrafast service tier for this model. Premium usage rates apply.'
                  : `Ultrafast is available for ${ultrafastModelNames('claude-code')} and Codex ${ultrafastModelNames('codex')}.`}
              </p>
            </div>
          )}
        </>
      )}

      {/* Auth Method & API Key Configuration for Codex */}
      {codingAgent === CodingAgentType.CODEX && (
        <>
          <div className="space-y-1.5">
            <Label htmlFor="codex-auth-method">Authentication Method</Label>
            <select
              id="codex-auth-method"
              value={authMethod}
              onChange={(e) => setAuthMethod(e.target.value as ClaudeAuthMethod)}
              className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm cursor-pointer"
            >
              <option value="subscription">ChatGPT Subscription (default)</option>
              <option value="api_key">API Key (pay-per-use)</option>
            </select>
            {authMethod === 'subscription' && (
              <p className="text-xs text-muted-foreground">
                Uses your Codex CLI login (ChatGPT Plus/Pro/Business subscription), exactly like running <code>codex</code> in a terminal.
                {hasOpenaiEnv && (
                  <span className="block mt-1 text-yellow-500">
                    Note: OPENAI_API_KEY found in environment but will be ignored in subscription mode.
                  </span>
                )}
              </p>
            )}
          </div>

          {authMethod === 'api_key' && (
            <div className="space-y-1.5">
              <Label htmlFor="openai-api-key">OpenAI API Key</Label>
              <Input
                id="openai-api-key"
                type="password"
                value={openaiApiKey}
                onChange={(e) => setOpenaiApiKey(e.target.value)}
                placeholder={hasOpenaiEnv ? '••••••••' : 'sk-proj-...'}
              />
              {openaiApiKey && (
                <p className="text-xs text-muted-foreground">
                  Using provided API key
                </p>
              )}
              {!openaiApiKey && hasOpenaiEnv && (
                <p className="text-xs text-muted-foreground">
                  ✓ Using OPENAI_API_KEY from environment
                </p>
              )}
              {!openaiApiKey && !hasOpenaiEnv && (
                <p className="text-xs text-destructive">
                  Required: Enter your API key or set OPENAI_API_KEY environment variable
                </p>
              )}
            </div>
          )}
        </>
      )}

      {/* Auth Method & API Key Configuration for Cursor */}
      {codingAgent === CodingAgentType.CURSOR && (
        <>
          <div className="space-y-1.5">
            <Label htmlFor="cursor-auth-method">Authentication Method</Label>
            <select
              id="cursor-auth-method"
              value={authMethod}
              onChange={(e) => setAuthMethod(e.target.value as ClaudeAuthMethod)}
              className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm cursor-pointer"
            >
              <option value="subscription">Cursor Sign-in (default)</option>
              <option value="api_key">API Key</option>
            </select>
            {authMethod === 'subscription' && (
              <p className="text-xs text-muted-foreground">
                Uses the Cursor sign-in below. This credential is shared by every agent using this method.
                {hasCursorEnv && (
                  <span className="block mt-1 text-yellow-500">
                    Note: CURSOR_API_KEY found in environment but will be ignored while signed in this way.
                  </span>
                )}
              </p>
            )}
          </div>

          {authMethod === 'subscription' && (
            <div className="space-y-1.5">
              <Label>Cursor Sign-in</Label>
              <CursorSettingsCard />
            </div>
          )}

          {authMethod === 'api_key' && (
            <div className="space-y-1.5">
              <Label htmlFor="cursor-api-key">Cursor API Key</Label>
              <Input
                id="cursor-api-key"
                type="password"
                value={cursorApiKey}
                onChange={(e) => setCursorApiKey(e.target.value)}
                placeholder={hasCursorEnv ? '••••••••' : 'cursor_...'}
              />
              {cursorApiKey && (
                <p className="text-xs text-muted-foreground">Using provided API key</p>
              )}
              {!cursorApiKey && hasCursorEnv && (
                <p className="text-xs text-muted-foreground">✓ Using CURSOR_API_KEY from environment</p>
              )}
              {!cursorApiKey && !hasCursorEnv && (
                <p className="text-xs text-destructive">
                  Required: Enter your API key or set CURSOR_API_KEY
                </p>
              )}
            </div>
          )}
        </>
      )}

      {/* Auth Method & API Key Configuration for Claude Code */}
      {codingAgent === CodingAgentType.CLAUDE_CODE && (
        <>
          <div className="space-y-1.5">
            <Label htmlFor="claude-auth-method">Authentication Method</Label>
            <select
              id="claude-auth-method"
              value={authMethod}
              onChange={(e) => setAuthMethod(e.target.value as ClaudeAuthMethod)}
              className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm cursor-pointer"
            >
              <option value="subscription">Pro/Max Subscription (default)</option>
              <option value="api_key">API Key (pay-per-use)</option>
            </select>
            {authMethod === 'subscription' && (
              <p className="text-xs text-muted-foreground">
                Uses Claude Code's built-in OAuth login. Your Pro or Max subscription will be used for billing.
                {hasAnthropicEnv && (
                  <span className="block mt-1 text-yellow-500">
                    Note: ANTHROPIC_API_KEY found in environment but will be ignored in subscription mode.
                  </span>
                )}
              </p>
            )}
          </div>

          {authMethod === 'api_key' && (
            <div className="space-y-1.5">
              <Label htmlFor="anthropic-api-key">Anthropic API Key</Label>
              <Input
                id="anthropic-api-key"
                type="password"
                value={anthropicApiKey}
                onChange={(e) => setAnthropicApiKey(e.target.value)}
                placeholder={hasAnthropicEnv ? '••••••••' : 'sk-ant-...'}
              />
              {anthropicApiKey && (
                <p className="text-xs text-muted-foreground">
                  Using provided API key
                </p>
              )}
              {!anthropicApiKey && hasAnthropicEnv && (
                <p className="text-xs text-muted-foreground">
                  ✓ Using ANTHROPIC_API_KEY from environment
                </p>
              )}
              {!anthropicApiKey && !hasAnthropicEnv && (
                <p className="text-xs text-destructive">
                  Required: Enter your API key or set ANTHROPIC_API_KEY environment variable
                </p>
              )}
            </div>
          )}
        </>
      )}

      {!isRunnerAgent && (
      <div className="space-y-1.5">
        <Label htmlFor="agent-prompt">System Prompt</Label>
        <Textarea
          id="agent-prompt"
          value={systemPrompt}
          onChange={(e) => setSystemPrompt(e.target.value)}
          placeholder="Optional system prompt for the agent..."
          rows={3}
        />
      </div>
      )}

      <div className="space-y-1.5">
        <Label htmlFor="max-parallel-sessions">Parallel Task Limit</Label>
        <Input
          id="max-parallel-sessions"
          type="number"
          min={1}
          max={10}
          value={maxParallelSessions}
          onChange={(e) => setMaxParallelSessions(Number(e.target.value))}
          placeholder="1"
        />
        <p className="text-xs text-muted-foreground">
          How many tasks this agent can work on at the same time (1-10)
        </p>
      </div>

      {!isRunnerAgent && (
      <div className="space-y-2">
        <Label>MCP Servers</Label>
        {globalMcpServers.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No MCP servers configured. Add them in Agent Settings.
          </p>
        ) : (
          <div className="space-y-1.5">
            {globalMcpServers.map((server) => {
              const isChecked = mcpSelection.has(server.id)
              const hasTools = server.tools && server.tools.length > 0
              const isExpanded = expandedServers.has(server.id)
              const enabledTools = mcpSelection.get(server.id)
              const enabledCount = enabledTools === undefined
                ? server.tools?.length ?? 0
                : enabledTools.length

              return (
                <div key={server.id} className="rounded-md border border-border overflow-hidden">
                  <label className="flex items-center gap-2.5 px-3 py-2 cursor-pointer hover:bg-accent/50">
                    <Checkbox
                      checked={isChecked}
                      onCheckedChange={() => toggleMcpServer(server.id)}
                    />
                    <div className="min-w-0 flex-1 flex items-center gap-2">
                      <span className="text-sm">{displayMcpServerName(server)}</span>
                      <span className={`text-[10px] px-1.5 py-0.5 rounded ${
                        server.type === 'remote' ? 'bg-blue-500/20 text-blue-400' : 'bg-muted text-muted-foreground'
                      }`}>
                        {server.type === 'remote' ? 'remote' : 'local'}
                      </span>
                      {hasTools && isChecked && (
                        <span className="text-[10px] text-muted-foreground">
                          {enabledCount}/{server.tools.length} tools
                        </span>
                      )}
                    </div>
                    {hasTools && isChecked && (
                      <button
                        type="button"
                        onClick={(e) => { e.preventDefault(); toggleExpand(server.id) }}
                        className="p-0.5 text-muted-foreground hover:text-foreground"
                      >
                        <ChevronRight className={`h-3.5 w-3.5 transition-transform ${isExpanded ? 'rotate-90' : ''}`} />
                      </button>
                    )}
                  </label>
                  {hasTools && isChecked && isExpanded && (
                    <div className="border-t border-border/50 px-3 py-1.5 space-y-0.5 bg-muted/20">
                      {server.tools.map((tool) => (
                        <label key={tool.name} className="flex items-center gap-2 py-0.5 cursor-pointer">
                          <Checkbox
                            className="h-3.5 w-3.5"
                            checked={isToolEnabled(server.id, tool.name)}
                            onCheckedChange={() => toggleTool(server.id, tool.name, server.tools.map((t) => t.name))}
                          />
                          <span className="text-xs">{tool.name}</span>
                          {tool.description && (
                            <span className="text-[10px] text-muted-foreground truncate">{tool.description}</span>
                          )}
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
      )}

      <div className="space-y-2">
        <Label>Skills</Label>
        <div className="rounded-md border border-border p-3 space-y-2.5">
          {skillIds === undefined ? (
            <p className="text-sm text-muted-foreground">All skills enabled</p>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              {skillIds.map((skillId) => {
                const skill = skills.find((s) => s.id === skillId)
                if (!skill) return null
                return (
                  <Badge key={skillId} className="gap-1 pr-1">
                    {skill.name}
                    <button
                      type="button"
                      onClick={() => setSkillIds(skillIds.filter((id) => id !== skillId))}
                      className="rounded-full hover:bg-foreground/10 p-0.5"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </Badge>
                )
              })}
              {skillIds.length === 0 && (
                <span className="text-sm text-muted-foreground">No skills selected</span>
              )}
            </div>
          )}
          <div className="flex items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setShowSkillSelector(true)} className="h-6 gap-1 px-2 text-xs text-muted-foreground">
              <Plus className="h-3 w-3" />
              {!Array.isArray(skillIds) ? 'Customize' : 'Add'}
            </Button>
            {skillIds !== undefined && (
              <Button type="button" variant="ghost" size="sm" onClick={() => setSkillIds(undefined)} className="h-6 text-xs text-muted-foreground">
                Use all skills
              </Button>
            )}
          </div>
        </div>
      </div>

      {codingAgent !== CodingAgentType.CURSOR && !isRunnerAgent && (
        <div className="space-y-2">
          <Label>Secrets</Label>
          <p className="text-xs text-muted-foreground">
            Select secrets to inject into the agent's shell environment
          </p>
          <SecretSelector selectedIds={secretIds} onChange={setSecretIds} />
        </div>
      )}

      <div className="flex justify-end gap-2 pt-2">
        <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>
        <Button type="submit" disabled={!name.trim()}>
          {agent ? 'Save' : 'Create'}
        </Button>
      </div>

      <SkillSelectorDialog
        open={showSkillSelector}
        onOpenChange={setShowSkillSelector}
        initialSkillIds={skillIds ?? []}
        onConfirm={setSkillIds}
      />
    </form>
  )
}
