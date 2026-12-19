import { create } from 'zustand'
import type { Agent, CreateAgentDTO, UpdateAgentDTO } from '@/types'
import { agentApi, agentSessionApi, onAgentStatus, onAgentApproval, onTranscriptChanged } from '@/lib/ipc-client'
import type { AgentStatusEvent, AgentApprovalRequest, TranscriptPartRecord, TranscriptChangedEvent } from '@/types/electron'
import { TranscriptStreamReceiver } from '@shared/transcript-stream'
import { captureAnalyticsEvent } from '@/lib/analytics'
import { useArtifactStore } from './artifact-store'

// ── Message type ──────────────────────────────────────────────

export interface StepMeta {
  durationMs?: number
  tokens?: { input: number; output: number; cache: number }
}

export interface TaskProgressData {
  taskId: string
  status: 'started' | 'running' | 'completed' | 'failed' | 'stopped'
  description: string
  lastToolName?: string
  summary?: string
  usage?: { total_tokens: number; tool_uses: number; duration_ms: number }
}

export interface AgentMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  timestamp: Date
  partType?: string
  stepMeta?: StepMeta
  tool?: {
    name: string
    status: string
    title?: string
    description?: string
    input?: string
    output?: string
    error?: string
    requestId?: string
    questions?: Array<{
      header: string
      question: string
      options: Array<{ label: string; description: string }>
    }>
    todos?: Array<{
      id: string
      content: string
      status: 'pending' | 'in_progress' | 'completed'
      priority?: string
    }>
  }
  taskProgress?: TaskProgressData
}

// ── Per-task session ──────────────────────────────────────────

export enum SessionStatus {
  IDLE = 'idle',
  WORKING = 'working',
  ERROR = 'error',
  WAITING_APPROVAL = 'waiting_approval',
}

export interface TaskSession {
  sessionId: string | null
  agentId: string
  taskId: string
  status: SessionStatus
  /** Derived, read-only render list — a pure projection of the durable transcript
   *  (`projections` cache), never mutated directly by live events. */
  messages: AgentMessage[]
  pendingApproval: AgentApprovalRequest | null
  /** Transient system status indicator (e.g. 'compacting'). */
  systemStatus?: string | null
  /**
   * True from the moment the user sends until the backend confirms the turn is
   * running (a non-idle status). Resuming an idle session is slow (worktree +
   * MCP + adapter.resumeSession) and emits an interim `idle` status, so status
   * alone can't drive a "starting" indicator. Cleared on the first
   * working/waiting/error status or a safety timeout.
   */
  pendingSend?: boolean
}

// ── Projection cache (SINGLE source of truth for the transcript) ──
//
// The main process owns the durable transcript (`transcript_parts`) and is the
// authoritative source. The renderer keeps a per-task cache keyed by stable
// part id and renders a *derived* sorted list. There is exactly one write path
// into a task's messages: applyParts(), fed by (a) a resync (full snapshot on
// bind, catch-up since rev after a gap) and (b) `transcript:changed` deltas,
// applied in seq order by the shared TranscriptStreamReceiver (appended text or
// whole parts; see @shared/transcript-stream). Because parts are keyed by id and
// sorted by (createdAt, seq), reordering, duplication, and collapse are
// structurally impossible — no dedup sets, no accumulation, no clear/replay.

interface ProjectionCache {
  parts: Map<string, TranscriptPartRecord>
  rev: number
  /** Parts sorted by (createdAt, seq) plus their derived messages, maintained
   *  incrementally by upsertParts(). `undefined` means "rebuild on next read". */
  ordered?: TranscriptPartRecord[]
  messages?: AgentMessage[]
  indexById?: Map<string, number>
}

