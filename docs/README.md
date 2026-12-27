# unified-carve API and behavior

`carveParse` converts Carve source to mdast, so a Carve document can pass through remark and rehype plugins. `carveStringify` writes mdast back as Carve. Parsing uses the Carve 0.2 engine, [`@markup-carve/carve`](https://github.com/markup-carve/carve-js). The plugin converts the engine's resolved tree (AST contract 3.0) to mdast without rendering HTML first.

The `main` branch targets Carve 0.2. `package.json` pins an exact npm release of the engine. This package is not published to npm yet.

## Parsing

`allowDangerousHtml` only matters for Carve raw HTML (`` `<b>x</b>`{=html} ``
and `` ```=html `` blocks) under the `rawHtml` option below. Without it
remark-rehype drops those nodes.

To get the tree without a processor, use `carveToMdast(source, options)`, or
`toMdast(document, options)` for a tree you already parsed with carve-js
(`parse(source)`, which resolves references and expands includes when given an
`includes` resolver).

## Options

- `sections` (default `true`): wrap each top-level heading and the content it
  opens in a `carveSection` node rendering `<section>`, with the heading id on
  the section, as carve-js does. With `false` the tree stays flat and the id
  stays on the heading, which matches carve-js with `sections: false`.
- `rawHtml` (default `false`): pass raw HTML through as mdast `html` nodes, as
  carve-js does with `rawHtml: true`. Off, raw HTML inlines become escaped text
  and raw HTML blocks become `html` code blocks, which is carve-js's default.
- `urlPolicy` (default: carve-js's deny list): the carve-js URL policy,
  `{ deny: [...] }` or `{ allow: [...] }`. A denied link or image destination
  is written as the empty string.
- `includes` (`carveToMdast` and the plugin): the carve-js `includes` option,
  a resolver or an `IncludeConfig` (`{ resolver, file, depth, bytes }`),
  passed to the parse so include directives expand. Included nodes keep the
  lines and columns of their own file and carry no offsets. An include that is
  not expanded stays as a paragraph with its directive, and the plugin turns
  what the engine reports about includes (`include-not-found`, `include-cycle`,
  `include-no-resolver` and so on) into file messages. `toMdast` reads a
  tree that is already parsed and ignores it.
- `source` (`toMdast` only): the source the tree was parsed from. Carve
  positions count UTF-8 bytes; with the source, mdast offsets are string
  offsets. `carveToMdast` and the plugin pass it themselves.

## Node mapping

Carve constructs with an mdast equivalent become that node. Attributes travel
in `data.hProperties`. Everything else becomes a `carve*` node with
`data.hName` and `data.hProperties`, so remark-rehype renders the element
carve-js renders. Source positions are kept wherever the Carve AST has them.
A column counts UTF-16 code units, as the offset does; in an included file it
counts code points.

What neither mdast nor hast can hold stays in `data` for `fromMdast`:
`carveAttrs` (the attributes of a metadata block, and authored names such as
`className` that hast would write as another attribute, which are not
rendered), `carveGroupLabel` (the `[label]` of a code fence) and `carveOwnTitle`
(a code block whose `title` attribute was authored beside the fence title). On
table cells, `carveColumnAlign` is the alignment taken from the column, which
the writer reads from `table.align`, and `carveRowHead` marks a header cell of
`body-header-cols`.

| Carve node                                           | mdast node                                                                       |
| ---------------------------------------------------- | -------------------------------------------------------------------------------- |
| `heading`                                            | `heading`                                                                        |
| `paragraph`                                          | `paragraph` (a paragraph holding only an image becomes the `image`)              |
| `emphasis` (`/x/`), `strong` (`*x*`)                 | `emphasis`, `strong`                                                             |
| `strike` (`{~x~}`)                                   | `delete` with `hName: 's'`                                                       |
| `code` (inline)                                      | `inlineCode`                                                                     |
| `code_block`                                         | `code` (`lang` from `syntax`, the title text in `meta`)                          |
| `list`, `list_item`                                  | `list`, `listItem` (`checked` for task items, `spread` from `spacing`)           |
| `block_quote`                                        | `blockquote`                                                                     |
| `link`, `autolink`, resolved `xref`                  | `link`                                                                           |
| `image`                                              | `image`                                                                          |
| `table` with one header row and no spans or caption  | `table`, `tableRow`, `tableCell` (`align` per column)                            |
| other `table`                                        | `carveTable`, `carveTableCaption`, `carveTableSection`, `carveTableRow`, `carveTableCell` |
| `footnote_ref`, `inline_footnote`, `footnote`        | `footnoteReference`, `footnoteDefinition` (`data.carveInlineNote` on the definition of an inline note, `data.carveFootnoteKey` where the identifier is not the Carve key) |
| `thematic_break`                                     | `thematicBreak`                                                                  |
| `hard_break`                                         | `break`                                                                          |
| `raw_inline`, `raw_block` for `html` with `rawHtml`  | `html`                                                                           |
| `link_reference_definition`                          | `definition`                                                                     |
| `frontmatter` (`yaml`, `toml`)                       | `yaml`, `toml`                                                                   |
| other `frontmatter`                                  | `carveMetadata` (`format`, `source`), which renders nothing                      |
| `text`, `smart_punctuation`, `non_breaking_space`, `soft_break`, `caption_number`, `citation_group` | `text` |
| `math`                                               | `inlineMath`, rendered as carve-js's `span.math`                                 |
| `underline`, `superscript`, `subscript`, `highlight` | `carveUnderline`, `carveSuperscript`, `carveSubscript`, `carveHighlight`         |
| `insert`, `delete`, `critic_comment`                 | `carveInsert`, `carveDelete`, `carveCriticComment`                               |
| `span` (incl. `kbd`, `abbr`, `time`), `literal_inline` and `symbol` with attributes | `carveSpan`                                       |
| `abbreviation`                                       | `carveAbbreviation`                                                              |
| `small_caps`, `ruby`                                 | `carveSmallCaps`, `carveRuby` / `carveRubyText`                                  |
| `mention`, `tag`, `inline_extension`                 | `carveMention`, `carveTag`, `carveExtension` (`name`)                            |
| `leaf_extension`                                     | `carveLeafExtension` (`name`), a `div.ext-NAME`                                  |
| `admonition`, `directive`                            | `carveAdmonition`, `carveDirective` (`kind`), with `carveContainerTitle` and `carveContainerLabel` |
| `div`, `line_block`, `section`                       | `carveDiv`, `carveLineBlock`, `carveSection`                                     |
| `definition_list`                                    | `carveDefinitionList`, `carveDefinitionTerm`, `carveDefinitionDescription`       |
| a block with a `caption`, `figure_group`             | `carveFigure`, `carveFigureGroup`, `carveFigureCaption`                          |
| expanded `include`                                   | the included blocks                                                              |
| other `include`                                      | `paragraph` holding the directive as `text` (`data.carveInclude` keeps the node) |
| `block_extension`                                    | its fallback blocks                                                              |
| `snippet_use`                                        | the expanded definition, as carve-js renders it                                  |
| `comment`, `abbreviation_def`, `citation_definition`, `snippet_definition`, non-HTML raw | dropped (carve-js renders nothing for them) |

`carveElement` nodes hold internal structure (`<rp>`, `<colgroup>`, an
equation number). TypeScript types for the custom nodes are exported and added
to mdast's content maps.

## Writing Carve

`carveStringify` is the compiler side: mdast to the Carve tree, then
carve-js's `write`. It inverts every mapping of the table above, so the
`carve*` nodes of `carveParse` come back as the constructs they came from, and
it reads plain remark mdast (`linkReference` with `definition`, `html`,
`math`, `inlineMath`, `yaml`, `toml`) too.

```js
import { unified } from 'unified'
import { carveParse, carveStringify } from '@markup-carve/unified-carve'

const file = await unified()
  .use(carveParse)
  .use(carveStringify)
  .process('= Hello\n\n/Hello/, *Carve*.\n')

console.log(String(file))
// = Hello
//
// /Hello/, *Carve*.
```

Without a processor, `mdastToCarve(root, options)` returns the source and
`mdastToCarveWithDiagnostics(root, options)` returns `{ source, diagnostics }`.
`fromMdast(root)` returns the Carve tree itself, and
`fromMdastWithDiagnostics(root)` returns `{ document, diagnostics }`. The one
option is `alignTables`, which pads table columns as carve-js `write` does.

A node with no Carve counterpart (a remark directive, for example) is left out
and reported as an `mdast-unmapped` warning, followed by any loss the writer
reports. `carveStringify` turns each entry into a message on the file, placed
at the mdast node when it has a position.

The round trip `carveParse` then `carveStringify` renders the same HTML as the
input for the feature demo and every test case, with and without sections. The
source is not kept byte for byte: the writer's canonical spelling replaces the
author's, ids a heading generates anyway are not written, comments are gone
(`{%%}` stands in an item or term that held nothing else), caption numbers come
back as the numbers they rendered, and cross-references come back as links. A
note mark inside link text comes back after the link, where it renders.

## Differences from carve-js HTML

The tests render real documents both ways and compare the HTML, ignoring
attribute order and whitespace between blocks. These are the known differences:

- **Footnotes** use remark-rehype's GFM footnote markup
  (`section.footnotes`, `user-content-` ids) instead of carve-js endnotes. The
  notes, their order and their content are the same. An id or class on a
  footnote reference lands on the `<sup>`, and the backlink keeps its
  generated target.
- **Task checkboxes** have no `aria-label`. remark-rehype builds the checkbox
  from `listItem.checked`, and node data cannot reach it.
- **Code block attributes**, including the title, land on `<code>` instead of
  `<pre>`, because remark-rehype applies a `code` node's data to the inner
  element.
- **URLs** are percent-encoded by remark-rehype (`a\b` becomes `a%5Cb`).
- **A tight list item with a second block** loses that block's `<p>`:
  remark-rehype unwraps every paragraph of a tight item, carve-js only the
  first. A first paragraph with attributes (`- {#p}` above its text) loses them
  with its `<p>`; `carveStringify` keeps them.
- **The `::: footnotes` placement directive** renders as a plain directive;
  the notes stay at the end.

carve-js extensions (`mermaid`, `codeGroup`, `tabs` and the rest, which are
provisional in 0.2) are not run. Their constructs reach mdast as carve-js
parses them without the extension, which is also how carve-js renders them by
default. A `block_extension` node from a tree parsed with extensions maps to its
fallback blocks.

## Not included

There is no rehype plugin: the HTML side is plain remark-rehype.

## Development

```sh
npm ci
npm run build
npm test
npm run typecheck
```

`npm test` runs `src/*.test.ts` through tsx. The packaging test reads `dist`,
so build first. The demo fixture in `test/fixtures/demo.crv` is a copy of the
Carve feature demo.

