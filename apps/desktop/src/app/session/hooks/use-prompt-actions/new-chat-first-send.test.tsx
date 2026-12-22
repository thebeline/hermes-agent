import { cleanup, render, waitFor } from '@testing-library/react'
import type { MutableRefObject } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getLatestSessionMessages } from '@/hermes'
import { $composerAttachments } from '@/store/composer'
import { $connection } from '@/store/session'

import { Harness, type HarnessHandle } from './index-test-utils'
import { clearStoredJournal } from './prepared-submissions-test-utils'
import { clearSingleFlightSessionResumeState } from './single-flight-resume'

vi.mock('@/hermes', () => ({
  getLatestSessionMessages: vi.fn(async () => ({ messages: [], session_id: 'session' })),
  getProfiles: vi.fn(async () => ({ profiles: [] })),
  getSession: vi.fn(),
  PROMPT_SUBMIT_REQUEST_TIMEOUT_MS: 1_800_000,
  setApiRequestProfile: vi.fn(),
  transcribeAudio: vi.fn()
}))

vi.mock('@/store/gateway', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestGatewayForAgent: vi.fn()
}))

const NEW_RUNTIME_ID = 'rt-first-send'
const NEW_STORED_ID = 'stored-first-send'

interface CreateHooks {
  holdViewPublish?: (publish: () => boolean, abandon: () => void) => void
  onRuntimeCreated?: (runtime: string, stored: string) => void
  onComposerScopeAssigned?: (stored: string) => void
}

beforeEach(() => {
  clearSingleFlightSessionResumeState()
  clearStoredJournal()
  window.localStorage.removeItem('hermes.desktop.composerQueue.v1')
  vi.mocked(getLatestSessionMessages).mockReset()
  vi.mocked(getLatestSessionMessages).mockImplementation(async () => ({ messages: [], session_id: 'session' }))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  $connection.set(null)
  $composerAttachments.set([])
})

describe('usePromptActions new-chat first send with an attachment', () => {
  it('delivers the first attached send once after a switch during staging', async () => {
    const active: MutableRefObject<string | null> = { current: null }
    const selected: MutableRefObject<string | null> = { current: null }
    let route = '/::'
    const oldDesktop = window.hermesDesktop
    const oldConnection = $connection.get()
    const staged = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const body = 'first attached send'
    const fileRef = '@file:.hermes/desktop-attachments/proof.pdf'

    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'file.attach') {
        staged.resolve()
        await release.promise

        return { attached: true, ref_text: fileRef, uploaded: true } as never
      }

      if (method === 'prompt.submit') {
        return { admission_id: params?.submission_id, status: 'started' } as never
      }

      return {} as never
    })

    const create = vi.fn(async (_preview?: null | string, hooks?: CreateHooks) => {
      active.current = NEW_RUNTIME_ID
      selected.current = NEW_STORED_ID

      const publish = () => {
        hooks?.onRuntimeCreated?.(NEW_RUNTIME_ID, NEW_STORED_ID)
        hooks?.onComposerScopeAssigned?.(NEW_STORED_ID)
        route = `/${NEW_STORED_ID}::`

        return true
      }

      if (hooks?.holdViewPublish) {
        hooks.holdViewPublish(publish, () => {})
      } else {
        publish()
      }

      return NEW_RUNTIME_ID
    })

    try {
      $connection.set({ mode: 'remote' } as never)
      Object.defineProperty(window, 'hermesDesktop', {
        configurable: true,
        writable: true,
        value: { readFileDataUrl: async () => 'data:application/pdf;base64,JVBERi0=' }
      })

      let handle: HarnessHandle | null = null
      const updates = new Map<string, unknown>()

      render(
        <Harness
          activeSessionId={null}
          activeSessionIdRef={active}
          createBackendSessionForSend={create}
          getRouteToken={() => route}
          getRuntimeIdForStoredSession={id => (id === NEW_STORED_ID ? NEW_RUNTIME_ID : null)}
          onReady={h => {
            handle = h
          }}
          onUpdateState={(id, _stored, state) => {
            updates.set(id, state.messages)
          }}
          refreshSessions={async () => undefined}
          requestGateway={request}
          selectedStoredSessionIdRef={selected}
          storedSessionId={null}
        />
      )
      await waitFor(() => expect(handle).not.toBeNull())

      const sending = Promise.resolve(
        handle!.submitText(body, {
          attachments: [
            { id: 'proof-file', kind: 'file', label: 'proof.pdf', path: '/abs/proof.pdf', refText: '@file:`/abs/proof.pdf`' }
          ]
        })
      )

      await staged.promise
      expect(create).toHaveBeenCalledTimes(1)
      expect(route).toBe(`/${NEW_STORED_ID}::`)
      expect(request.mock.calls.filter(([m]) => m === 'file.attach').map(([, p]) => p?.session_id)).toEqual([
        NEW_RUNTIME_ID
      ])
      expect(request.mock.calls.filter(([m]) => m === 'prompt.submit')).toHaveLength(0)

      const rows = updates.get(NEW_RUNTIME_ID) as Array<{ id: string; role: string }>
      expect(rows).toMatchObject([{ role: 'user', parts: [{ text: body }] }])
      const bubbleId = rows[0].id

      // The user opens another chat while the attachment is still staging.
      active.current = 'rt-other'
      selected.current = 'stored-other'
      route = '/stored-other::'
      release.resolve()

      const accepted = await sending
      const submits = request.mock.calls.filter(([m]) => m === 'prompt.submit').map(([, p]) => p)

      expect.soft(submits).toEqual([
        expect.objectContaining({ session_id: NEW_RUNTIME_ID, text: expect.stringContaining(fileRef) })
      ])
      expect.soft(accepted).toBe(true)
      expect
        .soft(updates.get(NEW_RUNTIME_ID))
        .toMatchObject([{ id: bubbleId, role: 'user', parts: [{ text: body }] }])
      expect([active.current, selected.current, route]).toEqual(['rt-other', 'stored-other', '/stored-other::'])
      expect(updates.has('rt-other')).toBe(false)
    } finally {
      release.resolve()
      window.hermesDesktop = oldDesktop
      $connection.set(oldConnection)
    }
  })
})
