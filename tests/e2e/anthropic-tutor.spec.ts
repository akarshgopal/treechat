import { expect, test } from './fixtures'

const API = 'https://api.anthropic.com/v1/messages'

test('Claude can be connected in Settings, and tutor mode sends the Socratic skill', async ({ page }, testInfo) => {
  test.skip(Boolean(testInfo.project.use.isMobile), 'same components on phones')
  const requests: Array<{ headers: Record<string, string>; body: Record<string, any> }> = []
  await page.route(API, async (route) => {
    requests.push({ headers: route.request().headers(), body: JSON.parse(route.request().postData() ?? '{}') })
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: [
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":20,"output_tokens":1}}}',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello from Claude."}}',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
        '',
      ].join('\n\n'),
    })
  })
  await page.goto('/')
  await page.getByTestId('settings-button').click()
  await page.getByTestId('settings-provider').selectOption('anthropic')
  await expect(page.getByTestId('settings-model')).toHaveAttribute('data-value', 'claude-sonnet-5-5')
  await page.getByTestId('settings-api-key').fill('sk-ant-test')
  await page.getByTestId('settings-save').click()
  await expect(page.getByText('Saved in this browser')).toBeVisible()
  await page.keyboard.press('Escape')

  // No web-search globe for Claude, but the tutor switch is there.
  await expect(page.getByTestId('web-search-toggle')).toHaveCount(0)
  await page.getByTestId('tutor-toggle').first().click()
  await page.getByTestId('thread-composer').fill('Teach me recursion')
  await page.getByTestId('thread-composer').press('Enter')
  await expect(page.locator('article').last()).toContainText('Hello from Claude.')

  expect(requests).toHaveLength(1)
  expect(requests[0]!.headers['x-api-key']).toBe('sk-ant-test')
  expect(requests[0]!.headers['anthropic-version']).toBe('2023-06-01')
  expect(requests[0]!.body.model).toBe('claude-sonnet-5-5')
  expect(requests[0]!.body.system).toContain('SOCRATIC TUTOR MODE')
  expect(requests[0]!.body.messages.at(-1)).toMatchObject({ role: 'user' })
})
