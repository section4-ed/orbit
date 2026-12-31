import { act } from '@testing-library/react'
import { onTestFinished, vi } from 'vitest'

/** Give the session pane a measurable width in jsdom and deliver only its active resize callbacks. */
export function sessionPaneWidth(initial: number) {
  let room = initial
  const callbacks = new Set<() => void>()
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-panel') ? room : 0
  })
  const style = document.createElement('style')
  style.textContent = '[data-panel] { --composer-measure: 1008px }'
  document.head.append(style)
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: () => void) {}
    observe(node: HTMLElement) { if (node.hasAttribute('data-panel')) callbacks.add(this.callback) }
    disconnect() { callbacks.delete(this.callback) }
  })
  onTestFinished(() => {
    style.remove()
    width.mockRestore()
    vi.unstubAllGlobals()
  })
  return (next: number) => {
    room = next
    act(() => { for (const notify of callbacks) notify() })
    return callbacks.size
  }
}
