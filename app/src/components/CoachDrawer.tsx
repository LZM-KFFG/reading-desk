import { useEffect, useState } from 'react'
import { api } from '../api'
import type { CoachState, ReviewItem } from '../types'

const SPEED_STEPS = [
  '写下阅读目标：我想解决什么问题？',
  '看书名、作者介绍、内容提要、序言、前言',
  '研究目录：圈关键词 + 圈最针对阅读目的的章节',
  '快速翻读：大小标题 / 粗体斜体 / 图表 / 章首章尾摘要',
  '细读折页和标记的重点部分',
  '绘制思维导图（以阅读目的为中心）',
  '用自己的话回答阅读前想解决的问题',
]

const ASK_TYPES = [
  { key: 'explain', label: '这段在讲什么' },
  { key: 'concept', label: '核心概念' },
  { key: 'associate', label: '联想发散' },
  { key: 'traffic', label: '红绿灯审查' },
  { key: 'action', label: '行动转化' },
]

const STAGE_TIP: Record<string, string> = {
  未开读: '先写阅读动机——动机一旦明确，阅读就从被动接收变成主动寻找答案。',
  速读期: '速读的本质是检索和筛选：决定哪些不用读、哪些要重点读。一小时足够。',
  精读期: '九要素 → 思维导图 → 读书文章，三个筛子逐层筛选。教练只在章节边界提醒你。',
  输出期: '读完必须写：读这本书和没读这本书，对我有什么区别？（铁律 4）',
  已速读: '这本书判定为不值得精读。没关系，速读也是在筛选，把时间留给更好的书。',
}

function C3Step({ tip, value, onNext }: { tip: string; value: string; onNext: (v: string) => void }) {
  const [v, setV] = useState(value)
  return (
    <div>
      <p className="muted">{tip}</p>
      <textarea rows={3} value={v} onChange={e => setV(e.target.value)} autoFocus />
      <button className="btn" disabled={!v.trim()} onClick={() => onNext(v.trim())}>下一问 →</button>
    </div>
  )
}

