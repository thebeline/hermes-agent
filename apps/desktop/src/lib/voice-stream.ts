import { openGatewaySocket } from '@/api/canonical-protocol'
import type { ResolvedOwner } from '@/hermes'
import { resolveSiblingWsUrl } from '@/lib/sibling-ws-url'
import { readOwnerSttGate } from '@/lib/stt-gate'

/**
 * Live dictation STT: mic PCM streams to the host's `/api/audio/transcribe-stream` WebSocket
 * WHILE the user speaks; partial text arrives as it is recognized and the transcript lands right
 * at end of recording (server contract: `hermes_cli/web_routers/audio.py`). Provider keys never
 * leave the host, and the host resamples, so the client sends the AudioContext's own rate.
 *
 *   client → {"sample_rate": N}, then binary s16le mono PCM frames, {"eos": true}
 *   server → {"type":"partial","text"}, {"type":"final","transcript"}, {"type":"error","message"}
 *
 * Any failure (older backend, provider without a live wire, socket drop) resolves to `null` or
 * rejects stop(); the caller then transcribes its recorded blob exactly as before.
 *
 * `preview` opens the host's re-transcribe preview (`?mode=preview`, speech/transcription/preview.py)
 * for a provider with no live wire: its partials are display-only, and `stop()` resolves '' at once
 * so the caller always transcribes the recorded blob, exactly as without a preview. Past
 * `PREVIEW_MAX_AUDIO_S` the host stops refreshing the preview, so no more audio is sent to it.
 */

export interface DictationStreamSession {
  /** Feed one PCM chunk (s16le mono at the announced rate). No-op once settled. */
  pushAudio: (chunk: ArrayBuffer) => void
  /** End the recording; resolves with the final transcript ('' = heard nothing). */
  stop: () => Promise<string>
  /** Abort without a transcript (cancel / unmount). */
  cancel: () => void
  /** Partials only: the final text is always the recorded clip's. */
  preview?: boolean
  /** The socket no longer covers the whole recording. */
  readonly interrupted?: boolean
}

const OPEN_TIMEOUT_MS = 5_000
// Allow the host's 20 s provider finalize budget before falling back to the clip.
const FINAL_TIMEOUT_MS = 25_000
/** speech/transcription/preview.py `PREVIEW_MAX_AUDIO_S`: the preview's words stop there. */
export const PREVIEW_MAX_AUDIO_S = 30

/** `conversation` asks the host to gate the wire by voice.streaming_stt instead of stt.streaming. */
export type LiveSttPurpose = 'conversation' | 'dictation'

export async function openDictationStream(
  owner: ResolvedOwner,
  sampleRate: number,
  onPartial?: (text: string) => void,
  purpose: LiveSttPurpose = 'dictation',
  preview = false,
  capture?: AbortSignal
): Promise<DictationStreamSession | null> {
  if (purpose !== 'dictation' || preview) {
    return openWire(owner, sampleRate, onPartial, purpose, preview)
  }

  return liveDictation(owner, sampleRate, onPartial, capture)
}

interface Wire extends DictationStreamSession {
  buffered: () => number
  onDrop?: () => void
}

async function openWire(
  owner: ResolvedOwner,
  sampleRate: number,
  onPartial: ((text: string) => void) | undefined,
  purpose: LiveSttPurpose,
  preview: boolean,
  signal?: AbortSignal
): Promise<Wire | null> {
  let url: URL

  try {
    url = new URL(await resolveSiblingWsUrl(owner, '/api/audio/transcribe-stream'))
  } catch {
    return null
  }

  // A registry-minted URL may already carry the backend-namespace profile; keep it.
  if (owner.profile && !url.searchParams.has('profile')) {
    url.searchParams.set('profile', owner.profile)
  }

  if (purpose === 'conversation') {
    url.searchParams.set('purpose', purpose)
  }

  if (preview) {
    url.searchParams.set('mode', 'preview')
  }

  if (signal?.aborted) {
    return null
  }

  const ws = openGatewaySocket(url.toString())
  ws.binaryType = 'arraybuffer'

  let settled = false
  let finalTimer = 0
  let failure: Error | null = null
  let pending: { reject: (error: Error) => void; resolve: (text: string) => void } | null = null

  const settle = (outcome: Error | string) => {
    if (settled) {
      return
    }

    settled = true
    window.clearTimeout(finalTimer)

    if (typeof outcome !== 'string') {
      failure = outcome
      pending?.reject(outcome)
    } else {
      pending?.resolve(outcome)
    }

    pending = null
  }

  ws.onmessage = event => {
    if (settled) {
      return
    }

    let message: { message?: string; text?: string; transcript?: string; type?: string }
    try {
      message = JSON.parse(String(event.data)) as typeof message
    } catch {
      return
    }

    if (message.type === 'partial' && typeof message.text === 'string') {
      onPartial?.(message.text)
    } else if (message.type === 'final') {
      settle((message.transcript ?? '').trim())
      ws.close()
    } else if (message.type === 'error') {
      settle(new Error(message.message || 'live transcription failed'))
      ws.close()
    }
  }

  const opened = await new Promise<boolean>(resolve => {
    const finish = (ok: boolean) => {
      window.clearTimeout(timer)
      signal?.removeEventListener('abort', failed)
      resolve(ok)
    }
    const failed = () => finish(false)
    const timer = window.setTimeout(failed, OPEN_TIMEOUT_MS)
    signal?.addEventListener('abort', failed)
    ws.onopen = () => finish(true)
    ws.onclose = ws.onerror = failed
  })

  if (!opened || settled || signal?.aborted) {
    ws.close()

    return null
  }

  ws.send(JSON.stringify({ sample_rate: sampleRate }))

  const cancel = () => {
    settle('')
    ws.close()
  }

  // s16le mono: 2 bytes a sample.
  let room = preview ? PREVIEW_MAX_AUDIO_S * sampleRate * 2 : Infinity

  const wire: Wire = {
    buffered: () => ws.bufferedAmount,
    pushAudio: chunk => {
      if (!settled && ws.readyState === WebSocket.OPEN && chunk.byteLength <= room) {
        room -= chunk.byteLength
        ws.send(chunk)
      }
    },
    preview,
    stop: () => {
      if (preview) {
        cancel()

        return Promise.resolve('')
      }

      return new Promise<string>((resolve, reject) => {
        if (settled) {
          reject(failure ?? new Error('live transcription already ended'))

          return
        }

        pending = { reject, resolve }
        finalTimer = window.setTimeout(() => {
          settle(new Error('live transcription timed out'))
          ws.close()
        }, FINAL_TIMEOUT_MS)
        ws.send(JSON.stringify({ eos: true }))
      })
    },
    cancel
  }
  ws.onclose = () => {
    const dropped = !settled && !pending
    settle(new Error('live transcription connection closed'))
    if (dropped) {
      wire.onDrop?.()
    }
  }

  return wire
}

