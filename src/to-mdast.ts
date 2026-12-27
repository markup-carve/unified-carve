import {
  parse,
  parseWithDiagnostics,
  positionOf,
  renderWithDocumentTransforms,
  type Attrs,
  type Block,
  type CaptionNode,
  type DocumentNode,
  type Inline,
  type InlineFootnoteNode,
  type FootnoteNode,
  type FootnoteRefNode,
  type FrontmatterNode,
  type IncludeConfig,
  type IncludeNode,
  type IncludeResolver,
  type LinkReferenceDefinitionNode,
  type Position as CarvePosition,
  type TableCellNode,
  type TableNode,
  type TableRowNode,
  type UrlPolicy,
} from '@markup-carve/carve'
import type { Properties } from 'hast'
import type { Root } from 'mdast'
import type { Point, Position } from 'unist'
import { includeSource, plainText } from './plain-text.js'
import { attrList, hasKey, sanitizeAttrValue, sanitizeUrl, toData, type AttrList, type AttrOptions } from './attrs.js'

export interface ToMdastOptions {
  /**
   * Wrap each top-level heading and the content it opens in a `carveSection`
   * node, with the heading id on the section, as carve-js renders by default.
   * With `false` the tree stays flat and the id stays on the heading.
   */
  sections?: boolean
  /**
   * Pass raw HTML (`` `<b>x</b>`{=html} `` and `` ```=html `` blocks) through as
   * mdast `html` nodes. Off by default, as in carve-js: raw HTML then becomes
   * escaped text and a code block.
   */
  rawHtml?: boolean
  /** The carve-js URL policy; a denied destination is written as the empty string. */
  urlPolicy?: UrlPolicy
  /**
   * The carve-js `includes` option, a resolver or an `IncludeConfig`, passed to
   * `parse` by `carveToMdast` and the plugin. `toMdast` reads a tree that is
   * already parsed and ignores it.
   */
  includes?: IncludeConfig | IncludeResolver
  /**
   * The source the tree was parsed from. Carve positions count UTF-8 bytes;
   * with the source, mdast offsets are string offsets. Without it, positions
   * carry lines and columns only.
   */
  source?: string
}

/** A node of the produced tree, kept loose internally and typed at the boundary. */
interface MdNode {
  type: string
  children?: MdNode[]
  value?: string
  data?: { hName?: string; hProperties?: Properties; hChildren?: unknown[]; carveInlineNote?: boolean; carveInclude?: IncludeNode; carveFootnoteKey?: string; carveAttrs?: Attrs; carveOwnTitle?: boolean; carveGroupLabel?: string; carveBlankLine?: boolean; carveColumnAlign?: string; carveRowHead?: boolean }
  position?: Position
  [key: string]: unknown
}

interface Context {
  sections: boolean
  rawHtml: boolean
  policy: UrlPolicy | undefined
  offsets: SourceOffsets | undefined
  admonitionCount: number
  insideLink: boolean
  /** Inside a line of a line block, whose text keeps its whitespace columns. */
  verse: boolean
  /** The note marks of the open link, which follow it (C2-H-088). */
  linkNotes: MdNode[]
  suppressAbbreviation: boolean
  footnoteDefs: Map<string, FootnoteNode>
  /** The mdast identifier of each footnote key; no two are equal in the case folding of mdast-util-to-hast. */
  footnoteIds: Map<string, string>
  footnoteFolds: Set<string>
  /** What a key ending in a number, `n-2`, would be a repeated reference to. */
  footnoteRepeats: Set<string>
  /** The next number to try for each taken identifier. */
  footnoteSuffixes: Map<string, number>
  footnoteOrder: Set<string>
  inlineNotes: Map<string, Inline[]>
  /** The generated text of a cross-reference to each heading id (C2-H-096). */
  headings: Map<string, string>
  /** The same for each id of a numbered caption, such as `Figure 1`. */
  captions: Map<string, string>
  /** Every id of the tree, which a generated one must not repeat (C2-H-156). */
  ids: Set<string>
  linkDefs: Map<string, LinkReferenceDefinitionNode>
}

const ADMONITION_LABELS: Record<string, string> = {
  note: 'Note',
  tip: 'Tip',
  warning: 'Warning',
  danger: 'Danger',
  info: 'Info',
  success: 'Success',
  example: 'Example',
  quote: 'Quote',
}

const SEMANTIC_SPAN_ORDER = ['abbr', 'time', 'kbd']
const SEMANTIC_VALUE_ATTRIBUTE: Record<string, string> = { abbr: 'title', time: 'datetime' }

type TopLevel = DocumentNode['children'][number]

/** Convert a resolved Carve 0.2 tree (`parse(source)`) to mdast. */
export function toMdast(doc: DocumentNode, options: ToMdastOptions = {}): Root {
  doc = expandSnippets(doc)
  const ctx: Context = {
    sections: options.sections !== false,
    rawHtml: options.rawHtml === true,
    policy: options.urlPolicy,
    offsets: options.source === undefined ? undefined : byteOffsets(options.source),
    admonitionCount: 0,
    insideLink: false,
    verse: false,
    linkNotes: [],
    suppressAbbreviation: false,
    footnoteDefs: new Map(),
    footnoteIds: new Map(),
    footnoteFolds: new Set(),
    footnoteRepeats: new Set(),
    footnoteSuffixes: new Map(),
    footnoteOrder: new Set(),
    inlineNotes: new Map(),
    headings: new Map(),
    captions: new Map(),
    ids: new Set(),
    linkDefs: new Map(),
  }
  collectTargets(doc.children, ctx)
  assignFootnoteIds(ctx)

  const children: MdNode[] = []
  const stack: Array<{ level: number; node: MdNode; file: string | undefined }> = []
  const target = () => (stack.length ? stack[stack.length - 1]!.node.children! : children)
  for (const block of flattenIncludes(doc.children)) {
    if (block.type === 'heading' && ctx.sections) {
      while (stack.length && stack[stack.length - 1]!.level >= block.level) stack.pop()
      const id = headingId(block)
      const section = custom('carveSection', 'section', id === undefined ? [] : [['id', id]], [], block.pos, ctx)
      target().push(section)
      extendSections(stack, block, ctx)
      stack.push({ level: block.level, node: section, file: fileOf(block) })
      section.children!.push(heading(block, ctx, true))
      continue
    }
    const nodes = topLevel(block, ctx)
    target().push(...nodes)
    if (nodes.length) extendSections(stack, block, ctx)
  }

  children.push(...footnoteDefinitions(ctx))
  return { type: 'root', children: children as Root['children'] }
}

/** Parse Carve source with carve-js and convert it to mdast. */
export function carveToMdast(source: string, options: ToMdastOptions = {}): Root {
  return toMdast(parse(source, parseOptions(options)), { ...options, source })
}

/** What the engine reports about an include, at the directive in the main source. */
export interface IncludeMessage {
  code: string
  message: string
  place: { line: number; column: number } | undefined
}

/** `carveToMdast` with what the engine reports about includes. */
export function carveToMdastWithIncludeMessages(source: string, options: ToMdastOptions = {}): { root: Root; messages: IncludeMessage[] } {
  const { tree, diagnostics } = parseWithDiagnostics(source, parseOptions(options))
  const messages = diagnostics.filter((entry) => entry.code.startsWith('include-')).map((entry) => {
    const range = entry.file === undefined ? entry.range : entry.includedBy?.[0]?.range
    return { code: entry.code, message: entry.message, place: range && positionOf(source, range.startOffset) }
  })
  return { root: toMdast(tree, { ...options, source }), messages }
}

