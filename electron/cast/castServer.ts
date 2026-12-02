import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import type { CastMuxer } from './castMuxer'
import { isAllowedCastClient, normalizeIpv4 } from './networkInterfaces'
import { buildWatchPageHtml } from './watchPage'

export interface CastServerEndpoints {
  baseUrl: string
  hlsUrl: string
  tsUrl: string | null
  mp4Url: string
  watchUrl: string
  bindAddress: string
  port: number
}

export interface CastClientTelemetry {
  clientIp: string
  /** Seconds behind the active stream's live tail that the client is currently playing. */
  edgeLagSeconds: number
  /** Continuous media playhead (`video.currentTime`) on the fMP4 timeline when in `fmp4` mode. */
  mediaTimeSeconds?: number | null
  mode: 'fmp4' | 'hls'
  state: 'playing' | 'paused' | 'buffering'
  receivedAt: number
}

export interface CastServerStats {
  activeClients: number
  connectedAddresses: string[]
  totalRequests: number
  lastClientAddress: string | null
  lastClientAt: number | null
}

export interface CastServerOptions {
  bindAddress: string
  netmask: string
  /** Max distinct LAN client IP addresses allowed concurrently (default 4). */
  maxClients?: number
  /** Max concurrent in-flight HTTP requests across all clients (default 24). */
  maxConcurrentRequests?: number
  /** Max concurrent long-lived stream responses (`/live.mp4`, `/live.ts`) per client IP (default 4). */
  maxStreamsPerClient?: number
  /** Sliding TTL in ms for polling-only HLS players that do not hold an SSE connection (default 8000). */
  clientActiveTtlMs?: number
  /** Max wait in ms for `/live.ts` or `/live.mp4` socket drain before disconnecting a stalled client (default 10000). */
  tsDrainTimeoutMs?: number
  getMuxer: () => CastMuxer | null
  /** Optional lifecycle phase reporter so 503 responses distinguish rebuild windows from hard errors. */
  getPhase?: () => 'idle' | 'starting' | 'active' | 'rebuilding' | 'error'
  /** Optional directories from recently retired muxers kept readable briefly across rebuilds. */
  getFallbackDirectories?: () => readonly string[]
  onStatsChange?: (stats: CastServerStats) => void
  onClientTelemetry?: (telemetry: CastClientTelemetry | null) => void
}

const SEGMENT_FILE = /^(?:segment_\d+_\d{9}\.(?:ts|m4s)|init_\d+\.mp4)$/
const MAX_CLIENTS_DEFAULT = 4
const MAX_CONCURRENT_REQUESTS_DEFAULT = 24
const MAX_STREAMS_PER_CLIENT_DEFAULT = 4
const CLIENT_ACTIVE_TTL_MS_DEFAULT = 8_000
const TS_DRAIN_TIMEOUT_MS_DEFAULT = 10_000
const TS_MAX_BUFFERED_BYTES = 8 * 1024 * 1024
const MP4_MAX_BUFFERED_BYTES = 4 * 1024 * 1024
const MP4_MAX_REPLAY_BYTES = 32 * 1024 * 1024
const SSE_MAX_BUFFERED_BYTES = 256 * 1024
const MAX_HTTP_HEADER_BYTES = 8_192
const MAX_HTTP_HEADERS_COUNT = 64
const MAX_SSE_PER_CLIENT = 4
const TELEMETRY_BODY_TIMEOUT_MS = 5_000
const MAX_TELEMETRY_BYTES = 1024

function inside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | false | null {
  if (header === undefined) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (!match[1] && !match[2]) || size === 0) return false
  if (!match[1]) {
    const suffix = Number(match[2])
    return Number.isSafeInteger(suffix) && suffix > 0
      ? { start: Math.max(0, size - suffix), end: size - 1 }
      : false
  }
  const start = Number(match[1])
  const end = match[2] ? Number(match[2]) : size - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return false
  return { start, end: Math.min(end, size - 1) }
}

