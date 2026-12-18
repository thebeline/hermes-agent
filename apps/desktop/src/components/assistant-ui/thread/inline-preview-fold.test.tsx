import type { ThreadMessage } from '@assistant-ui/react'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type * as FocusModule from '@/app/chat/composer/focus'
import { registry } from '@/contrib/registry'
import { TRANSCRIPT_DIRECTIVE_AREA, type TranscriptDirectiveContribution } from '@/lib/transcript-directives'
import { $currentCwd } from '@/store/session'

import { InlinePreviewDirective } from '../inline-preview-directive'
import { assistantMessage, stubThreadEnvironment, ThreadRuntime, userMessage } from '../test-utils'

import { Thread } from '.'

const submit = vi.hoisted(() => vi.fn(() => true))
vi.mock('@/app/chat/composer/focus', async original => ({
  ...(await original<typeof FocusModule>()),
  requestComposerSubmit: submit
}))

let dispose: (() => void) | undefined
const bridge = window.hermesDesktop

beforeEach(stubThreadEnvironment)
afterEach(() => {
  cleanup()
  dispose?.()
  $currentCwd.set('')
  window.hermesDesktop = bridge
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps the original checklist iframe usable across two hidden-prompt tool acknowledgements', async () => {
  dispose = registry.register({
    area: TRANSCRIPT_DIRECTIVE_AREA,
    id: 'transcript.preview',
    source: 'core',
    data: {
      name: 'preview',
      render: ({ attrs, streaming }) => <InlinePreviewDirective attrs={attrs} streaming={streaming} />
    } satisfies TranscriptDirectiveContribution
  })
  $currentCwd.set('/work')
  window.hermesDesktop = {
    ...bridge,
    readFileText: async path => ({ path, text: '<html><body><button>Done</button></body></html>' })
  }
  const rows: ThreadMessage[] = [
    userMessage(),
    {
      ...(assistantMessage() as Extract<ThreadMessage, { role: 'assistant' }>),
      role: 'assistant',
      content: [{ type: 'text', text: '::preview{file="/work/card.html"}' }]
    }
  ]
  const view = () => (
    <ThreadRuntime messages={[...rows]}>
      <Thread />
    </ThreadRuntime>
  )
  const { container, rerender, getByText } = render(view())
  const iframe = await waitFor(() => {
    const f = container.querySelector('iframe')
    expect(f).not.toBeNull()
    return f!
  })
  const token = /var t="([^"]+)"/.exec(iframe.srcdoc)?.[1]
  expect(token).toBeTruthy()
  for (const n of [1, 2]) {
    vi.spyOn(Date, 'now').mockReturnValue(1800000000000 + 2000 * n)
    await act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { id: n, prompt: `action ${n}`, token, type: 'hermes-inline-preview-intent' }
        })
      )
    })
    expect(submit).toHaveBeenCalledTimes(n)
    // The live widget prompt is hidden. Only the new tool round and its acknowledgement are painted.
    rows.push({
      ...(assistantMessage() as Extract<ThreadMessage, { role: 'assistant' }>),
      id: `ack-${n}`,
      role: 'assistant',
      content: [
        { type: 'tool-call', toolCallId: `t${n}`, toolName: 'terminal', args: {}, argsText: '{}', result: 'ok' },
        { type: 'text', text: `Acknowledged ${n}` }
      ]
    })
    rerender(view())
    await waitFor(() => expect(getByText(`Acknowledged ${n}`)).toBeTruthy())
    expect(container.querySelector('[data-slot="aui_response-group"]')?.textContent).toMatch(/Worked/)
    expect(container.querySelector('iframe') === iframe, `original frame after ack ${n}`).toBe(true)
    expect(iframe.closest('[data-role="assistant"]')?.querySelector('[data-slot="aui_work-folded-message"]')).toBeNull()
  }
})
