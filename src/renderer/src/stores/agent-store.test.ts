import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Mock } from 'vitest'
import { captureAnalyticsEvent } from '@/lib/analytics'
import { useAgentStore, SessionStatus, __clearProjectionsForTest } from './agent-store'
import type { Agent, CreateAgentDTO, UpdateAgentDTO } from '@/types'
import type { AgentStatusEvent, TranscriptPartRecord, TranscriptChangedEvent, TranscriptSync } from '@/types/electron'
import { FakeTranscriptServer } from '@shared/transcript-stream.testing'

vi.mock('@/lib/analytics', () => ({
  captureAnalyticsEvent: vi.fn()
}))

const mockElectronAPI = window.electronAPI

// Capture the store's IPC subscriptions registered once at module init.
function firstCb<T>(fn: unknown): T | null {
  const calls = (fn as Mock).mock.calls
  return calls.length > 0 ? (calls[0][0] as T) : null
}
const transcriptCb = firstCb<(e: TranscriptChangedEvent) => void>(mockElectronAPI.onTranscriptChanged)
const statusCallback = firstCb<(e: AgentStatusEvent) => void>(mockElectronAPI.onAgentStatus)

const getSyncMock = mockElectronAPI.agentSession.getTranscriptSync as unknown as Mock
const EPOCH = 'test-epoch'
// Stream position per task, as the main process would number events.
const streamSeq = new Map<string, number>()

let partSeq = 0
function part(overrides: Partial<TranscriptPartRecord> & { partId: string }): TranscriptPartRecord {
  partSeq += 1
  return {
    taskId: 'task-1',
    partId: overrides.partId,
    seq: overrides.seq ?? partSeq,
    role: overrides.role ?? 'assistant',
    content: overrides.content ?? '',
    partType: overrides.partType ?? 'text',
    tool: overrides.tool,
    payload: overrides.payload,
    createdAt: overrides.createdAt ?? 1000 + partSeq,
    updatedAt: overrides.updatedAt ?? 1000 + partSeq,
    rev: overrides.rev ?? partSeq
  }
}

/** Push the next `transcript:changed` event for a task with whole parts. */
function fireDelta(taskId: string, parts: TranscriptPartRecord[], maxRev?: number): void {
  const seq = (streamSeq.get(taskId) ?? 0) + 1
  streamSeq.set(taskId, seq)
  transcriptCb!({
    taskId, epoch: EPOCH, seq,
    maxRev: maxRev ?? Math.max(0, ...parts.map((p) => p.rev)),
    ops: parts.map((p) => ({ op: 'put' as const, part: p }))
  })
}

function syncResult(taskId: string, parts: TranscriptPartRecord[], full = true): TranscriptSync {
  return { taskId, epoch: EPOCH, seq: streamSeq.get(taskId) ?? 0, maxRev: Math.max(0, ...parts.map((p) => p.rev)), full, parts }
}

/** Answer every whole-transcript resync with `parts` (catch-ups get nothing new). */
function mockSnapshot(parts: TranscriptPartRecord[]): void {
  getSyncMock.mockImplementation(async (taskId: string, sinceRev?: number) =>
    typeof sinceRev === 'number' ? syncResult(taskId, [], false) : syncResult(taskId, parts))
}

/** Answer the next resync only. */
function mockSnapshotOnce(parts: TranscriptPartRecord[], full = true): void {
  getSyncMock.mockImplementationOnce(async (taskId: string) => syncResult(taskId, parts, full))
}

const fullSyncCalls = (): string[] => getSyncMock.mock.calls.filter((call) => typeof call[1] !== 'number').map((call) => call[0] as string)

/** Start a session view that follows the stream from an (empty) snapshot. */
async function follow(taskId: string): Promise<void> {
  useAgentStore.getState().initSession(taskId, 'sess-1', 'agent-1')
  await useAgentStore.getState().hydrateTranscript(taskId)
}

beforeEach(() => {
  useAgentStore.setState({ agents: [], isLoading: false, error: null, sessions: new Map() })
  __clearProjectionsForTest()
  vi.clearAllMocks()
  streamSeq.clear()
  mockSnapshot([])
  partSeq = 0
})