const projections = new Map<string, ProjectionCache>()
// The last few tasks whose transcript was released by its final view, most
// recent last. Releasing keeps memory bounded, but switching straight back to a
// task used to re-download and re-derive its whole transcript. Keeping a few
// projections lets that switch render immediately; a rev-based delta then
// catches up on anything that changed while the task was not visible.
const RECENT_PROJECTION_LIMIT = 3
const recentProjections = new Map<string, ProjectionCache>()
// Number of mounted transcript views per task. Canvas panels can be kept in the
// workspace indefinitely, but their full transcript only belongs in renderer
// memory while at least one view is actually mounted. The durable DB projection
// is re-hydrated when a view comes back.
const projectionBindings = new Map<string, number>()
const outputAnalyticsByTask = new Map<string, { messageCount: number; toolNames: Set<string> }>()
// Tasks whose snapshot was requested without a mounted view (hydrateTranscript).
const unboundHydrates = new Set<string>()
// Seq/epoch tracking for `transcript:changed`; created with the store below.
let transcriptReceiver: TranscriptStreamReceiver<TranscriptPartRecord> | null = null

function getProjection(taskId: string): ProjectionCache {
  let p = projections.get(taskId)
  if (!p) { p = { parts: new Map(), rev: 0 }; projections.set(taskId, p) }
  return p
}

function resetProjection(taskId: string): void {
  projections.delete(taskId)
  recentProjections.delete(taskId)
  transcriptReceiver?.forget(taskId)
}

/** Keep a released task's projection as a recent entry (evicting the oldest). */
function rememberReleasedProjection(taskId: string): void {
  const cache = projections.get(taskId)
  projections.delete(taskId)
  recentProjections.delete(taskId)
  if (!cache) return
  recentProjections.set(taskId, cache)
  while (recentProjections.size > RECENT_PROJECTION_LIMIT) {
    const oldest = recentProjections.keys().next().value
    if (oldest === undefined) break
    recentProjections.delete(oldest)
  }
}

/** Test-only: clear all projection caches between tests. */
export function __clearProjectionsForTest(): void {
  projections.clear()
  recentProjections.clear()
  projectionBindings.clear()
  unboundHydrates.clear()
  outputAnalyticsByTask.clear()
  transcriptReceiver?.forgetAll()
}

// Memoize the part → message projection per part record. Unchanged parts keep
// their exact record reference across deltas (applyParts only replaces changed
// entries), so reusing the derived AgentMessage preserves object identity and
// lets React.memo'd rows skip re-rendering the entire transcript on every
// streamed delta. Entries are GC'd with their part records (WeakMap).
const messageProjectionCache = new WeakMap<TranscriptPartRecord, AgentMessage>()

function toAgentMessage(p: TranscriptPartRecord): AgentMessage {
  const cached = messageProjectionCache.get(p)
  if (cached) return cached
  const payload = (p.payload || {}) as { taskProgress?: unknown }
  const message: AgentMessage = {
    id: p.partId,
    role: p.role === 'user' ? 'user' : p.role === 'assistant' ? 'assistant' : 'system',
    content: p.content,
    timestamp: new Date(p.createdAt),
    partType: p.partType,
    // `tool` already carries nested questions/todos as persisted by write-through.
    tool: p.tool as AgentMessage['tool'],
    taskProgress: payload.taskProgress as AgentMessage['taskProgress']
  }
  messageProjectionCache.set(p, message)
  return message
}

function comparePart(a: TranscriptPartRecord, b: TranscriptPartRecord): number {
  return (a.createdAt - b.createdAt) || (a.seq - b.seq)
}

function rebuildOrder(cache: ProjectionCache): void {
  // Array.prototype.sort is stable, so ties keep Map insertion order.
  const ordered = [...cache.parts.values()].sort(comparePart)
  cache.ordered = ordered
  cache.messages = ordered.map(toAgentMessage)
  cache.indexById = new Map(ordered.map((p, i) => [p.partId, i]))
}

function deriveMessages(cache: ProjectionCache): AgentMessage[] {
  if (!cache.messages) rebuildOrder(cache)
  return cache.messages!
}

