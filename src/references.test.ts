import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parse, render } from '@markup-carve/carve'
import { unified } from 'unified'
import { carveParse, carveStringify, carveToMdast, mdastToCarve, toMdast, type Options } from './index.js'
import { canonicalHtml, viaCarve, viaUnified } from './normalize.test.util.js'

function assertSameHtml(source: string, options: Options = {}): void {
  assert.equal(canonicalHtml(viaUnified(source, options)), canonicalHtml(viaCarve(source, options)))
  assert.equal(canonicalHtml(render(mdastToCarve(carveToMdast(source, options)))), canonicalHtml(viaCarve(source, options)))
}

const files = (texts: Record<string, string>): Options => ({
  includes: ({ path }) => (Object.hasOwn(texts, path) ? { text: texts[path]!, id: path } : { error: 'not-found' }),
})

// C2-H-096, C2-H-143: a cross-reference to a heading shows its plain text.
const headingReferences: Array<[string, string]> = [
  ['in the heading itself', '{#x}\n= See </#x>\n'],
  ['between two headings', '{#a}\n= A </#b>\n\n{#b}\n= B </#a>\n'],
  ['to a formatted heading', '{#abc}\n= *Bold* ![x](logo.png) `c` "q" :s: x^[note] [漢]{ruby="kan"} @me\n\n</#abc> [in </#abc>](/u)\n'],
  // C2-I-097
  ['in another normalization form', '# Café\n\nSee </#Cafe\u0301>.\n'],
]
for (const [name, source] of headingReferences) {
  test(`heading reference ${name}`, () => {
    assert.equal(canonicalHtml(viaUnified(source)).replaceAll('Caf%C3%A9', 'Café'), canonicalHtml(viaCarve(source)))
    const link = (html: string) => canonicalHtml(html).match(/<a href="#.*?<\/a>/g)
    assert.ok(link(viaCarve(source))?.length)
    assert.deepEqual(link(render(mdastToCarve(carveToMdast(source)))), link(viaCarve(source)))
  })
}

// C2-H-095
test('references to numbered captions', () => {
  assertSameHtml([
    '{#fig}\n![a](x.png)\n^ Figure #: Sun',
    '{#tab}\n|= a |\n^ Table #: t',
    '{#lst}\n```js\nx\n```\n^ :code: Listing #',
    '{#bare}\n> q\n^ #',
    '{#none}\n> q\n^ No number',
    '{#group}\n::: figure\n{#p1}\n![a](b)\n^ (a) k\n\n{#p2}\n![c](d)\n^ (b) l\n:::\n^ Figure #',
    '</#fig> </#tab> </#lst> </#bare> </#none> </#group> </#p1> </#p2>',
  ].join('\n\n') + '\n')
})

// C2-H-133
test('a caption label keeps its no-break space', () => assertSameHtml('{#x}\n![a](/u)\n^ Fig.\u00a0#: f\n\n</#x>\n'))

test('an include that is not expanded keeps its directive', () => {
  assertSameHtml('a\n\n{{ p.crv }}\n', files({ 'p.crv': 'x\n\n{{ p.crv }}\n' }))
  for (const options of [{}, files({})]) {
    for (const source of ['a\n\n{{ p.crv }}\n', '{{ p.crv#sec @lines:1-2 }}\n', '- {{ p.crv }}\n- b\n', ':: T\n: {{ p.crv }}\n', '> {{ "a b.crv" }}\n', '{{ a.js @code }}\n^ Listing #: "A"\n']) assertSameHtml(source, options)
  }
  assert.equal(mdastToCarve(carveToMdast('{#i}\n{{ p.crv }}\n')), '{#i}\n{{ p.crv }}\n')
})

test('a changed include paragraph is written as text', () => {
  const tree = carveToMdast('{{ p.crv }}\n')
  assert.ok(tree.children[0]?.type === 'paragraph' && tree.children[0].children[0]?.type === 'text')
  tree.children[0].children[0].value = 'replaced'
  assert.equal(mdastToCarve(tree), 'replaced\n')
  const code = carveToMdast('{{ p.crv }}\n')
  assert.ok(code.children[0]?.type === 'paragraph')
  ;(code.children[0].children[0] as { type: string }).type = 'inlineCode'
  assert.equal(mdastToCarve(code), '`{{ p.crv }}`\n')
})

test('include failures become file messages', () => {
  const messages = (source: string, options?: Options) =>
    unified().use(carveParse, options).use(carveStringify).processSync(source).messages.map((m) => [m.ruleId, m.source, m.line, m.column])
  assert.deepEqual(messages('a\n\n{{ p.crv }}\n', files({})), [['include-not-found', 'unified-carve', 3, 1]])
  assert.deepEqual(messages('a\n\n{{ p.crv }}\n'), [['include-no-resolver', 'unified-carve', 3, 1]])
  assert.deepEqual(messages('a\n\n{{ p.crv }}\n', files({ 'p.crv': '\n\n\nx\n\n{{ p.crv }}\n' })), [['include-cycle', 'unified-carve', 3, 1]])
  assert.deepEqual(messages('{{ p.crv }}\n', files({ 'p.crv': 'x\n' })), [])
})

// C2-H-026, C2-H-027
test('headings of an include open and close sections', () => {
  const options = files({ 'child.crv': 'Lead.\n\n= Child\n\n{{ deep.crv }}\n', 'deep.crv': '== Deep\n' })
  assertSameHtml('= Parent\n\n{{ child.crv }}\n\nAfter\n', options)
  assert.equal(carveToMdast('= Parent\n\n{{ child.crv }}\n\nAfter\n', options).children.length, 2)
})

test('the position of a section stays in one file', () => {
  const ends = (source: string) => carveToMdast(source, files({ 'p.crv': 'a\n\nb\n\n= Inc\n\nc\n' })).children
    .filter((node) => node.type as string === 'carveSection').map((node) => [node.position?.start.line, node.position?.end.line, node.position?.end.offset])
  assert.deepEqual(ends('= Top\n\nx\n\n{{ p.crv }}\n\nAfter\n'), [[1, 3, 8], [5, 7, undefined]])
  assert.deepEqual(ends('{{ p.crv }}\n\n{{ p.crv }}\n'), [[5, 7, undefined], [5, 7, undefined]])
  const tree = parse('= T\n\nx\n\ny\n', { positions: true })
  const [foreign] = parse('\n\n\n\n\n\n\nz\n', { positions: true }).children
  Object.assign(foreign!.pos!, { file: 'p.crv' })
  tree.children[1] = { type: 'block_extension', name: 'e', children: [], fallback: [foreign as never], pos: tree.children[1]!.pos! } as never
  assert.equal(toMdast(tree).children[0]!.position?.end.line, 5)
  assert.deepEqual(ends('= Top\n\n== Sub\n\nx\n'), [[1, 5, 16]])
})

test('the id of an include is no target', () => {
  assertSameHtml('{#adm-1}\n{{ p.crv }}\n\n::: note "One"\nx\n:::\n')
  assertSameHtml('{#x}\n{{ p.crv }}\n^ Listing #: l\n\n{#x}\n![a](/u)\n^ Figure #: f\n\n</#x>\n')
})

// C2-H-156
test('a generated title id avoids the ids of the document', () => {
  assertSameHtml('::: note "One"\nx\n:::\n\n{#adm-1}\n= H\n\n= adm-2\n\n::: tip "Two"\ny\n:::\n\n> q\n^ [c]{#adm-3}\n\n::: tip "Three"\nz\n:::\n')
})

test('an authored admonition name survives writing', () => {
  const source = '{aria-labelledby=foo}\n::: note "Title"\nhello\n:::\n'
  assert.equal(mdastToCarve(carveToMdast(source)), source)
  assert.equal(mdastToCarve(carveToMdast('::: note "Title"\nhello\n:::\n')), '::: note "Title"\nhello\n:::\n')
})

test('a table in a figure group keeps the id a reference uses', () => {
  const written = mdastToCarve(carveToMdast('::: figure\n{#t}\n|= A |\n| x |\n^ One\n\n{#u}\n|= B |\n| y |\n^ Two\n:::\n^ Figure #: All\n\nSee </#t>.\n'))
  assert.match(written, /\{#t\}\n\|= A[^]*\{#u\}\n\|= B[^]*\[Figure 1a\]\(#t\)/)
})

test('a caption label takes no symbol from an inline extension', () => {
  assert.match(viaUnified('{#f}\n![a](b)\n^ :spoiler[Fig :sun:] #: sun\n\nSee </#f>.\n'), /<a href="#f">Fig 1<\/a>/)
})
