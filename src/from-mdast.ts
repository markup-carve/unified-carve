import {
  headingId,
  writeWithDiagnostics,
  type Attrs,
  type Block,
  type CaptionNode,
  type Diagnostic as EngineDiagnostic,
  type DocumentNode,
  type IncludeNode,
  type Inline,
  type Marker,
  type TableCellNode,
  type TableNode,
  type TableRowNode,
  type Task,
} from '@markup-carve/carve'
import type { Root } from 'mdast'
import type { Position } from 'unist'
import { find, html } from 'property-information'
import { includeSource } from './plain-text.js'

export interface StringifyOptions {
  /** Pad the cells of each column of a pipe table to one display width, as carve-js `write` does. */
  alignTables?: boolean
}

export type Diagnostic = Omit<EngineDiagnostic, 'code'> & { code: EngineDiagnostic['code'] | 'mdast-unmapped' }
export interface WriteOutput { source: string; diagnostics: Diagnostic[] }

/** The Carve tree of an mdast tree, and an entry for each node that has no Carve counterpart. */
export interface FromMdastResult {
  document: DocumentNode
  diagnostics: Diagnostic[]
}

/** A node of the input tree, read loosely: mdast nodes and the `carve*` nodes of `toMdast`. */
interface MdNode {
  type: string
  children?: MdNode[]
  value?: string
  data?: { hName?: string; hProperties?: Record<string, unknown>; carveInlineNote?: boolean; carveInclude?: IncludeNode; carveFootnoteKey?: string; carveAttrs?: Attrs; carveOwnTitle?: boolean; carveGroupLabel?: string; carveBlankLine?: boolean; carveColumnAlign?: string; carveRowHead?: boolean }
  position?: Position
  [key: string]: unknown
}

interface Context {
  diagnostics: Diagnostic[]
  places: Map<Diagnostic, Position>
  definitions: DocumentNode['children']
  abbreviations: Map<string, string>
  inlineNotes: Map<string, MdNode[]>
}

type TopLevel = DocumentNode['children'][number]

interface AttrOptions {
  /** Classes the renderer adds itself, which the source does not spell. */
  classes?: string[]
  /** Attributes the renderer derives from structure. */
  keys?: string[]
  /** C2-H-210: revision keys the renderer wrote as `data-` attributes. */
  revisionKeys?: readonly string[]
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

const places = new WeakMap<Diagnostic, Position>()

/** The mdast position of the node an `mdast-unmapped` entry is about. */
export function diagnosticPlace(diagnostic: Diagnostic): Position | undefined {
  return places.get(diagnostic)
}

/** Convert mdast, including the `carve*` nodes `toMdast` writes, to a Carve 0.2 tree. */
export function fromMdastWithDiagnostics(root: Root): FromMdastResult {
  const ctx: Context = { diagnostics: [], places: new Map(), definitions: [], abbreviations: new Map(), inlineNotes: new Map() }
  const nodes = root.children as unknown as MdNode[]
  for (const node of nodes) {
    if (node.type === 'footnoteDefinition' && node.data?.carveInlineNote === true) {
      ctx.inlineNotes.set(String(node['identifier']), node.children ?? [])
    }
  }
  const front: TopLevel[] = []
  const body: TopLevel[] = []
  nodes.forEach((node, index) => {
    // C2-B-218: only the first block is bare frontmatter; a later one is a typed metadata block in place.
    if (isFrontmatter(node)) (index === 0 ? front : body).push(frontmatter(node))
    else body.push(...blocks([node], ctx))
  })
  const abbreviations: TopLevel[] = [...ctx.abbreviations].map(([key, expansion]) => ({ type: 'abbreviation_def', key, expansion, namespace: 'abbr' }))
  const document: DocumentNode = { type: 'document', astVersion: '3.0', children: [...front, ...abbreviations, ...body, ...ctx.definitions] }
  return { document, diagnostics: ctx.diagnostics }
}

export function fromMdast(root: Root): DocumentNode {
  return fromMdastWithDiagnostics(root).document
}

/** Carve source for mdast, with the unmapped nodes first and then the writer's own entries. */
export function mdastToCarveWithDiagnostics(root: Root, options: StringifyOptions = {}): WriteOutput {
  const { document, diagnostics } = fromMdastWithDiagnostics(root)
  const written = writeWithDiagnostics(document, writeOptions(options))
  return { source: written.source, diagnostics: [...diagnostics, ...written.diagnostics] }
}

export function mdastToCarve(root: Root, options: StringifyOptions = {}): string {
  return mdastToCarveWithDiagnostics(root, options).source
}

export function writeOptions(options: StringifyOptions): { alignTables?: boolean } {
  return options.alignTables === undefined ? {} : { alignTables: options.alignTables }
}

function unmapped(node: MdNode, ctx: Context): void {
  const entry: Diagnostic = {
    code: 'mdast-unmapped',
    severity: 'warning',
    channel: 'render-loss',
    message: `The mdast node ${node.type} has no Carve counterpart and was left out.`,
  }
  ctx.diagnostics.push(entry)
  if (node.position) places.set(entry, node.position)
}

// ---------------------------------------------------------------------------
// Attributes
// ---------------------------------------------------------------------------

/** hast properties back to Carve attributes, without what the renderer adds itself. */
function attrsOf(node: MdNode, opts: AttrOptions = {}): Attrs | undefined {
  const props = node.data?.hProperties ?? {}
  const own = node.data?.carveAttrs
  const out: Attrs = own?.id === undefined ? {} : { id: own.id }
  const dropped = new Set((opts.keys ?? []).map((key) => key.toLowerCase()))
  const keyValues: Array<[string, string]> = [...(own?.keyValues ?? [])]
  for (const [property, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue
    if (property === 'id') {
      if (!dropped.has('id')) out.id = String(value)
      continue
    }
    if (property === 'className') {
      const classes = classList(value).filter((name) => !(opts.classes ?? []).includes(name))
      if (classes.length) out.classes = classes
      continue
    }
    const attribute = find(html, property).attribute
    if (dropped.has(attribute.toLowerCase())) continue
    const name = opts.revisionKeys?.find((key) => attribute === `data-${key}`) ?? attribute
    keyValues.push([name, value === true ? '' : Array.isArray(value) ? value.join(' ') : String(value)])
  }
  if (keyValues.length) out.keyValues = keyValues
  return out.id === undefined && out.classes === undefined && out.keyValues === undefined ? undefined : out
}

function prop(node: MdNode, name: string): string | undefined {
  const value = node.data?.hProperties?.[name]
  return value === undefined || value === null ? undefined : Array.isArray(value) ? value.join(' ') : String(value)
}

function hasClass(node: MdNode, name: string): boolean {
  return classList(node.data?.hProperties?.['className']).includes(name)
}

/** hast classes are a list, but a plugin may set one string. */
function classList(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value ?? '']).flatMap((entry) => String(entry).split(/[\t\n\f\r ]+/)).filter(Boolean)
}

