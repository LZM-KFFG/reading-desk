// text = 文字模式的字符百分比锚点（排版引擎不可用时的兜底进度）
export type AnchorType = 'cfi' | 'pdf' | 'text'

// foliate 锚点值：CFI 字符串，或携带自有节点路径信息的对象（index + DOM 路径 + 偏移）
export type CfiAnchorValue =
  | string
  | { value?: string; index?: number; s?: number[]; so?: number; e?: number[]; eo?: number }

export interface CfiAnchor { type: 'cfi'; value: CfiAnchorValue }
export interface PdfAnchor { type: 'pdf'; value: { page: number; rects?: number[][] } }
/** 文字模式的锚点：只记全书百分比（0-100），换回原版排版时按比例定位 */
export interface TextAnchor { type: 'text'; value: { percent: number } }
export type Anchor = CfiAnchor | PdfAnchor | TextAnchor

export interface Position {
  anchor_type: AnchorType
  anchor_value: unknown
  percent?: number
  chapter?: string
}

export interface Book {
  id: string
  title: string
  author: string
  format: string
  file_path: string
  status: string
  position: Position | null
  added_at: string
  category_id: string | null
  last_opened_at: string | null
  removed_at?: string | null
  retired_at?: string | null
}

export interface User {
  id: string
  username: string
  displayName: string
  role: 'admin' | 'member'
  mustChangePassword?: boolean
}

export interface AdminUser extends User {
  status: 'active' | 'disabled'
  bookCount: number
  createdAt: string
  lastLoginAt: string | null
}

export interface Category {
  id: string
  name: string
  created_at: string
}

export type ElementKind =
  | '金句收集' | '核心概念' | '故事案例' | '联想发散' | '任何疑问'
  | '洞见时刻' | '情绪感受' | '行动灵感' | '普通划线'

export const ELEMENTS: ElementKind[] = [
  '普通划线', '金句收集', '核心概念', '故事案例', '联想发散',
  '任何疑问', '洞见时刻', '情绪感受', '行动灵感',
]

export interface Annotation {
  id: string
  book_id: string
  kind: 'highlight' | 'note' | 'bookmark'
  element: ElementKind | null
  color: string | null
  anchor_type: AnchorType
  anchor_value: unknown
  quote: string
  note: string
  chapter: string
  created_at: string
}

export interface TocNode {
  label: string
  href?: string
  page?: number
  depth: number
  /** 分章模式下的章节序号（没有排版引擎时，目录改用服务端拆好的章节表） */
  index?: number
}

export interface ScanItem {
  fileName: string // 书/ 内相对路径（可含文件夹前缀）
  name: string
  folder: string // 所在文件夹相对路径，'' 为根
  size: number
  registered: boolean
}

export interface FolderItem {
  name: string
  rel: string // 书/ 内相对路径
}

export interface ScanData {
  folders: FolderItem[]
  files: ScanItem[]
}

export interface CoachState {
  stage: '未开读' | '速读期' | '精读期' | '输出期' | '已速读'
  checklist: boolean[]
  motivationDone: boolean
}

export interface ReviewItem {
  id: string
  book_id: string
  round: number
  due_at: string
  done_at: string | null
  title: string
  due: boolean
}

export interface SysConcept {
  id: string
  book_id: string
  quote: string
  note: string
  chapter: string
  created_at: string
  bookTitle: string
}

export interface SysData {
  books: { id: string; title: string; author: string; status: string; conceptCount: number; markCount: number }[]
  concepts: SysConcept[]
  totalMarks: number
}
