import { useEffect, useRef } from 'react'
import { Transformer } from 'markmap-lib'
import { Markmap } from 'markmap-view'

const transformer = new Transformer()

/** 把 Markdown 文本渲染成交互式思维导图（可缩放/折叠）。
 *  必须等 SVG 完成布局（拿到非零尺寸）后再创建，否则 fit 会把整棵树缩成一点。 */
export default function MindmapView({ text, height = 360 }: { text: string; height?: number }) {
  const svgRef = useRef<SVGSVGElement | null>(null)
  const mmRef = useRef<Markmap | null>(null)

  useEffect(() => {
    if (!svgRef.current) return
    try {
      const { root } = transformer.transform(text || '# （空）')
      // 深层默认折叠：root(虚)→书名→章节→条目，折叠到"条目"层（depth≥3），章节保持可见
      const foldDeep = (node: any, depth: number) => {
        if (depth >= 3) node.payload = { ...node.payload, fold: true }
        node.children?.forEach((ch: any) => foldDeep(ch, depth + 1))
      }
      foldDeep(root, 0)
      if (!mmRef.current) {
        mmRef.current = Markmap.create(svgRef.current, {
          autoFit: true,
          duration: 300,
          spacingVertical: 6,
          paddingX: 12,
          initialExpandLevel: 3,   // 深层书默认折叠到条目层，点击可展开
        }, root)
      } else {
        mmRef.current.setData(root)
      }
      // fit 依赖布局尺寸，延后一拍；不使用 rAF（后台页签会被冻结）
      setTimeout(() => { try { mmRef.current?.fit() } catch { /* ignore */ } }, 60)
    } catch (e) {
      ;(window as any).__mmErr = String((e as Error)?.stack || e).slice(0, 500)
    }
  }, [text])

  useEffect(() => {
    return () => { try { mmRef.current?.destroy() } catch { /* ignore */ } }
  }, [])

  return (
    <svg ref={svgRef} className="mindmap-svg" style={{ width: '100%', height }} />
  )
}
