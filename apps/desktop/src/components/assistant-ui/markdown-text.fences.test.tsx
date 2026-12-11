import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { MarkdownTextContent } from './markdown-text'

afterEach(cleanup)

it('copies a bash fence with prose and a bullet verbatim without rendering markdown or math', async () => {
  // Include the final newline from the fenced source; Copy preserves it too.
  const source = ['- **Check the installer**', 'Print $x$ and _keep_this_ literal.', '  Then run setup.', ''].join('\n')
  const text = `\`\`\`bash\n${source}\`\`\``
  const writeText = vi.fn<Clipboard['writeText']>().mockResolvedValue(undefined)
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })

  try {
    const { container } = render(<MarkdownTextContent isRunning={false} text={text} />)
    const card = container.querySelector<HTMLElement>('[data-slot="code-card"]')
    if (!card) {
      throw new Error('Expected a code card for the explicitly tagged bash fence')
    }

    const copy = within(card).getByRole('button', { name: 'Copy code' })
    await act(async () => {
      fireEvent.click(copy)
    })

    expect(writeText).toHaveBeenCalledExactlyOnceWith(source)
    expect(container.textContent).not.toContain('bash')
    expect(container.querySelector('.katex, math, strong, em')).toBeNull()
  } finally {
    if (originalClipboard) {
      Object.defineProperty(navigator, 'clipboard', originalClipboard)
    } else {
      Reflect.deleteProperty(navigator, 'clipboard')
    }
  }
})
