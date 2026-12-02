import { metadataConfig } from '../config'
import { FeatureApiError } from '../featureApiError'
import { networkContext, type NetworkContext } from '../networkPolicy'
import { readPlatformText } from '../platformResponse'
import { parseYouTubeUrl } from '../platforms/youtube'
import {
  collectYouTubeVideoNodes,
  extractYouTubeScriptData,
  findYouTubeSelectedTab,
  isYouTubeLiveVideoNode,
  YOUTUBE_VIDEO_ID,
  ytText,
} from '../platforms/youtubePage'
import { PinnedDispatcherPool, safeFetch, type Resolver } from '../safeFetch'
import { titleMatchesTeam } from './huyaOfficialMatch'
import { object, readJson } from './metadataIo'
import { titleStage } from './streamTitles'
import type { Cs2Team, ScheduleYouTubeResolveInput, ScheduleYouTubeResolveResult, YouTubeStageCandidate } from './types'

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/144.0.0.0 Safari/537.36'
const CACHE_TTL_MS = 30_000
const MAX_CACHE_ENTRIES = 64

const invalid = (): never => { throw new FeatureApiError('invalid-arguments') }

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function cleanText(value: unknown, max = 500): string {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, max) : ''
}

/** Extract all currently live streams from a YouTube channel `/streams` HTML page. */
export function parseYouTubeChannelLiveStreams(html: string): YouTubeStageCandidate[] {
  const data = asRecord(extractYouTubeScriptData(html, 'ytInitialData'))
  if (!data.contents) return []
  const selected = findYouTubeSelectedTab(data.contents)
  const selectedUrl = cleanText(asRecord(asRecord(asRecord(selected?.endpoint).commandMetadata).webCommandMetadata).url)
  if (!selected?.content || (selectedUrl && !selectedUrl.replace(/\/$/, '').endsWith('/streams'))) return []
  const seen = new Set<string>()
  const result: YouTubeStageCandidate[] = []
  for (const video of collectYouTubeVideoNodes(selected.content, { budget: 25_000 })) {
    const rawId = cleanText(video.videoId ?? video.contentId, 32)
    if (!YOUTUBE_VIDEO_ID.test(rawId) || seen.has(rawId)) continue
    if (!isYouTubeLiveVideoNode(video)) continue
    const title = ytText(video.title ?? asRecord(asRecord(video.metadata).lockupMetadataViewModel).title)
    seen.add(rawId)
    result.push({
      videoId: rawId,
      url: `https://www.youtube.com/watch?v=${rawId}`,
      title,
      stage: title ? titleStage(title) : null,
    })
  }
  return result
}

function stageMatches(candidateStage: string | null, hint: string): boolean {
  if (!candidateStage) return false
  const stage = candidateStage.trim().toUpperCase()
  const target = hint.trim().toUpperCase()
  if (stage === target) return true
  if ((target === 'A' || target === '主舞台') && (stage === 'A' || stage === '主舞台')) return true
  if ((target === 'B' || target === '副舞台') && (stage === 'B' || stage === '副舞台')) return true
  return false
}

/**
 * Pick the exact YouTube live stream belonging to a scheduled CS2 match among a channel's
 * concurrent broadcasts. Returns `ambiguous` instead of guessing whenever multiple streams
 * remain plausible or the only live stream clearly belongs to another match.
 */