function parseOptions(options: ToMdastOptions): { positions: true; includes?: IncludeConfig | IncludeResolver } {
  return { positions: true, ...(options.includes === undefined ? {} : { includes: options.includes }) }
}

/** C2-H-026: a heading of an expanded include opens and closes the sections of the document. */
function flattenIncludes(nodes: readonly TopLevel[]): TopLevel[] {
  return nodes.flatMap((node) => node.type === 'include' && node.children ? flattenIncludes(node.children) : [node])
}

/**
 * C2-N-091: carve-js expands snippet uses in its render stage and exports no
 * call for it, so the expanded view comes from a pass-through document transform.
 */
function expandSnippets(doc: DocumentNode): DocumentNode {
  if (!holdsSnippetUse(doc.children)) return doc
  let view: DocumentNode | undefined
  renderWithDocumentTransforms(doc, [{ name: 'unified-carve-snippets', transform: (tree) => (view = tree) }])
  return view ?? doc
}

function holdsSnippetUse(nodes: readonly unknown[]): boolean {
  return (nodes as Array<{ type?: string; [key: string]: unknown }>).some((node) => {
    if (!node || typeof node !== 'object') return false
    if (node.type === 'snippet_use') return true
    return Object.values(node).some((value) => Array.isArray(value) && holdsSnippetUse(value))
  })
}

function collectTargets(nodes: readonly unknown[], ctx: Context): void {
  for (const node of nodes as Array<{ type?: string; [key: string]: unknown }>) {
    if (!node || typeof node !== 'object') continue
    if (node.type === 'footnote' && !ctx.footnoteDefs.has(node['key'] as string)) {
      ctx.footnoteDefs.set(node['key'] as string, node as unknown as FootnoteNode)
    }
    if (node.type === 'link_reference_definition' && !ctx.linkDefs.has(node['key'] as string)) {
      ctx.linkDefs.set(node['key'] as string, node as unknown as LinkReferenceDefinitionNode)
    }
    if (node.type === 'heading') {
      const id = headingId(node as unknown as Extract<Block, { type: 'heading' }>)
      if (id !== undefined && !ctx.headings.has(id)) ctx.headings.set(id, plainText(node['children'] as Inline[]))
      if (id !== undefined) ctx.ids.add(id)
    }
    // An include writes no element of its own, so its id is no target.
    const id = node.type === 'include' ? undefined : (node['attrs'] as Attrs | undefined)?.id
    if (id !== undefined) ctx.ids.add(id)
    const caption = node['caption'] as CaptionNode | undefined
    if (caption) {
      if (node.type !== 'include') collectCaption(node as unknown as Block, caption, ctx)
      collectTargets(caption.children, ctx)
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) collectTargets(value, ctx)
    }
  }
}

/** The caption label and number a cross-reference to the captioned block shows, with a letter for each panel of a figure group. */
function collectCaption(host: Block, caption: CaptionNode, ctx: Context): void {
  const label = captionLabel(caption)
  if (label === undefined) return
  const add = (node: Block, text: string) => {
    const id = node.attrs?.id
    if (id !== undefined && !ctx.captions.has(id)) ctx.captions.set(id, text)
  }
  add(host, label)
  if (host.type !== 'figure_group') return
  const panels = host.children.filter((child) => child.type !== 'figure_group' && (child.type === 'table' || ('caption' in child && child.caption !== undefined)))
  panels.forEach((panel, index) => add(panel, `${label}${panelLetter(index)}`))
}

function captionLabel(caption: CaptionNode): string | undefined {
  for (const block of caption.children) {
    if (block.type !== 'paragraph' && block.type !== 'heading') continue
    const at = block.children.findIndex((child) => child.type === 'caption_number')
    const number = block.children[at]
    if (number?.type !== 'caption_number') continue
    const label = trimLabel(plainText(block.children.slice(0, at), true))
    return number.n === undefined ? undefined : label === '' ? String(number.n) : `${label} ${number.n}`
  }
  return undefined
}

/** A no-break space stays, and a pattern would backtrack over every run of spaces. */
function trimLabel(label: string): string {
  let end = label.length
  while (end > 0 && ' \t\n'.includes(label[end - 1]!)) end--
  return label.slice(0, end)
}

function panelLetter(index: number): string {
  let out = ''
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(97 + ((n - 1) % 26)) + out
  return out
}

function headingId(block: Extract<Block, { type: 'heading' }>): string | undefined {
  return block.attrs?.id ?? block.generatedId
}

function topLevel(node: TopLevel, ctx: Context): MdNode[] {
  switch (node.type) {
    case 'frontmatter':
      return [frontmatter(node, ctx)]
    case 'link_reference_definition':
      return [withPosition({ type: 'definition', identifier: node.key, label: node.key, url: node.href, title: node.tooltip ?? null }, node.pos, ctx)]
    case 'footnote':
    case 'abbreviation_def':
    case 'citation_definition':
    case 'snippet_definition':
      return []
    default:
      return convertBlock(node, ctx)
  }
}

function frontmatter(node: FrontmatterNode, ctx: Context): MdNode {
  const source = trimNewline(node.value)
  const data = node.attrs === undefined ? {} : { data: { carveAttrs: node.attrs } }
  // mdast-util-to-hast writes an unknown node with a `value` as text, so an empty one renders nothing.
  const content = node.format === 'yaml' || node.format === 'toml' ? { type: node.format, value: source } : { type: 'carveMetadata', format: node.format, source, value: '' }
  return withPosition(withBlankLine({ ...content, ...data }, node.value), node.pos, ctx)
}

// ---------------------------------------------------------------------------
// Node helpers
// ---------------------------------------------------------------------------

interface SourceOffsets {
  /** The string offset of a UTF-8 byte offset. */
  at(byte: number): number | undefined
  /** The string offset at which each line starts. */
  lines: number[]
}

function byteOffsets(source: string): SourceOffsets {
  const encoder = new TextEncoder()
  const map = new Map<number, number>()
  const lines = [0]
  let bytes = 0
  for (let at = 0; at < source.length;) {
    map.set(bytes, at)
    const codePoint = source.codePointAt(at)!
    const units = codePoint > 0xffff ? 2 : 1
    bytes += encoder.encode(source.slice(at, at + units)).length
    at += units
    if (codePoint === 10) lines.push(at)
  }
  map.set(bytes, source.length)
  return { at: (byte) => map.get(byte), lines }
}

function toPosition(pos: CarvePosition | undefined, ctx: Context): Position | undefined {
  if (!pos) return undefined
  const position: Position = {
    start: { line: pos.startLine, column: pos.startColumn },
    end: { line: pos.endLine, column: pos.endColumn },
  }
  // A position in an included file counts bytes of that file, which the map does not cover.
  if (ctx.offsets && pos.file === undefined) {
    const start = ctx.offsets.at(pos.startOffset)
    const end = ctx.offsets.at(pos.endOffset)
    if (start !== undefined && end !== undefined) {
      position.start = pointAt(pos.startLine, start, ctx.offsets)
      position.end = pointAt(pos.endLine, end, ctx.offsets)
    }
  }
  return position
}

/** A unified column counts UTF-16 code units, a Carve column code points. */
function pointAt(line: number, offset: number, offsets: SourceOffsets): Point {
  return { line, column: offset - offsets.lines[line - 1]! + 1, offset }
}

