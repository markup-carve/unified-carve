import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { List, Table } from 'mdast'
import { render } from '@markup-carve/carve'
import { carveToMdast, mdastToCarve, mdastToCarveWithDiagnostics } from './index.js'
import { canonicalHtml, TASK_CHECKBOX_NAME, viaCarve, viaUnified } from './normalize.test.util.js'

function assertSame(source: string): void {
  assert.equal(canonicalHtml(viaUnified(source)), canonicalHtml(viaCarve(source), [TASK_CHECKBOX_NAME]), source)
  const written = mdastToCarveWithDiagnostics(carveToMdast(source))
  assert.deepEqual(written.diagnostics, [], source)
  assert.equal(canonicalHtml(render(written.source)), canonicalHtml(render(source)), source)
}

// C2-B-213
test('cells beside merged cells take the alignment of their own column', () => {
  assertSame('|= A |={>} B |={~} C |\n| a | b | c |\n| ^ | d | e |\n')
  assertSame('|= A |= B |={~} C |\n| abc | < | x |\n')
  assertSame('|={<} A |={>} B |={~} C |={>} D |\n| a | < | c | d |\n| ^ | ^ | ^ | e |\n| f | g | < | h |\n')
})

test('header rows and columns of table bodies are applied and written', () => {
  const source = '{body-rows=1 body-header-cols=1}\n|= A |= B |\n| a | b |\n'
  assertSame(source)
  assert.equal(mdastToCarve(carveToMdast(source)), source)
  assertSame('{body-rows="2,1" body-header-rows="1,0" body-header-cols="2,"}\n|= A |= B |= C |\n| x | y | z |\n| a | < | c |\n|= d | e | f |\n| g | h | i |\n')
})

test('a changed column alignment is written, and authored cell alignment stays', () => {
  const tree = carveToMdast('|= A |={>} B |\n| a | b |\n|{~} c |{>} d |\n')
  const table = tree.children[0] as Table
  assert.equal(mdastToCarve(tree), '|= A |={>} B |\n| a | b |\n|{~} c |{>} d |\n')
  table.align = ['right', 'left']
  assert.equal(mdastToCarve(tree), '|={>} A |={<} B |\n| a | b |\n|{~} c |{>} d |\n')
  table.align = [null, null]
  assert.equal(mdastToCarve(tree), '|= A |= B |\n| a | b |\n|{~} c |{>} d |\n')
})

test('a changed checked state is written, and an unchanged mark stays', () => {
  const source = '- [x] done\n- [!] blocked\n- [ ] open\n'
  const tree = carveToMdast(source)
  assert.equal(mdastToCarve(tree), source)
  for (const item of (tree.children[0] as List).children) item.checked = !item.checked
  assert.equal(mdastToCarve(tree), '- [ ] done\n- [x] blocked\n- [x] open\n')
})

// C2-H-069
test('a comment line takes one line break along', () => {
  for (const source of [
    'Hi\n%% hidden\nthere\n',
    'Hi\n%% one\n%% two\nthere\n%% end\n',
    'a *b\n{%%c%%}* d\n',
    'a *b\n{%%c%%}\ne* d\n',
    'a {%%c%%} b \\\n{%%c%%} \nd\n',
  ]) assertSame(source)
  assert.match(viaUnified('Hi\n%% hidden\nthere\n'), /Hi\nthere/)
})

// C2-A-186
test('items, terms and descriptions that hold only a comment stay', () => {
  for (const source of ['- %% empty\n- b\n', '- [x] %% hidden\n', '. %% empty\n', ':: %% c\n: d\n', ':: t\n: %% c\n']) assertSame(source)
  assert.equal(mdastToCarve({ type: 'root', children: [{ type: 'list', children: [{ type: 'listItem', children: [] }] }] }), '- {%%}\n')
})

// C2-H-018
test('a description keeps the attributes of its only paragraph', () => {
  assertSame(':: T\n: {.x}\n  test\n: plain\n')
})

// C2-H-043
test('a line block keeps whitespace columns and hard breaks', () => {
  for (const source of [
    '::: |\na  b *c   d* e\n one\n:::\n',
    '::: |\n\tlead\nab\tc\nabc\td\n😀\t\te\n`x  y`\n:::\n',
    '::: |\na\\\n\\\nb\n:::\n',
    '::: |\na\\\n\nb\\\n\\\n:::\n',
    '::: |\na\n%% c\nb\n\n{%%c%%}\nd\n:::\n',
  ]) assertSame(source)
  assert.equal(viaUnified('::: |\na  b\n:::\n'), '<div class="line-block"><p>a\u00a0\u00a0b</p></div>')
  assert.equal(mdastToCarve(carveToMdast('::: |\n  a  b\n:::\n')), '::: |\n  a  b\n:::\n')
})
