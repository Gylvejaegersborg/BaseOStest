import { useCallback, useEffect, useRef, useState } from 'react'
import {
  resolveApproval,
  streamAgentOsTurn,
  type AgentOsApproval,
  type AgentOsChatStreamEvent,
  type AgentOsContextState,
  type AgentOsImage,
  type AgentOsThinkingMode,
  type AgentOsTurnOptions,
} from './sessionClient'

export function useAgentOsStream() {
  const [streaming, setStreaming] = useState(false)
  const [status, setStatus] = useState('Ready')
  const [responseText, setResponseText] = useState('')
  const [thinkingTrace, setThinkingTrace] = useState('')
  const [uiSpec, setUiSpec] = useState('')
  const [approvalRequired, setApprovalRequired] = useState<Extract<AgentOsChatStreamEvent, { type: 'approval_required' }> | null>(null)
  const [contextState, setContextState] = useState<AgentOsContextState | null>(null)
  const [thinkingMode, setThinkingMode] = useState<AgentOsThinkingMode>('fast')
  const controller = useRef<AbortController | null>(null)

  useEffect(() => {
    const tauri = (window as Window & { __TAURI__?: { event?: { listen?: (name: string, handler: (event: { payload: AgentOsContextState }) => void) => Promise<() => void> } } }).__TAURI__
    if (!tauri?.event?.listen) return
    let dispose: (() => void) | undefined
    let active = true
    void tauri.event.listen('context:updated', (event) => {
      if (active) setContextState(event.payload)
    }).then((unlisten) => { if (active) dispose = unlisten; else unlisten() })
    return () => { active = false; dispose?.() }
  }, [])

  const cancel = useCallback(() => {
    controller.current?.abort()
    controller.current = null
    setStreaming(false)
    setStatus('Cancelled')
  }, [])

  useEffect(() => () => controller.current?.abort(), [])

  const send = useCallback(async (input: {
    sessionId: string
    message: string
    planMode?: boolean
    images?: AgentOsImage[]
    options?: AgentOsTurnOptions
  }) => {
    controller.current?.abort()
    const abort = new AbortController()
    controller.current = abort
    setStreaming(true)
    setStatus('Connecting to Spark-X2.6-4B • Slot 0')
    setResponseText('')
    setThinkingTrace('')
    setUiSpec('')
    setApprovalRequired(null)
    try {
      const result = await streamAgentOsTurn({
        sessionId: input.sessionId,
        message: input.message,
        contextState,
        thinkingMode,
        planMode: input.planMode,
        images: input.images,
        ...input.options,
      }, abort.signal, (event) => {
        if (abort.signal.aborted) return
        if (event.type === 'status') {
          const model = event.model?.replace(/^llama\.cpp:/, '')
          setStatus(event.detail || (model ? `${model} · Slot ${event.slot ?? 0}` : event.status))
        }
        else if (event.type === 'token') setResponseText((text) => text + event.text)
        else if (event.type === 'thinking_token') setThinkingTrace((text) => text + event.text)
        else if (event.type === 'ui_spec') setUiSpec(event.response)
        else if (event.type === 'approval_required') setApprovalRequired(event)
        else if (event.type === 'error') throw new Error(event.message)
        else if (event.type === 'cancelled') {
          setStatus('Cancelled')
          setResponseText((text) => text || event.result.finalContent || 'Turn cancelled.')
        }
        else if (event.type === 'done') {
          setStatus('Ready')
        }
      })
      if (!abort.signal.aborted) setResponseText((text) => text || result.finalContent)
      return result
    } finally {
      if (controller.current === abort) controller.current = null
      if (!abort.signal.aborted) setStreaming(false)
    }
  }, [contextState, thinkingMode])

  const resolveInlineApproval = useCallback(async (id: string, decision: 'approve' | 'reject', always?: 'tool' | 'exact'): Promise<AgentOsApproval> => {
    const result = await resolveApproval(id, decision, 'dashboard-user', always)
    setApprovalRequired((current) => current?.approvalId === id ? null : current)
    return result
  }, [])

  return { streaming, status, responseText, thinkingTrace, uiSpec, approvalRequired, contextState, thinkingMode, setThinkingMode, send, cancel, resolveInlineApproval }
}
