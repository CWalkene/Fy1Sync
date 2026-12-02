import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { useSession, useSessionSelector } from '../app/SessionContext'
import { SOURCE_ROLES } from '../core/types'
import { matchBilibiliLotteryMessage, type BilibiliLotterySnapshot } from '../core/bilibiliLottery'
import { HuyaOnTvReminders } from '../core/huyaOnTv'
import { BilibiliLotteryCards } from './BilibiliLotteryCard'
import { DouyinLotteryCard } from './douyinLottery/DouyinLotteryCard'
import { useDouyinLottery } from './douyinLottery/useDouyinLottery'
import { HuyaOnTvCard } from './HuyaOnTvCard'

export function usePlatformRoomActivities() {
  const session = useSession()
  const danmaku = useSessionSelector(
    (s) => ({
      room: s.danmaku.room,
      connected: s.danmaku.connected,
      connectionRevision: s.danmaku.connectionRevision,
      huyaOnTv: s.danmaku.huyaOnTv,
    }),
    (a, b) =>
      a.room === b.room
      && a.connected === b.connected
      && a.connectionRevision === b.connectionRevision
      && a.huyaOnTv === b.huyaOnTv,
  )
  const mediaSlice = useSessionSelector(
    (s) => ({
      officialStatus: s.media.official.status,
      officialDescriptor: s.media.official.descriptor,
      commentaryStatus: s.media.commentary.status,
      commentaryDescriptor: s.media.commentary.descriptor,
    }),
    (a, b) =>
      a.officialStatus === b.officialStatus
      && a.officialDescriptor === b.officialDescriptor
      && a.commentaryStatus === b.commentaryStatus
      && a.commentaryDescriptor === b.commentaryDescriptor,
  )
  const { room, connected, connectionRevision, huyaOnTv } = danmaku
  const [huyaReminders, setHuyaReminders] = useState(false)
  const [huyaReminderGuard] = useState(() => new HuyaOnTvReminders())
  const biliSnapshots = useRef(new Map<string, BilibiliLotterySnapshot>())
  const sources = useMemo(() => SOURCE_ROLES.flatMap(slot => {
    const status = slot === 'official' ? mediaSlice.officialStatus : mediaSlice.commentaryStatus
    const descriptor = slot === 'official' ? mediaSlice.officialDescriptor : mediaSlice.commentaryDescriptor
    return descriptor?.platform === 'bilibili' && descriptor.sourceRoom && status === 'ready'
      ? [{ slot, input: descriptor.sourceRoom, platform: 'bilibili', active: true, reconnectKey: String(session.sourceRevision(slot)) }] : []
  }), [mediaSlice, session])
  const sourceKey = sources.map(source => `${source.slot}:${source.input}:${source.reconnectKey}`).join('|')
  const recordSnapshot = useCallback((value: BilibiliLotterySnapshot) => {
    if (!value?.room) return
    biliSnapshots.current.set(value.room, value)
  }, [])
  const notify = useCallback((message: string) => { session.notice('info', message) }, [session])
  const douyin = useDouyinLottery(room, connected ? connectionRevision ?? 0 : null, {
    read: async (target, signal) => {
      const result = await apiClient.feature('getDouyinLottery', { room: target })
      return !signal.aborted && result.ok ? result.value : null
    },
    openOfficial: async input => {
      const result = await apiClient.feature('openDouyinLotteryRoom', input)
      return result.ok && result.value.opened ? { ok: true } : { ok: false, message: '活动已结束或房间已切换' }
    },
    notify,
  })
  const douyinRef = useRef(douyin)
  douyinRef.current = douyin
  useLayoutEffect(() => { biliSnapshots.current.clear() }, [sourceKey])
  useLayoutEffect(() => {
    if (!connected && room?.startsWith('bilibili:')) biliSnapshots.current.delete(room.slice(9))
  }, [room, connected])
  useEffect(() => apiClient.subscribeFeatures(event => {
    if (event.topic === 'bilibili-lottery-invalidated') biliSnapshots.current.clear()
  }), [])
  useLayoutEffect(() => {
    session.setPlatformActivityMatcher(message => {
      const currentDouyin = douyinRef.current
      if (message.platform === 'douyin' && currentDouyin?.foldComments) {
        const clue = currentDouyin.matchComment(message)
        return clue ? `${clue.room}:${clue.roomId}:${clue.activityId}` : null
      }
      if (message.platform === 'bilibili') {
        const sample = biliSnapshots.current.get(message.room.slice(9))
        const clue = sample && matchBilibiliLotteryMessage({ ...message, platform: 'bilibili' }, [sample])
        return clue ? `bilibili:${clue.room}:${clue.activityId}` : null
      }
      return null
    })
    return () => session.setPlatformActivityMatcher(null)
  }, [session])
  useEffect(() => {
    if (connected && huyaReminderGuard.shouldRemind(huyaOnTv ?? null, huyaReminders, Date.now())) {
      notify(`虎牙上电视：${huyaOnTv?.activity?.prize || '活动已开始'}`)
    }
  }, [connected, huyaOnTv, huyaReminders, huyaReminderGuard, notify])
  return {
    hasBilibili: sources.length > 0,
    cards: <>
      {sources.length > 0 && <BilibiliLotteryCards sources={sources} client={apiClient}
        onSnapshot={recordSnapshot} onReminder={value => notify(`哔哩哔哩天选福袋：${value.activity?.prize ?? ''}`)} />}
      {douyin && <DouyinLotteryCard view={douyin} />}
      {room?.startsWith('huya:') && <HuyaOnTvCard room={room} snapshot={huyaOnTv ?? null} connected={connected}
        reminders={huyaReminders} onRemindersChange={setHuyaReminders} openOfficialRoom={async target => {
          const result = await apiClient.feature('openHuyaOnTvRoom', { room: target })
          return result.ok ? { ok: true } : { ok: false, message: '暂时无法打开该虎牙房间' }
        }} />}
    </>,
  }
}
