// note-store：标注 ↔ 每书笔记文件夹（00-04）的同步
// 约定：Markdown 文件是笔记真源（Obsidian 可直接打开编辑）；
//       但 01/02/03 由标注自动生成，「手动区」内容在重新生成时保留。
import fs from 'node:fs/promises'
import path from 'node:path'
import { exec } from 'node:child_process'

const ELEMENT_SECTIONS = [
  '核心概念', '金句收集', '故事案例', '联想发散', '任何疑问',
  '洞见时刻', '情绪感受', '行动灵感',
]
const MANUAL_BEGIN = '<!-- 手动区开始（本区内容不会被同步覆盖） -->'
const MANUAL_END = '<!-- 手动区结束 -->'

export function sanitizeDirName(name) {
  return name
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.\s]+$/, '')
    .slice(0, 80) || '未命名书'
}

const yaml = s => `"${String(s ?? '').replace(/"/g, "'")}"`

function frontmatter(book, extra = {}) {
  const lines = [
    '---',
    `书名: ${yaml(book.title)}`,
    `作者: ${yaml(book.author || '')}`,
    `书库ID: ${yaml(book.id)}`,
    `状态: ${yaml(book.status || '未开读')}`,
    `格式: ${yaml(book.format)}`,
    ...Object.entries(extra).map(([k, v]) => `${k}: ${yaml(v)}`),
    '---',
  ]
  return lines.join('\n')
}

async function readManualZone(file) {
  try {
    const text = await fs.readFile(file, 'utf8')
    const i = text.indexOf(MANUAL_BEGIN)
    const j = text.indexOf(MANUAL_END)
    if (i >= 0 && j > i) return text.slice(i + MANUAL_BEGIN.length, j).trim()
  } catch { /* 文件不存在 */ }
  return ''
}

async function writeFileIfChanged(file, content) {
  try {
    const old = await fs.readFile(file, 'utf8')
    if (old === content) return
  } catch { /* 新文件 */ }
  await fs.writeFile(file, content, 'utf8')
}

const pct = a => (a?.percent != null ? ` · ${a.percent}%` : '')
const locRef = a => `${a.chapter || '未知位置'}${pct(a)}`

function renderAnnotation(a) {
  const lines = []
  if (a.quote) {
    for (const l of a.quote.split('\n')) lines.push(`- > ${l}`)
  } else {
    lines.push('- （无引文）')
  }
  lines.push(`  位置：${locRef(a)}`)
  if (a.note) {
    const warn = a.note.startsWith('【红灯') ? '⚠️ ' : ''
    lines.push(`  - ${warn}💭 ${a.note.replace(/\n/g, '　')}`)
  }
  lines.push(`  <!-- ann:${a.id} -->`)
  return lines.join('\n')
}

function renderElements(annotations) {
  const sections = []
  const used = new Set()
  for (const el of ELEMENT_SECTIONS) {
    const list = annotations.filter(a => a.element === el)
    list.forEach(a => used.add(a.id))
    sections.push(`## ${el}\n\n${list.length ? list.map(renderAnnotation).join('\n') : '（暂无）'}\n`)
  }
  const rest = annotations.filter(a => !used.has(a.id))
  sections.push(`## 划线摘录\n\n${rest.length ? rest.map(renderAnnotation).join('\n') : '（暂无）'}\n`)
  return sections.join('\n')
}

function renderMindmap(book, annotations) {
  const marks = annotations.filter(a => a.kind !== 'bookmark')
  const byChapter = new Map()
  for (const a of marks) {
    const key = a.chapter || '未定位'
    if (!byChapter.has(key)) byChapter.set(key, [])
    byChapter.get(key).push(a)
  }
  const body = [...byChapter.entries()].map(([ch, list]) =>
    `## ${ch}\n\n` + list.map(a =>
      `- ${a.quote ? a.quote.slice(0, 60) : (a.note || '（无引文）')}${a.note && a.quote ? ' —— ' + a.note.replace(/\n/g, '　') : ''}`).join('\n')
  ).join('\n\n')
  return `${frontmatter(book)}\n
# ${book.title}

> 思维导图草稿：由阅读台按章节自动汇总标注（第二层次笔记）。
> 可在此整理关键词、提炼逻辑结构；同步只更新「标注汇总」区块。

## 标注汇总

${body || '（暂无标注）'}
`
}

