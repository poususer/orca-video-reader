import type { ResolvedLang } from './i18n'

export const MAX_VISIBLE_PLATFORM_CHIPS = 3
export const READER_MODEL_AUTO = '__auto__'
export const PAGE_SIZE = 100

export const PLATFORM_TIE_ORDER = [
  'bilibili',
  'youtube',
  'douyin',
  'x',
  'tiktok',
  'xiaohongshu',
  'weibo',
  'vimeo',
  'webvideo',
  'other'
]

export const ASR_PRESETS = [
  {
    id: 'siliconflow',
    provider: 'openai' as const,
    labelZh: '硅基流动 SiliconFlow',
    labelEn: 'SiliconFlow',
    apiBase: 'https://api.siliconflow.cn/v1',
    model: 'FunAudioLLM/SenseVoiceSmall',
    models: ['FunAudioLLM/SenseVoiceSmall', 'TeleAI/TeleSpeechASR'],
    keyHintZh: '粘贴 API Key（sk-...）',
    keyHintEn: 'API Key (sk-...)'
  },
  {
    id: 'dashscope',
    provider: 'dashscope' as const,
    labelZh: '阿里云百炼 DashScope',
    labelEn: 'Alibaba DashScope',
    apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen3-asr-flash',
    models: ['qwen3-asr-flash', 'paraformer-v2', 'paraformer-realtime-v2'],
    keyHintZh: '粘贴 DashScope API Key（sk-...）',
    keyHintEn: 'DashScope API Key (sk-...)'
  },
  {
    id: 'volcengine',
    provider: 'volcengine' as const,
    labelZh: '火山引擎豆包 ASR',
    labelEn: 'Volcengine Doubao ASR',
    apiBase: 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash',
    model: 'volc.bigasr.auc_turbo',
    models: ['volc.bigasr.auc_turbo', 'volc.bigasr.auc'],
    keyHintZh: '格式：AppID:AccessToken',
    keyHintEn: 'Format: AppID:AccessToken'
  },
  {
    id: 'deepgram',
    provider: 'deepgram' as const,
    labelZh: 'Deepgram',
    labelEn: 'Deepgram',
    apiBase: 'https://api.deepgram.com/v1',
    model: 'nova-3',
    models: ['nova-3', 'nova-2', 'whisper-large'],
    keyHintZh: '粘贴 Deepgram API Key',
    keyHintEn: 'Deepgram API Key'
  },
  {
    id: 'groq',
    provider: 'openai' as const,
    labelZh: 'Groq',
    labelEn: 'Groq',
    apiBase: 'https://api.groq.com/openai/v1',
    model: 'whisper-large-v3-turbo',
    models: ['whisper-large-v3-turbo', 'whisper-large-v3', 'distil-whisper-large-v3-en'],
    keyHintZh: '粘贴 Groq API Key（gsk_...）',
    keyHintEn: 'Groq API Key (gsk_...)'
  },
  {
    id: 'openai',
    provider: 'openai' as const,
    labelZh: 'OpenAI',
    labelEn: 'OpenAI',
    apiBase: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini-transcribe',
    models: ['gpt-4o-mini-transcribe', 'gpt-4o-transcribe', 'whisper-1'],
    keyHintZh: '粘贴 OpenAI API Key（sk-...）',
    keyHintEn: 'OpenAI API Key (sk-...)'
  },
  {
    id: 'fireworks',
    provider: 'openai' as const,
    labelZh: 'Fireworks AI',
    labelEn: 'Fireworks AI',
    apiBase: 'https://audio-turbo.us-virginia-1.direct.fireworks.ai/v1',
    model: 'whisper-v3-turbo',
    models: ['whisper-v3-turbo', 'whisper-v3'],
    keyHintZh: '粘贴 Fireworks API Key',
    keyHintEn: 'Fireworks API Key'
  },
  {
    id: 'custom',
    provider: 'openai' as const,
    labelZh: '自定义接口',
    labelEn: 'Custom API',
    apiBase: '',
    model: '',
    models: ['whisper-1', 'FunAudioLLM/SenseVoiceSmall'],
    keyHintZh: '粘贴 API Key',
    keyHintEn: 'API Key'
  }
] as const

