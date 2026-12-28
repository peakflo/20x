import { memo, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { Markdown } from '@/components/ui/Markdown'
import { InlineHtmlRender } from '@/components/artifacts/InlineHtmlRender'
import { findMessageArtifact } from '@/components/artifacts/find-message-artifact'
import { ArtifactType, type Artifact } from '@shared/artifacts'
import { mobileArtifactApi } from '../lib/artifact-api'
import { cn } from '../lib/utils'
import type { AgentMessage } from '../stores/agent-store'
import { findChatScadArtifact } from '@shared/scad-chat'
import { isSystemGeneratedMessage } from '@shared/system-authority'
import { InlineScadPreview } from '@/components/artifacts/viewers/InlineScadPreview'
import { api } from '../api/client'
import {
  blockSummary,
  failureSummary,
  notePlainText,
  unrecoveredFailure,
  type ActivityBlock as ActivityBlockModel
} from '@shared/transcript-activity'

const EMPTY_ARTIFACTS: Artifact[] = []

function openExternalLink(href: string): boolean {
  if (!/^https?:\/\//i.test(href)) return false
  window.open(href, '_blank', 'noopener,noreferrer')
  return true
}

function HighlightedText({ text, query }: { text: string; query?: string }) {
  const normalizedQuery = query?.trim()
  if (!normalizedQuery) return <>{text}</>

  const lowerText = text.toLowerCase()
  const lowerQuery = normalizedQuery.toLowerCase()
  const parts: ReactNode[] = []
  let cursor = 0
  let matchIndex = lowerText.indexOf(lowerQuery)

  while (matchIndex !== -1) {
    if (matchIndex > cursor) parts.push(text.slice(cursor, matchIndex))
    const match = text.slice(matchIndex, matchIndex + normalizedQuery.length)
    parts.push(
      <mark key={`${matchIndex}-${match}`} className="rounded-sm bg-yellow-300/80 px-0.5 text-black">
        {match}
      </mark>
    )
    cursor = matchIndex + normalizedQuery.length
    matchIndex = lowerText.indexOf(lowerQuery, cursor)
  }

  if (cursor < text.length) parts.push(text.slice(cursor))
  return <>{parts}</>
}

function QuestionMessage({ message, onAnswer, canAnswer, searchQuery }: { message: AgentMessage; onAnswer?: (answer: string) => void; canAnswer: boolean; searchQuery?: string }) {
  const questions = message.tool?.questions || []
  const [answers, setAnswers] = useState<Record<number, string>>({})
  const [submitted, setSubmitted] = useState(false)
  const isLocked = submitted || !canAnswer

  const allAnswered = questions.every((_, qi) => answers[qi]?.trim())

  const handleSubmit = () => {
    if (!allAnswered || isLocked) return
    setSubmitted(true)
    if (questions.length === 1) {
      onAnswer?.(answers[0])
    } else {
      const formatted = questions.map((q, qi) => `${q.header || q.question}: ${answers[qi]}`).join('\n')
      onAnswer?.(formatted)
    }
  }

  return (
    <div className="rounded-md bg-card border border-primary/30 overflow-hidden">
      {questions.map((q, qi) => (
        <div key={qi} className="space-y-2">
          {q.header && (
            <div className="px-4 py-2 border-b border-border/30">
              <span className="text-[10px] text-primary font-medium uppercase tracking-wide"><HighlightedText text={q.header} query={searchQuery} /></span>
            </div>
          )}
          <div className="px-4 py-3">
            <p className="text-xs text-foreground"><HighlightedText text={q.question} query={searchQuery} /></p>
          </div>
          {q.options?.length > 0 && (
            <div className="px-4 pb-3 space-y-1.5">
              {q.options.map((opt, oi) => {
                const isSelected = answers[qi] === opt.label
                return (
                  <button
                    key={oi}
                    onClick={() => !isLocked && setAnswers(prev => ({ ...prev, [qi]: opt.label }))}
                    disabled={isLocked}
                    className={cn(
                      'w-full text-left rounded px-3 py-2 text-xs transition-colors border',
                      isSelected
                        ? 'bg-primary/20 border-primary/50 text-foreground'
                        : 'border-border/50 hover:bg-white/5 hover:border-border text-foreground/80',
                      isLocked && 'opacity-50 cursor-default'
                    )}
                  >
                    <div className="font-medium"><HighlightedText text={opt.label} query={searchQuery} /></div>
                    {opt.description && <div className="text-muted-foreground mt-0.5"><HighlightedText text={opt.description} query={searchQuery} /></div>}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      ))}
      {!isLocked && allAnswered && (
        <div className="px-4 py-2.5 border-t border-border/30">
          <button
            onClick={handleSubmit}
            className="w-full bg-primary text-primary-foreground text-xs font-medium py-2 rounded-md active:opacity-80"
          >
            Submit
          </button>
        </div>
      )}
    </div>
  )
}

function TodoList({ message, searchQuery }: { message: AgentMessage; searchQuery?: string }) {
  const todos = message.tool?.todos || []
  return (
    <div className="rounded-md bg-card border border-border/50 overflow-hidden">
      <div className="px-4 py-2.5 border-b border-border/30">
        <span className="text-[10px] text-muted-foreground font-medium uppercase tracking-wide">Tasks</span>
      </div>
      <div className="px-2 py-2 space-y-1">
        {todos.map((t) => (
          <div key={t.id} className="flex items-center gap-2 px-2 py-1.5 text-xs">
            {t.status === 'completed' && (
              <svg className="h-3.5 w-3.5 text-green-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><path d="m9 12 2 2 4-4" /></svg>
            )}
            {t.status === 'in_progress' && (
              <svg className="h-3.5 w-3.5 text-yellow-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></svg>
            )}
            {t.status === 'pending' && (
              <svg className="h-3.5 w-3.5 text-muted-foreground shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /></svg>
            )}
            <span className={cn(
              t.status === 'completed' && 'opacity-60 line-through text-muted-foreground',
              t.status !== 'completed' && 'text-foreground'
            )}>
              <HighlightedText text={t.content} query={searchQuery} />
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

function PlanReviewMessage({ message, searchQuery }: { message: AgentMessage; searchQuery?: string }) {
  const tool = message.tool
  const label = tool?.title || message.content || 'Plan mode'
  const rawOutput = tool?.output || ''
  // Filter out confirmation prompts — not useful content
  const details = /^(exit|enter) plan mode\??$/i.test(rawOutput.trim()) ? '' : rawOutput

  return (
    <div className="rounded-md bg-card border border-border/50 overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-2 font-mono text-xs">
        {/* FileText icon */}
        <svg className="h-3 w-3 text-muted-foreground shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>
        </svg>
        <span className="text-foreground"><HighlightedText text={label} query={searchQuery} /></span>
      </div>
      {details && (
        <div className="px-3 py-2 border-t border-border/30 max-h-[50vh] overflow-y-auto">
          <div className="break-words">
            <Markdown size="xs" highlightQuery={searchQuery}>{details}</Markdown>
          </div>
        </div>
      )}
    </div>
  )
}

function deriveToolSubtitle(tool?: AgentMessage['tool']): string {
  if (!tool) return ''

  const description = deriveToolDescription(tool)
  if (description) return description

  if (tool.title) {
    return isFilePathTool(tool.name) ? basenameFromPath(tool.title) : tool.title
  }

  if (tool.name === 'command' && typeof tool.input === 'string') {
    const firstLine = tool.input.split('\n').map((line) => line.trim()).find(Boolean)
    return firstLine ? firstLine.slice(0, 120) : ''
  }

  const input = parseToolInput(tool.input)
  const filePath = input?.file_path || input?.path || input?.filename
  if (isFilePathTool(tool.name) && typeof filePath === 'string') {
    return basenameFromPath(filePath)
  }

  return ''
}

function parseToolInput(input: unknown): Record<string, unknown> | null {
  if (!input) return null
  if (typeof input === 'object') return input as Record<string, unknown>
  if (typeof input !== 'string') return null

  try {
    const parsed = JSON.parse(input)
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

function basenameFromPath(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '')
  return normalized.split('/').filter(Boolean).pop() || value
}

function isFilePathTool(toolName: string): boolean {
  return ['read', 'edit', 'multiedit', 'write', 'notebookedit'].includes(toolName.toLowerCase())
}

function deriveToolDescription(tool: AgentMessage['tool']): string {
  if (!tool) return ''
  if (tool.description) return tool.description

  const input = parseToolInput(tool.input)
  const description = input?.description
  return typeof description === 'string' ? description : ''
}

function deriveToolCommand(tool: AgentMessage['tool']): string {
  if (!tool) return ''

  const input = parseToolInput(tool.input)
  const command = input?.command
  if (Array.isArray(command)) return command.map(String).join(' ')
  if (typeof command === 'string') return command

  if (tool.name.toLowerCase() === 'command' && typeof tool.input === 'string') {
    return tool.input
  }

  return ''
}

function sanitizeToolContent(content: unknown): string {
  if (content == null) return ''

  if (typeof content === 'object') {
    const obj = content as Record<string, unknown>
    if (obj.type === 'image' && obj.source) {
      const source = obj.source as Record<string, unknown>
      const dataLength = typeof source.data === 'string' ? source.data.length : 0
      return `[Image content: ${dataLength} characters of base64 data]`
    }

    const stringified = JSON.stringify(content, null, 2)
    return stringified.length > 1000 ? `[Object: ${stringified.substring(0, 1000)}...]` : stringified
  }

  const str = String(content)
  const maxDisplayLength = 5000
  if (str.length <= maxDisplayLength) return str

  const base64Chars = (str.match(/[A-Za-z0-9+/=]/g) || []).length
  if (base64Chars / str.length > 0.9) return `[Binary content: ${str.length} characters]`

  return str.substring(0, maxDisplayLength) + `\n\n... (${str.length - maxDisplayLength} more characters)`
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = seconds % 60
  return `${minutes}m ${remainingSeconds}s`
}

export function isCompactActivityMessage(message: AgentMessage): boolean {
  return (message.partType === 'tool' && !!message.tool?.name) || message.partType === 'reasoning'
}

function TaskProgressMessage({ message, searchQuery }: { message: AgentMessage; searchQuery?: string }) {
  const [expanded, setExpanded] = useState(false)
  const tp = message.taskProgress!
  const isRunning = tp.status === 'started' || tp.status === 'running'
  const isError = tp.status === 'failed'
  const isStopped = tp.status === 'stopped'

  return (
    <div className={cn(
      'rounded-md bg-card border overflow-hidden',
      isError && 'border-red-500/30',
      isStopped && 'border-yellow-500/30',
      isRunning && 'border-blue-500/30',
      !isError && !isStopped && !isRunning && 'border-border/50'
    )}>
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center gap-2 px-3 py-2 font-mono text-xs hover:bg-white/5 transition-colors"
      >
        {/* Terminal icon */}
        <svg className="h-3 w-3 text-blue-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="4 17 10 11 4 5" /><line x1="12" x2="20" y1="19" y2="19" />
        </svg>
        <span className="text-foreground font-medium truncate"><HighlightedText text={tp.description || 'Subagent task'} query={searchQuery} /></span>
        {tp.lastToolName && isRunning && (
          <span className="text-muted-foreground text-[10px] truncate">· <HighlightedText text={tp.lastToolName} query={searchQuery} /></span>
        )}
        <span className="ml-auto flex items-center gap-1.5 shrink-0">
          {tp.usage && (
            <span className="text-[10px] text-muted-foreground">
              {tp.usage.tool_uses} tools · {formatDuration(tp.usage.duration_ms)}
            </span>
          )}
          {isRunning && (
            <svg className="h-3 w-3 text-blue-400 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
            </svg>
          )}
          {isError && (
            <svg className="h-3 w-3 text-red-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>
            </svg>
          )}
          {isStopped && (
            <svg className="h-3 w-3 text-yellow-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10"/>
            </svg>
          )}
        </span>
        <span className={cn(
          'text-muted-foreground transition-transform text-[10px]',
          expanded && 'rotate-90'
        )}>▶</span>
      </button>
      {expanded && (
        <div className="border-t border-border/30 px-3 py-2 space-y-2">
          {tp.summary && (
            <div className="text-xs">
              <Markdown size="sm" highlightQuery={searchQuery}>{tp.summary}</Markdown>
            </div>
          )}
          {tp.usage && (
            <div className="flex items-center gap-3 text-[10px] text-muted-foreground font-mono">
              <span>{tp.usage.tool_uses} tool uses</span>
              <span>{tp.usage.total_tokens.toLocaleString()} tokens</span>
              <span>{formatDuration(tp.usage.duration_ms)}</span>
            </div>
          )}
          {!tp.summary && !tp.usage && (
            <div className="text-[11px] text-muted-foreground">No additional details available</div>
          )}
        </div>
      )}
    </div>
  )
}

// Memoized on message identity: an activity group re-renders on every new tool
// call, and without this each earlier row re-rendered too.
const ToolCallMessage = memo(function ToolCallMessage({ message, searchQuery }: { message: AgentMessage; searchQuery?: string }) {
  const [expanded, setExpanded] = useState(false)
  const tool = message.tool!
  const isRunning = !tool.status || tool.status === 'in_progress' || tool.status === 'running' || tool.status === 'pending'
  const isError = tool.status === 'error' || tool.status === 'failed'
  // Both derivations JSON.parse the (potentially large) tool input — memoize so
  // they only run when the tool payload actually changes, not on every render.
  const subtitle = useMemo(() => deriveToolSubtitle(tool), [tool])
  const command = useMemo(() => deriveToolCommand(tool), [tool])
  // Expanded payloads are sanitized once per payload, not on every re-render.
  const input = useMemo(() => (expanded && tool.input ? sanitizeToolContent(tool.input) : ''), [expanded, tool.input])
  const output = useMemo(() => (expanded && tool.output ? sanitizeToolContent(tool.output) : ''), [expanded, tool.output])

  return (
    <div className="group/tool w-full min-w-0 overflow-hidden">
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex h-6 w-full items-center gap-2 rounded-sm px-1 text-left font-mono text-xs text-muted-foreground active:text-foreground transition-colors"
      >
        <span className={cn(
          'text-muted-foreground transition-transform text-[10px]',
          expanded && 'rotate-90'
        )}>▶</span>
        {/* Wrench icon */}
        <svg className="h-3 w-3 text-muted-foreground shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
        </svg>
        <span className="text-foreground/80 font-medium shrink-0"><HighlightedText text={tool.name} query={searchQuery} /></span>
        {subtitle && <span className="min-w-0 flex-1 text-muted-foreground truncate"><HighlightedText text={subtitle} query={searchQuery} /></span>}
        {!subtitle && <span className="flex-1" />}
        <span className="w-20 shrink-0 text-right text-[10px] text-muted-foreground opacity-0 transition-opacity group-hover/tool:opacity-100">
          {message.timestamp.toLocaleTimeString()}
        </span>
        {isRunning && (
          <svg className="h-3 w-3 shrink-0 text-muted-foreground animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
          </svg>
        )}
        {isError && (
          <svg className="h-3 w-3 shrink-0 text-red-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>
          </svg>
        )}
      </button>
      {expanded && (
        <div className="ml-5 border-l border-border/40 pl-3 py-1.5 space-y-2 text-[11px] font-mono">
          {command && (
            <div>
              <div className="text-muted-foreground mb-0.5">Command</div>
              <pre className="overflow-x-auto max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-muted-foreground"><HighlightedText text={command} query={searchQuery} /></pre>
            </div>
          )}
          {input && (
            <div>
              <div className="text-muted-foreground mb-0.5">Input</div>
              <pre className="overflow-x-auto max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-muted-foreground"><HighlightedText text={input} query={searchQuery} /></pre>
            </div>
          )}
          {output && (
            <div>
              <div className="text-muted-foreground mb-0.5">Output</div>
              <pre className="overflow-x-auto max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-muted-foreground"><HighlightedText text={output} query={searchQuery} /></pre>
            </div>
          )}
          {tool.error && (
            <div>
              <div className="text-red-400 mb-0.5">Error</div>
              <pre className="text-red-300 whitespace-pre-wrap break-words"><HighlightedText text={tool.error} query={searchQuery} /></pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
})

const ReasoningMessage = memo(function ReasoningMessage({ message, searchQuery }: { message: AgentMessage; searchQuery?: string }) {
  const [expanded, setExpanded] = useState(false)
  const summary = message.content.split('\n').map((line) => line.trim()).find(Boolean) || 'Thinking'

  return (
    <div className="group/tool w-full min-w-0 overflow-hidden">
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex h-6 w-full items-center gap-2 rounded-sm px-1 text-left font-mono text-xs text-teal-700/90 dark:text-teal-300/80 active:text-teal-700 dark:active:text-teal-200 transition-colors"
      >
        <span className={cn(
          'text-teal-600/70 dark:text-teal-300/60 transition-transform text-[10px]',
          expanded && 'rotate-90'
        )}>▶</span>
        <span className="shrink-0 text-teal-700 dark:text-teal-300">Thinking</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground"><HighlightedText text={summary} query={searchQuery} /></span>
        <span className="w-20 shrink-0 text-right text-[10px] text-muted-foreground opacity-0 transition-opacity group-hover/tool:opacity-100">
          {message.timestamp.toLocaleTimeString()}
        </span>
      </button>
      {expanded && (
        <div className="ml-5 border-l border-teal-500/30 pl-3 py-1.5 text-foreground/75">
          <Markdown size="sm" highlightQuery={searchQuery}>{message.content}</Markdown>
        </div>
      )}
    </div>
  )
})

// Memoized with an element-wise comparator: the `messages` array is rebuilt
// (new identity) on every transcript delta, but the message objects themselves
// are stable per part (store projection cache), so untouched groups skip
// re-rendering entirely during streaming. Mobile renders the full list without
// virtualization, which makes this the difference between O(changed) and O(all)
// work per delta.
export const MessageActivityGroup = memo(
  function MessageActivityGroup({ messages, searchQuery, artifacts = EMPTY_ARTIFACTS, onOpenArtifact }: { messages: AgentMessage[]; searchQuery?: string; artifacts?: Artifact[]; onOpenArtifact?: (artifact: Artifact) => void }) {
    return (
      <>
        <div className="w-full border-l border-border/30 pl-2 py-0.5">
          {messages.map((message) => {
            if (message.partType === 'reasoning') {
              return <ReasoningMessage key={message.id} message={message} searchQuery={searchQuery} />
            }
            const artifact = findMessageArtifact(message, artifacts) || findChatScadArtifact(message, artifacts)
            const isScad = !!artifact?.path?.toLowerCase().endsWith('.scad')
            return (
              <div key={message.id}>
                <ToolCallMessage message={message} searchQuery={searchQuery} />
                {artifact && isScad && onOpenArtifact && <InlineScadPreview artifact={artifact} renderModel={api.artifacts.renderScad} onOpen={() => onOpenArtifact(artifact)} />}
              </div>
            )
          })}
        </div>
        {/* Inline HTML renders sit at message level, not indented under the
            tool-call column above — the page is the agent's visual reply,
            not a detail of the tool call that produced it. */}
        {messages.map((message) => {
          const artifact = findMessageArtifact(message, artifacts)
          if (!artifact || artifact.type !== ArtifactType.HTML || !artifact.inline) return null
          return (
            <InlineHtmlRender
              key={message.id}
              artifact={artifact}
              artifactApi={mobileArtifactApi}
              onLinkClick={openExternalLink}
            />
          )
        })}
      </>
    )
  },
  (prev, next) =>
    prev.searchQuery === next.searchQuery &&
    prev.artifacts === next.artifacts &&
    prev.onOpenArtifact === next.onOpenArtifact &&
    prev.messages.length === next.messages.length &&
    prev.messages.every((message, index) => message === next.messages[index])
)

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

function ActivityStep({ message, searchQuery }: { message: AgentMessage; searchQuery?: string }) {
  if (message.partType === 'reasoning') return <ReasoningMessage message={message} searchQuery={searchQuery} />
  if (message.tool?.todos && message.tool.todos.length > 0) return <TodoList message={message} searchQuery={searchQuery} />
  if (message.partType === 'task_progress' && message.taskProgress) return <TaskProgressMessage message={message} searchQuery={searchQuery} />
  if (message.tool?.name) return <ToolCallMessage message={message} searchQuery={searchQuery} />
  return null
}

interface ActivityBlockViewProps {
  block: ActivityBlockModel<AgentMessage>
  open: boolean
  onOpenChange: (blockId: string, open: boolean) => void
  running: boolean
  searchQuery?: string
  artifacts?: Artifact[]
  onOpenArtifact?: (artifact: Artifact) => void
}

/**
 * One agent turn's activity folded into a single line — mirrors the desktop
 * `ActivityBlock`. Grouping rules live in `@shared/transcript-activity`.
 * Files the agent made (SCAD previews, inline HTML) stay visible below the
 * header even while the block is collapsed.
 */
function ActivityBlockViewImpl({ block, open, onOpenChange, running, searchQuery, artifacts = EMPTY_ARTIFACTS, onOpenArtifact }: ActivityBlockViewProps) {
  const bodyId = useId()
  const now = useNow(running)
  const summary = blockSummary(block, { running, nowMs: now })
  const failure = useMemo(() => unrecoveredFailure(block), [block])

  return (
    <div data-testid="activity-block" data-running={running || undefined} className="w-full min-w-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => onOpenChange(block.id, !open)}
        className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-sm px-1 text-left text-xs text-muted-foreground active:text-foreground transition-colors"
      >
        <span aria-hidden="true" className={cn('text-[10px] transition-transform', open && 'rotate-90')}>▶</span>
        {running && (
          <svg aria-hidden="true" className="h-3 w-3 shrink-0 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
          </svg>
        )}
        <span className="min-w-0 flex-1 truncate">
          <span className="text-foreground/80">{summary.title}</span>
          {summary.detail && <span className="text-muted-foreground"> · {summary.detail}</span>}
        </span>
        {summary.elapsed && <span aria-hidden="true" className="shrink-0 tabular-nums">{summary.elapsed}</span>}
      </button>
      {failure && !open && (
        <p data-testid="activity-failure" className="flex min-w-0 items-center gap-2 pl-5 text-xs text-red-400">
          <span className="min-w-0 truncate">{failureSummary(failure)}</span>
          <button
            type="button"
            onClick={() => onOpenChange(block.id, true)}
            aria-controls={bodyId}
            className="min-h-8 shrink-0 font-medium underline underline-offset-2"
          >
            Details
          </button>
        </p>
      )}
      <div id={bodyId} role="group" aria-label="Agent steps" hidden={!open}>
        {open && (
          <div className="ml-1.5 mt-0.5 border-l border-border/30 pl-2 py-0.5">
            {block.messages.map((message) => (
              <div key={message.id}>
                {block.noteIds.has(message.id) ? (
                  <p data-testid="activity-note" className="whitespace-pre-wrap break-words px-1 py-0.5 text-xs text-muted-foreground">
                    {notePlainText(message.content)}
                  </p>
                ) : (
                  <ActivityStep message={message} searchQuery={searchQuery} />
                )}
              </div>
            ))}
          </div>
        )}
      </div>
      {block.messages.map((message) => {
        if (!message.tool) return null
        const artifact = findMessageArtifact(message, artifacts) || findChatScadArtifact(message, artifacts)
        if (!artifact) return null
        if (artifact.type === ArtifactType.HTML && artifact.inline) {
          return <InlineHtmlRender key={message.id} artifact={artifact} artifactApi={mobileArtifactApi} onLinkClick={openExternalLink} />
        }
        if (onOpenArtifact && artifact.path?.toLowerCase().endsWith('.scad')) {
          return <InlineScadPreview key={message.id} artifact={artifact} renderModel={api.artifacts.renderScad} onOpen={() => onOpenArtifact(artifact)} />
        }
        return null
      })}
    </div>
  )
}

// Compared by member identity: the block object is rebuilt on every transcript
// delta, but message objects are stable per part (store projection cache).
export const ActivityBlockView = memo(
  ActivityBlockViewImpl,
  (prev, next) =>
    prev.open === next.open &&
    prev.running === next.running &&
    prev.onOpenChange === next.onOpenChange &&
    prev.searchQuery === next.searchQuery &&
    prev.artifacts === next.artifacts &&
    prev.onOpenArtifact === next.onOpenArtifact &&
    prev.block.id === next.block.id &&
    prev.block.startedAtMs === next.block.startedAtMs &&
    prev.block.endedAtMs === next.block.endedAtMs &&
    prev.block.noteIds.size === next.block.noteIds.size &&
    prev.block.messages.length === next.block.messages.length &&
    prev.block.messages.every((message, index) => message === next.block.messages[index])
)

function TaskNotificationMessage({ message, searchQuery }: { message: AgentMessage; searchQuery?: string }) {
  const tool = message.tool
  const status = tool?.status || 'completed'
  const summary = tool?.output || message.content || 'Task completed'
  const isError = status === 'failed' || status === 'stopped'
  const statusColor = status === 'completed' ? 'text-green-400' : status === 'failed' ? 'text-red-400' : 'text-yellow-400'
  const borderColor = status === 'completed' ? 'border-green-500/30' : status === 'failed' ? 'border-red-500/30' : 'border-yellow-500/30'
  const bgColor = status === 'completed' ? 'bg-green-500/5' : status === 'failed' ? 'bg-red-500/5' : 'bg-yellow-500/5'

  return (
    <div className={cn('rounded-md overflow-hidden border', bgColor, borderColor)}>
      <div className="flex items-center gap-2 px-3 py-2">
        {/* Status icon */}
        {status === 'completed' ? (
          <svg className={cn('h-4 w-4 shrink-0', statusColor)} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline points="22 4 12 14.01 9 11.01" />
          </svg>
        ) : status === 'failed' ? (
          <svg className={cn('h-4 w-4 shrink-0', statusColor)} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" /><path d="M12 9v4" /><path d="M12 17h.01" />
          </svg>
        ) : (
          <svg className={cn('h-4 w-4 shrink-0', statusColor)} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="10" /><rect width="4" height="6" x="10" y="9" rx="1" />
          </svg>
        )}
        <span className={cn('text-xs font-medium', statusColor)}>
          Subtask {status}
        </span>
      </div>
      {summary && (
        <div className={cn('px-3 pb-2', isError ? 'text-red-200' : 'text-foreground/80')}>
          <Markdown size="sm" highlightQuery={searchQuery}>{summary}</Markdown>
        </div>
      )}
    </div>
  )
}

interface MessageBubbleProps {
  message: AgentMessage
  onAnswer?: (answer: string) => void
  canAnswerQuestion?: boolean
  searchQuery?: string
  artifacts?: Artifact[]
  onOpenArtifact?: (artifact: Artifact) => void
}

// Memoized: message objects are identity-stable per part (store projection
// cache), so bubbles only re-render when their own message actually changes.
export const MessageBubble = memo(function MessageBubble({ message, onAnswer, canAnswerQuestion = false, searchQuery, artifacts = [], onOpenArtifact }: MessageBubbleProps) {
  // Question — check by data content so it renders correctly regardless of partType
  if (message.tool?.questions && message.tool.questions.length > 0) {
    return <QuestionMessage message={message} onAnswer={onAnswer} canAnswer={canAnswerQuestion} searchQuery={searchQuery} />
  }

  // Todo list — check by data content so it renders correctly regardless of partType
  if (message.tool?.todos && message.tool.todos.length > 0) {
    return <TodoList message={message} searchQuery={searchQuery} />
  }

  // Plan review
  if (message.partType === 'planreview') {
    return <PlanReviewMessage message={message} searchQuery={searchQuery} />
  }

  // Tool call — require a name to avoid rendering ghost entries with no tool name
  if (isCompactActivityMessage(message)) {
    return <MessageActivityGroup messages={[message]} searchQuery={searchQuery} artifacts={artifacts} onOpenArtifact={onOpenArtifact} />
  }

  // Task progress — live subagent task tracking
  if (message.partType === 'task_progress' && message.taskProgress) {
    return <TaskProgressMessage message={message} searchQuery={searchQuery} />
  }

  // Task notification — subtask completion/failure/stopped
  if (message.partType === 'task-notification') {
    return <TaskNotificationMessage message={message} searchQuery={searchQuery} />
  }

  // Step markers and system status — skip (absorbed by store)
  if (message.partType === 'step-start' || message.partType === 'step-finish' || message.partType === 'system-status') return null

  // Skip tool messages that have no content and no recognizable tool name
  if (message.partType === 'tool' && !message.content) return null

  // Regular text message — matches desktop AgentTranscriptPanel exactly
  // Machine-authored prompts arrive with role=user but no human wrote them.
  const isAutomated = message.role === 'user' && isSystemGeneratedMessage(message.content)
  const isUser = message.role === 'user' && !isAutomated
  const isSystem = message.role === 'system' || isAutomated
  const isError = message.partType === 'error'
  const scadArtifact = !isSystem && !isError && onOpenArtifact ? findChatScadArtifact(message, artifacts) : undefined

  return (
    <div className={cn('flex gap-2', isUser ? 'justify-end' : 'justify-start', !isUser && 'w-full')}>
      <div className={cn(
        'overflow-hidden min-w-0',
        isUser && 'max-w-[90%] rounded-md px-3 py-2 bg-secondary text-foreground',
        isAutomated && !isError && 'w-full border-l border-sky-500/40 bg-sky-500/5 pl-3 py-1 text-muted-foreground',
        isSystem && !isAutomated && !isError && 'w-full border-l border-yellow-500/40 pl-3 py-1 text-yellow-200',
        isError && 'w-full border-l border-red-500/40 pl-3 py-1 text-red-200',
        !isUser && !isSystem && !isError && 'w-full py-1 text-foreground/80'
      )}>
        {isAutomated && (
          <div className="text-[10px] text-sky-400 mb-1">Automated system message — not from a human</div>
        )}
        <div className="break-words min-w-0">
          <Markdown size="sm" highlightQuery={searchQuery}>{message.content}</Markdown>
        </div>
        {scadArtifact && <InlineScadPreview artifact={scadArtifact} renderModel={api.artifacts.renderScad} onOpen={() => onOpenArtifact?.(scadArtifact)} />}
        {message.stepMeta && (
          <div className="flex items-center gap-2 mt-1 text-[10px] text-muted-foreground">
            {message.stepMeta.durationMs != null && <span>{(message.stepMeta.durationMs / 1000).toFixed(1)}s</span>}
            {message.stepMeta.tokens && (
              <span>{message.stepMeta.tokens.input + message.stepMeta.tokens.output} tokens</span>
            )}
          </div>
        )}
      </div>
    </div>
  )
})
