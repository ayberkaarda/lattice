/** Geometry uses world units; x/y identify the top-left corner. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface LayoutNode<Style = Readonly<Record<string, unknown>>> {
  readonly id: string;
  readonly parentId: string | null;
  /** Visible children only, in sibling order; omit collapsed descendants from the tree. */
  readonly children: readonly string[];
  readonly text: string;
  readonly style: Style;
}

export interface LayoutTree<Style = Readonly<Record<string, unknown>>> {
  readonly rootId: string | null;
  readonly nodes: ReadonlyMap<string, LayoutNode<Style>>;
}

export interface TextMeasurement {
  readonly width: number;
  readonly height: number;
  readonly lines: readonly string[];
}

/** The measurer supplies the complete node box, including any desired padding. */
export type TextMeasurer<Style = Readonly<Record<string, unknown>>> = (
  text: string,
  style: Style,
) => TextMeasurement;

export interface LayoutOptions {
  readonly siblingGap?: number;
  readonly levelGap?: number;
}

export type LayoutResult = Map<string, Rect>;
