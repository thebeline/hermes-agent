// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '@/i18n'
import { readOwnerSttGate } from '@/lib/stt-gate'

import { useVoiceRecorder } from './use-voice-recorder'

const mic = vi.hoisted(() => ({
  handle: {
    cancel: vi.fn(),
    start: vi.fn(),
    stop: vi.fn()
  },
  recording: { value: false }
}))

vi.mock('./use-mic-recorder', () => ({
  useMicRecorder: () => ({
    handle: mic.handle,
    levelStore: { get: () => 0, listen: () => () => {}, subscribe: () => () => {} },
    recording: mic.recording.value
  })
}))

vi.mock('../scope', () => ({
  useComposerScope: () => ({ connectionId: null, profile: null, target: 'main' })
}))

vi.mock('@/hermes', () => ({
  resolveOwnerNow: () => ({ connectionId: null, profile: 'default' })
}))

vi.mock('@/lib/stt-lease', () => ({
  VOICE_INPUT_LEASE: 'voice',
  syncSttLease: vi.fn().mockResolvedValue(true)
}))

vi.mock('@/lib/voice-client-direct', () => ({ fetchVoiceClientConfigFor: async () => ({ stt: { streaming: true } }) }))
vi.mock('@/lib/stt-gate', () => ({ readOwnerSttGate: vi.fn(async () => 'on') }))
vi.mock('@/lib/sibling-ws-url', () => ({
  resolveSiblingWsUrl: async () => 'ws://localhost/api/audio/transcribe-stream'
}))

function wrapper({ children }: { children: ReactNode }) {
  return (
    <I18nProvider configClient={null} initialLocale="en">
      {children}
    </I18nProvider>
  )
}

function mount(handlers: {
  onTranscribeAudio?: (audio: Blob) => Promise<string>
  onTranscript?: (text: string) => void
  onTranscriptAndSend?: (text: string) => void
} = {}) {
  return renderHook(
    () =>
      useVoiceRecorder({
        focusInput: vi.fn(),
        onTranscribeAudio: handlers.onTranscribeAudio ?? vi.fn().mockResolvedValue(''),
        onTranscript: handlers.onTranscript ?? vi.fn(),
        onTranscriptAndSend: handlers.onTranscriptAndSend
      }),
    { wrapper }
  )
}