/** Adds an attribute-less field only when it has a value, so the tree carries no `undefined` members. */
function withAttrs<T extends object>(node: T, attrs: Attrs | undefined): T {
  return attrs === undefined ? node : { ...node, attrs }
}

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

function blocks(nodes: readonly MdNode[] | undefined, ctx: Context): Block[] {
  return (nodes ?? []).flatMap((node) => block(node, ctx))
}

function block(node: MdNode, ctx: Context): Block[] {
  switch (node.type) {
    case 'carveSection':
      return section(node, ctx)
    case 'heading':
      return [heading(node, undefined, ctx)]
    case 'paragraph':
      return [includeOf(node.children) ?? paragraph(inlines(node.children, ctx), attrsOf(node))]
    case 'image':
    case 'imageReference':
      return [paragraph(inline(node, ctx), undefined)]
    case 'thematicBreak':
      return [withAttrs({ type: 'thematic_break' }, attrsOf(node))]
    case 'code':
      return [codeBlock(node)]
    case 'html':
      return [{ type: 'raw_block', format: 'html', value: `${node.value ?? ''}\n` }]
    case 'math':
      return [paragraph([{ type: 'math', display: true, value: node.value ?? '' }], undefined)]
    case 'blockquote':
      return [withAttrs({ type: 'block_quote', children: blocks(node.children, ctx) }, attrsOf(node))]
    case 'list':
      return [list(node, ctx)]
    case 'table':
      return [gfmTable(node, ctx)]
    case 'carveTable':
      return [carveTable(node, ctx)]
    case 'carveAdmonition':
    case 'carveDirective':
    case 'carveDiv':
      return [container(node, ctx)]
    case 'carveLineBlock':
      return [lineBlock(node, ctx)]
    case 'carveLeafExtension': {
      const name = String(node['name'] ?? '')
      return [withAttrs({ type: 'leaf_extension', name, children: inlines(node.children ?? [], ctx) }, attrsOf(node, { classes: [`ext-${name}`] }))]
    }
    case 'carveDefinitionList':
      return [definitionList(node, ctx)]
    case 'carveFigure':
      return figure(node, ctx)
    case 'carveFigureGroup':
      return [figureGroup(node, ctx)]
    case 'definition':
      ctx.definitions.push(withAttrs({
        type: 'link_reference_definition',
        key: String(node['identifier'] ?? node['label'] ?? ''),
        namespace: 'link',
        href: String(node['url'] ?? ''),
        ...(typeof node['title'] === 'string' ? { tooltip: node['title'] } : {}),
      }, undefined))
      return []
    case 'footnoteDefinition':
      if (!ctx.inlineNotes.has(String(node['identifier']))) {
        // C2-M-063: a note is never empty.
        ctx.definitions.push({ type: 'footnote', key: footnoteKey(node), namespace: 'footnote', children: filled(blocks(node.children, ctx)) })
      }
      return []
    case 'yaml':
    case 'toml':
      unmapped(node, ctx)
      return []
    default:
      unmapped(node, ctx)
      return []
  }
}

