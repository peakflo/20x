import { useState, useEffect, useCallback, useRef } from 'react'
import { Bot, X } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { AgentTranscriptPanel } from '@/components/agents/AgentTranscriptPanel'
import { AgentHoverCard } from '@/components/usage/AgentHoverCard'
import { ProviderLogo } from '@/components/usage/ProviderLogo'
import { useAgentStore, SessionStatus } from '@/stores/agent-store'
import { useAgentSession } from '@/hooks/use-agent-session'
import { agentApi, settingsApi } from '@/lib/ipc-client'
import { isUsageProvider } from '@shared/usage'
import { MASTERMIND_SESSION_ID, type VoiceMastermindResult } from '@shared/voice'
import type { Agent } from '@/types'

/** Start the agent at app start, so the first sentence does not wait for it. */
export const MASTERMIND_PREWARM_SETTING = 'mastermind_prewarm'

/** The `mastermind-prefill` event: a message another part of the window hands over. */
export interface MastermindPrefill {
  message: string
  /**
   * A request handed over by voice. It is never taken as the answer to something
   * Mastermind asked, and not sent after `expiresAt`. `done` is called once.
   */
  handoff?: { expiresAt: number; done: (result: VoiceMastermindResult) => void }
}

interface OrchestratorPanelProps {
  onClose: () => void
}

/** Mastermind asked something, or waits for an approval, and the user has not answered. */
function isWaitingForUser(): boolean {
  const live = useAgentStore.getState().sessions.get(MASTERMIND_SESSION_ID)
  if (!live) return false
  if (live.pendingApproval || live.status === SessionStatus.WAITING_APPROVAL) return true
  const since = live.messages.map((m) => m.role).lastIndexOf('user') + 1
  return live.messages.slice(since).some((m) => m.partType === 'question')
}