beforeEach(() => {
  mic.recording.value = false
  mic.handle.cancel.mockReset()
  mic.handle.start.mockReset().mockImplementation(async () => {
    mic.recording.value = true
  })
  mic.handle.stop.mockReset().mockImplementation(async () => {
    mic.recording.value = false

    return null
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function fakeSockets(autoOpen = true) {
  const sockets: Socket[] = []
  class Socket {
    static OPEN = 1
    readyState = 0
    bufferedAmount = 0
    send = vi.fn()
    onopen?: () => void
    onclose?: () => void
    onmessage?: (event: { data: string }) => void
    constructor() {
      sockets.push(this)
      if (autoOpen) {
        queueMicrotask(() => this.open())
      }
    }
    open() {
      this.readyState = 1
      this.onopen?.()
    }
    close() {
      this.readyState = 3
      this.onclose?.()
    }
    partial(text: string) {
      this.onmessage?.({ data: JSON.stringify({ type: 'partial', text }) })
    }
  }
  vi.stubGlobal('WebSocket', Socket)

  return sockets
}

describe('useVoiceRecorder', () => {
  it.each(['mic stopping', 'socket opening'])('Stop drains the first wire: %s', async phase => {
    const sockets = fakeSockets(phase === 'mic stopping')
    const stopping = Promise.withResolvers<{ audio: Blob }>()
    mic.handle.stop.mockReturnValueOnce(stopping.promise)
    const onTranscript = vi.fn()
    const onTranscribeAudio = vi.fn().mockResolvedValue('clip')
    const { result } = mount({ onTranscript, onTranscribeAudio })
    await act(async () => result.current.dictate())
    const { onPcmRate, onPcm } = mic.handle.start.mock.calls[0]![0]
    await act(async () => onPcmRate(16_000))
    const socket = sockets[0]!
    const first = new ArrayBuffer(4)
    const last = new ArrayBuffer(8)
    onPcm(first)
    act(() => result.current.dictate())
    expect(mic.handle.stop).toHaveBeenCalledOnce()
    onPcm(last)
    await act(async () => stopping.resolve({ audio: new Blob(['take']) }))
    if (phase === 'socket opening') {
      await act(async () => socket.open())
    }
    expect(socket.send.mock.calls).toEqual([
      [JSON.stringify({ sample_rate: 16_000 })],
      [first],
      [last],
      [JSON.stringify({ eos: true })]
    ])
    await act(async () => socket.onmessage?.({ data: JSON.stringify({ type: 'final', transcript: 'live final' }) }))
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith('live final')
    expect(onTranscribeAudio).not.toHaveBeenCalled()
    expect(socket.readyState).toBe(3)
  })

  it.each(['close', 'stall', 'stop during backoff'])('recovers live dictation: %s', async loss => {
    vi.useFakeTimers()
    const sockets = fakeSockets()
    vi.mocked(readOwnerSttGate).mockClear()
    const onTranscript = vi.fn()
    const clip = new Blob(['whole take'])
    mic.handle.stop.mockResolvedValueOnce({ audio: clip })
    const onTranscribeAudio = vi.fn().mockResolvedValue('whole transcript')
    const { result } = mount({ onTranscript, onTranscribeAudio })
    await act(async () => result.current.dictate())
    const { onPcmRate, onPcm } = mic.handle.start.mock.calls[0]![0]
    await act(async () => onPcmRate(16_000))
    const first = sockets[0]!
    act(() => first.partial('before'))
    const tail = new ArrayBuffer(loss === 'stall' ? 6 * 32_000 : 8)
    onPcm(new ArrayBuffer(4))
    onPcm(tail)
    first.bufferedAmount = tail.byteLength
    if (loss !== 'stall') {
      first.close()
    }
    const gap = new ArrayBuffer(12)
    onPcm(gap)
    await act(async () => vi.advanceTimersByTimeAsync(999))
    expect(sockets).toHaveLength(1)
    await act(async () => vi.advanceTimersByTimeAsync(1))
    expect(sockets).toHaveLength(2)
    expect(first.readyState).toBe(3)
    expect(readOwnerSttGate).toHaveBeenCalledTimes(2)
    expect(result.current.voiceActivityState.partial).toBe('before')
    const next = sockets[1]!
    const fresh = new ArrayBuffer(16)
    onPcm(fresh)
    expect(next.send.mock.calls.slice(1)).toEqual([[tail], [gap], [fresh]])
    act(() => next.partial('after'))
    expect(result.current.voiceActivityState.partial).toBe('before after')
    if (loss === 'stop during backoff') {
      next.close()
      for (const delay of [1000, 2000, 4000, 5000]) {
        vi.mocked(readOwnerSttGate).mockResolvedValueOnce('unchecked')
        await act(async () => vi.advanceTimersByTimeAsync(delay))
        expect(sockets).toHaveLength(2)
      }
      expect(readOwnerSttGate).toHaveBeenCalledTimes(6)
    }
    await act(async () => result.current.dictate())
    await act(async () => vi.advanceTimersByTimeAsync(6_000))
    expect(sockets).toHaveLength(2)
    expect(next.readyState).toBe(3)
    expect(onTranscribeAudio).toHaveBeenCalledWith(clip, expect.anything())
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith('whole transcript')
  })

  it('a second stop while the recorder settles leaves the take to the first one', async () => {
    const onTranscript = vi.fn()
    const view = mount({ onTranscribeAudio: vi.fn().mockResolvedValue('Finished dictation'), onTranscript })

    act(() => view.result.current.dictate())
    await waitFor(() => expect(view.result.current.voiceStatus).toBe('recording'))

    // The first stop's recording is still pending; a second stop in the same render (or the
    // recording limit next to a manual stop) meets an inactive recorder, which answers null.
    let settle!: (value: { audio: Blob; durationMs: number; heardSpeech: boolean }) => void
    mic.handle.stop
      .mockImplementationOnce(() => new Promise(resolve => (settle = resolve)))
      .mockImplementationOnce(async () => null)

    const { dictate } = view.result.current
    act(() => {
      dictate()
      dictate()
    })
    await act(async () => settle({ audio: new Blob(['x']), durationMs: 500, heardSpeech: true }))

    await waitFor(() => expect(onTranscript).toHaveBeenCalledExactlyOnceWith('Finished dictation'))
    expect(mic.handle.stop).toHaveBeenCalledTimes(1)
  })

  it('never inserts an empty transcript into an existing draft', async () => {
    const onTranscript = vi.fn()
    const view = mount({ onTranscript })

    act(() => view.result.current.dictate())
    await waitFor(() => expect(mic.handle.start).toHaveBeenCalled())
    await waitFor(() => expect(view.result.current.voiceStatus).toBe('recording'))

    act(() => view.result.current.dictate())
    await waitFor(() => expect(mic.handle.stop).toHaveBeenCalled())

    expect(onTranscript).not.toHaveBeenCalled()
  })

  it('cancel closes the recorder synchronously', async () => {
    const onTranscript = vi.fn()
    const view = mount({ onTranscript })

    act(() => view.result.current.dictate())
    await waitFor(() => expect(mic.handle.start).toHaveBeenCalled())

    act(() => view.result.current.cancel())

    expect(mic.handle.cancel).toHaveBeenCalledTimes(1)
    expect(mic.handle.stop).not.toHaveBeenCalled()
    expect(onTranscript).not.toHaveBeenCalled()
    expect(view.result.current.voiceStatus).toBe('idle')
  })

  it('stop-and-send with no speech sends the existing draft exactly once', async () => {
    const onTranscriptAndSend = vi.fn()
    const onTranscript = vi.fn()
    const view = mount({ onTranscript, onTranscriptAndSend })

    act(() => view.result.current.dictate())
    await waitFor(() => expect(mic.handle.start).toHaveBeenCalled())
    await waitFor(() => expect(view.result.current.voiceStatus).toBe('recording'))
    onTranscript.mockClear()

    act(() => view.result.current.stopAndSend())
    await waitFor(() => expect(onTranscriptAndSend).toHaveBeenCalledWith(''))
    // Plain stop is the path that must never insert an empty transcript (asserted above); the
    // stop-and-send path sends the draft itself, so no transcript is inserted here either.
    expect(onTranscript).not.toHaveBeenCalledWith(expect.stringMatching(/\S/))
  })
})
