import { diagnosticDetails } from '../errorDetails'
import { isProxyConnectFailure } from '../proxyDispatcher'
import { dnsResolver, type PinnedDispatcherPool, ProxyError, safeFetch, type Resolver } from '../safeFetch'
import { LiquipediaCoolingDown, type LiquipediaRateLimit } from './liquipediaRateLimit'
import { liquipediaConfig, readJson } from './metadataIo'

export interface LiquipediaJsonRequestOptions {
  url: string
  userAgent: string
  signal: AbortSignal
  pool: PinnedDispatcherPool
  rateLimit: LiquipediaRateLimit
  now: () => number
  request?: typeof fetch
  resolve?: Resolver
  requestTimeoutMs?: number
  skipInitialCooldownCheck?: boolean
  reserveSlot: (signal: AbortSignal) => Promise<void>
  isQuotaError?: (error: unknown) => boolean
  onRateLimited?: (response: Response, signal: AbortSignal) => Promise<void>
  onSucceeded?: (startedAt: number) => void
  onDispatched?: () => void
  observeDnsCause?: boolean
  rethrowTransportAbortOn200?: boolean
}

/**
 * Shared Liquipedia MediaWiki JSON request runner enforcing timeout, slot reservation,
 * HTTP 429 cooldown recording, and MediaWiki soft `ratelimited` error detection.
 */
export async function fetchLiquipediaJson(options: LiquipediaJsonRequestOptions): Promise<unknown> {
  if (!options.skipInitialCooldownCheck) options.rateLimit.throwIfCooling()
  const config = liquipediaConfig()
  if (options.requestTimeoutMs !== undefined) config.requestTimeoutMs = options.requestTimeoutMs
  const transport = new AbortController()
  const signal = AbortSignal.any([options.signal, transport.signal])
  const startTimer = () => setTimeout(
    () => transport.abort(new DOMException('Metadata request timed out', 'TimeoutError')),
    config.requestTimeoutMs,
  )
  let timer: ReturnType<typeof setTimeout> | undefined = startTimer()
  let startedAt = options.now()
  let slotReserved = false
  let quotaError: unknown
  let dnsError: unknown
  const resolveHost = options.resolve ?? dnsResolver
  const recordLimit = options.onRateLimited ?? (async (response: Response, activeSignal: AbortSignal) => {
    await options.rateLimit.rateLimited(response.headers.get('retry-after'), activeSignal, response.headers.get('date'))
  })

  try {
    const result = await safeFetch(options.url, config, {
      signal,
      dispatcherPool: options.pool,
      resolve: options.observeDnsCause ? async hostname => {
        try { return await resolveHost(hostname) } catch (error) { dnsError = error; throw error }
      } : options.resolve,
      headers: {
        'User-Agent': options.userAgent,
        'Accept-Encoding': 'gzip',
        Accept: 'application/json',
      },
      fetchImpl: async (input, init) => {
        // Reserve immediately before dispatch so slow proxy/DNS lookups cannot bunch requests,
        // and reuse the reserved slot across PAC fallback routes after a proxy connect failure.
        if (!slotReserved) {
          try {
            clearTimeout(timer)
            timer = undefined
            await options.reserveSlot(signal)
            slotReserved = true
            timer = startTimer()
          } catch (error) {
            if (error instanceof LiquipediaCoolingDown || options.isQuotaError?.(error)) quotaError = error
            throw error
          }
        }
        startedAt = options.now()
        let response: Response
        try {
          response = await (options.request ?? fetch)(input, init)
        } catch (error) {
          if (!isProxyConnectFailure(error)) {
            slotReserved = false
            options.onDispatched?.()
          }
          throw error
        }
        slotReserved = false
        options.onDispatched?.()
        if (response.status === 429) await recordLimit(response, signal)
        return response
      },
    }).catch(error => {
      if (dnsError !== undefined && error instanceof ProxyError && error.reason === 'dns-failed') Object.assign(error, { cause: dnsError })
      throw quotaError ?? error
    })

    try {
      const payload = await readJson(result.response, undefined, signal)
      if (options.onSucceeded) options.onSucceeded(startedAt)
      else options.rateLimit.succeeded(startedAt)
      return payload
    } catch (error) {
      if (options.rethrowTransportAbortOn200 && result.response.status === 200 && transport.signal.aborted) {
        throw transport.signal.reason
      }
      const upstream = diagnosticDetails(error).upstream
      if (result.response.status !== 429 && upstream && typeof upstream === 'object' && !Array.isArray(upstream)
        && (upstream.code === 'ratelimited' || upstream.code === 'rate-limited')) {
        await recordLimit(result.response, signal)
      }
      throw error
    }
  } finally {
    clearTimeout(timer)
  }
}
