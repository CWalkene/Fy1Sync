/**
 * One source, as a tag in the top bar: which side, where from, whether it plays. Clicking it
 * opens what can be changed about that side — the link, and for the voice its danmaku room.
 * An empty side opens the same panel, to add its link there rather than in 添加直播间.
 * Quality (QualityMenu) and the streamer camera (CameraButton) are in the dock.
 */

import { useState } from 'react'
import { ErrorActionRow, ErrorText } from '../ui/ErrorDetails'
import { apiClient } from '../app/apiClient'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { draftFromDirectOptions, EMPTY_DIRECT_DRAFT, hasDirectOptions, parseDirectDraft, type DirectStreamDraft } from '../core/directStream'
import { isCommercialBreakActive, TWITCH_COMMERCIAL_BREAK_NOTICE } from '../core/commercialBreak'
import type { PlatformId, SourceRole } from '../core/types'
import { bufferStatusText } from '../ui/bufferStatus'
import { DirectStreamFields } from './DirectStreamFields'
import { Icon, Popover, Segmented, Switch, usePopover } from './kit'
import { LoginOffer, PLATFORM_LABEL, ROLE_LABEL, SourceIssue, parseDanmakuRoomInput, parseRoomInput, sourceTitle, useSourceLoader, type RoomPlatform, SOURCE_HINT } from './sources'
import { sourceDanmakuRoom } from '../core/sourceDanmaku'
import { danmakuRoom } from '../../server/danmaku/types'
import { canSave, removeSavedRoom, saveRoom, savedFor, useSavedRooms, useSavedRoomsState, type SavedRoom } from './savedRooms'
import { savedRoomTarget } from '../core/savedRoomIdentity'
import { ReadError } from './ReadError'

export interface PreviewToggleOptions {
  visible: boolean
  onChange: (visible: boolean) => void
  canReset?: boolean
  onReset?: () => void
}

export function SourceChip({ role, onSchedule, onShowPreview = null, previewToggle = null }: {
  role: SourceRole
  /** Open 赛程; offered on the picture's panel. */
  onSchedule?: () => void
  onShowPreview?: (() => void) | null
  previewToggle?: PreviewToggleOptions | null
}): React.ReactNode {
  const snapshot = useSessionSnapshot()
  const loader = useSourceLoader()
  const panel = usePopover()
  const savedRooms = useSavedRooms(role === 'commentary')
  const state = snapshot.media[role]
  const descriptor = state.descriptor
  const status = loader.state[role].busy ? 'loading' : state.status
  const nickname = role === 'commentary' ? savedFor(savedRooms, descriptor)?.metadata?.nickname : undefined
  const where = descriptor ? (nickname || sourceTitle(descriptor)) : '未载入'

  return (
    <div className="chip-wrap">
      <button type="button" className="chip" data-role={role} data-status={status}
        {...panel.trigger} aria-label={`${ROLE_LABEL[role]}：${where}`}>
        <span className="chip-dot" aria-hidden="true" />
        <span className="chip-role">{ROLE_LABEL[role]}</span>
        <span className="chip-where">{where}</span>
        {snapshot.mainRole === role && state.status !== 'empty' && <span className="chip-main" title="当前为主画面">主画面</span>}
      </button>
      {onShowPreview && (
        <button type="button" className="icon-btn glass small" aria-label="显示小画面" title="显示小画面" onClick={onShowPreview}>
          <Icon name="pip" />
        </button>
      )}
      <Popover {...panel.popover} className="source-pop" label={`${ROLE_LABEL[role]}片源`}>
        <SourcePanel role={role} onDone={panel.close} onSchedule={onSchedule} previewToggle={previewToggle} />
      </Popover>
    </div>
  )
}

