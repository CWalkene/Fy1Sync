import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { SafeImage, safeImageUrl } from './SafeImage'

afterEach(() => { cleanup() })

describe('safeImageUrl and SafeImage', () => {
  it('allows http, https, root-relative paths, and rejects unsafe or protocol-relative URLs', () => {
    expect(safeImageUrl('https://example.com/a.png')).toBe('https://example.com/a.png')
    expect(safeImageUrl('http://example.com/a.png')).toBe('http://example.com/a.png')
    expect(safeImageUrl('/room-image/avatar.jpg')).toBe('/room-image/avatar.jpg')
    expect(safeImageUrl('//evil.example/a.png')).toBeNull()
    expect(safeImageUrl('javascript:alert(1)')).toBeNull()
    expect(safeImageUrl('file:///C:/Windows/win.ini')).toBeNull()
    expect(safeImageUrl('app://app/team-logo/a')).toBeNull()
    expect(safeImageUrl('app://app/team-logo/a', { allowAppProtocol: true })).toBe('app://app/team-logo/a')
    expect(safeImageUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', { allowDataImage: true })).toBeNull()
    expect(safeImageUrl('data:image/png;base64,AQ==', { allowDataImage: true })).toBe('data:image/png;base64,AQ==')
  })

  it('renders img with no-referrer for valid URLs and fallback for rejected URLs', () => {
    const { rerender } = render(<SafeImage src="https://example.com/avatar.png" alt="头像" fallback={<span>占位</span>} />)
    const img = screen.getByRole('img', { name: '头像' })
    expect(img).toHaveAttribute('src', 'https://example.com/avatar.png')
    expect(img).toHaveAttribute('referrerpolicy', 'no-referrer')

    rerender(<SafeImage src="javascript:alert(1)" alt="头像" fallback={<span>占位</span>} />)
    expect(screen.queryByRole('img', { name: '头像' })).toBeNull()
    expect(screen.getByText('占位')).toBeInTheDocument()
  })
})
