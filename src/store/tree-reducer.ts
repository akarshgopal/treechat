import { prefixFingerprint, summaryHolds } from '../lib/compaction.ts'
import { doomedIdsForAnchors } from '../lib/message-actions.ts'
import { createEmptyState, createSeedState } from '../lib/seed.ts'
import { descendantIds, expansionToReveal } from '../lib/tree.ts'
import type { ChatMessage, PendingAnswers, Thread, ThreadSummary, TreeState } from '@/types'

export type Action =
  | { type: 'replace-messages'; threadId: string; messages: ChatMessage[] }
  | { type: 'append-message'; threadId: string; message: ChatMessage }
  | { type: 'undo-takeaway'; threadId: string; messageId: string }
  | {
      type: 'rewrite-thread'
      threadId: string
      messages: ChatMessage[]
      dropAnchorMessageIds: string[]
      /** Save a regenerate's replaced answers (or `null` to forget any). */
      pendingAnswers?: PendingAnswers | null
    }
  /** A regenerate's run ended: its messages, with the saved answers resolved into them. */
  | { type: 'settle-answers'; threadId: string; messages: ChatMessage[] }
  /** `basis` fingerprints the messages the summary was written from. */
  | { type: 'set-summary'; threadId: string; summary: ThreadSummary; basis: string }
  | { type: 'create-thread'; thread: Thread }
  | { type: 'expand'; parentId: string; childId: string | null }
  | { type: 'focus'; threadId: string }
  | { type: 'set-web-search'; threadId: string; on: boolean }
  | { type: 'set-tutor'; threadId: string; on: boolean }
  /** A reply finished while the thread was out of sight. */
  | { type: 'mark-unread'; threadId: string }
  | { type: 'discard'; threadId: string }
  /** Undo a discard: put removed threads back, when their parents are still here. */
  | { type: 'restore-threads'; threads: Thread[]; focusId?: string }
  | { type: 'reset' }
  | { type: 'restoreDemo' }

function withThread(state: TreeState, thread: Thread): TreeState {
  return { ...state, threads: { ...state.threads, [thread.id]: thread } }
}

/** New messages for a thread, dropping a summary they no longer agree with. */
function withMessages(thread: Thread, messages: ChatMessage[]): Thread {
  if (!thread.summary || summaryHolds(thread.messages, messages, thread.summary)) {
    return { ...thread, messages }
  }
  const next: Thread = { ...thread, messages }
  delete next.summary
  return next
}

/**
 * Drop a set of thread ids (and leave expansion / the frame consistent).
 * `fallbackActiveId` is used when the framed thread itself was removed.
 */
function removeThreads(
  state: TreeState,
  doomed: Set<string>,
  fallbackActiveId: string,
): TreeState {
  if (doomed.size === 0) return state

  const threads: Record<string, Thread> = {}
  for (const [id, value] of Object.entries(state.threads)) {
    if (!doomed.has(id)) threads[id] = value
  }

  const expanded: Record<string, string | null> = {}
  for (const [parentId, childId] of Object.entries(state.expanded)) {
    if (doomed.has(parentId)) continue
    expanded[parentId] = childId && doomed.has(childId) ? null : childId
  }

  const activeThreadId = doomed.has(state.activeThreadId)
    ? (threads[fallbackActiveId] ? fallbackActiveId : state.rootId)
    : state.activeThreadId

  return { ...state, threads, expanded, activeThreadId }
}

