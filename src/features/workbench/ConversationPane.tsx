import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useAgentOsSessionUsage } from '@/features/agentos/useAgentOsSessionUsage'
import { FocusPicker } from './FocusPicker'
import { Mic, Paperclip, Send, Square, X, Bot, AlertTriangle, Eye, StickyNote, FileUp, FileText, ShieldCheck, CheckCircle2, OctagonAlert, ArrowRightLeft, Ban, ClipboardCheck } from 'lucide-react'
import { StatusDot } from '@/components/ui/StatusDot'
import { cn } from '@/lib/cn'
import type { Agent } from '@/data/agents'
import type { useAgentOsChat, ChatMessage } from '@/features/agentos/useAgentOsChat'
import { useNotesList, createNoteFromText } from '@/features/notes/notesStore'
import { OpenUiMessage, isValidOpenUiResponse, openUiPrompt } from '@/features/agentos/openuiLibrary'

interface Attachment {
  id: string
  name: string
  size: number
  kind: 'file' | 'audio'
}

function fmtSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * The workbench's center pane in "chat" mode — message list, composer,
 * attachments, streaming. `agent` and `chat` are owned by AgentWorkspace
 * (one useAgentOsChat instance shared with ThreadHeader, which lives in
 * the top strip now) so switching threads there is reflected here without
 * a second, independent session subscription.
 */
