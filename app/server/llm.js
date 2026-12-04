// LLM 适配层：OpenAI 兼容协议（GLM / DeepSeek / OpenAI / Ollama 等均可）
// 配置优先级：app/data/llm.json > 环境变量 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

export async function loadLlmConfig(DATA_DIR) {
  let cfg = {}
  try {
    cfg = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'llm.json'), 'utf8'))
  } catch { /* 未提供配置文件 */ }
  const config = {
    baseUrl: cfg.baseUrl || process.env.LLM_BASE_URL || '',
    apiKey: cfg.apiKey || process.env.LLM_API_KEY || '',
    model: cfg.model || process.env.LLM_MODEL || '',
  }
  return { ...config, configured: !!(config.baseUrl && config.apiKey && config.model) }
}

export async function chat(config, messages) {
  const res = await fetch(`${config.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({ model: config.model, messages, temperature: 0.4 }),
  })
  if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const data = await res.json()
  return data.choices?.[0]?.message?.content ?? ''
}

/** 海绵阅读法教练 system prompt：口径锚定技能库（cheatsheet + 精读方法） */
export async function buildCoachSystemPrompt() {
  let cheatsheet = ''
  try {
    cheatsheet = await fs.readFile(
      path.join(os.homedir(), '.agents', 'skills', 'li-xiaomo-sponge-reading', 'cheatsheet.md'),
      'utf8',
    )
  } catch { /* 技能库缺失时用通用口径 */ }
  return `你是"海绵阅读法"阅读教练，方法论来自李小墨《海绵阅读法：如何吸收一本书的精华》。你的任务是在读者阅读时回答追问，帮助他们深度理解和内化，而不是代替他们思考。
要求：
- 用中文，直接、简练、可操作，每次回答不超过 250 字
- 尽量引用方法论里的原话口径（如"联想发散""红绿灯思考法""用三遍原则""洞见时刻"）
- 多用提问引导读者自己想，答案之后给 1 个追问
${cheatsheet ? `\n以下是方法论速查表，口径以此为准：\n${cheatsheet.slice(0, 4000)}` : ''}`
}

export function buildAskMessages(systemPrompt, { bookTitle, chapter, quote, qtype, question }) {
  const typeGuide = {
    explain: '请用大白话解释这段在讲什么，指出它和本章主题的关系。',
    concept: '请指出这段涉及的核心概念（如有），给出书中式的定义，并说明为什么重要。',
    associate: '请做"联想发散"示范：举 2 个书外的具体例子（生活/工作/历史/新闻）帮助理解这段，然后反过来让读者举 1 个自己的例子。',
    traffic: '请做"红绿灯审查"：区分这段里的事实与观点，检查论据效力、推理逻辑、作者立场和情绪影响，给出你审慎的判断。',
    action: '请做"行动转化"：按"用三遍"原则，给出把这段启发落地为行动的 3 个具体建议（贴合普通读者的生活工作场景）。',
    custom: '',
  }
  const user = `书名：《${bookTitle}》${chapter ? `\n当前章节：${chapter}` : ''}
读者划选的原文：
"""${quote.slice(0, 1200)}"""
${typeGuide[qtype] || ''}${qtype === 'custom' && question ? `\n读者的具体问题：${question}` : ''}`
  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: user },
  ]
}
