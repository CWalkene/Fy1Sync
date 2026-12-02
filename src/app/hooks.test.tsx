/**
 * Tests for `usePublishedHeight`.
 *
 * It is the one hook here whose contract is a side effect on an element nobody looks at
 * directly: a CSS custom property that other rules read. The bar's height is not a number the
 * stylesheet can know — it folds with the stage width and with the length of its own labels —
 * so the interesting cases are the ones where there is nothing worth publishing yet, and
 * `offsetHeight` is 0 in jsdom for everything, which is exactly that case.
 */

import { useRef } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { useChromeInsets, useFullscreen, useOverlayVisibility, usePublishedHeight } from './hooks'
import { SessionProvider, useSessionSelector } from './SessionContext'
import { Session } from './session'

/**
 * jsdom lays nothing out, so `offsetHeight` is 0 everywhere. Defining it per element is how a
 * test gets to say "this one is 103px tall" without a layout engine.
 */
function setHeight(node: HTMLElement, height: number): void {
  Object.defineProperty(node, 'offsetHeight', { configurable: true, value: height })
}

/** Host with the property, source whose height goes into it — the stage/bar pair, minimally. */
function Harness({ height }: { height: number }): React.ReactNode {
  const host = useRef<HTMLDivElement | null>(null)
  const source = useRef<HTMLDivElement | null>(null)
  usePublishedHeight(source, host, '--bar-clearance')
  return (
    <div data-testid="host" ref={host}>
      <div
        data-testid="source"
        ref={(node) => {
          // Has to populate `source` as well as fake the height — a callback ref *is* the ref,
          // so assigning it here is what the hook reads. Runs during commit, before effects.
          source.current = node
          if (node) setHeight(node, height)
        }}
      />
    </div>
  )
}

describe('usePublishedHeight', () => {
  it('publishes the source height onto the host', () => {
    const { getByTestId } = render(<Harness height={103} />)
    expect(getByTestId('host').style.getPropertyValue('--bar-clearance')).toBe('103px')
  })

  it('rounds a fractional height up', () => {
    // Down would leave a subpixel of the bar showing above whatever is clearing it.
    const { getByTestId } = render(<Harness height={66.4} />)
    expect(getByTestId('host').style.getPropertyValue('--bar-clearance')).toBe('67px')
  })

  it('publishes nothing while the source has no laid-out height', () => {
    // 0 means "not measured yet", not "needs no clearance". Publishing it would collapse the
    // clearance to nothing and put the preview thumbnail back under the bar; leaving the
    // property unset keeps the stylesheet's own fallback in charge.
    const { getByTestId } = render(<Harness height={0} />)
    expect(getByTestId('host').style.getPropertyValue('--bar-clearance')).toBe('')
  })

  it('removes the property on unmount', () => {
    const { getByTestId, unmount } = render(<Harness height={142} />)
    const host = getByTestId('host')
    expect(host.style.getPropertyValue('--bar-clearance')).toBe('142px')
    unmount()
    expect(host.style.getPropertyValue('--bar-clearance')).toBe('')
  })
})

function ChromeInsetsHarness({
  topHeight,
  topPaddingBottom = 0,
  bottomHeight,
  bottomPaddingTop = 0,
}: {
  topHeight: number
  topPaddingBottom?: number
  bottomHeight: number
  bottomPaddingTop?: number
}): React.ReactNode {
  const top = useRef<HTMLDivElement | null>(null)
  const bottom = useRef<HTMLDivElement | null>(null)
  const insets = useChromeInsets(top, bottom, 10)
  return (
    <div>
      <div
        data-testid="top"
        style={topPaddingBottom ? { paddingBottom: `${topPaddingBottom}px` } : undefined}
        ref={(node) => {
          top.current = node
          if (node) setHeight(node, topHeight)
        }}
      />
      <div
        data-testid="bottom"
        style={bottomPaddingTop ? { paddingTop: `${bottomPaddingTop}px` } : undefined}
        ref={(node) => {
          bottom.current = node
          if (node) setHeight(node, bottomHeight)
        }}
      />
      <output data-testid="insets">{`${insets.top},${insets.bottom}`}</output>
    </div>
  )
}

