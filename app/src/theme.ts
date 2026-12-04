// 全局主题令牌：开发者视图（#/dev）实时调色 + 持久化
export type Mode = 'dark' | 'light'

export const TOKENS: { key: string; label: string; usage: string; dark: string; light: string }[] = [
  { key: '--bg', label: '页面背景', usage: '书架 / 阅读页底色', dark: '#14161a', light: '#f7f8fa' },
  { key: '--bg2', label: '卡片 / 侧栏背景', usage: '书卡、侧栏、顶栏', dark: '#1c1f25', light: '#ffffff' },
  { key: '--bg3', label: '悬浮 / 输入背景', usage: '输入框、弹层、表头', dark: '#242832', light: '#eef0f4' },
  { key: '--line', label: '边框 / 分隔线', usage: '卡片描边、分割线', dark: '#2e3340', light: '#d9dee6' },
  { key: '--fg', label: '正文文字', usage: '标题、正文', dark: '#d8dce4', light: '#2a2f3a' },
  { key: '--fg-dim', label: '次要文字', usage: '作者、说明、占位', dark: '#8b93a3', light: '#6b7280' },
  { key: '--acc', label: '主题强调色', usage: '按钮、链接、高亮', dark: '#4f9cf9', light: '#2f7fe8' },
  { key: '--danger', label: '危险 / 删除', usage: '删除按钮、错误提示', dark: '#e57373', light: '#d9534f' },
]

export type ThemeColors = Record<string, string>
export interface ThemeState {
  mode: Mode
  colors: Record<Mode, ThemeColors>
}

const KEY = 'rd-theme'

export function defaultsFor(mode: Mode): ThemeColors {
  const out: ThemeColors = {}
  for (const t of TOKENS) out[t.key] = mode === 'dark' ? t.dark : t.light
  return out
}

export function loadThemeState(): ThemeState {
  const fallback: ThemeState = {
    mode: 'dark',
    colors: { dark: defaultsFor('dark'), light: defaultsFor('light') },
  }
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || 'null')
    if (!saved?.mode) return fallback
    return {
      mode: saved.mode === 'light' ? 'light' : 'dark',
      colors: {
        dark: { ...fallback.colors.dark, ...(saved.colors?.dark ?? {}) },
        light: { ...fallback.colors.light, ...(saved.colors?.light ?? {}) },
      },
    }
  } catch {
    return fallback
  }
}

export function saveThemeState(s: ThemeState) {
  try { localStorage.setItem(KEY, JSON.stringify(s)) } catch { /* ignore */ }
}

export function applyTheme(mode: Mode, colors: Record<Mode, ThemeColors>) {
  const root = document.documentElement
  const cur = colors[mode] ?? defaultsFor(mode)
  for (const t of TOKENS) root.style.setProperty(t.key, cur[t.key] ?? defaultsFor(mode)[t.key])
  root.style.colorScheme = mode
}
