/**
 * Session notices, top centre. Information fades on its own; warnings linger longer, since
 * a refused seek is the difference between "aligned" and "looks aligned"; errors stay until
 * dismissed.
 */

import { useEffect, useRef, useState } from 'react'
import { useSession, useSessionSelector } from '../app/SessionContext'
import { Icon } from './kit'
import { ErrorDetailsButton } from '../ui/ErrorDetails'

const LIFETIME_MS = { info: 3500, warn: 9000, error: 0 } as const

interface ToastTimerState {
  remainingMs: number
  startedAt: number | null
  timer: ReturnType<typeof setTimeout> | null
}

export function Toasts(): React.ReactNode {
  const session = useSession()
  const notices = useSessionSelector((s) => s.notices)
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set())
  const timersRef = useRef<Map<number, ToastTimerState>>(new Map())

  useEffect(() => {
    const timers = timersRef.current
    const activeIds = new Set(notices.map((notice) => notice.id))

    for (const [id, entry] of timers) {
      if (!activeIds.has(id)) {
        if (entry.timer !== null) clearTimeout(entry.timer)
        timers.delete(id)
      }
    }

    const now = Date.now()
    for (const notice of notices) {
      const lifetime = LIFETIME_MS[notice.kind]
      if (lifetime <= 0) continue

      let entry = timers.get(notice.id)
      if (!entry) {
        entry = { remainingMs: lifetime, startedAt: null, timer: null }
        timers.set(notice.id, entry)
      }

      if (expanded.has(notice.id)) {
        if (entry.timer !== null) {
          clearTimeout(entry.timer)
          entry.timer = null
          if (entry.startedAt !== null) {
            entry.remainingMs = Math.max(0, entry.remainingMs - (now - entry.startedAt))
            entry.startedAt = null
          }
        }
      } else if (entry.timer === null) {
        const delay = entry.remainingMs
        entry.startedAt = now
        entry.timer = setTimeout(() => {
          timers.delete(notice.id)
          session.dismissNotice(notice.id)
        }, delay)
      }
    }
  }, [notices, session, expanded])

  useEffect(() => {
    const timers = timersRef.current
    return () => {
      for (const entry of timers.values()) {
        if (entry.timer !== null) clearTimeout(entry.timer)
      }
      timers.clear()
    }
  }, [])

  if (notices.length === 0) return null
  // The same warning fired twice in a row is one thing to read, not two.
  const latest = new Map<string, typeof notices[number]>()
  for (const notice of notices) {
    const key = JSON.stringify([notice.kind, notice.text, notice.detail])
    if (!latest.has(key)) latest.set(key, notice)
  }
  return (
    <div className="toasts" role="status" aria-live="polite">
      {[...latest.values()].slice(0, 3).map((notice) => (
        <div key={notice.id} className={`toast is-${notice.kind}`}>
          <span>{notice.text}{notice.kind !== 'info' && notice.detail && <ErrorDetailsButton error={notice.detail} summary={notice.text} onOpenChange={open => setExpanded(current => {
            const next = new Set([...current].filter(id => notices.some(notice => notice.id === id)))
            if (open) next.add(notice.id); else next.delete(notice.id)
            return next
          })} />}</span>
          <button type="button" className="toast-dismiss" aria-label="关闭提示" onClick={() => session.dismissNotice(notice.id)}><Icon name="close" /></button>
        </div>
      ))}
    </div>
  )
}
