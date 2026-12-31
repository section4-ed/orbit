import { render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { openSettingsSection } from './settingsPage'

it.each(['standard', 'wide'])('opens a session without consulting the old %s width preference', async (width) => {
  const bridge = createFixtureBridge({
    ...sampleSeed(),
    settings: { 'agent.preferred': 'claude', 'ui.selected': 'session:outside:o13', 'ui.threadWidth': width },
  })
  const read = vi.spyOn(bridge.settings, 'get')
  render(<App bridge={bridge} />)
  await screen.findByRole('heading', { name: 'Harbor: review gate' })
  expect(document.querySelector('[data-image-scope]')).not.toHaveAttribute('data-wide')
  expect(screen.queryByRole('button', { name: 'Wide' })).toBeNull()

  const general = within(await openSettingsSection('General'))
  expect(general.getByRole('radiogroup', { name: 'Tab layout' })).toBeVisible()
  expect(general.queryByRole('radiogroup', { name: 'Session width' })).toBeNull()
  expect(read).not.toHaveBeenCalledWith('ui.threadWidth')
})
