import type { ImgHTMLAttributes, ReactNode } from 'react'

export interface SafeImageUrlOptions {
  allowAppProtocol?: boolean
  allowDataImage?: boolean
}

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/=\s]+$/i

export function safeImageUrl(
  url: string | null | undefined,
  options?: SafeImageUrlOptions,
): string | null {
  if (!url) return null
  const trimmed = url.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed
  if (options?.allowDataImage && SAFE_DATA_IMAGE_RE.test(trimmed)) return trimmed
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return trimmed
    if (options?.allowAppProtocol && parsed.protocol === 'app:') return trimmed
    return null
  } catch {
    return null
  }
}

export interface SafeImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> {
  src: string | null | undefined
  allowAppProtocol?: boolean
  allowDataImage?: boolean
  fallback?: ReactNode
}

export function SafeImage({
  src,
  allowAppProtocol = false,
  allowDataImage = false,
  fallback = null,
  referrerPolicy = 'no-referrer',
  ...rest
}: SafeImageProps): ReactNode {
  const safeSrc = safeImageUrl(src, { allowAppProtocol, allowDataImage })
  if (!safeSrc) return fallback
  return <img {...rest} src={safeSrc} referrerPolicy={referrerPolicy} />
}
