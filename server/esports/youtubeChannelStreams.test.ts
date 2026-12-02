import { describe, expect, it, vi } from 'vitest'
import { PinnedDispatcherPool } from '../safeFetch'
import {
  parseYouTubeChannelLiveStreams,
  scheduleYouTubeResolveArguments,
  selectYouTubeStageForMatch,
  YouTubeChannelStreams,
} from './youtubeChannelStreams'

function streamsPageHtml(items: unknown[]): string {
  const initialData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              selected: true,
              endpoint: { commandMetadata: { webCommandMetadata: { url: '/@pgl/streams' } } },
              content: { richGridRenderer: { contents: items } },
            },
          },
        ],
      },
    },
  }
  return `<!doctype html><html><body><script>var ytInitialData = ${JSON.stringify(initialData)};</script></body></html>`
}

function lockupVideo(id: string, title: string, badgeStyle: string, extra: Record<string, unknown> = {}) {
  return {
    richItemRenderer: {
      content: {
        lockupViewModel: {
          contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
          contentId: id,
          contentImage: {
            thumbnailViewModel: {
              overlays: [{ thumbnailBottomOverlayViewModel: { badges: [{ thumbnailBadgeViewModel: { badgeStyle } }] } }],
            },
          },
          metadata: { lockupMetadataViewModel: { title: { content: title } } },
          ...extra,
        },
      },
    },
  }
}

describe('youtubeChannelStreams', () => {
  it('extracts all live streams from a channel streams tab and ignores replays and upcoming items', () => {
    const html = streamsPageHtml([
      lockupVideo('Vz0HzIrMyfA', '[B] BB Team vs. Nemiga Gaming - PGL Major Singapore 2026', 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE'),
      lockupVideo('wsOLGm305Dk', '[A] Team Falcons vs. 100 Thieves - PGL Major Singapore 2026', 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE'),
      lockupVideo('Upcoming123', '[C] Upcoming Match', 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE', { upcomingEventData: { startTime: '9999999999' } }),
      lockupVideo('Replay12345', '[A] Yesterday Replay', 'THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT'),
    ])

    expect(parseYouTubeChannelLiveStreams(html)).toEqual([
      {
        videoId: 'Vz0HzIrMyfA',
        url: 'https://www.youtube.com/watch?v=Vz0HzIrMyfA',
        title: '[B] BB Team vs. Nemiga Gaming - PGL Major Singapore 2026',
        stage: 'B',
      },
      {
        videoId: 'wsOLGm305Dk',
        url: 'https://www.youtube.com/watch?v=wsOLGm305Dk',
        title: '[A] Team Falcons vs. 100 Thieves - PGL Major Singapore 2026',
        stage: 'A',
      },
    ])
  })

  it('matches concurrent stages by team names, stage hint, or secondary flag, and stays ambiguous when uncertain', () => {
    const candidates = [
      { videoId: 'Vz0HzIrMyfA', url: 'https://www.youtube.com/watch?v=Vz0HzIrMyfA', title: '[B] BB Team vs. Nemiga Gaming', stage: 'B' },
      { videoId: 'wsOLGm305Dk', url: 'https://www.youtube.com/watch?v=wsOLGm305Dk', title: '[A] Team Falcons vs. 100 Thieves', stage: 'A' },
    ]

    expect(selectYouTubeStageForMatch(candidates, {
      teams: ['BB Team', 'Nemiga Gaming'],
      otherLiveTeams: ['Team Falcons', '100 Thieves'],
    })).toMatchObject({ status: 'matched', url: 'https://www.youtube.com/watch?v=Vz0HzIrMyfA' })

    expect(selectYouTubeStageForMatch(candidates, {
      teams: ['Team Falcons', '100 Thieves'],
      otherLiveTeams: ['BB Team', 'Nemiga Gaming'],
    })).toMatchObject({ status: 'matched', url: 'https://www.youtube.com/watch?v=wsOLGm305Dk' })

    const genericTitles = [
      { videoId: 'StageA11111', url: 'https://www.youtube.com/watch?v=StageA11111', title: '[A] IEM Group Stage Day 1', stage: 'A' },
      { videoId: 'StageB22222', url: 'https://www.youtube.com/watch?v=StageB22222', title: '[B] IEM Group Stage Day 1', stage: 'B' },
    ]
    expect(selectYouTubeStageForMatch(genericTitles, {
      teams: ['NAVI', 'G2 Esports'],
      stageHint: 'B',
    })).toMatchObject({ status: 'matched', url: 'https://www.youtube.com/watch?v=StageB22222' })

    expect(selectYouTubeStageForMatch(genericTitles, {
      teams: ['NAVI', 'G2 Esports'],
      secondary: true,
    })).toMatchObject({ status: 'matched', url: 'https://www.youtube.com/watch?v=StageB22222' })

    expect(selectYouTubeStageForMatch(genericTitles, {
      teams: ['NAVI', 'G2 Esports'],
    })).toMatchObject({ status: 'ambiguous', url: null, candidates: genericTitles })
  })

  it('refuses invalid arguments and fetches channel /streams with caching', async () => {
    expect(() => scheduleYouTubeResolveArguments({ url: 'https://example.com/live', teams: ['A', 'B'] })).toThrow()
    expect(() => scheduleYouTubeResolveArguments({ url: 'https://www.youtube.com/PGL/live', teams: ['A'] })).toThrow()

    const html = streamsPageHtml([
      lockupVideo('Vz0HzIrMyfA', '[B] BB Team vs. Nemiga Gaming', 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE'),
      lockupVideo('wsOLGm305Dk', '[A] Team Falcons vs. 100 Thieves', 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE'),
    ])
    const request = vi.fn(async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }))
    const pool = new PinnedDispatcherPool()
    const controller = new AbortController()
    const service = new YouTubeChannelStreams(
      { request, resolve: async () => ['93.184.216.34'] },
      () => 1_796_191_572_508,
      controller.signal,
      pool,
    )
    try {
      const first = await service.resolve({
        url: 'https://www.youtube.com/PGL/live',
        teams: ['BB Team', 'Nemiga Gaming'],
        otherLiveTeams: ['Team Falcons', '100 Thieves'],
      })
      const second = await service.resolve({
        url: 'https://www.youtube.com/PGL/live',
        teams: ['Team Falcons', '100 Thieves'],
        otherLiveTeams: ['BB Team', 'Nemiga Gaming'],
      })
      expect(first.url).toBe('https://www.youtube.com/watch?v=Vz0HzIrMyfA')
      expect(second.url).toBe('https://www.youtube.com/watch?v=wsOLGm305Dk')
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      await service.dispose()
      await pool.dispose()
    }
  })
})
