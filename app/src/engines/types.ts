import type { Anchor } from '../types'
import type { Annotation, TocNode } from '../types'
import type { ReadingSettings } from '../settings'

export interface RelocateInfo {
  anchor: Anchor
  percent: number
  chapter: string
  pageIndex?: number
  pageLabel?: string
}

export interface SelectionInfo {
  text: string
  anchor: Anchor
  rect: { x: number; y: number; width: number; height: number }
}

export interface EngineOpenOpts {
  container: HTMLElement
  url: string
  startPosition: Anchor | null
  annotations: Annotation[]
  /** 打开过程中的阶段提示（「下载 PDF 3.2 / 12 MB」这种），界面用来区分「慢」和「卡死」 */
  onStage?: (text: string) => void
}

export interface Engine {
  toc: TocNode[]
  open(opts: EngineOpenOpts): Promise<void>
  goTo(anchor: Anchor): Promise<void>
  goToToc(node: TocNode): Promise<void>
  goToFraction(f: number): Promise<void>
  search?(query: string, cap?: number): Promise<{ excerpt: string; anchor: Anchor }[]>
  deselect(): void
  next(): void
  prev(): void
  onRelocate(cb: (r: RelocateInfo) => void): void
  onSelect(cb: (s: SelectionInfo | null) => void): void
  onAnnotationClick(cb: (a: Annotation, rect: DOMRect) => void): void
  /** 正文空白处「轻点」回调（无选区、非链接）：手机端用来呼出/收起工具栏 */
  /** 正文轻点。带坐标、内容宽度、以及「是不是点中链接」 */
  onTap?(cb: (x: number, width: number, isLink: boolean) => void): void
  onError(cb: (msg: string) => void): void
  addHighlight(a: Annotation): void
  removeHighlight(a: Annotation): void
  applySettings(s: ReadingSettings): void
  destroy(): void
  /** 外层（正文热区之上）收到的滚轮交给引擎统一判定 */
  wheel?(e: WheelEvent): void
  /** 滚动连续模式：按像素滚动正文；不存在则该引擎不支持连续滚动 */
  scrollByPx?(px: number): void
}