describe('useChromeInsets', () => {
  it('subtracts transparent gradient padding and adds clearance gap', () => {
    const { getByTestId } = render(
      <ChromeInsetsHarness topHeight={78} topPaddingBottom={28} bottomHeight={136} bottomPaddingTop={40} />,
    )
    expect(getByTestId('insets')).toHaveTextContent('60,106')
  })

  it('reports zero insets while bars have no laid-out height', () => {
    const { getByTestId } = render(<ChromeInsetsHarness topHeight={0} bottomHeight={0} />)
    expect(getByTestId('insets')).toHaveTextContent('0,0')
  })

  it('updates when ResizeObserver reports a taller folded dock', () => {
    const callbacks: ResizeObserverCallback[] = []
    const Original = window.ResizeObserver
    window.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb) }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver

    try {
      const { getByTestId } = render(
        <ChromeInsetsHarness topHeight={78} topPaddingBottom={28} bottomHeight={136} bottomPaddingTop={40} />,
      )
      expect(getByTestId('insets')).toHaveTextContent('60,106')
      setHeight(getByTestId('bottom'), 198)
      act(() => {
        for (const cb of callbacks) cb([], {} as ResizeObserver)
      })
      expect(getByTestId('insets')).toHaveTextContent('60,168')
    } finally {
      window.ResizeObserver = Original
    }
  })
})

function FullscreenHarness() {
  const target = useRef<HTMLDivElement | null>(null)
  const fullscreen = useFullscreen(target)
  return <div ref={target}><button type="button" onClick={fullscreen.toggle}>切换</button>
    {fullscreen.error && <p role="alert">{fullscreen.error}</p>}</div>
}

describe('fullscreen errors', () => {
  it('shows a rejected permission and clears the message on retry', async () => {
    const request = vi.spyOn(Element.prototype, 'requestFullscreen').mockRejectedValueOnce(new Error('denied')).mockResolvedValue(undefined)
    render(<FullscreenHarness />)
    fireEvent.click(screen.getByRole('button', { name: '切换' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('无法切换全屏')
    fireEvent.click(screen.getByRole('button', { name: '切换' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('shows synchronous fullscreen failures without throwing from the click handler', () => {
    vi.spyOn(Element.prototype, 'requestFullscreen').mockImplementation(() => { throw new Error('unavailable') })
    render(<FullscreenHarness />)
    fireEvent.click(screen.getByRole('button', { name: '切换' }))
    expect(screen.getByRole('alert')).toHaveTextContent('无法切换全屏')
  })

  it('keeps a stable return reference across re-renders when state does not change', () => {
    const refs: Array<ReturnType<typeof useFullscreen>> = []
    function StableHarness({ tick }: { tick: number }) {
      const target = useRef<HTMLDivElement | null>(null)
      const fullscreen = useFullscreen(target)
      refs.push(fullscreen)
      return <div ref={target}>{tick}</div>
    }
    const { rerender } = render(<StableHarness tick={1} />)
    rerender(<StableHarness tick={2} />)
    expect(refs[0]).toBe(refs[1])
  })
})

describe('useOverlayVisibility cleanup and useSessionSelector', () => {
  it('cleans up window pointer listeners on repeated pointerDown and unmount', () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    function OverlayHarness() {
      const overlay = useOverlayVisibility(1000)
      return <div data-testid="overlay" {...overlay.handlers}>{overlay.visible ? 'on' : 'off'}</div>
    }
    const { unmount } = render(<OverlayHarness />)
    const node = screen.getByTestId('overlay')
    fireEvent.pointerDown(node)
    fireEvent.pointerDown(node)
    expect(addSpy.mock.calls.filter(([type]) => String(type) === 'pointerup')).toHaveLength(2)
    expect(removeSpy.mock.calls.filter(([type]) => String(type) === 'pointerup')).toHaveLength(1)
    unmount()
    expect(removeSpy.mock.calls.filter(([type]) => String(type) === 'pointerup')).toHaveLength(2)
    addSpy.mockRestore()
    removeSpy.mockRestore()
  })

  it('re-renders useSessionSelector only when the selected slice changes', async () => {
    const session = new Session()
    let renders = 0
    function SelectorProbe() {
      renders += 1
      const mainRole = useSessionSelector(snapshot => snapshot.mainRole)
      return <output data-testid="role">{mainRole}</output>
    }
    try {
      render(
        <SessionProvider session={session}>
          <SelectorProbe />
        </SessionProvider>,
      )
      expect(renders).toBe(1)
      act(() => {
        session.notice('info', 'unrelated')
        session.flush()
      })
      expect(renders).toBe(1)
      act(() => {
        session.swapRoles()
        session.flush()
      })
      expect(renders).toBe(2)
      expect(screen.getByTestId('role')).toHaveTextContent('commentary')
    } finally {
      session.dispose()
    }
  })
})
