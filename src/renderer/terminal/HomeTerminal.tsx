import { Button } from '@orbit/design-system'
import { memo, useEffect, useState } from 'react'
import { HOME_TERMINAL, type TerminalInfo } from '../../shared/terminal'
import type { OrbitBridge } from '../../shared/types'
import { TerminalPanel } from './TerminalPanel'

/** Returning Home may recover a terminal, but only submitting a command can start one. */
export const HomeTerminal = memo(function HomeTerminal({ bridge }: { bridge: OrbitBridge }) {
  const [terminal, setTerminal] = useState<TerminalInfo>()
  const [hidden, setHidden] = useState<string>()
  useEffect(() => {
    let pending = true
    const off = bridge.onChange(event => {
      if (event.kind !== 'terminals' || event.key !== HOME_TERMINAL) return
      pending = false
      setTerminal(event.terminals[0])
    })
    void bridge.terminals.list(null).then(list => {
      if (pending) setTerminal(list[0])
    }, () => {}) // A subsequent command still opens through the live subscription.
    return () => {
      pending = false
      off()
    }
  }, [bridge])
  if (!terminal) return null
  return hidden === terminal.id
    ? <Button hierarchy="ghost" size="xs" onClick={() => setHidden(undefined)}>Show Home terminal</Button>
    : <TerminalPanel bridge={bridge} sessionRef={null} home={terminal} terminalKey={HOME_TERMINAL}
        agent={null} onHide={() => setHidden(terminal.id)} />
})
