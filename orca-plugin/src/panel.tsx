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
  Progress,
  read,
  Row,
  Select,
  Separator,
  set,
  Skeleton,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import { getMessages, resolveUiLang, type ResolvedLang, type UiLanguagePref } from './i18n'
import {
  ASR_PRESETS,
  detectAsrPreset,
  detectReaderPreset,
  MAX_VISIBLE_PLATFORM_CHIPS,
  normalizeSourceType,
  PAGE_SIZE,
  PLATFORM_TIE_ORDER,
  platformLabel,
  platformShortLabel,
  READER_HTTP_PRESETS,
  READER_MODEL_AUTO
} from './presets'
import type { LibraryItemSummary, ReaderMode, ReadSettings, StatusOutput, UnderstandOutput } from './protocol'

type TabId = 'fetch' | 'library' | 'auth'
type PlatformFilter = 'all' | string
type PreviewView = 'cleaned' | 'digest' | 'raw'

interface PreviewState {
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
}

interface QrState {
  qrcodeKey: string
  qrImageSrc: string
  qrAscii: string
  qrPageUrl: string
  statusText: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
}

interface SettingsFormState {
  uiLanguage: UiLanguagePref
  readMode: 'auto' | 'direct' | 'worker'
  thresholdInput: string
  douyinMatch: boolean
  fetchComments: boolean
  fetchDanmaku: boolean
  asrMode: 'auto' | 'cloud' | 'local'
  asrProvider: 'openai' | 'dashscope' | 'deepgram' | 'volcengine'
  asrApiBase: string
  asrModel: string
  hasAsrApiKey: boolean
  asrApiKeyMasked: string
  asrApiKeysMasked: Record<string, string>
  readerMode: ReaderMode
  readerModel: string
  readerApiBase: string
  readerReuseAsr: boolean
  hasReaderApiKey: boolean
  readerApiKeyMasked: string
  readerApiKeysMasked: Record<string, string>
  readerCustomPrompt: string
}

const DEFAULT_FORM: SettingsFormState = {
  uiLanguage: 'auto',
  readMode: 'auto',
  thresholdInput: '5000',
  douyinMatch: true,
  fetchComments: false,
  fetchDanmaku: false,
  asrMode: 'auto',
  asrProvider: 'openai',
  asrApiBase: 'https://api.siliconflow.cn/v1',
  asrModel: 'FunAudioLLM/SenseVoiceSmall',
  hasAsrApiKey: false,
  asrApiKeyMasked: '',
  asrApiKeysMasked: {},
  readerMode: 'off',
  readerModel: '',
  readerApiBase: '',
  readerReuseAsr: true,
  hasReaderApiKey: false,
  readerApiKeyMasked: '',
  readerApiKeysMasked: {},
  readerCustomPrompt: ''
}

// --- Core Reactive State (consolidated single source of truth) ---
const activeTab = atom<TabId>('tab', 'fetch', { persist: 'plugin' })
const statusAtom = atom<StatusOutput | null>(null)
const formAtom = atom<SettingsFormState>(DEFAULT_FORM)
const resolvedLangAtom = derived<ResolvedLang>(() => resolveUiLang(read(formAtom).uiLanguage))

const urlInput = atom('')
const forceAsrAtom = atom(false)
const fetching = atom(false)
const fetchProgressAtom = atom<{ active: boolean; percent: number; stage: string; detail: string } | null>(null)
const fetchResult = atom<UnderstandOutput | null>(null)

const searchQuery = atom('')
const platformFilter = atom<PlatformFilter>('all')
const morePlatformsOpenAtom = atom(false)
const visibleLimitAtom = atom(PAGE_SIZE)
const allItemsAtom = atom<LibraryItemSummary[]>([])
const libraryLoadedAtom = atom(false)

/** Pre-lowercased search index computed once when items change (zero allocations per keystroke). */
const indexedItemsAtom = derived(() =>
  read(allItemsAtom).map((item) => ({
    item,
    normPlatform: normalizeSourceType(item.sourceType),
    haystack: `${item.title}\n${item.author}\n${item.sourceUrl}`.toLowerCase()
  }))
)

const platformStatsAtom = derived<{ id: string; count: number }[]>(() => {
  const counts = new Map<string, number>()
  for (const row of read(indexedItemsAtom)) {
    counts.set(row.normPlatform, (counts.get(row.normPlatform) || 0) + 1)
  }
  return Array.from(counts.entries())
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count
      const ia = PLATFORM_TIE_ORDER.indexOf(a.id)
      const ib = PLATFORM_TIE_ORDER.indexOf(b.id)
      const ra = ia === -1 ? PLATFORM_TIE_ORDER.length : ia
      const rb = ib === -1 ? PLATFORM_TIE_ORDER.length : ib
      return ra !== rb ? ra - rb : a.id.localeCompare(b.id)
    })
})

const itemsAtom = derived<LibraryItemSummary[]>(() => {
  const platform = read(platformFilter)
  const q = read(searchQuery).trim().toLowerCase()
  const out: LibraryItemSummary[] = []
  for (const row of read(indexedItemsAtom)) {
    if (platform !== 'all' && row.normPlatform !== platform) continue
    if (q && !row.haystack.includes(q)) continue
    out.push(row.item)
  }
  return out
})

const dedupeTip = atom('')
const removeTip = atom('')
const pendingRemove = atom<string | null>(null)
const previewAtom = atom<PreviewState | null>(null)

const asrApiKeyInputAtom = atom('')
const asrModelsAtom = atom<string[]>([])
const asrModelsBusyAtom = atom(false)
const asrModelsTipAtom = atom('')
const readerApiKeyInputAtom = atom('')
const readerModelsAtom = atom<string[]>([])
const readerModelsBusyAtom = atom(false)
const readerModelsTipAtom = atom('')

const distillingIdAtom = atom<string | null>(null)
const distillTipAtom = atom<{ id: string; ok: boolean; text: string } | null>(null)
const promptEditorOpenAtom = atom(false)
const promptTipAtom = atom('')
const settingsSavedTip = atom('')
const mcpBusyBotAtom = atom<string | null>(null)
const mcpTipAtom = atom<{ ok: boolean; text: string } | null>(null)
const asrInstallingAtom = atom(false)
const asrInstallTipAtom = atom<{ ok: boolean; text: string } | null>(null)
const qrState = atom<QrState | null>(null)
const busyAuth = atom(false)

function patchForm(partial: Partial<SettingsFormState>): void {
  set(formAtom, { ...read(formAtom), ...partial })
}