/** The braced comment `{%%}`, which stands in a construct that has no content (C2-A-186). */
function placeholder(): Inline {
  return { type: 'comment', form: 'braced', value: '' }
}

function filled(content: Block[]): Block[] {
  const empty = content.every((child) => child.type === 'paragraph' && child.children.length === 0)
  return empty ? [{ ...content[0], type: 'paragraph', children: [placeholder()] }] : content
}

/** The include that content consisting of its unchanged directive stands for. */
function includeOf(nodes: MdNode[] | undefined): IncludeNode | undefined {
  const include = nodes?.length === 1 && nodes[0]!.type === 'text' ? nodes[0]!.data?.carveInclude : undefined
  return include && nodes![0]!.value === includeSource(include) ? include : undefined
}

/** A paragraph holding only an image or display math has that role, which a caption needs. */
function paragraph(content: Inline[], attrs: Attrs | undefined): Block {
  // A line `toMdast` dropped (a comment) leaves the soft break before it behind.
  const children = content.slice(0, content.length - trailingBreaks(content))
  const [only, ...rest] = children
  const role = rest.length ? undefined : only?.type === 'image' ? 'image' : only?.type === 'math' && only.display ? 'math' : undefined
  return withAttrs({ type: 'paragraph', children, ...(role === undefined ? {} : { role }) }, attrs)
}

function trailingBreaks(nodes: Inline[]): number {
  let count = 0
  while (nodes[nodes.length - 1 - count]?.type === 'soft_break') count++
  return count
}

/** A section unwraps to its blocks; its id goes back on the heading that opened it. */
function section(node: MdNode, ctx: Context): Block[] {
  const [first, ...rest] = node.children ?? []
  if (first?.type !== 'heading') return blocks(node.children, ctx)
  const content = rest.flatMap((child) => isFrontmatter(child) ? [frontmatter(child) as unknown as Block] : block(child, ctx))
  return [heading(first, prop(node, 'id'), ctx), ...content]
}

function isFrontmatter(node: MdNode): boolean {
  return node.type === 'yaml' || node.type === 'toml' || node.type === 'carveMetadata'
}

function frontmatter(node: MdNode): TopLevel {
  const [format, value] = node.type === 'carveMetadata' ? [String(node['format']), String(node['source'] ?? '')] : [node.type, node.value ?? '']
  return withAttrs({ type: 'frontmatter', format, value: withLineFeed(value, node) }, node.data?.carveAttrs)
}

/** The lines of `value`; an empty one has none, unless the source held one blank line. */
function withLineFeed(value: string, node: MdNode): string {
  return value === '' && !node.data?.carveBlankLine ? '' : `${value}\n`
}

function heading(node: MdNode, sectionId: string | undefined, ctx: Context): Block {
  const children = inlines(node.children, ctx)
  const attrs = attrsOf(node) ?? {}
  const id = sectionId ?? attrs.id
  // An id the heading text generates anyway is not written back.
  if (id === undefined || id === headingId(plain(node))) delete attrs.id
  else attrs.id = id
  const hasAttrs = attrs.id !== undefined || attrs.classes !== undefined || attrs.keyValues !== undefined
  return withAttrs({ type: 'heading', level: Number(node['depth'] ?? 1), children }, hasAttrs ? attrs : undefined)
}

function codeBlock(node: MdNode, caption?: CaptionNode, figureAttrs?: Attrs): Block {
  const lang = typeof node['lang'] === 'string' ? node['lang'] : undefined
  const meta = typeof node['meta'] === 'string' ? node['meta'] : undefined
  const attrs = figureAttrs ?? attrsOf(node, { classes: lang === undefined ? [] : [`language-${lang}`], keys: meta === undefined || node.data?.carveOwnTitle ? [] : ['title'] })
  return withAttrs({
    type: 'code_block',
    value: withLineFeed(node.value ?? '', node),
    ...(lang === undefined ? {} : { syntax: lang }),
    ...(meta === undefined ? {} : { title: [{ type: 'text', value: meta }] }),
    ...(node.data?.carveGroupLabel === undefined ? {} : { groupLabel: node.data.carveGroupLabel }),
    ...(caption === undefined ? {} : { caption }),
  }, attrs) as Block
}

