import { createHash } from 'node:crypto'

const WBI_MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
] as const

export function deriveBilibiliWbiKey(wbiImg: unknown): string | undefined {
  const row = wbiImg && typeof wbiImg === 'object' && !Array.isArray(wbiImg)
    ? wbiImg as Record<string, unknown>
    : {}
  const seed = [row.img_url, row.sub_url]
    .map(url => typeof url === 'string' ? url.split('/').pop()!.split('.')[0] : '')
    .join('')
  if (!/^[0-9a-f]{64}$/i.test(seed)) return undefined
  return WBI_MIXIN_KEY_ENC_TAB.map(index => seed[index]).join('').slice(0, 32)
}

export function signBilibili(params: Record<string, string>, key: string): string {
  const query = Object.keys(params).sort().map(name =>
    `${encodeURIComponent(name)}=${encodeURIComponent(params[name]!.replace(/[!'()*]/g, ''))}`).join('&')
  return `${query}&w_rid=${createHash('md5').update(query + key).digest('hex')}`
}