function applySettings(s: ReadSettings): void {
  set(formAtom, {
    uiLanguage: (s.uiLanguage as UiLanguagePref) || 'auto',
    readMode: s.readMode,
    thresholdInput: String(s.workerThresholdChars),
    douyinMatch: s.douyinMatchBilibili !== false,
    fetchComments: s.fetchComments === true,
    fetchDanmaku: s.fetchDanmaku === true,
    asrMode: s.asrMode || 'auto',
    asrProvider: s.asrProvider || 'openai',
    asrApiBase: s.asrApiBase || 'https://api.siliconflow.cn/v1',
    asrModel: s.asrModel || 'FunAudioLLM/SenseVoiceSmall',
    hasAsrApiKey: Boolean(s.hasAsrApiKey),
    asrApiKeyMasked: s.asrApiKeyMasked || '',
    asrApiKeysMasked: s.asrApiKeysMasked || {},
    readerMode: (s.readerMode as ReaderMode) || 'off',
    readerModel: s.readerModel || '',
    readerApiBase: s.readerApiBase || '',
    readerReuseAsr: s.readerReuseAsrKey !== false,
    hasReaderApiKey: Boolean(s.hasReaderApiKey),
    readerApiKeyMasked: s.readerApiKeyMasked || '',
    readerApiKeysMasked: s.readerApiKeysMasked || {},
    readerCustomPrompt: s.readerCustomPrompt || ''
  })
}

// Single-flight refresh coalescing: prevents redundant double IPC storms when an action and worker event fire together.
let refreshInFlight: Promise<void> | null = null
let refreshQueued = false

async function runRefreshOnce(): Promise<void> {
  const statusReq = plugin.request('status.get').then((st) => {
    set(statusAtom, st)
    if (st?.asrInstallState) {
      const m = getMessages(resolveUiLang((st.settings?.uiLanguage as UiLanguagePref) || 'auto'))
      set(asrInstallingAtom, st.asrInstallState.status === 'running')
      if (st.asrInstallState.status === 'done') set(asrInstallTipAtom, { ok: true, text: m.tipAsrInstallDone })
      else if (st.asrInstallState.status === 'error') {
        set(asrInstallTipAtom, { ok: false, text: st.asrInstallState.message || m.tipAsrInstallFail })
      }
    }
    if (st?.settings) applySettings(st.settings)
  })
  const libReq = plugin
    .request('library.list', { limit: 500 })
    .then((lib) => {
      set(allItemsAtom, lib.items)
      const activePlatform = read(platformFilter)
      const present = new Set(lib.items.map((item) => normalizeSourceType(item.sourceType)))
      if (activePlatform !== 'all' && !present.has(activePlatform)) set(platformFilter, 'all')
      if (present.size <= MAX_VISIBLE_PLATFORM_CHIPS && read(morePlatformsOpenAtom)) set(morePlatformsOpenAtom, false)
    })
    .finally(() => {
      set(libraryLoadedAtom, true)
    })
  await Promise.allSettled([statusReq, libReq])
}

async function refreshAll(): Promise<void> {
  if (refreshInFlight) {
    refreshQueued = true
    return refreshInFlight
  }
  refreshInFlight = (async () => {
    try {
      do {
        refreshQueued = false
        await runRefreshOnce()
      } while (refreshQueued)
    } finally {
      refreshInFlight = null
    }
  })()
  return refreshInFlight
}

async function saveReadSettings(patchOverride?: Partial<ReadSettings>): Promise<void> {
  const f = read(formAtom)
  const threshold = Number(f.thresholdInput)
  const apiKey = read(asrApiKeyInputAtom).trim()
  const readerApiKey = read(readerApiKeyInputAtom).trim()
  const patch: Record<string, any> = {
    uiLanguage: patchOverride?.uiLanguage ?? f.uiLanguage,
    readMode: patchOverride?.readMode ?? f.readMode,
    douyinMatchBilibili: patchOverride?.douyinMatchBilibili ?? f.douyinMatch,
    fetchComments: patchOverride?.fetchComments ?? f.fetchComments,
    fetchDanmaku: patchOverride?.fetchDanmaku ?? f.fetchDanmaku,
    asrMode: patchOverride?.asrMode ?? f.asrMode,
    asrProvider: patchOverride?.asrProvider ?? f.asrProvider,
    asrApiBase: (patchOverride?.asrApiBase ?? f.asrApiBase).trim(),
    asrModel: (patchOverride?.asrModel ?? f.asrModel).trim(),
    readerMode: patchOverride?.readerMode ?? f.readerMode,
    readerModel: (patchOverride?.readerModel ?? f.readerModel).trim(),
    readerApiBase: (patchOverride?.readerApiBase ?? f.readerApiBase).trim(),
    readerReuseAsrKey: patchOverride?.readerReuseAsrKey ?? f.readerReuseAsr,
    readerCustomPrompt: (patchOverride?.readerCustomPrompt ?? f.readerCustomPrompt).trim()
  }
  if (apiKey) patch.asrApiKey = apiKey
  if (readerApiKey) patch.readerApiKey = readerApiKey
  if (Number.isFinite(threshold) && threshold >= 500) patch.workerThresholdChars = Math.round(threshold)

  const res = await plugin.request('settings.update', patch)
  if (!res.ok) return
  applySettings(res.settings)
  if (apiKey) set(asrApiKeyInputAtom, '')
  if (readerApiKey) set(readerApiKeyInputAtom, '')
  const curStatus = read(statusAtom)
  if (curStatus) {
    set(statusAtom, {
      ...curStatus,
      asrCloudReady: Boolean(res.settings.hasAsrApiKey),
      settings: res.settings
    })
  }
  const m = getMessages(resolveUiLang((res.settings.uiLanguage as UiLanguagePref) || 'auto'))
  set(
    settingsSavedTip,
    apiKey
      ? m.savedKeyTip
      : patchOverride?.readerCustomPrompt !== undefined
        ? m.promptSavedTip
        : patchOverride?.readerMode
          ? m.readerSavedTip
          : m.savedThresholdTip(res.settings.workerThresholdChars)
  )
}

async function fetchReaderModels(modeOverride?: ReaderMode): Promise<void> {
  const f = read(formAtom)
  const mode = modeOverride ?? f.readerMode
  if (mode === 'off') {
    set(readerModelsAtom, [])
    set(readerModelsTipAtom, '')
    return
  }
  set(readerModelsBusyAtom, true)
  set(readerModelsTipAtom, '')
  const m = getMessages(read(resolvedLangAtom))
  try {
    const payload: { mode: ReaderMode; readerApiBase?: string; readerApiKey?: string; readerReuseAsrKey?: boolean } = {
      mode,
      readerReuseAsrKey: f.readerReuseAsr
    }
    if (f.readerApiBase.trim()) payload.readerApiBase = f.readerApiBase.trim()
    const apiKey = read(readerApiKeyInputAtom).trim()
    if (apiKey) payload.readerApiKey = apiKey
    const res = await plugin.request('reader.listModels', payload)
    if (res.ok) {
      set(readerModelsAtom, res.models || [])
      set(readerModelsTipAtom, m.tipModelsFetched((res.models || []).length))
    } else {
      set(readerModelsTipAtom, res.message || m.tipModelsFetchFail)
    }
  } catch (e: any) {
    set(readerModelsTipAtom, e?.message || m.tipModelsFetchFail)
  } finally {
    set(readerModelsBusyAtom, false)
  }
}