export function reducer(state: TreeState, action: Action): TreeState {
  switch (action.type) {
    case 'undo-takeaway': {
      const thread = state.threads[action.threadId]
      if (!thread?.messages.some((message) => message.id === action.messageId && message.kind === 'drop-summary')) return state
      return withThread(state, {
        ...withMessages(thread, thread.messages.filter((message) => message.id !== action.messageId)),
        rev: thread.rev + 1,
      })
    }
    case 'replace-messages': {
      const thread = state.threads[action.threadId]
      if (!thread) return state
      return withThread(state, withMessages(thread, action.messages))
    }
    case 'append-message': {
      const thread = state.threads[action.threadId]
      if (!thread) return state
      // rev bump: this write came from outside the chat engine, so the engine
      // must remount and re-read rather than clobber it.
      return withThread(state, {
        ...thread,
        messages: [...thread.messages, action.message],
        rev: thread.rev + 1,
      })
    }
    case 'rewrite-thread': {
      const thread = state.threads[action.threadId]
      if (!thread) return state
      // No rev bump: the live engine already holds this transcript and will
      // reload from it. Remounting would drop that in-flight generate.
      const rewritten = withMessages(thread, action.messages)
      if (action.pendingAnswers) rewritten.pendingAnswers = action.pendingAnswers
      else if (action.pendingAnswers === null) delete rewritten.pendingAnswers
      const next = withThread(state, rewritten)
      const doomed = new Set(
        doomedIdsForAnchors(next, action.threadId, action.dropAnchorMessageIds),
      )
      return removeThreads(next, doomed, action.threadId)
    }
    case 'settle-answers': {
      const thread = state.threads[action.threadId]
      if (!thread) return state
      const settled = withMessages(thread, action.messages)
      delete settled.pendingAnswers
      return withThread(state, settled)
    }
    case 'set-summary': {
      const thread = state.threads[action.threadId]
      if (!thread) return state
      // The thread moved on (edit, retry) while the summary was being written.
      if (prefixFingerprint(thread.messages, action.summary.throughMessageId) !== action.basis) return state
      return withThread(state, { ...thread, summary: action.summary })
    }
    case 'create-thread': {
      const parentId = action.thread.parentId
      if (!parentId) {
        return withThread(state, action.thread)
      }
      return {
        ...withThread(state, action.thread),
        expanded: {
          ...state.expanded,
          ...expansionToReveal(state, parentId),
          [parentId]: action.thread.id,
        },
      }
    }
    case 'expand':
      return {
        ...state,
        expanded: { ...state.expanded, [action.parentId]: action.childId },
      }
    case 'focus': {
      if (!state.threads[action.threadId]) return state
      return {
        ...state,
        activeThreadId: action.threadId,
        expanded: {
          ...state.expanded,
          ...expansionToReveal(state, action.threadId),
        },
      }
    }
    case 'mark-unread': {
      const thread = state.threads[action.threadId]
      if (!thread || thread.unread) return state
      return withThread(state, { ...thread, unread: true })
    }
    case 'set-web-search': {
      const thread = state.threads[action.threadId]
      if (!thread || Boolean(thread.webSearch) === action.on) return state
      // Absent rather than false, so threads without it stay as they were.
      const { webSearch: _off, ...rest } = thread
      return withThread(state, action.on ? { ...rest, webSearch: true } : rest)
    }
    case 'set-tutor': {
      const thread = state.threads[action.threadId]
      if (!thread || Boolean(thread.tutor) === action.on) return state
      const { tutor: _off, ...rest } = thread
      return withThread(state, action.on ? { ...rest, tutor: true } : rest)
    }
    case 'discard': {
      const thread = state.threads[action.threadId]
      if (!thread || thread.parentId === null) return state
      return removeThreads(
        state,
        new Set(descendantIds(state, action.threadId)),
        thread.parentId ?? state.rootId,
      )
    }
    case 'restore-threads': {
      const threads = { ...state.threads }
      // Parents first, so a restored thread's parent is always in place.
      const pending = action.threads.filter((thread) => !threads[thread.id])
      for (let added = true; added;) {
        added = false
        for (const thread of pending) {
          if (threads[thread.id] || !thread.parentId || !threads[thread.parentId]) continue
          threads[thread.id] = thread
          added = true
        }
      }
      if (Object.keys(threads).length === Object.keys(state.threads).length) return state
      const focusId = action.focusId && threads[action.focusId] ? action.focusId : state.activeThreadId
      return { ...state, threads, activeThreadId: focusId, expanded: { ...state.expanded, ...expansionToReveal({ ...state, threads }, focusId) } }
    }
    case 'reset':
      return createEmptyState()
    case 'restoreDemo':
      return createSeedState()
    default:
      return state
  }
}
