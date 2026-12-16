import { expect, test } from './fixtures'

const PAGE = `<html><head><title>Paper</title></head><body><article>
<h1>Tiny Tree Paper</h1>
<p>Abstract. Zorblax trees store their keys in glimmering nodes, and the zorblax invariant guarantees balance.</p>
<h2>Appendix A</h2><p id="A3">Section three proves the zorblax invariant by induction on height.</p>
</article></body></html>`

test('a link in a message is read in the browser and the model gets the page', async ({ page }, testInfo) => {
  test.skip(Boolean(testInfo.project.use.isMobile), 'same components on phones')
  await page.addInitScript(() => {
    localStorage.setItem('treechat:fake-embedder', '1')
    localStorage.setItem('treechat:provider:v1', JSON.stringify({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'm' }))
  })
  // The site allows cross-origin reads, as arXiv's HTML pages do.
  await page.route('https://papers.example/html/1', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'access-control-allow-origin': '*' }, body: PAGE }))
  const bodies: Array<{ messages: Array<{ role: string; content: string }> }> = []
  await page.route('http://localhost:11434/v1/chat/completions', async (route) => {
    bodies.push(JSON.parse(route.request().postData() ?? '{}'))
    await route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"choices":[{"delta":{"content":"Read it."}}]}\n\ndata: [DONE]\n\n' })
  })
  await page.goto('/')
  // A vague question: it matches nothing in the page, so the opening is sent.
  await page.getByTestId('thread-composer').fill('https://papers.example/html/1#A3 Help me understand the material here deeply')
  await page.getByTestId('thread-composer').press('Enter')
  await expect(page.locator('article').last()).toContainText('Read it.')

  expect(bodies).toHaveLength(1)
  const system = bodies[0]!.messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n')
  expect(system).toContain('zorblax invariant')
  await expect(page.getByTestId('attach-problem')).toContainText('Tiny Tree Paper')
})

test('an unreadable link says so and the message still goes', async ({ page }, testInfo) => {
  test.skip(Boolean(testInfo.project.use.isMobile), 'same components on phones')
  await page.addInitScript(() => {
    localStorage.setItem('treechat:provider:v1', JSON.stringify({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'm' }))
  })
  let sent = 0
  await page.route('http://localhost:11434/v1/chat/completions', async (route) => {
    sent += 1
    await route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n' })
  })
  await page.goto('/')
  await page.getByTestId('thread-composer').fill('read https://blocked.example/x please')
  await page.getByTestId('thread-composer').press('Enter')
  await expect(page.locator('article').last()).toContainText('ok')
  expect(sent).toBe(1)
  await expect(page.getByTestId('attach-problem')).toContainText('Could not read blocked.example')
})

test('with a Claude key, a link the browser cannot read is handed to Claude\u2019s web-fetch tool', async ({ page }, testInfo) => {
  test.skip(Boolean(testInfo.project.use.isMobile), 'same components on phones')
  await page.addInitScript(() => {
    localStorage.setItem('treechat:provider:v1', JSON.stringify({ provider: 'anthropic', apiKey: 'sk-ant-test', model: 'claude-sonnet-5-5' }))
  })
  const bodies: Array<Record<string, unknown>> = []
  await page.route('https://api.anthropic.com/v1/messages', async (route) => {
    bodies.push(JSON.parse(route.request().postData() ?? '{}'))
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: [
        'data: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":5,"output_tokens":1}}}',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","name":"web_fetch"}}',
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"web_fetch_tool_result"}}',
        'data: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"Fetched by Claude."}}',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}',
        '',
      ].join('\n\n'),
    })
  })
  await page.goto('/')
  await page.getByTestId('thread-composer').fill('Summarize https://blocked.example/paper')
  await page.getByTestId('thread-composer').press('Enter')
  await expect(page.locator('article').last()).toContainText('Fetched by Claude.')
  expect(bodies).toHaveLength(1)
  expect(bodies[0]!.tools).toMatchObject([{ type: 'web_fetch_20260318', name: 'web_fetch' }])
  await expect(page.getByTestId('attach-problem')).toContainText('Claude will try to fetch it itself')

  // A message without a link carries no tool.
  await page.getByTestId('thread-composer').fill('And in one line?')
  await page.getByTestId('thread-composer').press('Enter')
  await expect(page.locator('article').last()).toContainText('Fetched by Claude.')
  await expect.poll(() => bodies.length).toBe(2)
  expect(bodies[1]).not.toHaveProperty('tools')
})