async function fetchAsrModels(): Promise<void> {
  const f = read(formAtom)
  set(asrModelsBusyAtom, true)
  set(asrModelsTipAtom, '')
  const m = getMessages(read(resolvedLangAtom))
  try {
    const payload: { asrProvider?: string; asrApiBase?: string; asrApiKey?: string } = { asrProvider: f.asrProvider }
    if (f.asrApiBase.trim()) payload.asrApiBase = f.asrApiBase.trim()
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

async function openPreview(ref: string, view?: PreviewView, opts?: { preserveTip?: boolean }): Promise<void> {
  const prevId = read(previewAtom)?.id
  set(pendingRemove, null)
  if (!opts?.preserveTip && prevId !== ref) {
    set(distillTipAtom, null)
    set(promptTipAtom, '')
    set(promptEditorOpenAtom, false)
  }
  const res = await plugin.request('library.show', view ? { ref, view } : { ref })
  if (res.ok && res.content !== undefined) {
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
      cleanedContent: res.cleanedContent ?? res.content,
      digestContent: res.digestContent ?? (res.hasDigest ? res.content : ''),
      rawContent: res.rawContent ?? res.content,
      injectionFlagged: Boolean(res.injectionFlagged),
      injectionLines: Array.isArray(res.injectionLines) ? res.injectionLines : []
    })
  }
}

function closePreview(): void {
  set(previewAtom, null)
  set(distillTipAtom, null)
  set(promptTipAtom, '')
  set(promptEditorOpenAtom, false)
}

function switchPreviewView(nextView: PreviewView): void {
  const cur = read(previewAtom)
  if (!cur || cur.view === nextView) return
  const content = nextView === 'digest' ? cur.digestContent : nextView === 'raw' ? cur.rawContent : cur.cleanedContent
  set(previewAtom, { ...cur, view: nextView, content, totalLines: content ? content.split(/\r?\n/).length : 0 })
}

async function runDistillCurrent(): Promise<void> {
  const cur = read(previewAtom)
  if (!cur || read(distillingIdAtom)) return
  const targetId = cur.id
  set(distillingIdAtom, targetId)
  set(distillTipAtom, null)
  const m = getMessages(read(resolvedLangAtom))
  try {
    const res = await plugin.request('library.distill', { ref: targetId }, { timeoutMs: 110_000 })
    if (read(previewAtom)?.id === targetId) {
      set(distillTipAtom, {
        id: targetId,
        ok: res.ok,
        text: res.ok ? m.tipDistillDone(res.model || '', res.chars || 0) : res.message || m.tipDistillFail
      })
    }
    if (res.ok) {
      if (read(previewAtom)?.id === targetId) {
        await openPreview(targetId, 'digest', { preserveTip: true })
      }
      await refreshAll()
    }
  } catch (e: any) {
    if (read(previewAtom)?.id === targetId) {
      set(distillTipAtom, { id: targetId, ok: false, text: e?.message || m.tipDistillFail })
    }
  } finally {
    if (read(distillingIdAtom) === targetId) set(distillingIdAtom, null)
  }
}

async function runUnderstand(forceAsr = false): Promise<void> {
  const source = read(urlInput).trim()
  if (!source) return
  set(fetching, true)
  set(fetchProgressAtom, { active: true, percent: 5, stage: 'start', detail: '' })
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
    set(fetchProgressAtom, null)
  }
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
      set(qrState, { qrcodeKey: '', qrImageSrc: '', qrAscii: '', qrPageUrl: '', statusText: res.message || m.qrStartFail, tone: 'danger' })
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
    set(qrState, { qrcodeKey: '', qrImageSrc: '', qrAscii: '', qrPageUrl: '', statusText: e?.message || m.qrStartFail, tone: 'danger' })
  } finally {
    set(busyAuth, false)
  }
}