function waitForSocketDrain(res: ServerResponse, abort: AbortController, timeoutMs: number): Promise<boolean> {
  if (abort.signal.aborted || res.destroyed || res.writableEnded) return Promise.resolve(false)
  return new Promise<boolean>(resolve => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      abort.signal.removeEventListener('abort', onAbort)
      res.removeListener('drain', onDrain)
      res.removeListener('close', onClose)
      res.removeListener('error', onClose)
      resolve(ok)
    }
    const onAbort = () => finish(false)
    const onDrain = () => finish(true)
    const onClose = () => finish(false)
    const timer = setTimeout(() => {
      abort.abort()
      try { res.destroy() } catch {}
      finish(false)
    }, timeoutMs)
    timer.unref?.()
    abort.signal.addEventListener('abort', onAbort, { once: true })
    res.once('drain', onDrain)
    res.once('close', onClose)
    res.once('error', onClose)
  })
}

/**
 * On-demand single-interface LAN HTTP server for cast streams.
 * - Binds strictly to the user-selected IPv4 address (never 0.0.0.0).
 * - Requires a 128-bit per-session path token and private/same-subnet client IP.
 * - Exposes only the active cast HLS playlist/segments, optional complete-segment
 *   `/live.ts` endpoint, and lightweight same-origin `/watch` Safari playback page.
 */
export class CastServer {
  readonly token = randomBytes(16).toString('hex')
  private readonly maxClients: number
  private readonly maxConcurrentRequests: number
  private readonly maxStreamsPerClient: number
  private readonly clientActiveTtlMs: number
  private readonly tsDrainTimeoutMs: number
  private server?: Server
  private boundPort = 0
  private inFlightRequests = 0
  private readonly recentClientSeen = new Map<string, number>()
  private readonly streamingClients = new Map<string, number>()
  private readonly sseClients = new Map<string, Set<ServerResponse>>()
  private readonly sseClientIps = new Set<string>()
  private readonly clientSessionEpoch = new Map<string, number>()
  private lastTelemetryClientIp: string | null = null
  private pruneTimer?: ReturnType<typeof setInterval>
  private ssePingTimer?: ReturnType<typeof setInterval>
  private totalRequests = 0
  private lastClientAddress: string | null = null
  private lastClientAt: number | null = null
  private closed = false

  constructor(private readonly options: CastServerOptions) {
    this.maxClients = options.maxClients ?? MAX_CLIENTS_DEFAULT
    this.maxConcurrentRequests = options.maxConcurrentRequests ?? MAX_CONCURRENT_REQUESTS_DEFAULT
    this.maxStreamsPerClient = options.maxStreamsPerClient ?? MAX_STREAMS_PER_CLIENT_DEFAULT
    this.clientActiveTtlMs = options.clientActiveTtlMs ?? CLIENT_ACTIVE_TTL_MS_DEFAULT
    this.tsDrainTimeoutMs = options.tsDrainTimeoutMs ?? TS_DRAIN_TIMEOUT_MS_DEFAULT
  }

  private bumpClientEpoch(clientIp: string): void {
    this.clientSessionEpoch.set(clientIp, (this.clientSessionEpoch.get(clientIp) ?? 0) + 1)
  }

  private writeSseEvent(res: ServerResponse, payload: string): void {
    if (res.destroyed || res.writableEnded) return
    if (res.writableLength > SSE_MAX_BUFFERED_BYTES) {
      try { res.destroy() } catch {}
      return
    }
    try {
      res.write(payload)
    } catch {
      try { res.destroy() } catch {}
    }
  }

  private pruneExpiredClients(now = Date.now()): boolean {
    let changed = false
    for (const [ip, seenAt] of this.recentClientSeen) {
      if ((this.streamingClients.get(ip) ?? 0) > 0 || (this.sseClients.get(ip)?.size ?? 0) > 0) continue
      if (now - seenAt > this.clientActiveTtlMs) {
        this.recentClientSeen.delete(ip)
        changed = true
      }
    }
    return changed
  }