/**
 * Merge parts into the cache. Streaming deltas almost always either replace a
 * part in place (same createdAt/seq) or append a newer part, so we patch the
 * ordered list instead of re-sorting the whole transcript on every 125ms flush.
 * Any change that could move a part falls back to a full rebuild. The returned
 * messages array is copy-on-write: a new array only when something changed.
 */
function upsertParts(cache: ProjectionCache, parts: TranscriptPartRecord[]): boolean {
  let changed = false
  let needsRebuild = !cache.messages
  let messages = cache.messages
  let copied = false
  const ensureCopy = (): AgentMessage[] => {
    if (!copied) { messages = messages!.slice(); copied = true }
    return messages!
  }

  for (const p of parts) {
    const prev = cache.parts.get(p.partId)
    // `rev` is a global change cursor bumped on every upsert, so an equal rev
    // means the same stored content (e.g. a reconcile re-delivering a part).
    if (prev === p || (prev && p.rev > 0 && prev.rev === p.rev && prev.updatedAt === p.updatedAt)) continue
    cache.parts.set(p.partId, p)
    changed = true
    if (needsRebuild) continue

    const ordered = cache.ordered!
    const indexById = cache.indexById!
    if (prev) {
      const i = indexById.get(p.partId)
      if (i !== undefined && comparePart(prev, p) === 0) {
        ordered[i] = p
        ensureCopy()[i] = toAgentMessage(p)
      } else {
        needsRebuild = true
      }
      continue
    }

    const last = ordered[ordered.length - 1]
    if (!last || comparePart(last, p) <= 0) {
      ordered.push(p)
      indexById.set(p.partId, ordered.length - 1)
      ensureCopy().push(toAgentMessage(p))
    } else {
      needsRebuild = true
    }
  }

  if (needsRebuild) rebuildOrder(cache)
  else cache.messages = messages
  return changed
}

function findBySessionId(sessions: Map<string, TaskSession>, sid: string): TaskSession | undefined {
  for (const s of sessions.values()) {
    if (s.sessionId === sid) return s
  }
  return undefined
}

// ── Store ─────────────────────────────────────────────────────

interface AgentState {
  agents: Agent[]
  isLoading: boolean
  error: string | null
  sessions: Map<string, TaskSession>

  fetchAgents: () => Promise<void>
  createAgent: (data: CreateAgentDTO) => Promise<Agent | null>
  updateAgent: (id: string, data: UpdateAgentDTO) => Promise<Agent | null>
  deleteAgent: (id: string) => Promise<boolean>

  initSession: (taskId: string, sessionId: string, agentId: string) => void
  /** Mark a task as "starting" after the user sends, until a turn is confirmed. */
  beginSend: (taskId: string) => void
  /** Clear the "starting" indicator (e.g. the send request failed). */
  endSend: (taskId: string) => void
  /** Bind a task view to the durable transcript projection: load the full
   *  snapshot into the cache and render it. Idempotent; subsequent updates
   *  arrive as `transcript:changed` deltas. */
  hydrateTranscript: (taskId: string) => Promise<void>
  /** Retain a task's transcript while a view is mounted. Returns its cleanup. */
  bindTranscript: (taskId: string) => () => void
  endSession: (taskId: string) => void
  removeSession: (taskId: string) => void
  clearMessageDedup: (taskId: string) => void
  getSession: (taskId: string) => TaskSession | undefined
  stopAndRemoveSessionForTask: (taskId: string) => Promise<void>
}

