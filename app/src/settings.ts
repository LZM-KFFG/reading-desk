export type Theme = 'night' | 'paper' | 'green' | 'sepia' | 'ink'

export interface ReadingSettings {
  columns: 1 | 2
  spreadAuto: boolean   // 宽屏（平板横屏 / 桌面）自动双栏，像纸书跨页
  flow: 'paginated' | 'scrolled'   // 分页 / 滚动连续
  fontSize: number      // 基准倍数（1 = 17px）
  lineHeight: number
  paraGap: number       // 段间距 em
  indent: boolean       // 首行缩进
  fontFamily: string    // FONTS key
  fontWeight: number    // 400 / 500 / 600
  maxWidth: number      // 正文页宽 px
  theme: Theme
  customBg: string      // 自定义背景色，'' = 跟随主题
  customFg: string      // 自定义文字色
  brightness: number    // 亮度 %（50-130）
  contrast: number      // 对比度 %（50-150）
  warmth: number        // 护眼黄滤镜强度 %（0-100，sepia）
  // ---- 触屏 / 手写笔 ----
  tapZone: number       // 翻页热区宽度 %（15/22/30）
  swipePreset: 'loose' | 'standard' | 'strict'  // 横滑灵敏度
  inkEnabled: boolean   // 手写批注入口
  inkWidth: number      // 2 / 4 / 8
  inkColor: 'black' | 'red'
  inkSide: 'left' | 'right'   // 手写工具条位置（左利手切左）
  inkFinger: 'ignore' | 'draw' // 手写模式下非笔触控：忽略(防掌触) / 手指书写
}

export const THEMES: Record<Theme, { bg: string; fg: string; label: string }> = {
  night: { bg: '#14161a', fg: '#d8dce4', label: '夜间' },
  paper: { bg: '#f5f0e6', fg: '#3b352c', label: '纸张' },
  green: { bg: '#1c2b23', fg: '#c6dccd', label: '墨绿' },
  sepia: { bg: '#e8dcc0', fg: '#4a3f2a', label: '羊皮' },
  ink: { bg: '#ffffff', fg: '#000000', label: '墨水' },   // 纯黑白，不用灰阶（避免墨水屏抖动噪点）
}

export const FONTS: Record<string, { label: string; stack: string }> = {
  default: { label: '系统默认', stack: '"Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif' },
  yahei: { label: '微软雅黑', stack: '"Microsoft YaHei", "微软雅黑", sans-serif' },
  song: { label: '宋体', stack: 'Georgia, "SimSun", "NSimSun", "宋体", serif' },
  kai: { label: '楷体', stack: '"KaiTi", "STKaiti", "楷体", "DFKai-SB", serif' },
  hei: { label: '黑体', stack: '"SimHei", "黑体", "Microsoft YaHei", sans-serif' },
  deng: { label: '等线', stack: '"DengXian", "等线", "Microsoft YaHei", sans-serif' },
}

export const DEFAULT_SETTINGS: ReadingSettings = {
  columns: 1,
  spreadAuto: true,
  flow: 'paginated',
  fontSize: 1,
  lineHeight: 1.9,
  paraGap: 0.6,
  indent: false,
  fontFamily: 'default',
  fontWeight: 400,
  maxWidth: 680,
  theme: 'paper',
  customBg: '',
  customFg: '',
  brightness: 100,
  contrast: 100,
  warmth: 0,
  tapZone: 22,
  swipePreset: 'standard',
  inkEnabled: true,
  inkWidth: 4,
  inkColor: 'black',
  inkSide: 'right',
  inkFinger: 'ignore',
}

const KEY = 'rd-reading-settings'

export function loadSettings(): ReadingSettings {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }
  } catch {
    return DEFAULT_SETTINGS
  }
}

export function saveSettings(s: ReadingSettings) {
  try { localStorage.setItem(KEY, JSON.stringify(s)) } catch { /* ignore */ }
}

/** 解析最终颜色：自定义优先，否则跟随主题 */
export function colorOf(s: ReadingSettings): { bg: string; fg: string } {
  const t = THEMES[s.theme] ?? THEMES.night
  return { bg: s.customBg || t.bg, fg: s.customFg || t.fg }
}

export function fontStack(key: string): string {
  return (FONTS[key] ?? FONTS.default).stack
}

/** 亮度/对比度/护眼黄 → CSS filter（默认值时不产生 filter，保持渲染零开销） */
export function filterOf(s: ReadingSettings): string {
  // 墨水主题下绝不能用 filter：CSS 滤镜在墨水屏上会引入灰阶抖动和整屏残影
  if (s.theme === 'ink') return ''
  const parts: string[] = []
  if (s.warmth > 0) parts.push(`sepia(${s.warmth}%)`)
  if (s.brightness !== 100) parts.push(`brightness(${s.brightness}%)`)
  if (s.contrast !== 100) parts.push(`contrast(${s.contrast}%)`)
  return parts.join(' ')
}
