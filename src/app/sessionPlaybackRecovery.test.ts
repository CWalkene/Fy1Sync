import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Session } from './session'
import { hlsLoader } from '../media/hlsController'
import type { FrameMeasureRequest, FrameMeasurement } from '../sync/frameHashSampler'
import { primeMediaElement } from '../test/setup'

const sessions: Session[] = []
const source = { kind: 'progressive' as const, url: '/test.mp4', input: 'test', label: '测试', loop: false, viaProxy: false }
const originalLoader = hlsLoader.load
const tick = async () => { for (let index = 0; index < 20; index++) await Promise.resolve() }

function hlsFixture() {
  const instances: FakeHls[] = []
  class FakeHls {
    static isSupported = () => true
    static Events = { MANIFEST_PARSED: 'manifest', LEVEL_LOADED: 'playlist', LEVEL_SWITCHING: 'switching',
      LEVEL_SWITCHED: 'switched', FRAG_CHANGED: 'changed', FRAG_LOADING: 'loading', FRAG_LOADED: 'loaded',
      FRAG_BUFFERED: 'buffered', ERROR: 'error' }
    static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
    handlers = new Map<string, (event: string, data: any) => void>()
    levels = []
    currentLevel = -1
    nextLevel = -1
    autoLevelEnabled = true
    liveSyncPosition = 90
    constructor() { instances.push(this) }
    on(event: string, handler: (event: string, data: any) => void) { this.handlers.set(event, handler) }
    emit(event: string, data: any = {}) { this.handlers.get(event)?.(event, data) }
    loadSource() {}
    attachMedia() {}
    destroy() {}
    startLoad() {}
    recoverMediaError() {}
  }
  hlsLoader.load = async () => ({ default: FakeHls }) as unknown as Awaited<ReturnType<typeof hlsLoader.load>>
  return instances
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0) })
afterEach(() => {
  sessions.splice(0).forEach(session => session.dispose())
  hlsLoader.load = originalLoader
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function harness(options: { hls?: boolean; measureFrames?: (request: FrameMeasureRequest) => Promise<FrameMeasurement>; readingClock?: () => number } = {}) {
  const session = new Session({ measureFrames: options.measureFrames, readingClock: options.readingClock })
  sessions.push(session)
  for (const role of ['official', 'commentary'] as const) {
    await session.loadSource(role, { ...source, kind: options.hls ? 'hls' : 'progressive' })
    primeMediaElement(session.engine.element(role), { currentTime: 100 })
  }
  await session.setPlaying(true)
  const step = async (official = 0.5, commentary = 0.5) => {
    for (const role of ['official', 'commentary'] as const) {
      const video = session.engine.element(role)
      primeMediaElement(video, { currentTime: video.currentTime + (role === 'official' ? official : commentary) })
    }
    await vi.advanceTimersByTimeAsync(500)
    session.flush()
  }
  const stall = async () => { for (let i = 0; i < 4; i++) await step(0, 0.5) }
  const recover = async () => { await step(); await step() }
  await step()
  return { session, step, stall, recover }
}

describe('playback recovery authorization', () => {
  it.each(['disabled', 'revoked'] as const)('only prompts after a stall when %s, without moving either picture', async mode => {
    const h = await harness()
    if (mode === 'revoked') { h.session.setAutoSyncEnabled(true); await h.session.applyOffset(0); await h.step() }
    const run = vi.spyOn(h.session.autoSync, 'run')
    const authorize = vi.spyOn(h.session.autoSync, 'authorize')
    const seek = vi.spyOn(h.session.engine, 'seek')
    await h.stall(); await h.recover()
    expect(h.session.flush().playbackRecovery).toEqual({ kind: 'stall', driftSeconds: 2 })
    expect(run).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
    expect(seek).not.toHaveBeenCalled()
    expect(h.session.engine.element('official').currentTime).toBe(mode === 'revoked' ? 102 : 101.5)
    expect(h.session.engine.element('commentary').currentTime).toBe(mode === 'revoked' ? 104 : 103.5)
    if (mode === 'revoked') expect(h.session.autoSync.autoApplyAuthorized).toBe(false)
  })

  it('runs once without reauthorizing and keeps the prompt after failure', async () => {
    const h = await harness()
    h.session.setAutoSyncEnabled(true)
    const authorize = vi.spyOn(h.session.autoSync, 'authorize')
    const run = vi.spyOn(h.session.autoSync, 'run')
    await h.stall(); await h.recover()
    for (let i = 0; i < 8; i++) await h.step()
    expect(run).toHaveBeenCalledTimes(1)
    expect(authorize).not.toHaveBeenCalled()
    expect(h.session.flush().playbackRecovery?.kind).toBe('stall')
    expect(h.session.autoSync.result?.failure).not.toBeNull()
  })

  it('shares the running gate with a simultaneous scheduler tick', async () => {
    let finish!: () => void
    const measureFrames = vi.fn(() => new Promise<FrameMeasurement>(resolve => {
      finish = () => resolve({ samples: { official: 0, commentary: 0 }, message: '画面匹配已取消' })
    }))
    const h = await harness({ measureFrames })
    h.session.setAutoSyncInterval(15)
    h.session.setAutoSyncEnabled(true)
    await h.stall(); await h.recover()
    expect(measureFrames).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(measureFrames).toHaveBeenCalledTimes(1)
    await h.session.applyOffset(0)
    expect(h.session.autoSync.autoApplyAuthorized).toBe(false)
    finish(); await tick()
    expect(h.session.flush().playbackRecovery).toBeNull()
  })

  it('coalesces recovery with a due scheduler tick even when failure is immediate', async () => {
    const h = await harness()
    h.session.setAutoSyncInterval(15)
    h.session.setAutoSyncEnabled(true)
    const run = vi.spyOn(h.session.autoSync, 'run')
    for (let i = 0; i < 24; i++) await h.step()
    await h.stall(); await h.recover()
    expect(run).toHaveBeenCalledTimes(1)
    expect(h.session.flush().playbackRecovery?.kind).toBe('stall')
    expect(h.session.flush().autoSync.nextRunInSeconds).toBe(15)
  })

  it.each(['offset', 'seek', 'source'] as const)('clears the prompt on manual %s', async action => {
    const h = await harness()
    await h.stall(); await h.recover()
    expect(h.session.flush().playbackRecovery).not.toBeNull()
    if (action === 'offset') await h.session.applyOffset(1)
    if (action === 'seek') await h.session.seekPlayback('official', -1)
    if (action === 'source') await h.session.loadSource('official', source)
    expect(h.session.flush().playbackRecovery).toBeNull()
  })

  it.each(['explicit', 'recovery'] as const)('clears the prompt after successful %s alignment', async mode => {
    const measureFrames = async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      const residual = request.fresh ? 0 : 4 - request.appliedOffsetSeconds
      const total = request.appliedOffsetSeconds + residual
      return {
        samples: { official: 24, commentary: 24 },
        estimate: {
          status: 'ok',
          residualSeconds: residual,
          totalOffsetSeconds: total,
          direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
          rewindSeconds: Math.abs(total) <= 0.1 ? 0 : Math.abs(total),
          confidence: 0.96,
          officialAnchorSpread: 0.01,
          commentaryAnchorSpread: 0.01,
          officialEvents: 24,
          commentaryEvents: 24,
        },
      }
    }
    const h = await harness({ measureFrames })
    vi.spyOn(h.session.autoSync as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(async ms => {
      for (const role of ['official', 'commentary'] as const) {
        const video = h.session.engine.element(role)
        primeMediaElement(video, { currentTime: video.currentTime + ms / 1000 * video.playbackRate })
      }
    })
    if (mode === 'recovery') h.session.setAutoSyncEnabled(true)
    const authorize = vi.spyOn(h.session.autoSync, 'authorize')
    await h.stall(); await h.recover()
    if (mode === 'explicit') expect(h.session.flush().playbackRecovery).not.toBeNull()
    const aligning = mode === 'explicit' ? h.session.syncNow() : null
    await vi.advanceTimersByTimeAsync(1000)
    const result = aligning ? await aligning : h.session.autoSync.result
    expect(result?.applied).toBe(true)
    expect(authorize).toHaveBeenCalledTimes(mode === 'explicit' ? 1 : 0)
    expect(h.session.flush().playbackRecovery).toBeNull()
    expect(h.session.flush().notices.some(notice => notice.text === '已自动对齐')).toBe(mode === 'explicit')
  })

  it.each(['pip', 'changing', 'seek', 'quality'] as const)('discards observation across %s and rebuilds its baseline', async mode => {
    const instances = hlsFixture()
    const h = await harness({ hls: true })
    const video = h.session.engine.element('official')
    let generation = 0
    if (mode === 'pip') h.session.setPresentationReduced(true)
    if (mode === 'changing') generation = h.session.beginSourceChange('official')
    if (mode === 'seek') Object.defineProperty(video, 'seeking', { configurable: true, value: true })
    if (mode === 'quality') instances[0]!.emit('switching')
    await h.stall()
    instances[0]!.emit('changed', { frag: { cc: 1 } })
    instances[0]!.emit('changed', { frag: { cc: 2 } })
    await h.step(0, 0.5)
    if (mode === 'pip') h.session.setPresentationReduced(false)
    if (mode === 'changing') h.session.endSourceChange('official', generation)
    if (mode === 'seek') Object.defineProperty(video, 'seeking', { configurable: true, value: false })
    if (mode === 'quality') instances[0]!.emit('switched', { level: 0 })
    await h.recover(); await h.step()
    expect(h.session.flush().playbackRecovery).toBeNull()
  })

  it('diagnoses a single playing source even when its peer is empty', async () => {
    const h = await harness()
    h.session.unloadSource('commentary')
    for (let i = 0; i < 5; i++) await h.step(0, 0)
    expect(h.session.flush().playbackDiagnostics.official).toMatchObject({ ongoing: true })
    expect(h.session.flush().playbackRecovery).toBeNull()
  })

  it('rebuilds the baseline even if a quality switch begins and ends between ticks', async () => {
    const instances = hlsFixture()
    const h = await harness({ hls: true })
    await h.stall()
    instances[0]!.emit('switching')
    instances[0]!.emit('switched', { level: 0 })
    await h.recover(); await h.step()
    expect(h.session.flush().playbackRecovery).toBeNull()
  })

  it('waits for stalled playback to recover before handling a content discontinuity', async () => {
    const instances = hlsFixture()
    const h = await harness({ hls: true })
    instances[0]!.emit('changed', { frag: { cc: 1 } })
    await h.stall()
    instances[0]!.emit('changed', { frag: { cc: 2 } })
    await h.step(0, 0.5)
    expect(h.session.flush().playbackRecovery).toBeNull()
    await h.recover()
    expect(h.session.flush().playbackRecovery).toEqual({ kind: 'reconnect', driftSeconds: null })
  })

  it('stops sampling on suspend and dispose', async () => {
    const h = await harness()
    h.session.suspend()
    const before = h.session.exportPlaybackDiagnostics()
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.session.exportPlaybackDiagnostics()).toEqual(before)
    h.session.dispose()
    await vi.advanceTimersByTimeAsync(5000)
  })
})

describe('hls renderer evidence and continuity', () => {
  it('ignores initial, equal and decreasing cc; only increasing cc prompts', async () => {
    const instances = hlsFixture()
    const h = await harness({ hls: true })
    for (const cc of [4, 4, 3]) {
      instances[0]!.emit('changed', { frag: { cc } })
      await h.step()
      expect(h.session.flush().playbackRecovery).toBeNull()
    }
    instances[0]!.emit('changed', { frag: { cc: 5 } })
    await h.step()
    expect(h.session.flush().playbackRecovery).toEqual({ kind: 'reconnect', driftSeconds: null })
  })

  it('ignores continuity and telemetry from the previous attachment generation', async () => {
    const instances = hlsFixture()
    const h = await harness({ hls: true })
    const old = instances[0]!
    old.emit('changed', { frag: { cc: 1 } })
    await h.session.loadSource('official', source)
    primeMediaElement(h.session.engine.element('official'), { currentTime: 20 })
    await h.session.engine.element('official').play()
    old.emit('changed', { frag: { cc: 2 } })
    old.emit('playlist', { details: { live: true, fragments: [{ start: 0, duration: 999 }] } })
    old.emit('loading', { frag: { type: 'main', cc: 2, level: 0, sn: 1, start: 0, duration: 999 } })
    await h.step()
    expect(h.session.flush().playbackRecovery).toBeNull()
    expect(h.session.engine.playbackSample('official')).toMatchObject({ discontinuities: 0, playlistEnd: null, fragment: null })
  })

  it('records playlist edges and fragment elapsed phases without exporting requests', async () => {
    const instances = hlsFixture()
    const h = await harness({ hls: true })
    const player = instances[0]!
    const frag = { type: 'main', cc: 1, level: 0, sn: 1, start: 100, duration: 4, url: 'secret-url' }
    player.emit('playlist', { details: { live: true, fragments: [frag] } })
    player.emit('loading', { frag })
    await vi.advanceTimersByTimeAsync(200)
    player.emit('loaded', { frag })
    const loaded = h.session.engine.playbackSample('official')
    expect(loaded).toMatchObject({ playlistStart: 100, playlistEnd: 104,
      fragment: { phase: 'loaded', start: 100, end: 104 } })
    expect(loaded.fragment!.loadMs).toBeGreaterThanOrEqual(200)
    expect(loaded.fragment!.elapsedMs).toBe(0)
    player.emit('buffered', { frag })
    player.emit('loaded', { frag: { ...frag, sn: 0 } })
    expect(h.session.engine.playbackSample('official').fragment?.phase).toBe('buffered')
    await h.step()
    expect(JSON.stringify(h.session.exportPlaybackDiagnostics())).not.toContain('secret-url')
  })
})

describe('staged live official recovery pipeline', () => {
  async function liveHarness(options: { localBuffer?: boolean } = {}) {
    const instances = hlsFixture()
    const session = new Session()
    sessions.push(session)
    const officialUrl = options.localBuffer ? '/buffer/official/index.m3u8' : '/live/official.m3u8'
    await session.loadSource('official', { ...source, kind: 'hls', url: officialUrl })
    await session.loadSource('commentary', { ...source, kind: 'hls', url: '/live/commentary.m3u8' })
    let seekableEndO = 150
    let seekableEndC = 150
    primeMediaElement(session.engine.element('official'), { duration: Infinity, currentTime: 120, seekableStart: 0, seekableEnd: seekableEndO })
    primeMediaElement(session.engine.element('commentary'), { duration: Infinity, currentTime: 145, seekableStart: 0, seekableEnd: seekableEndC })
    instances[0]!.liveSyncPosition = 144
    instances[1]!.liveSyncPosition = 144
    await session.setPlaying(true)
    const step = async (officialDelta = 0.5, commentaryDelta = 0.5, edgeAdvance = 0.5, officialReadyState = 4) => {
      seekableEndO += edgeAdvance
      seekableEndC += edgeAdvance
      instances[0]!.liveSyncPosition = seekableEndO - 4
      instances[1]!.liveSyncPosition = seekableEndC - 4
      const vO = session.engine.element('official')
      const vC = session.engine.element('commentary')
      primeMediaElement(vO, { duration: Infinity, currentTime: vO.currentTime + officialDelta, seekableStart: 0, seekableEnd: seekableEndO })
      if (officialReadyState !== 4) {
        Object.defineProperty(vO, 'readyState', { configurable: true, value: officialReadyState })
        vO.dispatchEvent(new Event('waiting'))
      }
      primeMediaElement(vC, { duration: Infinity, currentTime: vC.currentTime + commentaryDelta, seekableStart: 0, seekableEnd: seekableEndC })
      await vi.advanceTimersByTimeAsync(500)
      session.flush()
    }
    await step()
    return { session, instances, step, getSeekableEndO: () => seekableEndO }
  }

  it('catches official up to a safe live target and waits for buffer stability before fallback sync even with auto-sync off', async () => {
    const h = await liveHarness()
    expect(h.session.settings.autoSyncEnabled).toBe(false)
    const seekSpy = vi.spyOn(h.session.engine, 'seek')

    // Viewer switches to commentary fallback while official is lagging and stalled.
    h.session.setMainRole('commentary')
    h.session.beginOfficialFallbackRecovery()
    expect(h.session.isOfficialRecoveryReadyForSync()).toBe(false)
    expect(h.session.flush().playbackRecovery?.phase).toBe('waiting')

    // Stage 1: official resumes advancing for 1s -> triggers Stage 2 catch-up seek to safe live target.
    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await tick()
    expect(seekSpy).toHaveBeenCalledTimes(1)
    expect(seekSpy.mock.calls[0]![0]).toBe('official')
    // Safe target stays ~4s behind live edge rather than jumping to 0-margin seekableEnd.
    const landed = seekSpy.mock.calls[0]![1]
    expect(h.getSeekableEndO() - landed).toBeCloseTo(4, 1)
    expect(h.session.flush().playbackRecovery?.phase).toBe('stabilizing')
    expect(h.session.isOfficialRecoveryReadyForSync()).toBe(false)

    // Stage 3: waits 3s of continuous buffered playback before marking ready for Stage 4 sync.
    for (let i = 0; i < 6; i++) await h.step(0.5, 0.5)
    expect(h.session.isOfficialRecoveryReadyForSync()).toBe(false)
    await h.step(0.5, 0.5)
    expect(h.session.isOfficialRecoveryReadyForSync()).toBe(true)
    expect(h.session.flush().playbackRecovery?.phase).toBe('syncing')
  })

  it('catches background official up without touching commentary when auto-sync is off outside fallback', async () => {
    const h = await liveHarness()
    h.session.setMainRole('commentary')
    const seekSpy = vi.spyOn(h.session.engine, 'seek')
    const runSpy = vi.spyOn(h.session.autoSync, 'run')

    // Official stalls for 2s then resumes for 1s.
    for (let i = 0; i < 4; i++) await h.step(0, 0.5)
    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await tick()

    expect(seekSpy).toHaveBeenCalledTimes(1)
    expect(seekSpy.mock.calls[0]![0]).toBe('official')
    expect(h.session.flush().playbackRecovery?.phase).toBe('stabilizing')

    // After 3s of stable playback, exposes prompt without auto-running alignment on main commentary.
    for (let i = 0; i < 7; i++) await h.step(0.5, 0.5)
    expect(runSpy).not.toHaveBeenCalled()
    expect(h.session.flush().playbackRecovery).toMatchObject({ kind: 'stall' })
    expect(h.session.flush().playbackRecovery?.phase).toBeUndefined()
  })

  it('smoothly catches up main official stream after a short stall (<= 5s) without seeking', async () => {
    const h = await liveHarness()
    const seekSpy = vi.spyOn(h.session.engine, 'seek')
    const vO = h.session.engine.element('official')
    const vC = h.session.engine.element('commentary')

    // Official stalls 2s (within 5s smooth limit) while staying on main screen with auto-sync off.
    for (let i = 0; i < 4; i++) await h.step(0, 0.5)
    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await tick()

    expect(seekSpy).not.toHaveBeenCalled()
    expect(vO.playbackRate).toBe(1.25)
    expect(vC.playbackRate).toBe(1)
    expect(h.session.flush().playbackRecovery?.phase).toBe('catching-up')

    // Advance official at 1.25x relative to commentary until the 2s drift is recovered.
    for (let i = 0; i < 16; i++) await h.step(0.625, 0.5)
    expect(vO.playbackRate).toBe(1)
    expect(h.session.flush().playbackRecovery).toBeNull()
  })

  it('does not move or speed up main official stream after a long stall (> 5s) when auto-sync is disabled', async () => {
    const h = await liveHarness()
    const seekSpy = vi.spyOn(h.session.engine, 'seek')
    const vO = h.session.engine.element('official')

    // 6s stall exceeds the 5s smooth limit: never force long speed-up or surprise seek on main official.
    for (let i = 0; i < 12; i++) await h.step(0, 0.5)
    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await tick()

    expect(seekSpy).not.toHaveBeenCalled()
    expect(vO.playbackRate).toBe(1)
    expect(h.session.flush().playbackRecovery).toMatchObject({ kind: 'stall', driftSeconds: 6 })
    expect(h.session.flush().playbackRecovery?.phase).toBeUndefined()
  })

  it('smoothly catches up commentary after a <= 5s stall without seeking or touching official', async () => {
    const h = await liveHarness()
    const seekSpy = vi.spyOn(h.session.engine, 'seek')
    const vO = h.session.engine.element('official')
    const vC = h.session.engine.element('commentary')

    // Commentary starts near safe edge (145 vs 150) and stalls 3s -> lags ~4s behind safe target (<= 5s).
    for (let i = 0; i < 6; i++) await h.step(0.5, 0)
    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await tick()

    expect(seekSpy).not.toHaveBeenCalled()
    expect(vO.playbackRate).toBe(1)
    expect(vC.playbackRate).toBe(1.25)
    expect(h.session.flush().playbackRecovery).toMatchObject({ kind: 'stall', phase: 'catching-up', role: 'commentary' })
  })

  it('seeks commentary directly to safe live target and stabilizes when stall lag exceeds 5s', async () => {
    const h = await liveHarness()
    const seekSpy = vi.spyOn(h.session.engine, 'seek')
    const vC = h.session.engine.element('commentary')

    // Commentary stalls 7s -> lags > 5s behind safe live target, so skip speed-up and jump directly.
    for (let i = 0; i < 14; i++) await h.step(0.5, 0)
    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await tick()

    expect(seekSpy).toHaveBeenCalledTimes(1)
    expect(seekSpy.mock.calls[0]![0]).toBe('commentary')
    expect(vC.playbackRate).toBe(1)
    expect(h.session.flush().playbackRecovery).toMatchObject({ kind: 'stall', phase: 'stabilizing', role: 'commentary' })

    // After 3s stable buffering, falls back to ready prompt (auto-sync is off).
    for (let i = 0; i < 7; i++) await h.step(0.5, 0.5)
    expect(h.session.flush().playbackRecovery).toMatchObject({ kind: 'stall' })
    expect(h.session.flush().playbackRecovery?.phase).toBeUndefined()
  })

  it('resets stabilization to waiting if official re-stalls mid-buffer wait', async () => {
    const h = await liveHarness()
    h.session.setMainRole('commentary')
    h.session.beginOfficialFallbackRecovery()

    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await tick()
    expect(h.session.flush().playbackRecovery?.phase).toBe('stabilizing')

    // Official buffers again mid-stabilization.
    await h.step(0, 0.5, 0.5, 2)
    expect(h.session.flush().playbackRecovery?.phase).toBe('waiting')
    expect(h.session.isOfficialRecoveryReadyForSync()).toBe(false)

    // Recovers again -> finishes stabilization and becomes ready.
    for (let i = 0; i < 12; i++) await h.step(0.5, 0.5)
    await tick()
    expect(h.session.isOfficialRecoveryReadyForSync()).toBe(true)
  })

  it('does not trigger auto-sync when commentary smooth catch-up aborts early due to starvation', async () => {
    const h = await liveHarness()
    h.session.setAutoSyncEnabled(true)
    const runSpy = vi.spyOn(h.session.autoSync, 'run')
    const vC = h.session.engine.element('commentary')

    for (let i = 0; i < 6; i++) await h.step(0.5, 0)
    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await tick()

    expect(vC.playbackRate).toBe(1.25)
    expect(h.session.flush().playbackRecovery).toMatchObject({ kind: 'stall', phase: 'catching-up', role: 'commentary' })

    // Starve commentary buffer during smooth catch-up so it exits with completed=false.
    Object.defineProperty(vC, 'buffered', {
      configurable: true,
      value: { length: 1, start: () => 0, end: () => vC.currentTime + 0.05 },
    })
    await vi.advanceTimersByTimeAsync(100)
    await tick()

    expect(vC.playbackRate).toBe(1)
    expect(runSpy).not.toHaveBeenCalled()
    expect(h.session.flush().playbackRecovery).toEqual({ kind: 'stall', driftSeconds: 3, role: 'commentary' })
  })

  it('strips catching-up phase when cancelLiveCatchup interrupts recovery catch-up', async () => {
    const h = await liveHarness()
    const vO = h.session.engine.element('official')

    for (let i = 0; i < 4; i++) await h.step(0, 0.5)
    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await tick()

    expect(vO.playbackRate).toBe(1.25)
    expect(h.session.flush().playbackRecovery?.phase).toBe('catching-up')

    h.session.cancelLiveCatchup()
    expect(vO.playbackRate).toBe(1)
    expect(h.session.flush().playbackRecovery).toEqual({ kind: 'stall', driftSeconds: 2 })
  })

  it('aborts main official gain catch-up if commentary pauses mid-recovery', async () => {
    const h = await liveHarness()
    const vO = h.session.engine.element('official')
    const vC = h.session.engine.element('commentary')

    for (let i = 0; i < 4; i++) await h.step(0, 0.5)
    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await tick()

    expect(vO.playbackRate).toBe(1.25)
    Object.defineProperty(vC, 'paused', { configurable: true, value: true })
    await vi.advanceTimersByTimeAsync(100)
    await tick()

    expect(vO.playbackRate).toBe(1)
    expect(h.session.flush().playbackRecovery).toEqual({ kind: 'stall', driftSeconds: 2 })
  })

  it('catches stalled official up to its prior aligned position without overshooting to live edge', async () => {
    const h = await liveHarness()
    // Prior alignment holds official 12s behind live edge (e.g. overseas feed faster than commentary).
    await h.session.applyOffset(12)
    await tick()
    const vO = h.session.engine.element('official')
    primeMediaElement(vO, { duration: Infinity, currentTime: 118, seekableStart: 0, seekableEnd: h.getSeekableEndO() })
    const seekSpy = vi.spyOn(h.session.engine, 'seek')

    h.session.setMainRole('commentary')
    h.session.beginOfficialFallbackRecovery()

    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await h.step(0.5, 0.5)
    await tick()

    expect(seekSpy).toHaveBeenCalledTimes(1)
    expect(seekSpy.mock.calls[0]![0]).toBe('official')
    const landed = seekSpy.mock.calls[0]![1]
    // Lands ~16s behind seekableEnd (4s recovery margin + 12s prior official delay) instead of jumping to -4s.
    expect(h.getSeekableEndO() - landed).toBeCloseTo(16, 1)
    expect(h.session.flush().appliedRewind.official).toBeCloseTo(12, 1)
  })

  it('syncs recovered fallback official forward without pausing or rewinding commentary', async () => {
    const instances = hlsFixture()
    let measuredCalls = 0
    const measureFrames = async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      measuredCalls++
      const vO = session.engine.element('official')
      const vC = session.engine.element('commentary')
      // Same match event sits at equal PTS on both streams; official starts 4s behind commentary.
      const residual = request.fresh ? vO.currentTime - vC.currentTime : vO.currentTime - vC.currentTime
      const total = request.appliedOffsetSeconds + residual
      return {
        samples: { official: 24, commentary: 24 },
        estimate: {
          status: 'ok',
          residualSeconds: Math.round(residual * 1000) / 1000,
          totalOffsetSeconds: Math.round(total * 1000) / 1000,
          direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
          rewindSeconds: Math.abs(total) <= 0.1 ? 0 : Math.round(Math.abs(total) * 1000) / 1000,
          confidence: 0.96,
          officialAnchorSpread: 0.01,
          commentaryAnchorSpread: 0.01,
          officialEvents: 24,
          commentaryEvents: 24,
        },
      }
    }
    const session = new Session({ measureFrames })
    sessions.push(session)
    await session.loadSource('official', { ...source, kind: 'hls', url: '/buffer/official/index.m3u8' })
    await session.loadSource('commentary', { ...source, kind: 'hls', url: '/live/commentary.m3u8' })
    primeMediaElement(session.engine.element('official'), { duration: Infinity, currentTime: 141, seekableStart: 0, seekableEnd: 150 })
    primeMediaElement(session.engine.element('commentary'), { duration: Infinity, currentTime: 145, seekableStart: 0, seekableEnd: 150 })
    instances[0]!.liveSyncPosition = 146
    instances[1]!.liveSyncPosition = 146
    await session.setPlaying(true)
    vi.spyOn(session.autoSync as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(async ms => {
      for (const role of ['official', 'commentary'] as const) {
        const video = session.engine.element(role)
        primeMediaElement(video, { duration: Infinity, currentTime: video.currentTime + ms / 1000 * video.playbackRate, seekableStart: 0, seekableEnd: 160 })
      }
    })

    const commentaryPause = vi.spyOn(session.engine.element('commentary'), 'pause')
    const seekSpy = vi.spyOn(session.engine, 'seek')
    session.setMainRole('commentary')
    session.beginOfficialFallbackRecovery()

    const result = await session.syncNow({ silentSuccess: true })
    expect(measuredCalls).toBeGreaterThanOrEqual(2)
    expect(result.phase).toBe('done')
    expect(commentaryPause).not.toHaveBeenCalled()
    expect(seekSpy.mock.calls.every(([role]) => role === 'official')).toBe(true)
    expect(session.engine.element('official').currentTime).toBeGreaterThanOrEqual(session.engine.element('commentary').currentTime - 0.2)
    expect(session.flush().appliedRewind).toEqual({ official: 0, commentary: 0 })
  })

  it('clears stale applied rewind when a local buffer stream revives back at the live edge', async () => {
    const h = await liveHarness({ localBuffer: true })
    await h.session.applyOffset(10)
    expect(h.session.flush().appliedRewind.official).toBeCloseTo(10, 1)

    const descriptor = h.session.snapshot.media.official.descriptor!
    await (h.session as unknown as { reviveLocalBuffer(role: 'official', d: typeof descriptor): Promise<void> })
      .reviveLocalBuffer('official', descriptor)
    expect(h.session.flush().appliedRewind.official).toBe(0)
    expect(h.session.flush().requestedOffsetSeconds).toBe(0)
  })
})
