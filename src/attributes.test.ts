import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Root } from 'mdast'
import { render } from '@markup-carve/carve'
import { unified } from 'unified'
import { carveParse, carveStringify, carveToMdast, mdastToCarve } from './index.js'
import { canonicalHtml, viaCarve, viaUnified } from './normalize.test.util.js'

const roundTrip = (source: string) => mdastToCarve(carveToMdast(source))

// C2-H-099 and the nesting of semantic spans.
test('semantic spans are written as they were nested', () => {
  for (const source of [
    '[[x]{kbd}]{kbd}\n',
    '[y]{abbr=a ABBR=b}\n',
    '[y]{ABBR=b}\n',
    '[[x]{.c abbr=a}]{kbd}\n',
    '[[x]{kbd}]{abbr=a}\n',
    '[x]{kbd title=Copy}\n',
    '[x]{abbr=H time=1 kbd title=Copy .c}\n',
    '[a [b]{kbd}]{kbd}\n',
  ]) {
    assert.equal(canonicalHtml(render(roundTrip(source))), canonicalHtml(render(source)), source)
    assert.equal(canonicalHtml(viaUnified(source)), canonicalHtml(viaCarve(source)), source)
  }
  assert.equal(roundTrip('[[x]{kbd}]{kbd}\n'), '[[x]{kbd}]{kbd}\n')
  assert.equal(roundTrip('[x]{abbr=H kbd title=Copy}\n'), '[x]{abbr=H kbd title=Copy}\n')
})

test('a class a plugin sets as a string is written', () => {
  const tree = carveToMdast('hello\n')
  tree.children[0]!.data = { hProperties: { className: 'note  lead' } }
  assert.equal(mdastToCarve(tree), '{.note .lead}\nhello\n')
})

test('an attribute name hast would rename is kept for writing and not rendered as another attribute', () => {
  const source = '{.a className=red htmlFor=x data-Foo=1 aria-label=l}\nhello\n'
  assert.equal(viaUnified(source), '<p class="a" data-foo="1" aria-label="l">hello</p>')
  assert.equal(roundTrip('{className=red}\nhello\n'), '{className=red}\nhello\n')
  assert.match(roundTrip(source), /className=red htmlFor=x/)
})

// C2-B-164
test('metadata blocks keep their format, value and attributes and render nothing', () => {
  for (const source of [
    '{#hi}\n---json\n{}\n---\n',
    '---JSON\n{"a": 1}\n---\n\ntext\n',
    '{#m .k a=b}\n---yaml\na: 1\n---\n',
    '= One\n\n---json\n{}\n---\n\n== Two\n',
    '---\n---\n',
  ]) {
    assert.equal(roundTrip(source), source)
    assert.equal(canonicalHtml(viaUnified(source)), canonicalHtml(viaCarve(source)))
  }
  const file = unified().use(carveParse).use(carveStringify).processSync('---json\n{}\n---\n')
  assert.deepEqual([String(file), file.messages], ['---json\n{}\n---\n', []])
})

// C2-H-020
test('the attributes of a block image win over those of its paragraph', () => {
  for (const source of [
    '{#outer src=other.png alt=other width=100}\n![original](real.png){#inner width=50}\n',
    '{.o title=p align=center lang=de}\n![a](b.png "t"){.i}\n',
    '{.o width=1}\n![a][r]{.i}\n\n{.d width=2 height=3}\n[r]: /u "T"\n',
  ]) {
    assert.equal(canonicalHtml(viaUnified(source)), canonicalHtml(viaCarve(source)))
    assert.equal(canonicalHtml(render(roundTrip(source))), canonicalHtml(viaCarve(source)))
  }
})

test('a code block keeps its title, group label and blank content', () => {
  for (const source of [
    '{title=Main}\n```js "fallback"\nx\n```\n',
    '{title=Main}\n```js "fallback" [npm]\nx\n```\n^ Cap\n',
    '```js [npm]\nx\n```\n',
    '```js\n```\n',
    '```js\n\n```\n',
    '```\n\n\n```\n',
    '{title=Main}\n```js\nx\n```\n',
    '---\n\n---\n',
    '---\n---\n',
    '---json\n\n---\n',
    '[x]{class="foo\u00a0bar"}\n',
  ]) assert.equal(roundTrip(source), source)
  assert.equal(roundTrip('```=html\n\n```\n'), '```html\n\n```\n')
  assert.equal(viaUnified('```js\n```\n'), '<pre><code class="language-js"></code></pre>')
})

test('an edited blank code block shows the edit', () => {
  const tree = carveToMdast('```js\n\n```\n')
  assert.ok(tree.children[0]?.type === 'code')
  tree.children[0].value = 'NEW'
  assert.equal(mdastToCarve(tree), '```js\nNEW\n```\n')
  assert.equal(tree.children[0].data !== undefined && 'hChildren' in tree.children[0].data, false)
})

test('a renamed attribute on an image and its paragraph is written once', () => {
  assert.match(roundTrip('{htmlFor=outer}\n![a](s){htmlFor=inner}\n'), /htmlFor=inner/)
})

test('a changed code title is written once', () => {
  const tree = carveToMdast('```js "a.js"\nx\n```\n')
  assert.ok(tree.children[0]?.type === 'code')
  tree.children[0].meta = 'b.js'
  assert.equal(mdastToCarve(tree), '```js "b.js"\nx\n```\n')
  assert.equal(mdastToCarve({ type: 'root', children: [{ type: 'code', value: '' }] } as Root), '```\n```\n')
})
