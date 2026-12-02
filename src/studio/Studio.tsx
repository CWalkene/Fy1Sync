/**
 * The player: one picture, edge to edge, with everything else out of the way until the
 * pointer moves.
 *
 * Like the page it replaces, it never renders a `<video>`: both elements belong to
 * `MediaEngine`, and the mounts below are containers it moves them into, so swapping the
 * big picture and the small one relocates live elements instead of remounting them.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { useChromeInsets, useDockFold, useFullscreen, useMediaMount, useOverlayVisibility, usePublishedHeight } from '../app/hooks'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { isControlShortcutCode, SEEK_SHORTCUT_STEPS, shortcutActionFor, shortcutTitle, type ShortcutAction } from '../app/shortcuts'
import { useCamera } from '../app/useCamera'
import { isCommercialBreakActive, TWITCH_COMMERCIAL_BREAK_NOTICE } from '../core/commercialBreak'
import { SOURCE_ROLES, type SourceRole } from '../core/types'
import { CameraOverlay } from '../ui/CameraOverlay'
import type { StageInsets } from '../ui/floatingWindow'
import { INITIAL_UPSCALE_STATE } from '../ui/useCameraUpscale'
import { CameraButton } from './CameraButton'
import { CameraFraming } from './CameraFraming'
import { CaptureControls } from './capture/Capture'
import { ChatDrawer } from './ChatDrawer'
import { ComposerProvider } from './composer'
import { PlatformComposerProvider } from './platformComposerContext'
import { DanmakuActionsProvider } from './danmakuActions'
import { DanmakuPanel } from './DanmakuPanel'
import { DanmakuStage } from './DanmakuStage'
import { usePlaybackHeartbeat } from './insights/RoomInsights'
import { Intake } from './Intake'
import { Icon, popoverTrigger } from './kit'
import { PipButton } from './PipButton'
import { CastButton } from './CastButton'
import { clearPreviewWindow, loadPreviewWindow, PreviewPip } from './PreviewPip'
import {
  assessOfficialHealth,
  assessStreamHealth,
  cameraActivateHint,
  fallbackPreviewBadge,
  isOfficialUnhealthy,
  shouldAutoFallbackHealth,
  type OfficialFallbackState,
} from './officialFallback'
import type { RecordsTab } from './records/DanmakuRecords'
import { ScheduleSheet } from './schedule/ScheduleSheet'
import { prefetchSchedule } from './schedule/store'
import { ErrorText } from '../ui/ErrorDetails'
import { setNoticeSink, syncLiveNotices } from './douyu/followingNotices'
import { SettingsSheet, type SettingsSection, type SettingsTarget } from './SettingsSheet'
import { SourceChip } from './SourceChip'
import { ROLE_LABEL, SourceLoaderProvider, useSourceLoader } from './sources'
import { ADD_STREAM_POPOVER, ExtraStreams } from './streams/ExtraStreams'
import { AutoAlign, HuyaFallbackPrompt, nudgeStepFor, startAutoAlign, SyncCapsule, useNudge } from './sync'
import { PeerSyncControl } from './peerSync'
import { useComposer } from './composer'
import { Toasts } from './Toasts'
import { QualityMenu } from './QualityMenu'
import { DanmakuSwitch, PlayButton, Timeline, Volumes } from './transport'
import './studio.css'
import { remember, remembered } from '../app/remembered'
import { EmbeddedLoginOverlay, useEmbeddedLoginState } from './login/EmbeddedLogin'
import { Favorites } from './favorites/Favorites'
import { useDouyuLottery } from './douyu/douyuLottery'
import { usePlatformRoomActivities } from './PlatformRoomActivities'

const ZERO_INSETS: StageInsets = { top: 0, bottom: 0 }

export function Studio(): React.ReactNode {
  const [settingsAt, setSettingsAt] = useState<SettingsTarget | null>(null)
  return (
    <SourceLoaderProvider onOpenSettings={setSettingsAt}>
      <ComposerProvider>
        <PlatformComposerProvider>
          <StudioView settingsAt={settingsAt} setSettingsAt={setSettingsAt} />
        </PlatformComposerProvider>
      </ComposerProvider>
    </SourceLoaderProvider>
  )
}

function StudioView({ settingsAt, setSettingsAt }: {
  settingsAt: SettingsTarget | null
  setSettingsAt: React.Dispatch<React.SetStateAction<SettingsTarget | null>>
}): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const platformRooms = usePlatformRoomActivities()
  const officialStatus = snapshot.media.official.status
  const officialPlatform = snapshot.media.official.descriptor?.platform
  const commentaryStatus = snapshot.media.commentary.status
  const commentaryPlatform = snapshot.media.commentary.descriptor?.platform
  const restrictedChatSources = useMemo(() => SOURCE_ROLES.filter(role => {
    const status = role === 'official' ? officialStatus : commentaryStatus
    const platform = role === 'official' ? officialPlatform : commentaryPlatform
    return status === 'ready' && (platform === 'youtube' || platform === 'twitch')
  }), [officialStatus, officialPlatform, commentaryStatus, commentaryPlatform])
  const chatRoom = snapshot.danmaku.room
  const douyuRoom = chatRoom && /^[1-9][0-9]{0,11}$/.test(chatRoom) ? chatRoom : null
  const lottery = useDouyuLottery(douyuRoom, snapshot.danmaku.connected, {
    read: room => apiClient.feature('getDouyuLottery', { room }),
    openOfficialRoom: (room, activityId) => apiClient.feature('openDouyuLotteryRoom', { room, activityId }),
    notify: text => {
      const id = session.notice('info', text)
      return () => session.dismissNotice(id)
    },
  })
  useLayoutEffect(() => {
    session.setDouyuLotteryCommandMatcher(lottery.matchCommand)
    return () => session.setDouyuLotteryCommandMatcher(null)
  }, [session, lottery.matchCommand])
  const embeddedLogin = useEmbeddedLoginState()
  const root = useRef<HTMLDivElement | null>(null)
  const fullscreen = useFullscreen(root)
  const camera = useCamera()
  const [cameraUpscale, setCameraUpscale] = useState(INITIAL_UPSCALE_STATE)
  const nudge = useNudge()
  const [intake, setIntake] = useState(false)
  const [favorites, setFavorites] = useState(false)
  // The gear reopens 设置 where it was left; links that name a section go there.
  const openSettings = useCallback((section?: SettingsSection, account?: SettingsTarget['account']) =>
    setSettingsAt({ section: section ?? remembered<SettingsSection>('settings:section') ?? 'general', ...(account ? { account } : {}) }), [])
  const [tuning, setTuning] = useState(false)
  const [framing, setFraming] = useState(false)
  const [previewHiddenByRole, setPreviewHiddenByRole] = useState<Record<SourceRole, boolean>>({
    official: false,
    commentary: true,
  })
  const setRolePreviewHidden = useCallback((role: SourceRole, hidden: boolean) => {
    setPreviewHiddenByRole((prev) => (prev[role] === hidden ? prev : { ...prev, [role]: hidden }))
  }, [])
  const [previewPlaced, setPreviewPlaced] = useState(() => loadPreviewWindow() !== null)
  const [previewResetToken, setPreviewResetToken] = useState(0)
  const resetPreviewWindow = useCallback((role: SourceRole) => {
    clearPreviewWindow()
    setPreviewPlaced(false)
    setPreviewResetToken((token) => token + 1)
    setRolePreviewHidden(role, false)
  }, [setRolePreviewHidden])
  const toggleOtherPreview = useCallback(() => {
    const currentOther: SourceRole = session.snapshot.mainRole === 'official' ? 'commentary' : 'official'
    if (session.snapshot.media[currentOther].status === 'empty') return
    setPreviewHiddenByRole((prev) => ({ ...prev, [currentOther]: !prev[currentOther] }))
  }, [session])
  const [officialFallback, setOfficialFallback] = useState<OfficialFallbackState | null>(null)
  const officialFallbackRef = useRef<OfficialFallbackState | null>(null)
  officialFallbackRef.current = officialFallback
  const fallbackSyncRun = useRef(0)
  const fallbackSyncOwned = useRef(false)
  const fallbackActivated = useRef(false)
  const [officialEverReady, setOfficialEverReady] = useState(() => snapshot.media.official.status === 'ready')
  useEffect(() => {
    if (snapshot.media.official.status === 'ready') setOfficialEverReady(true)
    else if (snapshot.media.official.status === 'empty') setOfficialEverReady(false)
  }, [snapshot.media.official.status])
  const autoFallbackUnhealthySince = useRef<number | null>(null)
  const [manualReturnWhileUnhealthy, setManualReturnWhileUnhealthy] = useState(false)
  const manualReturnWhileUnhealthyRef = useRef(false)
  const markManualReturnWhileUnhealthy = useCallback((value: boolean) => {
    manualReturnWhileUnhealthyRef.current = value
    setManualReturnWhileUnhealthy(value)
  }, [])
  const [addingStream, setAddingStream] = useState(false)
  // 赛程 opens over 添加直播间 or the player and closes back to whichever is behind it.
  const [scheduleFrom, setScheduleFrom] = useState<'intake' | 'source' | null>(null)
  const scheduleOpen = scheduleFrom !== null
  const openRecords = useCallback((tab: RecordsTab, uid?: string) => setSettingsAt({ section: 'records', records: { tab, uid } }), [])
  const loader = useSourceLoader()
  const composer = useComposer()
  usePlaybackHeartbeat()
  const theater = useRef<HTMLDivElement | null>(null)
  const topbar = useRef<HTMLElement | null>(null)
  const primary = useRef<HTMLDivElement | null>(null)
  const dock = useRef<HTMLElement | null>(null)
  // The picture-in-picture, the danmaku panel and the local gift effects all keep clear of
  // the dock, whose height changes as it folds into two rows on a narrow window.
  usePublishedHeight(dock, theater, '--bar-clearance')
  const chromeInsets = useChromeInsets(topbar, dock)
  const dockRow = useRef<HTMLDivElement | null>(null)
  const dockFold = useDockFold(dockRow)
  // The bars stay while the pointer rests on them, still or not.
  const [onChrome, setOnChrome] = useState(false)
  const chromeHover = { onPointerEnter: () => setOnChrome(true), onPointerLeave: () => setOnChrome(false) }
  useEffect(() => {
    const node = theater.current
    if (!node) return
    // Closing a top-layer popover under the pointer hides the child without firing pointerleave on its bar.
    const syncHover = (event: Event): void => {
      if ((event as ToggleEvent).newState === 'closed' && !topbar.current?.matches(':hover') && !dock.current?.matches(':hover')) {
        setOnChrome(false)
      }
    }
    node.addEventListener('toggle', syncHover, true)
    return () => node.removeEventListener('toggle', syncHover, true)
  }, [])

  const switchingQuality = snapshot.qualityBusy.official || snapshot.qualityBusy.commentary
  const busyChrome = favorites || intake || tuning || settingsAt !== null || addingStream || scheduleOpen || onChrome || switchingQuality || embeddedLogin !== null
  const chrome = useOverlayVisibility(3200, !snapshot.playing || busyChrome)
  const isSilentShortcutKey = (event: React.KeyboardEvent<HTMLElement>): boolean => {
    if (!snapshot.settings.shortcutsEnabled || embeddedLogin || event.defaultPrevented || event.altKey || event.metaKey) return false
    const target = event.target
    if (target instanceof Element && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), dialog, [role="dialog"], [role="alertdialog"]')) return false
    const isStandaloneCtrl = isControlShortcutCode(event.code) && !event.shiftKey
    if (event.ctrlKey && !isStandaloneCtrl) return false
    const action = shortcutActionFor(snapshot.settings.shortcuts, event.code)
    return action === 'autoAlign' || action === 'togglePreview'
  }
  // The drawer is the room's chat; with no room there is nothing to hold it open for.
  const hasRoom = snapshot.danmaku.connected || snapshot.danmaku.room !== null || platformRooms.hasBilibili || restrictedChatSources.length > 0
  const hasSidebar = hasRoom
  const chatOpen = snapshot.settings.sidebarVisible && hasSidebar
  const setChat = useCallback((open: boolean) => session.updateSettings({ sidebarVisible: open }), [session])

  const mainRole = snapshot.mainRole
  const otherRole: SourceRole = mainRole === 'official' ? 'commentary' : 'official'
  const mainMedia = snapshot.media[mainRole]
  const otherMedia = snapshot.media[otherRole]
  const previewHidden = previewHiddenByRole[otherRole]
  const officialRevision = session.sourceRevision('official')
  const officialHealth = assessOfficialHealth(snapshot)
  const officialUnhealthy = isOfficialUnhealthy(officialHealth)
  const commentaryHealthy = assessStreamHealth(snapshot, 'commentary') === 'healthy'
  const officialRecoveryPending = snapshot.playbackRecovery !== null && snapshot.playbackRecovery.role !== 'commentary'
  const officialAutoSyncRunning = snapshot.autoSync.phase !== 'idle' && snapshot.autoSync.phase !== 'done' && snapshot.autoSync.phase !== 'failed'

  useEffect(() => {
    if (!officialUnhealthy || mainRole !== 'official') {
      markManualReturnWhileUnhealthy(false)
    }
  }, [mainRole, markManualReturnWhileUnhealthy, officialUnhealthy])

  const restoreOfficialFromFallback = useCallback((state: OfficialFallbackState, notice?: string) => {
    fallbackSyncRun.current++
    fallbackSyncOwned.current = false
    fallbackActivated.current = false
    session.cancelOfficialFallbackRecovery()
    setRolePreviewHidden('official', state.restoreOfficialPreviewHidden)
    if (state.restoreCamera && camera.config && !camera.config.enabled) {
      camera.setEnabled(true)
    }
    setOfficialFallback(null)
    session.setMainRole('official')
    if (notice) session.notice('info', notice)
  }, [camera, session, setRolePreviewHidden])

  const enterOfficialFallback = useCallback((options?: { auto?: boolean }) => {
    const latest = session.snapshot
    if (latest.mainRole !== 'official' || latest.media.official.status === 'empty') return
    const health = assessOfficialHealth(latest)
    const recovery = latest.playbackRecovery
    const needsSync = isOfficialUnhealthy(health) || (recovery !== null && recovery.role !== 'commentary')
    fallbackSyncRun.current++
    fallbackSyncOwned.current = false
    fallbackActivated.current = false
    autoFallbackUnhealthySince.current = null
    const silent = Boolean(options?.auto)
    setOfficialFallback({
      mode: 'fallback',
      phase: needsSync ? 'waiting' : 'watching',
      restoreOfficialPreviewHidden: previewHiddenByRole.official,
      restoreCamera: Boolean(camera.config?.enabled),
      autoReturn: Boolean(silent || needsSync),
      silent,
      retryCount: 0,
      syncAttempted: false,
      officialRevision: session.sourceRevision('official'),
    })
    setRolePreviewHidden('official', silent)
    if (needsSync) session.beginOfficialFallbackRecovery()
    session.setMainRole('commentary')
  }, [camera.config?.enabled, previewHiddenByRole.official, session, setRolePreviewHidden])

  const handlePreviewSwap = useCallback(() => {
    if (officialFallback && mainRole === 'commentary' && otherRole === 'official') {
      if (isOfficialUnhealthy(assessOfficialHealth(session.snapshot))) {
        markManualReturnWhileUnhealthy(true)
      }
      restoreOfficialFromFallback(officialFallback)
      return
    }
    if (mainRole === 'official' && (officialUnhealthy || officialRecoveryPending)) {
      enterOfficialFallback()
      return
    }
    session.swapRoles()
  }, [enterOfficialFallback, mainRole, markManualReturnWhileUnhealthy, officialFallback, officialRecoveryPending, officialUnhealthy, otherRole, restoreOfficialFromFallback, session])

  const autoFallbackEligible = mainRole === 'official'
    && !officialFallback
    && officialEverReady
    && snapshot.playing
    && !snapshot.qualityBusy.official
    && !snapshot.offsetBusy
    && !officialAutoSyncRunning
    && !manualReturnWhileUnhealthy
    && commentaryHealthy
    && shouldAutoFallbackHealth(officialHealth)
  const autoFallbackConfirmed = officialHealth === 'error'
    || officialHealth === 'reconnecting'
    || Boolean(snapshot.playbackDiagnostics.official?.ongoing)
    || snapshot.buffers.official?.state === 'stalled'

  useEffect(() => {
    if (!autoFallbackEligible) {
      autoFallbackUnhealthySince.current = null
      return
    }
    const now = Date.now()
    autoFallbackUnhealthySince.current ??= now
    const targetDelayMs = autoFallbackConfirmed ? 250 : 1500
    const remainingMs = Math.max(0, targetDelayMs - (now - autoFallbackUnhealthySince.current))
    const timer = setTimeout(() => {
      const latest = session.snapshot
      if (
        latest.mainRole !== 'official'
        || officialFallbackRef.current !== null
        || !latest.playing
        || latest.qualityBusy.official
        || latest.offsetBusy
        || (latest.autoSync.phase !== 'idle' && latest.autoSync.phase !== 'done' && latest.autoSync.phase !== 'failed')
        || manualReturnWhileUnhealthyRef.current
        || assessStreamHealth(latest, 'commentary') !== 'healthy'
        || !shouldAutoFallbackHealth(assessOfficialHealth(latest))
      ) return
      enterOfficialFallback({ auto: true })
    }, remainingMs)
    return () => clearTimeout(timer)
  }, [autoFallbackConfirmed, autoFallbackEligible, enterOfficialFallback, session])

  useEffect(() => {
    if (!officialFallback) return
    if (snapshot.media.official.status === 'empty' || snapshot.media.commentary.status === 'empty') {
      fallbackSyncRun.current++
      fallbackSyncOwned.current = false
      fallbackActivated.current = false
      session.cancelOfficialFallbackRecovery()
      setOfficialFallback(null)
      return
    }
    if (mainRole !== 'commentary') {
      // Wait for Session's microtask notification to deliver mainRole='commentary' right after switching.
      if (!fallbackActivated.current) return
      if (isOfficialUnhealthy(assessOfficialHealth(session.snapshot))) {
        markManualReturnWhileUnhealthy(true)
      }
      fallbackSyncRun.current++
      fallbackSyncOwned.current = false
      fallbackActivated.current = false
      session.cancelOfficialFallbackRecovery()
      setOfficialFallback(null)
      return
    }
    fallbackActivated.current = true
    if (officialFallback.mode === 'initial' && officialFallback.officialRevision !== officialRevision) {
      fallbackSyncRun.current++
      fallbackSyncOwned.current = false
      setOfficialFallback((prev) => (prev ? { ...prev, phase: 'waiting', syncAttempted: false, officialRevision } : null))
      return
    }
    if (officialUnhealthy) {
      // Avoid aborting an in-flight sync run due to transient seek buffering; its completion handler re-checks health.
      if (fallbackSyncOwned.current && officialFallback.phase === 'syncing' && officialHealth !== 'error' && officialHealth !== 'reconnecting') {
        return
      }
      if (
        (officialFallback.mode === 'fallback' && (officialFallback.phase !== 'waiting' || officialFallback.syncAttempted))
        || (officialFallback.mode === 'initial' && officialFallback.phase === 'syncing')
      ) {
        fallbackSyncRun.current++
        fallbackSyncOwned.current = false
        if (officialFallback.mode === 'fallback') session.beginOfficialFallbackRecovery()
        setOfficialFallback((prev) => (prev ? { ...prev, phase: 'waiting', syncAttempted: false } : null))
      }
      return
    }
    if (officialFallback.mode === 'fallback' && officialFallback.phase === 'watching' && officialRecoveryPending) {
      session.beginOfficialFallbackRecovery()
      setOfficialFallback((prev) => (prev ? { ...prev, phase: 'waiting', syncAttempted: false } : null))
      return
    }
    if (officialFallback.phase === 'waiting' && officialAutoSyncRunning) {
      fallbackSyncOwned.current = false
      setOfficialFallback((prev) => (prev ? { ...prev, phase: 'syncing', syncAttempted: true } : null))
      return
    }
    if (officialFallback.phase === 'syncing' && !officialAutoSyncRunning && !fallbackSyncOwned.current) {
      const result = snapshot.autoSync.lastResult
      const synced = snapshot.autoSync.phase === 'done' && Boolean(result?.applied && !result.dryRun && !result.failure)
      if (officialFallback.mode === 'initial') {
        if (synced) {
          restoreOfficialFromFallback(officialFallback, '已自动对齐，已切换至画面流')
        } else {
          setOfficialFallback((prev) => (prev ? { ...prev, phase: 'failed', syncAttempted: true } : null))
        }
        return
      }
      if (synced && officialFallback.autoReturn) {
        restoreOfficialFromFallback(officialFallback)
        return
      }
      setOfficialFallback((prev) => (prev ? { ...prev, phase: synced ? 'synced' : 'recovered', syncAttempted: true } : null))
      if (synced && !officialFallback.silent) session.notice('info', '官方画面已恢复并同步，点击小窗可切回')
      return
    }
    if (
      officialFallback.phase === 'waiting'
      && !officialFallback.syncAttempted
      && officialHealth === 'healthy'
      && (officialFallback.mode !== 'fallback' || session.isOfficialRecoveryReadyForSync())
      && snapshot.autoSync.ready
      && snapshot.playing
      && !officialAutoSyncRunning
      && !snapshot.offsetBusy
    ) {
      const runId = ++fallbackSyncRun.current
      const mode = officialFallback.mode
      const syncOptions = officialFallback.silent
        ? { silentSuccess: true, silentFailure: true }
        : { silentSuccess: true }
      fallbackSyncOwned.current = true
      setOfficialFallback((prev) => (prev ? { ...prev, phase: 'syncing', syncAttempted: true } : null))
      void session.syncNow(syncOptions).then((result) => {
        if (fallbackSyncRun.current !== runId) return
        fallbackSyncOwned.current = false
        const currentHealth = assessOfficialHealth(session.snapshot)
        if (isOfficialUnhealthy(currentHealth)) {
          if (mode === 'fallback') session.beginOfficialFallbackRecovery()
          setOfficialFallback((prev) => (prev ? { ...prev, phase: 'waiting', syncAttempted: false } : null))
          return
        }
        const synced = Boolean(result.applied && !result.dryRun && !result.failure)
        const currentFallback = officialFallbackRef.current
        if (mode === 'initial') {
          if (synced && currentFallback) {
            restoreOfficialFromFallback(currentFallback, '已自动对齐，已切换至画面流')
          } else {
            setOfficialFallback((prev) => (prev ? { ...prev, phase: 'failed', syncAttempted: true } : null))
          }
          return
        }
        if (synced && currentFallback?.autoReturn) {
          restoreOfficialFromFallback(currentFallback)
          return
        }
        setOfficialFallback((prev) => (prev ? { ...prev, phase: synced ? 'synced' : 'recovered', syncAttempted: true } : null))
        if (synced && !currentFallback?.silent) session.notice('info', '官方画面已恢复并同步，点击小窗可切回')
      }).catch(() => {
        if (fallbackSyncRun.current !== runId) return
        fallbackSyncOwned.current = false
        setOfficialFallback((prev) => (prev ? { ...prev, phase: mode === 'initial' ? 'failed' : 'recovered', syncAttempted: true } : null))
      })
    }
  }, [
    mainRole,
    markManualReturnWhileUnhealthy,
    officialAutoSyncRunning,
    officialFallback,
    officialHealth,
    officialRecoveryPending,
    officialRevision,
    officialUnhealthy,
    restoreOfficialFromFallback,
    session,
    snapshot.autoSync.lastResult,
    snapshot.autoSync.phase,
    snapshot.autoSync.ready,
    snapshot.media.commentary.status,
    snapshot.media.official.status,
    snapshot.offsetBusy,
    snapshot.playbackRecovery,
    snapshot.playing,
  ])

  const shouldRetrySilentFallbackSync = Boolean(
    officialFallback
    && officialFallback.mode === 'fallback'
    && officialFallback.silent
    && officialFallback.autoReturn
    && officialFallback.phase === 'recovered'
    && officialFallback.retryCount < 3
    && mainRole === 'commentary'
    && officialHealth === 'healthy'
    && snapshot.playing,
  )
  useEffect(() => {
    if (!shouldRetrySilentFallbackSync) return
    const timer = setTimeout(() => {
      setOfficialFallback((prev) => (
        prev && prev.phase === 'recovered' && prev.retryCount < 3
          ? { ...prev, phase: 'waiting', syncAttempted: false, retryCount: prev.retryCount + 1 }
          : prev
      ))
    }, 5000)
    return () => clearTimeout(timer)
  }, [shouldRetrySilentFallbackSync])

  const officialRecoveryPhase = snapshot.playbackRecovery?.role !== 'commentary' ? snapshot.playbackRecovery?.phase : undefined
  const previewStatusBadge = officialFallback && otherRole === 'official'
    ? fallbackPreviewBadge(officialFallback.phase, officialHealth, officialFallback.mode, officialRecoveryPhase, officialFallback.autoReturn)
    : null
  const mainCommercialBreak = isCommercialBreakActive({
    platform: mainMedia.descriptor?.platform,
    status: mainMedia.status,
    commercialBreak: snapshot.buffers[mainRole]?.commercialBreak,
    bufferSeconds: snapshot.buffers[mainRole]?.seconds,
    currentTime: mainMedia.currentTime,
    timebase: mainMedia.timebase,
  })
  const otherCommercialBreak = isCommercialBreakActive({
    platform: otherMedia.descriptor?.platform,
    status: otherMedia.status,
    commercialBreak: snapshot.buffers[otherRole]?.commercialBreak,
    bufferSeconds: snapshot.buffers[otherRole]?.seconds,
    currentTime: otherMedia.currentTime,
    timebase: otherMedia.timebase,
  })
  const [commercialDismissed, setCommercialDismissed] = useState(false)
  useEffect(() => {
    if (!mainCommercialBreak) setCommercialDismissed(false)
  }, [mainCommercialBreak, mainRole, mainMedia.descriptor?.url])
  const mountMain = useMediaMount(mainRole)
  const mountOther = useMediaMount(otherRole)
  const empty = snapshot.media.official.status === 'empty' && snapshot.media.commentary.status === 'empty'

  useEffect(() => { void session.boot() }, [session])
  // Read the schedule now so 赛程 opens on data instead of waiting for Liquipedia.
  useEffect(() => { prefetchSchedule() }, [])
  // A 开播提醒 left on survives a reload of this window: take it from main, and send its notices
  // to the toast line even while 关注 has not been opened.
  useEffect(() => {
    setNoticeSink((text) => session.notice('info', text))
    void syncLiveNotices()
  }, [session])
  // Suspend, never dispose: the session is shared with the scene editor route.
  useEffect(() => () => session.suspend(), [session])
  useEffect(() => {
    const media = session.snapshot.media
    // 添加直播间 greets a fresh start only; once the viewer is in the player, only its button
    // brings it back (not an empty side or a return from the editor).
    // `studio:entered` lives for the window, so it survives the editor round trip, not a reload.
    if (!remembered('studio:entered') && media.official.status === 'empty' && media.commentary.status === 'empty') setIntake(true)
  }, [session])

  const closeIntake = useCallback(() => { remember('studio:entered', true); setIntake(false) }, [])

  // One side alone belongs on the big screen, not in the corner over an empty picture.
  // When commentary takes the main slot first (or becomes ready while official is still
  // initially loading), wait for synchronization before switching mainRole back to official.
  const autoReturnRole = useRef<SourceRole | null>(null)
  const mainStatus = snapshot.media[mainRole].status
  const otherStatus = snapshot.media[otherRole].status
  useEffect(() => {
    if (mainStatus === 'empty' && otherStatus !== 'empty') {
      autoReturnRole.current = autoReturnRole.current === otherRole ? null : mainRole
      session.setMainRole(otherRole)
    } else if (
      mainRole === 'official'
      && mainStatus === 'loading'
      && !officialEverReady
      && !snapshot.qualityBusy.official
      && otherStatus === 'ready'
      && !officialFallback
    ) {
      autoReturnRole.current = null
      fallbackSyncRun.current++
      fallbackSyncOwned.current = false
      fallbackActivated.current = false
      setOfficialFallback({
        mode: 'initial',
        phase: 'waiting',
        restoreOfficialPreviewHidden: previewHiddenByRole.official,
        restoreCamera: false,
        autoReturn: true,
        silent: false,
        retryCount: 0,
        syncAttempted: false,
        officialRevision: session.sourceRevision('official'),
      })
      session.setMainRole('commentary')
    } else if (autoReturnRole.current !== null && otherStatus !== 'empty' && mainStatus !== 'empty') {
      const target = autoReturnRole.current
      autoReturnRole.current = null
      if (target === 'official' && mainRole === 'commentary') {
        fallbackSyncRun.current++
        fallbackSyncOwned.current = false
        fallbackActivated.current = true
        setOfficialFallback((prev) => prev ?? {
          mode: 'initial',
          phase: 'waiting',
          restoreOfficialPreviewHidden: previewHiddenByRole.official,
          restoreCamera: false,
          autoReturn: true,
          silent: false,
          retryCount: 0,
          syncAttempted: false,
          officialRevision: session.sourceRevision('official'),
        })
      } else if (target !== mainRole) {
        session.setMainRole(target)
      }
    }
  }, [mainRole, mainStatus, officialEverReady, officialFallback, otherRole, otherStatus, previewHiddenByRole.official, session, snapshot.qualityBusy.official])

  const pendingCtrlRef = useRef<{ code: string; action: ShortcutAction } | null>(null)
  const embeddedLoginOpenRef = useRef(false)
  embeddedLoginOpenRef.current = embeddedLogin !== null

  useEffect(() => {
    const cancelPendingCtrl = (): void => { pendingCtrlRef.current = null }
    const isBlockedTarget = (target: EventTarget | null): boolean =>
      target instanceof Element && Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), dialog, [role="dialog"], [role="alertdialog"]'))
    const runAction = (action: ShortcutAction, shiftKey: boolean): void => {
      const { smallStepSeconds, largeStepSeconds } = session.settings
      const step = nudgeStepFor(shiftKey, smallStepSeconds, largeStepSeconds)
      const seekStep = shiftKey ? SEEK_SHORTCUT_STEPS.shift : SEEK_SHORTCUT_STEPS.normal
      const seek = (seconds: number): void => {
        const role = session.snapshot.mainRole
        if (session.snapshot.media[role].status !== 'empty') void session.seekPlayback(role, seconds)
      }
      switch (action) {
        case 'togglePlayback': void session.togglePlaying(); break
        case 'seekBack': seek(-seekStep); break
        case 'seekForward': seek(seekStep); break
        case 'nudgeBack': nudge('late', step); break
        case 'nudgeForward': nudge('early', step); break
        case 'autoAlign': startAutoAlign(session); break
        case 'togglePreview': toggleOtherPreview(); break
        case 'toggleDanmaku': session.updateDanmakuSettings({ enabled: !session.settings.danmaku.enabled }); break
        case 'toggleSidebar': setChat(!session.settings.sidebarVisible); break
        case 'toggleFullscreen': fullscreen.toggle(); break
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      const pendingCtrl = pendingCtrlRef.current
      if (pendingCtrl) {
        if (event.code === pendingCtrl.code && event.repeat) return
        if (event.code !== pendingCtrl.code) pendingCtrlRef.current = null
      }
      if (isControlShortcutCode(event.code)) {
        // Standalone Ctrl triggers on keyup so Ctrl+C / Ctrl+wheel chords never fire it.
        if (!session.settings.shortcutsEnabled || embeddedLoginOpenRef.current || event.defaultPrevented || event.altKey || event.metaKey || event.shiftKey || event.repeat || isBlockedTarget(event.target)) return
        const action = shortcutActionFor(session.settings.shortcuts, event.code)
        if (action) pendingCtrlRef.current = { code: event.code, action }
        return
      }
      if (!session.settings.shortcutsEnabled || embeddedLoginOpenRef.current || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || isBlockedTarget(event.target)) return
      const action = shortcutActionFor(session.settings.shortcuts, event.code)
      if (!action) return
      event.preventDefault()
      runAction(action, event.shiftKey)
    }
    const onKeyUp = (event: KeyboardEvent): void => {
      const pending = pendingCtrlRef.current
      if (!pending) return
      pendingCtrlRef.current = null
      if (event.code !== pending.code || !session.settings.shortcutsEnabled || embeddedLoginOpenRef.current || event.defaultPrevented || event.altKey || event.metaKey || event.shiftKey || isBlockedTarget(event.target)) return
      runAction(pending.action, false)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('pointerdown', cancelPendingCtrl, true)
    window.addEventListener('wheel', cancelPendingCtrl, { capture: true, passive: true })
    window.addEventListener('blur', cancelPendingCtrl)
    document.addEventListener('visibilitychange', cancelPendingCtrl)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('pointerdown', cancelPendingCtrl, true)
      window.removeEventListener('wheel', cancelPendingCtrl, true)
      window.removeEventListener('blur', cancelPendingCtrl)
      document.removeEventListener('visibilitychange', cancelPendingCtrl)
    }
  }, [fullscreen, nudge, session, setChat, toggleOtherPreview])

  const closeChat = useCallback(() => setChat(false), [setChat])
  const closeSettings = useCallback(() => setSettingsAt(null), [setSettingsAt])
  const hideOtherPreview = useCallback(() => setRolePreviewHidden(otherRole, true), [otherRole, setRolePreviewHidden])
  const activateOfficialFallback = useCallback(() => enterOfficialFallback(), [enterOfficialFallback])
  const watchDouyuFromSettings = useCallback((room: string) => { void loader.loadInput('commentary', room, 'douyu') }, [loader])
  const fillFromSettings = useCallback((text: string) => { composer.fill(text); setChat(true) }, [composer, setChat])

  useEffect(() => {
    const ignoreFiles = (event: DragEvent): void => {
      if (!event.dataTransfer?.types.includes('Files') && !event.dataTransfer?.files.length) return
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('dragover', ignoreFiles, true)
    window.addEventListener('drop', ignoreFiles, true)
    return () => {
      window.removeEventListener('dragover', ignoreFiles, true)
      window.removeEventListener('drop', ignoreFiles, true)
    }
  }, [])

  return (
    <div
      className="studio"
      ref={root}
      data-chat={chatOpen ? 'open' : 'closed'}
    >
      <DanmakuActionsProvider onOpenRecords={openRecords}>
        <main className="theater" ref={theater} data-chrome={chrome.visible ? 'on' : 'off'} {...chrome.handlers}
          onPointerMove={(event) => {
            if (onChrome && !(event.target instanceof Element && event.target.closest('.topbar, .dock'))) setOnChrome(false)
            chrome.handlers.onPointerMove()
          }}
          onKeyDown={(event) => { if (!isSilentShortcutKey(event)) chrome.handlers.onKeyDown() }}>
          <header className="topbar" ref={topbar} {...chromeHover}>
            <div className="topbar-sources">
              <button type="button" className="icon-btn glass small" aria-label="解说收藏" title="解说收藏" onClick={() => setFavorites(true)}><Icon name="star" /></button>
              {SOURCE_ROLES.map((role) => (
                <SourceChip key={role} role={role}
                  onSchedule={role === 'official' ? () => setScheduleFrom('source') : undefined}
                  onShowPreview={role === 'official' && previewHiddenByRole.official && role === otherRole && snapshot.media[role].status !== 'empty'
                    ? () => setRolePreviewHidden('official', false) : null}
                  previewToggle={role === otherRole && snapshot.media[role].status !== 'empty'
                    ? {
                        visible: !previewHiddenByRole[role],
                        onChange: (visible) => setRolePreviewHidden(role, !visible),
                        canReset: previewPlaced || previewHiddenByRole[role],
                        onReset: () => resetPreviewWindow(role),
                      }
                    : null} />
              ))}
              <button type="button" className="icon-btn glass small"
                {...popoverTrigger(ADD_STREAM_POPOVER, addingStream, () => setAddingStream((open) => !open))}
                aria-label="同屏观看其他直播间" title="同屏观看其他直播间">
                <Icon name="plus" />
              </button>
            </div>
            {/* With the chat open, 设置 lives in its header; without it, here. */}
            {!chatOpen && (
              <div className="topbar-tools">
                {hasSidebar && (
                  <button type="button" className="icon-btn glass" onClick={() => setChat(true)} aria-label="展开弹幕" title={shortcutTitle('弹幕列表', snapshot.settings.shortcuts.toggleSidebar, snapshot.settings.shortcutsEnabled)}>
                    <Icon name="chat" />
                  </button>
                )}
                <button type="button" className="icon-btn glass" onClick={() => openSettings()} aria-label="设置" title="设置">
                  <Icon name="gear" />
                </button>
              </div>
            )}
          </header>

          <ExtraStreams adding={addingStream} onAddingChange={setAddingStream} primaryRef={primary} safeInsets={chromeInsets}>
            {(split) => {
              const stageInsets = split ? ZERO_INSETS : chromeInsets
              return <>
                <div className="theater-main" ref={mountMain} data-role={mainRole} />
                <DanmakuStage onReply={() => setChat(true)} />
                {mainCommercialBreak && !commercialDismissed && (
                  <div className="commercial-banner" role="status" aria-live="polite">
                    <span className="commercial-dot" aria-hidden="true" />
                    <span>{TWITCH_COMMERCIAL_BREAK_NOTICE}</span>
                    <button type="button" aria-label="关闭广告提示" onClick={() => setCommercialDismissed(true)}>
                      <Icon name="close" />
                    </button>
                  </div>
                )}
                {mainRole === 'official' && camera.available && camera.config && (
                  <CameraOverlay
                    key={camera.room}
                    config={camera.config}
                    onWindow={camera.setWindow}
                    stageRef={primary}
                    fitStage={split}
                    safeInsets={stageInsets}
                    onUpscaleState={setCameraUpscale}
                    onActivate={snapshot.media.official.status !== 'empty' ? activateOfficialFallback : undefined}
                    attention={officialUnhealthy}
                    activateHint={cameraActivateHint(officialHealth)}
                  />
                )}

                {snapshot.media[otherRole].status !== 'empty' && !previewHidden ? (
                  <PreviewPip
                    role={otherRole}
                    mountRef={mountOther}
                    stageRef={primary}
                    fitStage={split}
                    safeInsets={stageInsets}
                    resetToken={previewResetToken}
                    commercialBreak={otherCommercialBreak}
                    statusBadge={previewStatusBadge}
                    onSwap={handlePreviewSwap}
                    onHide={hideOtherPreview}
                    onPlacedChange={setPreviewPlaced}
                  />
                ) : (
                  // The other element still needs a parent while hidden, or it would be detached.
                  <span className="pip-parked" ref={mountOther} aria-hidden="true" />
                )}

                {empty && !intake && (
                  <div className="theater-empty">
                    <button type="button" className="btn-glass" onClick={() => setIntake(true)}>添加直播间</button>
                  </div>
                )}
              </>
            }}
          </ExtraStreams>

          <Toasts />
          {fullscreen.error && <p className="toast is-error floating-error" role="alert"><ErrorText error={fullscreen.errorDetail ?? fullscreen.error} message={fullscreen.error} /></p>}

          <footer className="dock" ref={dock} {...chromeHover}>
            <HuyaFallbackPrompt />
            <Timeline />
            <div className="dock-row" ref={dockRow} data-fold={dockFold}>
              <div className="dock-left">
                <PlayButton />
                <Volumes />
              </div>
              <div className="dock-center">
                <SyncCapsule />
                <AutoAlign onOpenFrameSettings={() => openSettings('frame-matching')} />
                <PeerSyncControl />
              </div>
              <div className="dock-right">
                <QualityMenu />
                {otherMedia.status !== 'empty' && (
                  <button
                    type="button"
                    className={`icon-btn ${!previewHidden ? 'is-on' : ''}`.trim()}
                    onClick={toggleOtherPreview}
                    aria-pressed={!previewHidden}
                    aria-label={previewHidden ? `显示${ROLE_LABEL[otherRole]}小画面` : `隐藏${ROLE_LABEL[otherRole]}小画面`}
                    title={shortcutTitle(
                      previewHidden ? `显示${ROLE_LABEL[otherRole]}小画面` : `隐藏${ROLE_LABEL[otherRole]}小画面`,
                      snapshot.settings.shortcuts.togglePreview,
                      snapshot.settings.shortcutsEnabled,
                    )}
                  >
                    <Icon name="subscreen" />
                  </button>
                )}
                <CameraButton camera={camera} onFrame={() => setFraming(true)} upscale={cameraUpscale} stageRef={primary} safeInsets={chromeInsets} />
                <CaptureControls source={() => session.engine.element(session.snapshot.mainRole)} />
                <PipButton />
                <CastButton />
                <DanmakuSwitch onTune={() => setTuning((open) => !open)} />
                <button type="button" className="icon-btn" onClick={fullscreen.toggle} aria-pressed={fullscreen.active}
                  aria-label={fullscreen.active ? '退出全屏' : '全屏'} title={shortcutTitle(fullscreen.active ? '退出全屏' : '全屏', snapshot.settings.shortcuts.toggleFullscreen, snapshot.settings.shortcutsEnabled)}>
                  <Icon name={fullscreen.active ? 'shrink' : 'expand'} />
                </button>
              </div>
            </div>
          </footer>

          {tuning && <DanmakuPanel stageRef={primary} onClose={() => setTuning(false)} />}
          {intake && <Intake onClose={closeIntake} onSchedule={() => setScheduleFrom('intake')} onFavorites={() => setFavorites(true)} />}
        </main>

        {chatOpen && (
          <ChatDrawer onClose={closeChat} onOpenSettings={openSettings} onOpenRecords={openRecords}
            douyuLottery={douyuRoom ? lottery : undefined} platformActivities={platformRooms.cards} restrictedChatSources={restrictedChatSources} />
        )}

        {favorites && <Favorites onClose={() => setFavorites(false)} />}
        {scheduleOpen && (
          <ScheduleSheet onWatch={(url) => void loader.loadInput('official', url)} onClose={() => setScheduleFrom(null)} />
        )}
        {settingsAt && (
          <SettingsSheet target={settingsAt} room={snapshot.danmaku.room} onClose={closeSettings}
            onWatch={watchDouyuFromSettings}
            onFill={fillFromSettings} />
        )}
        {framing && (
          <CameraFraming
            key={camera.room}
            initial={camera.config?.crop ?? null}
            onSave={(crop) => { camera.save(crop); setFraming(false) }}
            onRemove={camera.config ? () => {
              if (!camera.remove()) return false
              setFraming(false)
              return true
            } : null}
            onClose={() => setFraming(false)}
          />
        )}
        <EmbeddedLoginOverlay state={embeddedLogin} />
      </DanmakuActionsProvider>
    </div>
  )
}
