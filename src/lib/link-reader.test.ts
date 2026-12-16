import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { htmlToMarkdown, urlsIn } from './link-reader.ts'

const parse = (html: string) => new JSDOM(html).window.document

test('urlsIn finds each link once, without sentence punctuation, up to three', () => {
  assert.deepEqual(urlsIn('See https://arxiv.org/html/2611.21596v1#A3, and (https://example.com/a). Again https://example.com/a!'), [
    'https://arxiv.org/html/2611.21596v1#A3',
    'https://example.com/a',
  ])
  assert.deepEqual(urlsIn('no links, just ftp://x.y and javascript:alert(1)'), [])
  assert.equal(urlsIn('http://a.io http://b.io http://c.io http://d.io').length, 3)
})

test('htmlToMarkdown keeps headings, lists, code, tables and math, and drops page chrome', () => {
  const { title, markdown } = htmlToMarkdown(
    `<html><head><title>Ignored</title><style>p{}</style></head><body>
      <nav>Menu</nav>
      <article>
        <h1>Attention Is Enough</h1>
        <p>We show that <math alttext="O(n^2)"><mi>O</mi></math> is fine.</p>
        <h2>Method</h2>
        <ul><li>First</li><li>Second</li></ul>
        <pre>print(1)</pre>
        <table><tr><td>a</td><td>b</td></tr></table>
        <script>evil()</script>
      </article>
      <footer>Copyright</footer>
    </body></html>`,
    parse,
  )
  assert.equal(title, 'Attention Is Enough')
  assert.match(markdown, /^# Attention Is Enough/)
  assert.match(markdown, /We show that O\(n\^2\) is fine\./)
  assert.match(markdown, /## Method/)
  assert.match(markdown, /- First\n- Second/)
  assert.match(markdown, /```\nprint\(1\)\n```/)
  assert.doesNotMatch(markdown, /Menu|Copyright|evil|Ignored/)
})
