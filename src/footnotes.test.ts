import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Root } from 'mdast'
import { render } from '@markup-carve/carve'
import { carveToMdast, mdastToCarve, mdastToCarveWithDiagnostics } from './index.js'
import { canonicalHtml, viaCarve, viaUnified } from './normalize.test.util.js'

interface Loose { type: string; children?: Loose[]; [key: string]: unknown }

function find(tree: Root, type: string): Loose[] {
  const all = (node: Loose): Loose[] => [...(node.type === type ? [node] : []), ...(node.children ?? []).flatMap(all)]
  return all(tree as unknown as Loose)
}

function assertUniqueIds(html: string): void {
  const ids = [...html.matchAll(/ id="([^"]*)"/g)].map((match) => match[1])
  assert.deepEqual(ids, [...new Set(ids)])
}

test('footnote keys that differ only in case stay separate notes', () => {
  const source = 'a[^n] a[^n] b[^N] c^[inline] d[^n--2] e[^Carve-Inline-3]\n\n[^n]: first\n\n[^N]: second\n\n[^n--2]: third\n\n[^Carve-Inline-3]: fourth\n'
  const html = viaUnified(source)
  assert.equal(canonicalHtml(html), canonicalHtml(viaCarve(source)))
  assertUniqueIds(html)
  assert.equal(mdastToCarve(carveToMdast(source)), source)
})

test('a renamed footnote identifier is no repeated reference to another key', () => {
  assertUniqueIds(viaUnified('a[^n-] b[^n-] c[^n] d[^N] e[^N]\n\n[^n-]: 1\n\n[^n]: 2\n\n[^N]: 3\n'))
  assertUniqueIds(viaUnified('a[^n] b[^N] c[^N] d[^n-2_-2]\n\n[^n]: 1\n\n[^N]: 2\n\n[^n-2_-2]: 3\n'))
})

test('a class list with a space and an emptied mark survive writing', () => {
  const classes = 'a[^n]{className="k v"}\n\n[^n]: x\n'
  assert.match(mdastToCarve(carveToMdast(classes)), /^a\[\^n\]\{[^}]*k/)
  const space = 'a[^n]{class="foo\u00a0bar"}\n\n[^n]: x\n'
  assert.match(viaUnified(mdastToCarve(carveToMdast(space))), /<sup class="foo\u00a0bar">/)
  const source = '[see *[^n]*{#keep}](/p)\n\n[^n]: x\n'
  assert.equal(mdastToCarve(carveToMdast(source)), '[see *{%%}*{#keep}](/p)[^n]\n\n[^n]: x\n')
  assert.equal(canonicalHtml(render(mdastToCarve(carveToMdast(source)))), canonicalHtml(viaCarve(source)))
})

// C2-H-088
test('an id and classes on a footnote reference survive', () => {
  const source = 'a[^n]{#mine .k} b^[inline]{#other}\n\n[^n]: test\n'
  assert.match(viaUnified(source), /<sup id="mine" class="k">.*<sup id="other">/)
  assert.equal(mdastToCarve(carveToMdast(source)), source)
})

// C2-H-088
test('note marks inside a link follow it', () => {
  const source = '[see *this[^a]* and ^[in[^b]ner] end](/p) x[^a]\n\n[^a]: Body [l[^b]](/q)\n\n[^b]: B\n'
  assert.equal(canonicalHtml(viaUnified(source)), canonicalHtml(viaCarve(source)))
  assert.equal(canonicalHtml(render(mdastToCarve(carveToMdast(source)))), canonicalHtml(viaCarve(source)))
})

// C2-B-085
test('the first of two definitions with one key gives the whole link', () => {
  for (const source of ['[foo][r]\n\n[r]: /one\n[r]: /two "second"\n', '![foo][r]\n\n[r]: /one "first"\n{.x}\n[r]: /two\n']) {
    assert.equal(canonicalHtml(viaUnified(source)), canonicalHtml(viaCarve(source)))
  }
})

test('columns count UTF-16 code units, as offsets do', () => {
  const source = '= A\r\n\r\n😀 *b* 😀\r\n😀 /c/\r\n'
  const tree = carveToMdast(source)
  for (const [type, text] of [['strong', '*b*'], ['emphasis', '/c/']] as const) {
    const { start, end } = find(tree, type)[0]!['position'] as { start: { line: number; column: number; offset: number }; end: typeof start }
    assert.equal(source.slice(start.offset, end.offset), text)
    assert.equal(source.split('\n')[start.line - 1]!.slice(start.column - 1, end.column - 1), text)
  }
})

test('a footnote definition has a position', () => {
  const [note] = find(carveToMdast('a[^fn]\n\n[^fn]: note\n'), 'footnoteDefinition')
  assert.deepEqual(note!['position'], { start: { line: 3, column: 1, offset: 8 }, end: { line: 3, column: 12, offset: 19 } })
})

test('a collapsed or shortcut reference whose label is not the key is written in full', () => {
  const t = (value: string) => ({ type: 'text', value })
  const reference = (referenceType: string, identifier: string, children: unknown[]) => ({ type: 'linkReference', referenceType, identifier, children })
  const children = [
    reference('collapsed', 'foo', [t('Foo')]), t(' '), reference('shortcut', 'foo', [t('Foo')]), t(' '),
    reference('collapsed', '*foo*', [{ type: 'emphasis', children: [t('foo')] }]), t(' '),
    { type: 'imageReference', referenceType: 'collapsed', identifier: 'foo', alt: 'Foo' }, t(' '),
    reference('collapsed', 'foo', [t('foo')]), t(' '), reference('shortcut', 'foo', [t('foo')]),
  ]
  const root = { type: 'root', children: [
    { type: 'paragraph', children },
    { type: 'definition', identifier: 'foo', url: '/u' },
    { type: 'definition', identifier: '*foo*', url: '/e' },
  ] } as unknown as Root
  const { source, diagnostics } = mdastToCarveWithDiagnostics(root)
  assert.deepEqual(diagnostics, [])
  assert.match(source, /^\[Foo\]\[foo\] \[Foo\]\[foo\] .* !\[Foo\]\[foo\] \[foo\]\[\] \[foo\]\n/)
  assert.equal(canonicalHtml(render(source)), '<p>' + [
    '<a href="/u">Foo</a>', '<a href="/u">Foo</a>', '<a href="/e"><em>foo</em></a>', '<img alt="Foo" src="/u"></img>', '<a href="/u">foo</a>', '<a href="/u">foo</a>',
  ].join(' ') + '</p>')
})

test('an authored id never takes an id the host generates for a note', () => {
  for (const id of ['user-content-fn-n', 'user-content-fnref-n']) {
    const source = `a[^n]{#${id}}\n\n[^n]: x\n`
    assertUniqueIds(viaUnified(source))
    assert.equal(mdastToCarve(carveToMdast(source)), source)
  }
})

test('a mark without attributes that a moved note empties is written', () => {
  assert.equal(mdastToCarve(carveToMdast('[*[^n]*](/l)\n\n[^n]: x\n')), '[*{%%}*](/l)[^n]\n\n[^n]: x\n')
})