function withPosition(node: MdNode, pos: CarvePosition | undefined, ctx: Context): MdNode {
  const position = toPosition(pos, ctx)
  if (position) node.position = position
  return node
}

/** The included file a block is from, or undefined for the main source. */
function fileOf(block: TopLevel): string | undefined {
  return (block.pos as { file?: string } | undefined)?.file
}

/** Ends the open sections of the file of `block` with it: a position cannot span two files. */
function extendSections(open: ReadonlyArray<{ node: MdNode; file: string | undefined }>, block: TopLevel, ctx: Context): void {
  const end = toPosition(block.pos, ctx)?.end
  const file = fileOf(block)
  if (!end) return
  for (const { node, file: own } of open) {
    // A file included twice starts over at its first line.
    if (own === file && node.position && end.line >= node.position.end.line) node.position = { start: node.position.start, end }
  }
}

function withProps(node: MdNode, list: AttrList): MdNode {
  if (list.length) node.data = { ...node.data, ...toData(list) }
  return node
}

function custom(type: string, hName: string, list: AttrList, children: MdNode[], pos: CarvePosition | undefined, ctx: Context): MdNode {
  return withPosition({ type, data: { hName, ...toData(list) }, children }, pos, ctx)
}

function attrs(node: { attrs?: Attrs; lang?: string; dir?: string }, ctx: Context, opts?: AttrOptions): AttrList {
  return attrList(node.attrs, ctx.policy, opts, node)
}

// carve-js strips bidi override and isolate controls from rendered text and code (Trojan Source).
const BIDI_CONTROLS = /[‪-‮⁦-⁩]/g
// carve-js writes the other control characters, form feed aside, as U+FFFD.
const CONTROLS = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/g

function clean(value: string): string {
  return value.replace(BIDI_CONTROLS, '').replace(CONTROLS, '�')
}

function text(value: string, pos: CarvePosition | undefined, ctx: Context): MdNode {
  return withPosition({ type: 'text', value: clean(value) }, pos, ctx)
}