function list(node: MdNode, ctx: Context): Block {
  const ordered = node['ordered'] === true
  const items = node.children ?? []
  const start = Number(node['start'] ?? 1)
  const style = orderedStyle(prop(node, 'type'))
  const marker = ordered
    ? { kind: 'ordered' as const, delimiter: orderedDelimiter(prop(node, 'dataDelim')), style, ...(start === 1 ? {} : { start }) }
    : { kind: 'bullet' as const, char: '-' as const }
  const spread = node['spread'] === true || items.some((item) => item['spread'] === true)
  return withAttrs({
    type: 'list',
    marker,
    spacing: spread ? 'loose' : 'tight',
    children: items.map((item) => {
      const checked = item['checked']
      const task = checked === true || checked === false ? { mark: taskMark(prop(item, 'dataTaskState'), checked) } : undefined
      const attrs = task === undefined ? attrsOf(item) : attrsOf(item, { classes: ['task'], keys: ['data-task-state', 'style'] })
      return withAttrs({ type: 'list_item' as const, children: filled(blocks(item.children, ctx)), ...(task === undefined ? {} : { task }) }, attrs)
    }),
  }, attrsOf(node, { classes: ['task-list'], keys: ['type', 'data-delim'] }))
}

function orderedStyle(value: string | undefined): NonNullable<Marker['style']> {
  return value === 'a' || value === 'A' || value === 'i' || value === 'I' ? value : '1'
}

function orderedDelimiter(value: string | undefined): NonNullable<Marker['delimiter']> {
  return value === ')' ? ')' : '.'
}

/** The authored mark, unless a plugin changed `checked` since. */
function taskMark(value: string | undefined, checked: boolean): Task['mark'] {
  if (value === '_' || value === '-' || value === '/' || value === '!' || value === '>' || value === '?') return checked ? 'x' : value
  return checked ? 'x' : ' '
}

function container(node: MdNode, ctx: Context): Block {
  const rest = [...(node.children ?? [])]
  const titleNode = rest[0]?.type === 'carveContainerTitle' ? rest.shift() : undefined
  const labelNode = rest[0]?.type === 'carveContainerLabel' ? rest.shift() : undefined
  const head = {
    ...(titleNode === undefined ? {} : { title: inlines(titleNode.children, ctx) }),
    ...(labelNode === undefined ? {} : { groupLabel: plain(labelNode) }),
  }
  const children = blocks(rest, ctx)
  const kind = String(node['kind'] ?? '')
  if (node.type === 'carveAdmonition') {
    const titleId = titleNode === undefined ? undefined : prop(titleNode, 'id')
    const keys = titleId !== undefined && titleId === prop(node, 'ariaLabelledBy') ? ['aria-labelledby'] : []
    if (titleNode === undefined && prop(node, 'ariaLabel') === ADMONITION_LABELS[kind]) keys.push('aria-label')
    return withAttrs({ type: 'admonition', kind: kind as 'note', ...head, children }, attrsOf(node, { classes: ['admonition', kind], keys }))
  }
  if (node.type === 'carveDirective') {
    return withAttrs({ type: 'directive', kind: kind as 'toc', ...head, children }, attrsOf(node, { classes: [kind] }))
  }
  return withAttrs({ type: 'div', ...head, children }, attrsOf(node))
}

function lineBlock(node: MdNode, ctx: Context): Block {
  const lines: Array<{ type: 'line'; children: Inline[] }> = []
  ;(node.children ?? []).forEach((stanza, i) => {
    if (i > 0) lines.push({ type: 'line', children: [] })
    const parts: MdNode[][] = [[]]
    for (const child of stanza.children ?? []) {
      if (child.type === 'break') parts.push([])
      else parts.at(-1)!.push(child)
    }
    // Two breaks in a row, and one at the end, are hard breaks: an empty line would end the stanza.
    const endsInBreak = parts.length > 1 && parts.at(-1)!.length === 0
    if (endsInBreak) parts.pop()
    parts.forEach((part, at) => {
      const children = inlines(verseSource(part), ctx)
      if (children.length === 0 || (endsInBreak && at === parts.length - 1)) children.push({ type: 'hard_break' })
      lines.push({ type: 'line', children })
    })
  })
  return withAttrs({ type: 'line_block', children: lines }, attrsOf(node, { classes: ['line-block'] }))
}

/**
 * Text of a line with the no-break spaces `toMdast` wrote for its whitespace as spaces again. A run at the end of a
 * line, or at an end of an element, was authored: Carve keeps no spaces there.
 */
function verseSource(nodes: MdNode[], lead = true): MdNode[] {
  return nodes.map((node, at) => {
    if (node.children) return { ...node, children: verseSource(node.children, false) }
    if (node.type !== 'text') return node
    const value = node.value!.replace(/\u00a0+/g, (run, start: number, text: string) => {
      const leads = at === 0 && start === 0
      const ends = at === nodes.length - 1 && start + run.length === text.length
      const written = leads ? lead : !ends && run.length > 1
      return written ? ' '.repeat(run.length) : run
    })
    return { ...node, value }
  })
}