export function selectYouTubeStageForMatch(
  candidates: readonly YouTubeStageCandidate[],
  input: Pick<ScheduleYouTubeResolveInput, 'teams' | 'teamShorts' | 'otherLiveTeams' | 'stageHint' | 'secondary'>,
): ScheduleYouTubeResolveResult {
  const list = [...candidates]
  if (list.length === 0) return { status: 'none', url: null, candidates: [] }

  const teamA: Cs2Team = { name: input.teams[0], short: input.teamShorts?.[0] ?? null, logo: null }
  const teamB: Cs2Team = { name: input.teams[1], short: input.teamShorts?.[1] ?? null, logo: null }
  const ownNames = new Set([teamA.name, teamA.short, teamB.name, teamB.short]
    .filter((value): value is string => Boolean(value)).map(value => value.toLowerCase()))
  const otherTeams: Cs2Team[] = (input.otherLiveTeams ?? [])
    .filter(name => !ownNames.has(name.toLowerCase()))
    .map(name => ({ name, short: null, logo: null }))

  const matchesOwn = (title: string) => ({
    a: titleMatchesTeam(title, teamA),
    b: titleMatchesTeam(title, teamB),
  })
  const matchesOther = (title: string) => otherTeams.some(team => titleMatchesTeam(title, team))

  const stageHint = input.stageHint?.trim() || null

  if (list.length === 1) {
    const only = list[0]!
    const own = matchesOwn(only.title)
    if (!own.a && !own.b) {
      if (matchesOther(only.title)) {
        return { status: 'ambiguous', url: null, candidates: list }
      }
      if (only.stage) {
        if (stageHint) {
          if (!stageMatches(only.stage, stageHint)) {
            return { status: 'ambiguous', url: null, candidates: list }
          }
        } else if (input.secondary === true && stageMatches(only.stage, 'A')) {
          return { status: 'ambiguous', url: null, candidates: list }
        } else if (input.secondary === false && !stageMatches(only.stage, 'A')) {
          return { status: 'ambiguous', url: null, candidates: list }
        }
      }
    }
    return { status: 'matched', url: only.url, candidates: list }
  }

  const bothTeams = list.filter(candidate => {
    const own = matchesOwn(candidate.title)
    return own.a && own.b
  })
  if (bothTeams.length === 1) return { status: 'matched', url: bothTeams[0]!.url, candidates: list }

  const exclusiveTeam = list.filter(candidate => {
    const own = matchesOwn(candidate.title)
    return (own.a || own.b) && !matchesOther(candidate.title)
  })
  if (exclusiveTeam.length === 1) return { status: 'matched', url: exclusiveTeam[0]!.url, candidates: list }

  if (stageHint) {
    const byStage = list.filter(candidate => stageMatches(candidate.stage, stageHint))
    if (byStage.length === 1) {
      const own = matchesOwn(byStage[0]!.title)
      if (own.a || own.b || !matchesOther(byStage[0]!.title)) {
        return { status: 'matched', url: byStage[0]!.url, candidates: list }
      }
    }
  }

  if (input.secondary === true) {
    const secondaryMatches = list.filter(candidate => candidate.stage === 'B' || candidate.stage === '副舞台')
    if (secondaryMatches.length === 1) {
      const own = matchesOwn(secondaryMatches[0]!.title)
      if (own.a || own.b || !matchesOther(secondaryMatches[0]!.title)) {
        return { status: 'matched', url: secondaryMatches[0]!.url, candidates: list }
      }
    }
  } else if (input.secondary === false) {
    const primaryMatches = list.filter(candidate => candidate.stage === 'A' || candidate.stage === '主舞台')
    if (primaryMatches.length === 1) {
      const own = matchesOwn(primaryMatches[0]!.title)
      if (own.a || own.b || !matchesOther(primaryMatches[0]!.title)) {
        return { status: 'matched', url: primaryMatches[0]!.url, candidates: list }
      }
    }
  }

  return { status: 'ambiguous', url: null, candidates: list }
}

const allowedKeys = new Set(['url', 'teams', 'teamShorts', 'otherLiveTeams', 'stageHint', 'secondary'])
function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
}

export function scheduleYouTubeResolveArguments(raw: unknown): ScheduleYouTubeResolveInput {
  if (!object(raw) || Object.keys(raw).some(key => !allowedKeys.has(key))) return invalid()
  if (!validText(raw.url, 2_000)) return invalid()
  const normalizedUrl = parseYouTubeUrl(raw.url)
  if (!normalizedUrl) return invalid()
  if (!Array.isArray(raw.teams) || raw.teams.length !== 2 || !validText(raw.teams[0], 200) || !validText(raw.teams[1], 200)) {
    return invalid()
  }
  let teamShorts: [string | null, string | null] | undefined
  if (raw.teamShorts !== undefined) {
    if (!Array.isArray(raw.teamShorts) || raw.teamShorts.length !== 2) return invalid()
    const parsed = raw.teamShorts.map(item => {
      if (item === null) return null
      if (!validText(item, 100)) return invalid()
      return item.trim()
    })
    teamShorts = [parsed[0]!, parsed[1]!]
  }
  let otherLiveTeams: string[] | undefined
  if (raw.otherLiveTeams !== undefined) {
    if (!Array.isArray(raw.otherLiveTeams) || raw.otherLiveTeams.length > 32) return invalid()
    otherLiveTeams = raw.otherLiveTeams.map(item => validText(item, 200) ? item.trim() : invalid())
  }
  let stageHint: string | null | undefined
  if (raw.stageHint !== undefined) {
    if (raw.stageHint !== null && !validText(raw.stageHint, 64)) return invalid()
    stageHint = raw.stageHint === null ? null : raw.stageHint.trim()
  }
  if (raw.secondary !== undefined && raw.secondary !== null && typeof raw.secondary !== 'boolean') return invalid()
  return {
    url: normalizedUrl,
    teams: [raw.teams[0].trim(), raw.teams[1].trim()],
    ...(teamShorts ? { teamShorts } : {}),
    ...(otherLiveTeams ? { otherLiveTeams } : {}),
    ...(stageHint !== undefined ? { stageHint } : {}),
    ...(raw.secondary !== undefined ? { secondary: raw.secondary as boolean | null } : {}),
  }
}