describe('useAgentStore', () => {
  describe('Agent CRUD', () => {
    it('fetchAgents sets agents', async () => {
      const agents = [{ id: 'a1', name: 'Agent 1' }] as unknown as Agent[]
      ;(mockElectronAPI.agents.getAll as unknown as Mock).mockResolvedValue(agents)
      await useAgentStore.getState().fetchAgents()
      expect(useAgentStore.getState().agents).toEqual(agents)
    })

    it('createAgent appends to list', async () => {
      const agent = { id: 'a1', name: 'New' } as unknown as Agent
      ;(mockElectronAPI.agents.create as unknown as Mock).mockResolvedValue(agent)
      await useAgentStore.getState().createAgent({} as CreateAgentDTO)
      expect(useAgentStore.getState().agents).toContainEqual(agent)
    })

    it('updateAgent replaces agent in list', async () => {
      useAgentStore.setState({ agents: [{ id: 'a1', name: 'Old' } as unknown as Agent] })
      const updated = { id: 'a1', name: 'New' } as unknown as Agent
      ;(mockElectronAPI.agents.update as unknown as Mock).mockResolvedValue(updated)
      await useAgentStore.getState().updateAgent('a1', {} as UpdateAgentDTO)
      expect(useAgentStore.getState().agents[0].name).toBe('New')
    })

    it('deleteAgent removes from list', async () => {
      useAgentStore.setState({ agents: [{ id: 'a1', name: 'X' } as unknown as Agent] })
      ;(mockElectronAPI.agents.delete as unknown as Mock).mockResolvedValue(true)
      await useAgentStore.getState().deleteAgent('a1')
      expect(useAgentStore.getState().agents).toHaveLength(0)
    })
  })

  describe('Session lifecycle', () => {
    it('initSession creates a new session', () => {
      useAgentStore.getState().initSession('task-1', 'sess-1', 'agent-1')
      const s = useAgentStore.getState().sessions.get('task-1')
      expect(s?.sessionId).toBe('sess-1')
      expect(s?.agentId).toBe('agent-1')
    })

    it('endSession sets idle and clears sessionId', () => {
      useAgentStore.getState().initSession('task-1', 'sess-1', 'agent-1')
      useAgentStore.getState().endSession('task-1')
      const s = useAgentStore.getState().sessions.get('task-1')
      expect(s?.sessionId).toBeNull()
      expect(s?.status).toBe(SessionStatus.IDLE)
    })

    it('removeSession deletes session entirely', () => {
      useAgentStore.getState().initSession('task-1', 'sess-1', 'agent-1')
      useAgentStore.getState().removeSession('task-1')
      expect(useAgentStore.getState().sessions.has('task-1')).toBe(false)
    })

    it('stopAndRemoveSessionForTask stops and removes', async () => {
      useAgentStore.getState().initSession('task-1', 'sess-1', 'agent-1')
      ;(mockElectronAPI.agentSession.stop as unknown as Mock).mockResolvedValue({ success: true })
      await useAgentStore.getState().stopAndRemoveSessionForTask('task-1')
      expect(useAgentStore.getState().sessions.has('task-1')).toBe(false)
    })

    it('stopAndRemoveSessionForTask handles missing session gracefully', async () => {
      await expect(useAgentStore.getState().stopAndRemoveSessionForTask('nope')).resolves.toBeUndefined()
    })
  })

  describe('getSession', () => {
    it('returns session for existing task', () => {
      useAgentStore.getState().initSession('task-1', 'sess-1', 'agent-1')
      expect(useAgentStore.getState().getSession('task-1')?.sessionId).toBe('sess-1')
    })
    it('returns undefined for non-existent task', () => {
      expect(useAgentStore.getState().getSession('nope')).toBeUndefined()
    })
  })

  describe('Transcript projection (transcript:changed deltas)', () => {
    it('keeps sorted order for out-of-order and moved parts (incremental cache)', async () => {
      await follow('task-1')
      fireDelta('task-1', [
        part({ partId: 'a', createdAt: 100 }),
        part({ partId: 'c', createdAt: 300 })
      ])
      // Append fast path
      fireDelta('task-1', [part({ partId: 'd', createdAt: 400 })])
      // New part older than the tail must be inserted, not appended
      fireDelta('task-1', [part({ partId: 'b', createdAt: 200 })])
      const ids = () => useAgentStore.getState().sessions.get('task-1')!.messages.map((m) => m.id)
      expect(ids()).toEqual(['a', 'b', 'c', 'd'])
      // An existing part whose createdAt changes moves to its new position
      fireDelta('task-1', [part({ partId: 'a', createdAt: 350 })])
      expect(ids()).toEqual(['b', 'c', 'a', 'd'])
      // Equal createdAt is ordered by seq
      fireDelta('task-1', [part({ partId: 'e', createdAt: 400, seq: 0 })])
      expect(ids()).toEqual(['b', 'c', 'a', 'e', 'd'])
    })

    it('preserves unchanged row identity and skips publishing a re-delivered part', async () => {
      await follow('task-1')
      const p1 = part({ partId: 'p1', content: 'one', createdAt: 100, rev: 1 })
      fireDelta('task-1', [p1, part({ partId: 'p2', content: 'two', createdAt: 200, rev: 2 })])
      const before = useAgentStore.getState().sessions.get('task-1')!.messages
      fireDelta('task-1', [part({ partId: 'p2', content: 'two!', createdAt: 200, rev: 3 })])
      const after = useAgentStore.getState().sessions.get('task-1')!.messages
      expect(after).not.toBe(before)
      expect(after[0]).toBe(before[0])
      expect(after[1].content).toBe('two!')
      expect(before[1].content).toBe('two') // published arrays are never mutated

      const sessions = useAgentStore.getState().sessions
      fireDelta('task-1', [{ ...p1 }])
      expect(useAgentStore.getState().sessions).toBe(sessions)
    })

    it('renders parts from a delta, sorted by createdAt', async () => {
      await follow('task-1')
      fireDelta('task-1', [
        part({ partId: 'p1', role: 'user', content: 'hello', createdAt: 100 }),
        part({ partId: 'p2', role: 'assistant', content: 'hi', createdAt: 200 })
      ])
      const msgs = useAgentStore.getState().sessions.get('task-1')!.messages
      expect(msgs.map((m) => m.id)).toEqual(['p1', 'p2'])
      expect(msgs.map((m) => m.content)).toEqual(['hello', 'hi'])
    })

    it('is idempotent — the same delta applied twice does not duplicate', async () => {
      await follow('task-1')
      const d = [part({ partId: 'p1', content: 'x', createdAt: 100 })]
      fireDelta('task-1', d)
      fireDelta('task-1', d)
      expect(useAgentStore.getState().sessions.get('task-1')!.messages).toHaveLength(1)
    })

    it('content update to an existing part replaces in place (no new row, same position)', async () => {
      await follow('task-1')
      fireDelta('task-1', [
        part({ partId: 'p1', content: 'partial', createdAt: 100, rev: 1 }),
        part({ partId: 'p2', content: 'after', createdAt: 200, rev: 2 })
      ])
      // streaming update: same partId, later rev, SAME createdAt (position stable)
      fireDelta('task-1', [part({ partId: 'p1', content: 'partial then complete', createdAt: 100, rev: 3 })])
      const msgs = useAgentStore.getState().sessions.get('task-1')!.messages
      expect(msgs.map((m) => m.id)).toEqual(['p1', 'p2'])
      expect(msgs[0].content).toBe('partial then complete')
    })

    it('two legitimately-identical messages under different ids both render (id-keyed, never content-collapsed)', async () => {
      await follow('task-1')
      fireDelta('task-1', [
        part({ partId: 'u1', role: 'user', content: 'run it again', createdAt: 100 }),
        part({ partId: 'u2', role: 'user', content: 'run it again', createdAt: 200 })
      ])
      expect(useAgentStore.getState().sessions.get('task-1')!.messages.filter((m) => m.content === 'run it again')).toHaveLength(2)
    })

    it('out-of-order deltas converge to chronological order', async () => {
      await follow('task-1')
      fireDelta('task-1', [part({ partId: 'p2', content: 'second', createdAt: 200 })])
      fireDelta('task-1', [part({ partId: 'p1', content: 'first', createdAt: 100 })])
      expect(useAgentStore.getState().sessions.get('task-1')!.messages.map((m) => m.id)).toEqual(['p1', 'p2'])
    })

    it('reconstructs tool + taskProgress from the part', async () => {
      await follow('task-1')
      fireDelta('task-1', [
        part({ partId: 't1', partType: 'tool', content: '', tool: { name: 'Bash', status: 'success' } as never }),
        part({ partId: 'tp1', partType: 'task_progress', content: '', payload: { taskProgress: { taskId: 'x', status: 'running', description: 'go' } } })
      ])
      const msgs = useAgentStore.getState().sessions.get('task-1')!.messages
      expect(msgs.find((m) => m.id === 't1')!.tool?.name).toBe('Bash')
      expect(msgs.find((m) => m.id === 'tp1')!.taskProgress?.status).toBe('running')
    })

    it('batches output analytics until the task goes idle', async () => {
      await follow('task-1')

      fireDelta('task-1', [
        part({ partId: 'p1', content: 'one', rev: 1 }),
        part({ partId: 't1', partType: 'tool', content: '', tool: { name: 'Bash', status: 'success' } as never, rev: 2 })
      ], 2)
      fireDelta('task-1', [
        part({ partId: 't2', partType: 'tool', content: '', tool: { name: 'Read', status: 'success' } as never, rev: 3 })
      ], 3)

      expect(captureAnalyticsEvent).not.toHaveBeenCalledWith('agent_output_batch_received', expect.anything())

      statusCallback!({ sessionId: 'sess-1', agentId: 'agent-1', taskId: 'task-1', status: SessionStatus.IDLE })

      expect(captureAnalyticsEvent).toHaveBeenCalledWith('agent_output_batch_received', {
        task_id: 'task-1',
        agent_id: 'agent-1',
        session_id: 'sess-1',
        message_count: 3,
        tool_names: ['Bash', 'Read']
      })
      expect(captureAnalyticsEvent).toHaveBeenCalledTimes(2)

      statusCallback!({ sessionId: 'sess-1', agentId: 'agent-1', taskId: 'task-1', status: SessionStatus.IDLE })
      expect(captureAnalyticsEvent).toHaveBeenCalledTimes(2)
    })
  })

  describe('transcript:changed delta stream (seq, appends, resync)', () => {
    let server: FakeTranscriptServer
    const content = (taskId: string): string[] => (useAgentStore.getState().sessions.get(taskId)?.messages ?? []).map((m) => m.content)
    const push = (taskId: string, writes: Parameters<FakeTranscriptServer['write']>[1]): TranscriptChangedEvent => {
      const event = server.write(taskId, writes) as TranscriptChangedEvent
      transcriptCb!(event)
      return event
    }
    const settle = async (): Promise<void> => {
      await vi.waitFor(() => expect(getSyncMock.mock.results.every((r) => r.type !== 'incomplete')).toBe(true))
      await new Promise((resolve) => setTimeout(resolve, 0))
    }

    beforeEach(() => {
      server = new FakeTranscriptServer(EPOCH)
      getSyncMock.mockImplementation(async (taskId: string, sinceRev?: number) => server.sync(taskId, sinceRev))
    })

    it('renders a streamed answer from appended text, keeping earlier rows', async () => {
      server.write('task-1', [{ partId: 'q', role: 'user', content: 'question' }])
      await follow('task-1')
      const first = push('task-1', [{ partId: 'a', content: 'Hel' }])
      expect(first.ops[0].op).toBe('put')
      const before = useAgentStore.getState().sessions.get('task-1')!.messages
      const next = push('task-1', [{ partId: 'a', content: 'Hello' }])
      expect(next.ops).toEqual([expect.objectContaining({ op: 'append', at: 3, text: 'lo' })])
      const after = useAgentStore.getState().sessions.get('task-1')!.messages
      expect(after.map((m) => m.content)).toEqual(['question', 'Hello'])
      expect(after[0]).toBe(before[0])
      expect(getSyncMock).toHaveBeenCalledTimes(1) // only the bind
    })

    it('drops a stale or duplicate event without publishing', async () => {
      await follow('task-1')
      const event = push('task-1', [{ partId: 'a', content: 'one' }])
      const sessions = useAgentStore.getState().sessions
      transcriptCb!(event)
      expect(useAgentStore.getState().sessions).toBe(sessions)
      expect(content('task-1')).toEqual(['one'])
    })

    it('gap -> catches up since its rev and keeps following', async () => {
      await follow('task-1')
      push('task-1', [{ partId: 'a', content: 'A' }])
      getSyncMock.mockClear()
      server.write('task-1', [{ partId: 'a', content: 'AB' }]) // lost on the way
      push('task-1', [{ partId: 'a', content: 'ABC' }])
      expect(content('task-1')).toEqual(['A']) // not applied on top of a hole
      await settle()
      expect(getSyncMock).toHaveBeenCalledWith('task-1', expect.any(Number))
      expect(fullSyncCalls()).toEqual([])
      expect(content('task-1')).toEqual(['ABC'])
      push('task-1', [{ partId: 'a', content: 'ABCD' }])
      expect(content('task-1')).toEqual(['ABCD'])
    })

    it('out-of-order events converge to the latest content', async () => {
      await follow('task-1')
      push('task-1', [{ partId: 'a', content: '1' }])
      const e2 = server.write('task-1', [{ partId: 'a', content: '12' }]) as TranscriptChangedEvent
      const e3 = server.write('task-1', [{ partId: 'a', content: '123' }]) as TranscriptChangedEvent
      transcriptCb!(e3)
      transcriptCb!(e2)
      await settle()
      expect(content('task-1')).toEqual(['123'])
    })

    it('a patch of an earlier part replaces it in place', async () => {
      await follow('task-1')
      push('task-1', [{ partId: 'a', content: 'first draft' }, { partId: 'b', content: 'later' }])
      const patch = push('task-1', [{ partId: 'a', content: 'final' }])
      expect(patch.ops[0].op).toBe('put')
      expect(content('task-1')).toEqual(['final', 'later'])
    })

    it('a new sender epoch (app or session restart) reloads the whole transcript', async () => {
      await follow('task-1')
      push('task-1', [{ partId: 'a', content: 'before' }])
      getSyncMock.mockClear()
      server.restart('epoch-2')
      push('task-1', [{ partId: 'a', content: 'before after' }])
      await settle()
      expect(fullSyncCalls()).toEqual(['task-1'])
      expect(content('task-1')).toEqual(['before after'])
      push('task-1', [{ partId: 'a', content: 'before after!' }])
      expect(content('task-1')).toEqual(['before after!'])
    })

    it('task switch: ignores background deltas, then catches up when switching back', async () => {
      server.write('task-1', [{ partId: 'a', content: 'one' }])
      const release = useAgentStore.getState().bindTranscript('task-1')
      await settle()
      expect(content('task-1')).toEqual(['one'])
      release()
      getSyncMock.mockClear()

      push('task-1', [{ partId: 'a', content: 'one two' }]) // while another task is shown
      push('task-1', [{ partId: 'b', content: 'three' }])
      expect(getSyncMock).not.toHaveBeenCalled()

      const releaseAgain = useAgentStore.getState().bindTranscript('task-1')
      await settle()
      expect(fullSyncCalls()).toEqual([])
      expect(content('task-1')).toEqual(['one two', 'three'])
      push('task-1', [{ partId: 'b', content: 'three four' }])
      expect(content('task-1')).toEqual(['one two', 'three four'])
      releaseAgain()
    })

    it('an append that does not fit local content triggers a full resync', async () => {
      await follow('task-1')
      push('task-1', [{ partId: 'a', content: 'abc' }])
      getSyncMock.mockClear()
      // Corrupt the local copy behind the stream's back.
      const event = server.write('task-1', [{ partId: 'a', content: 'abcd' }]) as TranscriptChangedEvent
      const tampered = { ...event, ops: [{ ...event.ops[0], at: 99 }] } as TranscriptChangedEvent
      transcriptCb!(tampered)
      await settle()
      expect(fullSyncCalls()).toEqual(['task-1'])
      expect(content('task-1')).toEqual(['abcd'])
    })
  })

  describe('hydrateTranscript (snapshot bind)', () => {
    it('loads the full snapshot into messages', async () => {
      mockSnapshot([
        part({ partId: 'p1', role: 'user', content: 'q', createdAt: 100 }),
        part({ partId: 'p2', role: 'assistant', content: 'a', createdAt: 200 })
      ])
      await useAgentStore.getState().hydrateTranscript('task-1')
      const msgs = useAgentStore.getState().sessions.get('task-1')!.messages
      expect(msgs.map((m) => m.id)).toEqual(['p1', 'p2'])
    })

    it('empty snapshot leaves no session', async () => {
      mockSnapshot([])
      await useAgentStore.getState().hydrateTranscript('task-x')
      expect(useAgentStore.getState().sessions.has('task-x')).toBe(false)
    })

    it('a delta after hydrate appends, keeping earlier messages', async () => {
      mockSnapshot([part({ partId: 'p1', content: 'one', createdAt: 100, rev: 1 })])
      await useAgentStore.getState().hydrateTranscript('task-1')
      fireDelta('task-1', [part({ partId: 'p2', content: 'two', createdAt: 200, rev: 2 })])
      expect(useAgentStore.getState().sessions.get('task-1')!.messages.map((m) => m.id)).toEqual(['p1', 'p2'])
    })

    it('releases an unmounted transcript and ignores background deltas until rebound', async () => {
      mockSnapshot([part({ partId: 'p1', content: 'large history', rev: 1 })])
      const release = useAgentStore.getState().bindTranscript('task-1')
      await vi.waitFor(() => {
        expect(useAgentStore.getState().sessions.get('task-1')?.messages).toHaveLength(1)
      })

      release()
      expect(useAgentStore.getState().sessions.get('task-1')?.messages).toEqual([])

      fireDelta('task-1', [part({ partId: 'p2', content: 'background output', rev: 2 })])
      expect(useAgentStore.getState().sessions.get('task-1')?.messages).toEqual([])
    })

    it('keeps the projection until the final mounted consumer releases it', async () => {
      mockSnapshot([part({ partId: 'p1', content: 'shared history' })])
      const releaseFirst = useAgentStore.getState().bindTranscript('task-1')
      const releaseSecond = useAgentStore.getState().bindTranscript('task-1')
      await vi.waitFor(() => {
        expect(useAgentStore.getState().sessions.get('task-1')?.messages).toHaveLength(1)
      })

      releaseFirst()
      expect(useAgentStore.getState().sessions.get('task-1')?.messages).toHaveLength(1)
      releaseSecond()
      expect(useAgentStore.getState().sessions.get('task-1')?.messages).toEqual([])
    })

    it('catches a released transcript up on background output when it mounts again', async () => {
      mockSnapshotOnce([part({ partId: 'p1', content: 'first view', rev: 1 })])
      const release = useAgentStore.getState().bindTranscript('task-1')
      await vi.waitFor(() => {
        expect(useAgentStore.getState().sessions.get('task-1')?.messages).toHaveLength(1)
      })
      release()

      // Output produced while the view was unmounted is only in the durable projection.
      mockSnapshotOnce([part({ partId: 'p2', content: 'background output', rev: 2 })], false)
      const releaseAgain = useAgentStore.getState().bindTranscript('task-1')
      await vi.waitFor(() => {
        expect(useAgentStore.getState().sessions.get('task-1')?.messages.map((message) => message.id)).toEqual([
          'p1',
          'p2'
        ])
      })
      releaseAgain()
    })

    it('switching back to a recently viewed task renders without re-downloading its snapshot', async () => {
      mockSnapshotOnce([part({ partId: 'p1', content: 'task one', rev: 1 })])
      const releaseFirst = useAgentStore.getState().bindTranscript('task-1')
      await vi.waitFor(() => {
        expect(useAgentStore.getState().sessions.get('task-1')?.messages).toHaveLength(1)
      })
      releaseFirst()

      getSyncMock.mockClear()
      mockSnapshotOnce([part({ partId: 'other', content: 'task two', rev: 2 })])
      const releaseOther = useAgentStore.getState().bindTranscript('task-2')
      await vi.waitFor(() => {
        expect(useAgentStore.getState().sessions.get('task-2')?.messages).toHaveLength(1)
      })
      releaseOther()

      getSyncMock.mockClear()
      const releaseBack = useAgentStore.getState().bindTranscript('task-1')
      // Rendered synchronously from the retained projection, before any IPC resolves.
      expect(useAgentStore.getState().sessions.get('task-1')?.messages.map((m) => m.id)).toEqual(['p1'])
      // Only a catch-up since its rev, never the whole transcript again.
      expect(fullSyncCalls()).toEqual([])
      expect(getSyncMock).toHaveBeenCalledWith('task-1', 1)
      releaseBack()
    })

    it('does not retain more than the most recent transcripts after release', async () => {
      for (const taskId of ['t-a', 't-b', 't-c', 't-d']) {
        mockSnapshotOnce([part({ partId: `${taskId}-p`, content: taskId, rev: 1 })])
        const release = useAgentStore.getState().bindTranscript(taskId)
        await vi.waitFor(() => {
          expect(useAgentStore.getState().sessions.get(taskId)?.messages).toHaveLength(1)
        })
        release()
      }

      // Oldest released transcript (t-a) was evicted, so it must be re-downloaded.
      getSyncMock.mockClear()
      mockSnapshotOnce([part({ partId: 't-a-p', content: 't-a', rev: 1 })])
      const releaseA = useAgentStore.getState().bindTranscript('t-a')
      expect(fullSyncCalls()).toEqual(['t-a'])
      await vi.waitFor(() => {
        expect(useAgentStore.getState().sessions.get('t-a')?.messages).toHaveLength(1)
      })
      releaseA()
    })
  })

  describe('Session status via onAgentStatus (state only, not messages)', () => {
    it('detaches completed triage even off screen and ignores late completion for older sessions', () => {
      const store = useAgentStore.getState()
      store.initSession('task-1', 'temporary-id', 'default')
      const done = { taskId: 'task-1', sessionId: 'triage', agentId: 'default', status: SessionStatus.IDLE, completedTriageId: 'temporary-id' }
      statusCallback!(done)
      expect(useAgentStore.getState().sessions.get('task-1')?.sessionId).toBeNull()
      store.initSession('task-1', 'work', 'assigned')
      statusCallback!({ ...done, sessionId: 'work', status: SessionStatus.WORKING, completedTriageId: undefined })
      statusCallback!(done)
      expect(useAgentStore.getState().sessions.get('task-1')).toMatchObject({ sessionId: 'work', status: SessionStatus.WORKING })
    })

    it('updates status and sessionId (re-key)', () => {
      useAgentStore.getState().initSession('task-1', 'temp', 'agent-1')
      statusCallback!({ sessionId: 'temp', agentId: 'agent-1', taskId: 'task-1', status: SessionStatus.WORKING })
      statusCallback!({ sessionId: 'real', agentId: 'agent-1', taskId: 'task-1', status: SessionStatus.WORKING } as AgentStatusEvent)
      // re-key: status arrives with a new sessionId but same taskId
      const s = useAgentStore.getState().sessions.get('task-1')!
      expect(s.status).toBe(SessionStatus.WORKING)
    })

    it('auto-creates a session for a remote working status', () => {
      statusCallback!({ sessionId: 'sess-r', agentId: 'agent-1', taskId: 'task-remote', status: SessionStatus.WORKING })
      expect(useAgentStore.getState().sessions.get('task-remote')?.sessionId).toBe('sess-r')
    })

    it('does NOT create a phantom session for a remote idle status', () => {
      statusCallback!({ sessionId: 'sess-r', agentId: 'agent-1', taskId: 'task-idle', status: SessionStatus.IDLE })
      // idle for an unknown task triggers a bind (snapshot empty) but no phantom session
      expect(useAgentStore.getState().sessions.has('task-idle')).toBe(false)
    })

    it('clears pendingApproval on idle', () => {
      useAgentStore.getState().initSession('task-1', 'sess-1', 'agent-1')
      useAgentStore.setState((st) => ({
        sessions: new Map(st.sessions).set('task-1', { ...st.sessions.get('task-1')!, pendingApproval: { sessionId: 'sess-1', action: 'x', description: 'y' } })
      }))
      statusCallback!({ sessionId: 'sess-1', agentId: 'agent-1', taskId: 'task-1', status: SessionStatus.IDLE })
      expect(useAgentStore.getState().sessions.get('task-1')!.pendingApproval).toBeNull()
    })

    it('keeps the sessions Map when a push repeats the current state', () => {
      useAgentStore.getState().initSession('task-1', 'sess-1', 'agent-1')
      statusCallback!({ sessionId: 'sess-1', agentId: 'agent-1', taskId: 'task-1', status: SessionStatus.WORKING })
      const sessions = useAgentStore.getState().sessions
      statusCallback!({ sessionId: 'sess-1', agentId: 'agent-1', taskId: 'task-1', status: SessionStatus.WORKING })
      expect(useAgentStore.getState().sessions).toBe(sessions)
      statusCallback!({ sessionId: 'sess-1', agentId: 'agent-1', taskId: 'task-1', status: SessionStatus.IDLE })
      expect(useAgentStore.getState().sessions).not.toBe(sessions)
      expect(useAgentStore.getState().sessions.get('task-1')!.status).toBe(SessionStatus.IDLE)
    })
  })

  describe('pendingSend (starting indicator during resume)', () => {
    beforeEach(() => {
      useAgentStore.getState().initSession('task-1', 'sess-1', 'agent-1')
      useAgentStore.getState().endSession('task-1') // back to idle, keeps the session
    })

    it('shows resume progress beyond the old timeout and clears it on completion', () => {
      vi.useFakeTimers()
      try {
        useAgentStore.getState().beginSend('task-1')
        statusCallback!({ sessionId: 'sess-1', agentId: 'agent-1', taskId: 'task-1', status: SessionStatus.IDLE, pendingSend: true, systemStatus: 'Still resuming the saved session…' })
        vi.advanceTimersByTime(150_000)
        expect(useAgentStore.getState().sessions.get('task-1')).toMatchObject({ pendingSend: true, systemStatus: 'Still resuming the saved session…' })
        useAgentStore.getState().initSession('task-1', 'sess-1', 'agent-1')
        expect(useAgentStore.getState().sessions.get('task-1')!.systemStatus).toBe('Still resuming the saved session…')
        statusCallback!({ sessionId: 'sess-1', agentId: 'agent-1', taskId: 'task-1', status: SessionStatus.IDLE, pendingSend: false, systemStatus: null })
        expect(useAgentStore.getState().sessions.get('task-1')).toMatchObject({ pendingSend: false, systemStatus: null })
      } finally { vi.useRealTimers() }
    })

    it('shows pending progress before a renderer mapping exists', () => {
      useAgentStore.getState().removeSession('task-1')
      statusCallback!({ sessionId: '', agentId: 'agent-1', taskId: 'task-1', status: SessionStatus.IDLE, pendingSend: true, systemStatus: 'Still creating the session…' })
      expect(useAgentStore.getState().sessions.get('task-1')).toMatchObject({ sessionId: null, pendingSend: true, systemStatus: 'Still creating the session…' })
    })

    it('beginSend sets pendingSend', () => {
      useAgentStore.getState().beginSend('task-1')
      expect(useAgentStore.getState().sessions.get('task-1')!.pendingSend).toBe(true)
    })

    it('an interim IDLE status during resume does NOT clear pendingSend', () => {
      useAgentStore.getState().beginSend('task-1')
      statusCallback!({ sessionId: 'sess-1', agentId: 'agent-1', taskId: 'task-1', status: SessionStatus.IDLE })
      expect(useAgentStore.getState().sessions.get('task-1')!.pendingSend).toBe(true)
    })

    it('a WORKING status clears pendingSend (turn confirmed)', () => {
      useAgentStore.getState().beginSend('task-1')
      statusCallback!({ sessionId: 'sess-1', agentId: 'agent-1', taskId: 'task-1', status: SessionStatus.WORKING })
      expect(useAgentStore.getState().sessions.get('task-1')!.pendingSend).toBe(false)
    })

    it('endSend clears pendingSend (e.g. send failed)', () => {
      useAgentStore.getState().beginSend('task-1')
      useAgentStore.getState().endSend('task-1')
      expect(useAgentStore.getState().sessions.get('task-1')!.pendingSend).toBe(false)
    })
  })

  describe('scenario: send-after-restart never loses history (the regression)', () => {
    it('binds a long history on restart, then a send delta appends without dropping anything', async () => {
      // Restart: bind a large existing transcript from the projection snapshot.
      const history = Array.from({ length: 200 }, (_, i) =>
        part({ partId: `h${i}`, role: i % 2 ? 'assistant' : 'user', content: `m${i}`, createdAt: 1000 + i, rev: i + 1 })
      )
      mockSnapshot(history)
      await useAgentStore.getState().hydrateTranscript('task-1')
      expect(useAgentStore.getState().sessions.get('task-1')!.messages).toHaveLength(200)

      // Send: user echo + assistant reply arrive as a delta (higher createdAt/rev).
      fireDelta('task-1', [
        part({ partId: 'u-new', role: 'user', content: 'new message', createdAt: 2000, rev: 300 }),
        part({ partId: 'a-new', role: 'assistant', content: 'reply', createdAt: 2001, rev: 301 })
      ])

      const msgs = useAgentStore.getState().sessions.get('task-1')!.messages
      expect(msgs).toHaveLength(202) // full history + 2, nothing lost or collapsed
      expect(msgs[0].id).toBe('h0')
      expect(msgs[msgs.length - 1].id).toBe('a-new')
      expect(msgs[msgs.length - 2].id).toBe('u-new')
    })
  })

  describe('clearMessageDedup (no-op in projection model)', () => {
    it('does not throw and does not wipe the projection', async () => {
      await follow('task-1')
      fireDelta('task-1', [part({ partId: 'p1', content: 'x' })])
      useAgentStore.getState().clearMessageDedup('task-1')
      expect(useAgentStore.getState().sessions.get('task-1')!.messages).toHaveLength(1)
    })
  })
})
