// 设备档位：手机 / 平板 / 墨水屏，各自一套交互契约。
//
// 为什么统一收口在这里：
//   同一个宽度断点在「手机浏览器」「iPad 分屏」「墨水屏阅读器」上语义完全不同——
//   墨水屏要的是「零动画 + 大热区 + 纯黑白」，手机要的是「沉浸式 + 拇指可达」，
//   平板要的是「侧栏常驻 + 宽屏双栏」。散落在各处的 @media 无法表达这些差异。
//
// 出口：
//   - html[data-ui="phone|tablet|desktop"] / html[data-eink="1"] / html[data-touch="1"]
//     → CSS 只用属性选择器，不再猜宽度
//   - useDevice() 返回响应式 DeviceProfile，React 侧按档位渲染不同结构
//   - ?ui=phone|tablet|eink|auto 便于在桌面上验收各档位
import { useEffect, useState } from 'react'

export type UiMode = 'auto' | 'phone' | 'tablet' | 'eink'
export type Layout = 'phone' | 'tablet' | 'desktop'

export interface DeviceProfile {
  /** 用户选择的档位（auto = 跟随设备探测） */
  mode: UiMode
  /** 实际生效的布局档位 */
  layout: Layout
  /** 墨水屏 / 慢刷新单色屏 */
  eink: boolean
  /** 粗指针（手指 / 触控笔） */
  touch: boolean
  /** 见过手写笔（电磁笔 / Apple Pencil） */
  pen: boolean
  width: number
  height: number
  landscape: boolean
}

const MODE_KEY = 'rd-ui-mode'
const PEN_KEY = 'rd-pen-seen'

/** 断点：< 760 手机；760–1179 平板；≥ 1180 桌面 */
const PHONE_MAX = 760
const DESKTOP_MIN = 1180

export function loadUiMode(): UiMode {
  try {
    const v = localStorage.getItem(MODE_KEY)
    if (v === 'phone' || v === 'tablet' || v === 'eink' || v === 'auto') return v
  } catch { /* ignore */ }
  return 'auto'
}

export function saveUiMode(m: UiMode) {
  try { localStorage.setItem(MODE_KEY, m) } catch { /* ignore */ }
  // 用 ?ui=xxx 打开过页面时，URL 覆盖优先于设置，手动改档位会「看起来没反应」——
  // 这里把覆盖参数摘掉，让用户的选择真正生效。
  try {
    const u = new URL(window.location.href)
    if (u.searchParams.has('ui')) {
      u.searchParams.delete('ui')
      window.history.replaceState(null, '', u.toString())
    }
  } catch { /* ignore */ }
  window.dispatchEvent(new Event('rd:ui-mode'))
}

/** URL 覆盖（验收用）：?ui=phone */
function queryOverride(): UiMode | null {
  try {
    const v = new URLSearchParams(window.location.search).get('ui')
    if (v === 'phone' || v === 'tablet' || v === 'eink' || v === 'auto') return v
  } catch { /* ignore */ }
  return null
}

function detectEink(): boolean {
  try {
    if (window.matchMedia('(update: slow)').matches) return true
    if (window.matchMedia('(monochrome)').matches) return true
    // 部分墨水屏浏览器两条媒体查询都报 false：用 UA 兜底。
    // 之前漏了掌阅（iReader / Ocean 系列），结果墨水屏被当成平板：
    // 触摸被算成鼠标 → 热区只有 44px；布局也不进手机壳 → 翻页点不中。
    // 加 i 标志：掌阅有些固件把 UA 写成 ireader / ocean 的小写形式
    return /kindle|kobo|ereader|onyx|boox|pocketbook|likebook|ireader|ocean|hanvon|yiben|inkbook|yotaphone/i
      .test(navigator.userAgent)
  } catch { return false }
}

let penSeen = false
if (typeof window !== 'undefined') {
  try {
    penSeen = localStorage.getItem(PEN_KEY) === '1'
    window.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.pointerType !== 'pen' || penSeen) return
      penSeen = true
      try { localStorage.setItem(PEN_KEY, '1') } catch { /* ignore */ }
      window.dispatchEvent(new Event('rd:ui-mode'))
    }, { passive: true, capture: true })
  } catch { /* ignore */ }
}