function definitionList(node: MdNode, ctx: Context): Block {
  type Entry = { type: 'definition_term'; children: Inline[]; attrs?: Attrs } | { type: 'definition_description'; children: Block[]; attrs?: Attrs }
  const children = (node.children ?? []).flatMap((child): Entry[] => {
    if (child.type === 'carveDefinitionTerm') {
      const term = inlines(child.children, ctx)
      return [withAttrs({ type: 'definition_term' as const, children: term.length ? term : [placeholder()] }, attrsOf(child))]
    }
    if (child.type === 'carveDefinitionDescription') return [withAttrs({ type: 'definition_description' as const, children: filled(flowOrParagraph(child.children, ctx)) }, attrsOf(child))]
    unmapped(child, ctx)
    return []
  })
  return withAttrs({ type: 'definition_list', children }, attrsOf(node))
}

/** Content `toMdast` flattened to phrasing when it was one paragraph. */
function flowOrParagraph(nodes: MdNode[] | undefined, ctx: Context): Block[] {
  const list = nodes ?? []
  if (list.length && list.every(isPhrasing)) return [includeOf(list) ?? paragraph(inlines(list, ctx), undefined)]
  return blocks(list, ctx)
}

const FLOW_TYPES = new Set([
  'paragraph', 'heading', 'thematicBreak', 'blockquote', 'list', 'table', 'code', 'math', 'definition', 'footnoteDefinition', 'yaml', 'toml', 'carveMetadata',
  'carveSection', 'carveAdmonition', 'carveDirective', 'carveDiv', 'carveLineBlock', 'carveLeafExtension', 'carveDefinitionList', 'carveFigure', 'carveFigureGroup', 'carveTable',
])

function isPhrasing(node: MdNode): boolean {
  if (node.type === 'html') return !/\n/.test(node.value ?? '')
  return !FLOW_TYPES.has(node.type)
}

function caption(node: MdNode, ctx: Context): CaptionNode {
  return { type: 'caption', children: flowOrParagraph(node.children, ctx) }
}

/** A figure holds one captioned block, or one table panel of a figure group. */
function figure(node: MdNode, ctx: Context, panel = false): Block[] {
  const content = [...(node.children ?? [])]
  const captionNode = content[content.length - 1]?.type === 'carveFigureCaption' ? content.pop() : undefined
  const attrs = attrsOf(node, { classes: panel ? ['carve-figure-panel'] : [] })
  const [only] = content
  if (content.length !== 1 || only === undefined) {
    unmapped(node, ctx)
    return blocks(content, ctx)
  }
  const cap = captionNode === undefined ? undefined : caption(captionNode, ctx)
  if (only.type === 'code') return [codeBlock(only, cap, attrs)]
  const [inner] = block(only, ctx)
  if (inner === undefined) return []
  if (!('caption' in inner) && !['paragraph', 'block_quote', 'table', 'code_block'].includes(inner.type)) {
    unmapped(node, ctx)
    return [inner]
  }
  if (cap !== undefined && inner.type === 'paragraph' && inner.role === undefined) {
    // Carve captions no plain paragraph, such as the source of an image without a definition.
    unmapped(node, ctx)
    return [withAttrs({ ...inner }, attrs ?? inner.attrs), ...cap.children]
  }
  const out = { ...inner, ...(cap === undefined ? {} : { caption: cap }) } as Block & { attrs?: Attrs }
  if (attrs !== undefined) out.attrs = attrs
  // The panel of a figure group is generated; an id on its table is the table's own.
  else if (!panel) delete out.attrs
  return [out]
}