function mergeText(nodes: MdNode[]): MdNode[] {
  const out: MdNode[] = []
  for (const node of nodes) {
    const prev = out[out.length - 1]
    if (node.type === 'text' && prev?.type === 'text') {
      const merged: MdNode = { type: 'text', value: prev.value! + node.value! }
      if (prev.position && node.position) merged.position = { start: prev.position.start, end: node.position.end }
      out[out.length - 1] = merged
    } else {
      out.push(node)
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

function convertBlocks(blocks: readonly Block[], ctx: Context): MdNode[] {
  return blocks.flatMap((block) => convertBlock(block, ctx))
}

/** A captioned block renders as a figure holding the block and a figcaption. */
/** A captioned block renders as a figure holding the block and a figcaption; the block's attributes go on the figure. */
function captioned(content: MdNode[], caption: CaptionNode | undefined, figureAttrs: AttrList, pos: CarvePosition | undefined, ctx: Context): MdNode[] {
  if (caption === undefined) return content
  return [custom('carveFigure', 'figure', figureAttrs, [...content, figcaption(caption, ctx)], pos, ctx)]
}

function captionContent(caption: CaptionNode, ctx: Context): MdNode[] {
  const visible = caption.children.filter((child) => child.type !== 'comment')
  if (visible.length === 1 && visible[0]!.type === 'paragraph') return inlines(visible[0].children, ctx)
  return convertBlocks(caption.children, ctx)
}

function figcaption(caption: CaptionNode, ctx: Context): MdNode {
  return custom('carveFigureCaption', 'figcaption', [], captionContent(caption, ctx), caption.pos, ctx)
}

function heading(block: Extract<Block, { type: 'heading' }>, ctx: Context, sectioned: boolean): MdNode {
  const node = withPosition({ type: 'heading', depth: block.level, children: inlines(block.children, ctx) }, block.pos, ctx)
  const list = attrs(block, ctx, { tag: `h${block.level}`, dropId: true })
  const id = headingId(block)
  return withProps(node, sectioned || id === undefined ? list : [['id', id], ...list])
}

function paragraph(block: Extract<Block, { type: 'paragraph' }>, ctx: Context, panel?: boolean): MdNode[] {
  const visible = block.children.filter((child) => child.type !== 'comment')
  if (withoutCommentBreaks(block.children, false).every((child) => child.type === 'comment' || child.type === 'soft_break')) return []
  const lone = visible.length === 1 && visible[0]!.type === 'image' && visible[0].src !== undefined ? visible[0] : undefined
  const captionedHere = block.caption !== undefined
  const own = attrs(block, ctx, { tag: captionedHere ? 'figure' : 'p', baseClasses: panel && captionedHere ? ['carve-figure-panel'] : [] })
  let content: MdNode[]
  if (lone) {
    // C2-H-020: a paragraph holding one image renders as the bare image, whose attributes win over the paragraph's.
    const merged = captionedHere ? lone : { ...lone, attrs: mergeAttrs(lone.attrs, block.attrs), lang: lone.lang ?? block.lang, dir: lone.dir ?? block.dir }
    content = inline(merged, ctx)
  } else {
    content = [withProps(withPosition({ type: 'paragraph', children: inlines(block.children, ctx) }, block.pos, ctx), captionedHere ? [] : own)]
  }
  return captioned(content, block.caption, own, block.pos, ctx)
}

function convertBlock(block: Block, ctx: Context): MdNode[] {
  switch (block.type) {
    case 'heading':
      return [heading(block, ctx, false)]
    case 'section':
      return [custom('carveSection', 'section', attrs(block, ctx), convertBlocks(block.children, ctx), block.pos, ctx)]
    case 'paragraph':
      return paragraph(block, ctx)
    case 'thematic_break':
      return [withProps(withPosition({ type: 'thematicBreak' }, block.pos, ctx), attrs(block, ctx))]
    case 'code_block':
      return captioned([codeBlock(block, ctx, block.caption === undefined)], block.caption, attrs(block, ctx), block.pos, ctx)
    case 'block_quote': {
      const quote = withPosition({ type: 'blockquote', children: convertBlocks(block.children, ctx) }, block.pos, ctx)
      if (block.caption === undefined) withProps(quote, attrs(block, ctx))
      return captioned([quote], block.caption, attrs(block, ctx), block.pos, ctx)
    }
    case 'list':
      return [list(block, ctx)]
    case 'table':
      return [table(block, ctx)]
    case 'admonition':
      return [admonition(block, ctx)]
    case 'directive': {
      const children = [...titleFloor(block.title, undefined, ctx), ...labelFloor(block.groupLabel, ctx), ...convertBlocks(block.children, ctx)]
      const node = custom('carveDirective', 'div', attrs(block, ctx, { tag: 'div', baseClasses: [block.kind] }), children, block.pos, ctx)
      node['kind'] = block.kind
      return [node]
    }
    case 'div': {
      const children = [...titleFloor(block.title, undefined, ctx), ...labelFloor(block.groupLabel, ctx), ...convertBlocks(block.children, ctx)]
      return [custom('carveDiv', 'div', attrs(block, ctx, { tag: 'div' }), children, block.pos, ctx)]
    }
    case 'line_block':
      return [lineBlock(block, ctx)]
    case 'definition_list':
      return [definitionList(block, ctx)]
    case 'figure_group':
      return [figureGroup(block, ctx)]
    case 'include':
      return block.children ? block.children.flatMap((child) => topLevel(child, ctx)) : unresolvedIncludeBlocks(block, ctx)
    case 'raw_block':
      if (block.format !== 'html') return []
      if (ctx.rawHtml) return [withPosition({ type: 'html', value: rawSource(block.value) }, block.pos, ctx)]
      return [withPosition(withBlankLine({ type: 'code', lang: 'html', meta: null, value: trimNewline(clean(block.value)) }, block.value), block.pos, ctx)]
    case 'block_extension':
      return convertBlocks(block.fallback.length ? block.fallback : block.children, ctx)
    case 'leaf_extension': {
      const ext = custom('carveLeafExtension', 'div', attrs(block, ctx, { tag: 'div', baseClasses: [`ext-${block.name}`] }), inlines(block.children, ctx), block.pos, ctx)
      ext['name'] = block.name
      return [ext]
    }
    case 'comment':
      return []
    default:
      return []
  }
}

function rawSource(content: string): string {
  return content.endsWith('\n') && !/^\n+$/.test(content) ? content.slice(0, -1) : content
}

function trimNewline(value: string): string {
  return value.endsWith('\n') ? value.slice(0, -1) : value
}

/** C2-H-133: an include that was not expanded shows its directive, and keeps the node for `fromMdast`. */
function unresolvedInclude(block: IncludeNode, ctx: Context): MdNode {
  const { pos, caption, ...include } = block
  const node = text(includeSource(block), pos, ctx)
  node.data = { carveInclude: include }
  return node
}

function unresolvedIncludeBlocks(block: IncludeNode, ctx: Context): MdNode[] {
  const directive = withPosition({ type: 'paragraph', children: [unresolvedInclude(block, ctx)] }, block.pos, ctx)
  const caption = block.caption?.children[0]
  const label = caption?.type === 'paragraph' ? plainText(caption.children) : ''
  return label === '' ? [directive] : [directive, { type: 'paragraph', children: [text(label, caption?.pos, ctx)] }]
}

/** mdast has one empty value for no line and for one blank line; `fromMdast` reads which it was. */
function withBlankLine(node: MdNode, source: string): MdNode {
  if (source === '\n') node.data = { ...node.data, carveBlankLine: true }
  return node
}

function codeBlock(block: Extract<Block, { type: 'code_block' }>, ctx: Context, ownAttrs: boolean): MdNode {
  const node: MdNode = {
    type: 'code',
    lang: block.syntax ?? null,
    meta: block.title === undefined ? null : plainText(block.title),
    value: trimNewline(clean(block.value)),
  }
  const list = ownAttrs ? attrs(block, ctx) : []
  if (block.title !== undefined) list.push(['title', plainText(block.title)])
  if (list.length) {
    // remark-rehype applies node data to the inner <code>, so its language class must be kept here.
    const data = toData(list)
    if (block.syntax) data.hProperties['className'] = [`language-${block.syntax}`, ...((data.hProperties['className'] as string[] | undefined) ?? [])]
    node.data = data
  }
  if (ownAttrs && hasKey(block.attrs, 'title')) node.data!.carveOwnTitle = true
  if (block.groupLabel !== undefined) node.data = { ...node.data, carveGroupLabel: block.groupLabel }
  return withPosition(withBlankLine(node, block.value), block.pos, ctx)
}

function list(block: Extract<Block, { type: 'list' }>, ctx: Context): MdNode {
  const ordered = block.marker.kind === 'ordered'
  const head: AttrList = []
  if (ordered && block.marker.style && block.marker.style !== '1') head.push(['type', block.marker.style])
  if (ordered && block.marker.delimiter === ')') head.push(['data-delim', ')'])
  const isTaskList = block.children.some((item) => item.task !== undefined)
  const own = attrs(block, ctx, isTaskList ? { baseClasses: ['task-list'] } : {})
  const items = block.children.map((item) => {
    const checked = item.task === undefined ? null : item.task.mark.toLowerCase() === 'x'
    const node: MdNode = {
      type: 'listItem',
      spread: block.spacing === 'loose',
      checked,
      children: convertBlocks(item.children, ctx),
    }
    if (item.task === undefined) return withPosition(withProps(node, attrs(item, ctx)), item.pos, ctx)
    const mark = item.task.mark === ' ' ? undefined : item.task.mark.toLowerCase() === 'x' ? 'x' : item.task.mark
    const props: AttrList = mark === undefined ? [] : [['data-task-state', mark]]
    props.push(...attrs(item, ctx, { baseClasses: ['task'], drop: ['data-task-state'] }))
    if (!ordered) props.push(['style', 'list-style: none'])
    return withPosition(withProps(node, props), item.pos, ctx)
  })
  const node: MdNode = {
    type: 'list',
    ordered,
    start: ordered ? (block.marker.start ?? 1) : null,
    spread: block.spacing === 'loose',
    children: items,
  }
  withProps(node, [...head, ...own])
  return withPosition(node, block.pos, ctx)
}

function labelFloor(label: string | undefined, ctx: Context): MdNode[] {
  if (label === undefined) return []
  return [custom('carveContainerLabel', 'p', [['class', 'div-label']], [text(label, undefined, ctx)], undefined, ctx)]
}

function titleFloor(title: Inline[] | undefined, id: string | undefined, ctx: Context): MdNode[] {
  if (title === undefined) return []
  const props: AttrList = [['class', 'admonition-title']]
  if (id !== undefined) props.push(['id', id])
  return [custom('carveContainerTitle', 'p', props, inlines(title, ctx), undefined, ctx)]
}

function admonition(block: Extract<Block, { type: 'admonition' }>, ctx: Context): MdNode {
  const authoredName = hasKey(block.attrs, 'aria-label') || hasKey(block.attrs, 'aria-labelledby')
  let titleId: string | undefined
  const accessible: AttrList = []
  if (!authoredName) {
    if (block.title !== undefined) {
      titleId = freeId(`adm-${++ctx.admonitionCount}`, ctx)
      accessible.push(['aria-labelledby', titleId])
    } else if (ADMONITION_LABELS[block.kind]) {
      accessible.push(['aria-label', ADMONITION_LABELS[block.kind]!])
    }
  }
  const props: AttrList = [...attrs(block, ctx, { tag: 'aside', baseClasses: ['admonition', block.kind] }), ...accessible]
  const children = [...titleFloor(block.title, titleId, ctx), ...labelFloor(block.groupLabel, ctx), ...convertBlocks(block.children, ctx)]
  const node = custom('carveAdmonition', 'aside', props, children, block.pos, ctx)
  node['kind'] = block.kind
  return node
}

function freeId(base: string, ctx: Context): string {
  let id = base
  for (let suffix = 2; ctx.ids.has(id); suffix++) id = `${base}-${suffix}`
  ctx.ids.add(id)
  return id
}

function lineBlock(block: Extract<Block, { type: 'line_block' }>, ctx: Context): MdNode {
  // An empty line ends a stanza: each stanza is one paragraph whose lines are joined by breaks.
  const stanzas: MdNode[] = []
  let content: MdNode[] = []
  let started = false
  const flush = () => {
    if (content.length) stanzas.push({ type: 'paragraph', children: content })
    content = []
    started = false
  }
  const lines = block.children.filter((child) => child.type === 'line')
  let brokenAlready = false
  lines.forEach((line) => {
    if (line.children.length === 0) {
      flush()
      brokenAlready = false
      return
    }
    if (started && !brokenAlready) content.push({ type: 'break' })
    const converted = within(ctx, 'verse', true, () => inlines(withVerseLead(line.children), ctx))
    // A line ending in a hard break needs no second break before the next line.
    brokenAlready = converted[converted.length - 1]?.type === 'break'
    content.push(...converted)
    started = true
  })
  flush()
  return custom('carveLineBlock', 'div', attrs(block, ctx, { tag: 'div', trailingClasses: ['line-block'] }), stanzas, block.pos, ctx)
}

/** The first text of a line writes its leading whitespace as no-break spaces, whatever its width. */
function withVerseLead(nodes: Inline[]): Inline[] {
  const at = nodes.findIndex((node) => node.type !== 'comment' && !(node.type === 'text' && node.value === ''))
  const lead = nodes[at]
  return lead?.type === 'text' ? [{ ...lead, value: verseSpacing(lead.value, true) }, ...nodes.slice(at + 1)] : nodes
}

const TAB_STOP = 4

/** C2-H-043: a run of spaces and tabs that covers two or more columns, or that leads a line, is one no-break space per column. */
function verseSpacing(value: string, lead: boolean): string {
  let column = 0
  return value.replace(/([ \t]+)|[^ \t]+/g, (part, run: string | undefined, at: number) => {
    const start = column
    if (run === undefined) {
      column += [...part].length
      return part
    }
    for (const char of run) column += char === '\t' ? TAB_STOP - (column % TAB_STOP) : 1
    return (lead && at === 0) || column - start >= 2 ? '\u00a0'.repeat(column - start) : ' '
  })
}

function definitionList(block: Extract<Block, { type: 'definition_list' }>, ctx: Context): MdNode {
  const children: MdNode[] = []
  for (const child of block.children) {
    if (child.type === 'definition_term') {
      children.push(custom('carveDefinitionTerm', 'dt', attrs(child, ctx), inlines(child.children, ctx), child.pos, ctx))
    } else if (child.type === 'definition_description') {
      children.push(custom('carveDefinitionDescription', 'dd', attrs(child, ctx), descriptionContent(child.children, ctx), child.pos, ctx))
    }
  }
  return custom('carveDefinitionList', 'dl', attrs(block, ctx), children, block.pos, ctx)
}

function descriptionContent(blocks: readonly Block[], ctx: Context): MdNode[] {
  const visible = blocks.filter((node) => node.type !== 'comment')
  const only = visible.length === 1 ? visible[0] : undefined
  // C2-H-018: a paragraph with attributes keeps its element.
  if (only?.type === 'paragraph' && only.caption === undefined && !attrs(only, ctx).length) return inlines(only.children, ctx)
  if (only?.type === 'include' && !only.children && !only.caption) return [unresolvedInclude(only, ctx)]
  return convertBlocks(blocks, ctx)
}

function figureGroup(block: Extract<Block, { type: 'figure_group' }>, ctx: Context): MdNode {
  const children: MdNode[] = []
  for (const child of block.children) {
    if (child.type === 'paragraph') children.push(...paragraph(child, ctx, child.caption !== undefined))
    else if (child.type === 'table') children.push(custom('carveFigure', 'figure', [['class', 'carve-figure-panel']], [table(child, ctx)], undefined, ctx))
    else children.push(...convertBlock(child, ctx))
  }
  if (block.caption !== undefined) children.push(figcaption(block.caption, ctx))
  return custom('carveFigureGroup', 'figure', attrs(block, ctx, { baseClasses: ['carve-figure-group'] }), children, block.pos, ctx)
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

interface PlacedCell {
  cell: TableCellNode
  column: number
}

type RowGroup = Extract<TableNode['children'][number], { type: 'table_head' | 'table_body' | 'table_foot' }>

/** The cells a row renders, with the first column each one covers; span continuations render nothing. */
function placeRows(rows: TableRowNode[]): PlacedCell[][] {
  const covered: number[][] = []
  return rows.map((row, r) => {
    const taken = covered[r] ?? []
    const placed: PlacedCell[] = []
    let column = 0
    row.children.forEach((cell, at) => {
      // A continuation cell stands in its own column; a count without one, as other trees have it, takes the columns here.
      if (cell.span !== undefined) {
        column++
        return
      }
      while (taken[column]) column++
      const colspan = cell.colspan ?? 1
      const rowspan = cell.rowspan ?? 1
      for (let dr = 1; dr < rowspan; dr++) {
        const next = (covered[r + dr] ??= [])
        for (let dc = 0; dc < colspan; dc++) next[column + dc] = 1
      }
      placed.push({ cell, column })
      let marked = 0
      while (marked < colspan - 1 && row.children[at + 1 + marked]?.span === 'colspan') marked++
      column += colspan - marked
    })
    return placed
  })
}

function rowsOf(group: RowGroup): TableRowNode[] {
  return group.children.filter((row): row is TableRowNode => row.type === 'table_row')
}

function cellStyle(cell: TableCellNode, column: number, node: TableNode): string | undefined {
  const align = cell.align ?? node.columns[column]?.resolvedAlign
  const valign = cell.valign ?? node.columns[column]?.resolvedValign
  if (!align && !valign) return undefined
  return [align ? `text-align: ${align};` : '', valign ? `vertical-align: ${valign};` : ''].filter(Boolean).join(' ')
}

function cellProps(placed: PlacedCell, node: TableNode, header: boolean, inHead: boolean, ctx: Context): AttrList {
  const { cell } = placed
  const out: AttrList = []
  if (header && !hasKey(cell.attrs, 'scope')) out.push(['scope', cell.scope ?? (inHead ? 'col' : 'row')])
  const structural: AttrList = []
  if ((cell.rowspan ?? 1) > 1) structural.push(['rowspan', String(cell.rowspan)])
  if ((cell.colspan ?? 1) > 1) structural.push(['colspan', String(cell.colspan)])
  if (cell.headerIds?.length) structural.push(['headers', cell.headerIds.join(' ')])
  // Spans are structure, never authored attributes; an authored style comes before the alignment.
  const own = attrs(cell, ctx, { drop: ['rowspan', 'colspan', ...structural.map(([name]) => name)] })
  const authoredStyle = own.find(([name]) => name.toLowerCase() === 'style')
  const style = cellStyle(cell, placed.column, node)
  if (style) {
    if (authoredStyle) authoredStyle[1] = authoredStyle[1].trim() === '' ? style : `${authoredStyle[1].trim()} ${style}`
    else structural.push(['style', style])
  }
  return [...out, ...own, ...structural]
}

/** Table attributes carve-js reads as table configuration and does not write. */
const TABLE_CONFIG_KEYS = ['aligns', 'valigns', 'widths', 'header-rows', 'footer-rows', 'body-rows', 'body-header-rows', 'body-header-cols']

function cellContent(cell: TableCellNode, ctx: Context): MdNode[] {
  const children = cell.children.filter((child) => child.type !== 'comment')
  if (children.length === 1 && children[0]!.type === 'cell_paragraph') return inlines(children[0].children, ctx)
  return children.flatMap((child) => child.type === 'cell_paragraph'
    ? [{ type: 'paragraph', children: inlines(child.children, ctx) }]
    : convertBlock(child, ctx))
}

function widthPercentage(width: number): string {
  return String(Number((width * 100).toFixed(10)))
}

function isGfmTable(node: TableNode, groups: RowGroup[]): boolean {
  if (node.caption || node.columns.some((column) => column.width !== undefined)) return false
  if (groups.some((group) => group.attrs !== undefined || group.type === 'table_foot')) return false
  const [head, body, ...rest] = groups
  if (head?.type !== 'table_head' || rest.length || (body !== undefined && body.type !== 'table_body')) return false
  if (body?.type === 'table_body' && body.rowHeadColumns) return false
  const headRows = rowsOf(head)
  if (headRows.length !== 1) return false
  const rows = [...headRows, ...(body ? rowsOf(body) : [])]
  const width = node.columns.length
  return rows.every((row, r) => row.children.length === width && row.children.every((cell) =>
    cell.span === undefined && (cell.rowspan ?? 1) === 1 && (cell.colspan ?? 1) === 1 && cell.header === (r === 0) &&
    cell.children.length === 1 && cell.children[0]!.type === 'cell_paragraph'))
}

function table(node: TableNode, ctx: Context): MdNode {
  const groups = node.children.filter((child): child is RowGroup => child.type !== 'comment')
  const ownAttrs = attrs(node, ctx, { drop: TABLE_CONFIG_KEYS })
  if (isGfmTable(node, groups)) return gfmTable(node, groups, ownAttrs, ctx)

  const children: MdNode[] = []
  if (node.caption) children.push(custom('carveTableCaption', 'caption', [], captionContent(node.caption, ctx), node.caption.pos, ctx))
  if (node.columns.some((column) => column.width !== undefined)) {
    const cols = node.columns.map((column) => custom(
      'carveElement',
      'col',
      column.width === undefined ? [] : [['style', `width: ${widthPercentage(column.width)}%;`]],
      [],
      undefined,
      ctx,
    ))
    children.push(custom('carveElement', 'colgroup', [], cols, undefined, ctx))
  }
  const allRows = groups.flatMap(rowsOf)
  const placed = placeRows(allRows)
  let offset = 0
  for (const group of groups) {
    const rows = rowsOf(group)
    const hName = group.type === 'table_head' ? 'thead' : group.type === 'table_foot' ? 'tfoot' : 'tbody'
    const rowHeadColumns = (group.type === 'table_body' && group.rowHeadColumns) || 0
    const rowNodes = rows.map((row, i) => {
      const cells = placed[offset + i]!.map((entry) => {
        const rowHead = !entry.cell.header && entry.column < rowHeadColumns
        const header = entry.cell.header || rowHead
        const cell = custom('carveTableCell', header ? 'th' : 'td', cellProps(entry, node, header, group.type === 'table_head', ctx), cellContent(entry.cell, ctx), entry.cell.pos, ctx)
        // `fromMdast` writes the cell without a header mark, which `rowHeadColumns` of the section implies.
        if (rowHead) cell.data!.carveRowHead = true
        return cell
      })
      return custom('carveTableRow', 'tr', attrs(row, ctx), cells, row.pos, ctx)
    })
    offset += rows.length
    const section = custom('carveTableSection', hName, attrs(group, ctx), rowNodes, group.pos, ctx)
    if (rowHeadColumns > 0) section['rowHeadColumns'] = rowHeadColumns
    children.push(section)
  }
  return custom('carveTable', 'table', ownAttrs, children, node.pos, ctx)
}

function gfmTable(node: TableNode, groups: RowGroup[], ownAttrs: AttrList, ctx: Context): MdNode {
  const rows = groups.flatMap(rowsOf)
  const placed = placeRows(rows)
  const children = rows.map((row, r) => {
    const cells = placed[r]!.map((entry) => {
      const cell = withPosition({ type: 'tableCell', children: cellContent(entry.cell, ctx) }, entry.cell.pos, ctx)
      const data = toData(cellProps(entry, node, r === 0, r === 0, ctx))
      cell.data = { ...data, hProperties: { align: undefined, ...data.hProperties } }
      const columnAlign = node.columns[entry.column]?.resolvedAlign
      // `fromMdast` reads the alignment of the column from the table, not from the style of the cell.
      if (columnAlign && (r === 0 || entry.cell.align === undefined)) cell.data.carveColumnAlign = entry.cell.align ?? columnAlign
      return cell
    })
    return withProps(withPosition({ type: 'tableRow', children: cells }, row.pos, ctx), attrs(row, ctx))
  })
  const align = node.columns.map((column, c) => rows[0]!.children[c]?.align ?? column.resolvedAlign ?? null)
  return withProps(withPosition({ type: 'table', align, children }, node.pos, ctx), ownAttrs)
}

// ---------------------------------------------------------------------------
// Inlines
// ---------------------------------------------------------------------------

function inlines(nodes: readonly Inline[], ctx: Context, nested = false): MdNode[] {
  return mergeText(withoutCommentBreaks(nodes, nested).flatMap((node) => inline(node, ctx)))
}

function withoutCommentBreaks(nodes: readonly Inline[], nested: boolean): readonly Inline[] {
  if (!nodes.some((node) => node.type === 'comment')) return nodes
  return nodes.filter((node, at) => !isBreak(node) || !isSkippedBreak(nodes, at, nested))
}

function isBreak(node: Inline): boolean {
  return node.type === 'soft_break' || node.type === 'hard_break'
}

/** C2-H-069: a line of comments takes the break behind it along, or the one before it at the end of the content. */
function isSkippedBreak(nodes: readonly Inline[], at: number, nested: boolean): boolean {
  return isCommentLine(nodes, at, -1, nested) || isCommentLine(nodes, at, 1, nested)
}

/** Whether the line on one side of the break at `at` is a comment line whose break this is; ported from carve-js html-inline.ts. */
function isCommentLine(nodes: readonly Inline[], at: number, step: 1 | -1, nested: boolean): boolean {
  let comment = false
  for (let i = at + step; i >= 0 && i < nodes.length; i += step) {
    const node = nodes[i]!
    if (node.type === 'comment') comment = true
    else if (isBreak(node)) return comment && step === -1
    else if (node.type !== 'text' || !/^[ \t]*$/.test(node.value)) return false
  }
  return comment && !nested
}

function within<T>(ctx: Context, key: 'insideLink' | 'verse' | 'suppressAbbreviation', value: boolean, fn: () => T): T {
  const previous = ctx[key]
  ctx[key] = value
  try {
    return fn()
  } finally {
    ctx[key] = previous
  }
}

/** The source spelling of an unresolved reference, which carve-js renders as text. */
function referenceText(node: { key?: string; refForm?: string; attrs?: Attrs }, label: MdNode[], ctx: Context, bang = ''): MdNode[] {
  const tail = node.refForm === 'collapsed' ? '[]' : node.refForm === 'shortcut' ? '' : `[${node.key ?? ''}]`
  return [text(`${bang}[`, undefined, ctx), ...label, text(`]${tail}${attrSource(node.attrs)}`, undefined, ctx)]
}

function attrSource(attrs: Attrs | undefined): string {
  if (!attrs) return ''
  const parts = [
    ...(attrs.id === undefined ? [] : [`#${attrs.id}`]),
    ...(attrs.classes ?? []).map((c) => `.${c}`),
    ...(attrs.keyValues ?? []).map(([k, v]) => (/^[^\s"'{}]+$/.test(v) ? `${k}=${v}` : `${k}="${v.replace(/"/g, '\\"')}"`)),
  ]
  return parts.length ? `{${parts.join(' ')}}` : ''
}

/** A resolved reference takes its definition's attributes; its own come first in a clash, its classes last. */
function referenceAttrs(node: { key?: string; attrs?: Attrs }, ctx: Context): Attrs | undefined {
  return mergeAttrs(node.attrs, node.key === undefined ? undefined : ctx.linkDefs.get(node.key)?.attrs)
}

function mergeAttrs(own: Attrs = {}, def: Attrs | undefined): Attrs {
  if (!def) return own
  const merged: Attrs = {}
  const id = own.id ?? def.id
  if (id !== undefined) merged.id = id
  const classes = [...(def.classes ?? []), ...(own.classes ?? [])]
  if (classes.length) merged.classes = classes
  const keyValues = [...(own.keyValues ?? []), ...(def.keyValues ?? [])]
  if (keyValues.length) merged.keyValues = keyValues
  return merged
}

function wrap(type: string, hName: string, node: { attrs?: Attrs; pos?: CarvePosition; children: Inline[] }, ctx: Context, opts?: AttrOptions): MdNode {
  return custom(type, hName, attrs(node, ctx, opts), inlines(node.children, ctx, true), node.pos, ctx)
}

function link(url: string | undefined, title: string | null, children: MdNode[], list: AttrList, pos: CarvePosition | undefined, ctx: Context): MdNode {
  const node: MdNode = { type: 'link', url: sanitizeUrl(url, ctx.policy), title, children }
  return withProps(withPosition(node, pos, ctx), list)
}

function inline(node: Inline, ctx: Context): MdNode[] {
  switch (node.type) {
    case 'text':
      return [text(ctx.verse ? verseSpacing(node.value, false) : node.value, node.pos, ctx)]
    case 'soft_break':
      return [text('\n', node.pos, ctx)]
    case 'smart_punctuation':
      return [text(node.glyph, node.pos, ctx)]
    case 'non_breaking_space':
      return node.attrs
        ? [custom('carveSpan', 'span', attrs(node, ctx), [text(' ', undefined, ctx)], node.pos, ctx)]
        : [text(' ', node.pos, ctx)]
    case 'emphasis':
    case 'strong':
      return [withProps(withPosition({ type: node.type, children: inlines(node.children, ctx, true) }, node.pos, ctx), attrs(node, ctx))]
    case 'strike': {
      const del = withProps(withPosition({ type: 'delete', children: inlines(node.children, ctx, true) }, node.pos, ctx), attrs(node, ctx))
      del.data = { ...del.data, hName: 's' }
      return [del]
    }
    case 'underline':
      return [wrap('carveUnderline', 'u', node, ctx)]
    case 'superscript':
      return [wrap('carveSuperscript', 'sup', node, ctx)]
    case 'subscript':
      return [wrap('carveSubscript', 'sub', node, ctx)]
    case 'highlight':
      return [wrap('carveHighlight', 'mark', node, ctx)]
    case 'insert':
      return [wrap('carveInsert', 'ins', node, ctx, { revisionKeys: ['author'] })]
    case 'delete':
      return [wrap('carveDelete', 'del', node, ctx, { revisionKeys: ['author'] })]
    case 'critic_comment':
      return [custom('carveCriticComment', 'span', attrs(node, ctx, { baseClasses: ['critic-comment'], revisionKeys: ['author', 'datetime'] }), [text(node.value, undefined, ctx)], node.pos, ctx)]
    case 'code':
      return [withProps(withPosition({ type: 'inlineCode', value: clean(node.value) }, node.pos, ctx), attrs(node, ctx))]
    case 'link': {
      if (node.href === undefined) return referenceText(node, inlines(node.children, ctx), ctx)
      if (ctx.insideLink) return inlines(node.children, ctx, true)
      const children = within(ctx, 'insideLink', true, () => inlines(node.children, ctx, true))
      const title = node.tooltip ?? (node.key === undefined ? undefined : ctx.linkDefs.get(node.key)?.tooltip)
      const list = attrs({ ...node, attrs: referenceAttrs(node, ctx) }, ctx, { drop: ['href', ...(title === undefined ? [] : ['title'])] })
      const notes = ctx.linkNotes
      ctx.linkNotes = []
      return [link(node.href, title ?? null, children, list, node.pos, ctx), ...notes]
    }
    case 'image': {
      if (node.src === undefined) return referenceText(node, [text(node.alt ?? '', undefined, ctx)], ctx, '!')
      const title = node.tooltip ?? (node.key === undefined ? undefined : ctx.linkDefs.get(node.key)?.tooltip)
      const list = attrs({ ...node, attrs: referenceAttrs(node, ctx) }, ctx, { drop: ['src', 'alt', ...(title === undefined ? [] : ['title'])] })
      const image: MdNode = { type: 'image', url: sanitizeUrl(node.src, ctx.policy), alt: node.alt ?? '', title: title ?? null }
      return [withProps(withPosition(image, node.pos, ctx), list)]
    }
    case 'autolink': {
      const display = node.text ?? node.href
      if (ctx.insideLink) return [text(display, node.pos, ctx)]
      return [link(node.href, null, [text(display, undefined, ctx)], attrs(node, ctx, { drop: ['href'] }), node.pos, ctx)]
    }
    case 'xref': {
      const id = node.href?.slice(1)
      const label = id === undefined ? undefined : ctx.headings.get(id) ?? ctx.captions.get(id)
      if (node.href === undefined || label === undefined) return [text(`</#${node.key}>`, node.pos, ctx)]
      if (ctx.insideLink) return [text(label, node.pos, ctx)]
      return [link(node.href, null, [text(label, undefined, ctx)], attrs(node, ctx, { drop: ['href'] }), node.pos, ctx)]
    }
    case 'span':
      return [semanticSpan(node, ctx)]
    case 'ruby': {
      const children: MdNode[] = []
      for (const pair of node.pairs) {
        children.push(
          ...inlines(pair.base, ctx),
          custom('carveElement', 'rp', [], [text('(', undefined, ctx)], undefined, ctx),
          custom('carveRubyText', 'rt', [], inlines(pair.annotation, ctx), undefined, ctx),
          custom('carveElement', 'rp', [], [text(')', undefined, ctx)], undefined, ctx),
        )
      }
      return [custom('carveRuby', 'ruby', attrs(node, ctx), children, node.pos, ctx)]
    }
    case 'small_caps':
      return [custom('carveSmallCaps', 'span', attrs(node, ctx, { baseClasses: ['smallcaps'] }), inlines(node.children, ctx, true), node.pos, ctx)]
    case 'math': {
      const props: AttrList = attrs(node, ctx, { baseClasses: ['math', node.display ? 'display' : 'inline'] })
      if (!hasKey(node.attrs, 'role')) props.push(['role', 'math'])
      const body = clean(node.display ? `\\[${node.value}\\]` : `\\(${node.value}\\)`)
      const math: MdNode = withPosition({
        type: 'inlineMath',
        value: node.value,
        data: { hName: 'span', ...toData(props), hChildren: [{ type: 'text', value: body }] },
      }, node.pos, ctx)
      if (node.number === undefined) return [math]
      const label = `${node.numberPrefix ?? ''}${node.number}`
      return [math, text(' ', undefined, ctx), custom('carveElement', 'span', [['class', 'equation-number']], [text(`(${label})`, undefined, ctx)], undefined, ctx)]
    }
    case 'raw_inline':
      if (node.format !== 'html') return []
      return ctx.rawHtml ? [withPosition({ type: 'html', value: node.value }, node.pos, ctx)] : [text(node.value, node.pos, ctx)]
    case 'literal_inline': {
      const props = attrs(node, ctx)
      return props.length ? [custom('carveSpan', 'span', props, [text(node.value, undefined, ctx)], node.pos, ctx)] : [text(node.value, node.pos, ctx)]
    }
    case 'symbol': {
      const value = `:${node.name}:`
      return node.attrs ? [custom('carveSpan', 'span', attrs(node, ctx), [text(value, undefined, ctx)], node.pos, ctx)] : [text(value, node.pos, ctx)]
    }
    case 'mention':
    case 'tag': {
      const value = node.type === 'mention' ? `@${node.target}` : `#${node.name}`
      const strong: MdNode = { type: 'strong', children: [text(value, undefined, ctx)] }
      const type = node.type === 'mention' ? 'carveMention' : 'carveTag'
      return [custom(type, 'span', attrs(node, ctx, { baseClasses: [node.type] }), [strong], node.pos, ctx)]
    }
    case 'inline_extension': {
      const ext = custom('carveExtension', 'span', attrs(node, ctx, { baseClasses: [`ext-${node.name}`] }), inlines(node.fallback ?? node.children, ctx, true), node.pos, ctx)
      ext['name'] = node.name
      return [ext]
    }
    case 'abbreviation':
      if (ctx.suppressAbbreviation || node.expansion === undefined) return [text(node.key, node.pos, ctx)]
      return [custom('carveAbbreviation', 'abbr', [['title', node.expansion]], [text(node.key, undefined, ctx)], node.pos, ctx)]
    case 'footnote_ref': {
      if (node.number === undefined || !ctx.footnoteDefs.has(node.key)) return [text(`[^${node.key}]`, node.pos, ctx)]
      return footnoteReference(node, ctx.footnoteIds.get(node.key)!, node.key, ctx)
    }
    case 'inline_footnote': {
      if (node.number === undefined) return [text('[^]', node.pos, ctx)]
      const identifier = freeFootnoteId(`carve-inline-${node.number}`, ctx)
      ctx.inlineNotes.set(identifier, node.children)
      return footnoteReference(node, identifier, identifier, ctx)
    }
    case 'hard_break':
      return [withPosition({ type: 'break' }, node.pos, ctx)]
    case 'caption_number':
      return [text(node.n === undefined ? '#' : String(node.n), node.pos, ctx)]
    case 'citation_group':
      return [text(node.raw, node.pos, ctx)]
    case 'comment':
      return []
    default:
      return []
  }
}

function semanticSpan(node: Extract<Inline, { type: 'span' }>, ctx: Context): MdNode {
  const pairs = node.attrs?.keyValues ?? []
  const valueOf = (name: string) => pairs.find(([key]) => key === name)?.[1]
  const names = SEMANTIC_SPAN_ORDER.filter((name) => valueOf(name) !== undefined)
  const body = within(ctx, 'suppressAbbreviation', ctx.suppressAbbreviation || valueOf('abbr') !== undefined, () => inlines(node.children, ctx, true))
  if (names.length === 0) return custom('carveSpan', 'span', attrs(node, ctx), body, node.pos, ctx)
  const riding: Attrs = { ...node.attrs, keyValues: pairs.filter(([key]) => !SEMANTIC_SPAN_ORDER.includes(key)) }
  const outermost = names[names.length - 1]
  let children = body
  let result: MdNode | undefined
  for (const name of names) {
    const value = valueOf(name)!
    const mapsTo = value !== '' ? SEMANTIC_VALUE_ATTRIBUTE[name] : undefined
    const own: Attrs = name === outermost ? riding : {}
    const derived: AttrList = mapsTo !== undefined && !hasKey(own, mapsTo) ? [[mapsTo, sanitizeAttrValue(mapsTo, value, undefined)]] : []
    result = custom('carveSpan', name, [...derived, ...attrList(own, ctx.policy)], children, name === outermost ? node.pos : undefined, ctx)
    children = [result]
  }
  return result!
}

// ---------------------------------------------------------------------------
// Footnotes
// ---------------------------------------------------------------------------

/** mdast-util-to-hast looks notes up by the upper-case identifier and builds ids from the lower-case one. */
function foldFootnoteId(identifier: string): string {
  return identifier.toUpperCase().toLowerCase()
}

function freeFootnoteId(base: string, ctx: Context): string {
  const fold = foldFootnoteId(base)
  let identifier = base
  let suffix = ctx.footnoteSuffixes.get(fold) ?? 2
  // A final number would read as a repeated reference in the ids the host generates, `n-2` for the second one to `n`.
  const taken = (name: string): boolean => ctx.footnoteFolds.has(name) || (name !== fold && ctx.footnoteRepeats.has(name))
  while (taken(foldFootnoteId(identifier))) identifier = `${base}-${suffix++}_`
  ctx.footnoteSuffixes.set(fold, suffix)
  ctx.footnoteFolds.add(foldFootnoteId(identifier))
  return identifier
}

/** Carve footnote keys are case-sensitive; a key that differs from an earlier one only in case gets an identifier of its own. */
function assignFootnoteIds(ctx: Context): void {
  const clashing: string[] = []
  for (const key of ctx.footnoteDefs.keys()) {
    const fold = foldFootnoteId(key)
    ctx.footnoteRepeats.add(fold.replace(/-\d+$/, ''))
    if (ctx.footnoteFolds.has(fold)) {
      clashing.push(key)
      continue
    }
    ctx.footnoteFolds.add(fold)
    ctx.footnoteIds.set(key, key)
  }
  for (const key of clashing) ctx.footnoteIds.set(key, freeFootnoteId(key, ctx))
}

/** `fromMdast` reads the key where the identifier is not it. */
function withFootnoteKey(node: MdNode, key: string): MdNode {
  if (node['identifier'] !== key) node.data = { ...node.data, carveFootnoteKey: key }
  return node
}

function footnoteReference(node: FootnoteRefNode | InlineFootnoteNode, identifier: string, key: string, ctx: Context): MdNode[] {
  ctx.footnoteOrder.add(identifier)
  const reference = withPosition({ type: 'footnoteReference', identifier, label: key }, node.pos, ctx)
  withFootnoteKey(withProps(reference, attrs(node, ctx, { drop: ['href', 'role'] })), key)
  const id = reference.data?.hProperties?.id
  if (typeof id === 'string' && /^user-content-fn(?:ref)?-/i.test(id)) {
    // The host generates ids of this form for notes and their references.
    delete reference.data!.hProperties!.id
    reference.data!.carveAttrs = { ...reference.data!.carveAttrs, id }
  }
  if (!ctx.insideLink) return [reference]
  ctx.linkNotes.push(reference)
  return []
}

function footnoteDefinitions(ctx: Context): MdNode[] {
  const out: MdNode[] = []
  const keys = new Map([...ctx.footnoteIds].map(([key, identifier]) => [identifier, key]))
  // A note body can reference further notes, which grows the set while this loop runs.
  for (const identifier of ctx.footnoteOrder) {
    const inlineBody = ctx.inlineNotes.get(identifier)
    if (inlineBody) {
      const children = within(ctx, 'insideLink', false, () => [{ type: 'paragraph', children: inlines(inlineBody, ctx) }])
      // Marks the notes `inline_footnote` produced, which `fromMdast` writes back inline.
      out.push({ type: 'footnoteDefinition', identifier, label: identifier, children, data: { carveInlineNote: true } })
      continue
    }
    const key = keys.get(identifier)!
    const note = ctx.footnoteDefs.get(key)!
    const children = within(ctx, 'insideLink', false, () => convertBlocks(note.children, ctx))
    out.push(withFootnoteKey(withPosition({ type: 'footnoteDefinition', identifier, label: key, children }, note.pos, ctx), key))
  }
  return out
}
