import type { Annotation, AnchorType, Book, Category, ScanData, Position, ElementKind, CoachState, ReviewItem, SysData, User, AdminUser } from './types'

/** 网络层错误（服务没启动/正在重启）与 HTTP 业务错误分开，界面可针对性提示与自动重试 */
export class ApiError extends Error {
  kind: 'offline' | 'http'
  status?: number
  constructor(kind: 'offline' | 'http', message: string, status?: number) {
    super(message)
    this.name = 'ApiError'
    this.kind = kind
    this.status = status
  }
}
export const isOfflineError = (e: unknown): e is ApiError => e instanceof ApiError && e.kind === 'offline'
export const friendlyError = (e: unknown) =>
  e instanceof ApiError ? e.message : String(e).replace(/^Error:\s*/, '')

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const OFFLINE_MSG = '无法连接阅读台服务（服务没启动，或正在启动/重启中）'

// fetch 薄封装：
// 1) 网络层失败（连接拒绝/中断/服务重启瞬间）对 GET 自动重试 2 次，毫秒级重启窗口直接渡过；
// 2) 一律转成 ApiError——界面不再直接看到 "TypeError: Failed to fetch"。
async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const idempotent = !init?.method || init.method === 'GET' || init.method === 'HEAD'
  const max = idempotent ? 3 : 1
  for (let attempt = 0; attempt < max; attempt++) {
    try {
      const r = await fetch(url, init)
      if (!r.ok) {
        const text = await r.text()
        let msg = text
        try { const j = JSON.parse(text); msg = j.error || j.hint || text } catch { /* 非 JSON */ }
        if (r.status === 401 && !url.startsWith('/api/auth/')) window.dispatchEvent(new Event('rd:unauthorized'))
        throw new ApiError('http', msg || String(r.status), r.status)
      }
      return await r.json() as T
    } catch (e) {
      if (e instanceof ApiError) throw e
      if (attempt === max - 1) throw new ApiError('offline', OFFLINE_MSG)
      await sleep(300 * (attempt + 1))
    }
  }
  throw new ApiError('offline', OFFLINE_MSG)
}

