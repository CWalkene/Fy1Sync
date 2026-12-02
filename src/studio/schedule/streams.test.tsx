/** A stream plays once its channel is known; until then the sheet says why, and event icons sit beside the names. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../../electron/contracts'
import type { Cs2Match, Cs2Schedule, Cs2Stream } from '../../../electron/featureContracts'
import { ScheduleSheet } from './ScheduleSheet'

const NOW = Date.parse('2026-11-01T06:30:00Z')
const ICON = 'app://app/team-logo/gc?v=1'
const twitch = (over: Partial<Cs2Stream> = {}): Cs2Stream =>
  ({ platform: 'twitch', entry: 'Gamers_Club', channel: null, url: null, missing: 'finding', videoId: null, ...over })
function match(id: string, left: string, streams: Cs2Stream[]): Cs2Match {
  return { id, startsAt: NOW - 600_000, state: 'live', teams: [{ name: left, short: null, logo: null }, { name: 'Rival', short: null, logo: null }],
    score: [0, 1], bestOf: 3, streams,
    tournament: { name: 'Gamers Club Masters VII', stage: 'Playoffs', tier: 3, url: 'https://liquipedia.net/counterstrike/Gamers_Club/Masters/VII#Playoffs', logo: ICON } }
}
const schedule = (matches: Cs2Match[]): Cs2Schedule =>
  ({ fetchedAt: NOW, source: 'liquipedia', attribution: '赛程数据来自 Liquipedia（CC-BY-SA 3.0）', stale: false, matches })

let invoke: ReturnType<typeof vi.fn>
let reply: Cs2Schedule
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.setSystemTime(NOW)
  invoke = vi.fn(async (method: string) => method === 'getCs2Schedule' ? { ok: true, value: reply } : { ok: true, value: [] })
  vi.stubGlobal('streamSyncer', {
    invoke, subscribeDanmaku: () => () => {}, subscribeFeatures: () => () => {},
  } as unknown as StreamSyncerBridge)
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })

describe('schedule streams', () => {
  it('plays a matched channel and says why the others cannot play yet', async () => {
    reply = schedule([
      match('ok', 'Matched', [twitch({ channel: 'gamersclubcs', url: 'https://www.twitch.tv/gamersclubcs', missing: null }),
        { platform: 'youtube', entry: 'Gamers_Club', channel: null, url: null, missing: 'unmatched', videoId: null }]),
      match('finding', 'Finding', [twitch()]),
      match('failed', 'Failed', [twitch({ missing: 'failed', errorDetail: { status: 429, message: 'Rate Limited' } })]),
      match('unmatched', 'Unmatched', [twitch({ missing: 'unmatched' })]),
    ])
    const onWatch = vi.fn(), onClose = vi.fn()
    render(<ScheduleSheet onClose={onClose} onWatch={onWatch} />)
    await settle()

    const row = (name: string) => screen.getByRole('listitem', { name: `${name} 对 Rival` })
    // With one stream to play, its button leads and no note is shown; the one without a channel waits.
    expect(within(row('Matched')).getByRole('button', { name: /YouTube/ })).toBeDisabled()
    expect(within(row('Matched')).queryByText(/直播频道/)).toBeNull()
    fireEvent.click(within(row('Matched')).getByRole('button', { name: /Twitch.*gamersclubcs/ }))
    expect(onWatch).toHaveBeenCalledWith('https://www.twitch.tv/gamersclubcs')
    expect(onClose).toHaveBeenCalled()

    expect(within(row('Finding')).getByRole('button', { name: /Twitch.*Gamers_Club/ })).toBeDisabled()
    expect(within(row('Finding')).getByText('正在查找直播频道')).toBeInTheDocument()
    expect(within(row('Failed')).getByText('直播频道读取失败')).toBeInTheDocument()
    fireEvent.click(within(row('Failed')).getByRole('button', { name: '查看原始错误' }))
    expect(within(row('Failed')).getByRole('region', { name: '原始错误信息' })).toHaveTextContent('429')
    expect(within(row('Unmatched')).getByText('未找到直播频道，可在添加直播间中粘贴链接')).toBeInTheDocument()

    // Titles are asked for the matched channel only.
    const asked = invoke.mock.calls.filter(([method]) => method === 'getStreamTitles').map(([, args]) => args)
    expect(asked).toEqual([{ streams: [{ platform: 'twitch', channel: 'gamersclubcs', videoId: null }] }])
  })

  it('shows the event icon beside its name in the list and over its matches, and leaves the box empty when it fails', async () => {
    reply = schedule([match('m', 'Team', [twitch()])])
    const { container } = render(<ScheduleSheet onClose={() => {}} onWatch={() => {}} />)
    await settle()
    const icons = () => [...container.querySelectorAll('img.sched-icon')] as HTMLImageElement[]
    expect(icons().map((icon) => icon.getAttribute('src'))).toEqual([ICON, ICON])
    expect(within(screen.getByRole('tab')).getByText('Gamers Club Masters VII')).toBeInTheDocument()
    fireEvent.error(icons()[0]!)
    expect(icons()).toHaveLength(1)
  })

  it('resolves channel-level YouTube streams to the matched stage video before watching', async () => {
    reply = schedule([
      match('a', 'Team Falcons', [
        { platform: 'twitch', entry: 'PGL', channel: 'pgl', url: 'https://www.twitch.tv/pgl', missing: null, videoId: null },
        { platform: 'youtube', entry: 'PGL', channel: 'PGL', url: 'https://www.youtube.com/PGL/live', missing: null, videoId: null },
      ]),
      match('b', 'BB Team', [
        { platform: 'twitch', entry: 'PGL_CS2', channel: 'pgl_cs2', url: 'https://www.twitch.tv/pgl_cs2', missing: null, videoId: null },
        { platform: 'youtube', entry: 'PGL_CS2', channel: 'PGL', url: 'https://www.youtube.com/PGL/live', missing: null, videoId: null },
      ]),
    ])
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getCs2Schedule') return { ok: true, value: reply }
      if (method === 'resolveScheduleYouTubeStream') {
        return {
          ok: true,
          value: {
            status: 'matched',
            url: 'https://www.youtube.com/watch?v=Vz0HzIrMyfA',
            candidates: [
              { videoId: 'wsOLGm305Dk', url: 'https://www.youtube.com/watch?v=wsOLGm305Dk', title: '[A] Team Falcons vs Rival', stage: 'A' },
              { videoId: 'Vz0HzIrMyfA', url: 'https://www.youtube.com/watch?v=Vz0HzIrMyfA', title: '[B] BB Team vs Rival', stage: 'B' },
            ],
          },
        }
      }
      return { ok: true, value: [] }
    })
    const onWatch = vi.fn(), onClose = vi.fn()
    render(<ScheduleSheet onClose={onClose} onWatch={onWatch} />)
    await settle()

    const rowB = screen.getByRole('listitem', { name: 'BB Team 对 Rival' })
    fireEvent.click(within(rowB).getByRole('button', { name: /YouTube/ }))
    await settle()

    expect(invoke).toHaveBeenCalledWith('resolveScheduleYouTubeStream', expect.objectContaining({
      url: 'https://www.youtube.com/PGL/live',
      teams: ['BB Team', 'Rival'],
      secondary: true,
    }))
    expect(onWatch).toHaveBeenCalledWith('https://www.youtube.com/watch?v=Vz0HzIrMyfA')
    expect(onClose).toHaveBeenCalled()
  })

  it('shows an inline stage picker when a YouTube channel runs multiple ambiguous stages', async () => {
    reply = schedule([
      match('a', 'Team Falcons', [
        { platform: 'youtube', entry: 'PGL', channel: 'PGL', url: 'https://www.youtube.com/PGL/live', missing: null, videoId: null },
      ]),
    ])
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getCs2Schedule') return { ok: true, value: reply }
      if (method === 'resolveScheduleYouTubeStream') {
        return {
          ok: true,
          value: {
            status: 'ambiguous',
            url: null,
            candidates: [
              { videoId: 'wsOLGm305Dk', url: 'https://www.youtube.com/watch?v=wsOLGm305Dk', title: '[A] PGL Major Day 1', stage: 'A' },
              { videoId: 'Vz0HzIrMyfA', url: 'https://www.youtube.com/watch?v=Vz0HzIrMyfA', title: '[B] PGL Major Day 1', stage: 'B' },
            ],
          },
        }
      }
      return { ok: true, value: [] }
    })
    const onWatch = vi.fn(), onClose = vi.fn()
    render(<ScheduleSheet onClose={onClose} onWatch={onWatch} />)
    await settle()

    const row = screen.getByRole('listitem', { name: 'Team Falcons 对 Rival' })
    fireEvent.click(within(row).getByRole('button', { name: /YouTube/ }))
    await settle()

    expect(onWatch).not.toHaveBeenCalled()
    const picker = within(row).getByRole('group', { name: /YouTube 舞台选择/ })
    fireEvent.click(within(picker).getByRole('button', { name: /\[B\] PGL Major Day 1/ }))
    expect(onWatch).toHaveBeenCalledWith('https://www.youtube.com/watch?v=Vz0HzIrMyfA')
    expect(onClose).toHaveBeenCalled()
  })

  it('re-resolves when a match videoId title clearly belongs to another concurrent live match', async () => {
    reply = schedule([
      match('a', 'Team Falcons', [
        { platform: 'twitch', entry: 'PGL', channel: 'pgl', url: 'https://www.twitch.tv/pgl', missing: null, videoId: null },
        { platform: 'youtube', entry: 'PGL', channel: null, url: 'https://www.youtube.com/watch?v=Vz0HzIrMyfA', missing: null, videoId: 'Vz0HzIrMyfA' },
      ]),
      {
        ...match('b', 'BB Team', [
          { platform: 'twitch', entry: 'PGL_CS2', channel: 'pgl_cs2', url: 'https://www.twitch.tv/pgl_cs2', missing: null, videoId: null },
          { platform: 'youtube', entry: 'PGL', channel: null, url: 'https://www.youtube.com/watch?v=wsOLGm305Dk', missing: null, videoId: 'wsOLGm305Dk' },
        ]),
        teams: [{ name: 'BB Team', short: 'BB', logo: null }, { name: 'Nemiga Gaming', short: 'Nemiga', logo: null }],
      },
    ])
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getCs2Schedule') return { ok: true, value: reply }
      if (method === 'getStreamTitles') {
        return {
          ok: true,
          value: [
            { platform: 'youtube', channel: 'PGL', videoId: 'Vz0HzIrMyfA', title: '[B] BB Team vs. Nemiga Gaming', stage: 'B', live: null },
            { platform: 'youtube', channel: 'PGL', videoId: 'wsOLGm305Dk', title: '[A] Team Falcons vs. Rival', stage: 'A', live: null },
            { platform: 'twitch', channel: 'pgl', videoId: null, title: '[A] Team Falcons vs Rival', stage: 'A', live: true },
          ],
        }
      }
      if (method === 'resolveScheduleYouTubeStream') {
        return {
          ok: true,
          value: {
            status: 'matched',
            url: 'https://www.youtube.com/watch?v=wsOLGm305Dk',
            candidates: [
              { videoId: 'Vz0HzIrMyfA', url: 'https://www.youtube.com/watch?v=Vz0HzIrMyfA', title: '[B] BB Team vs. Nemiga Gaming', stage: 'B' },
              { videoId: 'wsOLGm305Dk', url: 'https://www.youtube.com/watch?v=wsOLGm305Dk', title: '[A] Team Falcons vs. Rival', stage: 'A' },
            ],
          },
        }
      }
      return { ok: true, value: [] }
    })
    const onWatch = vi.fn(), onClose = vi.fn()
    render(<ScheduleSheet onClose={onClose} onWatch={onWatch} />)
    await settle()

    const rowA = screen.getByRole('listitem', { name: 'Team Falcons 对 Rival' })
    fireEvent.click(within(rowA).getByRole('button', { name: /YouTube/ }))
    await settle()

    expect(invoke).toHaveBeenCalledWith('resolveScheduleYouTubeStream', expect.objectContaining({
      url: 'https://www.youtube.com/watch?v=Vz0HzIrMyfA',
      stageHint: 'A',
    }))
    expect(onWatch).toHaveBeenCalledWith('https://www.youtube.com/watch?v=wsOLGm305Dk')
    expect(onClose).toHaveBeenCalled()
  })

  it('does not silently open a conflicting YouTube link when stage resolution fails and disables other buttons while resolving', async () => {
    reply = schedule([
      match('a', 'Team Falcons', [
        { platform: 'twitch', entry: 'PGL', channel: 'pgl', url: 'https://www.twitch.tv/pgl', missing: null, videoId: null },
        { platform: 'youtube', entry: 'PGL', channel: null, url: 'https://www.youtube.com/watch?v=Vz0HzIrMyfA', missing: null, videoId: 'Vz0HzIrMyfA' },
      ]),
      {
        ...match('b', 'BB Team', [
          { platform: 'twitch', entry: 'PGL_CS2', channel: 'pgl_cs2', url: 'https://www.twitch.tv/pgl_cs2', missing: null, videoId: null },
        ]),
        teams: [{ name: 'BB Team', short: 'BB', logo: null }, { name: 'Nemiga Gaming', short: 'Nemiga', logo: null }],
      },
    ])
    let finishResolve!: (value: unknown) => void
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getCs2Schedule') return { ok: true, value: reply }
      if (method === 'getStreamTitles') {
        return {
          ok: true,
          value: [
            { platform: 'youtube', channel: 'PGL', videoId: 'Vz0HzIrMyfA', title: '[B] BB Team vs. Nemiga Gaming', stage: 'B', live: null },
          ],
        }
      }
      if (method === 'resolveScheduleYouTubeStream') {
        return new Promise((resolve) => { finishResolve = resolve })
      }
      return { ok: true, value: [] }
    })
    const onWatch = vi.fn(), onClose = vi.fn()
    render(<ScheduleSheet onClose={onClose} onWatch={onWatch} />)
    await settle()

    const rowA = screen.getByRole('listitem', { name: 'Team Falcons 对 Rival' })
    const rowB = screen.getByRole('listitem', { name: 'BB Team 对 Nemiga Gaming' })
    fireEvent.click(within(rowA).getByRole('button', { name: /YouTube/ }))

    // All stream buttons across rows are disabled while stage resolution is in flight.
    expect(within(rowA).getByRole('button', { name: /Twitch/ })).toBeDisabled()
    expect(within(rowB).getByRole('button', { name: /Twitch/ })).toBeDisabled()

    await act(async () => {
      finishResolve({ ok: false, code: 'unavailable', message: '无法获取频道直播列表' })
    })
    await settle()

    expect(onWatch).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    const picker = within(rowA).getByRole('group', { name: /YouTube 舞台选择/ })
    expect(picker).toHaveTextContent('原 YouTube 链接与本场对阵不符')
    fireEvent.click(within(picker).getByRole('button', { name: '仍打开原链接' }))
    expect(onWatch).toHaveBeenCalledWith('https://www.youtube.com/watch?v=Vz0HzIrMyfA')
    expect(onClose).toHaveBeenCalled()
  })
})