export function createNoteStore({ PROJECT_ROOT, NOTES_ROOT, user, getBook, listAnnotations, updateBookNotesDir }) {
  // 每个用户一个根目录：笔记/<notes_slug>/；没有 user 时回落到 NOTES_ROOT（仅供迁移/调试）
  const notesRoot = user?.notes_slug
    ? path.join(NOTES_ROOT || PROJECT_ROOT, user.notes_slug)
    : (NOTES_ROOT || PROJECT_ROOT)

  const inside = (parent, child) => {
    const rel = path.relative(parent, child)
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  }

  const resolveDir = book => {
    // 数据库里的相对路径可能带着 Windows 反斜杠（从 Windows 迁过来的库），
    // 在 Linux 上反斜杠不是分隔符，会被当成文件名 → 判成「越界」直接 403
    const raw = String(book.notes_dir).replace(/\\/g, '/')
    const dir = path.isAbsolute(raw) ? raw : path.join(PROJECT_ROOT, raw)
    if (!inside(notesRoot, dir)) {
      throw Object.assign(new Error('笔记路径越界'), { statusCode: 403 })
    }
    return dir
  }
  // 新书笔记文件夹统一建在该用户根目录下（旧库可能未传 NOTES_ROOT，回落到项目根）
  const notesBase = notesRoot

  async function ensureBookNotes(book) {
    if (book.notes_dir) {
      const dir = resolveDir(book)
      await fs.mkdir(dir, { recursive: true })
      return dir
    }
    // 分配目录：书名命名，冲突时追加序号
    const base = sanitizeDirName(book.title)
    let candidate = path.join(notesBase, base)
    for (let i = 2; ; i++) {
      const exists = await fs.stat(candidate).then(() => true, () => false)
      if (!exists) break
      const card = await fs.readFile(path.join(candidate, '00-目标卡片.md'), 'utf8').catch(() => '')
      if (card.includes(`书库ID: "${book.id}"`)) break // 已是本书的目录
      candidate = path.join(notesBase, `${base} ${i}`)
    }
    await fs.mkdir(candidate, { recursive: true })
    updateBookNotesDir(book.id, path.relative(PROJECT_ROOT, candidate))
    return candidate
  }

  async function ensureFiveFiles(book, dir) {
    const now = new Date().toISOString().slice(0, 10)
    const card = path.join(dir, '00-目标卡片.md')
    if (!await fs.stat(card).then(() => true, () => false)) {
      await fs.writeFile(card, `${frontmatter(book, { 开始日期: now })}\n
# 目标卡片 —— ${book.title}

> 每次开读前先重看一遍阅读动机（海绵阅读法 · 铁律 3）。

## 阅读动机

<!-- 三种类型：获得行动指导 / 获得精神力量 / 满足认知需求。有几条写几条，诚实即可。列不出来就先别读这本书。 -->

-

## 精读计划

<!-- 速读判断：这本书值得精读吗？读法（实用类/哲学社科/小说/历史）？预期产出（读书文章主题）？ -->

- 
`, 'utf8')
    }
    for (const name of ['01-概念清单.md', '02-思维导图.md', '03-九要素笔记.md', '04-读书文章.md']) {
      const f = path.join(dir, name)
      if (!await fs.stat(f).then(() => true, () => false)) {
        let content = ''
        if (name.startsWith('01')) content = `${frontmatter(book)}\n\n# 概念清单 —— ${book.title}\n\n> 一本书的核心概念通常不超过 10 个。阅读台中分类为「核心概念」的划线会自动汇总到这里。\n\n## 核心概念\n\n（暂无）\n`
        if (name.startsWith('02')) content = renderMindmap(book, [])
        if (name.startsWith('03')) content = `${frontmatter(book)}\n\n# 九要素笔记 —— ${book.title}\n\n> 万能读书笔记模板九要素（自动同步自阅读台标注；「手动区」不会被覆盖）。\n\n${renderElements([])}\n${MANUAL_BEGIN}\n\n${MANUAL_END}\n`
        if (name.startsWith('04')) content = `${frontmatter(book)}\n\n# 读书文章 —— ${book.title}\n\n> 读完必须写：读这本书和没读这本书，对我有什么区别？（铁律 4）\n\n## 收获公式\n\n- **旧的我**（障碍点、卡点、旧观念的不良后果）：\n- **启发点**（金句 / 故事案例 / 核心概念）：\n- **新的我**（新观念、新方法、可落地的行动）：\n\n## 正文\n\n（开始写）\n`
        if (content) await fs.writeFile(f, content, 'utf8')
      }
    }
  }

  async function syncBookNotes(bookId) {
    const book = getBook(bookId)
    if (!book) return
    const dir = await ensureBookNotes(book)
    await ensureFiveFiles(book, dir)
    const annotations = await listAnnotations(bookId)
    const marks = annotations.filter(a => a.kind !== 'bookmark')

    // 03 九要素笔记（保手动区）
    const f03 = path.join(dir, '03-九要素笔记.md')
    const manual = await readManualZone(f03)
    const content03 = `${frontmatter(book, { 更新: new Date().toISOString().slice(0, 16) })}\n
# 九要素笔记 —— ${book.title}

> 万能读书笔记模板九要素（自动同步自阅读台标注）。「划线摘录」是未分类的普通划线，
> 建议在阅读台侧栏把它们升级为具体要素；「手动区」内容不会被覆盖。

${renderElements(marks)}
${MANUAL_BEGIN}
${manual ? '\n' + manual + '\n' : ''}
${MANUAL_END}
`
    await writeFileIfChanged(f03, content03)

    // 01 概念清单
    const concepts = marks.filter(a => a.element === '核心概念')
    const f01 = path.join(dir, '01-概念清单.md')
    const list = concepts.length
      ? concepts.map((a, i) => {
          const name = (a.note || a.quote || '未命名概念').slice(0, 30)
          return `${i + 1}. **${name}**${a.quote && a.note ? ` —— ${a.quote.slice(0, 40)}` : ''}\n   位置：${locRef(a)}\n   <!-- ann:${a.id} -->`
        }).join('\n')
      : '（暂无；在阅读台把划线分类为「核心概念」即可自动汇总，目标 ≤ 10 个）'
    await writeFileIfChanged(f01, `${frontmatter(book, { 更新: new Date().toISOString().slice(0, 16) })}\n
# 概念清单 —— ${book.title}

> 一本书的核心概念通常不超过 10 个（书的"七寸"）。

## 核心概念

${list}
`)

    // 02 思维导图草稿（只更新「标注汇总」之前的整体框架不重写手改——M2 简化：整文件重绘，人工整理请移至手动区或 Obsidian）
    await writeFileIfChanged(path.join(dir, '02-思维导图.md'), renderMindmap(book, marks))

    return dir
  }

  async function readNoteFile(book, key) {
    if (!book.notes_dir) return null
    const dir = resolveDir(book)
    const map = {
      '00': '00-目标卡片.md', '01': '01-概念清单.md', '02': '02-思维导图.md',
      '03': '03-九要素笔记.md', '04': '04-读书文章.md',
    }
    const file = map[key]
    if (!file) return null
    return fs.readFile(path.join(dir, file), 'utf8').catch(() => null)
  }

  /** 台内编辑器保存（直接写入用户编辑的全文） */
  async function writeNoteFile(book, key, content) {
    if (!book.notes_dir) return false
    const dir = resolveDir(book)
    const map = {
      '00': '00-目标卡片.md', '01': '01-概念清单.md', '02': '02-思维导图.md',
      '03': '03-九要素笔记.md', '04': '04-读书文章.md',
    }
    const file = map[key]
    if (!file) return false
    await fs.writeFile(path.join(dir, file), String(content), 'utf8')
    return true
  }

  /** 书籍状态变化时同步 00-目标卡片 的 frontmatter */
  async function updateCardStatus(book) {
    if (!book.notes_dir) return
    const f = path.join(resolveDir(book), '00-目标卡片.md')
    try {
      let text = await fs.readFile(f, 'utf8')
      text = text.replace(/^状态: .*$/m, `状态: ${yaml(book.status)}`)
      await fs.writeFile(f, text, 'utf8')
    } catch { /* 文件可能尚未生成 */ }
  }

  /** 开读仪式：把阅读动机写进 00-目标卡片 的「阅读动机」分节（覆盖模板占位） */
  async function writeMotivation(book, items) {
    if (!book.notes_dir) return false
    const f = path.join(resolveDir(book), '00-目标卡片.md')
    let text = await fs.readFile(f, 'utf8').catch(() => null)
    if (text == null) return false
    const section = `## 阅读动机\n\n${items.map(i => `- ${i}`).join('\n')}\n`
    const re = /## 阅读动机[\s\S]*?(?=\n## 精读计划)/
    text = re.test(text) ? text.replace(re, section) : text.replace('# 目标卡片', `# 目标卡片\n\n${section}`)
    await fs.writeFile(f, text, 'utf8')
    return true
  }

  /** 三问陪写：把收获公式的三个答案写进 04-读书文章 */
  async function writeOutputDraft(book, { oldMe, spark, newMe }) {
    if (!book.notes_dir) return false
    const f = path.join(resolveDir(book), '04-读书文章.md')
    let text = await fs.readFile(f, 'utf8').catch(() => null)
    if (text == null) return false
    const put = (label, hint, v) =>
      `- **${label}**${hint}：${v || '（待写）'}`
    const section = [
      '## 收获公式',
      '',
      put('旧的我', '（障碍点、卡点、旧观念的不良后果）', oldMe),
      put('启发点', '（金句 / 故事案例 / 核心概念）', spark),
      put('新的我', '（新观念、新方法、可落地的行动）', newMe),
    ].join('\n')
    const re = /## 收获公式[\s\S]*?(?=\n## |$)/
    text = re.test(text) ? text.replace(re, section) : text + '\n' + section + '\n'
    await fs.writeFile(f, text, 'utf8')
    return true
  }

  function revealDir(dir) {
    if (process.platform === 'win32') exec(`explorer.exe "${dir}"`)
    else if (process.platform === 'darwin') exec(`open "${dir}"`)
    else exec(`xdg-open "${dir}"`)
  }

  return { ensureBookNotes, ensureFiveFiles, syncBookNotes, readNoteFile, writeNoteFile, revealDir, updateCardStatus, resolveDir, writeMotivation, writeOutputDraft }
}
