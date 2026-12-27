import type { Data, Literal, Parent, PhrasingContent, RootContent } from 'mdast'

/** Flow-level nodes for Carve constructs mdast has no node for. */
export type CarveBlockType =
  | 'carveSection' | 'carveAdmonition' | 'carveDirective' | 'carveDiv' | 'carveLineBlock' | 'carveLeafExtension'
  | 'carveContainerTitle' | 'carveContainerLabel'
  | 'carveDefinitionList' | 'carveDefinitionTerm' | 'carveDefinitionDescription'
  | 'carveFigure' | 'carveFigureGroup' | 'carveFigureCaption'
  | 'carveTable' | 'carveTableCaption' | 'carveTableSection' | 'carveTableRow' | 'carveTableCell'

/** Phrasing nodes for Carve constructs mdast has no node for. */
export type CarveInlineType =
  | 'carveUnderline' | 'carveSuperscript' | 'carveSubscript' | 'carveHighlight'
  | 'carveInsert' | 'carveDelete' | 'carveCriticComment' | 'carveSpan' | 'carveSmallCaps'
  | 'carveRuby' | 'carveRubyText' | 'carveMention' | 'carveTag' | 'carveExtension' | 'carveAbbreviation'

/** Every custom node carries `data.hName` and `data.hProperties` for remark-rehype. */
export interface CarveBlockNode extends Parent {
  type: CarveBlockType
  children: RootContent[]
  data?: Data
  /** The admonition or directive kind, on `carveAdmonition` and `carveDirective`. */
  kind?: string
  /** The extension name, on `carveLeafExtension`. */
  name?: string
  /** The number of leading columns whose cells head their row, on `carveTableSection`. */
  rowHeadColumns?: number
}

export interface CarveInlineNode extends Parent {
  type: CarveInlineType
  children: PhrasingContent[]
  data?: Data
  /** The extension name, on `carveExtension`. */
  name?: string
}

/** Internal structure inside a custom node (`<rp>`, `<colgroup>`, `<col>`, an equation number). */
export interface CarveElementNode extends Parent {
  type: 'carveElement'
  children: RootContent[]
  data?: Data
}

/** A metadata block in a format mdast has no node for, such as JSON; it renders nothing. */
export interface CarveMetadataNode extends Literal {
  type: 'carveMetadata'
  /** The format name of the block. */
  format: string
  /** The content of the block; `value` stays empty so that remark-rehype writes nothing. */
  source: string
  data?: Data
}

declare module 'mdast' {
  interface RootContentMap {
    carveMetadata: CarveMetadataNode
    carveBlock: CarveBlockNode
    carveInline: CarveInlineNode
    carveElement: CarveElementNode
  }
  interface PhrasingContentMap {
    carveInline: CarveInlineNode
  }
}