export function ConversationPane({
  agent,
  chat,
  onDockNote,
  onShowApproval,
}: {
  agent: Agent
  chat: ReturnType<typeof useAgentOsChat>
  onDockNote: (id: string | null) => void
  /** Opens the Approvals panel on one decision (the chat's system lines). */
  onShowApproval?: (id: string) => void
}) {
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState<Attachment[]>([])
  const [referencedNoteIds, setReferencedNoteIds] = useState<string[]>([])
  const [dragging, setDragging] = useState(false)
  const [planMode, setPlanMode] = useState(false)
  const [openUiMode, setOpenUiMode] = useState(false)
  const currentSession = chat.sessions.find((x) => x.id === chat.sessionId)
  const usage = useAgentOsSessionUsage(chat.sessionId, chat.streaming)
  const [attachMenuOpen, setAttachMenuOpen] = useState(false)
  const [notePickerOpen, setNotePickerOpen] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const notes = useNotesList()

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
  }, [chat.messages, chat.streaming])

  const addFiles = (files: FileList | null) => {
    if (!files) return
    setPending((p) => [...p, ...Array.from(files).map((f) => ({
      id: crypto.randomUUID(), name: f.name, size: f.size, kind: 'file' as const,
    }))])
  }

  const send = () => {
    if (chat.streaming) {
      chat.cancel()
      return
    }
    if (!draft.trim() && !pending.length) return
    let withAttachments = pending.length
      ? `${draft.trim()}\n\n[attached: ${pending.map((a) => a.name).join(', ')}]`
      : draft.trim()
    // A "[[Title]]" reference in the draft is just text to a small local
    // model — it has no built-in wikilink convention and would need to
    // guess it should call the basespace tool and match the title, which
    // is exactly what was going wrong (agent "gets confused" instead of
    // reading the note). Inlining the note's actual body here means the
    // agent already has it, no tool round-trip or guessing required.
    if (referencedNoteIds.length) {
      const blocks = referencedNoteIds
        .map((id) => notes.find((n) => n.id === id))
        .filter((n): n is NonNullable<typeof n> => Boolean(n))
        .map((n) => `--- Referenced note: "${n.title}" ---\n${n.body}\n--- end note ---`)
      withAttachments = `${blocks.join('\n\n')}\n\n${withAttachments}`
    }
    chat.send(withAttachments, planMode, undefined, {
      enableUi: true,
      openui: openUiMode,
      openuiPrompt: openUiMode ? openUiPrompt() : undefined,
    })
    setDraft('')
    setPending([])
    setReferencedNoteIds([])
  }

  const notReady = chat.connection === 'unconfigured' || chat.connection === 'error'

  const sendToNotes = (text: string) => {
    const id = createNoteFromText(text)
    onDockNote(id)
  }

  const referenceNote = (id: string, title: string) => {
    setDraft((d) => (d ? `${d} [[${title}]]` : `[[${title}]]`))
    setReferencedNoteIds((ids) => (ids.includes(id) ? ids : [...ids, id]))
    setNotePickerOpen(false)
    setAttachMenuOpen(false)
    onDockNote(id)
  }

  return (
    <div
      className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col"
      onDragOver={(e) => { e.preventDefault(); setDragging(true) }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files) }}
    >
      {notReady && (
        <div className="flex items-start gap-2 border-b border-line bg-amber/10 px-3 py-2 text-[11px] text-amber/90">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          {chat.connection === 'unconfigured' ? (
            <span>
              No Agent-OS gateway configured. Set <code className="text-text/80">VITE_AGENT_OS_GATEWAY_URL</code> (see{' '}
              <code className="text-text/80">.env.example</code>) and reload.
            </span>
          ) : (
            <span>Agent-OS gateway configured but unreachable{chat.errorText ? `: ${chat.errorText}` : ''}. Retrying…</span>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-1.5 text-[10px] text-dim">
        <span className="rounded-full border border-line bg-panel-2 px-2 py-0.5">Spark-X2.6-4B · Slot 0</span>
        <span className="max-w-48 truncate" title={chat.streamStatus}>{chat.streamStatus}</span>
        <div className="ml-auto flex items-center gap-1 rounded-full border border-line p-0.5" aria-label="Reasoning depth">
          {(['fast', 'deep'] as const).map((mode) => (
            <button key={mode} type="button" onClick={() => chat.setThinkingMode(mode)} aria-pressed={chat.thinkingMode === mode}
              className={cn('rounded-full px-2 py-0.5 capitalize', chat.thinkingMode === mode ? 'bg-accent/15 text-accent' : 'hover:text-text')}>
              {mode}
            </button>
          ))}
        </div>
        {chat.contextState && (
          <span className="max-w-56 truncate rounded-full border border-line px-2 py-0.5" title={chat.contextState.ocrSnippet || 'OCR unavailable'}>
            {chat.contextState.activeApp || 'Desktop'}{chat.contextState.ocrSnippet ? ' · OCR ready' : ' · OCR empty'}
          </span>
        )}
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {chat.messages.length === 0 && !notReady && (
          <p className="text-center text-xs text-dim">Session open. Type a message to start.</p>
        )}
        {chat.messages.map((m) => (
          <MessageRow key={m.id} msg={m} agentColor={agent.color} agentName={agent.name} onSendToNotes={sendToNotes} onShowApproval={onShowApproval} />
        ))}
        {chat.thinkingTrace && (
          <details className="ml-10 rounded-control border border-line px-3 py-2 text-[11px] text-dim">
            <summary className="cursor-pointer select-none">Reasoning trace</summary>
            <pre className="mt-2 whitespace-pre-wrap font-mono">{chat.thinkingTrace}</pre>
          </details>
        )}
        {chat.uiSpec && isValidOpenUiResponse(chat.uiSpec) && (
          <div className="ml-10 max-w-[92%]"><OpenUiMessage text={chat.uiSpec} streaming={false} /></div>
        )}
        {chat.approvalRequired && (
          <div className="ml-10 rounded-control border border-amber/40 bg-amber/5 p-3 text-xs">
            <div className="font-medium text-text">Approval required · {chat.approvalRequired.toolName}</div>
            <p className="mt-1 text-dim">{chat.approvalRequired.reason}</p>
            <pre className="mt-2 max-h-28 overflow-auto whitespace-pre-wrap text-[10px] text-dim">{JSON.stringify(chat.approvalRequired.args, null, 2)}</pre>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={() => void chat.resolveInlineApproval(chat.approvalRequired!.approvalId, 'approve')} className="rounded-control border border-neon-green/40 px-2 py-1 text-neon-green hover:bg-neon-green/10">Approve Once</button>
              <button type="button" onClick={() => void chat.resolveInlineApproval(chat.approvalRequired!.approvalId, 'approve', 'tool')} className="rounded-control border border-line px-2 py-1 text-text hover:bg-panel-2">Always Allow</button>
              <button type="button" onClick={() => void chat.resolveInlineApproval(chat.approvalRequired!.approvalId, 'reject')} className="rounded-control border border-danger/40 px-2 py-1 text-danger hover:bg-danger/10">Reject</button>
            </div>
          </div>
        )}
        {chat.streaming && chat.streamingText && (
          openUiMode && isValidOpenUiResponse(chat.streamingText)
            ? (
              <div className="flex gap-3">
                <div className="flex h-7 w-7 shrink-0 items-center justify-center border text-[10px]" style={{ borderColor: `${agent.color}66`, color: agent.color }}>
                  <Bot size={14} />
                </div>
                <div className="max-w-[92%] text-left"><OpenUiMessage text={chat.streamingText} streaming /></div>
              </div>
            )
            : (
              <MessageRow
                msg={{ id: '__streaming', role: 'assistant', text: chat.streamingText, time: '' }}
                agentColor={agent.color}
                agentName={agent.name}
                onSendToNotes={sendToNotes}
              />
            )
        )}
        {chat.streaming && !chat.streamingText && (
          <div className="flex gap-3">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center border text-[10px]" style={{ borderColor: `${agent.color}66`, color: agent.color }}>
              <Bot size={14} />
            </div>
            <div className="flex items-center gap-2 pt-2">
              <div className="flex items-center gap-1">
                {[0, 1, 2].map((i) => (
                  <span key={i} className="h-1.5 w-1.5 rounded-full bg-accent/60" style={{ animation: `pulse 1.2s ease-in-out ${i * 0.2}s infinite` }} />
                ))}
              </div>
              {chat.workingOn && <span className="text-[10px] text-dim">running {chat.workingOn}…</span>}
            </div>
          </div>
        )}
      </div>

      <div className="border-t border-line p-3">
        {pending.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-2">
            {pending.map((a) => (
              <span key={a.id} className="flex items-center gap-1.5 rounded-control border border-line bg-panel-2 px-2 py-1 text-[11px]">
                {a.kind === 'audio' ? <Mic size={11} className="text-danger" /> : <Paperclip size={11} className="text-accent" />}
                <span className="max-w-[160px] truncate">{a.name}</span>
                <span className="text-dim">{fmtSize(a.size)}</span>
                <button onClick={() => setPending((p) => p.filter((x) => x.id !== a.id))} className="text-dim hover:text-danger">
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        {planMode && (
          <p className="mb-2 flex items-center gap-1.5 text-[11px] text-dim">
            <Eye size={12} /> Plan mode: {agent.name} can only inspect this turn — shell/file edits/delegation are blocked by the harness, not just
            asked not to.
          </p>
        )}
        <div className="flex items-end gap-2">
          <button
            onClick={() => setOpenUiMode((enabled) => !enabled)}
            title={openUiMode ? 'OpenUI generation on — click for plain chat' : 'Plain chat — click to enable OpenUI generation'}
            className={cn(
              'rounded-control border px-2 py-2 text-[10px] transition-colors',
              openUiMode ? 'border-accent/50 bg-accent/10 text-accent' : 'border-line text-dim hover:border-accent/60 hover:text-accent',
            )}
          >
            UI
          </button>
          <button
            onClick={() => setPlanMode((p) => !p)}
            title={planMode ? 'Plan mode on — click to allow real changes again' : 'Plan mode off — click to inspect only, no real changes'}
            className={cn(
              'rounded-control border p-2 transition-colors',
              planMode ? 'border-accent/50 bg-accent/10 text-accent' : 'border-line text-dim hover:border-accent/60 hover:text-accent',
            )}
          >
            <Eye size={16} />
          </button>
          <div className="relative">
            <button
              onClick={() => setAttachMenuOpen((o) => !o)}
              className={cn(
                'rounded-control border p-2 transition-colors',
                attachMenuOpen ? 'border-accent/50 bg-accent/10 text-accent' : 'border-line text-dim hover:border-accent/60 hover:text-accent',
              )}
              title="Attach"
            >
              <Paperclip size={16} />
            </button>
            {attachMenuOpen && !notePickerOpen && (
              <div className="absolute bottom-full left-0 z-10 mb-1 w-44 rounded-docked border border-line bg-panel shadow-elevation-3">
                <button
                  onClick={() => { setAttachMenuOpen(false); fileRef.current?.click() }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-text hover:bg-panel-2"
                >
                  <FileUp size={13} className="text-dim" /> Attach file
                </button>
                <button
                  onClick={() => setNotePickerOpen(true)}
                  className="flex w-full items-center gap-2 border-t border-line px-3 py-2 text-left text-xs text-text hover:bg-panel-2"
                >
                  <FileText size={13} className="text-dim" /> Reference note
                </button>
              </div>
            )}
            {attachMenuOpen && notePickerOpen && (
              <NotePicker onPick={referenceNote} onClose={() => { setAttachMenuOpen(false); setNotePickerOpen(false) }} />
            )}
          </div>
          <input ref={fileRef} type="file" multiple hidden onChange={(e) => addFiles(e.target.files)} />
          <MicButton onClip={(att) => setPending((p) => [...p, att])} />
          {/* The field carries the thread's context: what it serves (goal or
              project) and its token use, tucked under the text instead of
              crowding the top strip. */}
          <div className="flex min-w-0 flex-1 flex-col border border-line bg-bg/60 focus-within:border-accent/60">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } }}
              rows={1}
              disabled={notReady}
              placeholder={chat.streaming ? 'Receiving…' : notReady ? 'Agent-OS not connected' : `Message ${agent.name}…`}
              className="max-h-32 min-h-[36px] resize-none bg-transparent px-3 pb-1 pt-2 text-sm text-text placeholder:text-dim focus:outline-none disabled:opacity-50"
            />
            {currentSession && (
              <div className="flex min-w-0 items-center justify-end gap-2 px-2 pb-1.5">
                <FocusPicker
                  focus={currentSession.focus}
                  disabled={chat.connection !== 'ready'}
                  placement="up"
                  onChange={(f) => void chat.setFocus(currentSession.id, f)}
                />
                {!!usage?.turnsWithUsage && (
                  <span
                    title={`${usage.inputTokens.toLocaleString()} input + ${usage.outputTokens.toLocaleString()} output tokens this thread`}
                    className="shrink-0 rounded-sm bg-panel-2 px-1.5 py-0.5 text-[10px] text-dim"
                  >
                    {fmtTokens(usage.inputTokens + usage.outputTokens)} tok
                  </span>
                )}
              </div>
            )}
          </div>
          <button
            onClick={send}
            disabled={notReady}
            className={cn(
              'rounded-control border p-2 transition-colors disabled:opacity-40',
              chat.streaming
                ? 'border-danger/40 bg-danger/10 text-danger hover:bg-danger/20'
                : 'border-accent/40 bg-accent/10 text-accent hover:bg-accent/20',
            )}
            title={chat.streaming ? 'Stop' : 'Send'}
          >
            {chat.streaming ? <Square size={16} /> : <Send size={16} />}
          </button>
        </div>
      </div>

      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center border-2 border-dashed border-accent/60 bg-bg/80 backdrop-blur-sm">
          <span className="font-display text-accent">DROP FILES TO ATTACH</span>
        </div>
      )}
    </div>
  )
}

function MessageRow({
  msg,
  agentColor,
  agentName,
  onSendToNotes,
  onShowApproval,
}: {
  msg: ChatMessage
  agentColor: string
  agentName: string
  onSendToNotes: (text: string) => void
  onShowApproval?: (id: string) => void
}) {
  if (msg.role === 'system' && msg.tag === 'Work') return <WorkNote text={msg.text} />
  if (msg.role === 'system' && msg.tag === 'Review') return <ReviewBrief text={msg.text} />
  if (msg.role === 'system') {
    // "Approved <id>: shell {…}. Go ahead…" (older gateways omit the id)
    const m = /^(Approved|Rejected)(?: (\S+))?: (.*?)\. (?:Go ahead|Don't run)/s.exec(msg.text)
    const approved = (m?.[1] ?? msg.text).startsWith('Approved')
    const id = m?.[2]
    const call = m?.[3] ?? msg.text
    return (
      <button
        onClick={() => id && onShowApproval?.(id)}
        disabled={!id || !onShowApproval}
        title={id ? 'Show the full request in Approvals' : call}
        className="flex w-full items-center gap-2 text-[10px] text-dim enabled:hover:text-text"
      >
        <span className="h-px flex-1 bg-line" />
        <ShieldCheck size={11} className={approved ? 'text-neon-green' : 'text-danger'} />
        <span className="max-w-[80%] truncate">
          {approved ? 'Approved in Approvals' : 'Rejected in Approvals'} · {call}
        </span>
        <span className="h-px flex-1 bg-line" />
      </button>
    )
  }
  const isUser = msg.role === 'user'
  return (
    <div className={cn('group flex gap-3', isUser && 'flex-row-reverse')}>
      <div
        className="flex h-7 w-7 shrink-0 items-center justify-center border text-[10px]"
        style={{ borderColor: isUser ? '#2a3442' : `${agentColor}66`, color: isUser ? '#6b7785' : agentColor }}
      >
        {isUser ? 'YOU' : <Bot size={14} />}
      </div>
      <div className={cn('max-w-[92%]', isUser && 'text-right')}>
        <div className="mb-1 flex items-center gap-2 text-[10px] text-dim" style={isUser ? { justifyContent: 'flex-end' } : undefined}>
          <span>{isUser ? 'You' : agentName}</span>
          {msg.time && <span>{msg.time}</span>}
          {msg.text && (
            <button
              onClick={() => onSendToNotes(msg.text)}
              title="Send to Notes"
              className="text-dim opacity-0 transition-opacity hover:text-accent group-hover:opacity-100"
            >
              <StickyNote size={11} />
            </button>
          )}
        </div>
        <div
          className={cn('inline-block rounded-panel border px-3 py-2 text-sm', isUser ? 'border-line bg-panel-2 text-text' : 'border-line bg-panel/70 text-text/90')}
          style={!isUser ? { borderColor: `${agentColor}33` } : undefined}
        >
          {msg.text &&
            (isUser ? (
              <p className="whitespace-pre-wrap text-left">{msg.text}</p>
            ) : (
              isValidOpenUiResponse(msg.text)
                ? <OpenUiMessage text={msg.text} streaming={false} />
                : (
                  // Plain text and Markdown remain the fallback for invalid OpenUI.
                  <div className="prose-term prose-compact prose-chat text-left">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{msg.text}</ReactMarkdown>
                  </div>
                )
            ))}
        </div>
      </div>
    </div>
  )
}

function NotePicker({ onPick, onClose }: { onPick: (id: string, title: string) => void; onClose: () => void }) {
  const notes = useNotesList()
  const [query, setQuery] = useState('')
  const filtered = notes.filter((n) => n.title.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 8)

  return (
    <div className="absolute bottom-full left-0 z-10 mb-1 w-64 rounded-docked border border-line bg-panel shadow-elevation-3">
      <div className="flex items-center gap-1.5 border-b border-line px-2 py-1.5">
        <button onClick={onClose} className="text-dim hover:text-text" title="Back">
          <X size={12} />
        </button>
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search notes…"
          className="w-full bg-transparent text-xs text-text placeholder:text-dim focus:outline-none"
        />
      </div>
      <div className="max-h-56 overflow-y-auto">
        {filtered.length === 0 && <p className="px-3 py-2 text-[11px] text-dim">No notes found.</p>}
        {filtered.map((n) => (
          <button
            key={n.id}
            onClick={() => onPick(n.id, n.title)}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-text hover:bg-panel-2"
          >
            <FileText size={12} className="shrink-0 text-dim" />
            <span className="truncate">{n.title}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

function MicButton({ onClip }: { onClip: (att: { id: string; name: string; size: number; kind: 'audio' }) => void }) {
  const [recording, setRecording] = useState(false)
  const [secs, setSecs] = useState(0)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const timerRef = useRef<number | null>(null)

  const stopTimer = () => {
    if (timerRef.current) window.clearInterval(timerRef.current)
    timerRef.current = null
  }

  const start = async () => {
    setSecs(0)
    setRecording(true)
    timerRef.current = window.setInterval(() => setSecs((s) => s + 1), 1000)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const rec = new MediaRecorder(stream)
      recorderRef.current = rec
      const chunks: Blob[] = []
      rec.ondataavailable = (e) => chunks.push(e.data)
      rec.onstop = () => {
        const blob = new Blob(chunks, { type: 'audio/webm' })
        onClip({ id: crypto.randomUUID(), name: `voice-${Date.now()}.webm`, size: blob.size, kind: 'audio' })
        stream.getTracks().forEach((t) => t.stop())
      }
      rec.start()
    } catch {
      recorderRef.current = null
    }
  }

  const stop = () => {
    setRecording(false)
    stopTimer()
    if (recorderRef.current) recorderRef.current.stop()
    else onClip({ id: crypto.randomUUID(), name: `voice-${Date.now()}.webm`, size: secs * 16000, kind: 'audio' })
  }

  useEffect(() => () => stopTimer(), [])

  return (
    <button
      onClick={recording ? stop : start}
      className={cn(
        'flex items-center gap-1.5 rounded-control border p-2 transition-colors',
        recording ? 'border-danger/60 bg-danger/10 text-danger' : 'border-line text-dim hover:border-danger/60 hover:text-danger',
      )}
      title={recording ? 'Stop recording' : 'Record voice'}
    >
      {recording ? <Square size={16} /> : <Mic size={16} />}
      {recording && (
        <span className="flex items-center gap-1.5 text-[11px] tabular-nums">
          <StatusDot color="#ff5566" pulse size={6} />
          {String(Math.floor(secs / 60)).padStart(2, '0')}:{String(secs % 60).padStart(2, '0')}
        </span>
      )}
    </button>
  )
}

function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

/** The brief a lead's team review starts from (agent-os's review.ts):
 *  the first line, the rest on click. */
function ReviewBrief({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const [first, ...rest] = text.split('\n')
  return (
    <button onClick={() => setOpen((o) => !o)} title={open ? 'Collapse' : 'Show the whole brief'} className="flex w-full items-start gap-2 text-left text-[11px] text-dim hover:text-text">
      <span className="mt-2 h-px w-6 shrink-0 bg-line" />
      <ClipboardCheck size={12} className="mt-0.5 shrink-0 text-accent" />
      <span className="min-w-0 flex-1 whitespace-pre-wrap">
        <span className="text-text/80">{first}</span>
        {open && rest.length > 0 && <span className="block">{rest.join('\n')}</span>}
      </span>
    </button>
  )
}

/** A teammate finished, got blocked on, or handed back work this thread
 *  asked for (agent-os's work runner posts it here). Compact until clicked. */
function WorkNote({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const kind = / finished "/.test(text) ? 'done' : / is blocked on "/.test(text) ? 'blocked' : / was handed to /.test(text) ? 'handed' : 'other'
  const Icon = kind === 'done' ? CheckCircle2 : kind === 'blocked' ? OctagonAlert : kind === 'handed' ? ArrowRightLeft : Ban
  const color = kind === 'done' ? 'text-neon-green' : kind === 'blocked' ? 'text-danger' : 'text-dim'
  return (
    <button onClick={() => setOpen((o) => !o)} title={open ? 'Collapse' : 'Show the whole result'} className="flex w-full items-start gap-2 text-left text-[11px] text-dim hover:text-text">
      <span className="mt-2 h-px w-6 shrink-0 bg-line" />
      <Icon size={12} className={cn('mt-0.5 shrink-0', color)} />
      <span className={cn('min-w-0 flex-1 whitespace-pre-wrap', !open && 'line-clamp-2')}>
        <span className="text-text/60">Work · </span>
        {text}
      </span>
    </button>
  )
}
