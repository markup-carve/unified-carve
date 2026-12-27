import { AST_VERSION, write, type IncludeNode, type Inline } from '@markup-carve/carve'

// Ported from carve-js ast-text.ts, which does not export it.
const SILENT = new Set(['footnote_ref', 'inline_footnote', 'xref', 'symbol', 'raw_inline', 'critic_comment', 'comment', 'citation_group'])

/** C2-H-143: the plain text of inline content; with `symbols`, a symbol gives its source, as in a caption label. */
export function plainText(nodes: readonly Inline[], symbols = false): string {
  return nodes.map((node) => textOf(node, symbols)).join('')
}

function textOf(node: Inline, symbols: boolean): string {
  switch (node.type) {
    case 'text':
    case 'code':
    case 'math':
    case 'literal_inline':
      return node.value
    case 'non_breaking_space':
      return '\u00a0'
    case 'soft_break':
    case 'hard_break':
      return ' '
    case 'smart_punctuation':
      return node.glyph
    case 'abbreviation':
      return node.key
    case 'mention':
      return `@${node.target}`
    case 'tag':
      return `#${node.name}`
    case 'autolink':
      return node.text ?? node.href
    case 'image':
      return node.alt ?? ''
    case 'caption_number':
      return node.n === undefined ? '' : String(node.n)
    case 'ruby':
      return node.pairs.map((pair) => `${plainText(pair.base, symbols)}(${plainText(pair.annotation, symbols)})`).join('')
    case 'inline_extension':
      return node.name === 'index' ? '' : plainText(node.children, symbols)
    case 'symbol':
      return symbols ? `:${node.name}:` : ''
    default:
      return !SILENT.has(node.type) && 'children' in node ? plainText(node.children as Inline[], symbols) : ''
  }
}

/** The directive of an include, as carve-js spells it where it was not expanded. */
export function includeSource(node: IncludeNode): string {
  const { path, section, options, invalid } = node
  const include: IncludeNode = { type: 'include', path, ...(section === undefined ? {} : { section }), ...(options === undefined ? {} : { options }), ...(invalid === undefined ? {} : { invalid }) }
  return write({ type: 'document', astVersion: AST_VERSION, children: [include] }).trimEnd()
}
