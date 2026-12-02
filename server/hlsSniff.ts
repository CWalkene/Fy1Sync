import { ProxyError } from './safeFetch'

const SNIFF_LIMIT = 512

export interface SniffPlaylistOptions {
  signal?: AbortSignal
  /** Reject payloads whose 512-byte prefix remains ambiguous (e.g. only leading whitespace/BOM). */
  rejectAmbiguousPrefix?: boolean
}

export interface SniffPlaylistResult {
  playlist: boolean
  body: ReadableStream<Uint8Array>
}

/**
 * Inspect a bounded 512-byte prefix for `#EXTM3U` and return a replay stream preserving
 * already-read chunks. Cancels the underlying reader immediately if `signal` aborts.
 */
export async function sniffHlsPlaylist(
  body: ReadableStream<Uint8Array>,
  options: SniffPlaylistOptions = {},
): Promise<SniffPlaylistResult> {
  const { signal, rejectAmbiguousPrefix = false } = options
  const reader = body.getReader()
  const prefix: Uint8Array[] = []
  let sample: Buffer = Buffer.alloc(0)
  let done = false
  let playlist = false

  const readNext = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (!signal) return reader.read()
    if (signal.aborted) return Promise.reject(signal.reason)
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        void reader.cancel(signal.reason).catch(() => {})
        reject(signal.reason)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      reader.read().then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value) },
        error => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }

  try {
    while (sample.length < SNIFF_LIMIT) {
      signal?.throwIfAborted()
      const chunk = await readNext()
      signal?.throwIfAborted()
      if (chunk.done) { done = true; break }
      if (!chunk.value.byteLength) continue
      prefix.push(chunk.value)
      sample = Buffer.concat([sample, chunk.value.subarray(0, SNIFF_LIMIT - sample.length)])
      const text = new TextDecoder().decode(sample).replace(/^\uFEFF/, '').trimStart()
      if (text.startsWith('#EXTM3U')) { playlist = true; break }
      if (text && !'#EXTM3U'.startsWith(text) && ![0xef, 0xbb].includes(sample.at(-1)!)) break
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    try { reader.releaseLock() } catch { /* Already released. */ }
    throw error
  }

  if (rejectAmbiguousPrefix && !playlist && sample.length >= SNIFF_LIMIT
    && '#EXTM3U'.startsWith(new TextDecoder().decode(sample).replace(/^\uFEFF/, '').trimStart())) {
    await reader.cancel().catch(() => {})
    try { reader.releaseLock() } catch { /* Already released. */ }
    throw new ProxyError('upstream-failed', '媒体响应头部超过可识别范围', 502)
  }

  let index = 0
  return {
    playlist,
    body: new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (index < prefix.length) { controller.enqueue(prefix[index++]!); return }
        if (done) { reader.releaseLock(); controller.close(); return }
        try {
          const next = await reader.read()
          if (next.done) { done = true; reader.releaseLock(); controller.close() }
          else controller.enqueue(next.value)
        } catch (error) { controller.error(error) }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {})
        try { reader.releaseLock() } catch { /* Already released. */ }
      },
    }),
  }
}
