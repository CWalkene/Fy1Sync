/**
 * The player: one picture, edge to edge, with everything else out of the way until the
 * pointer moves.
 *
 * Like the page it replaces, it never renders a `<video>`: both elements belong to
 * `MediaEngine`, and the mounts below are containers it moves them into, so swapping the
 * big picture and the small one relocates live elements instead of remounting them.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { useChromeInsets, useDockFold, useFullscreen, useMediaMount, useOverlayVisibility, usePublishedHeight } from '../app/hooks'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { isControlShortcutCode, SEEK_SHORTCUT_STEPS, shortcutActionFor, shortcutTitle, type ShortcutAction } from '../app/shortcuts'
import { useCamera } from '../app/useCamera'
import { isCommercialBreakActive, TWITCH_COMMERCIAL_BREAK_NOTICE } from '../core/commercialBreak'
import { errorDetails, errorMessage } from '../core/errorDetails'
import { SOURCE_ROLES, type SourceRole } from '../core/types'
import type { WindowMode, WorkspacePlayerCommand, WorkspacePlayerReport, WorkspaceSlotSnapshot } from '../../electron/workspaceContracts'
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
  cameraActivateHint,
  fallbackPreviewBadge,
  isOfficialUnhealthy,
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

export function Studio({ windowMode = 'single' }: { windowMode?: WindowMode } = {}): React.ReactNode {
  const [settingsAt, setSettingsAt] = useState<SettingsTarget | null>(null)
  const splitWindow = windowMode === 'split'
  const handleSourceAttaching = useCallback(() => {
    if (splitWindow) void apiClient.feature('presentPlayerWindow', undefined)
  }, [splitWindow])
  return (
    <SourceLoaderProvider onOpenSettings={setSettingsAt} onSourceAttaching={splitWindow ? handleSourceAttaching : undefined}>
      <ComposerProvider>
        <PlatformComposerProvider>
          <StudioView settingsAt={settingsAt} setSettingsAt={setSettingsAt} windowMode={windowMode} />
        </PlatformComposerProvider>
      </ComposerProvider>
    </SourceLoaderProvider>
  )
}

function StudioView({ settingsAt, setSettingsAt, windowMode }: {
  settingsAt: SettingsTarget | null
  setSettingsAt: React.Dispatch<React.SetStateAction<SettingsTarget | null>>
  windowMode: WindowMode
}): React.ReactNode {
  const splitWindow = windowMode === 'split'
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const platformRooms = usePlatformRoomActivities()
  const restrictedChatSources = SOURCE_ROLES.filter(role => {
    const source = snapshot.media[role]
    return source.status === 'ready' && (source.descriptor?.platform === 'youtube' || source.descriptor?.platform === 'twitch')
  })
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
  const fallbackSyncRun = useRef(0)
  const fallbackSyncOwned = useRef(false)
  const fallbackActivated = useRef(false)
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
  const officialRecoveryPending = snapshot.playbackRecovery !== null && snapshot.playbackRecovery.role !== 'commentary'
  const officialAutoSyncRunning = snapshot.autoSync.phase !== 'idle' && snapshot.autoSync.phase !== 'done' && snapshot.autoSync.phase !== 'failed'

  const enterOfficialFallback = useCallback(() => {
    if (session.snapshot.mainRole !== 'official' || session.snapshot.media.official.status === 'empty') return
    const health = assessOfficialHealth(session.snapshot)
    const recovery = session.snapshot.playbackRecovery
    const needsSync = isOfficialUnhealthy(health) || (recovery !== null && recovery.role !== 'commentary')
    fallbackSyncRun.current++
    fallbackSyncOwned.current = false
    fallbackActivated.current = false
    setOfficialFallback({
      mode: 'fallback',
      phase: needsSync ? 'waiting' : 'watching',
      restoreOfficialPreviewHidden: previewHiddenByRole.official,
      restoreCamera: Boolean(camera.config?.enabled),
      syncAttempted: false,
      officialRevision: session.sourceRevision('official'),
    })
    setRolePreviewHidden('official', false)
    if (needsSync) session.beginOfficialFallbackRecovery()
    session.setMainRole('commentary')
  }, [camera.config?.enabled, previewHiddenByRole.official, session, setRolePreviewHidden])

  const handlePreviewSwap = useCallback(() => {
    if (officialFallback && mainRole === 'commentary' && otherRole === 'official') {
      fallbackSyncRun.current++
      fallbackSyncOwned.current = false
      fallbackActivated.current = false
      session.cancelOfficialFallbackRecovery()
      setRolePreviewHidden('official', officialFallback.restoreOfficialPreviewHidden)
      if (officialFallback.restoreCamera && camera.config && !camera.config.enabled) {
        camera.setEnabled(true)
      }
      setOfficialFallback(null)
      session.setMainRole('official')
      return
    }
    if (mainRole === 'official' && (officialUnhealthy || officialRecoveryPending)) {
      enterOfficialFallback()
      return
    }
    session.swapRoles()
  }, [camera, enterOfficialFallback, mainRole, officialFallback, officialRecoveryPending, officialUnhealthy, otherRole, session, setRolePreviewHidden])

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
          fallbackSyncRun.current++
          fallbackSyncOwned.current = false
          fallbackActivated.current = false
          setOfficialFallback(null)
          session.setMainRole('official')
        } else {
          setOfficialFallback((prev) => (prev ? { ...prev, phase: 'failed', syncAttempted: true } : null))
        }
        return
      }
      setOfficialFallback((prev) => (prev ? { ...prev, phase: synced ? 'synced' : 'recovered', syncAttempted: true } : null))
      if (synced) session.notice('info', '官方画面已恢复并同步，点击小窗可切回')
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
      fallbackSyncOwned.current = true
      setOfficialFallback((prev) => (prev ? { ...prev, phase: 'syncing', syncAttempted: true } : null))
      void session.syncNow({ silentSuccess: true }).then((result) => {
        if (fallbackSyncRun.current !== runId) return
        fallbackSyncOwned.current = false
        const currentHealth = assessOfficialHealth(session.snapshot)
        if (isOfficialUnhealthy(currentHealth)) {
          if (mode === 'fallback') session.beginOfficialFallbackRecovery()
          setOfficialFallback((prev) => (prev ? { ...prev, phase: 'waiting', syncAttempted: false } : null))
          return
        }
        const synced = Boolean(result.applied && !result.dryRun && !result.failure)
        if (mode === 'initial') {
          if (synced) {
            fallbackActivated.current = false
            setOfficialFallback(null)
            session.setMainRole('official')
            session.notice('info', '已自动对齐，已切换至画面流')
          } else {
            setOfficialFallback((prev) => (prev ? { ...prev, phase: 'failed', syncAttempted: true } : null))
          }
          return
        }
        setOfficialFallback((prev) => (prev ? { ...prev, phase: synced ? 'synced' : 'recovered', syncAttempted: true } : null))
        if (synced) session.notice('info', '官方画面已恢复并同步，点击小窗可切回')
      }).catch(() => {
        if (fallbackSyncRun.current !== runId) return
        fallbackSyncOwned.current = false
        setOfficialFallback((prev) => (prev ? { ...prev, phase: mode === 'initial' ? 'failed' : 'recovered', syncAttempted: true } : null))
      })
    }
  }, [
    mainRole,
    officialAutoSyncRunning,
    officialFallback,
    officialHealth,
    officialRecoveryPending,
    officialRevision,
    officialUnhealthy,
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

  const officialRecoveryPhase = snapshot.playbackRecovery?.role !== 'commentary' ? snapshot.playbackRecovery?.phase : undefined
  const previewStatusBadge = officialFallback && otherRole === 'official'
    ? fallbackPreviewBadge(officialFallback.phase, officialHealth, officialFallback.mode, officialRecoveryPhase)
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
    if (splitWindow) return
    const media = session.snapshot.media
    // 添加直播间 greets a fresh start only; once the viewer is in the player, only its button
    // brings it back (not an empty side or a return from the editor).
    // `studio:entered` lives for the window, so it survives the editor round trip, not a reload.
    if (!remembered('studio:entered') && media.official.status === 'empty' && media.commentary.status === 'empty') setIntake(true)
  }, [session, splitWindow])

  const closeIntake = useCallback(() => { remember('studio:entered', true); setIntake(false) }, [])
  const openStartMenu = useCallback(() => {
    if (splitWindow) void apiClient.feature('openStartMenu', undefined)
    else setIntake(true)
  }, [splitWindow])

  // One side alone belongs on the big screen, not in the corner over an empty picture.
  // When commentary takes the main slot first (or becomes ready while official is still
  // initially loading), wait for synchronization before switching mainRole back to official.
  const autoReturnRole = useRef<SourceRole | null>(null)
  const officialEverReady = useRef(false)
  if (snapshot.media.official.status === 'ready') officialEverReady.current = true
  else if (snapshot.media.official.status === 'empty') officialEverReady.current = false
  const mainStatus = snapshot.media[mainRole].status
  const otherStatus = snapshot.media[otherRole].status
  useEffect(() => {
    if (mainStatus === 'empty' && otherStatus !== 'empty') {
      autoReturnRole.current = autoReturnRole.current === otherRole ? null : mainRole
      session.setMainRole(otherRole)
    } else if (
      mainRole === 'official'
      && mainStatus === 'loading'
      && !officialEverReady.current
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
          syncAttempted: false,
          officialRevision: session.sourceRevision('official'),
        })
      } else if (target !== mainRole) {
        session.setMainRole(target)
      }
    }
  }, [mainRole, mainStatus, officialFallback, otherRole, otherStatus, previewHiddenByRole.official, session, snapshot.qualityBusy.official])

  useEffect(() => {
    let pendingCtrl: { code: string; action: ShortcutAction } | null = null
    const cancelPendingCtrl = (): void => { pendingCtrl = null }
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
      if (pendingCtrl) {
        if (event.code === pendingCtrl.code && event.repeat) return
        if (event.code !== pendingCtrl.code) pendingCtrl = null
      }
      if (isControlShortcutCode(event.code)) {
        // Standalone Ctrl triggers on keyup so Ctrl+C / Ctrl+wheel chords never fire it.
        if (!session.settings.shortcutsEnabled || embeddedLogin || event.defaultPrevented || event.altKey || event.metaKey || event.shiftKey || event.repeat || isBlockedTarget(event.target)) return
        const action = shortcutActionFor(session.settings.shortcuts, event.code)
        if (action) pendingCtrl = { code: event.code, action }
        return
      }
      if (!session.settings.shortcutsEnabled || embeddedLogin || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || isBlockedTarget(event.target)) return
      const action = shortcutActionFor(session.settings.shortcuts, event.code)
      if (!action) return
      event.preventDefault()
      runAction(action, event.shiftKey)
    }
    const onKeyUp = (event: KeyboardEvent): void => {
      const pending = pendingCtrl
      if (!pending) return
      pendingCtrl = null
      if (event.code !== pending.code || !session.settings.shortcutsEnabled || embeddedLogin || event.defaultPrevented || event.altKey || event.metaKey || event.shiftKey || isBlockedTarget(event.target)) return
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
  }, [embeddedLogin, fullscreen, nudge, session, setChat, toggleOtherPreview])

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
              {splitWindow && (
                <button type="button" className="icon-btn glass small" aria-label="开始菜单" title="开始菜单" onClick={openStartMenu}><Icon name="home" /></button>
              )}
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
                    onActivate={snapshot.media.official.status !== 'empty' ? enterOfficialFallback : undefined}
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
                    onHide={() => setRolePreviewHidden(otherRole, true)}
                    onPlacedChange={setPreviewPlaced}
                  />
                ) : (
                  // The other element still needs a parent while hidden, or it would be detached.
                  <span className="pip-parked" ref={mountOther} aria-hidden="true" />
                )}

                {empty && !intake && (
                  <div className="theater-empty">
                    <button type="button" className="btn-glass" onClick={openStartMenu}>{splitWindow ? '打开开始菜单' : '添加直播间'}</button>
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
          <ChatDrawer onClose={() => setChat(false)} onOpenSettings={openSettings} onOpenRecords={openRecords}
            douyuLottery={douyuRoom ? lottery : undefined} platformActivities={platformRooms.cards} restrictedChatSources={restrictedChatSources} />
        )}

        {favorites && <Favorites onClose={() => setFavorites(false)} />}
        {scheduleOpen && (
          <ScheduleSheet onWatch={(url) => void loader.loadInput('official', url)} onClose={() => setScheduleFrom(null)} />
        )}
        {settingsAt && (
          <SettingsSheet target={settingsAt} room={snapshot.danmaku.room} onClose={() => setSettingsAt(null)}
            onWatch={(room) => void loader.loadInput('commentary', room, 'douyu')}
            onFill={(text) => { composer.fill(text); setChat(true) }} />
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
        {splitWindow && <PlayerWorkspaceBridge onOpenChat={() => setChat(true)} />}
      </DanmakuActionsProvider>
    </div>
  )
}

function isWorkspacePlayerCommand(raw: unknown): raw is WorkspacePlayerCommand {
  return Boolean(raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string' && 'action' in raw)
}

function buildWorkspaceSlot(
  media: ReturnType<typeof useSessionSnapshot>['media'][SourceRole],
  load: ReturnType<typeof useSourceLoader>['state'][SourceRole],
): WorkspaceSlotSnapshot {
  const descriptor = media.descriptor ? {
    kind: media.descriptor.kind,
    url: media.descriptor.url,
    input: media.descriptor.input,
    label: media.descriptor.label,
    loop: media.descriptor.loop,
    viaProxy: media.descriptor.viaProxy,
    ...(media.descriptor.platform ? { platform: media.descriptor.platform } : {}),
    ...(media.descriptor.sourceRoom ? { sourceRoom: media.descriptor.sourceRoom } : {}),
    ...(media.descriptor.sourceChannel ? { sourceChannel: media.descriptor.sourceChannel } : {}),
    ...(media.descriptor.danmakuRoom ? { danmakuRoom: media.descriptor.danmakuRoom } : {}),
    ...(media.descriptor.customLabel ? { customLabel: true } : {}),
  } : null
  const mediaError = media.status === 'error' && media.error
    ? { message: errorMessage(media.error) || '播放异常', detail: errorDetails(media.error) }
    : null
  return {
    status: media.status,
    busy: load.busy,
    loggingIn: load.loggingIn,
    updatingTool: load.updatingTool,
    firstFrame: media.firstFrame,
    descriptor,
    problem: load.problem ? { ...load.problem } : null,
    notes: [...load.notes],
    login: load.login,
    signedIn: load.signedIn,
    mediaError,
  }
}

const executedWorkspaceCommands = new Set<string>()

/** Syncs player slot state to the Start Menu window and executes commands dispatched from it. */
function PlayerWorkspaceBridge({ onOpenChat }: { onOpenChat: () => void }): null {
  const snapshot = useSessionSnapshot()
  const loader = useSourceLoader()
  const composer = useComposer()
  const loaderRef = useRef(loader)
  loaderRef.current = loader
  const composerRef = useRef(composer)
  composerRef.current = composer
  const openChatRef = useRef(onOpenChat)
  openChatRef.current = onOpenChat
  const lastReportSignature = useRef('')

  useEffect(() => {
    const report: WorkspacePlayerReport = {
      restoring: loader.restoring,
      restoreProblem: loader.restoreProblem,
      slots: {
        official: buildWorkspaceSlot(snapshot.media.official, loader.state.official),
        commentary: buildWorkspaceSlot(snapshot.media.commentary, loader.state.commentary),
      },
    }
    const signature = JSON.stringify(report)
    if (signature === lastReportSignature.current) return
    lastReportSignature.current = signature
    void apiClient.feature('reportPlayerWorkspace', report)
  }, [
    loader.restoring,
    loader.restoreProblem,
    loader.state.official,
    loader.state.commentary,
    snapshot.media.official.status,
    snapshot.media.official.firstFrame,
    snapshot.media.official.descriptor,
    snapshot.media.official.error,
    snapshot.media.commentary.status,
    snapshot.media.commentary.firstFrame,
    snapshot.media.commentary.descriptor,
    snapshot.media.commentary.error,
  ])

  useEffect(() => {
    let live = true
    const execute = async (command: WorkspacePlayerCommand): Promise<void> => {
      if (executedWorkspaceCommands.has(command.id)) return
      executedWorkspaceCommands.add(command.id)
      if (executedWorkspaceCommands.size > 256) {
        const oldest = executedWorkspaceCommands.values().next().value
        if (oldest) executedWorkspaceCommands.delete(oldest)
      }
      let ok = false
      try {
        const currentLoader = loaderRef.current
        switch (command.action.kind) {
          case 'open-player':
            ok = true
            break
          case 'load-input':
            ok = await currentLoader.loadInput(
              command.action.role,
              command.action.input,
              command.action.platform,
              command.action.direct,
            )
            break
          case 'restore-previous':
            ok = await currentLoader.restorePrevious()
            break
          case 'retry':
            ok = await currentLoader.retry(command.action.role)
            break
          case 'clear-problem':
            currentLoader.clearProblem(command.action.role)
            ok = true
            break
          case 'update-tool-and-retry':
            await currentLoader.updateToolAndRetry(command.action.role)
            ok = !loaderRef.current.state[command.action.role].problem
            break
          case 'fill-chat':
            composerRef.current.fill(command.action.text)
            openChatRef.current()
            ok = true
            break
        }
      } catch {
        ok = false
      } finally {
        void apiClient.feature('completePlayerCommand', { id: command.id, ok })
      }
    }

    const release = apiClient.subscribeFeatures(event => {
      if (!live || event.topic !== 'workspace-command' || !isWorkspacePlayerCommand(event.data)) return
      void execute(event.data)
    })
    void apiClient.feature('reportPlayerReady', undefined).then(result => {
      if (!live || !result.ok || !Array.isArray(result.value)) return
      for (const command of result.value) {
        if (isWorkspacePlayerCommand(command)) void execute(command)
      }
    }).catch(() => {})
    return () => { live = false; release() }
  }, [])

  return null
}
