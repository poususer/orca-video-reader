import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Code,
  CodeView,
  Collapsible,
  derived,
  EmptyState,
  Heading,
  IconButton,
  Image,
  Input,
  Link,
  List,
  ListItem,
  Markdown,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import type { LibraryItemSummary, ReaderMode, StatusOutput, UnderstandOutput } from './protocol'
import { getMessages, resolveUiLang, type ResolvedLang, type UiLanguagePref } from './i18n'

type TabId = 'fetch' | 'library' | 'auth'
type PlatformFilter = 'all' | string
type PreviewView = 'cleaned' | 'digest' | 'raw'

const MAX_CHIPS_WITHOUT_OVERFLOW = 3
const MAX_CHIPS_WITH_OVERFLOW = 2
const MORE_PLATFORM_NONE = '__more__'
const PLATFORM_TIE_ORDER = [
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

function normalizeSourceType(raw?: string): string {
  const s = String(raw || '').trim().toLowerCase()
  if (!s || s === '-' || s === 'unknown') return 'other'
  return s
}

const activeTab = atom<TabId>('tab', 'fetch', { persist: 'plugin' })
const statusAtom = atom<StatusOutput | null>(null)
const urlInput = atom('')
const forceAsrAtom = atom(false)
const fetching = atom(false)
const fetchResult = atom<UnderstandOutput | null>(null)

const searchQuery = atom('')
const platformFilter = atom<PlatformFilter>('all')
const allItemsAtom = atom<LibraryItemSummary[]>([])
/** Available platforms derived from actual library contents, ordered by item count descending. */
const platformStatsAtom = derived<{ id: string; count: number }[]>(() => {
  const counts = new Map<string, number>()
  for (const item of read(allItemsAtom)) {
    const id = normalizeSourceType(item.sourceType)
    counts.set(id, (counts.get(id) || 0) + 1)
  }
  return Array.from(counts.entries())
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count
      const ia = PLATFORM_TIE_ORDER.indexOf(a.id)
      const ib = PLATFORM_TIE_ORDER.indexOf(b.id)
      const ra = ia === -1 ? PLATFORM_TIE_ORDER.length : ia
      const rb = ib === -1 ? PLATFORM_TIE_ORDER.length : ib
      if (ra !== rb) return ra - rb
      return a.id.localeCompare(b.id)
    })
})
/** Platform filter and search run in memory: zero IPC, instant on every click and keystroke. */
const itemsAtom = derived<LibraryItemSummary[]>(() => {
  const all = read(allItemsAtom)
  const platform = read(platformFilter)
  const q = read(searchQuery).trim().toLowerCase()
  return all.filter((item) => {
    if (platform !== 'all' && normalizeSourceType(item.sourceType) !== platform) {
      return false
    }
    if (!q) return true
    return `${item.title}\n${item.author}\n${item.sourceUrl}`.toLowerCase().includes(q)
  })
})
const dedupeTip = atom('')
const removeTip = atom('')
const pendingRemove = atom<string | null>(null)
const selectedRef = atom<string | null>(null)
const previewAtom = atom<{
  id: string
  title: string
  author: string
  sourceType: string
  route: string
  path: string
  sourceUrl: string
  view: PreviewView
  hasDigest: boolean
  totalLines: number
  content: string
  cleanedContent: string
  digestContent: string
  rawContent: string
  injectionFlagged: boolean
  injectionLines: number[]
} | null>(null)

