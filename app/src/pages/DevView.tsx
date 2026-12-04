import { useEffect, useState } from 'react'
import { TOKENS, defaultsFor, loadThemeState, saveThemeState, applyTheme, type Mode, type ThemeState } from '../theme'

export default function DevView({ onBack }: { onBack: () => void }) {
  const [state, setState] = useState<ThemeState>(() => loadThemeState())

  useEffect(() => {
    applyTheme(state.mode, state.colors)
    saveThemeState(state)
  }, [state])

  const setColor = (key: string, value: string) => {
    setState(prev => {
      const next: ThemeState = {
        ...prev,
        colors: { ...prev.colors, [prev.mode]: { ...prev.colors[prev.mode], [key]: value } },
      }
      return next
    })
  }

  const setMode = (mode: Mode) => setState(prev => ({ ...prev, mode }))

  const reset = () => setState(prev => ({
    ...prev,
    colors: { ...prev.colors, [prev.mode]: defaultsFor(prev.mode) },
  }))

  const cur = state.colors[state.mode] ?? defaultsFor(state.mode)
  const isCustom = TOKENS.some(t => cur[t.key] !== (state.mode === 'dark' ? t.dark : t.light))

  return (
    <div className="dev">
      <header className="dev-head">
        <button className="btn ghost" onClick={onBack}>← 书架</button>
        <h1>开发者视图 <span className="sub">全局配色实时调色 · 主页面所有元素</span></h1>
        <div className="actions">
          <div className="seg">
            <button className={state.mode === 'dark' ? 'on' : ''} onClick={() => setMode('dark')}>🌙 暗色</button>
            <button className={state.mode === 'light' ? 'on' : ''} onClick={() => setMode('light')}>☀️ 亮色</button>
          </div>
          {isCustom && <button className="mini" onClick={reset}>恢复{state.mode === 'dark' ? '暗' : '亮'}色默认</button>}
        </div>
      </header>

      <div className="dev-body">
        <section className="dev-panel">
          <h2>颜色令牌</h2>
          {TOKENS.map(t => {
            const modeDefault = state.mode === 'dark' ? t.dark : t.light
            const isCustom = cur[t.key] !== modeDefault
            return (
              <div key={t.key} className="token-row">
                <span className="token-chip" style={{ background: cur[t.key] }} />
                <div className="token-info">
                  <div className="token-label">{t.label} <code>{t.key}</code></div>
                  <div className="token-usage">{t.usage}</div>
                </div>
                <input type="color" value={cur[t.key]} onChange={e => setColor(t.key, e.target.value)} />
                <input type="text" className="token-hex" value={cur[t.key]}
                  onChange={e => { const v = e.target.value.trim(); if (/^#[0-9a-fA-F]{0,6}$/.test(v)) setColor(t.key, v) }} />
                <button className={`mini ${isCustom ? '' : 'off'}`} disabled={!isCustom} title="恢复该颜色默认值"
                  onClick={() => setColor(t.key, modeDefault)}>↺</button>
              </div>
            )
          })}
          <p className="dev-note">所有修改实时应用到整个阅读台并自动保存（本地存储 <code>rd-theme</code>）；暗色 / 亮色各存一套，互不影响。</p>
        </section>

        <section className="dev-panel">
          <h2>实时预览</h2>
          <div className="dev-preview">
            <div className="pv-head">
              <span className="pv-back">← 书架</span>
              <span className="pv-title">被讨厌的勇气：自我启发之父</span>
              <span className="pct">42%</span>
              <span className="pv-btn">🔖 书签</span>
              <span className="pv-btn pv-acc">🧭 教练</span>
            </div>
            <div className="pv-main">
              <div className="pv-side">
                <div className="pv-tabs">
                  <span className="on">目录</span><span>标注 (3)</span><span>书签</span><span>导图</span><span>检索</span>
                </div>
                <div className="pv-toc on-item">第一章 · 一张愤怒的脸</div>
                <div className="pv-toc">第二章 · 电影的主角与配角</div>
                <div className="pv-mark">
                  <div className="pv-mark-top"><span className="pv-badge el">金句收集</span><span>第1章</span></div>
                  <div className="pv-quote">系统 1 在觉察到这幅画后，会立刻给 Brown 这个姓氏加上一层不祥的感觉……</div>
                  <div className="pv-note">💭 联想发散：像第一印象的启动效应</div>
                </div>
              </div>
              <div className="pv-page">
                <p>这里是正文预览区。当前配色应用于全站：这段文字的颜色是 <b>正文文字</b>，背后是 <b>页面背景</b>，卡片底色是 <b>卡片背景</b>。</p>
                <p>调整左侧色板时，本预览区与整个阅读台同步变化——包括阅读页侧栏、教练抽屉、书架与弹层。</p>
                <div className="pv-controls">
                  <button className="pv-btn pv-acc-solid">保存</button>
                  <button className="pv-btn">取消</button>
                  <button className="pv-btn pv-danger">删除</button>
                </div>
                <div className="pv-error">⚠ 示例错误提示：PDF 渲染失败（第 1 页）</div>
                <div className="pv-toast">已读完「第1章」— 提取关键词，做这章的导图分支了吗？</div>
              </div>
            </div>
          </div>
          <p className="dev-note">预览组件与真实页面共用同一组 CSS 变量——所见即所得。</p>
        </section>
      </div>
    </div>
  )
}