/**
 * 是否触屏。
 *
 * `(pointer: coarse)` 只描述「主指针」。掌阅 / 部分定制 WebView 的老内核不实现这条
 * 媒体查询，墨水屏于是被当成鼠标设备 —— 翻页热区收成 44px，手指点不中，
 * 表现就是「分页模式翻不了页」。这里补三条兜底，并排除触屏笔记本
 * （那类机器主指针是鼠标，热区一旦放到 20% 就会挡住正文边缘的选词）。
 */
function detectTouch(eink: boolean): boolean {
  if (eink) return true   // 墨水屏阅读器没有鼠标，一律按触屏
  try {
    if (window.matchMedia('(pointer: coarse)').matches) return true
    const fine = window.matchMedia('(pointer: fine)').matches
    return !fine && (navigator.maxTouchPoints > 0 || 'ontouchstart' in window)
  } catch {
    return navigator.maxTouchPoints > 0 || 'ontouchstart' in window
  }
}

export function readProfile(): DeviceProfile {
  const w = typeof window === 'undefined' ? 1280 : window.innerWidth
  const h = typeof window === 'undefined' ? 900 : window.innerHeight
  const mode = queryOverride() ?? loadUiMode()
  const eink = mode === 'eink' || detectEink()
  const touch = typeof window === 'undefined' ? false : detectTouch(eink)

  let layout: Layout = w < PHONE_MAX ? 'phone' : w < DESKTOP_MIN ? 'tablet' : 'desktop'
  if (mode === 'phone') layout = 'phone'
  // 手机宽度下强制「平板」没有意义（260px 侧栏会吃掉正文），回落手机布局
  else if (mode === 'tablet' && w >= PHONE_MAX) layout = 'tablet'
  // 手机横屏（844×390 这类）宽度进了平板区间，但高度只有 390——
  // 常驻侧栏会把正文挤成窄条，仍按手机壳走（抽屉 + 底栏）
  else if (touch && h < 520 && w < DESKTOP_MIN) layout = 'phone'
  // 墨水屏：6–10 寸机器上侧栏常驻会吃掉一半版面，且慢刷新下读者很少边读边翻目录
  // → 宽度不到 900 一律用手机壳（抽屉 + 底栏 + 大热区），正文吃满
  else if (eink && w < 900) layout = 'phone'
  else if (eink && layout === 'desktop') layout = 'tablet'

  return {
    mode,
    layout,
    eink,
    touch,
    pen: penSeen,
    width: w,
    height: h,
    landscape: w > h,
  }
}

/** 把档位写到 DOM，CSS 只认属性 */
export function applyProfile(p: DeviceProfile) {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.dataset.ui = p.layout
  root.dataset.eink = p.eink ? '1' : '0'
  root.dataset.touch = p.touch ? '1' : '0'
  if (p.pen) root.dataset.pen = '1'
  // 墨水屏整机纯黑白：让地址栏/滚动条也走浅色
  if (p.eink) root.style.colorScheme = 'light'
}

// 模块加载即写一次：首屏就拿到正确档位，避免「先按桌面渲染再跳成手机」的闪烁
if (typeof window !== 'undefined') applyProfile(readProfile())

export function useDevice(): DeviceProfile {
  const [p, setP] = useState<DeviceProfile>(readProfile)

  useEffect(() => {
    const update = () => {
      const next = readProfile()
      applyProfile(next)
      setP(prev => (
        prev.layout === next.layout && prev.eink === next.eink && prev.touch === next.touch
        && prev.pen === next.pen && prev.width === next.width && prev.height === next.height
        && prev.mode === next.mode
      ) ? prev : next)
    }
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    window.addEventListener('rd:ui-mode', update)
    const mqs = ['(pointer: coarse)', '(update: slow)', '(monochrome)']
      .map(q => window.matchMedia(q))
    for (const mq of mqs) {
      if (mq.addEventListener) mq.addEventListener('change', update)
      else if (mq.addListener) mq.addListener(update)
    }
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
      window.removeEventListener('rd:ui-mode', update)
      for (const mq of mqs) {
        if (mq.removeEventListener) mq.removeEventListener('change', update)
        else if (mq.removeListener) mq.removeListener(update)
      }
    }
  }, [])

  return p
}