export const READER_HTTP_PRESETS = [
  { id: 'siliconflow', labelZh: '硅基流动 SiliconFlow', labelEn: 'SiliconFlow', apiBase: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' },
  { id: 'dashscope', labelZh: '阿里云百炼 DashScope', labelEn: 'Alibaba DashScope', apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-turbo' },
  { id: 'deepseek', labelZh: 'DeepSeek', labelEn: 'DeepSeek', apiBase: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'openai', labelZh: 'OpenAI', labelEn: 'OpenAI', apiBase: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'ollama', labelZh: '本机 Ollama', labelEn: 'Local Ollama', apiBase: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
  { id: 'custom', labelZh: '自定义接口', labelEn: 'Custom API', apiBase: '', model: '' }
] as const

export function normalizeSourceType(raw?: string): string {
  const s = String(raw || '').trim().toLowerCase()
  return !s || s === '-' || s === 'unknown' ? 'other' : s
}

export function detectAsrPreset(apiBase: string): string {
  const b = String(apiBase || '').trim().replace(/\/+$/, '')
  return ASR_PRESETS.find((p) => p.apiBase && p.apiBase === b)?.id || 'custom'
}

export function detectReaderPreset(apiBase: string): string {
  const b = String(apiBase || '').trim().replace(/\/+$/, '')
  return READER_HTTP_PRESETS.find((p) => p.apiBase && p.apiBase === b)?.id || 'custom'
}

const PLATFORM_LABELS: Record<string, { shortZh: string; shortEn: string; fullZh: string; fullEn: string }> = {
  bilibili: { shortZh: 'B站', shortEn: 'Bilibili', fullZh: 'B站', fullEn: 'Bilibili' },
  douyin: { shortZh: '抖音', shortEn: 'Douyin', fullZh: '抖音', fullEn: 'Douyin' },
  youtube: { shortZh: 'YouTube', shortEn: 'YouTube', fullZh: 'YouTube', fullEn: 'YouTube' },
  x: { shortZh: 'X', shortEn: 'X', fullZh: 'X / Twitter', fullEn: 'X / Twitter' },
  tiktok: { shortZh: 'TikTok', shortEn: 'TikTok', fullZh: 'TikTok', fullEn: 'TikTok' },
  xiaohongshu: { shortZh: '小红书', shortEn: 'RedNote', fullZh: '小红书', fullEn: 'Xiaohongshu' },
  weibo: { shortZh: '微博', shortEn: 'Weibo', fullZh: '微博', fullEn: 'Weibo' },
  vimeo: { shortZh: 'Vimeo', shortEn: 'Vimeo', fullZh: 'Vimeo', fullEn: 'Vimeo' },
  webvideo: { shortZh: '网页', shortEn: 'Web', fullZh: '网页视频', fullEn: 'Web Video' },
  other: { shortZh: '其他', shortEn: 'Other', fullZh: '其他', fullEn: 'Other' }
}

export function platformShortLabel(sourceType: string, lang: ResolvedLang = 'zh'): string {
  const id = normalizeSourceType(sourceType)
  const entry = PLATFORM_LABELS[id]
  if (entry) return lang === 'en' ? entry.shortEn : entry.shortZh
  return id.charAt(0).toUpperCase() + id.slice(1)
}

export function platformLabel(sourceType: string, route?: string, lang: ResolvedLang = 'zh'): string {
  if (sourceType === 'douyin' && route === 'subtitle') {
    return lang === 'en' ? 'Douyin · Bilibili Sub' : '抖音 · 匹配B站字幕'
  }
  const entry = PLATFORM_LABELS[normalizeSourceType(sourceType)]
  if (entry) return lang === 'en' ? entry.fullEn : entry.fullZh
  return sourceType || (lang === 'en' ? 'Other' : '其他')
}
