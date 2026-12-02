import { SyncRelayServer } from './server'

const port = Number(process.env.SYNC_RELAY_PORT ?? '5082')
if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('Invalid SYNC_RELAY_PORT')
const host = process.env.SYNC_RELAY_HOST ?? '127.0.0.1'
const trustProxy = process.env.SYNC_RELAY_TRUST_PROXY === '1' || process.env.SYNC_RELAY_TRUST_PROXY === 'true'
const rawTrustProxyHops = process.env.SYNC_RELAY_TRUST_PROXY_HOPS?.trim()
let trustProxyHops: number | undefined
if (rawTrustProxyHops) {
  const parsed = Number(rawTrustProxyHops)
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 16) throw new Error('Invalid SYNC_RELAY_TRUST_PROXY_HOPS')
  trustProxyHops = parsed
}
const allowedOrigins = process.env.SYNC_RELAY_ALLOWED_ORIGINS
  ?.split(',')
  .map(item => item.trim())
  .filter(Boolean)

const server = new SyncRelayServer({
  trustProxy,
  ...(trustProxyHops !== undefined ? { trustProxyHops } : {}),
  ...(allowedOrigins && allowedOrigins.length > 0 ? { allowedOrigins } : {}),
})

const stop = () => {
  void server.dispose().then(() => {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
  }).catch(() => {
    process.exitCode = 1
  })
}

process.on('SIGTERM', stop)
process.on('SIGINT', stop)

async function start(): Promise<void> {
  try {
    const addr = await server.start(host, port)
    console.log(JSON.stringify({ event: 'started', host: addr.host, port: addr.port }))
  } catch (error) {
    console.error(JSON.stringify({ event: 'start-failed', message: error instanceof Error ? error.message : String(error) }))
    await server.dispose()
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
    process.exitCode = 1
  }
}

void start()