  private connectedClientList(now = Date.now()): string[] {
    this.pruneExpiredClients(now)
    const ips = new Set<string>(this.recentClientSeen.keys())
    for (const [ip, count] of this.streamingClients) {
      if (count > 0) ips.add(ip)
    }
    for (const [ip, sockets] of this.sseClients) {
      if (sockets.size > 0) ips.add(ip)
    }
    return [...ips].sort()
  }

  get stats(): CastServerStats {
    const connectedAddresses = this.connectedClientList()
    return {
      activeClients: connectedAddresses.length,
      connectedAddresses,
      totalRequests: this.totalRequests,
      lastClientAddress: this.lastClientAddress,
      lastClientAt: this.lastClientAt,
    }
  }

  endpoints(tsAvailable: boolean): CastServerEndpoints {
    const baseUrl = `http://${this.options.bindAddress}:${this.boundPort}/cast/${this.token}`
    return {
      baseUrl,
      hlsUrl: `${baseUrl}/index.m3u8`,
      tsUrl: tsAvailable ? `${baseUrl}/live.ts` : null,
      mp4Url: `${baseUrl}/live.mp4`,
      watchUrl: `${baseUrl}/watch`,
      bindAddress: this.options.bindAddress,
      port: this.boundPort,
    }
  }

  /** Notify connected `/watch` SSE clients that the underlying muxer was rebuilt. */
  notifyReload(): void {
    if (this.closed) return
    for (const sockets of this.sseClients.values()) {
      for (const res of [...sockets]) {
        this.writeSseEvent(res, 'event: reload\ndata: {}\n\n')
      }
    }
  }

