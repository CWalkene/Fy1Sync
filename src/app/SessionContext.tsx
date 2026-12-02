/**
 * React's view of the session.
 *
 * `useSyncExternalStore` is the right primitive here rather than state-in-a-provider:
 * the session already is an external store with a `subscribe`/`getSnapshot` pair, and
 * it emits changes from media events that React did not initiate. Using the official
 * hook means a change arriving mid-render is torn-read safe, which a `useEffect` +
 * `setState` bridge would not be.
 */

import { createContext, useCallback, useContext, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { Session, type SessionSnapshot } from './session'

const SessionContext = createContext<Session | null>(null)

export function SessionProvider({
  session,
  children,
}: {
  session: Session
  children: ReactNode
}): ReactNode {
  return <SessionContext.Provider value={session}>{children}</SessionContext.Provider>
}

export function useOptionalSession(): Session | null {
  return useContext(SessionContext)
}

export function useSession(): Session {
  const session = useContext(SessionContext)
  if (!session) throw new Error('useSession 必须在 SessionProvider 内使用')
  return session
}

export function useSessionSnapshot(): SessionSnapshot {
  const session = useSession()
  const subscribe = useCallback(
    (onChange: () => void) => session.subscribe(() => onChange()),
    [session],
  )
  const getSnapshot = useCallback(() => session.snapshot, [session])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useSessionSelector<T>(
  selector: (snapshot: SessionSnapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const session = useSession()
  const selectorRef = useRef(selector)
  const isEqualRef = useRef(isEqual)
  selectorRef.current = selector
  isEqualRef.current = isEqual

  const cacheRef = useRef<{
    hasValue: boolean
    snapshot: SessionSnapshot | null
    selector: ((snapshot: SessionSnapshot) => T) | null
    value: T
  }>({
    hasValue: false,
    snapshot: null,
    selector: null,
    value: undefined as T,
  })

  const subscribe = useCallback(
    (onChange: () => void) => session.subscribe(() => onChange()),
    [session],
  )

  const getSnapshot = useCallback((): T => {
    const snapshot = session.snapshot
    const currentSelector = selectorRef.current
    const cache = cacheRef.current
    if (cache.hasValue && cache.snapshot === snapshot && cache.selector === currentSelector) {
      return cache.value
    }
    const nextValue = currentSelector(snapshot)
    if (cache.hasValue && isEqualRef.current(cache.value, nextValue)) {
      cache.snapshot = snapshot
      cache.selector = currentSelector
      return cache.value
    }
    cache.hasValue = true
    cache.snapshot = snapshot
    cache.selector = currentSelector
    cache.value = nextValue
    return nextValue
  }, [session])

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
