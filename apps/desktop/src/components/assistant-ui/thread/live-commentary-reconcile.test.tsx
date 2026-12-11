import { AssistantRuntimeProvider } from '@assistant-ui/react'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { useRuntimeMessageRepository } from '@/app/chat/runtime-repository'
import { graftRefreshedTailOntoBackfill } from '@/app/chat/transcript-backfill'
import { preserveLocalPendingTurnMessages } from '@/app/session/hooks/use-session-actions/utils'
import { type ChatMessage, toChatMessages } from '@/lib/chat-messages'
import { useIncrementalExternalStoreRuntime } from '@/lib/incremental-external-store-runtime'
import type { SessionMessage } from '@/types/hermes'

import { stubThreadEnvironment } from '../test-utils'

import { Thread } from '.'

beforeEach(stubThreadEnvironment)
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function LiveThread({ messages }: { messages: ChatMessage[] }) {
  const messageRepository = useRuntimeMessageRepository(messages)
  const runtime = useIncrementalExternalStoreRuntime({ messageRepository, onNew: async () => undefined })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread />
    </AssistantRuntimeProvider>
  )
}

const priorText = 'The delegate stopped correctly.'
const priorReply = 'Previous turn answer.'
const nextPrompt = 'What is next?'
const nextReply = 'Review the report.'
const calls = (id: string) => [{ id, type: 'function', function: { name: 'read_file', arguments: '{}' } }]

it.each([
  { answerStored: true, background: true },
  { answerStored: false, background: false },
  { answerStored: false, background: true }
])(
  'keeps the previous turn out of the newest reply ($answerStored stored, $background background)',
  async ({ answerStored, background }) => {
    const rows: SessionMessage[] = [
      { id: 1, role: 'user', content: 'An older turn.', timestamp: 1 },
      { id: 2, role: 'assistant', content: 'Older narration.', timestamp: 2, tool_calls: calls('older-1') },
      { id: 3, role: 'tool', tool_call_id: 'older-1', content: 'ok', timestamp: 3 },
      { id: 4, role: 'assistant', content: '', timestamp: 4, tool_calls: calls('older-2') },
      { id: 5, role: 'tool', tool_call_id: 'older-2', content: 'ok', timestamp: 5 },
      { id: 6, role: 'assistant', content: 'Older answer.', timestamp: 6 },
      {
        id: 7,
        role: 'user',
        content: 'Check the delegate.',
        timestamp: 20,
        ...(background ? { display_kind: 'async_delegation_complete' } : {})
      },
      { id: 8, role: 'assistant', content: priorText, timestamp: 80, tool_calls: calls('prior') },
      { id: 9, role: 'tool', tool_call_id: 'prior', content: 'ok', timestamp: 81 },
      ...(answerStored ? [{ id: 10, role: 'assistant' as const, content: priorReply, timestamp: 110 }] : []),
      { id: 11, role: 'user', content: nextPrompt, timestamp: 230 },
      { id: 12, role: 'assistant', content: '', timestamp: 232, tool_calls: calls('next') },
      { id: 13, role: 'tool', tool_call_id: 'next', content: 'ok', timestamp: 234 },
      { id: 14, role: 'assistant', content: nextReply, timestamp: 237 }
    ]
    const oldWindow = toChatMessages(rows.slice(0, background ? 6 : 7))
    const priorStored = toChatMessages(rows.slice(6, answerStored ? 10 : 9))
    const nextTurn = toChatMessages(rows.slice(-4))
    const local: ChatMessage[] = [
      ...oldWindow,
      {
        id: 'assistant-interim-prior',
        role: 'assistant',
        interim: true,
        parts: [{ type: 'text', text: priorText, timestamp: 75, completedAt: 80 }]
      },
      {
        id: 'assistant-stream-prior',
        role: 'assistant',
        parts: [{ type: 'text', text: priorReply, timestamp: 107, completedAt: 110 }],
        persistedTurn: { complete: false, row_ids: [7, 8, 9], user_row_id: 7, user_row_ids: [7] }
      },
      nextTurn[0]!,
      {
        ...nextTurn[1]!,
        persistedTurn: { complete: true, row_ids: [11, 12, 13, 14], user_row_id: 11, final_assistant_row_id: 14 }
      }
    ]
    // The page begins inside a much older tool turn so it has no leading
    // message-id anchor. Its durable rows still hold the previous narration once.
    const page = toChatMessages(rows.slice(3))
    expect(
      priorStored.flatMap(row => row.parts).filter(part => part.type === 'text' && part.text === priorText)
    ).toHaveLength(1)
    const view = render(<LiveThread messages={local} />)
    const merged = preserveLocalPendingTurnMessages(graftRefreshedTailOntoBackfill(page, local), local)
    await act(() => view.rerender(<LiveThread messages={merged} />))
    const newestTurn = view.getByText(nextPrompt).closest('[data-slot="aui_turn-pair"]') as HTMLElement
    expect(within(newestTurn).getByText(nextReply)).toBeTruthy()
    expect.soft(within(newestTurn).queryByText(priorReply)).toBeNull()
    expect.soft(within(newestTurn).queryByText(priorText)).toBeNull()
    expect.soft(within(newestTurn).queryByRole('button', { name: 'Worked for 7s' })).not.toBeNull()
    // Count the narration independently of whether the stock renderer hides
    // it inside the previous response's work fold.
    for (const summary of view.queryAllByRole('button', { name: /^Worked for /, expanded: false })) {
      fireEvent.click(summary)
    }
    expect.soft(view.queryAllByText(priorText)).toHaveLength(1)
    expect.soft(view.queryAllByText(priorReply)).toHaveLength(1)
  }
)