const post = <T>(url: string, body: unknown, method = 'POST') =>
  request<T>(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

// 文本接口（笔记文件）单独处理：同样把网络错误翻译成 ApiError
const getText = async (url: string): Promise<string> => {
  try {
    const r = await fetch(url)
    if (!r.ok) {
      const text = await r.text()
      let msg = text
      try { const j = JSON.parse(text); msg = j.error || text } catch { /* 非 JSON */ }
      if (r.status === 401) window.dispatchEvent(new Event('rd:unauthorized'))
      throw new ApiError('http', msg || String(r.status), r.status)
    }
    return await r.text()
  } catch (e) {
    throw e instanceof ApiError ? e : new ApiError('offline', OFFLINE_MSG)
  }
}

export const api = {
  /** 轻量健康探测（供连接诊断；不做重试） */
  health: () => fetch('/api/health').then(r => {
    if (!r.ok) throw new ApiError('http', String(r.status), r.status)
    return r.json() as Promise<{ ok: boolean; time: string }>
  }).catch((e: unknown) => { throw e instanceof ApiError ? e : new ApiError('offline', OFFLINE_MSG) }),

  // ---------- 认证 ----------
  me: async (): Promise<{ user: User | null; needsSetup?: boolean }> => {
    const r = await fetch('/api/auth/me')
    if (r.status === 401) return { user: null }
    if (!r.ok) throw new ApiError('http', String(r.status), r.status)
    return r.json()
  },
  login: (body: { username: string; password: string }) => post<{ user: User }>('/api/auth/login', body),
  setup: (body: { username: string; password: string; displayName?: string }) =>
    post<{ user: User }>('/api/auth/setup', body),
  logout: () => post<{ ok: boolean }>('/api/auth/logout', {}),
  changePassword: (body: { oldPassword: string; newPassword: string }) =>
    post<{ ok: boolean }>('/api/auth/password', body),

  // ---------- 管理员 ----------
  listUsers: () => request<AdminUser[]>('/api/admin/users'),
  createUser: (body: { username: string; displayName?: string; role?: 'admin' | 'member'; password?: string }) =>
    post<{ user: AdminUser; initialPassword: string }>('/api/admin/users', body),
  updateUser: (id: string, patch: { displayName?: string; role?: string; status?: string }) =>
    post<{ user: User }>(`/api/admin/users/${id}`, patch, 'PATCH'),
  resetPassword: (id: string) =>
    post<{ ok: boolean; initialPassword: string }>(`/api/admin/users/${id}/reset-password`, {}),
  /** 重启服务：后端直接退出进程，由 systemd 拉起 */
  restartServer: () => post<{ ok: boolean; managedBy: string }>('/api/admin/restart', {}),
  revokeSessions: (id: string) =>
    post<{ ok: boolean }>(`/api/admin/users/${id}/revoke-sessions`, {}),

  listBooks: (includeRemoved = false) =>
    request<Book[]>(`/api/books${includeRemoved ? '?includeRemoved=1' : ''}`),
  restoreBook: (id: string) => post<Book>(`/api/books/${id}/restore`, {}),
  adminBooks: () => request<(Book & { retired_at: string | null })[]>('/api/admin/books'),
  retireBook: (id: string, retired = true) =>
    post<{ ok: boolean }>(`/api/admin/books/${id}/retire`, { retired }),
  updateAdminBook: (id: string, patch: { title?: string; author?: string }) =>
    post<Book>(`/api/admin/books/${id}`, patch, 'PATCH'),

  scan: () => request<ScanData>('/api/scan'),
  addFromScan: (fileName: string) => post<Book>('/api/books/scan', { fileName }),
  upload: async (file: File, folder = '') => {
    const fd = new FormData()
    fd.append('file', file)
    if (folder) fd.append('folder', folder)
    return request<Book>('/api/books/upload', { method: 'POST', body: fd })
  },
  createFolder: (name: string, parent = '') => post<{ ok: boolean }>('/api/folders', { name, parent }),
  deleteFolder: (path: string) => post<{ ok: boolean; removedBooks: number }>('/api/folders/delete', { path }),
  deleteScanFile: (fileName: string) => post<{ ok: boolean; removedBook: boolean }>('/api/scan/delete', { fileName }),
  moveScanFile: (fileName: string, folder: string) => post<{ ok: boolean }>('/api/scan/move', { fileName, folder }),
  removeBook: (id: string) => request<{ ok: boolean }>(`/api/books/${id}`, { method: 'DELETE' }),
  getBook: (id: string) => request<Book>(`/api/books/${id}`),
  /** 服务端拆好的章节表（带 nav/NCX 里解析出的标题）：分章模式的目录就是它 */
  chapters: (id: string) =>
    request<{ total: number; chapters: { i: number; title: string; size: number }[] }>(`/api/books/${id}/chapters`),
  updateBook: (id: string, patch: { position?: Position; status?: string; title?: string; category_id?: string | null }) =>
    post<Book>(`/api/books/${id}`, patch, 'PATCH'),
  batchCategory: (ids: string[], categoryId: string | null) =>
    post<{ ok: boolean; updated: number }>('/api/books/batch-category', { ids, category_id: categoryId }),

  listCategories: () => request<Category[]>('/api/categories'),
  createCategory: (name: string) => post<Category>('/api/categories', { name }),
  renameCategory: (id: string, name: string) => post<Category>(`/api/categories/${id}`, { name }, 'PATCH'),
  deleteCategory: (id: string) => request<{ ok: boolean }>(`/api/categories/${id}`, { method: 'DELETE' }),

  listAnnotations: (bookId: string) => request<Annotation[]>(`/api/books/${bookId}/annotations`),
  createAnnotation: (bookId: string, body: {
    kind: 'highlight' | 'note' | 'bookmark'
    element?: ElementKind | null
    color?: string | null
    anchor_type: AnchorType
    anchor_value: unknown
    quote?: string
    note?: string
    chapter?: string
  }) => post<Annotation>(`/api/books/${bookId}/annotations`, body),
  deleteAnnotation: (id: string) => request<{ ok: boolean }>(`/api/annotations/${id}`, { method: 'DELETE' }),
  patchAnnotation: (id: string, patch: { note?: string; element?: string }) =>
    post<Annotation>(`/api/annotations/${id}`, patch, 'PATCH'),

  getNotesInfo: (id: string) => request<{ dir: string; relative: string }>(`/api/books/${id}/notes`),
  getNoteFile: (id: string, key: string) => getText(`/api/books/${id}/note-files/${key}`),
  saveNoteFile: (id: string, key: string, content: string) =>
    post<{ ok: boolean }>(`/api/books/${id}/note-files/${key}`, { content }),
  openNotesDir: (id: string) => post<{ ok: boolean }>(`/api/books/${id}/open-notes-dir`, {}),

  // 手写批注：笔迹 JSON 存笔记夹 03-阅读批注/，pageKey 定位（pdf 页码 / cfi 短哈希）
  getInk: async (id: string, pageKey: string) => {
    try {
      return JSON.parse(await getText(`/api/books/${id}/ink/${encodeURIComponent(pageKey)}`)) as {
        version: 1; pageKey: string; chapter?: string; percent?: number; updatedAt: string
        strokes: { tool: 'pen' | 'eraser'; color: string; width: number; pts: { x: number; y: number; p: number }[] }[]
      }
    } catch { return null }
  },
  saveInk: (id: string, pageKey: string, page: unknown) =>
    post<{ ok: boolean }>(`/api/books/${id}/ink/${encodeURIComponent(pageKey)}`, page),

  getCoach: (id: string) => request<CoachState>(`/api/books/${id}/coach`),
  patchCoach: (id: string, patch: Partial<CoachState>) =>
    post<CoachState>(`/api/books/${id}/coach`, patch, 'PATCH'),
  saveMotivation: (id: string, items: string[]) =>
    post<{ ok: boolean; coach: CoachState }>(`/api/books/${id}/motivation`, { items }),
  llmStatus: () => request<{ configured: boolean; model: string | null }>('/api/llm/status'),
  ask: (body: { bookId: string; quote: string; chapter?: string; qtype: string; question?: string }) =>
    post<{ answer: string }>('/api/ask', body),

  searchBook: (id: string, q: string) =>
    request<{
      available: boolean; kind?: string
      matches: { term: string; context: string; locator: { type: string; page?: number; percent?: number } }[]
    }>(`/api/books/${id}/search?q=${encodeURIComponent(q)}`),
  askBook: (id: string, question: string, excerpts?: string[]) =>
    post<{
      available: boolean; degraded?: string; answer: string | null
      matches: { context: string; locator: { type: string; page?: number; label?: string } }[]
    }>(`/api/books/${id}/ask-book`, { question, excerpts }),
  getReviews: () => request<ReviewItem[]>('/api/reviews'),
  doneReview: (id: string) => post<{ ok: boolean }>(`/api/reviews/${id}/done`, {}),
  completeReview: (id: string, quality: 'good' | 'fuzzy' | 'forgot') =>
    post<{ ok: boolean }>(`/api/reviews/${id}/complete`, { quality }),
  getSys: () => request<SysData>('/api/sys'),
  outputDraft: (id: string, body: { oldMe: string; spark: string; newMe: string }) =>
    post<{ ok: boolean }>(`/api/books/${id}/output-draft`, body),

  getLlmConfig: () => request<{ baseUrl: string; model: string; apiKey: string; configured: boolean }>('/api/llm/config'),
  saveLlmConfig: (body: { baseUrl: string; apiKey: string; model: string }) =>
    post<{ ok: boolean; configured: boolean }>('/api/llm/config', body),
  testLlm: (body: { baseUrl: string; apiKey: string; model: string }) =>
    post<{ ok: boolean; answer?: string; error?: string }>('/api/llm/test', body),
  fileUrl: (book: Book) => `/files/${book.id}`,
}