export default function CoachDrawer({
  bookId,
  coach,
  chapter,
  chapterMarks,
  askQuote,
  dueReview,
  outline,
  redCount = 0,
  onCoach,
  onReviewDone,
  onWrite04,
  onClose,
}: {
  bookId: string
  coach: CoachState
  chapter: string
  chapterMarks: number
  askQuote: string | null
  dueReview?: ReviewItem | null
  outline?: string
  redCount?: number
  onCoach: (c: CoachState) => void
  onReviewDone?: () => void
  onWrite04?: () => void
  onClose: () => void
}) {
  const [motivation, setMotivation] = useState('')
  const [askType, setAskType] = useState('explain')
  const [customQ, setCustomQ] = useState('')
  const [qa, setQa] = useState<{ q: string; a: string }[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [llm, setLlm] = useState<{ configured: boolean; model: string | null } | null>(null)
  const [c3, setC3] = useState<{ step: number; oldMe: string; spark: string; newMe: string } | null>(null)
  const [revPhase, setRevPhase] = useState<'recall' | 'check'>('recall')

  useEffect(() => { setRevPhase('recall') }, [dueReview?.id])
  const revChapters = (outline ?? '')
    .split('\n')
    .filter(l => /^## /.test(l))
    .map(l => l.replace(/^##\s+/, '').trim())
    .filter(l => l && l !== '标注汇总')

  useEffect(() => { api.llmStatus().then(setLlm).catch(() => setLlm({ configured: false, model: null })) }, [])

  const patch = async (p: Partial<CoachState>) => {
    try { onCoach(await api.patchCoach(bookId, p)) } catch (e) { setErr(String(e)) }
  }

  const saveMotivation = async () => {
    const items = motivation.split('\n').map(s => s.trim().replace(/^[-•]\s*/, '')).filter(Boolean)
    if (!items.length) { setErr('至少写一条阅读动机（列不出来就先别读这本书）'); return }
    setBusy(true); setErr('')
    try {
      const r = await api.saveMotivation(bookId, items)
      onCoach(r.coach)
      await patch({ stage: '速读期' })
    } catch (e) { setErr(String(e)) } finally { setBusy(false) }
  }

  const toggleStep = async (i: number) => {
    const checklist = [...coach.checklist]
    checklist[i] = !checklist[i]
    await patch({ checklist })
  }

  const ask = async (type: string, question?: string) => {
    if (!askQuote && !question) return
    setBusy(true); setErr('')
    const qLabel = question || ASK_TYPES.find(t => t.key === type)?.label || type
    try {
      const r = await api.ask({ bookId, quote: askQuote ?? '', chapter, qtype: type, question })
      setQa(xs => [...xs, { q: qLabel, a: r.answer }])
    } catch (e) { setErr(String(e).slice(0, 300)) } finally { setBusy(false) }
  }

  const checked = coach.checklist.filter(Boolean).length

  return (
    <aside className="coach">
      <header className="coach-head">
        <span>🧭 教练 · <b>{coach.stage}</b></span>
        <button className="del small" onClick={onClose}>×</button>
      </header>
      <p className="coach-tip">{STAGE_TIP[coach.stage]}</p>
      {err && <div className="coach-err">{err}</div>}

      {dueReview && (
        <div className="review-card">
          <h4>📚 复习时间到（第 {dueReview.round} 次）</h4>
          {revPhase === 'recall' && (
            <>
              <p className="muted"><b>第一步 · 回忆。</b>四时机复习规则：只复习思维导图和自己的笔记，不重读原文。先只看下面的章节名，凭记忆回想每章的关键词和要点——先别偷看对照区。</p>
              <ul className="rev-chapters">
                {revChapters.length ? revChapters.map(c => <li key={c}>{c}</li>)
                  : <li>（导图草稿为空——去「导图」页签看看标注汇总）</li>}
              </ul>
              <button className="btn" onClick={() => setRevPhase('check')}>回忆完了，对照关键词 →</button>
            </>
          )}
          {revPhase === 'check' && (
            <>
              <p className="muted"><b>第二步 · 对照。</b>展开导图关键词，核对自己刚才回想的对不对、漏了什么。</p>
              <details>
                <summary className="rev-toggle">展开导图关键词对照</summary>
                <pre className="rev-outline">{outline?.split('\n').filter(l => /^[-#] /.test(l.trim()) || /^## /.test(l)).join('\n') || '（导图为空）'}</pre>
              </details>
              <p className="muted"><b>第三步 · 自评</b>这次复习的掌握程度（决定加练节奏）：</p>
              <div className="seg">
                <button className="btn" disabled={busy} onClick={() => void api.completeReview(dueReview.id, 'good').then(() => onReviewDone?.())}>记得牢</button>
                <button className="btn ghost" disabled={busy} onClick={() => void api.completeReview(dueReview.id, 'fuzzy').then(() => onReviewDone?.())}>有些模糊</button>
                <button className="btn ghost" disabled={busy} onClick={() => void api.completeReview(dueReview.id, 'forgot').then(() => onReviewDone?.())}>基本忘了</button>
              </div>
              <p className="muted tiny">记得牢 → 按四时机原计划；有些模糊 → 3 天后加练；基本忘了 → 明天加练。</p>
            </>
          )}
          <button className="btn ghost small" onClick={() => onReviewDone?.()}>稍后再复习</button>
        </div>
      )}

      {askQuote !== null ? (
        <div className="coach-ask">
          <div className="ask-quote">「{askQuote.slice(0, 120)}{askQuote.length > 120 ? '…' : ''}」</div>
          {!llm?.configured && (
            <div className="coach-hint">
              未配置 LLM，还不能追问。在 <code>app/data/llm.json</code> 写入：
              <pre>{`{
  "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
  "apiKey": "你的-key",
  "model": "glm-4-flash"
}`}</pre>
              （或设环境变量 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL），保存后重启阅读台。
            </div>
          )}
          <div className="ask-chips">
            {ASK_TYPES.map(t => (
              <button key={t.key} className={`chip ${askType === t.key ? 'on' : ''}`}
                disabled={busy || !llm?.configured}
                onClick={() => { setAskType(t.key); void ask(t.key) }}>
                {t.label}
              </button>
            ))}
          </div>
          <div className="ask-custom">
            <input placeholder="或者问点别的…" value={customQ} onChange={e => setCustomQ(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && customQ.trim()) { void ask('custom', customQ.trim()); setCustomQ('') } }} />
            <button className="btn small" disabled={busy || !llm?.configured || !customQ.trim()}
              onClick={() => { void ask('custom', customQ.trim()); setCustomQ('') }}>问</button>
          </div>
          {busy && <div className="ask-busy">思考中…</div>}
          {qa.map((x, i) => (
            <div key={i} className="qa">
              <div className="qa-q">❓ {x.q}</div>
              <div className="qa-a">{x.a}</div>
            </div>
          ))}
          <button className="btn ghost small back" onClick={onClose}>返回教练</button>
        </div>
      ) : (
        <div className="coach-stage">
          {coach.stage === '未开读' && (
            <div>
              <h4>开读仪式 · 阅读动机</h4>
              <p className="muted">拿到书，先在第一个空白页写动机。三种类型：获得行动指导 / 获得精神力量 / 满足认知需求。有几条写几条，一行一条。</p>
              <textarea rows={4} placeholder={'比如：\n想搞清楚为什么读了很多书却记不住\n完善我的阅读方法知识体系'}
                value={motivation} onChange={e => setMotivation(e.target.value)} />
              <button className="btn" disabled={busy} onClick={() => void saveMotivation()}>
                写好了，进入速读 →
              </button>
              <button className="btn ghost small" onClick={onClose}>暂时跳过（教练不打扰阅读）</button>
            </div>
          )}

          {coach.stage === '速读期' && (
            <div>
              <h4>速读七步（{checked}/7）</h4>
              {SPEED_STEPS.map((s, i) => (
                <label key={i} className="step" onClick={() => void toggleStep(i)}>
                  <input type="checkbox" readOnly checked={!!coach.checklist[i]} />
                  <span className={coach.checklist[i] ? 'done' : ''}>{s}</span>
                </label>
              ))}
              <div className="judge">
                <p className="muted">速读完成，回答判定卡：这本书值得启用精读流程吗？</p>
                <button className="btn" onClick={() => void patch({ stage: '精读期' })}>值得精读 →</button>
                <button className="btn ghost" onClick={() => void patch({ stage: '已速读' })}>不值得</button>
              </div>
            </div>
          )}

          {coach.stage === '精读期' && (
            <div>
              <h4>正在精读</h4>
              <p className="muted">当前：{chapter || '（未定位）'}</p>
              <p className="muted">本章标注：{chapterMarks} 条 {chapterMarks === 0 && '—— 划一段试试，九要素见 ch01'}</p>
              {redCount > 0 && (
                <p className="muted red-light">🚦 红灯 {redCount} 处——这些地方完全没懂，去 03 的「任何疑问」区提问，或找一本辅助书降门槛。</p>
              )}
              <ul className="muted tips">
                <li>第一遍只管找九要素，放弃"我要记住"</li>
                <li>抽象概念必做联想发散；强烈情绪必捕捉</li>
                <li>章节读完 → 「导图」页签提取关键词</li>
              </ul>
              <button className="btn ghost" onClick={() => {
                if (confirm('确认读完本书？进入输出期（读书文章）。铁律 4：读完必须写。')) void patch({ stage: '输出期' })
              }}>标记读完 → 输出期</button>
            </div>
          )}

          {coach.stage === '输出期' && (
            <div>
              <h4>读书文章 · 收获公式</h4>
              <p className="muted">旧的我（障碍点卡点）＋ 具体启发点 ＝ 新的我（新观念、新方法、可落地的行动）</p>
              <p className="muted">写作四选一：清单式 / 只抓一个要点 / 提问-回答 / 结合时事解释现象。</p>
              <button className="btn" onClick={() => void api.openNotesDir(bookId)}>打开笔记夹写 04-读书文章</button>
              <button className="btn ghost" onClick={onWrite04}>台内写 04 →</button>
              {!c3
                ? <button className="btn ghost" onClick={() => setC3({ step: 0, oldMe: '', spark: '', newMe: '' })}>三问陪写 →</button>
                : (
                  <div className="c3">
                    {c3.step === 0 && (
                      <C3Step tip="读这本书之前，你的障碍点 / 卡点是什么？联想发散到具体情境。（旧的我）"
                        value={c3.oldMe} onNext={v => setC3({ ...c3, oldMe: v, step: 1 })} />
                    )}
                    {c3.step === 1 && (
                      <C3Step tip="哪个金句、故事案例或核心概念最打动你？（启发点）"
                        value={c3.spark} onNext={v => setC3({ ...c3, spark: v, step: 2 })} />
                    )}
                    {c3.step === 2 && (
                      <C3Step tip="旧的我 ＋ 启发点 ＝ 新的我：你获得了什么新观念、新方法或可落地的行动？"
                        value={c3.newMe} onNext={v => setC3({ ...c3, newMe: v, step: 3 })} />
                    )}
                    {c3.step === 3 && (
                      <div>
                        <p className="muted">三问完成！将写入 04-读书文章 的收获公式：</p>
                        <pre className="c3-preview">{`旧的我：${c3.oldMe || '（待写）'}\n启发点：${c3.spark || '（待写）'}\n新的我：${c3.newMe || '（待写）'}`}</pre>
                        <button className="btn" onClick={() => void api.outputDraft(bookId, c3).then(() => { setC3(null); setErr('已写入 04-读书文章 ✓') })}>
                          写入 04-读书文章
                        </button>
                        <button className="btn ghost small" onClick={() => setC3(null)}>取消</button>
                      </div>
                    )}
                  </div>
                )}
              <button className="btn ghost small" onClick={() => void patch({ stage: '精读期' })}>回到精读</button>
            </div>
          )}

          {coach.stage === '已速读' && (
            <div>
              <p className="muted">已判定不值得精读。随时可以反悔——速读时圈过的重点还在。</p>
              <button className="btn ghost" onClick={() => void patch({ stage: '精读期' })}>重新精读</button>
            </div>
          )}
        </div>
      )}
    </aside>
  )
}
