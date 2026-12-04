// 墨水屏 / 触屏 / 手写笔适配的设备探测与笔迹数据模型。
// 设计契约要点：
// - 墨水屏：(update: slow) 或 (monochrome)，禁动画/阴影/半透明，纯黑白
// - 手写：pointerType==='pen' 优先，touch 默认忽略（防掌触）；压感映射线宽 0.4x–1.6x
// - 笔迹坐标存归一化 (0..1)，不存绝对像素，改字号/换设备后仍可按页还原

/** 粗指针（触屏）设备 */
export const isCoarsePointer = () =>
  typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches

/** 墨水屏 / 慢刷新单色屏 */
export const isEinkDisplay = () =>
  typeof window !== 'undefined' &&
  (window.matchMedia('(update: slow)').matches || window.matchMedia('(monochrome)').matches)

/** 一次性探测：首支手写笔落下后置为 true（电磁笔/Apple Pencil 报 pointerType 'pen'） */
let penSeen = false
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', e => {
    if (e.pointerType === 'pen') penSeen = true
  }, { passive: true, capture: true })
}
export const hasPen = () => penSeen

export interface InkPoint {
  x: number  // 0..1 相对页宽
  y: number  // 0..1 相对页高
  p: number  // 压感 0..1（不支持时 0.5）
}

export interface InkStroke {
  tool: 'pen' | 'eraser'
  color: string
  width: number        // 基准线宽 px（dpr=1 下）
  pts: InkPoint[]
}

export interface InkPage {
  version: 1
  pageKey: string
  chapter?: string
  percent?: number
  updatedAt: string
  strokes: InkStroke[]
}

/** 压感 → 线宽倍率（契约：0.4x–1.6x；无压感设备 pressure 恒 0.5 → 1x） */
export const pressureScale = (p: number) => 0.4 + 1.2 * Math.min(1, Math.max(0, p))

/** 把指针事件坐标归一化到画布 0..1 空间 */
export function normPoint(e: PointerEvent, rect: DOMRect): InkPoint {
  return {
    x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    p: e.pressure > 0 ? e.pressure : 0.5,
  }
}

/** 页锚点 → 稳定 pageKey（PDF=页码；CFI=短哈希，避免文件名超长） */
export function pageKeyOf(anchor: { type: string; value: unknown } | null, chapter: string, percent: number): string {
  if (!anchor) return `misc:${chapter}@${percent}`
  if (anchor.type === 'pdf') {
    const v = anchor.value as { page?: number }
    return `pdf:p${v?.page ?? '?'}`
  }
  return 'cfi:' + shortHash(JSON.stringify(anchor.value))
}

export function shortHash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0
  return h.toString(36)
}
