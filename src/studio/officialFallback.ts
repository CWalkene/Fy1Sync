import type { PlaybackRecoveryPhase, SessionSnapshot } from '../app/session'
import type { SourceRole } from '../core/types'

export type OfficialHealth = 'empty' | 'error' | 'reconnecting' | 'stalled' | 'loading' | 'healthy'

export type OfficialFallbackMode = 'fallback' | 'initial'

export type OfficialFallbackPhase = 'watching' | 'waiting' | 'syncing' | 'synced' | 'recovered' | 'failed'

export interface OfficialFallbackState {
  mode: OfficialFallbackMode
  phase: OfficialFallbackPhase
  /** Official preview visibility before switching, restored when returning to official. */
  restoreOfficialPreviewHidden: boolean
  /** Streamer camera overlay enabled state before switching. */
  restoreCamera: boolean
  /** Automatically switch main role back to official once recovery synchronization succeeds. */
  autoReturn: boolean
  /** Suppresses toasts and secondary preview popup for seamless background recovery. */
  silent: boolean
  /** Number of silent sync retries already attempted for this recovery cycle. */
  retryCount: number
  /** Prevents repeated automatic sync loops for the same cycle. */
  syncAttempted: boolean
  /** Official source revision when this cycle started; a new source retriggers initial sync. */
  officialRevision: number
}

export interface PreviewStatusBadge {
  text: string
  tone: 'busy' | 'ready' | 'warn' | 'idle'
}

/** Classifies whether a stream role is healthy or currently impaired (loading/stalled/reconnecting/failed). */
export function assessStreamHealth(snapshot: SessionSnapshot, role: SourceRole): OfficialHealth {
  const media = snapshot.media[role]
  if (media.status === 'empty') return 'empty'
  const buffer = snapshot.buffers[role]
  if (media.status === 'error' || buffer?.state === 'failed') return 'error'
  if (buffer?.state === 'reconnecting') return 'reconnecting'
  if (snapshot.playbackDiagnostics[role]?.ongoing || media.buffering || buffer?.state === 'stalled') {
    return 'stalled'
  }
  if (media.status === 'loading' || buffer?.state === 'starting' || buffer?.state === 'buffering') {
    return 'loading'
  }
  return 'healthy'
}

/** Classifies whether the official picture is healthy or currently impaired (loading/stalled/reconnecting/failed). */
export function assessOfficialHealth(snapshot: SessionSnapshot): OfficialHealth {
  return assessStreamHealth(snapshot, 'official')
}

export function isOfficialUnhealthy(health: OfficialHealth): boolean {
  return health === 'error' || health === 'reconnecting' || health === 'stalled' || health === 'loading'
}

export function shouldAutoFallbackHealth(health: OfficialHealth): boolean {
  return health === 'error' || health === 'reconnecting' || health === 'stalled'
}

export function cameraActivateHint(health: OfficialHealth): string {
  switch (health) {
    case 'error': return '画面加载失败 · 点击切到解说'
    case 'reconnecting': return '画面重连中 · 点击切到解说'
    case 'stalled': return '画面卡顿 · 点击切到解说'
    case 'loading': return '画面加载中 · 点击切到解说'
    default: return '点击切到解说画面'
  }
}

export function fallbackPreviewBadge(
  phase: OfficialFallbackPhase,
  health: OfficialHealth,
  mode: OfficialFallbackMode = 'fallback',
  recoveryPhase?: PlaybackRecoveryPhase,
  autoReturn = false,
): PreviewStatusBadge | null {
  switch (health) {
    case 'error': return { text: '画面加载失败', tone: 'warn' }
    case 'reconnecting': return { text: '画面重连中…', tone: 'busy' }
    case 'stalled': return { text: '画面缓冲中…', tone: 'busy' }
    case 'loading': return { text: '画面加载中…', tone: 'busy' }
    case 'empty': return null
    case 'healthy': break
  }
  if (mode === 'initial') {
    switch (phase) {
      case 'waiting': return { text: '画面已就绪，准备同步…', tone: 'busy' }
      case 'syncing': return { text: '正在同步，完成后切换…', tone: 'busy' }
      case 'synced': return { text: '已同步 · 切换中…', tone: 'ready' }
      case 'failed': return { text: '同步未完成 · 点击切换', tone: 'warn' }
      case 'recovered': return { text: '已就绪 · 点击切换', tone: 'ready' }
      case 'watching': return { text: '点击切至画面', tone: 'idle' }
    }
  }
  switch (phase) {
    case 'waiting':
      if (recoveryPhase === 'catching-up') return { text: '正在追赶最新画面…', tone: 'busy' }
      if (recoveryPhase === 'stabilizing') return { text: '等待画面缓冲稳定…', tone: 'busy' }
      if (recoveryPhase === 'waiting') return { text: '等待画面恢复稳定…', tone: 'busy' }
      return { text: '已恢复，准备同步…', tone: 'busy' }
    case 'syncing': return { text: autoReturn ? '已恢复，同步后切回…' : '已恢复，同步中…', tone: 'busy' }
    case 'synced': return { text: autoReturn ? '已同步 · 切回中…' : '已同步 · 点击切回', tone: 'ready' }
    case 'recovered':
    case 'failed': return { text: '已恢复 · 点击切回', tone: 'ready' }
    case 'watching': return { text: '点击切回画面', tone: 'idle' }
  }
}
