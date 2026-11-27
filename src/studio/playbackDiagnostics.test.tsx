import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { Session, type SessionSnapshot } from '../app/session'
import type { AutoSyncRunResult } from '../sync/autoSync'
import { AutoAlign } from './sync'

let session: Session
let snapshot: SessionSnapshot
vi.mock('../app/SessionContext', () => ({ useSession: () => session, useSessionSnapshot: () => snapshot }))

beforeEach(() => {
  vi.useFakeTimers()
  session = new Session({ createSampler: () => null })
  const initial = session.flush()
  snapshot = { ...initial, autoSync: { ...initial.autoSync, ready: true }, media: {
    official: { ...initial.media.official, status: 'ready' },
    commentary: { ...initial.media.commentary, status: 'ready' },
  } }
  vi.spyOn(session, 'snapshot', 'get').mockImplementation(() => snapshot)
})
afterEach(() => { session.dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('playback recovery status in align menu', () => {
  it.each(['stall', 'reconnect'] as const)('surfaces %s evidence only inside the opened align menu without a dock banner', kind => {
    snapshot.playbackRecovery = { kind, driftSeconds: kind === 'stall' ? 2 : null }
    const sync = vi.spyOn(session, 'syncNow').mockResolvedValue({} as AutoSyncRunResult)
    const { container } = render(<AutoAlign />)
    expect(container.querySelector('.prompt')).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '对齐选项' }))
    expect(screen.getByRole('status')).toHaveTextContent(kind === 'stall'
      ? '最近发生卡顿，两路可能偏差约 2.0 秒' : '最近发生重连，两路可能已有偏差')
    fireEvent.click(screen.getByRole('button', { name: '自动对齐' }))
    expect(sync).toHaveBeenCalledTimes(1)
  })

  it('shows staged recovery progress inside the opened align menu when active', () => {
    snapshot.playbackRecovery = { kind: 'stall', driftSeconds: 2, phase: 'stabilizing' }
    render(<AutoAlign />)
    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '对齐选项' }))
    expect(screen.getByRole('status')).toHaveTextContent('视频流已更新到最新，等待缓冲稳定…')
  })

  it('omits recovery status when no drift or recovery is recorded', () => {
    render(<AutoAlign />)
    fireEvent.click(screen.getByRole('button', { name: '对齐选项' }))
    expect(screen.getByRole('status')).not.toHaveTextContent(/最近发生卡顿|最近发生重连/)
  })
})