export function OrchestratorPanel({ onClose }: OrchestratorPanelProps) {
  const [agents, setAgents] = useState<Agent[]>([])
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null)
  const { start, stop, sendMessage, approve } = useAgentSession(MASTERMIND_SESSION_ID)
  const currentSession = useAgentStore((state) => state.sessions.get(MASTERMIND_SESSION_ID))
  const removeSession = useAgentStore((state) => state.removeSession)
  /** The start in flight, shared so a message can wait for it instead of racing. */
  const startingRef = useRef<Promise<void> | null>(null)
  const selectedAgentIdRef = useRef<string | null>(null)
  selectedAgentIdRef.current = selectedAgentId
  const [prewarm, setPrewarm] = useState(false)

  // Read the preference before warming anything: a user who switched this off
  // must not get an agent process on every launch.
  useEffect(() => {
    let cancelled = false
    settingsApi
      .get(MASTERMIND_PREWARM_SETTING)
      .then((value) => {
        if (!cancelled) setPrewarm(value !== 'false')
      })
      .catch(() => {
        if (!cancelled) setPrewarm(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const loadAgents = useCallback(async (): Promise<void> => {
    const allAgents = await agentApi.getAll()
    setAgents(allAgents)
    // Select default agent or first available
    const defaultAgent = allAgents.find((a) => a.is_default) || allAgents[0]
    if (defaultAgent) {
      selectedAgentIdRef.current = defaultAgent.id
      setSelectedAgentId(defaultAgent.id)
    }
  }, [])

  // Load agents on mount
  useEffect(() => {
    void loadAgents()
  }, [loadAgents])

  /**
   * Brings up the session, or joins the one already starting.
   *
   * Starting an agent takes seconds, so it is done ahead of time (see the
   * warm-up below). That creates a window where a message can arrive while the
   * session is still coming up: without the shared promise the message would be
   * dropped, because there is no session yet and one is already being made.
   */
  const ensureSession = useCallback(async (): Promise<boolean> => {
    const live = useAgentStore.getState().sessions.get(MASTERMIND_SESSION_ID)
    if (live?.sessionId) return true

    const agentId = selectedAgentIdRef.current
    if (!agentId) return false

    if (!startingRef.current) {
      startingRef.current = (async () => {
        // Clean up any old session data first
        removeSession(MASTERMIND_SESSION_ID)
        // skipInitialPrompt keeps the agent quiet until the user speaks.
        await start(agentId, MASTERMIND_SESSION_ID, undefined, true)
        // Small delay to ensure session is fully initialized
        await new Promise((resolve) => setTimeout(resolve, 100))
      })().finally(() => {
        startingRef.current = null
      })
    }

    try {
      await startingRef.current
      return Boolean(useAgentStore.getState().sessions.get(MASTERMIND_SESSION_ID)?.sessionId)
    } catch (err) {
      console.error('Failed to start mastermind session:', err)
      return false
    }
  }, [start, removeSession])

  // Send message - the session is usually warm already, so this just sends.
  const handleSendMessage = useCallback(
    async (message: string) => {
      if (!(await ensureSession())) return

      // Question answers should use approve() instead of sendMessage()
      const live = useAgentStore.getState().sessions.get(MASTERMIND_SESSION_ID)
      const messages = live?.messages || []
      const lastMessage = messages[messages.length - 1]
      if (lastMessage?.partType === 'question' && lastMessage?.tool?.questions) {
        await approve(true, message)
      } else {
        await sendMessage(message)
      }
    },
    [ensureSession, sendMessage, approve]
  )

  /** Sends a request handed over by voice, through the same session and the same send. */
  const handOff = useCallback(
    async (message: string, expiresAt: number): Promise<VoiceMastermindResult> => {
      try {
        // The first agent may have been added after this panel was mounted.
        if (!selectedAgentIdRef.current) await loadAgents()
        if (!selectedAgentIdRef.current) return 'no_agent'
        if (isWaitingForUser()) return 'waiting'
        if (!(await ensureSession())) return 'failed'
        // Starting takes seconds, so both are looked at again.
        if (isWaitingForUser()) return 'waiting'
        if (Date.now() > expiresAt) return 'failed'
        await sendMessage(message)
        return 'sent'
      } catch (err) {
        console.error('Failed to hand a request to mastermind:', err)
        return 'failed'
      }
    },
    [ensureSession, loadAgents, sendMessage]
  )

  /**
   * Start the agent in the background, before there is anything to say.
   *
   * The panel is mounted for the whole life of the window, so this runs at
   * app start. It costs one idle agent process and saves the seconds a user
   * would otherwise wait after their first sentence — which is most of the
   * delay when talking to Mastermind by voice.
   *
   * Switched off in Settings → General for anyone who does not want the
   * process. Failure is silent: the first message starts the session as before.
   */
  useEffect(() => {
    if (!prewarm || !selectedAgentId || currentSession?.sessionId) return
    void ensureSession()
  }, [prewarm, selectedAgentId, currentSession?.sessionId, ensureSession])

  // Listen for pre-fill messages from the dashboard command input
  useEffect(() => {
    const handlePrefill = (e: Event) => {
      const detail = (e as CustomEvent<MastermindPrefill | undefined>).detail
      if (detail?.handoff) {
        // Tells the sender that somebody took it.
        e.preventDefault()
        void handOff(detail.message, detail.handoff.expiresAt).then(detail.handoff.done)
        return
      }
      if (detail?.message && typeof detail.message === 'string') {
        // Small delay to ensure the panel is mounted and agent is selected
        setTimeout(() => {
          handleSendMessage(detail.message)
        }, 200)
      }
    }
    window.addEventListener('mastermind-prefill', handlePrefill)
    return () => window.removeEventListener('mastermind-prefill', handlePrefill)
  }, [handleSendMessage, handOff])

  // A read-only badge, not a picker — a dropdown here just invited switching
  // mid-conversation, which the warm-up already treats as a reset. Hover
  // still gets the same plan/usage detail as a task's agent badge.
  const selectedAgent = agents.find((agent) => agent.id === selectedAgentId) ?? null
  const agentIcon = selectedAgent?.config?.coding_agent && isUsageProvider(selectedAgent.config.coding_agent)
    ? <ProviderLogo provider={selectedAgent.config.coding_agent} className="h-3 w-3" />
    : <Bot className="h-3 w-3" />
  const agentBadge = (
    <AgentHoverCard agent={selectedAgent}>
      <span className="inline-flex h-[24px] max-w-[140px] items-center gap-1.5 rounded-full border border-border/50 bg-card px-2 text-[11px] text-muted-foreground">
        {agentIcon}
        <span className="truncate">{selectedAgent?.name || 'No agent'}</span>
      </span>
    </AgentHoverCard>
  )
  const closeButton = (
    <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close Mastermind den">
      <X className="h-4 w-4" />
    </Button>
  )

  return (
    // Floats as a card, like the workspace and the sidebar: same radius,
    // hairline, fill and shadow. It was the one panel still sitting flush and
    // square against the work.
    <div className="native-backdrop-panel flex h-full flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-card">
      {/* Chat interface */}
      {selectedAgentId && (
        <AgentTranscriptPanel
          title="Mastermind den"
          headerLeading={agentBadge}
          headerTrailing={closeButton}
          messages={currentSession?.messages || []}
          status={currentSession?.status || SessionStatus.IDLE}
          systemStatus={currentSession?.systemStatus}
          onStop={stop}
          onSend={handleSendMessage}
          className="flex-1 min-h-0"
          sessionId={currentSession?.sessionId}
          pendingApproval={currentSession?.pendingApproval ?? undefined}
          pendingSend={currentSession?.pendingSend}
        />
      )}

      {!selectedAgentId && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="glass-bar glass-task-detail-bar flex h-[36px] shrink-0 items-center justify-between gap-2 px-3">
            <span className="text-sm font-medium">Mastermind den</span>
            <div className="flex items-center gap-2">{agentBadge}{closeButton}</div>
          </div>
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            No agent selected
          </div>
        </div>
      )}
    </div>
  )
}