function SourcePanel({ role, onDone, onSchedule, previewToggle }: {
  role: SourceRole
  onSchedule?: () => void
  onDone: () => void
  previewToggle: PreviewToggleOptions | null
}): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const loader = useSourceLoader()
  const state = snapshot.media[role]
  const load = loader.state[role]
  const [input, setInput] = useState(state.descriptor?.input ?? '')
  const initialDirect = state.descriptor?.platform === 'direct'
    ? draftFromDirectOptions({
        ...(state.descriptor.customLabel ? { label: state.descriptor.label } : {}),
        ...(state.descriptor.directHeaders ? { headers: state.descriptor.directHeaders } : {}),
      })
    : { ...EMPTY_DIRECT_DRAFT }
  const [directDraft, setDirectDraft] = useState<DirectStreamDraft>(initialDirect)
  const [directOpen, setDirectOpen] = useState(false)
  const [directProblem, setDirectProblem] = useState<string | null>(null)
  const [chatRetrying, setChatRetrying] = useState(false)
  const [roomPlatform, setRoomPlatform] = useState<RoomPlatform>(state.descriptor?.platform === 'douyin' ? 'douyin' : state.descriptor?.platform === 'huya' ? 'huya' : state.descriptor?.platform === 'bilibili' ? 'bilibili' : 'douyu')
  const bareRoom = parseRoomInput(input)?.platform === null
  const buffer = snapshot.buffers[role]
  const chat = sourceDanmakuRoom(state.descriptor)
  const activeRoom = snapshot.danmaku.room
  const selectedChat = chat !== null && session.isDanmakuRoom(chat.key)

  return (
    <div className="source-panel">
      <form className="link-row" onSubmit={(event) => {
        event.preventDefault()
        const parsedDirect = parseDirectDraft(directDraft)
        if (!parsedDirect.ok) {
          setDirectProblem(parsedDirect.message)
          setDirectOpen(true)
          return
        }
        setDirectProblem(null)
        void loader.loadInput(
          role,
          input,
          bareRoom ? roomPlatform : undefined,
          ...(hasDirectOptions(parsedDirect.options) ? [parsedDirect.options] : []),
        ).then((ok) => { if (ok) onDone() })
      }}>
        <input value={input} onChange={(event) => { setInput(event.target.value); setDirectProblem(null) }} aria-label={`${ROLE_LABEL[role]}链接`}
          placeholder={SOURCE_HINT} spellCheck={false} />
        <button type="submit" className="btn-solid" disabled={load.busy || input.trim() === ''}>
          {load.busy ? '载入中' : '载入'}
        </button>
      </form>
      {!bareRoom && (
        <DirectStreamFields
          input={input}
          draft={directDraft}
          open={directOpen}
          disabled={load.busy}
          onToggle={() => setDirectOpen(open => !open)}
          onChange={next => { setDirectDraft(next); setDirectProblem(null) }}
        />
      )}
      {directProblem && <p className="form-error" role="alert">{directProblem}</p>}
      {role === 'commentary' && <SavedList onPick={(room) => {
        const platform = room.platform === 'douyu' || room.platform === 'bilibili' || room.platform === 'huya' || room.platform === 'douyin' ? room.platform : undefined
        const directOptions = room.platform === 'direct'
          ? { ...(room.label ? { label: room.label } : {}), ...(room.headers ? { headers: room.headers } : {}) }
          : undefined
        const target = room.platform === 'youtube' ? savedRoomTarget(room) : room.input
        setInput(target)
        if (platform) setRoomPlatform(platform)
        if (directOptions) setDirectDraft(draftFromDirectOptions(directOptions))
        void loader.loadInput('commentary', target, platform, ...(hasDirectOptions(directOptions) ? [directOptions] : []))
          .then((ok) => { if (ok) onDone() })
      }} />}
      {role === 'official' && onSchedule && (
        <div className="row-split">
          <span className="muted">从 CS2 赛程选直播</span>
          <button type="button" className="btn-quiet small" onClick={() => { onDone(); onSchedule() }}>打开赛程</button>
        </div>
      )}
      {bareRoom && (
        <Segmented label="房间号所属平台" value={roomPlatform} onChange={setRoomPlatform}
          options={[{ value: 'douyu', label: PLATFORM_LABEL.douyu }, { value: 'bilibili', label: PLATFORM_LABEL.bilibili }, { value: 'huya', label: PLATFORM_LABEL.huya }, { value: 'douyin', label: PLATFORM_LABEL.douyin }]} />
      )}
      <SourceIssue role={role} className="form-error" />
      {!load.problem && !(state.status === 'error' && state.error) && <LoginOffer role={role} />}
      {load.notes.map((note) => <p key={note} className="muted">{note}</p>)}

      {buffer && (buffer.failure || buffer.state === 'failed' ? (
        <div className="source-issue muted">
          <p className="source-issue-text">{bufferStatusText(buffer)}</p>
          <ErrorActionRow error={buffer.failure ?? { reason: buffer.reason, message: bufferStatusText(buffer) }} summary={bufferStatusText(buffer)}>
            {!load.problem && !(state.status === 'error' && state.error) && (
              <button type="button" className="btn-quiet small" disabled={load.busy} onClick={() => void loader.retry(role)}>重试</button>
            )}
          </ErrorActionRow>
        </div>
      ) : <p className="muted">{bufferStatusText(buffer)}</p>)}
      {isCommercialBreakActive({
        platform: state.descriptor?.platform,
        status: state.status,
        commercialBreak: buffer?.commercialBreak,
        bufferSeconds: buffer?.seconds,
        currentTime: state.currentTime,
        timebase: state.timebase,
      }) && <p className="note-warn" role="status">{TWITCH_COMMERCIAL_BREAK_NOTICE}</p>}

      {chat && !selectedChat && <p className="muted" role="status">{PLATFORM_LABEL[chat.platform]}弹幕：未选择此房间</p>}
      <DanmakuRoom />
      {chat && (!selectedChat || !session.hasManualDanmakuRoom()) && (
        <button type="button" className="btn-quiet small" onClick={() => loader.connectRoom(chat.key, chat.name)}>选择此房间弹幕</button>
      )}
      {selectedChat && activeRoom && <button type="button" className="btn-quiet small" disabled={chatRetrying} onClick={() => {
        setChatRetrying(true)
        void session.retryDanmaku(chat.key).finally(() => setChatRetrying(false))
      }}>重新连接此房间弹幕</button>}
      {previewToggle && (
        <div className="field-stack">
          <Switch label="显示小画面" checked={previewToggle.visible} onChange={previewToggle.onChange} />
          {previewToggle.onReset && (
            <div className="row-split">
              <span className="muted">小画面位置</span>
              <button
                type="button"
                className="btn-quiet small"
                disabled={previewToggle.canReset === false}
                onClick={previewToggle.onReset}
              >
                重置位置
              </button>
            </div>
          )}
        </div>
      )}
      {(role === 'commentary' || state.status !== 'empty') && (
        <div className="row-split panel-foot">
          {role === 'commentary' && <SaveButton />}
          {state.status !== 'empty' && (
            <button type="button" className="btn-quiet small is-danger" onClick={() => { session.unloadSource(role); onDone() }}>
              移除
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/** The voice's danmaku usually come with its room; this is for watching one room's chat with another's video. */
function DanmakuRoom(): React.ReactNode {
  const { danmaku } = useSessionSnapshot()
  const { roomName, connectRoom, disconnectRoom } = useSourceLoader()
  const [editing, setEditing] = useState(false)
  const [room, setRoom] = useState('')
  const [platform, setPlatform] = useState<RoomPlatform>('douyu')
  const [resolving, setResolving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const bare = parseRoomInput(room)?.platform === null
  const parsed = parseDanmakuRoomInput(room, platform)

  if (!editing) {
    return (
      <div className="row-split">
        <span className="muted" role="status">
          {danmaku.room ? `${PLATFORM_LABEL[danmakuRoom(danmaku.room).platform]}弹幕` : '弹幕'}：{
            danmaku.connected ? `已连接房间 ${roomName}` : danmaku.error
              ? <ErrorText error={danmaku.errorDetail} message={danmaku.error} />
              : danmaku.room ? `正在连接房间 ${roomName}` : '未连接'}
        </span>
        <button type="button" className="btn-quiet small" onClick={() => setEditing(true)}>
          {danmaku.room ? '更换房间' : '连接'}
        </button>
        {danmaku.room && <button type="button" className="btn-quiet small" onClick={disconnectRoom}>断开</button>}
      </div>
    )
  }
  return (
    <div className="field-stack">
      <form className="link-row" onSubmit={(event) => {
        event.preventDefault()
        if (!parsed || resolving) return
        setError(null)
        if (parsed.douyuLookup) {
          setResolving(true)
          void apiClient.resolveDouyuRoom(parsed.douyuLookup).then(result => {
            if (!result.ok) {
              setError(result.message)
            } else if (!result.value.ok) {
              setError(result.value.failure.message)
            } else {
              connectRoom(result.value.identity.room, parsed.name)
              setEditing(false)
            }
          }).catch(() => setError('弹幕房间查询失败，请重试')).finally(() => setResolving(false))
          return
        }
        connectRoom(parsed.key, parsed.platform === 'douyu' ? undefined : parsed.name)
        setEditing(false)
      }}>
        <input value={room} autoFocus onChange={(event) => { setRoom(event.target.value); setError(null) }}
          aria-label="弹幕房间号" placeholder="房间号或斗鱼/B站/虎牙/抖音链接" />
        <button type="submit" className="btn-solid" disabled={!parsed || resolving}>{resolving ? '查询中' : '连接'}</button>
        {danmaku.room && (
          <button type="button" className="btn-quiet" onClick={() => { disconnectRoom(); setEditing(false) }}>断开</button>
        )}
      </form>
      {bare && (
        <Segmented label="弹幕房间所属平台" value={platform} onChange={next => { setPlatform(next); setError(null) }}
          options={[
            { value: 'douyu', label: PLATFORM_LABEL.douyu },
            { value: 'bilibili', label: PLATFORM_LABEL.bilibili },
            { value: 'huya', label: PLATFORM_LABEL.huya },
            { value: 'douyin', label: PLATFORM_LABEL.douyin },
          ]} />
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
  )
}

/** Keep the commentary link, or let it go; offered once the link is one that can be loaded again. */
function SaveButton(): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const rooms = useSavedRooms()
  const [busy, setBusy] = useState(false)
  const descriptor = snapshot.media.commentary.descriptor
  if (!canSave(descriptor) || snapshot.media.commentary.status === 'empty') return null
  const saved = savedFor(rooms, descriptor)
  return (
    <button type="button" className="btn-quiet small" aria-pressed={saved !== null} disabled={busy || rooms === null}
      title={saved ? '已收藏解说' : '收藏解说'}
      onClick={() => {
        setBusy(true)
        void (saved ? removeSavedRoom(saved.id) : saveRoom(descriptor)).then(problem => {
          if (problem) session.notice('warn', problem)
        }).catch(() => session.notice('warn', '收藏操作失败，请稍后重试')).finally(() => setBusy(false))
      }}>
      <Icon name="star" />{saved ? '已收藏' : '收藏'}
    </button>
  )
}

const SAVED_STATUS_LABEL = { live: '直播中', offline: '未开播', replay: '回放中', unknown: '状态未知', direct: '直链片源' } as const

/** Saved commentary rooms in persisted display order, one click to load; the one already playing is marked. */
function SavedList({ onPick }: { onPick: (room: SavedRoom) => void }): React.ReactNode {
  const snapshot = useSessionSnapshot()
  const loader = useSourceLoader()
  const saved = useSavedRoomsState()
  if (saved.error) return <ReadError error={saved.error} onRetry={saved.retry} />
  if (saved.rooms === null) return <p className="muted" role="status">正在读取收藏</p>
  if (saved.rooms.length === 0) return null
  const current = snapshot.media.commentary.status === 'ready' ? snapshot.media.commentary.descriptor : null
  return (
    <div className="saved" role="group" aria-label="解说收藏的直播间">
      <span className="muted">解说收藏</span>
      <ul className="saved-list" aria-label="解说收藏列表">
        {saved.rooms.map((room) => {
          const playing = savedFor([room], current) !== null
          const status = room.platform === 'direct' ? 'direct' : (room.metadata?.status ?? 'unknown')
          const name = room.metadata?.nickname || room.label
          const platform = PLATFORM_LABEL[room.platform as PlatformId] ?? '其他平台'
          const tooltip = room.metadata?.title
            ? `${name} · ${SAVED_STATUS_LABEL[status]} · ${room.metadata.title}`
            : `${name} · ${SAVED_STATUS_LABEL[status]}`
          return (
            <li key={room.id}>
              <button type="button" className="saved-room" disabled={playing || loader.state.commentary.busy}
                aria-current={playing || undefined} title={tooltip} onClick={() => onPick(room)}>
                <span className={`saved-dot is-${status}`} aria-hidden="true" />
                <span className="saved-name">{name}</span>
                <span className="saved-platform">{platform}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