interface Dependencies {
  request?: typeof fetch
  resolve?: Resolver
  network?: () => NetworkContext
}

export class YouTubeChannelStreams {
  private readonly cache = new Map<string, { at: number; candidates: YouTubeStageCandidate[] }>()
  private readonly flights = new Map<string, Promise<YouTubeStageCandidate[]>>()

  constructor(
    private readonly options: Dependencies,
    private readonly now: () => number,
    private readonly signal: AbortSignal,
    private readonly pool: PinnedDispatcherPool,
  ) {}

  async resolve(raw: unknown): Promise<ScheduleYouTubeResolveResult> {
    const input = scheduleYouTubeResolveArguments(raw)
    this.signal.throwIfAborted()
    const streamsUrl = await this.streamsPageUrl(input.url)
    if (!streamsUrl) return { status: 'none', url: null, candidates: [] }
    const candidates = await this.listLive(streamsUrl)
    return selectYouTubeStageForMatch(candidates, input)
  }

  private network(): NetworkContext {
    return this.options.network?.() ?? networkContext('youtube')
  }

  private async streamsPageUrl(normalizedUrl: string): Promise<string | null> {
    if (normalizedUrl.endsWith('/live')) {
      return `${normalizedUrl.slice(0, -'/live'.length)}/streams`
    }
    const videoId = new URL(normalizedUrl).searchParams.get('v')
    if (!videoId || !YOUTUBE_VIDEO_ID.test(videoId)) return null
    try {
      const oembedUrl = 'https://www.youtube.com/oembed?' + new URLSearchParams({
        url: `https://www.youtube.com/watch?v=${videoId}`,
        format: 'json',
      })
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(12_000)])
      const result = await safeFetch(oembedUrl, metadataConfig(), {
        signal,
        resolve: this.options.resolve,
        dispatcherPool: this.pool,
        fetchImpl: this.options.request,
        network: this.network(),
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json', 'Accept-Encoding': 'gzip' },
      })
      const payload = await readJson(result.response, undefined, signal)
      const authorUrl = object(payload) && typeof payload.author_url === 'string' ? parseYouTubeUrl(payload.author_url) : null
      return authorUrl?.endsWith('/live') ? `${authorUrl.slice(0, -'/live'.length)}/streams` : null
    } catch {
      return null
    }
  }

  private async listLive(streamsUrl: string): Promise<YouTubeStageCandidate[]> {
    const key = streamsUrl.toLowerCase()
    const cached = this.cache.get(key)
    const now = this.now()
    if (cached && now >= cached.at && now - cached.at < CACHE_TTL_MS) {
      return structuredClone(cached.candidates)
    }
    let work = this.flights.get(key)
    if (!work) {
      work = this.fetchLive(streamsUrl).then(({ ok, candidates }) => {
        if (ok) {
          if (this.cache.size >= MAX_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!)
          this.cache.set(key, { at: this.now(), candidates })
        }
        return candidates
      }).finally(() => { this.flights.delete(key) })
      this.flights.set(key, work)
    }
    return structuredClone(await work)
  }

  private async fetchLive(streamsUrl: string): Promise<{ ok: boolean; candidates: YouTubeStageCandidate[] }> {
    try {
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(15_000)])
      const result = await safeFetch(streamsUrl, {
        enabled: true,
        hosts: ['www.youtube.com', 'youtube.com'],
        allowNonStandardPorts: false,
        maxRedirects: 3,
        requestTimeoutMs: 15_000,
      }, {
        signal,
        resolve: this.options.resolve,
        dispatcherPool: this.pool,
        fetchImpl: this.options.request,
        network: this.network(),
        headers: {
          'User-Agent': BROWSER_UA,
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Encoding': 'gzip',
        },
      })
      if (!result.response.ok) {
        await result.response.body?.cancel()
        return { ok: false, candidates: [] }
      }
      const html = await readPlatformText(result.response, signal)
      return { ok: true, candidates: parseYouTubeChannelLiveStreams(html) }
    } catch {
      return { ok: false, candidates: [] }
    }
  }

  async dispose(): Promise<void> {
    await Promise.allSettled(this.flights.values())
    this.cache.clear()
  }
}