const uiLangPrefAtom = atom<UiLanguagePref>('auto')
const resolvedLangAtom = derived<ResolvedLang>(() => resolveUiLang(read(uiLangPrefAtom)))
const readModeAtom = atom<'auto' | 'direct' | 'worker'>('auto')
const thresholdInputAtom = atom('5000')
const douyinMatchAtom = atom(true)
const fetchCommentsAtom = atom(false)
const fetchDanmakuAtom = atom(false)
const ASR_PRESETS = [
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

function detectAsrPreset(apiBase: string): string {
  const b = String(apiBase || '').trim().replace(/\/+$/, '')
  const hit = ASR_PRESETS.find((p) => p.apiBase && p.apiBase === b)
  return hit ? hit.id : 'custom'
}

const READER_HTTP_PRESETS = [
  { id: 'siliconflow', labelZh: '硅基流动 SiliconFlow', labelEn: 'SiliconFlow', apiBase: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' },
  { id: 'dashscope', labelZh: '阿里云百炼 DashScope', labelEn: 'Alibaba DashScope', apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-turbo' },
  { id: 'deepseek', labelZh: 'DeepSeek', labelEn: 'DeepSeek', apiBase: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'openai', labelZh: 'OpenAI', labelEn: 'OpenAI', apiBase: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'ollama', labelZh: '本机 Ollama', labelEn: 'Local Ollama', apiBase: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
  { id: 'custom', labelZh: '自定义接口', labelEn: 'Custom API', apiBase: '', model: '' }
] as const

function detectReaderPreset(apiBase: string): string {
  const b = String(apiBase || '').trim().replace(/\/+$/, '')
  const hit = READER_HTTP_PRESETS.find((p) => p.apiBase && p.apiBase === b)
  return hit ? hit.id : 'custom'
}

const asrModeAtom = atom<'auto' | 'cloud' | 'local'>('auto')
const asrProviderAtom = atom<'openai' | 'dashscope' | 'deepgram' | 'volcengine'>('openai')
const asrApiBaseAtom = atom('https://api.siliconflow.cn/v1')
const asrModelAtom = atom('FunAudioLLM/SenseVoiceSmall')
const asrModelsAtom = atom<string[]>([])
const asrModelsBusyAtom = atom(false)
const asrModelsTipAtom = atom('')
const asrApiKeyInputAtom = atom('')
const hasAsrApiKeyAtom = atom(false)
const asrApiKeyMaskedAtom = atom('')
const asrApiKeysMaskedAtom = atom<Record<string, string>>({})
const readerModeAtom = atom<ReaderMode>('off')
const READER_MODEL_AUTO = '__auto__'
const readerModelAtom = atom('')
const readerModelsAtom = atom<string[]>([])
const readerModelsBusyAtom = atom(false)
const readerModelsTipAtom = atom('')
const readerApiBaseAtom = atom('')
const readerReuseAsrAtom = atom(true)
const readerApiKeyInputAtom = atom('')
const hasReaderApiKeyAtom = atom(false)
const readerApiKeyMaskedAtom = atom('')
const readerApiKeysMaskedAtom = atom<Record<string, string>>({})
const distillingAtom = atom(false)
const distillTipAtom = atom<{ ok: boolean; text: string } | null>(null)
const settingsSavedTip = atom('')
const mcpBusyBotAtom = atom<string | null>(null)
const mcpTipAtom = atom<{ ok: boolean; text: string } | null>(null)
const asrInstallingAtom = atom(false)
const asrInstallTipAtom = atom<{ ok: boolean; text: string } | null>(null)

const qrState = atom<{
  qrcodeKey: string
  qrImageSrc: string
  qrAscii: string
  qrPageUrl: string
  statusText: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
} | null>(null)
const busyAuth = atom(false)

function platformShortLabel(sourceType: string, lang: ResolvedLang = 'zh'): string {
  const id = normalizeSourceType(sourceType)
  if (id === 'bilibili') return lang === 'en' ? 'Bilibili' : 'B站'
  if (id === 'douyin') return lang === 'en' ? 'Douyin' : '抖音'
  if (id === 'youtube') return 'YouTube'
  if (id === 'x') return 'X'
  if (id === 'tiktok') return 'TikTok'
  if (id === 'xiaohongshu') return lang === 'en' ? 'RedNote' : '小红书'
  if (id === 'weibo') return lang === 'en' ? 'Weibo' : '微博'
  if (id === 'vimeo') return 'Vimeo'
  if (id === 'webvideo') return lang === 'en' ? 'Web' : '网页'
  if (id === 'other') return lang === 'en' ? 'Other' : '其他'
  return id.charAt(0).toUpperCase() + id.slice(1)
}

function platformLabel(sourceType: string, route?: string, lang: ResolvedLang = 'zh'): string {
  if (sourceType === 'bilibili') return lang === 'en' ? 'Bilibili' : 'B站'
  if (sourceType === 'douyin') {
    if (lang === 'en') return route === 'subtitle' ? 'Douyin · Bilibili Sub' : 'Douyin'
    return route === 'subtitle' ? '抖音 · 匹配B站字幕' : '抖音'
  }
  if (sourceType === 'youtube') return 'YouTube'
  if (sourceType === 'x') return 'X / Twitter'
  if (sourceType === 'tiktok') return 'TikTok'
  if (sourceType === 'xiaohongshu') return lang === 'en' ? 'Xiaohongshu' : '小红书'
  if (sourceType === 'weibo') return lang === 'en' ? 'Weibo' : '微博'
  if (sourceType === 'vimeo') return 'Vimeo'
  if (sourceType === 'webvideo') return lang === 'en' ? 'Web Video' : '网页视频'
  return sourceType || (lang === 'en' ? 'Other' : '其他')
}

function itemSubtitle(item: LibraryItemSummary, lang: ResolvedLang): string {
  const m = getMessages(lang)
  const parts: string[] = []
  if (item.author) parts.push(item.author)
  parts.push(platformLabel(item.sourceType, item.route, lang))
  if (item.wordCount > 0) parts.push(m.wordsUnit(item.wordCount))
  if (item.hasDigest) parts.push(m.digestedTag)
  return parts.join(' · ')
}

function hostOf(url: string): string {
  const m = /^https?:\/\/([^/?#]+)/i.exec(url)
  return m ? m[1].replace(/^www\./, '') : ''
}

async function refreshAll(): Promise<void> {
  const [st, lib] = await Promise.all([
    plugin.request('status.get'),
    plugin.request('library.list', { limit: 200 })
  ])
  set(statusAtom, st)
  set(allItemsAtom, lib.items)
  const activePlatform = read(platformFilter)
  if (
    activePlatform !== 'all' &&
    !lib.items.some((item) => normalizeSourceType(item.sourceType) === activePlatform)
  ) {
    set(platformFilter, 'all')
  }
  if (st?.asrInstallState) {
    const m = getMessages(resolveUiLang((st.settings?.uiLanguage as UiLanguagePref) || 'auto'))
    set(asrInstallingAtom, st.asrInstallState.status === 'running')
    if (st.asrInstallState.status === 'done') {
      set(asrInstallTipAtom, { ok: true, text: m.tipAsrInstallDone })
    } else if (st.asrInstallState.status === 'error') {
      set(asrInstallTipAtom, { ok: false, text: st.asrInstallState.message || m.tipAsrInstallFail })
    }
  }
  if (st?.settings) {
    set(uiLangPrefAtom, (st.settings.uiLanguage as UiLanguagePref) || 'auto')
    set(readModeAtom, st.settings.readMode)
    set(thresholdInputAtom, String(st.settings.workerThresholdChars))
    set(douyinMatchAtom, st.settings.douyinMatchBilibili !== false)
    set(fetchCommentsAtom, st.settings.fetchComments === true)
    set(fetchDanmakuAtom, st.settings.fetchDanmaku === true)
    set(asrModeAtom, st.settings.asrMode || 'auto')
    set(asrProviderAtom, st.settings.asrProvider || 'openai')
    set(asrApiBaseAtom, st.settings.asrApiBase || 'https://api.siliconflow.cn/v1')
    set(asrModelAtom, st.settings.asrModel || 'FunAudioLLM/SenseVoiceSmall')
    set(hasAsrApiKeyAtom, Boolean(st.settings.hasAsrApiKey))
    set(asrApiKeyMaskedAtom, st.settings.asrApiKeyMasked || '')
    set(asrApiKeysMaskedAtom, st.settings.asrApiKeysMasked || {})
    set(readerModeAtom, (st.settings.readerMode as ReaderMode) || 'off')
    set(readerModelAtom, st.settings.readerModel || '')
    set(readerApiBaseAtom, st.settings.readerApiBase || '')
    set(readerReuseAsrAtom, st.settings.readerReuseAsrKey !== false)
    set(hasReaderApiKeyAtom, Boolean(st.settings.hasReaderApiKey))
    set(readerApiKeyMaskedAtom, st.settings.readerApiKeyMasked || '')
    set(readerApiKeysMaskedAtom, st.settings.readerApiKeysMasked || {})
  }
}

async function saveReadSettings(patchOverride?: {
  uiLanguage?: UiLanguagePref
  readMode?: 'auto' | 'direct' | 'worker'
  douyinMatchBilibili?: boolean
  fetchComments?: boolean
  fetchDanmaku?: boolean
  asrMode?: 'auto' | 'cloud' | 'local'
  asrModel?: string
  readerMode?: ReaderMode
  readerModel?: string
  readerReuseAsrKey?: boolean
}): Promise<void> {
  const uiLanguage = patchOverride?.uiLanguage ?? read(uiLangPrefAtom)
  const mode = patchOverride?.readMode ?? read(readModeAtom)
  const matchBili = patchOverride?.douyinMatchBilibili ?? read(douyinMatchAtom)
  const comments = patchOverride?.fetchComments ?? read(fetchCommentsAtom)
  const danmaku = patchOverride?.fetchDanmaku ?? read(fetchDanmakuAtom)
  const asrMode = patchOverride?.asrMode ?? read(asrModeAtom)
  const asrModel = patchOverride?.asrModel ?? read(asrModelAtom)
  const readerMode = patchOverride?.readerMode ?? read(readerModeAtom)
  const readerModel = patchOverride?.readerModel ?? read(readerModelAtom)
  const readerReuseAsrKey = patchOverride?.readerReuseAsrKey ?? read(readerReuseAsrAtom)
  const threshold = Number(read(thresholdInputAtom))
  const apiKey = read(asrApiKeyInputAtom).trim()
  const readerApiKey = read(readerApiKeyInputAtom).trim()
  const patch: Record<string, any> = {
    uiLanguage,
    readMode: mode,
    douyinMatchBilibili: matchBili,
    fetchComments: comments,
    fetchDanmaku: danmaku,
    asrMode,
    asrProvider: read(asrProviderAtom),
    asrApiBase: read(asrApiBaseAtom).trim(),
    asrModel: asrModel.trim(),
    readerMode,
    readerModel: readerModel.trim(),
    readerApiBase: read(readerApiBaseAtom).trim(),
    readerReuseAsrKey
  }
  if (apiKey) patch.asrApiKey = apiKey
  if (readerApiKey) patch.readerApiKey = readerApiKey
  if (Number.isFinite(threshold) && threshold >= 500) {
    patch.workerThresholdChars = Math.round(threshold)
  }
  const res = await plugin.request('settings.update', patch)
  if (res.ok) {
    set(uiLangPrefAtom, (res.settings.uiLanguage as UiLanguagePref) || 'auto')
    set(readModeAtom, res.settings.readMode)
    set(thresholdInputAtom, String(res.settings.workerThresholdChars))
    set(douyinMatchAtom, res.settings.douyinMatchBilibili)
    set(fetchCommentsAtom, res.settings.fetchComments)
    set(fetchDanmakuAtom, res.settings.fetchDanmaku)
    set(asrModeAtom, res.settings.asrMode)
    set(asrProviderAtom, res.settings.asrProvider || 'openai')
    set(asrApiBaseAtom, res.settings.asrApiBase)
    set(asrModelAtom, res.settings.asrModel)
    set(hasAsrApiKeyAtom, Boolean(res.settings.hasAsrApiKey))
    set(asrApiKeyMaskedAtom, res.settings.asrApiKeyMasked || '')
    set(asrApiKeysMaskedAtom, res.settings.asrApiKeysMasked || {})
    set(readerModeAtom, (res.settings.readerMode as ReaderMode) || 'off')
    set(readerModelAtom, res.settings.readerModel || '')
    set(readerApiBaseAtom, res.settings.readerApiBase || '')
    set(readerReuseAsrAtom, res.settings.readerReuseAsrKey !== false)
    set(hasReaderApiKeyAtom, Boolean(res.settings.hasReaderApiKey))
    set(readerApiKeyMaskedAtom, res.settings.readerApiKeyMasked || '')
    set(readerApiKeysMaskedAtom, res.settings.readerApiKeysMasked || {})
    if (apiKey) set(asrApiKeyInputAtom, '')
    if (readerApiKey) set(readerApiKeyInputAtom, '')
    const m = getMessages(resolveUiLang((res.settings.uiLanguage as UiLanguagePref) || 'auto'))
    set(
      settingsSavedTip,
      apiKey ? m.savedKeyTip : (patchOverride?.readerMode ? m.readerSavedTip : m.savedThresholdTip(res.settings.workerThresholdChars))
    )
    await refreshAll()
  }
}

async function fetchReaderModels(modeOverride?: ReaderMode): Promise<void> {
  const mode = modeOverride ?? read(readerModeAtom)
  if (mode === 'off') {
    set(readerModelsAtom, [])
    set(readerModelsTipAtom, '')
    return
  }
  set(readerModelsBusyAtom, true)
  set(readerModelsTipAtom, '')
  try {
    const payload: { mode: ReaderMode; readerApiBase?: string; readerApiKey?: string; readerReuseAsrKey?: boolean } = {
      mode,
      readerReuseAsrKey: read(readerReuseAsrAtom)
    }
    const apiBase = read(readerApiBaseAtom).trim()
    if (apiBase) payload.readerApiBase = apiBase
    const apiKey = read(readerApiKeyInputAtom).trim()
    if (apiKey) payload.readerApiKey = apiKey
    const m = getMessages(read(resolvedLangAtom))
    const res = await plugin.request('reader.listModels', payload)
    if (res.ok) {
      set(readerModelsAtom, res.models || [])
      set(readerModelsTipAtom, m.tipModelsFetched((res.models || []).length))
    } else {
      set(readerModelsTipAtom, res.message || m.tipModelsFetchFail)
    }
  } catch (e: any) {
    const m = getMessages(read(resolvedLangAtom))
    set(readerModelsTipAtom, e?.message || m.tipModelsFetchFail)
  } finally {
    set(readerModelsBusyAtom, false)
  }
}

async function fetchAsrModels(): Promise<void> {
  set(asrModelsBusyAtom, true)
  set(asrModelsTipAtom, '')
  const m = getMessages(read(resolvedLangAtom))
  try {
    const payload: { asrProvider?: string; asrApiBase?: string; asrApiKey?: string } = {
      asrProvider: read(asrProviderAtom)
    }
    const apiBase = read(asrApiBaseAtom).trim()
    if (apiBase) payload.asrApiBase = apiBase
    const apiKey = read(asrApiKeyInputAtom).trim()
    if (apiKey) payload.asrApiKey = apiKey
    const res = await plugin.request('asr.listModels', payload)
    if (res.ok) {
      set(asrModelsAtom, res.models || [])
      set(asrModelsTipAtom, m.tipModelsFetched((res.models || []).length))
    } else {
      set(asrModelsTipAtom, res.message || m.tipModelsFetchFail)
    }
  } catch (e: any) {
    set(asrModelsTipAtom, e?.message || m.tipModelsFetchFail)
  } finally {
    set(asrModelsBusyAtom, false)
  }
}

async function runDistillCurrent(): Promise<void> {
  const cur = read(previewAtom)
  if (!cur || read(distillingAtom)) return
  set(distillingAtom, true)
  set(distillTipAtom, null)
  const m = getMessages(read(resolvedLangAtom))
  try {
    const res = await plugin.request('library.distill', { ref: cur.id }, { timeoutMs: 110_000 })
    set(distillTipAtom, {
      ok: res.ok,
      text: res.ok
        ? m.tipDistillDone(res.model || '', res.chars || 0)
        : (res.message || m.tipDistillFail)
    })
    if (res.ok) {
      await openPreview(cur.id, 'digest')
      await refreshAll()
    }
  } catch (e: any) {
    set(distillTipAtom, { ok: false, text: e?.message || m.tipDistillFail })
  } finally {
    set(distillingAtom, false)
  }
}

async function runUnderstand(forceAsr = false): Promise<void> {
  const source = read(urlInput).trim()
  if (!source) return
  set(fetching, true)
  set(fetchResult, null)
  try {
    const res = await plugin.request('video.understand', { source, forceAsr }, { timeoutMs: 120_000 })
    set(fetchResult, res)
    if (res.ok) {
      set(urlInput, '')
      await refreshAll()
    }
  } finally {
    set(fetching, false)
  }
}

function setPlatform(next: PlatformFilter): void {
  set(platformFilter, next)
}

function onSearchInput(nextQuery: string): void {
  set(searchQuery, nextQuery)
}

async function openPreview(ref: string, view?: PreviewView): Promise<void> {
  set(selectedRef, ref)
  set(pendingRemove, null)
  const res = await plugin.request('library.show', view ? { ref, view } : { ref })
  if (res.ok && res.content !== undefined) {
    const cleaned = res.cleanedContent ?? res.content
    const digest = res.digestContent ?? (res.hasDigest ? res.content : '')
    const raw = res.rawContent ?? res.content
    set(previewAtom, {
      id: res.id || ref,
      title: res.title || ref,
      author: res.author || '',
      sourceType: res.sourceType || '',
      route: res.route || '',
      path: res.path || '',
      sourceUrl: res.sourceUrl || '',
      view: res.view || 'cleaned',
      hasDigest: Boolean(res.hasDigest),
      totalLines: res.totalLines || 0,
      content: res.content,
      cleanedContent: cleaned,
      digestContent: digest,
      rawContent: raw,
      injectionFlagged: Boolean(res.injectionFlagged),
      injectionLines: Array.isArray(res.injectionLines) ? res.injectionLines : []
    })
  }
}

function switchPreviewView(nextView: PreviewView): void {
  const current = read(previewAtom)
  if (!current || current.view === nextView) return
  const nextContent =
    nextView === 'digest'
      ? current.digestContent
      : nextView === 'raw'
        ? current.rawContent
        : current.cleanedContent
  set(previewAtom, {
    ...current,
    view: nextView,
    content: nextContent,
    totalLines: nextContent ? nextContent.split(/\r?\n/).length : 0
  })
}

function closePreview(): void {
  set(selectedRef, null)
  set(previewAtom, null)
}

async function openFetchedResult(): Promise<void> {
  const res = read(fetchResult)
  set(activeTab, 'library')
  if (res?.archiveId) await openPreview(res.archiveId)
}

async function removeItem(item: LibraryItemSummary): Promise<void> {
  const m = getMessages(read(resolvedLangAtom))
  const res = await plugin.request('library.remove', { ref: item.id })
  set(pendingRemove, null)
  set(removeTip, res.ok ? m.tipRemoved(item.title) : res.message || m.tipRemoveFail)
  if (res.ok) await refreshAll()
}

async function runDedupe(): Promise<void> {
  const m = getMessages(read(resolvedLangAtom))
  set(dedupeTip, m.dedupeScanning)
  const res = await plugin.request('library.dedupe')
  set(dedupeTip, m.tipDedupeResult(res.removedCount ?? 0, res.keptCount ?? 0))
  await refreshAll()
}

async function startQrLogin(): Promise<void> {
  const m = getMessages(read(resolvedLangAtom))
  set(busyAuth, true)
  try {
    const res = await plugin.request('bili.qrStart', undefined, { timeoutMs: 25_000 })
    if (!res.ok || !res.qrcodeKey || (!res.qrAscii && !res.qrImageSrc && !res.qrPageUrl)) {
      set(qrState, {
        qrcodeKey: '',
        qrImageSrc: '',
        qrAscii: '',
        qrPageUrl: '',
        statusText: res.message || m.qrStartFail,
        tone: 'danger'
      })
      return
    }
    set(qrState, {
      qrcodeKey: res.qrcodeKey,
      qrImageSrc: res.qrImageSrc || '',
      qrAscii: res.qrAscii || '',
      qrPageUrl: res.qrPageUrl || '',
      statusText: m.qrScanHint,
      tone: 'accent'
    })
  } catch (e: any) {
    set(qrState, {
      qrcodeKey: '',
      qrImageSrc: '',
      qrAscii: '',
      qrPageUrl: '',
      statusText: e?.message || m.qrStartFail,
      tone: 'danger'
    })
  } finally {
    set(busyAuth, false)
  }
}

async function pollQrLogin(): Promise<void> {
  const current = read(qrState)
  if (!current?.qrcodeKey) return
  const m = getMessages(read(resolvedLangAtom))
  set(busyAuth, true)
  try {
    const res = await plugin.request('bili.qrPoll', { qrcodeKey: current.qrcodeKey }, { timeoutMs: 20_000 })
    if (res.status === 'confirmed') {
      set(qrState, {
        qrcodeKey: '',
        qrImageSrc: '',
        qrAscii: '',
        qrPageUrl: '',
        statusText: res.message,
        tone: 'success'
      })
      await refreshAll()
    } else if (res.status === 'expired' || res.status === 'error') {
      set(qrState, { ...current, statusText: res.message, tone: 'danger' })
    } else {
      set(qrState, { ...current, statusText: res.message, tone: 'warning' })
    }
  } catch (e: any) {
    set(qrState, { ...current, statusText: e?.message || m.qrPollFail, tone: 'danger' })
  } finally {
    set(busyAuth, false)
  }
}

async function logoutBili(): Promise<void> {
  set(busyAuth, true)
  try {
    await plugin.request('bili.logout')
    set(qrState, null)
    await refreshAll()
  } finally {
    set(busyAuth, false)
  }
}

async function registerMcpBot(botName: string): Promise<void> {
  const target = String(botName || '').trim()
  if (!target) return
  const m = getMessages(read(resolvedLangAtom))
  set(mcpBusyBotAtom, target)
  set(mcpTipAtom, null)
  try {
    const res = await plugin.request('mcp.registerBot', { botName: target })
    set(mcpTipAtom, { ok: res.ok, text: res.ok ? m.tipMcpConnected(target) : res.message })
    if (res.ok) await refreshAll()
  } finally {
    set(mcpBusyBotAtom, null)
  }
}

async function unregisterMcpBot(botName: string, toolName?: string): Promise<void> {
  const target = String(botName || '').trim()
  if (!target) return
  const m = getMessages(read(resolvedLangAtom))
  set(mcpBusyBotAtom, `rm:${target}`)
  set(mcpTipAtom, null)
  try {
    const res = await plugin.request('mcp.unregisterBot', { botName: target, toolName })
    set(mcpTipAtom, { ok: res.ok, text: res.ok ? m.tipMcpDisconnected(target) : res.message })
    if (res.ok) await refreshAll()
  } finally {
    set(mcpBusyBotAtom, null)
  }
}

async function registerAllMcpBots(): Promise<void> {
  const bots = read(statusAtom)?.mcp?.bots || []
  const pending = bots.filter((b) => !b.connected).map((b) => b.name)
  if (!pending.length) return
  const m = getMessages(read(resolvedLangAtom))
  set(mcpBusyBotAtom, '__ALL__')
  set(mcpTipAtom, null)
  try {
    const res = await plugin.request('mcp.registerAllBots', { botNames: pending })
    set(mcpTipAtom, { ok: res.ok, text: res.ok ? m.tipMcpConnectedAll(pending.length) : res.message })
    if (res.ok) await refreshAll()
  } finally {
    set(mcpBusyBotAtom, null)
  }
}

async function installOfflineAsr(): Promise<void> {
  const m = getMessages(read(resolvedLangAtom))
  set(asrInstallingAtom, true)
  set(asrInstallTipAtom, null)
  try {
    const res = await plugin.request('asr.installLocal')
    set(asrInstallTipAtom, {
      ok: res.ok,
      text: res.status === 'running' ? m.tipAsrInstallStart : (res.ok ? m.tipAsrInstallDone : res.message || m.tipAsrInstallFail)
    })
    if (res.status !== 'running') {
      set(asrInstallingAtom, false)
      if (res.ok) await refreshAll()
    }
  } catch (e: any) {
    set(asrInstallingAtom, false)
    set(asrInstallTipAtom, { ok: false, text: e?.message || m.tipAsrInstallFail })
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('library.changed', () => {
      void refreshAll()
    }),
    plugin.on('auth.changed', () => {
      void refreshAll()
    })
  )
  void refreshAll()
}

/** One archive row: the left side opens the detail, the delete button sits at the far right. */
function renderLibraryRow(item: LibraryItemSummary, confirming: boolean, lang: ResolvedLang) {
  const m = getMessages(lang)
  if (confirming) {
    return (
      <Box
        key={item.id}
        direction="row"
        align="center"
        gap="sm"
        paddingX="sm"
        paddingY="xs"
        radius="md"
        border="danger"
        background="danger"
      >
        <Box grow>
          <Text size="sm" weight="medium" truncate>
            {m.confirmDeleteTitle(item.title)}
          </Text>
          <Text size="xs" muted>
            {m.confirmDeleteDesc}
          </Text>
        </Box>
        <Button size="xs" variant="ghost" onPress={() => set(pendingRemove, null)}>
          {m.btnCancel}
        </Button>
        <Button size="xs" tone="danger" onPress={() => void removeItem(item)}>
          {m.btnConfirmDelete}
        </Button>
      </Box>
    )
  }
  return (
    <Box
      key={item.id}
      direction="row"
      align="start"
      gap="none"
      radius="md"
      border
      background="card"
      paddingY="xs"
    >
      <Box grow minWidth={0}>
        <List label={item.title}>
          <ListItem
            title={item.title}
            description={itemSubtitle(item, lang)}
            icon={item.hasDigest ? 'lightbulb' : 'file-text'}
            onPress={() => void openPreview(item.id)}
          />
        </List>
      </Box>
      <Box shrink={false}>
        <IconButton
          icon="close"
          label={m.deleteRowLabel(item.title)}
          tooltip={m.deleteRowTip}
          variant="ghost"
          tone="neutral"
          size="xs"
          onPress={() => set(pendingRemove, item.id)}
        />
      </Box>
    </Box>
  )
}

function renderFilterChip(id: PlatformFilter, label: string, active: PlatformFilter) {
  return (
    <Button
      key={id}
      size="xs"
      variant={active === id ? 'solid' : 'ghost'}
      tone={active === id ? 'accent' : 'neutral'}
      onPress={() => setPlatform(id)}
    >
      {label}
    </Button>
  )
}

export default function Panel() {
  const st = read(statusAtom)
  const tab = read(activeTab)
  const lang = read(resolvedLangAtom)
  const m = getMessages(lang)
  const isFetching = read(fetching)
  const lastResult = read(fetchResult)
  const items = read(itemsAtom)
  const platformStats = read(platformStatsAtom)
  const filter = read(platformFilter)
  const chipLimit = platformStats.length > MAX_CHIPS_WITHOUT_OVERFLOW ? MAX_CHIPS_WITH_OVERFLOW : MAX_CHIPS_WITHOUT_OVERFLOW
  const visiblePlatforms = platformStats.slice(0, chipLimit)
  const overflowPlatforms = platformStats.slice(chipLimit)
  const isOverflowSelected = overflowPlatforms.some((p) => p.id === filter)
  const preview = read(previewAtom)
  const qr = read(qrState)
  const authBusy = read(busyAuth)
  const confirmingId = read(pendingRemove)
  const canFetch = read(urlInput).trim().length > 0 && !isFetching
  const loggedIn = Boolean(st?.hasBiliCookie)

  const biliAccountCard = (
    <Box padding="md" radius="lg" border background="card">
      <Stack gap="md">
        <Row justify="between" align="center" wrap>
          <Stack gap="none">
            <Heading level={3}>{m.biliCardTitle}</Heading>
            <Text size="xs" muted>
              {m.biliCardDesc}
            </Text>
          </Stack>
          <Badge tone={loggedIn ? 'success' : 'warning'}>
            {loggedIn ? st?.biliUname || m.statusLoggedIn : m.statusLoggedOut}
          </Badge>
        </Row>

        <Row gap="sm" align="center" wrap>
          <Button
            icon={qr?.qrcodeKey ? 'refresh' : 'link'}
            disabled={authBusy}
            onPress={() => void startQrLogin()}
          >
            {qr?.qrcodeKey ? m.btnRefreshQr : loggedIn ? m.btnRescanQr : m.btnScanQr}
          </Button>
          {qr?.qrcodeKey ? (
            <Button variant="outline" icon="check" disabled={authBusy} onPress={() => void pollQrLogin()}>
              {m.btnCheckQr}
            </Button>
          ) : null}
          {loggedIn ? (
            <Button variant="ghost" tone="danger" size="sm" disabled={authBusy} onPress={() => void logoutBili()}>
              {m.btnLogout}
            </Button>
          ) : null}
        </Row>

        {qr ? (
          <Stack gap="sm">
            <Callout tone={qr.tone} title={m.qrStatusTitle}>
              <Text size="xs">{qr.statusText}</Text>
            </Callout>
            {qr.qrPageUrl ? (
              <Row justify="center">
                <Link href={qr.qrPageUrl}>{m.qrOpenHdLink}</Link>
              </Row>
            ) : null}
            {qr.qrImageSrc ? (
              <Box align="center" padding="md" radius="md" background="muted">
                <Image src={qr.qrImageSrc} alt={m.qrAlt} size="lg" fit="contain" rounded />
              </Box>
            ) : qr.qrAscii ? (
              <Box padding="sm" radius="md" border background="card" scroll="x">
                <Code block>{qr.qrAscii}</Code>
              </Box>
            ) : null}
          </Stack>
        ) : null}
      </Stack>
    </Box>
  )

  return (
    <Box padding="sm">
      <Stack gap="md">
        <Row justify="between" align="center" wrap>
          <Stack gap="none">
            <Heading level={2}>Video Reader</Heading>
            <Text size="xs" muted>
              {m.subtitle}
            </Text>
          </Stack>
          <Row gap="xs" align="center">
            {lang === 'zh' || loggedIn ? (
              <Badge tone={loggedIn ? 'success' : 'warning'}>
                {loggedIn ? (st?.biliUname ? `${platformLabel('bilibili', '', lang)} · ${st.biliUname}` : m.biliLoggedIn) : m.biliLoggedOut}
              </Badge>
            ) : null}
            <Badge tone="neutral">{st ? m.archiveCount(st.itemCount) : '-'}</Badge>
          </Row>
        </Row>

        <Tabs
          label="Navigation"
          value={tab}
          onChange={(v) => set(activeTab, v as TabId)}
        >
          <Tab value="fetch" label={m.tabFetch} icon="blocks">
            <Box paddingY="sm">
              <Stack gap="md">
                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="md">
                    <Stack gap="xs">
                      <Heading level={3}>{m.pasteTitle}</Heading>
                      <Text size="xs" muted>
                        {m.pasteHint}
                      </Text>
                    </Stack>
                    <Input
                      label={m.urlLabel}
                      labelHidden
                      placeholder={m.urlPlaceholder}
                      value={read(urlInput)}
                      onChange={(v) => set(urlInput, v)}
                      onSubmit={() => void runUnderstand(read(forceAsrAtom))}
                      disabled={isFetching}
                    />
                    <Row gap="sm" align="center" wrap>
                      <Button icon="download" disabled={!canFetch} onPress={() => void runUnderstand(read(forceAsrAtom))}>
                        {isFetching ? m.btnFetching : m.btnFetch}
                      </Button>
                    </Row>
                    {isFetching ? <Spinner label={m.spinnerFetching} /> : null}
                    <Separator />
                    <Stack gap="xs">
                      <Switch
                        label={m.optForceAsr}
                        checked={read(forceAsrAtom)}
                        onChange={(checked) => set(forceAsrAtom, checked)}
                      />
                      <Switch
                        label={m.optComments}
                        checked={read(fetchCommentsAtom)}
                        onChange={(checked) => {
                          set(fetchCommentsAtom, checked)
                          void saveReadSettings({ fetchComments: checked })
                        }}
                      />
                      {lang === 'zh' ? (
                        <>
                          <Switch
                            label={m.optDanmaku}
                            checked={read(fetchDanmakuAtom)}
                            onChange={(checked) => {
                              set(fetchDanmakuAtom, checked)
                              void saveReadSettings({ fetchDanmaku: checked })
                            }}
                          />
                          <Switch
                            label={m.optDouyinMatch}
                            checked={read(douyinMatchAtom)}
                            onChange={(checked) => {
                              set(douyinMatchAtom, checked)
                              void saveReadSettings({ douyinMatchBilibili: checked })
                            }}
                          />
                        </>
                      ) : (
                        <Collapsible title={m.chinaPlatformsLabel} defaultOpen={false}>
                          <Stack gap="xs">
                            <Switch
                              label={m.optDanmaku}
                              checked={read(fetchDanmakuAtom)}
                              onChange={(checked) => {
                                set(fetchDanmakuAtom, checked)
                                void saveReadSettings({ fetchDanmaku: checked })
                              }}
                            />
                            <Switch
                              label={m.optDouyinMatch}
                              checked={read(douyinMatchAtom)}
                              onChange={(checked) => {
                                set(douyinMatchAtom, checked)
                                void saveReadSettings({ douyinMatchBilibili: checked })
                              }}
                            />
                          </Stack>
                        </Collapsible>
                      )}
                    </Stack>
                  </Stack>
                </Box>

                {lastResult ? (
                  lastResult.ok ? (
                    <Callout tone="success" icon="check" title={lastResult.title || m.fetchDoneTitle}>
                      <Stack gap="xs">
                        <Text size="xs" muted>
                          {m.fetchDoneMeta(lastResult.chars ?? 0)}
                        </Text>
                        <Row>
                          <Button size="sm" variant="outline" icon="next" onPress={() => void openFetchedResult()}>
                            {m.btnGoLibrary}
                          </Button>
                        </Row>
                      </Stack>
                    </Callout>
                  ) : (
                    <Callout tone="danger" icon="error" title={m.fetchFailTitle}>
                      <Text size="xs">{lastResult.message || m.fetchFailFallback}</Text>
                    </Callout>
                  )
                ) : null}

                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="md">
                    <Stack gap="none">
                      <Heading level={3}>{m.readStrategyTitle}</Heading>
                      <Text size="xs" muted>
                        {m.readStrategyDesc}
                      </Text>
                    </Stack>
                    <Stack gap="sm">
                      <Select
                        label={m.readModeLabel}
                        value={read(readModeAtom)}
                        options={[
                          { value: 'auto', label: lang === 'en' ? 'Auto (delegate long or flagged)' : '自动分流（超阈值或高风险先提纯）' },
                          { value: 'direct', label: lang === 'en' ? 'Always read directly' : '始终由主 Bot 直读' },
                          { value: 'worker', label: lang === 'en' ? 'Max Isolation (always digest first)' : '最高安全隔离（全部先提纯）' }
                        ]}
                        onChange={(v) => {
                          const mode = v as 'auto' | 'direct' | 'worker'
                          set(readModeAtom, mode)
                          void saveReadSettings({ readMode: mode })
                        }}
                      />
                      <Input
                        label={m.thresholdLabel}
                        placeholder="5000"
                        value={read(thresholdInputAtom)}
                        onChange={(v) => set(thresholdInputAtom, v)}
                        onSubmit={() => void saveReadSettings()}
                      />
                    </Stack>
                    <Box paddingY="xs">
                      <Separator />
                    </Box>
                    <Stack gap="sm">
                      <Select
                        label={m.readerModeLabel}
                        value={read(readerModeAtom)}
                        options={[
                          { value: 'off', label: lang === 'en' ? 'Off' : '关闭' },
                          {
                            value: 'cli_codex',
                            label: lang === 'en'
                              ? `Codex CLI${st?.readerClis?.codex?.ready ? ' ✓' : ' (not found)'}`
                              : `本机 Codex 套餐${st?.readerClis?.codex?.ready ? ' ✓' : '（未检测到）'}`
                          },
                          {
                            value: 'cli_agy',
                            label: lang === 'en'
                              ? `Antigravity CLI${st?.readerClis?.agy?.ready ? ' ✓' : ' (not found)'}`
                              : `本机 Antigravity 套餐${st?.readerClis?.agy?.ready ? ' ✓' : '（未检测到）'}`
                          },
                          {
                            value: 'cli_claude',
                            label: lang === 'en'
                              ? `Claude Code CLI${st?.readerClis?.claude?.ready ? ' ✓' : ' (not found)'}`
                              : `本机 Claude 套餐${st?.readerClis?.claude?.ready ? ' ✓' : '（未检测到）'}`
                          },
                          {
                            value: 'http',
                            label: lang === 'en' ? 'HTTP API' : 'HTTP API'
                          }
                        ]}
                        onChange={(v) => {
                          const rMode = v as ReaderMode
                          set(readerModeAtom, rMode)
                          set(readerModelAtom, '')
                          set(readerModelsAtom, [])
                          set(readerModelsTipAtom, '')
                          void saveReadSettings({ readerMode: rMode, readerModel: '' })
                        }}
                      />
                      {read(readerModeAtom) !== 'off' ? (
                        <Stack gap="sm">
                          {read(readerModeAtom) === 'http' ? (
                            <>
                              <Select
                                label={m.readerHttpPresetLabel}
                                value={detectReaderPreset(read(readerApiBaseAtom))}
                                options={READER_HTTP_PRESETS.map((p) => ({
                                  value: p.id,
                                  label: lang === 'en' ? p.labelEn : p.labelZh
                                }))}
                                onChange={(id) => {
                                  const preset = READER_HTTP_PRESETS.find((p) => p.id === id)
                                  if (preset) {
                                    set(readerApiBaseAtom, preset.apiBase)
                                    set(readerModelAtom, preset.model)
                                    set(readerModelsAtom, preset.model ? [preset.model] : [])
                                  }
                                }}
                              />
                              {detectReaderPreset(read(readerApiBaseAtom)) === 'custom' ? (
                                <Input
                                  label={m.readerApiBaseLabel}
                                  placeholder="https://api.siliconflow.cn/v1"
                                  value={read(readerApiBaseAtom)}
                                  onChange={(v) => set(readerApiBaseAtom, v)}
                                />
                              ) : null}
                              <Switch
                                label={m.readerReuseAsrLabel}
                                checked={read(readerReuseAsrAtom)}
                                onChange={(checked) => {
                                  set(readerReuseAsrAtom, checked)
                                  void saveReadSettings({ readerReuseAsrKey: checked })
                                }}
                              />
                              {(() => {
                                const rSlot = detectReaderPreset(read(readerApiBaseAtom))
                                const rMasked = read(readerApiKeysMaskedAtom)[rSlot] || (rSlot === detectReaderPreset(st?.settings?.readerApiBase || '') ? read(readerApiKeyMaskedAtom) : '')
                                const rHasKey = Boolean(rMasked) || (rSlot === detectReaderPreset(st?.settings?.readerApiBase || '') && read(hasReaderApiKeyAtom))
                                return (
                                  <Input
                                    type="password"
                                    label={rMasked ? m.readerApiKeySavedMasked(rMasked) : rHasKey ? m.readerApiKeySaved : m.readerApiKeyLabel}
                                    placeholder={rMasked ? m.asrKeyPlaceholderMasked(rMasked) : rHasKey ? m.asrKeyPlaceholderSaved : 'sk-...'}
                                    value={read(readerApiKeyInputAtom)}
                                    onChange={(v) => set(readerApiKeyInputAtom, v)}
                                    onSubmit={() => void saveReadSettings()}
                                  />
                                )
                              })()}
                            </>
                          ) : null}
                          <Stack gap="xs">
                            <Row justify="between" align="center" gap="xs">
                              <Text size="sm" weight="medium">{m.readerModelLabel}</Text>
                              <Row gap="xs" align="center">
                                {read(readerModelsTipAtom) ? (
                                  <Text size="xs" muted>{read(readerModelsTipAtom)}</Text>
                                ) : null}
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  icon="refresh"
                                  disabled={read(readerModelsBusyAtom)}
                                  onPress={() => fetchReaderModels()}
                                >
                                  {read(readerModelsBusyAtom) ? m.btnFetchingModels : m.btnFetchModels}
                                </Button>
                              </Row>
                            </Row>
                            <Select
                              label={m.readerModelLabel}
                              labelHidden
                              value={read(readerModelAtom) || READER_MODEL_AUTO}
                              options={[
                                { value: READER_MODEL_AUTO, label: m.readerModelAuto },
                                ...Array.from(new Set([read(readerModelAtom), ...read(readerModelsAtom)].filter(Boolean))).map((id) => ({
                                  value: id,
                                  label: id
                                }))
                              ]}
                              onChange={(v) => {
                                const next = v === READER_MODEL_AUTO ? '' : v
                                set(readerModelAtom, next)
                                void saveReadSettings({ readerModel: next })
                              }}
                            />
                          </Stack>
                          {read(readerModeAtom) === 'http' ? (
                            <Row justify="between" align="center">
                              <Button size="sm" variant="outline" icon="check" onPress={() => void saveReadSettings()}>
                                {m.btnSaveSettings}
                              </Button>
                              {read(settingsSavedTip) ? (
                                <Text muted size="xs">{read(settingsSavedTip)}</Text>
                              ) : null}
                            </Row>
                          ) : null}
                        </Stack>
                      ) : null}
                    </Stack>
                    <Callout tone="neutral" icon="info" title={m.safetyNoticeTitle}>
                      <Text size="xs">{m.safetyNoticeDesc}</Text>
                    </Callout>
                  </Stack>
                </Box>

                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="sm">
                    <Row justify="between" align="center" wrap>
                      <Stack gap="none">
                        <Heading level={3}>{m.mcpTitle}</Heading>
                        <Text size="xs" muted>
                          {m.mcpDesc}
                        </Text>
                      </Stack>
                      {st?.mcp?.bots && st.mcp.bots.some((b) => !b.connected) ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={read(mcpBusyBotAtom) !== null}
                          onPress={() => void registerAllMcpBots()}
                        >
                          {read(mcpBusyBotAtom) === '__ALL__' ? m.mcpBtnRegistering : m.mcpBtnRegisterAll}
                        </Button>
                      ) : null}
                    </Row>
                    {st?.mcp?.bots && st.mcp.bots.length > 0 ? (
                      <Stack gap="xs">
                        {st.mcp.bots.map((b) => {
                          const botLabel = b.agent ? `${b.name} (${b.agent})` : b.name
                          const lockedInherited = Boolean(b.connected) && b.removable === false
                          return (
                            <Switch
                              key={b.id}
                              label={botLabel}
                              checked={Boolean(b.connected)}
                              disabled={read(mcpBusyBotAtom) !== null || lockedInherited}
                              onChange={(checked) => {
                                if (checked) void registerMcpBot(b.name)
                                else void unregisterMcpBot(b.name, b.toolName)
                              }}
                            />
                          )
                        })}
                        {read(mcpTipAtom) ? (
                          <Callout tone={read(mcpTipAtom)?.ok ? 'success' : 'danger'}>
                            <Text size="xs">{read(mcpTipAtom)?.text}</Text>
                          </Callout>
                        ) : null}
                      </Stack>
                    ) : st?.mcp?.orcaCliCommand ? (
                      <Stack gap="xs">
                        <Text size="xs" muted>
                          {m.mcpNoBotsHint}
                        </Text>
                        <Code block>{st.mcp.orcaCliCommand}</Code>
                      </Stack>
                    ) : null}
                    {st?.mcp?.mcpJson ? (
                      <Collapsible title={m.mcpOtherAgents} defaultOpen={false}>
                        <Stack gap="xs">
                          {st.mcp.claudeCliCommand ? (
                            <>
                              <Text size="xs" muted>{m.mcpClaudeHint}</Text>
                              <Code block>{st.mcp.claudeCliCommand}</Code>
                            </>
                          ) : null}
                          {st.mcp.codexCliCommand ? (
                            <>
                              <Text size="xs" muted>{m.mcpCodexHint}</Text>
                              <Code block>{st.mcp.codexCliCommand}</Code>
                            </>
                          ) : null}
                          <Text size="xs" muted>{m.mcpCursorHint}</Text>
                          <Code block>{st.mcp.mcpJson}</Code>
                        </Stack>
                      </Collapsible>
                    ) : null}
                  </Stack>
                </Box>
              </Stack>
            </Box>
          </Tab>

          <Tab value="library" label={m.tabLibrary} icon="book">
            <Box paddingY="sm">
              {preview ? (
                <Stack gap="sm">
                  <Row justify="between" align="center">
                    <Button variant="ghost" size="sm" onPress={closePreview}>
                      {m.btnBackList}
                    </Button>
                    {preview.sourceUrl ? (
                      <Link href={preview.sourceUrl}>{m.linkOpenOriginal}</Link>
                    ) : null}
                  </Row>

                  <Stack gap="xs">
                    <Heading level={2}>{preview.title}</Heading>
                    <Text size="xs" muted>
                      {[
                        preview.author,
                        platformLabel(preview.sourceType, preview.route, lang),
                        m.linesCount(preview.totalLines)
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </Text>
                  </Stack>

                  {preview.injectionFlagged ? (
                    <Callout tone="warning" icon="warning" title={m.injectionWarnTitle}>
                      <Text size="xs">{m.injectionWarnBody(preview.injectionLines)}</Text>
                    </Callout>
                  ) : null}

                  <Tabs
                    label="View"
                    value={preview.view}
                    onChange={(v) => switchPreviewView(v as PreviewView)}
                  >
                    <Tab value="raw" label={m.viewRaw}>
                      <Box paddingY="sm">
                        <CodeView code={preview.rawContent} language="markdown" wrap />
                      </Box>
                    </Tab>
                    <Tab value="cleaned" label={m.viewCleaned}>
                      <Box paddingY="sm">
                        <Stack gap="xs">
                          {/(?:^|\n)(?:##\s*(?:高赞评论|热门弹幕)|###\s*精选热评|热评[：:])/m.test(preview.rawContent) ? (
                            <Text size="xs" muted>
                              {m.cleanedIsolatedNote}
                            </Text>
                          ) : null}
                          <Box padding="md" radius="md" border background="card" maxHeight={460} scroll="y">
                            <Markdown content={preview.cleanedContent} />
                          </Box>
                        </Stack>
                      </Box>
                    </Tab>
                    <Tab value="digest" label={preview.hasDigest ? m.viewDigestDone : m.viewDigest}>
                      <Box paddingY="sm">
                        <Stack gap="sm">
                          {read(readerModeAtom) !== 'off' ? (
                            <Row justify="between" align="center">
                              <Button
                                size="sm"
                                variant={preview.hasDigest ? 'ghost' : 'outline'}
                                icon="sparkles"
                                disabled={read(distillingAtom)}
                                onPress={() => void runDistillCurrent()}
                              >
                                {read(distillingAtom)
                                  ? m.btnDistilling
                                  : preview.hasDigest
                                    ? m.btnRedistill
                                    : m.btnDistillNow}
                              </Button>
                              {read(distillingAtom) ? <Spinner label={m.btnDistilling} /> : null}
                            </Row>
                          ) : null}
                          {read(distillTipAtom) ? (
                            <Callout tone={read(distillTipAtom)?.ok ? 'success' : 'danger'}>
                              <Text size="xs">{read(distillTipAtom)?.text}</Text>
                            </Callout>
                          ) : null}
                          {preview.hasDigest && preview.digestContent ? (
                            <Box padding="md" radius="md" border="accent" background="accent" maxHeight={460} scroll="y">
                              <Markdown content={preview.digestContent} />
                            </Box>
                          ) : (
                            <EmptyState
                              icon="lightbulb"
                              title={m.noDigestTitle}
                              description={m.noDigestDesc}
                            />
                          )}
                        </Stack>
                      </Box>
                    </Tab>
                  </Tabs>

                  <Row justify="start">
                    <Button variant="ghost" size="sm" onPress={closePreview}>
                      {m.btnBackList}
                    </Button>
                  </Row>
                </Stack>
              ) : (
                <Stack gap="md">
                  <Box direction="row" align="center" gap="xs">
                    <Box grow minWidth={0}>
                      <Input
                        label={m.searchLabel}
                        labelHidden
                        type="search"
                        placeholder={m.searchPlaceholder}
                        value={read(searchQuery)}
                        onChange={onSearchInput}
                      />
                    </Box>
                    <Box shrink={false}>
                      <IconButton
                        icon="layers"
                        label={m.dedupeLabel}
                        tooltip={m.dedupeLabel}
                        variant="ghost"
                        size="sm"
                        onPress={() => void runDedupe()}
                      />
                    </Box>
                  </Box>

                  <Row gap="xs" align="center" wrap>
                    {renderFilterChip('all', m.filterAll, filter)}
                    {visiblePlatforms.map((p) =>
                      renderFilterChip(p.id, platformShortLabel(p.id, lang), filter)
                    )}
                    {overflowPlatforms.length > 0 ? (
                      <Select
                        label={m.filterMoreLabel}
                        labelHidden
                        value={isOverflowSelected ? filter : MORE_PLATFORM_NONE}
                        options={[
                          { value: MORE_PLATFORM_NONE, label: m.filterMorePlaceholder(overflowPlatforms.length) },
                          ...overflowPlatforms.map((p) => ({
                            value: p.id,
                            label: `${platformShortLabel(p.id, lang)} (${p.count})`
                          }))
                        ]}
                        onChange={(v) => setPlatform(v === MORE_PLATFORM_NONE ? 'all' : v)}
                      />
                    ) : null}
                  </Row>

                  {read(dedupeTip) ? (
                    <Callout tone="neutral" icon="info">
                      <Text size="xs">{read(dedupeTip)}</Text>
                    </Callout>
                  ) : null}
                  {read(removeTip) ? (
                    <Callout tone="neutral" icon="info">
                      <Text size="xs">{read(removeTip)}</Text>
                    </Callout>
                  ) : null}

                  {items.length === 0 ? (
                    <EmptyState
                      icon="book"
                      title={m.emptyTitle}
                      description={m.emptyDesc}
                    />
                  ) : (
                    <Stack gap="xs">
                      <Text size="xs" muted>
                        {m.totalItems(items.length)}
                      </Text>
                      {items.map((item) => renderLibraryRow(item, confirmingId === item.id, lang))}
                    </Stack>
                  )}
                </Stack>
              )}
            </Box>
          </Tab>

          <Tab value="auth" label={m.tabSettings} icon="settings">
            <Box paddingY="sm">
              <Stack gap="md">
                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="sm">
                    <Heading level={3}>{m.generalTitle}</Heading>
                    <Select
                      label={m.langLabel}
                      value={read(uiLangPrefAtom)}
                      options={[
                        { value: 'auto', label: 'Auto (Follow system locale)' },
                        { value: 'en', label: 'English' },
                        { value: 'zh', label: '简体中文' }
                      ]}
                      onChange={(v) => {
                        const nextLang = v as UiLanguagePref
                        set(uiLangPrefAtom, nextLang)
                        void saveReadSettings({ uiLanguage: nextLang })
                      }}
                    />
                  </Stack>
                </Box>

                {lang === 'zh' ? (
                  biliAccountCard
                ) : (
                  <Collapsible title={m.chinaPlatformsLabel} defaultOpen={false}>
                    {biliAccountCard}
                  </Collapsible>
                )}

                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="sm">
                    <Stack gap="none">
                      <Heading level={3}>{m.readAsrTitle}</Heading>
                      <Text size="xs" muted>
                        {m.readAsrDesc}
                      </Text>
                    </Stack>
                    <Select
                      label={m.asrModeLabel}
                      value={read(asrModeAtom)}
                      options={[
                        { value: 'auto', label: lang === 'en' ? 'Auto (cloud first, else local)' : '自动（优先云端，否则离线）' },
                        { value: 'cloud', label: lang === 'en' ? 'Cloud API only' : '仅云端 API' },
                        { value: 'local', label: lang === 'en' ? 'Local offline only' : '仅本机离线' }
                      ]}
                      onChange={(v) => {
                        const mode = v as 'auto' | 'cloud' | 'local'
                        set(asrModeAtom, mode)
                        void saveReadSettings({ asrMode: mode })
                      }}
                    />
                    {read(asrModeAtom) !== 'local' ? (() => {
                      const activeAsrPresetId = detectAsrPreset(read(asrApiBaseAtom))
                      const activeAsrPreset = ASR_PRESETS.find((p) => p.id === activeAsrPresetId)
                      const providerDisplay = activeAsrPreset
                        ? (lang === 'en' ? activeAsrPreset.labelEn : activeAsrPreset.labelZh)
                        : (lang === 'en' ? 'Custom API' : '自定义接口')
                      const savedSlotId = detectAsrPreset(st?.settings?.asrApiBase || '')
                      const slotMaskedKey =
                        read(asrApiKeysMaskedAtom)[activeAsrPresetId] ||
                        (activeAsrPresetId === savedSlotId ? read(asrApiKeyMaskedAtom) : '')
                      const slotHasKey =
                        Boolean(slotMaskedKey) ||
                        (activeAsrPresetId === savedSlotId && read(hasAsrApiKeyAtom))
                      const asrModelChoices = Array.from(
                        new Set([
                          read(asrModelAtom),
                          ...(activeAsrPreset?.models || []),
                          ...read(asrModelsAtom)
                        ].filter(Boolean))
                      )
                      const selectedAsrModel = read(asrModelAtom) || asrModelChoices[0] || 'FunAudioLLM/SenseVoiceSmall'
                      return (
                        <Collapsible
                          title={m.asrCloudConfigTitle(providerDisplay, slotHasKey)}
                          defaultOpen={!slotHasKey && read(asrModeAtom) === 'cloud'}
                        >
                          <Stack gap="sm">
                            <Select
                              label={m.asrPresetLabel}
                              value={activeAsrPresetId}
                              options={ASR_PRESETS.map((p) => ({
                                value: p.id,
                                label: lang === 'en' ? p.labelEn : p.labelZh
                              }))}
                              onChange={(id) => {
                                const preset = ASR_PRESETS.find((p) => p.id === id)
                                if (preset) {
                                  set(asrProviderAtom, preset.provider)
                                  set(asrModelsAtom, [...preset.models])
                                  set(asrModelsTipAtom, '')
                                  set(asrApiBaseAtom, preset.apiBase)
                                  if (preset.model) set(asrModelAtom, preset.model)
                                }
                              }}
                            />
                            {activeAsrPresetId === 'custom' ? (
                              <Input
                                label={m.asrBaseLabel}
                                placeholder="https://api.siliconflow.cn/v1"
                                value={read(asrApiBaseAtom)}
                                onChange={(v) => {
                                  set(asrApiBaseAtom, v)
                                  const lower = v.toLowerCase()
                                  if (lower.includes('dashscope.aliyuncs.com')) set(asrProviderAtom, 'dashscope')
                                  else if (lower.includes('api.deepgram.com')) set(asrProviderAtom, 'deepgram')
                                  else if (lower.includes('openspeech.bytedance.com')) set(asrProviderAtom, 'volcengine')
                                  else set(asrProviderAtom, 'openai')
                                }}
                              />
                            ) : null}
                            <Stack gap="xs">
                              <Row justify="between" align="center" gap="xs">
                                <Text size="sm" weight="medium">{m.asrModelLabel}</Text>
                                <Row gap="xs" align="center">
                                  {read(asrModelsTipAtom) ? (
                                    <Text size="xs" muted>{read(asrModelsTipAtom)}</Text>
                                  ) : null}
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    icon="refresh"
                                    disabled={read(asrModelsBusyAtom)}
                                    onPress={() => fetchAsrModels()}
                                  >
                                    {read(asrModelsBusyAtom) ? m.btnFetchingModels : m.btnFetchModels}
                                  </Button>
                                </Row>
                              </Row>
                              <Select
                                label={m.asrModelLabel}
                                labelHidden
                                value={selectedAsrModel}
                                options={asrModelChoices.map((id) => ({ value: id, label: id }))}
                                onChange={(v) => {
                                  set(asrModelAtom, v)
                                  void saveReadSettings({ asrModel: v })
                                }}
                              />
                            </Stack>
                            <Input
                              type="password"
                              label={slotMaskedKey ? m.asrKeyConfiguredMasked(slotMaskedKey) : slotHasKey ? m.asrKeyConfigured : m.asrKeyOptional}
                              placeholder={
                                slotMaskedKey
                                  ? m.asrKeyPlaceholderMasked(slotMaskedKey)
                                  : slotHasKey
                                    ? m.asrKeyPlaceholderSaved
                                    : (activeAsrPreset ? (lang === 'en' ? activeAsrPreset.keyHintEn : activeAsrPreset.keyHintZh) : 'API Key')
                              }
                              value={read(asrApiKeyInputAtom)}
                              onChange={(v) => set(asrApiKeyInputAtom, v)}
                              onSubmit={() => void saveReadSettings()}
                            />
                            <Row justify="between" align="center">
                              <Button size="sm" variant="outline" icon="check" onPress={() => void saveReadSettings()}>
                                {m.btnSaveSettings}
                              </Button>
                              {read(settingsSavedTip) ? (
                                <Text muted size="xs">
                                  {read(settingsSavedTip)}
                                </Text>
                              ) : null}
                            </Row>
                          </Stack>
                        </Collapsible>
                      )
                    })() : null}
                  </Stack>
                </Box>

                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="sm">
                    <Heading level={3}>{m.envTitle}</Heading>
                    <Row justify="between" align="center">
                      <Text size="sm" muted>
                        {m.envFfmpeg}
                      </Text>
                      <Badge tone={st?.ffmpegReady ? 'success' : 'warning'}>
                        {st?.ffmpegReady ? m.badgeReady : m.badgeNotFound}
                      </Badge>
                    </Row>
                    <Separator />
                    <Row justify="between" align="center">
                      <Text size="sm" muted>
                        {m.envYtDlp}
                      </Text>
                      <Badge tone={st?.ytDlpReady ? 'success' : 'warning'}>
                        {st?.ytDlpReady ? m.badgeReady : m.badgeMissing}
                      </Badge>
                    </Row>
                    {!st?.ffmpegReady || !st?.ytDlpReady ? (
                      <Stack gap="xs">
                        <Text size="xs" muted>
                          {m.installHint}
                        </Text>
                        <Code block>{m.installHintCmd}</Code>
                      </Stack>
                    ) : null}
                    <Separator />
                    <Row justify="between" align="center">
                      <Text size="sm" muted>
                        {m.envLocalAsr}
                      </Text>
                      <Badge tone={st?.asrLocalReady ? 'success' : 'warning'}>
                        {st?.asrLocalReady ? m.badgeReady : m.badgeMissing}
                      </Badge>
                    </Row>
                    {!st?.asrLocalReady ? (
                      <Stack gap="xs">
                        <Text size="xs" muted>
                          {m.asrInstallNote}
                        </Text>
                        <Row>
                          <Button
                            size="sm"
                            variant="outline"
                            icon="download"
                            disabled={read(asrInstallingAtom)}
                            onPress={() => void installOfflineAsr()}
                          >
                            {read(asrInstallingAtom) ? m.asrInstalling : m.asrInstallBtn}
                          </Button>
                        </Row>
                        {read(asrInstallingAtom) ? <Spinner label={m.asrInstalling} /> : null}
                        {read(asrInstallTipAtom) ? (
                          <Callout tone={read(asrInstallTipAtom)?.ok ? 'success' : 'danger'}>
                            <Text size="xs">{read(asrInstallTipAtom)?.text}</Text>
                          </Callout>
                        ) : null}
                      </Stack>
                    ) : null}
                    <Separator />
                    <Row justify="between" align="center">
                      <Text size="sm" muted>
                        {m.envCloudAsr}
                      </Text>
                      <Badge tone={st?.asrCloudReady ? 'success' : 'neutral'}>
                        {st?.asrCloudReady ? m.badgeReady : m.badgeUnconfiguredLocal}
                      </Badge>
                    </Row>
                    <Separator />
                    <Row justify="between" align="center">
                      <Text size="sm" muted>
                        {m.envItems}
                      </Text>
                      <Text size="sm" weight="medium">
                        {st ? m.totalItems(st.itemCount) : '-'}
                      </Text>
                    </Row>
                    <Separator />
                    <Stack gap="xs">
                      <Text size="sm" muted>
                        {m.envPath}
                      </Text>
                      <Code block>{st?.textlibRoot || '-'}</Code>
                    </Stack>
                  </Stack>
                </Box>
              </Stack>
            </Box>
          </Tab>
        </Tabs>
      </Stack>
    </Box>
  )
}