function figureGroup(node: MdNode, ctx: Context): Block {
  const content = [...(node.children ?? [])]
  const captionNode = content[content.length - 1]?.type === 'carveFigureCaption' ? content.pop() : undefined
  const children = content.flatMap((child) => (child.type === 'carveFigure' ? figure(child, ctx, hasClass(child, 'carve-figure-panel')) : block(child, ctx)))
  return withAttrs({
    type: 'figure_group',
    children,
    ...(captionNode === undefined ? {} : { caption: caption(captionNode, ctx) }),
  }, attrsOf(node, { classes: ['carve-figure-group'] }))
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

type Align = 'left' | 'right' | 'center'
type Valign = 'top' | 'middle' | 'bottom' | 'baseline'

/** Splits the alignment declarations `toMdast` derives off a cell's style. */
function cellAlignment(node: MdNode): { align?: Align; valign?: Valign; style?: string } {
  const style = prop(node, 'style')
  if (style === undefined) return {}
  let align: Align | undefined
  let valign: Valign | undefined
  const rest = style.replace(/(^|\s)text-align: (left|right|center);/, (_m, _s, value: Align) => {
    align = value
    return ''
  }).replace(/(^|\s)vertical-align: (top|middle|bottom|baseline);/, (_m, _s, value: Valign) => {
    valign = value
    return ''
  }).trim()
  return { ...(align ? { align } : {}), ...(valign ? { valign } : {}), ...(rest ? { style: rest } : {}) }
}

function cellNode(node: MdNode, header: boolean, ctx: Context, columnAlign?: Align | null): TableCellNode {
  const { align, valign, style } = cellAlignment(node)
  let ownAttrs = attrsOf(node, { keys: ['style', 'scope', 'rowspan', 'colspan', 'headers'] })
  if (style !== undefined) ownAttrs = { ...ownAttrs, keyValues: [...(ownAttrs?.keyValues ?? []), ['style', style]] }
  const scope = prop(node, 'scope')
  const defaultScope = header ? 'col' : 'row'
  const rowspan = Number(prop(node, 'rowSpan') ?? 1)
  const colspan = Number(prop(node, 'colSpan') ?? 1)
  const headers = prop(node, 'headers')
  const children = node.children ?? []
  const ownAlign = align === node.data?.carveColumnAlign ? undefined : align
  const cellAlign = ownAlign ?? columnAlign ?? undefined
  return withAttrs({
    type: 'table_cell',
    header: (node.data?.hName === 'th' && !node.data.carveRowHead) || (node.data?.hName === undefined && header),
    children: children.length && children.every(isPhrasing)
      ? [{ type: 'cell_paragraph', children: inlines(children, ctx) }]
      : children.length === 0 ? [{ type: 'cell_paragraph', children: [] }] : blocks(children, ctx),
    ...(cellAlign ? { align: cellAlign } : {}),
    ...(valign ? { valign } : {}),
    ...(scope !== undefined && scope !== defaultScope ? { scope: scope as 'row' } : {}),
    ...(rowspan > 1 ? { rowspan } : {}),
    ...(colspan > 1 ? { colspan } : {}),
    ...(headers ? { headerIds: headers.split(' ') } : {}),
  }, ownAttrs)
}

function gfmTable(node: MdNode, ctx: Context): Block {
  const rows = node.children ?? []
  const align = (Array.isArray(node['align']) ? node['align'] : []) as Array<Align | null>
  const width = Math.max(align.length, ...rows.map((row) => row.children?.length ?? 0))
  const tableRows = rows.map((row, r): TableRowNode => withAttrs({
    type: 'table_row',
    children: (row.children ?? []).map((cell, c) => cellNode(cell, r === 0, ctx, r === 0 ? align[c] : undefined)),
  }, attrsOf(row)))
  const [head, ...body] = tableRows
  const table: TableNode = {
    type: 'table',
    columns: Array.from({ length: width }, () => ({ type: 'table_column' as const })),
    children: [
      { type: 'table_head', children: head ? [head] : [] },
      ...(body.length ? [{ type: 'table_body' as const, children: body }] : []),
    ],
  }
  return withAttrs(table, attrsOf(node))
}

/** Rows with the span continuation cells `toMdast` leaves out put back, so every row has one cell per column. */
function withContinuations(rows: TableCellNode[][]): TableCellNode[][] {
  const covered: Array<Array<TableCellNode | undefined>> = []
  return rows.map((cells, r) => {
    const out: TableCellNode[] = []
    const taken = covered[r] ?? []
    let column = 0
    const fill = () => {
      while (taken[column]) {
        out.push({ type: 'table_cell', header: taken[column]!.header, span: 'rowspan', children: [] })
        column++
      }
    }
    for (const cell of cells) {
      fill()
      out.push(cell)
      const colspan = cell.colspan ?? 1
      const rowspan = cell.rowspan ?? 1
      for (let dr = 1; dr < rowspan; dr++) {
        const next = (covered[r + dr] ??= [])
        for (let dc = 0; dc < colspan; dc++) next[column + dc] = cell
      }
      for (let dc = 1; dc < colspan; dc++) out.push({ type: 'table_cell', header: cell.header, span: 'colspan', children: [] })
      column += colspan
    }
    fill()
    return out
  })
}

function carveTable(node: MdNode, ctx: Context): Block {
  let cap: CaptionNode | undefined
  let widths: Array<number | undefined> = []
  const groups: Array<{ type: 'table_head' | 'table_body' | 'table_foot'; attrs?: Attrs; rowHeadColumns?: number; rows: Array<{ attrs?: Attrs; cells: TableCellNode[] }> }> = []
  for (const child of node.children ?? []) {
    if (child.type === 'carveTableCaption') cap = caption(child, ctx)
    else if (child.type === 'carveElement' && child.data?.hName === 'colgroup') {
      widths = (child.children ?? []).map((col) => {
        const match = /width: ([\d.]+)%;/.exec(prop(col, 'style') ?? '')
        return match ? Number(match[1]) / 100 : undefined
      })
    } else if (child.type === 'carveTableSection') {
      const hName = child.data?.hName
      const type = hName === 'thead' ? 'table_head' : hName === 'tfoot' ? 'table_foot' : 'table_body'
      groups.push({
        type,
        attrs: attrsOf(child),
        ...(typeof child['rowHeadColumns'] === 'number' ? { rowHeadColumns: child['rowHeadColumns'] } : {}),
        rows: (child.children ?? []).map((row) => ({ attrs: attrsOf(row), cells: (row.children ?? []).map((cell) => cellNode(cell, type === 'table_head', ctx)) })),
      })
    } else {
      unmapped(child, ctx)
    }
  }
  const placed = withContinuations(groups.flatMap((group) => group.rows.map((row) => row.cells)))
  const width = Math.max(widths.length, ...placed.map((row) => row.length))
  let offset = 0
  const children = groups.map((group) => {
    const rows = group.rows.map((row, i): TableRowNode => withAttrs({ type: 'table_row', children: placed[offset + i]! }, row.attrs))
    offset += rows.length
    return withAttrs({ type: group.type, children: rows, ...(group.rowHeadColumns === undefined ? {} : { rowHeadColumns: group.rowHeadColumns }) }, group.attrs)
  }) as TableNode['children']
  const table: TableNode = {
    type: 'table',
    columns: Array.from({ length: width }, (_, c) => ({ type: 'table_column' as const, ...(widths[c] === undefined ? {} : { width: widths[c]! }) })),
    children,
    ...(cap === undefined ? {} : { caption: cap }),
  }
  return withAttrs(table, attrsOf(node))
}

// ---------------------------------------------------------------------------
// Inlines
// ---------------------------------------------------------------------------

function inlines(nodes: readonly MdNode[] | undefined, ctx: Context): Inline[] {
  const list = nodes ?? []
  const out: Inline[] = []
  for (let i = 0; i < list.length; i++) {
    const node = list[i]!
    const next = list[i + 1]
    // An equation number follows its math after a space; carve-js numbers the equation itself.
    if (node.type === 'text' && node.value === ' ' && next?.type === 'carveElement' && hasClass(next, 'equation-number')) continue
    if (node.type === 'carveElement' && hasClass(node, 'equation-number')) continue
    out.push(...inline(node, ctx))
  }
  return out
}

function text(value: string): Inline[] {
  const out: Inline[] = []
  value.split('\n').forEach((part, i) => {
    if (i > 0) out.push({ type: 'soft_break' })
    if (part !== '') out.push({ type: 'text', value: part })
  })
  return out
}

function plain(node: MdNode): string {
  if (typeof node.value === 'string') return node.value
  return (node.children ?? []).map(plain).join('')
}

const WRAPPERS: Record<string, 'underline' | 'superscript' | 'subscript' | 'highlight' | 'insert' | 'delete'> = {
  carveUnderline: 'underline',
  carveSuperscript: 'superscript',
  carveSubscript: 'subscript',
  carveHighlight: 'highlight',
  carveInsert: 'insert',
  carveDelete: 'delete',
}

function inline(node: MdNode, ctx: Context): Inline[] {
  const children = () => inlines(node.children, ctx)
  const title = typeof node['title'] === 'string' ? { tooltip: node['title'] } : {}
  // An empty pair of marks writes nothing.
  const wrapped = (type: 'emphasis' | 'strong' | 'strike' | (typeof WRAPPERS)[string], attrs: Attrs | undefined): Inline => {
    const content = children()
    return withAttrs({ type, children: content.length ? content : [placeholder()] }, attrs)
  }
  switch (node.type) {
    case 'text':
      return text(node.value ?? '')
    case 'emphasis':
    case 'strong':
      return [wrapped(node.type, attrsOf(node))]
    case 'delete':
      return [wrapped('strike', attrsOf(node))]
    case 'inlineCode':
      return [withAttrs({ type: 'code', value: node.value ?? '' }, attrsOf(node))]
    case 'break':
      return [{ type: 'hard_break' }]
    case 'link':
      return [withAttrs({ type: 'link', href: String(node['url'] ?? ''), ...title, children: children() }, attrsOf(node))]
    case 'image':
      return [withAttrs({ type: 'image', src: String(node['url'] ?? ''), alt: String(node['alt'] ?? ''), ...title }, attrsOf(node))]
    case 'linkReference':
      return [withAttrs({ type: 'link', key: String(node['identifier']), namespace: 'link', refForm: referenceForm(node, node.children?.every((child) => child.type === 'text') ? plain(node) : undefined), children: children() }, attrsOf(node))]
    case 'imageReference':
      return [withAttrs({ type: 'image', key: String(node['identifier']), namespace: 'link', refForm: referenceForm(node, String(node['alt'] ?? '')), alt: String(node['alt'] ?? '') }, attrsOf(node))]
    case 'footnoteReference': {
      const identifier = String(node['identifier'])
      const note = ctx.inlineNotes.get(identifier)
      if (note === undefined) return [withAttrs({ type: 'footnote_ref', key: footnoteKey(node), namespace: 'footnote' }, attrsOf(node))]
      const [paragraph] = note
      return [withAttrs({ type: 'inline_footnote', children: paragraph?.type === 'paragraph' ? inlines(paragraph.children, ctx) : [] }, attrsOf(node))]
    }
    case 'inlineMath':
      return [withAttrs({ type: 'math', display: hasClass(node, 'display'), value: node.value ?? '' }, attrsOf(node, { classes: ['math', 'inline', 'display'], keys: ['role'] }))]
    case 'html':
      return [{ type: 'raw_inline', format: 'html', value: node.value ?? '' }]
    case 'carveCriticComment':
      return [withAttrs({ type: 'critic_comment', value: plain(node) }, attrsOf(node, { classes: ['critic-comment'], revisionKeys: ['author', 'datetime'] }))]
    case 'carveSpan':
      return [semanticSpan(node, ctx)]
    case 'carveSmallCaps':
      return [withAttrs({ type: 'small_caps', children: children() }, attrsOf(node, { classes: ['smallcaps'] }))]
    case 'carveRuby':
      return [ruby(node, ctx)]
    case 'carveMention':
      return [withAttrs({ type: 'mention', target: plain(node).replace(/^@/, ''), kind: 'user' }, attrsOf(node, { classes: ['mention'] }))]
    case 'carveTag':
      return [withAttrs({ type: 'tag', name: plain(node).replace(/^#/, '') }, attrsOf(node, { classes: ['tag'] }))]
    case 'carveExtension': {
      const name = String(node['name'] ?? '')
      return [withAttrs({ type: 'inline_extension', name, children: children() }, attrsOf(node, { classes: [`ext-${name}`] }))]
    }
    case 'carveAbbreviation': {
      const key = plain(node)
      const expansion = prop(node, 'title') ?? ''
      if (!ctx.abbreviations.has(key)) ctx.abbreviations.set(key, expansion)
      return [{ type: 'abbreviation', key, namespace: 'abbr', expansion }]
    }
    default: {
      const wrapper = WRAPPERS[node.type]
      const revisionKeys = wrapper === 'insert' || wrapper === 'delete' ? ['author'] : []
      if (wrapper) return [wrapped(wrapper, attrsOf(node, { revisionKeys }))]
      unmapped(node, ctx)
      return node.children ? children() : []
    }
  }
}

function footnoteKey(node: MdNode): string {
  return node.data?.carveFootnoteKey ?? String(node['identifier'])
}

/** A Carve key is case-sensitive, so a collapsed or shortcut reference needs a label that is the key. */
function referenceForm(node: MdNode, label: string | undefined): 'full' | 'collapsed' | 'shortcut' {
  const form = node['referenceType']
  return (form === 'collapsed' || form === 'shortcut') && label === node['identifier'] ? form : 'full'
}

function semanticRank(node: MdNode | undefined): number {
  return node?.type === 'carveSpan' ? SEMANTIC_SPAN_ORDER.indexOf(node.data?.hName ?? 'span') : -1
}

/** The attribute that holds the value of a semantic element, as `title` does on `abbr`. */
function valueAttribute(node: MdNode): string | undefined {
  return SEMANTIC_VALUE_ATTRIBUTE[node.data?.hName ?? '']
}

/** The element `outer` holds alone, if one span writes both: a lower key with nothing but its value. */
function foldedInto(outer: MdNode): MdNode | undefined {
  const [only, ...more] = outer.children ?? []
  if (more.length || only === undefined || semanticRank(only) === -1 || semanticRank(only) >= semanticRank(outer)) return undefined
  const mapsTo = valueAttribute(only)
  return attrsOf(only, { keys: mapsTo === undefined ? [] : [mapsTo] }) === undefined ? only : undefined
}

/** `abbr`, `time` and `kbd` spans nest one element per key; they fold back into one span. */
function semanticSpan(node: MdNode, ctx: Context): Inline {
  const keys: Array<[string, string]> = []
  let content = node
  for (let current = semanticRank(node) === -1 ? undefined : node; current !== undefined; current = foldedInto(current)) {
    const mapsTo = valueAttribute(current)
    keys.unshift([current.data!.hName!, mapsTo === undefined ? '' : (prop(current, find(html, mapsTo).property) ?? '')])
    content = current
  }
  const ownValue = valueAttribute(node)
  const riding = attrsOf(node, { keys: ownValue === undefined ? [] : [ownValue] })
  // A lower-case semantic key would change the element; its source had another case.
  const plainKeys = (riding?.keyValues ?? []).map(([key, value]): [string, string] => [SEMANTIC_SPAN_ORDER.includes(key) ? key.toUpperCase() : key, value])
  const keyValues = [...keys, ...plainKeys]
  return withAttrs({ type: 'span' as const, children: inlines(content.children, ctx) }, keyValues.length ? { ...riding, keyValues } : riding)
}

function ruby(node: MdNode, ctx: Context): Inline {
  const pairs: Array<{ type: 'ruby_pair'; base: Inline[]; annotation: Inline[] }> = []
  let base: MdNode[] = []
  for (const child of node.children ?? []) {
    if (child.type === 'carveElement' && child.data?.hName === 'rp') continue
    if (child.type === 'carveRubyText') {
      pairs.push({ type: 'ruby_pair', base: inlines(base, ctx), annotation: inlines(child.children, ctx) })
      base = []
    } else {
      base.push(child)
    }
  }
  return withAttrs({ type: 'ruby', pairs }, attrsOf(node))
}
