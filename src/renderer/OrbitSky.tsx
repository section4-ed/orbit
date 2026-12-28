import { memo, useId, useLayoutEffect, useRef } from 'react'
import { useDocumentVisible } from './state/attended'
import { useCovered } from './state/covered'
import styles from './OrbitSky.module.css'

// Local hours. The glow blends between adjacent colors over two hours, then holds.
const phases = [
  [0, 'night'], [5, 'night'], [7, 'morning'], [9, 'morning'], [11, 'day'],
  [16, 'day'], [18, 'dusk'], [19, 'dusk'], [21, 'night'], [24, 'night'],
] as const

function glowAt(clockAt: number): string {
  const now = new Date(clockAt)
  const hour = now.getHours() + now.getMinutes() / 60
  const next = phases.findIndex(([start]) => start > hour)
  const [start, from] = phases[next - 1]!
  const [end, to] = phases[next]!
  if (from === to || hour === start) return `var(--${from})`
  return `color-mix(in oklab, var(--${from}), var(--${to}) ${100 * (hour - start) / (end - start)}%)`
}

/** Every page shares the board's minute tick. No animation, theme subscription or separate timer. */
export const OrbitSky = memo(function OrbitSky({ clockAt }: { clockAt: number }) {
  const visible = useDocumentVisible()
  const covered = useCovered()
  return <Eclipse glow={visible && !covered ? glowAt(clockAt) : null} />
})

const Eclipse = memo(function Eclipse({ glow }: { glow: string | null }) {
  const id = useId()
  const sky = useRef<SVGSVGElement>(null)
  // Keep the last glow in place while hidden. Only a changed phase needs a style write on return.
  useLayoutEffect(() => {
    if (!glow) return
    const { style } = sky.current!
    if (style.getPropertyValue('--glow') !== glow) style.setProperty('--glow', glow)
  }, [glow])
  return (
    <svg ref={sky} className={styles.sky} viewBox="0 -15 350 87" fill="none" aria-hidden data-paused={glow === null}>
      <defs>
        <radialGradient id={id}>
          <stop offset=".43" stopColor="currentColor" stopOpacity=".64" />
          <stop offset=".5" stopColor="currentColor" stopOpacity=".36" />
          <stop offset=".72" stopColor="currentColor" stopOpacity=".1" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id + '-rim'} x1=".2" y1="1" x2=".82" y2="0">
          <stop stopColor="currentColor" stopOpacity="0" />
          <stop offset=".62" stopColor="currentColor" stopOpacity=".4" />
          <stop offset="1" stopColor="currentColor" />
        </linearGradient>
        <radialGradient id={id + '-glow'}>
          <stop stopColor="currentColor" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="224" cy="52" r="66" fill={`url(#${id})`} />
      <ellipse cx="218" cy="61" rx="158" ry="25" fill={`url(#${id}-glow)`} opacity=".23" />
      <path d="M22 68Q189 68 327 10" stroke="var(--horizon)" opacity=".26" />
      <circle cx="224" cy="52" r="29" fill="var(--bg-base)" stroke={`url(#${id}-rim)`} strokeWidth="1.7" />
      <path d="M217 23.8 A29 29 0 0 1 252.8 50 A30.5 30.5 0 0 0 217 23.8" fill="currentColor" />
      <g fill="var(--horizon)">
        <circle cx="147" cy="34" r="1.25" />
        <circle cx="162" cy="52.7" r="2.2" />
        <circle cx="282" cy="39" r="1.1" />
      </g>
      <path d="M0 72 Q175 40 350 61V80H0Z" fill="var(--bg-base)" />
      <path d="M0 72 Q175 40 350 61" stroke="var(--horizon)" strokeWidth="1.2" opacity=".69" />
      <path d="M0 72 Q175 46 350 65" stroke="var(--horizon)" opacity=".17" />
    </svg>
  )
})