// Keep only unflushed PCM on a healthy wire. During a gap, keep the newest minute.
function audioTail() {
  const chunks: ArrayBuffer[] = []
  let bytes = 0
  const trim = (limit: number) => {
    while (bytes > limit) {
      const first = chunks[0]!
      const drop = Math.min(first.byteLength, bytes - limit)
      if (drop === first.byteLength) {
        chunks.shift()
      } else {
        chunks[0] = first.slice(drop)
      }
      bytes -= drop
    }
  }

  return {
    push(chunk: ArrayBuffer) {
      chunks.push(chunk)
      bytes += chunk.byteLength
    },
    replay(wire: Wire) {
      for (const chunk of chunks) {
        wire.pushAudio(chunk)
      }
    },
    trim
  }
}

async function liveDictation(
  owner: ResolvedOwner,
  rate: number,
  onPartial?: (text: string) => void,
  capture?: AbortSignal
): Promise<DictationStreamSession | null> {
  const tail = audioTail()
  const retries = new AbortController()
  const bytesPerSecond = rate * 2
  let timer = 0
  let delay = 1000
  let interrupted = false
  let prefix = ''
  let latest = ''
  const partial = (text: string) => {
    latest = prefix ? `${prefix} ${text}`.trim() : text
    onPartial?.(latest)
  }
  const connect = (signal?: AbortSignal) => openWire(owner, rate, partial, 'dictation', false, signal).catch(() => null)
  // Stop ends retries, not the first wire: the mic can still deliver PCM until onstop.
  let wire = await connect()
  if (!wire || capture?.aborted) {
    return wire
  }

  const schedule = () => {
    if (!retries.signal.aborted) {
      timer = window.setTimeout(reopen, delay)
      delay = Math.min(5000, delay * 2)
    }
  }
  const drop = () => {
    if (!wire || retries.signal.aborted) {
      return
    }
    tail.trim(wire.buffered())
    wire.cancel()
    wire = null
    interrupted = true
    prefix = latest.trim()
    schedule()
  }
  const reopen = async () => {
    const gate = await readOwnerSttGate(owner)
    const next = gate === 'on' && !retries.signal.aborted ? await connect(retries.signal) : null
    if (!next) {
      schedule()

      return
    }
    if (retries.signal.aborted) {
      next.cancel()

      return
    }
    wire = next
    wire.onDrop = drop
    delay = 1000
    tail.replay(wire)
  }
  const endCapture = () => {
    retries.abort()
    window.clearTimeout(timer)
    if (interrupted) {
      wire?.cancel()
      wire = null
    }
  }
  wire.onDrop = drop
  capture?.addEventListener('abort', endCapture, { once: true })

  return {
    get interrupted() {
      return interrupted
    },
    pushAudio(chunk) {
      if (wire) {
        const buffered = wire.buffered()
        tail.trim(buffered)
        if (buffered > 5 * bytesPerSecond) {
          drop()
        }
      }
      tail.push(chunk)
      tail.trim(60 * bytesPerSecond)
      wire?.pushAudio(chunk)
    },
    stop() {
      endCapture()

      return wire?.stop() ?? Promise.resolve('')
    },
    cancel() {
      endCapture()
      wire?.cancel()
    }
  }
}