  async start(): Promise<CastServerEndpoints> {
    if (this.closed) throw new Error('cast server already closed')
    const bindAddress = normalizeIpv4(this.options.bindAddress)
    if (!bindAddress || bindAddress === '0.0.0.0') {
      throw new Error('投屏服务仅允许绑定指定单一 IPv4 接口，禁止绑定 0.0.0.0')
    }
    const server = http.createServer({
      maxHeaderSize: MAX_HTTP_HEADER_BYTES,
      headersTimeout: 10_000,
      keepAliveTimeout: 5_000,
    }, (req, res) => {
      void this.handleRequest(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'cache-control': 'no-store' })
        res.end()
      })
    })
    server.maxHeadersCount = MAX_HTTP_HEADERS_COUNT
    this.server = server
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, bindAddress, () => {
          server.removeListener('error', reject)
          const addr = server.address() as AddressInfo | null
          if (!addr || typeof addr.port !== 'number') {
            reject(new Error('无法获取投屏监听端口'))
            return
          }
          this.boundPort = addr.port
          resolve()
        })
      })
    } catch (error) {
      if (this.server === server) this.server = undefined
      throw error
    }
    if (this.closed) {
      if (this.server === server) this.server = undefined
      server.closeAllConnections?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
      throw new Error('cast server already closed')
    }
    this.pruneTimer = setInterval(() => {
      if (!this.closed && this.pruneExpiredClients()) this.emitStats()
    }, 2_000)
    this.pruneTimer.unref?.()
    this.ssePingTimer = setInterval(() => {
      if (this.closed) return
      for (const sockets of this.sseClients.values()) {
        for (const res of [...sockets]) {
          this.writeSseEvent(res, ': ping\n\n')
        }
      }
    }, 10_000)
    this.ssePingTimer.unref?.()
    return this.endpoints(true)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.pruneTimer !== undefined) {
      clearInterval(this.pruneTimer)
      this.pruneTimer = undefined
    }
    if (this.ssePingTimer !== undefined) {
      clearInterval(this.ssePingTimer)
      this.ssePingTimer = undefined
    }
    for (const sockets of this.sseClients.values()) {
      for (const res of sockets) {
        try { res.end() } catch {}
      }
    }
    this.sseClients.clear()
    this.sseClientIps.clear()
    this.clientSessionEpoch.clear()
    this.recentClientSeen.clear()
    this.streamingClients.clear()
    this.lastTelemetryClientIp = null
    const server = this.server
    this.server = undefined
    if (!server) return
    server.closeAllConnections?.()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
    })
  }

  private emitStats(): void {
    try {
      this.options.onStatsChange?.(this.stats)
    } catch {
      /* Isolate stats listeners. */
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const commonHeaders: Record<string, string> = {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    }
    const remote = req.socket.remoteAddress
    if (!isAllowedCastClient(remote, this.options.bindAddress, this.options.netmask)) {
      res.writeHead(403, commonHeaders)
      res.end()
      return
    }
    let pathname: string
    try {
      pathname = new URL(req.url ?? '/', 'http://cast.local').pathname
    } catch {
      res.writeHead(400, commonHeaders)
      res.end()
      return
    }
    const prefix = `/cast/${this.token}/`
    if (!pathname.startsWith(prefix)) {
      res.writeHead(404, commonHeaders)
      res.end()
      return
    }
    const resource = pathname.slice(prefix.length)
    if (!resource || resource.includes('/') || resource.includes('\\') || resource.includes('..')) {
      res.writeHead(404, commonHeaders)
      res.end()
      return
    }
    if (resource === 'telemetry') {
      if (req.method !== 'POST') {
        res.writeHead(405, { ...commonHeaders, allow: 'POST' })
        res.end()
        return
      }
    } else if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...commonHeaders, allow: 'GET, HEAD' })
      res.end()
      return
    }

    const clientIp = normalizeIpv4(remote) ?? remote ?? 'unknown'
    const now = Date.now()
    const knownClients = this.connectedClientList(now)
    const isKnownClient = knownClients.includes(clientIp)
    if (
      this.inFlightRequests >= this.maxConcurrentRequests
      || (!isKnownClient && knownClients.length >= this.maxClients)
    ) {
      res.writeHead(503, { ...commonHeaders, 'retry-after': '1', 'x-cast-status': 'busy' })
      res.end()
      return
    }

    if (resource === 'telemetry') {
      this.inFlightRequests += 1
      let released = false
      const releaseTelemetry = () => {
        if (released) return
        released = true
        this.inFlightRequests = Math.max(0, this.inFlightRequests - 1)
      }
      res.once('close', releaseTelemetry)
      res.once('finish', releaseTelemetry)
      try {
        await this.handleTelemetry(req, res, clientIp, commonHeaders)
      } finally {
        releaseTelemetry()
      }
      return
    }

    if (resource === 'events') {
      this.handleEvents(req, res, clientIp, commonHeaders)
      return
    }

    this.inFlightRequests += 1
    this.totalRequests += 1
    // If this IP uses an SSE /watch session, SSE owns its instant online/offline presence;
    // otherwise track via short sliding window for external HLS players.
    const startedUnderSse = this.sseClientIps.has(clientIp)
    const reqEpoch = this.clientSessionEpoch.get(clientIp) ?? 0
    if (!startedUnderSse) {
      this.recentClientSeen.set(clientIp, now)
    }
    this.lastClientAddress = clientIp
    this.lastClientAt = now
    this.emitStats()

    let released = false
    let trackedStream = false
    const release = () => {
      if (released) return
      released = true
      this.inFlightRequests = Math.max(0, this.inFlightRequests - 1)
      if (trackedStream) {
        const remaining = Math.max(0, (this.streamingClients.get(clientIp) ?? 1) - 1)
        if (remaining === 0) this.streamingClients.delete(clientIp)
        else this.streamingClients.set(clientIp, remaining)
      }
      if (
        !this.closed
        && !startedUnderSse
        && !this.sseClientIps.has(clientIp)
        && (this.clientSessionEpoch.get(clientIp) ?? 0) === reqEpoch
      ) {
        this.recentClientSeen.set(clientIp, Date.now())
      }
      this.emitStats()
    }
    res.once('close', release)
    res.once('finish', release)

    if (resource === 'watch') {
      const html = Buffer.from(buildWatchPageHtml('./index.m3u8'), 'utf8')
      res.writeHead(200, {
        ...commonHeaders,
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(html.byteLength),
        'content-security-policy': "default-src 'self'; media-src 'self' blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
      })
      res.end(req.method === 'HEAD' ? undefined : html)
      return
    }

    const muxer = this.options.getMuxer()
    const snapshot = muxer?.outputSnapshot()
    if (!muxer || !snapshot) {
      res.writeHead(503, { ...commonHeaders, 'retry-after': '1', 'x-cast-status': 'rebuilding' })
      res.end()
      return
    }

    if (resource === 'index.m3u8') {
      let body: Buffer
      try {
        body = await readFile(snapshot.playlistPath)
      } catch {
        res.writeHead(503, { ...commonHeaders, 'retry-after': '1', 'x-cast-status': 'rebuilding' })
        res.end()
        return
      }
      res.writeHead(200, {
        ...commonHeaders,
        'content-type': 'application/vnd.apple.mpegurl',
        'content-length': String(body.byteLength),
        'transfermode.dlna.org': 'Streaming',
      })
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }

    if (resource === 'live.mp4') {
      if (req.method !== 'HEAD' && (this.streamingClients.get(clientIp) ?? 0) >= this.maxStreamsPerClient) {
        res.writeHead(503, { ...commonHeaders, 'retry-after': '1', 'x-cast-status': 'busy' })
        res.end()
        return
      }
      const fmp4 = muxer.fmp4
      const abort = new AbortController()
      req.once('close', () => abort.abort())
      res.once('close', () => abort.abort())
      if (!fmp4 || !(await fmp4.waitUntilReady(abort.signal, 8_000))) {
        if (!res.headersSent) {
          const status = this.options.getPhase?.() === 'rebuilding' || this.options.getPhase?.() === 'starting'
            ? 'rebuilding'
            : 'waiting-keyframe'
          res.writeHead(503, { ...commonHeaders, 'retry-after': '1', 'x-cast-status': status })
          res.end()
        }
        return
      }
      if (abort.signal.aborted || res.destroyed || res.writableEnded) return
      if (req.method !== 'HEAD' && (this.streamingClients.get(clientIp) ?? 0) >= this.maxStreamsPerClient) {
        res.writeHead(503, { ...commonHeaders, 'retry-after': '1', 'x-cast-status': 'busy' })
        res.end()
        return
      }
      const recentDurations = snapshot.segments.slice(-3).map(s => s.duration).filter(d => Number.isFinite(d) && d > 0)
      const segDuration = recentDurations.length > 0
        ? Math.min(5, Math.max(1.5, Math.max(...recentDurations)))
        : 2.5
      res.writeHead(200, {
        ...commonHeaders,
        'content-type': 'video/mp4',
        'x-cast-mime': fmp4.mimeType,
        'x-cast-seg-duration': segDuration.toFixed(2),
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      trackedStream = true
      this.streamingClients.set(clientIp, (this.streamingClients.get(clientIp) ?? 0) + 1)

      // Queue initial GOP replay separately so large keyframe GOPs (>4 MiB) stream out with
      // drain-aware backpressure rather than tripping the live-fragment buffer circuit breaker.
      const replayQueue: Buffer[] = []
      let replayBytes = 0
      const liveQueue: Buffer[] = []
      let liveBytes = 0
      let isInitialReplay = true
      let streamEnded = false
      let flushing = false
      let unsubscribed = false
      let rawUnsubscribe: (() => void) | null = null

      const unsubscribe = () => {
        if (unsubscribed) return
        unsubscribed = true
        rawUnsubscribe?.()
        rawUnsubscribe = null
      }

      const dropClient = () => {
        unsubscribe()
        replayQueue.length = 0
        liveQueue.length = 0
        liveBytes = 0
        abort.abort()
        if (!res.destroyed) {
          try { res.destroy() } catch {}
        }
      }

      const flush = async () => {
        if (flushing) return
        flushing = true
        try {
          while (!abort.signal.aborted && !res.destroyed && !res.writableEnded) {
            let chunk: Buffer | undefined
            if (replayQueue.length > 0) {
              chunk = replayQueue.shift()!
            } else if (liveQueue.length > 0) {
              chunk = liveQueue.shift()!
              liveBytes -= chunk.byteLength
            } else {
              break
            }
            let ok: boolean
            try {
              ok = res.write(chunk)
            } catch {
              dropClient()
              return
            }
            if (!ok) {
              const drained = await waitForSocketDrain(res, abort, this.tsDrainTimeoutMs)
              if (!drained) {
                dropClient()
                return
              }
            }
          }
          if (streamEnded && !abort.signal.aborted && !res.destroyed && !res.writableEnded) {
            res.end()
          }
        } finally {
          flushing = false
          if (
            !abort.signal.aborted
            && !res.destroyed
            && !res.writableEnded
            && (replayQueue.length > 0 || liveQueue.length > 0)
          ) {
            void flush()
          }
        }
      }

      rawUnsubscribe = fmp4.subscribe({
        write: chunk => {
          if (unsubscribed || abort.signal.aborted || res.destroyed || res.writableEnded) {
            unsubscribe()
            return
          }
          if (isInitialReplay) {
            if (replayBytes + chunk.byteLength > MP4_MAX_REPLAY_BYTES) {
              dropClient()
              return
            }
            replayBytes += chunk.byteLength
            replayQueue.push(chunk)
            return
          }
          if (liveBytes + res.writableLength + chunk.byteLength > MP4_MAX_BUFFERED_BYTES) {
            // Drop slow/stalled client instead of buffering unbounded memory.
            dropClient()
            return
          }
          liveQueue.push(chunk)
          liveBytes += chunk.byteLength
          void flush()
        },
        end: () => {
          streamEnded = true
          unsubscribe()
          void flush()
        },
      })
      isInitialReplay = false
      if (unsubscribed || abort.signal.aborted) {
        rawUnsubscribe()
        rawUnsubscribe = null
      }
      abort.signal.addEventListener('abort', () => {
        unsubscribe()
        replayQueue.length = 0
        liveQueue.length = 0
        liveBytes = 0
      }, { once: true })
      if (abort.signal.aborted) {
        unsubscribe()
        replayQueue.length = 0
        liveQueue.length = 0
        liveBytes = 0
        return
      }
      void flush()
      return
    }

    if (resource === 'live.ts') {
      if (snapshot.outputContainer !== 'mpegts') {
        res.writeHead(415, commonHeaders)
        res.end()
        return
      }
      if (req.method !== 'HEAD' && (this.streamingClients.get(clientIp) ?? 0) >= this.maxStreamsPerClient) {
        res.writeHead(503, { ...commonHeaders, 'retry-after': '1', 'x-cast-status': 'busy' })
        res.end()
        return
      }
      res.writeHead(200, {
        ...commonHeaders,
        'content-type': 'video/mp2t',
        'transfermode.dlna.org': 'Streaming',
        'contentfeatures.dlna.org': 'DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000',
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      trackedStream = true
      this.streamingClients.set(clientIp, (this.streamingClients.get(clientIp) ?? 0) + 1)
      const abort = new AbortController()
      req.once('close', () => abort.abort())
      res.once('close', () => abort.abort())
      try {
        for await (const chunk of muxer.streamCompleteTsSegments(abort.signal)) {
          if (abort.signal.aborted || res.destroyed) break
          if (res.writableLength > TS_MAX_BUFFERED_BYTES) {
            abort.abort()
            res.destroy()
            break
          }
          if (!res.write(chunk)) {
            const drained = await waitForSocketDrain(res, abort, this.tsDrainTimeoutMs)
            if (!drained) break
          }
        }
      } catch {
        /* Client disconnect or muxer stopped. */
      }
      if (!res.writableEnded && !res.destroyed) res.end()
      return
    }

    if (!SEGMENT_FILE.test(resource)) {
      res.writeHead(404, commonHeaders)
      res.end()
      return
    }

    const candidateDirs = [snapshot.directory, ...(this.options.getFallbackDirectories?.() ?? [])]
    for (const dir of candidateDirs) {
      const candidate = path.resolve(dir, resource)
      if (!inside(dir, candidate)) continue
      try {
        const [baseReal, fileReal, fileLstat, fileStat] = await Promise.all([
          realpath(dir),
          realpath(candidate),
          lstat(candidate),
          stat(candidate),
        ])
        if (fileLstat.isSymbolicLink() || !inside(baseReal, fileReal) || !fileStat.isFile()) {
          res.writeHead(403, commonHeaders)
          res.end()
          return
        }
        const range = parseByteRange(req.headers.range, fileStat.size)
        if (range === false) {
          res.writeHead(416, { ...commonHeaders, 'content-range': `bytes */${fileStat.size}` })
          res.end()
          return
        }
        const start = range?.start ?? 0
        const end = range?.end ?? Math.max(0, fileStat.size - 1)
        const contentLength = fileStat.size === 0 ? 0 : end - start + 1
        res.writeHead(range ? 206 : 200, {
          ...commonHeaders,
          'content-type': resource.endsWith('.ts') ? 'video/mp2t' : 'video/mp4',
          'accept-ranges': 'bytes',
          'content-length': String(contentLength),
          ...(range ? { 'content-range': `bytes ${start}-${end}/${fileStat.size}` } : {}),
          'transfermode.dlna.org': 'Streaming',
        })
        if (req.method === 'HEAD' || contentLength === 0) {
          res.end()
          return
        }
        const stream = createReadStream(fileReal, { start, end, autoClose: true })
        const destroyStream = () => stream.destroy()
        req.once('close', destroyStream)
        stream.once('error', () => { if (!res.writableEnded) res.end() })
        stream.pipe(res)
        return
      } catch {
        // Try next candidate directory (e.g. recently retired muxer during rebuild).
      }
    }
    res.writeHead(404, commonHeaders)
    res.end()
  }

  private handleEvents(
    req: IncomingMessage,
    res: ServerResponse,
    clientIp: string,
    commonHeaders: Record<string, string>,
  ): void {
    this.inFlightRequests += 1
    res.writeHead(200, {
      ...commonHeaders,
      'content-type': 'text/event-stream; charset=utf-8',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()
    this.writeSseEvent(res, 'event: ready\ndata: {"ok":true}\n\n')

    let set = this.sseClients.get(clientIp)
    if (!set) {
      set = new Set()
      this.sseClients.set(clientIp, set)
    }
    while (set.size >= MAX_SSE_PER_CLIENT) {
      const oldest = set.values().next().value
      if (!oldest) break
      set.delete(oldest)
      try { oldest.end() } catch {}
    }
    set.add(res)
    this.sseClientIps.add(clientIp)
    this.recentClientSeen.delete(clientIp)
    this.totalRequests += 1
    this.lastClientAddress = clientIp
    this.lastClientAt = Date.now()
    this.emitStats()

    let closed = false
    const cleanup = () => {
      if (closed) return
      closed = true
      this.inFlightRequests = Math.max(0, this.inFlightRequests - 1)
      const current = this.sseClients.get(clientIp)
      if (current) {
        current.delete(res)
        if (current.size === 0) {
          this.sseClients.delete(clientIp)
          this.sseClientIps.delete(clientIp)
          this.recentClientSeen.delete(clientIp)
          this.bumpClientEpoch(clientIp)
          if (this.lastTelemetryClientIp === clientIp) {
            this.lastTelemetryClientIp = null
            try { this.options.onClientTelemetry?.(null) } catch {}
          }
        }
      } else {
        this.sseClientIps.delete(clientIp)
        this.bumpClientEpoch(clientIp)
      }
      this.emitStats()
    }
    req.once('close', cleanup)
    res.once('close', cleanup)
  }

  private async handleTelemetry(
    req: IncomingMessage,
    res: ServerResponse,
    clientIp: string,
    commonHeaders: Record<string, string>,
  ): Promise<void> {
    const chunks: Buffer[] = []
    let bytes = 0
    let timedOut = false
    const bodyTimer = setTimeout(() => {
      timedOut = true
      try { req.destroy() } catch {}
    }, TELEMETRY_BODY_TIMEOUT_MS)
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += buf.byteLength
        if (bytes > MAX_TELEMETRY_BYTES) {
          res.writeHead(413, commonHeaders)
          res.end()
          return
        }
        chunks.push(buf)
      }
    } catch {
      if (!res.headersSent) {
        res.writeHead(timedOut ? 408 : 400, commonHeaders)
        res.end()
      }
      return
    } finally {
      clearTimeout(bodyTimer)
    }
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
    } catch {
      res.writeHead(400, commonHeaders)
      res.end()
      return
    }
    if (parsed.event === 'bye') {
      const sockets = this.sseClients.get(clientIp)
      if (sockets) {
        for (const sock of [...sockets]) {
          try { sock.end() } catch {}
        }
        this.sseClients.delete(clientIp)
      }
      this.sseClientIps.delete(clientIp)
      this.recentClientSeen.delete(clientIp)
      this.bumpClientEpoch(clientIp)
      if (this.lastTelemetryClientIp === clientIp) {
        this.lastTelemetryClientIp = null
        try { this.options.onClientTelemetry?.(null) } catch {}
      }
      this.emitStats()
      res.writeHead(204, commonHeaders)
      res.end()
      return
    }

    const state = parsed.state === 'playing' || parsed.state === 'paused' || parsed.state === 'buffering'
      ? parsed.state
      : 'playing'
    const mode = parsed.mode === 'fmp4' ? 'fmp4' : 'hls'
    const pdtMs = typeof parsed.pdtMs === 'number' && Number.isFinite(parsed.pdtMs) ? parsed.pdtMs : null
    const seekableLag = typeof parsed.seekableLagSeconds === 'number' && Number.isFinite(parsed.seekableLagSeconds)
      ? parsed.seekableLagSeconds
      : null
    const mediaTimeSeconds = mode === 'fmp4'
      && typeof parsed.mediaTimeSeconds === 'number'
      && Number.isFinite(parsed.mediaTimeSeconds)
      && parsed.mediaTimeSeconds >= 0
      ? parsed.mediaTimeSeconds
      : null

    const snapshot = this.options.getMuxer()?.outputSnapshot()
    let edgeLagSeconds: number | null = null
    if (mode === 'hls' && pdtMs !== null && snapshot?.lastSegmentEndPdtMs != null) {
      const candidate = (snapshot.lastSegmentEndPdtMs - pdtMs) / 1_000
      if (Number.isFinite(candidate) && candidate >= -2 && candidate <= 120) {
        edgeLagSeconds = Math.max(0, candidate)
      }
    }
    if (edgeLagSeconds === null && seekableLag !== null && seekableLag >= 0 && seekableLag <= 120) {
      edgeLagSeconds = seekableLag
    }

    if (edgeLagSeconds !== null) {
      this.lastTelemetryClientIp = clientIp
      try {
        this.options.onClientTelemetry?.({
          clientIp,
          edgeLagSeconds: Math.round(edgeLagSeconds * 100) / 100,
          mediaTimeSeconds,
          mode,
          state,
          receivedAt: Date.now(),
        })
      } catch {}
    }

    res.writeHead(204, commonHeaders)
    res.end()
  }
}
