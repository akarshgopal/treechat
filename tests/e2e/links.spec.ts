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