export const useAgentStore = create<AgentState>((set, get) => {
  // Recompute a task's derived messages from its projection cache and write it
  // into the session (creating a placeholder session if the view isn't bound yet,
  // e.g. a background-wake delta arriving before the user opens the task).
  const commitMessages = (taskId: string): void => {
    const cache = getProjection(taskId)
    const messages = deriveMessages(cache)
    set((state) => {
      const existing = state.sessions.get(taskId)
      // Nothing to publish: avoid a new sessions Map (and a re-render of every
      // subscriber) when the derived list is already the one in the session.
      if (existing && existing.messages === messages) return state
      const session: TaskSession = existing
        ? { ...existing, messages }
        : { sessionId: null, agentId: '', taskId, status: SessionStatus.IDLE, messages, pendingApproval: null }
      return { sessions: new Map(state.sessions).set(taskId, session) }
    })
  }

  // Apply a delta (or snapshot) of parts into the cache, idempotently by id.
  const applyParts = (taskId: string, parts: TranscriptPartRecord[], maxRev?: number): void => {
    if (parts.length === 0 && maxRev == null) return
    const cache = getProjection(taskId)
    const changed = upsertParts(cache, parts)
    if (typeof maxRev === 'number') cache.rev = Math.max(cache.rev, maxRev)
    if (changed || !get().sessions.has(taskId)) commitMessages(taskId)
  }

  const accumulateOutputAnalytics = (taskId: string, changedCount: number, wholeParts: TranscriptPartRecord[]): void => {
    if (changedCount === 0) return
    const aggregate = outputAnalyticsByTask.get(taskId) || { messageCount: 0, toolNames: new Set<string>() }
    aggregate.messageCount += changedCount
    // Appends never change a part's tool, so whole parts carry every tool name.
    for (const part of wholeParts) {
      const toolName = (part.tool as { name?: string } | undefined)?.name
      if (toolName) aggregate.toolNames.add(toolName)
    }
    outputAnalyticsByTask.set(taskId, aggregate)
  }

  const flushOutputAnalytics = (taskId: string, session: TaskSession | undefined): void => {
    const aggregate = outputAnalyticsByTask.get(taskId)
    if (!aggregate) return
    outputAnalyticsByTask.delete(taskId)
    captureAnalyticsEvent('agent_output_batch_received', {
      task_id: taskId,
      agent_id: session?.agentId,
      session_id: session?.sessionId,
      message_count: aggregate.messageCount,
      tool_names: Array.from(aggregate.toolNames).sort()
    })
  }

  // Applies `transcript:changed` in seq order; pulls a resync on first bind,
  // a gap, a new sender epoch or a diverged append (see @shared/transcript-stream).
  const receiver = new TranscriptStreamReceiver<TranscriptPartRecord>({
    // Background agents keep writing to the durable projection, but an
    // unmounted task has no renderer consumer. Ignoring its deltas avoids
    // rebuilding every off-screen transcript in memory; bindTranscript() catches
    // up (or loads the snapshot) when the task becomes visible again.
    isTracked: (taskId) => projections.has(taskId),
    getPart: (taskId, partId) => projections.get(taskId)?.parts.get(partId),
    getRev: (taskId) => projections.get(taskId)?.rev ?? 0,
    commit: (taskId, parts, maxRev) => {
      if (parts.length > 0) applyParts(taskId, parts, maxRev)
      else { const cache = projections.get(taskId); if (cache) cache.rev = Math.max(cache.rev, maxRev) }
    },
    replace: (taskId, snapshot, maxRev) => {
      // The panel may have gone off-screen while the snapshot IPC was in
      // flight. Do not repopulate the cache after its final consumer left.
      if (!projectionBindings.has(taskId) && !projections.has(taskId) && !unboundHydrates.has(taskId)) return false
      if (snapshot.length === 0) {
        // Keep following a mounted (or already known) empty task so its first
        // messages show up; never create a phantom session for it.
        if (!projections.has(taskId) && !projectionBindings.has(taskId)) return false
        const cache = getProjection(taskId)
        if (cache.parts.size > 0) projections.set(taskId, { parts: new Map(), rev: maxRev })
        else cache.rev = maxRev
        if (get().sessions.has(taskId)) commitMessages(taskId)
        return true
      }
      // Snapshot is the authoritative full state — replace the cache.
      projections.set(taskId, { parts: new Map(snapshot.map((p) => [p.partId, p])), rev: maxRev })
      useArtifactStore.getState().projectTranscriptParts(taskId, snapshot)
      commitMessages(taskId)
      return true
    },
    fetchSync: (taskId, sinceRev) => agentSessionApi.getTranscriptSync(taskId, sinceRev)
  })
  transcriptReceiver = receiver

  const canSync = (): boolean => typeof window.electronAPI?.agentSession?.getTranscriptSync === 'function'

  const hydrateTranscript = async (taskId: string, requireBinding = false): Promise<void> => {
    if (!taskId || !canSync()) return
    if (requireBinding && !projectionBindings.has(taskId)) return
    if (!requireBinding) unboundHydrates.add(taskId)
    try {
      await receiver.resync(taskId, { full: true })
    } finally {
      unboundHydrates.delete(taskId)
    }
  }

  // Catch a task up on everything changed since our rev cursor (switching back
  // to a recent task, and a safety net at idle). Without a stream position the
  // receiver loads the whole snapshot instead.
  const reconcileDelta = async (taskId: string): Promise<void> => {
    if (!canSync() || !projections.has(taskId)) return
    await receiver.resync(taskId, { full: false })
  }

  // ── IPC event subscriptions ──

  // Transcript content: the ONLY writer of messages.
  onTranscriptChanged((event: TranscriptChangedEvent) => {
    if (!event?.taskId || !Array.isArray(event.ops)) return
    const wholeParts: TranscriptPartRecord[] = []
    for (const op of event.ops) if (op.op === 'put') wholeParts.push(op.part)
    // Artifacts come from tool parts, which always travel whole; projecting them
    // again for a stale or re-delivered event is idempotent.
    if (wholeParts.length > 0) useArtifactStore.getState().projectTranscriptParts(event.taskId, wholeParts)
    receiver.handle(event)
    accumulateOutputAnalytics(event.taskId, event.ops.length, wholeParts)
  })

  // Session state only (status / pendingApproval / sessionId) — never messages.
  onAgentStatus((event: AgentStatusEvent) => {
    const state = get()
    const session = findBySessionId(state.sessions, event.sessionId) || state.sessions.get(event.taskId)

    if (!session) {
      if (event.taskId && (event.sessionId || event.pendingSend) && (event.status !== SessionStatus.IDLE || event.pendingSend)) {
        set({
          sessions: new Map(state.sessions).set(event.taskId, {
            sessionId: event.sessionId || null,
            systemStatus: event.systemStatus,
            pendingSend: event.pendingSend,
            agentId: event.agentId || '',
            taskId: event.taskId,
            status: event.status,
            messages: projections.has(event.taskId)
              ? deriveMessages(projections.get(event.taskId)!)
              : [],
            pendingApproval: null
          })
        })
        captureAnalyticsEvent('agent_session_status_changed', {
          task_id: event.taskId,
          agent_id: event.agentId,
          session_id: event.sessionId,
          previous_status: undefined,
          next_status: event.status,
          source: 'backend'
        })
      }
      return
    }

    // Triage can finish while no task view is mounted. Keep the transcript,
    // but never let a delayed completion detach the new work session.
    if (event.completedTriageId && session.sessionId !== event.sessionId && session.sessionId !== event.completedTriageId) return
    const previousStatus = session.status
    const updated = { ...session, status: event.status }
    if (event.completedTriageId) updated.sessionId = null
    else if (event.sessionId && session.sessionId !== event.sessionId) updated.sessionId = event.sessionId
    if (event.status === SessionStatus.IDLE) updated.pendingApproval = null
    // Turn confirmed running (or errored/awaiting input) — stop showing
    // "starting". Interim `idle` events during resume must NOT clear it.
    if (event.pendingSend !== undefined) updated.pendingSend = event.pendingSend
    else if (event.status !== SessionStatus.IDLE) updated.pendingSend = false
    if (event.systemStatus !== undefined) updated.systemStatus = event.systemStatus
    // Repeated pushes of the same status are common; publishing a new Map for
    // them would re-render every `sessions` subscriber for nothing.
    const unchanged = updated.status === session.status
      && updated.sessionId === session.sessionId
      && updated.pendingApproval === session.pendingApproval
      && !updated.pendingSend === !session.pendingSend
      && updated.systemStatus === session.systemStatus
    if (!unchanged) set({ sessions: new Map(state.sessions).set(session.taskId, updated) })
    if (previousStatus === SessionStatus.IDLE && event.status !== SessionStatus.IDLE) {
      useArtifactStore.getState().beginTurn(session.taskId)
    } else if (previousStatus !== SessionStatus.IDLE && event.status === SessionStatus.IDLE) {
      useArtifactStore.getState().endTurn(session.taskId)
    }
    if (previousStatus !== SessionStatus.IDLE && event.status === SessionStatus.IDLE) {
      flushOutputAnalytics(session.taskId, updated)
    }
    if (previousStatus !== event.status) {
      captureAnalyticsEvent('agent_session_status_changed', {
        task_id: session.taskId,
        agent_id: event.agentId || session.agentId,
        session_id: event.sessionId,
        previous_status: previousStatus,
        next_status: event.status,
        source: 'backend'
      })
    }

    // Safety-net reconcile at end of each turn — catches any missed delta.
    if (event.status === SessionStatus.IDLE) void reconcileDelta(session.taskId)
  })

  const clearPendingSend = (taskId: string): void => {
    set((state) => {
      const s = state.sessions.get(taskId)
      if (!s?.pendingSend) return state
      return { sessions: new Map(state.sessions).set(taskId, { ...s, pendingSend: false }) }
    })
  }

  onAgentApproval((event: AgentApprovalRequest) => {
    const state = get()
    const session = findBySessionId(state.sessions, event.sessionId)
    if (!session) return
    set({
      sessions: new Map(state.sessions).set(session.taskId, {
        ...session,
        pendingApproval: event,
        status: SessionStatus.WAITING_APPROVAL
      })
    })
    captureAnalyticsEvent('agent_approval_requested', {
      task_id: session.taskId,
      agent_id: session.agentId,
      session_id: event.sessionId,
      action: event.action,
      has_description: Boolean(event.description)
    })
  })

  // ── Return store ──

  return {
    agents: [],
    isLoading: false,
    error: null,
    sessions: new Map(),

    fetchAgents: async () => {
      set({ isLoading: true, error: null })
      try {
        const agents = await agentApi.getAll()
        set({ agents, isLoading: false })
      } catch (err) {
        set({ error: String(err), isLoading: false })
      }
    },

    createAgent: async (data) => {
      try {
        const agent = await agentApi.create(data)
        set((state) => ({ agents: [...state.agents, agent] }))
        captureAnalyticsEvent('agent_created', {
          agent_id: agent.id,
          coding_agent: agent.config?.coding_agent,
          model: agent.config?.model,
          is_default: agent.is_default
        })
        return agent
      } catch (err) {
        set({ error: String(err) })
        return null
      }
    },

    updateAgent: async (id, data) => {
      try {
        const updated = await agentApi.update(id, data)
        if (updated) {
          set((state) => ({ agents: state.agents.map((a) => (a.id === id ? updated : a)) }))
          captureAnalyticsEvent('agent_updated', {
            agent_id: updated.id,
            coding_agent: updated.config?.coding_agent,
            model: updated.config?.model,
            is_default: updated.is_default,
            changed_fields: Object.keys(data).sort()
          })
        }
        return updated || null
      } catch (err) {
        set({ error: String(err) })
        return null
      }
    },

    deleteAgent: async (id) => {
      try {
        const success = await agentApi.delete(id)
        if (success) {
          set((state) => ({ agents: state.agents.filter((a) => a.id !== id) }))
          captureAnalyticsEvent('agent_deleted', { agent_id: id })
        }
        return success
      } catch (err) {
        set({ error: String(err) })
        return false
      }
    },

    hydrateTranscript: (taskId) => hydrateTranscript(taskId),

    bindTranscript: (taskId) => {
      const previousCount = projectionBindings.get(taskId) ?? 0
      projectionBindings.set(taskId, previousCount + 1)
      if (previousCount === 0) {
        const recent = recentProjections.get(taskId)
        if (recent) {
          // Switching back: show the last known transcript at once, then fetch
          // only the parts that changed since its rev (background output).
          recentProjections.delete(taskId)
          projections.set(taskId, recent)
          commitMessages(taskId)
          void reconcileDelta(taskId)
        } else {
          void hydrateTranscript(taskId, true)
        }
      }

      let released = false
      return () => {
        if (released) return
        released = true

        const nextCount = (projectionBindings.get(taskId) ?? 1) - 1
        if (nextCount > 0) {
          projectionBindings.set(taskId, nextCount)
          return
        }

        projectionBindings.delete(taskId)
        rememberReleasedProjection(taskId)
        set((state) => {
          const session = state.sessions.get(taskId)
          if (!session || session.messages.length === 0) return state
          return {
            sessions: new Map(state.sessions).set(taskId, {
              ...session,
              messages: []
            })
          }
        })
      }
    },

    initSession: (taskId, sessionId, agentId) => {
      set((state) => {
        const existing = state.sessions.get(taskId)
        return {
          sessions: new Map(state.sessions).set(taskId, {
            sessionId,
            agentId,
            taskId,
            status: existing?.status || SessionStatus.WORKING,
            systemStatus: existing?.systemStatus,
            pendingSend: existing?.pendingSend,
            // Messages are always the projection of the durable transcript.
            messages: existing?.messages || deriveMessages(getProjection(taskId)),
            pendingApproval: null
          })
        }
      })
    },

    beginSend: (taskId) => {
      set((state) => {
        const s = state.sessions.get(taskId)
        if (!s) return state
        return { sessions: new Map(state.sessions).set(taskId, { ...s, pendingSend: true }) }
      })
      // Safety net: never leave the composer stuck if no status ever arrives.
      setTimeout(() => clearPendingSend(taskId), 240_000)
    },

    endSend: (taskId) => clearPendingSend(taskId),

    endSession: (taskId) => {
      set((state) => {
        const session = state.sessions.get(taskId)
        if (!session) return state
        return {
          sessions: new Map(state.sessions).set(taskId, {
            ...session,
            sessionId: null,
            status: SessionStatus.IDLE,
            pendingApproval: null
          })
        }
      })
    },

    removeSession: (taskId) => {
      resetProjection(taskId)
      set((state) => {
        const next = new Map(state.sessions)
        next.delete(taskId)
        return { sessions: next }
      })
    },

    // Retained for API compatibility. In the projection model there is no client
    // dedup state to clear and the message list is never rebuilt from replays,
    // so this is a no-op (the durable projection remains the source of truth).
    clearMessageDedup: () => {},

    stopAndRemoveSessionForTask: async (taskId) => {
      const session = get().sessions.get(taskId)
      if (session?.sessionId) {
        try {
          await agentSessionApi.stop(session.sessionId)
          captureAnalyticsEvent('agent_session_stopped', {
            task_id: taskId,
            agent_id: session.agentId,
            session_id: session.sessionId,
            source: 'task_cleanup'
          })
        } catch (err) {
          console.error('Failed to stop session:', err)
        }
      }
      get().removeSession(taskId)
    },

    getSession: (taskId) => get().sessions.get(taskId)
  }
})