async function pollQrLogin(): Promise<void> {
  const cur = read(qrState)
  if (!cur?.qrcodeKey) return
  const m = getMessages(read(resolvedLangAtom))
  set(busyAuth, true)
  try {
    const res = await plugin.request('bili.qrPoll', { qrcodeKey: cur.qrcodeKey }, { timeoutMs: 20_000 })
    if (res.status === 'confirmed') {
      set(qrState, { qrcodeKey: '', qrImageSrc: '', qrAscii: '', qrPageUrl: '', statusText: res.message, tone: 'success' })
      await refreshAll()
    } else {
      set(qrState, { ...cur, statusText: res.message, tone: res.status === 'expired' || res.status === 'error' ? 'danger' : 'warning' })
    }
  } catch (e: any) {
    set(qrState, { ...cur, statusText: e?.message || m.qrPollFail, tone: 'danger' })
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

async function mutateMcp(busyKey: string, action: () => Promise<{ ok: boolean; message: string }>, okText: string): Promise<void> {
  set(mcpBusyBotAtom, busyKey)
  set(mcpTipAtom, null)
  try {
    const res = await action()
    set(mcpTipAtom, { ok: res.ok, text: res.ok ? okText : res.message })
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
      text: res.status === 'running' ? m.tipAsrInstallStart : res.ok ? m.tipAsrInstallDone : res.message || m.tipAsrInstallFail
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
    }),
    plugin.on('video.progress', (payload) => {
      if (!payload || payload.active === false) {
        set(fetchProgressAtom, null)
        return
      }
      set(fetchProgressAtom, {
        active: true,
        percent: Math.max(0, Math.min(100, Number(payload.percent) || 0)),
        stage: String(payload.stage || ''),
        detail: String(payload.detail || '')
      })
    })
  )
  void refreshAll()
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

function renderLibraryRow(item: LibraryItemSummary, confirming: boolean, lang: ResolvedLang) {
  const m = getMessages(lang)
  if (confirming) {
    return (
      <Box key={item.id} direction="row" align="center" gap="sm" paddingX="sm" paddingY="xs" radius="md" border="danger" background="danger">
        <Box grow>
          <Text size="sm" weight="medium" truncate>{m.confirmDeleteTitle(item.title)}</Text>
          <Text size="xs" muted>{m.confirmDeleteDesc}</Text>
        </Box>
        <Button size="xs" variant="ghost" onPress={() => set(pendingRemove, null)}>{m.btnCancel}</Button>
        <Button size="xs" tone="danger" onPress={() => void removeItem(item)}>{m.btnConfirmDelete}</Button>
      </Box>
    )
  }
  return (
    <Box key={item.id} direction="row" align="start" gap="none" radius="md" border background="card" paddingY="xs">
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
      size="sm"
      variant={active === id ? 'solid' : 'ghost'}
      tone={active === id ? 'accent' : 'neutral'}
      onPress={() => {
        set(platformFilter, id)
        set(visibleLimitAtom, PAGE_SIZE)
      }}
    >
      {label}
    </Button>
  )
}

export default function Panel() {
  const st = read(statusAtom)
  const f = read(formAtom)
  const tab = read(activeTab)
  const lang = read(resolvedLangAtom)
  const m = getMessages(lang)
  const isFetching = read(fetching)
  const lastResult = read(fetchResult)
  const items = read(itemsAtom)
  const visibleLimit = read(visibleLimitAtom)
  const visibleItems = items.length > visibleLimit ? items.slice(0, visibleLimit) : items
  const platformStats = read(platformStatsAtom)
  const filter = read(platformFilter)
  const moreOpen = read(morePlatformsOpenAtom)
  const overflowPlatforms = platformStats.slice(MAX_VISIBLE_PLATFORM_CHIPS)
  const isOverflowSelected = overflowPlatforms.some((p) => p.id === filter)
  const shownPlatforms = moreOpen ? platformStats : platformStats.slice(0, MAX_VISIBLE_PLATFORM_CHIPS)
  const preview = read(previewAtom)
  const qr = read(qrState)
  const authBusy = read(busyAuth)
  const confirmingId = read(pendingRemove)
  const canFetch = read(urlInput).trim().length > 0 && !isFetching
  const loggedIn = Boolean(st?.hasBiliCookie)
  const bots = st?.mcp?.bots || []
  const connectedBotCount = bots.filter((b) => b.connected).length

  const mcpBotsBody = (
    <Stack gap="sm">
      <Row justify="between" align="center" wrap>
        <Text size="xs" muted>{m.mcpDesc}</Text>
        {bots.some((b) => !b.connected) ? (
          <Button
            size="xs"
            variant="outline"
            disabled={read(mcpBusyBotAtom) !== null}
            onPress={() => {
              const pending = bots.filter((b) => !b.connected).map((b) => b.name)
              if (pending.length) {
                void mutateMcp('__ALL__', () => plugin.request('mcp.registerAllBots', { botNames: pending }), m.tipMcpConnectedAll(pending.length))
              }
            }}
          >
            {read(mcpBusyBotAtom) === '__ALL__' ? m.mcpBtnRegistering : m.mcpBtnRegisterAll}
          </Button>
        ) : null}
      </Row>
      {bots.length > 0 ? (
        <Stack gap="xs">
          {bots.map((b) => {
            const lockedInherited = Boolean(b.connected) && b.removable === false
            return (
              <Switch
                key={b.id}
                label={b.agent ? `${b.name} (${b.agent})` : b.name}
                checked={Boolean(b.connected)}
                disabled={read(mcpBusyBotAtom) !== null || lockedInherited}
                onChange={(checked) => {
                  const target = b.name.trim()
                  if (!target) return
                  if (checked) {
                    void mutateMcp(target, () => plugin.request('mcp.registerBot', { botName: target }), m.tipMcpConnected(target))
                  } else {
                    void mutateMcp(`rm:${target}`, () => plugin.request('mcp.unregisterBot', { botName: target, toolName: b.toolName }), m.tipMcpDisconnected(target))
                  }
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
          <Text size="xs" muted>{m.mcpNoBotsHint}</Text>
          <Code block>{st.mcp.orcaCliCommand}</Code>
        </Stack>
      ) : null}
      {st?.mcp?.mcpJson ? (
        <Collapsible title={m.mcpOtherAgents} defaultOpen={false}>
          <Stack gap="xs">
            {st.mcp.claudeCliCommand ? <><Text size="xs" muted>{m.mcpClaudeHint}</Text><Code block>{st.mcp.claudeCliCommand}</Code></> : null}
            {st.mcp.codexCliCommand ? <><Text size="xs" muted>{m.mcpCodexHint}</Text><Code block>{st.mcp.codexCliCommand}</Code></> : null}
            <Text size="xs" muted>{m.mcpCursorHint}</Text>
            <Code block>{st.mcp.mcpJson}</Code>
          </Stack>
        </Collapsible>
      ) : null}
    </Stack>
  )

  const biliAccountCard = (
    <Box padding="md" radius="lg" border background="card">
      <Stack gap="md">
        <Row justify="between" align="center" wrap>
          <Stack gap="none">
            <Heading level={3}>{m.biliCardTitle}</Heading>
            <Text size="xs" muted>{m.biliCardDesc}</Text>
          </Stack>
          <Badge tone={loggedIn ? 'success' : 'warning'}>{loggedIn ? st?.biliUname || m.statusLoggedIn : m.statusLoggedOut}</Badge>
        </Row>
        <Row gap="sm" align="center" wrap>
          <Button icon={qr?.qrcodeKey ? 'refresh' : 'link'} disabled={authBusy} onPress={() => void startQrLogin()}>
            {qr?.qrcodeKey ? m.btnRefreshQr : loggedIn ? m.btnRescanQr : m.btnScanQr}
          </Button>
          {qr?.qrcodeKey ? (
            <Button variant="outline" icon="check" disabled={authBusy} onPress={() => void pollQrLogin()}>{m.btnCheckQr}</Button>
          ) : null}
          {loggedIn ? (
            <Button variant="ghost" tone="danger" size="sm" disabled={authBusy} onPress={() => void logoutBili()}>{m.btnLogout}</Button>
          ) : null}
        </Row>
        {qr ? (
          <Stack gap="sm">
            <Callout tone={qr.tone} title={m.qrStatusTitle}><Text size="xs">{qr.statusText}</Text></Callout>
            {qr.qrPageUrl ? <Row justify="center"><Link href={qr.qrPageUrl}>{m.qrOpenHdLink}</Link></Row> : null}
            {qr.qrImageSrc ? (
              <Box align="center" padding="md" radius="md" background="muted">
                <Image src={qr.qrImageSrc} alt={m.qrAlt} size="lg" fit="contain" rounded />
              </Box>
            ) : qr.qrAscii ? (
              <Box padding="sm" radius="md" border background="card" scroll="x"><Code block>{qr.qrAscii}</Code></Box>
            ) : null}
          </Stack>
        ) : null}
      </Stack>
    </Box>
  )

  const chinaSwitches = (
    <>
      <Switch
        label={m.optDanmaku}
        checked={f.fetchDanmaku}
        onChange={(checked) => {
          patchForm({ fetchDanmaku: checked })
          void saveReadSettings({ fetchDanmaku: checked })
        }}
      />
      <Switch
        label={m.optDouyinMatch}
        checked={f.douyinMatch}
        onChange={(checked) => {
          patchForm({ douyinMatch: checked })
          void saveReadSettings({ douyinMatchBilibili: checked })
        }}
      />
    </>
  )

  const rSlot = detectReaderPreset(f.readerApiBase)
  const rMasked = f.readerApiKeysMasked[rSlot] || (rSlot === detectReaderPreset(st?.settings?.readerApiBase || '') ? f.readerApiKeyMasked : '')
  const rHasKey = Boolean(rMasked) || (rSlot === detectReaderPreset(st?.settings?.readerApiBase || '') && f.hasReaderApiKey)

  const activeAsrPresetId = detectAsrPreset(f.asrApiBase)
  const activeAsrPreset = ASR_PRESETS.find((p) => p.id === activeAsrPresetId)
  const providerDisplay = activeAsrPreset ? (lang === 'en' ? activeAsrPreset.labelEn : activeAsrPreset.labelZh) : (lang === 'en' ? 'Custom API' : '自定义接口')
  const savedAsrSlot = detectAsrPreset(st?.settings?.asrApiBase || '')
  const slotMaskedKey = f.asrApiKeysMasked[activeAsrPresetId] || (activeAsrPresetId === savedAsrSlot ? f.asrApiKeyMasked : '')
  const slotHasKey = Boolean(slotMaskedKey) || (activeAsrPresetId === savedAsrSlot && f.hasAsrApiKey)
  const asrModelChoices = Array.from(new Set([f.asrModel, ...(activeAsrPreset?.models || []), ...read(asrModelsAtom)].filter(Boolean)))
  const selectedAsrModel = f.asrModel || asrModelChoices[0] || 'FunAudioLLM/SenseVoiceSmall'

  return (
    <Box padding="sm">
      <Stack gap="md">
        <Row justify="between" align="center" wrap>
          <Stack gap="none">
            <Heading level={2}>Video Reader</Heading>
            <Text size="xs" muted>{m.subtitle}</Text>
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

        <Tabs label="Navigation" value={tab} onChange={(v) => set(activeTab, v as TabId)}>
          <Tab value="fetch" label={m.tabFetch} icon="blocks">
            <Box paddingY="sm">
              <Stack gap="md">
                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="md">
                    <Stack gap="xs">
                      <Heading level={3}>{m.pasteTitle}</Heading>
                      <Text size="xs" muted>{m.pasteHint}</Text>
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
                    {isFetching ? (
                      read(fetchProgressAtom)?.detail ? (
                        <Stack gap="xs">
                          <Progress
                            label={`${read(fetchProgressAtom)?.detail} (${read(fetchProgressAtom)?.percent ?? 0}%)`}
                            value={read(fetchProgressAtom)?.percent ?? 0}
                          />
                        </Stack>
                      ) : (
                        <Spinner label={m.spinnerFetching} />
                      )
                    ) : null}
                    <Collapsible title={m.fetchOptionsLabel} defaultOpen={false}>
                      <Stack gap="xs">
                        <Switch label={m.optForceAsr} checked={read(forceAsrAtom)} onChange={(checked) => set(forceAsrAtom, checked)} />
                        <Switch
                          label={m.optComments}
                          checked={f.fetchComments}
                          onChange={(checked) => {
                            patchForm({ fetchComments: checked })
                            void saveReadSettings({ fetchComments: checked })
                          }}
                        />
                        {lang === 'zh' ? chinaSwitches : (
                          <Collapsible title={m.chinaPlatformsLabel} defaultOpen={false}><Stack gap="xs">{chinaSwitches}</Stack></Collapsible>
                        )}
                      </Stack>
                    </Collapsible>
                  </Stack>
                </Box>

                {lastResult ? (
                  lastResult.ok ? (
                    <Callout tone="success" icon="check" title={lastResult.title || m.fetchDoneTitle}>
                      <Stack gap="xs">
                        <Text size="xs" muted>{m.fetchDoneMeta(lastResult.chars ?? 0)}</Text>
                        <Row>
                          <Button
                            size="sm"
                            variant="outline"
                            icon="next"
                            onPress={async () => {
                              set(activeTab, 'library')
                              if (lastResult.archiveId) await openPreview(lastResult.archiveId)
                            }}
                          >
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
                  {connectedBotCount > 0 ? (
                    <Collapsible title={m.mcpConnectedSummary(connectedBotCount)} defaultOpen={false}>{mcpBotsBody}</Collapsible>
                  ) : (
                    <Stack gap="sm">
                      <Heading level={3}>{m.mcpTitle}</Heading>
                      {mcpBotsBody}
                    </Stack>
                  )}
                </Box>

                <Callout tone="neutral" icon="info" title={m.safetyNoticeTitle}>
                  <Text size="xs">{m.safetyNoticeDesc}</Text>
                </Callout>
              </Stack>
            </Box>
          </Tab>

          <Tab value="library" label={m.tabLibrary} icon="book">
            <Box paddingY="sm">
              {preview ? (
                <Stack gap="sm">
                  <Row justify="between" align="center">
                    <Button variant="ghost" size="sm" onPress={closePreview}>{m.btnBackList}</Button>
                    {preview.sourceUrl ? <Link href={preview.sourceUrl}>{m.linkOpenOriginal}</Link> : null}
                  </Row>
                  <Stack gap="xs">
                    <Heading level={2}>{preview.title}</Heading>
                    <Text size="xs" muted>
                      {[preview.author, platformLabel(preview.sourceType, preview.route, lang), m.linesCount(preview.totalLines)].filter(Boolean).join(' · ')}
                    </Text>
                  </Stack>
                  {preview.injectionFlagged ? (
                    <Callout tone="warning" icon="warning" title={m.injectionWarnTitle}>
                      <Text size="xs">{m.injectionWarnBody(preview.injectionLines)}</Text>
                    </Callout>
                  ) : null}
                  <Tabs label="View" value={preview.view} onChange={(v) => switchPreviewView(v as PreviewView)}>
                    <Tab value="raw" label={m.viewRaw}>
                      <Box padding="md" radius="lg" border background="card" maxHeight={460} scroll="y">
                        <CodeView code={preview.rawContent} language="markdown" wrap />
                      </Box>
                    </Tab>
                    <Tab value="cleaned" label={m.viewCleaned}>
                      <Box padding="md" radius="lg" border background="card" maxHeight={460} scroll="y">
                        <Markdown content={preview.cleanedContent} />
                      </Box>
                    </Tab>
                    <Tab value="digest" label={preview.hasDigest ? m.viewDigestDone : m.viewDigest}>
                      {(() => {
                        const activeTip = read(distillTipAtom)?.id === preview.id ? read(distillTipAtom) : null
                        const isDistillingThis = read(distillingIdAtom) === preview.id
                        const promptOpen = read(promptEditorOpenAtom)
                        const hasReader = f.readerMode !== 'off'
                        return (
                          <Box radius="lg" border background="card">
                            {hasReader ? (
                              <>
                                <Box paddingX="md" paddingY="xs">
                                  <Row justify="between" align="center" gap="xs">
                                    {isDistillingThis ? (
                                      <Spinner label={m.btnDistilling} />
                                    ) : (
                                      <Text size="xs" muted={!f.readerCustomPrompt} tone={f.readerCustomPrompt ? 'accent' : 'neutral'} truncate>
                                        {f.readerCustomPrompt ? m.digestHeaderCustom : m.digestHeaderDefault}
                                      </Text>
                                    )}
                                    <Row gap="xs" align="center">
                                      <Button
                                        size="xs"
                                        variant="ghost"
                                        tone={promptOpen || f.readerCustomPrompt ? 'accent' : 'neutral'}
                                        icon="edit"
                                        onPress={() => {
                                          set(promptTipAtom, '')
                                          set(promptEditorOpenAtom, !promptOpen)
                                        }}
                                      >
                                        {m.customPromptTitle}
                                      </Button>
                                      {preview.hasDigest ? (
                                        <Button
                                          size="xs"
                                          variant="ghost"
                                          tone="neutral"
                                          icon="refresh"
                                          disabled={Boolean(read(distillingIdAtom))}
                                          onPress={() => void runDistillCurrent()}
                                        >
                                          {isDistillingThis ? m.btnDistilling : m.btnRedistill}
                                        </Button>
                                      ) : null}
                                    </Row>
                                  </Row>
                                </Box>
                                <Separator />
                                {activeTip ? (
                                  <>
                                    <Box paddingX="md" paddingY="xs" background={activeTip.ok ? 'success' : 'danger'}>
                                      <Text size="xs" tone={activeTip.ok ? 'success' : 'danger'}>{activeTip.text}</Text>
                                    </Box>
                                    <Separator />
                                  </>
                                ) : null}
                                {promptOpen ? (
                                  <>
                                    <Box padding="md" background="muted">
                                      <Stack gap="sm">
                                        <Text size="xs" muted>{m.customPromptDesc}</Text>
                                        <Textarea
                                          label={m.customPromptLabel}
                                          labelHidden
                                          rows={4}
                                          placeholder={st?.defaultReaderPrompt || ''}
                                          value={f.readerCustomPrompt}
                                          onChange={(v) => patchForm({ readerCustomPrompt: v })}
                                        />
                                        <Row justify="between" align="center" gap="xs">
                                          <Box>{read(promptTipAtom) ? <Text size="xs" tone="success">{read(promptTipAtom)}</Text> : null}</Box>
                                          <Row gap="xs" align="center">
                                            {f.readerCustomPrompt ? (
                                              <Button
                                                size="xs"
                                                variant="ghost"
                                                onPress={async () => {
                                                  patchForm({ readerCustomPrompt: '' })
                                                  await saveReadSettings({ readerCustomPrompt: '' })
                                                  set(promptTipAtom, m.promptSavedTip)
                                                }}
                                              >
                                                {m.btnResetPrompt}
                                              </Button>
                                            ) : null}
                                            <Button
                                              size="xs"
                                              variant="outline"
                                              icon="check"
                                              onPress={async () => {
                                                await saveReadSettings({ readerCustomPrompt: read(formAtom).readerCustomPrompt })
                                                set(promptTipAtom, m.promptSavedTip)
                                              }}
                                            >
                                              {m.btnSavePrompt}
                                            </Button>
                                          </Row>
                                        </Row>
                                      </Stack>
                                    </Box>
                                    <Separator />
                                  </>
                                ) : null}
                              </>
                            ) : null}
                            <Box padding="md" maxHeight={460} scroll="y">
                              {preview.hasDigest && preview.digestContent ? (
                                <Markdown content={preview.digestContent} />
                              ) : (
                                <EmptyState icon="lightbulb" title={m.noDigestTitle} description={hasReader ? m.noDigestDescReader : m.noDigestDesc}>
                                  {hasReader ? (
                                    <Button
                                      size="sm"
                                      variant="solid"
                                      tone="accent"
                                      icon="lightbulb"
                                      disabled={Boolean(read(distillingIdAtom))}
                                      onPress={() => void runDistillCurrent()}
                                    >
                                      {isDistillingThis ? m.btnDistilling : m.btnDistillNow}
                                    </Button>
                                  ) : null}
                                </EmptyState>
                              )}
                            </Box>
                          </Box>
                        )
                      })()}
                    </Tab>
                  </Tabs>
                  <Row justify="start">
                    <Button variant="ghost" size="sm" onPress={closePreview}>{m.btnBackList}</Button>
                  </Row>
                </Stack>
              ) : (
                <Stack gap="md">
                  <Input
                    label={m.searchLabel}
                    labelHidden
                    type="search"
                    placeholder={m.searchPlaceholder}
                    value={read(searchQuery)}
                    onChange={(q) => {
                      set(searchQuery, q)
                      set(visibleLimitAtom, PAGE_SIZE)
                    }}
                  />
                  {!read(libraryLoadedAtom) ? (
                    <Box padding="md" radius="lg" border background="card">
                      <Stack gap="sm">
                        <Spinner label={m.libraryLoading} />
                        <Skeleton shape="text" lines={3} label={m.libraryLoading} />
                      </Stack>
                    </Box>
                  ) : (
                    <>
                      <Row gap="sm" align="center" wrap>
                        {renderFilterChip('all', m.filterAll, filter)}
                        {shownPlatforms.map((p) => renderFilterChip(p.id, platformShortLabel(p.id, lang), filter))}
                        {overflowPlatforms.length > 0 ? (
                          <IconButton
                            icon={moreOpen ? 'collapse' : 'more'}
                            label={moreOpen ? m.filterLessTip : m.filterMoreTip(overflowPlatforms.length)}
                            tooltip={moreOpen ? m.filterLessTip : m.filterMoreTip(overflowPlatforms.length)}
                            size="sm"
                            variant={isOverflowSelected && !moreOpen ? 'outline' : 'ghost'}
                            tone={isOverflowSelected && !moreOpen ? 'accent' : 'neutral'}
                            onPress={() => set(morePlatformsOpenAtom, !moreOpen)}
                          />
                        ) : null}
                      </Row>
                      {read(dedupeTip) ? <Callout tone="neutral" icon="info"><Text size="xs">{read(dedupeTip)}</Text></Callout> : null}
                      {read(removeTip) ? <Callout tone="neutral" icon="info"><Text size="xs">{read(removeTip)}</Text></Callout> : null}
                      {read(allItemsAtom).length > 0 ? (
                        <Row justify="between" align="center">
                          <Text size="xs" muted>{m.totalItems(items.length)}</Text>
                          <IconButton icon="layers" label={m.dedupeLabel} tooltip={m.dedupeLabel} variant="ghost" size="xs" onPress={() => void runDedupe()} />
                        </Row>
                      ) : null}
                      {items.length === 0 ? (
                        <EmptyState icon="book" title={m.emptyTitle} description={m.emptyDesc} />
                      ) : (
                        <Stack gap="xs">
                          {visibleItems.map((item) => renderLibraryRow(item, confirmingId === item.id, lang))}
                          {items.length > visibleLimit ? (
                            <Button size="sm" variant="ghost" onPress={() => set(visibleLimitAtom, visibleLimit + PAGE_SIZE)}>
                              {m.btnShowMore(items.length - visibleLimit)}
                            </Button>
                          ) : null}
                        </Stack>
                      )}
                    </>
                  )}
                </Stack>
              )}
            </Box>
          </Tab>

          <Tab value="auth" label={m.tabSettings} icon="settings">
            <Box paddingY="sm">
              <Stack gap="md">
                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="md">
                    <Stack gap="none">
                      <Heading level={3}>{m.readStrategyTitle}</Heading>
                      <Text size="xs" muted>{m.readStrategyDesc}</Text>
                    </Stack>
                    <Stack gap="sm">
                      <Select
                        label={m.readModeLabel}
                        value={f.readMode}
                        options={[
                          { value: 'auto', label: lang === 'en' ? 'Auto (digest long or flagged)' : '自动分流（超阈值或高风险先提纯）' },
                          { value: 'worker', label: lang === 'en' ? 'Always digest first (max isolation)' : '全部先提纯（最高安全隔离）' },
                          { value: 'direct', label: lang === 'en' ? 'Always read directly (high risk)' : '始终由主 Bot 直读（高风险）' }
                        ]}
                        onChange={(v) => {
                          const mode = v as 'auto' | 'direct' | 'worker'
                          patchForm({ readMode: mode })
                          void saveReadSettings({ readMode: mode })
                        }}
                      />
                      {f.readMode === 'auto' ? (
                        <Input
                          label={m.thresholdLabel}
                          placeholder="5000"
                          value={f.thresholdInput}
                          onChange={(v) => patchForm({ thresholdInput: v })}
                          onSubmit={() => void saveReadSettings()}
                        />
                      ) : null}
                      {f.readMode === 'direct' ? (
                        <Callout tone="warning" icon="warning" title={m.directModeWarnTitle}>
                          <Text size="xs">{m.directModeWarnDesc}</Text>
                        </Callout>
                      ) : null}
                    </Stack>
                    <Box paddingY="xs"><Separator /></Box>
                    <Stack gap="sm">
                      <Select
                        label={m.readerModeLabel}
                        value={f.readerMode}
                        options={[
                          { value: 'off', label: lang === 'en' ? 'Off' : '关闭' },
                          { value: 'cli_codex', label: lang === 'en' ? `Codex CLI${st?.readerClis?.codex?.ready ? '' : ' (not found)'}` : `本机 Codex 套餐${st?.readerClis?.codex?.ready ? '' : '（未检测到）'}` },
                          { value: 'cli_agy', label: lang === 'en' ? `Antigravity CLI${st?.readerClis?.agy?.ready ? '' : ' (not found)'}` : `本机 Antigravity 套餐${st?.readerClis?.agy?.ready ? '' : '（未检测到）'}` },
                          { value: 'cli_claude', label: lang === 'en' ? `Claude Code CLI${st?.readerClis?.claude?.ready ? '' : ' (not found)'}` : `本机 Claude 套餐${st?.readerClis?.claude?.ready ? '' : '（未检测到）'}` },
                          { value: 'http', label: 'HTTP API' }
                        ]}
                        onChange={(v) => {
                          const rMode = v as ReaderMode
                          patchForm({ readerMode: rMode, readerModel: '' })
                          set(readerModelsAtom, [])
                          set(readerModelsTipAtom, '')
                          void saveReadSettings({ readerMode: rMode, readerModel: '' })
                        }}
                      />
                      {f.readerMode === 'off' ? (
                        <Text size="xs" muted>{m.readerOffHint}</Text>
                      ) : null}
                      {f.readerMode !== 'off' ? (
                        <Stack gap="sm">
                          {f.readerMode === 'http' ? (
                            <>
                              <Select
                                label={m.readerHttpPresetLabel}
                                value={rSlot}
                                options={READER_HTTP_PRESETS.map((p) => ({ value: p.id, label: lang === 'en' ? p.labelEn : p.labelZh }))}
                                onChange={(id) => {
                                  const preset = READER_HTTP_PRESETS.find((p) => p.id === id)
                                  if (preset) {
                                    patchForm({ readerApiBase: preset.apiBase, readerModel: preset.model })
                                    set(readerModelsAtom, preset.model ? [preset.model] : [])
                                  }
                                }}
                              />
                              {rSlot === 'custom' ? (
                                <Input label={m.readerApiBaseLabel} placeholder="https://api.siliconflow.cn/v1" value={f.readerApiBase} onChange={(v) => patchForm({ readerApiBase: v })} />
                              ) : null}
                              <Switch
                                label={m.readerReuseAsrLabel}
                                checked={f.readerReuseAsr}
                                onChange={(checked) => {
                                  patchForm({ readerReuseAsr: checked })
                                  void saveReadSettings({ readerReuseAsrKey: checked })
                                }}
                              />
                              <Input
                                type="password"
                                label={rMasked ? m.readerApiKeySavedMasked(rMasked) : rHasKey ? m.readerApiKeySaved : m.readerApiKeyLabel}
                                placeholder={rMasked ? m.asrKeyPlaceholderMasked(rMasked) : rHasKey ? m.asrKeyPlaceholderSaved : 'sk-...'}
                                value={read(readerApiKeyInputAtom)}
                                onChange={(v) => set(readerApiKeyInputAtom, v)}
                                onSubmit={() => void saveReadSettings()}
                              />
                            </>
                          ) : null}
                          <Stack gap="xs">
                            <Row justify="between" align="center" gap="xs">
                              <Text size="sm" weight="medium">{m.readerModelLabel}</Text>
                              <Row gap="xs" align="center">
                                {read(readerModelsTipAtom) ? <Text size="xs" muted>{read(readerModelsTipAtom)}</Text> : null}
                                <Button size="xs" variant="ghost" icon="refresh" disabled={read(readerModelsBusyAtom)} onPress={() => fetchReaderModels()}>
                                  {read(readerModelsBusyAtom) ? m.btnFetchingModels : m.btnFetchModels}
                                </Button>
                              </Row>
                            </Row>
                            <Select
                              label={m.readerModelLabel}
                              labelHidden
                              value={f.readerModel || READER_MODEL_AUTO}
                              options={[
                                { value: READER_MODEL_AUTO, label: m.readerModelAuto },
                                ...Array.from(new Set([f.readerModel, ...read(readerModelsAtom)].filter(Boolean))).map((id) => ({ value: id, label: id }))
                              ]}
                              onChange={(v) => {
                                const next = v === READER_MODEL_AUTO ? '' : v
                                patchForm({ readerModel: next })
                                void saveReadSettings({ readerModel: next })
                              }}
                            />
                          </Stack>
                          {f.readerMode === 'http' ? (
                            <Row justify="between" align="center">
                              <Button size="sm" variant="outline" icon="check" onPress={() => void saveReadSettings()}>{m.btnSaveSettings}</Button>
                              {read(settingsSavedTip) ? <Text muted size="xs">{read(settingsSavedTip)}</Text> : null}
                            </Row>
                          ) : null}
                        </Stack>
                      ) : null}
                    </Stack>
                  </Stack>
                </Box>

                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="sm">
                    <Stack gap="none">
                      <Heading level={3}>{m.readAsrTitle}</Heading>
                      <Text size="xs" muted>{m.readAsrDesc}</Text>
                    </Stack>
                    <Select
                      label={m.asrModeLabel}
                      value={f.asrMode}
                      options={[
                        { value: 'auto', label: lang === 'en' ? 'Auto (cloud first, else local)' : '自动（优先云端，否则离线）' },
                        { value: 'cloud', label: lang === 'en' ? 'Cloud API only' : '仅云端 API' },
                        { value: 'local', label: lang === 'en' ? 'Local offline only' : '仅本机离线' }
                      ]}
                      onChange={(v) => {
                        const mode = v as 'auto' | 'cloud' | 'local'
                        patchForm({ asrMode: mode })
                        void saveReadSettings({ asrMode: mode })
                      }}
                    />
                    {f.asrMode !== 'local' ? (
                      <Collapsible title={m.asrCloudConfigTitle(providerDisplay, slotHasKey)} defaultOpen={!slotHasKey && f.asrMode === 'cloud'}>
                        <Stack gap="sm">
                          <Select
                            label={m.asrPresetLabel}
                            value={activeAsrPresetId}
                            options={ASR_PRESETS.map((p) => ({ value: p.id, label: lang === 'en' ? p.labelEn : p.labelZh }))}
                            onChange={(id) => {
                              const preset = ASR_PRESETS.find((p) => p.id === id)
                              if (preset) {
                                patchForm({
                                  asrProvider: preset.provider,
                                  asrApiBase: preset.apiBase,
                                  ...(preset.model ? { asrModel: preset.model } : {})
                                })
                                set(asrModelsAtom, [...preset.models])
                                set(asrModelsTipAtom, '')
                              }
                            }}
                          />
                          {activeAsrPresetId === 'custom' ? (
                            <Input
                              label={m.asrBaseLabel}
                              placeholder="https://api.siliconflow.cn/v1"
                              value={f.asrApiBase}
                              onChange={(v) => {
                                const lower = v.toLowerCase()
                                const prov = lower.includes('dashscope.aliyuncs.com')
                                  ? 'dashscope'
                                  : lower.includes('api.deepgram.com')
                                    ? 'deepgram'
                                    : lower.includes('openspeech.bytedance.com')
                                      ? 'volcengine'
                                      : 'openai'
                                patchForm({ asrApiBase: v, asrProvider: prov })
                              }}
                            />
                          ) : null}
                          <Stack gap="xs">
                            <Row justify="between" align="center" gap="xs">
                              <Text size="sm" weight="medium">{m.asrModelLabel}</Text>
                              <Row gap="xs" align="center">
                                {read(asrModelsTipAtom) ? <Text size="xs" muted>{read(asrModelsTipAtom)}</Text> : null}
                                <Button size="xs" variant="ghost" icon="refresh" disabled={read(asrModelsBusyAtom)} onPress={() => fetchAsrModels()}>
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
                                patchForm({ asrModel: v })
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
                                  : activeAsrPreset ? (lang === 'en' ? activeAsrPreset.keyHintEn : activeAsrPreset.keyHintZh) : 'API Key'
                            }
                            value={read(asrApiKeyInputAtom)}
                            onChange={(v) => set(asrApiKeyInputAtom, v)}
                            onSubmit={() => void saveReadSettings()}
                          />
                          <Row justify="between" align="center">
                            <Button size="sm" variant="outline" icon="check" onPress={() => void saveReadSettings()}>{m.btnSaveSettings}</Button>
                            {read(settingsSavedTip) ? <Text muted size="xs">{read(settingsSavedTip)}</Text> : null}
                          </Row>
                        </Stack>
                      </Collapsible>
                    ) : null}
                  </Stack>
                </Box>

                {lang === 'zh' ? biliAccountCard : <Collapsible title={m.chinaPlatformsLabel} defaultOpen={false}>{biliAccountCard}</Collapsible>}

                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="sm">
                    <Heading level={3}>{m.generalTitle}</Heading>
                    <Select
                      label={m.langLabel}
                      value={f.uiLanguage}
                      options={[
                        { value: 'auto', label: 'Auto (Follow system locale)' },
                        { value: 'en', label: 'English' },
                        { value: 'zh', label: '简体中文' }
                      ]}
                      onChange={(v) => {
                        const nextLang = v as UiLanguagePref
                        patchForm({ uiLanguage: nextLang })
                        void saveReadSettings({ uiLanguage: nextLang })
                      }}
                    />
                  </Stack>
                </Box>

                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="sm">
                    <Heading level={3}>{m.envTitle}</Heading>
                    <Row justify="between" align="center">
                      <Text size="sm" muted>{m.envFfmpeg}</Text>
                      <Badge tone={st?.ffmpegReady ? 'success' : 'warning'}>{st?.ffmpegReady ? m.badgeReady : m.badgeNotFound}</Badge>
                    </Row>
                    <Separator />
                    <Row justify="between" align="center">
                      <Text size="sm" muted>{m.envYtDlp}</Text>
                      <Badge tone={st?.ytDlpReady ? 'success' : 'warning'}>{st?.ytDlpReady ? m.badgeReady : m.badgeMissing}</Badge>
                    </Row>
                    {!st?.ffmpegReady || !st?.ytDlpReady ? (
                      <Stack gap="xs">
                        <Text size="xs" muted>{m.installHint}</Text>
                        <Code block>{m.installHintCmd}</Code>
                      </Stack>
                    ) : null}
                    <Separator />
                    <Row justify="between" align="center">
                      <Text size="sm" muted>{m.envLocalAsr}</Text>
                      <Badge tone={st?.asrLocalReady ? 'success' : 'warning'}>{st?.asrLocalReady ? m.badgeReady : m.badgeMissing}</Badge>
                    </Row>
                    {!st?.asrLocalReady ? (
                      <Stack gap="xs">
                        <Text size="xs" muted>{m.asrInstallNote}</Text>
                        <Row>
                          <Button size="sm" variant="outline" icon="download" disabled={read(asrInstallingAtom)} onPress={() => void installOfflineAsr()}>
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
                      <Text size="sm" muted>{m.envCloudAsr}</Text>
                      <Badge tone={st?.asrCloudReady ? 'success' : 'neutral'}>{st?.asrCloudReady ? m.badgeReady : m.badgeUnconfiguredLocal}</Badge>
                    </Row>
                    <Separator />
                    <Row justify="between" align="center">
                      <Text size="sm" muted>{m.envItems}</Text>
                      <Text size="sm" weight="medium">{st ? m.totalItems(st.itemCount) : '-'}</Text>
                    </Row>
                    <Separator />
                    <Stack gap="xs">
                      <Text size="sm" muted>{m.envPath}</Text>
                      <Code block>{st?.textlibRoot || '-'}</Code>
                    </Stack>
                  </Stack>
                </Box>

                {st?.pluginVersion ? (
                  <Box paddingX="xs">
                    <Row justify="between" align="center">
                      <Text size="xs" muted>{m.pluginVersionLabel}</Text>
                      <Text size="xs" muted>{`Video Reader v${st.pluginVersion}`}</Text>
                    </Row>
                  </Box>
                ) : null}
              </Stack>
            </Box>
          </Tab>
        </Tabs>
      </Stack>
    </Box>
  )
}
