import { useState } from 'react'

/**
 * 滑杆设置行。
 *
 * 桌面上拖动即时生效（重排便宜、反馈直接）；
 * 墨水屏上拖动只改本地草稿，抬手 / 松键才提交一次——否则每一帧都会触发
 * foliate 重排 + 整屏局部刷新，既慢又会拖出残影。
 */
export default function RangeRow({
  label, value, min, max, step = 1, eink, format, onChange, disabled,
}: {
  label: string
  value: number
  min: number
  max: number
  step?: number
  /** 慢刷新屏：改为抬手提交 */
  eink?: boolean
  format?: (v: number) => string
  onChange: (v: number) => void
  disabled?: boolean
}) {
  const [draft, setDraft] = useState<number | null>(null)
  const shown = draft ?? value
  const commit = () => {
    if (draft === null) return
    onChange(draft)
    setDraft(null)
  }
  return (
    <div className="set-row">
      <span className="set-label">{label}</span>
      <input type="range" min={min} max={max} step={step} value={shown} disabled={disabled}
        onChange={e => {
          const n = Number(e.target.value)
          if (eink) setDraft(n)
          else onChange(n)
        }}
        onPointerUp={commit}
        onPointerCancel={commit}
        onMouseUp={commit}
        onTouchEnd={commit}
        onKeyUp={commit}
        onBlur={commit} />
      <span className="seg-val">{(format ?? String)(shown)}</span>
    </div>
  )
}
