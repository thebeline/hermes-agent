import { describe, expect, it } from 'vitest'

import { normalizeFilePreviewMath, preprocessMarkdown } from '@/lib/markdown-preprocess'

// Listings whose own text carries fence characters: a ``` mid-line, and the
// inner fences of a markdown example fenced with a longer or other marker.
// Each must reach the renderer byte-for-byte, with the prose after it outside.
const LISTINGS = [
  ['```python', 'def is_fence(line):', '    return line.startswith("```")', 'first = parts[0]', 'cost = "$5"', '```'],
  ['````markdown', '```js', 'const a = arr[0];', '```', '````'],
  ['~~~md', '```sh', 'export A=$5; echo \\(x\\)', '```', '~~~'],
  ['```js', 'const tilde = "~~~ and $5 [1]"', '```']
].map(lines => lines.join('\n'))

const PROSE = ['The first line stands alone.', 'The next line supplies context.', 'The last line ends the note.'].join('\n')

const TAGGED_LISTINGS = [
  { language: 'bash', body: '- Check the installer first\nThen run setup.\nWatch the logs until it exits.' },
  { language: 'yaml', body: '- name: web\n- name: worker' },
  { language: 'text', body: PROSE },
  { language: 'plain', body: PROSE },
  { language: 'plaintext', body: PROSE },
  { language: 'powershell', body: 'Write-Host $status\nWrite-Output $env:Path' },
  { language: 'diff', body: '@@ -1 +1 @@\n-Old name\n+**New name**' }
]

// Exercise both preprocessing branches for each delimiter: streaming has no closer yet.
describe.each(['```', '~~~'])('fence recovery with %s', marker => {
  it.each(TAGGED_LISTINGS)('preserves a closed $language fence', ({ language, body }) => {
    const input = `${marker}${language}\n${body}\n${marker}`
    expect(preprocessMarkdown(input)).toBe(input)
  })

  it.each(TAGGED_LISTINGS)('preserves a streaming $language fence', ({ language, body }) => {
    const input = `${marker}${language}\n${body}`
    expect(preprocessMarkdown(input)).toBe(input)
  })

  it('recovers prose from a malformed sentence opener', () => {
    const prose = 'Heads up - a bunny got added\n- Pure white (`#ffffff`)\n- Soft lighting'
    expect(preprocessMarkdown(`${marker}${prose}\n${marker}`)).toBe(prose)
  })

  it('recovers dangling bare prose while streaming', () => {
    const prose = '- Pure white (`#ffffff`)\n- Soft lighting'
    expect(preprocessMarkdown(`${marker}\n${prose}`).trimStart()).toBe(prose)
  })

  it('still unwraps a closed bare prose paragraph', () => {
    expect(preprocessMarkdown(`${marker}\n${PROSE}\n${marker}`)).toBe(PROSE)
  })
})

it('currently unwraps prose in a text fence with a multiword info string', () => {
  const info = 'text title=x'
  expect(preprocessMarkdown(`\`\`\`${info}\n${PROSE}\n\`\`\``)).toBe(`${info}\n${PROSE}`)
})

describe('fenced code segmentation', () => {
  it('keeps a listing that contains fence characters intact in chat markdown', () => {
    for (const listing of LISTINGS) {
      const output = preprocessMarkdown(`Example:\n\n${listing}\n\nAfter the example.`)

      expect(output).toContain(listing)
      expect(output.endsWith(`${listing}\n\nAfter the example.`)).toBe(true)
    }
  })

  it('keeps the same listings intact in a file preview, CRLF included', () => {
    for (const listing of [...LISTINGS, '```sh\r\nexport A=$5\r\n```']) {
      const input = `Intro \\(y\\)\n\n${listing}\n\nOutro`

      expect(normalizeFilePreviewMath(input)).toBe(`Intro $y$\n\n${listing}\n\nOutro`)
    }
  })
})
