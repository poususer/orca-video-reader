import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Code,
  CodeView,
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
import type { LibraryItemSummary, StatusOutput, UnderstandOutput } from './protocol'

type TabId = 'fetch' | 'library' | 'auth'
type PlatformFilter = 'all' | 'bilibili' | 'douyin' | 'other'
type PreviewView = 'cleaned' | 'digest' | 'raw'

const activeTab = atom<TabId>('tab', 'fetch', { persist: 'plugin' })
const statusAtom = atom<StatusOutput | null>(null)
const urlInput = atom('')
const fetching = atom(false)
const fetchResult = atom<UnderstandOutput | null>(null)

const searchQuery = atom('')
const platformFilter = atom<PlatformFilter>('all')
const allItemsAtom = atom<LibraryItemSummary[]>([])
/** Platform filter and search run in memory: zero IPC, instant on every click and keystroke. */
const itemsAtom = derived<LibraryItemSummary[]>(() => {
  const all = read(allItemsAtom)
  const platform = read(platformFilter)
  const q = read(searchQuery).trim().toLowerCase()
  return all.filter((item) => {
    if (platform === 'other') {
      if (item.sourceType === 'bilibili' || item.sourceType === 'douyin') return false
    } else if (platform !== 'all' && item.sourceType !== platform) {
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

const readModeAtom = atom<'auto' | 'direct' | 'worker'>('auto')
const thresholdInputAtom = atom('5000')
const douyinMatchAtom = atom(true)
const fetchCommentsAtom = atom(false)
const fetchDanmakuAtom = atom(false)
const ASR_PRESETS = [
  { id: 'siliconflow', provider: 'openai', label: '硅基流动 SiliconFlow（免费 · SenseVoiceSmall）', apiBase: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/SenseVoiceSmall', keyHint: '粘贴 API Key（如 sk-... / pk-...）' },
  { id: 'dashscope', provider: 'dashscope', label: '阿里云百炼 DashScope（qwen3-asr-flash · 中文强）', apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3-asr-flash', keyHint: '粘贴 DashScope API Key（sk-...）' },
  { id: 'volcengine', provider: 'volcengine', label: '火山引擎豆包 ASR 极速版（中文口音/术语强）', apiBase: 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash', model: 'volc.bigasr.auc_turbo', keyHint: '格式：AppID:AccessToken' },
  { id: 'deepgram', provider: 'deepgram', label: 'Deepgram（nova-3 · 注册送 $200 额度）', apiBase: 'https://api.deepgram.com/v1', model: 'nova-3', keyHint: '粘贴 Deepgram API Key' },
  { id: 'groq', provider: 'openai', label: 'Groq（高免费额度 · whisper-large-v3-turbo）', apiBase: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo', keyHint: '粘贴 Groq API Key（gsk_...）' },
  { id: 'openai', provider: 'openai', label: 'OpenAI 官方（gpt-4o-mini-transcribe）', apiBase: 'https://api.openai.com/v1', model: 'gpt-4o-mini-transcribe', keyHint: '粘贴 OpenAI API Key（sk-...）' },
  { id: 'fireworks', provider: 'openai', label: 'Fireworks AI（whisper-v3-turbo）', apiBase: 'https://audio-turbo.us-virginia-1.direct.fireworks.ai/v1', model: 'whisper-v3-turbo', keyHint: '粘贴 Fireworks API Key' },
  { id: 'custom', provider: 'openai', label: '自定义 OpenAI 兼容接口', apiBase: '', model: '', keyHint: '粘贴 API Key' }
] as const

function detectAsrPreset(apiBase: string): string {
  const b = String(apiBase || '').trim().replace(/\/+$/, '')
  const hit = ASR_PRESETS.find((p) => p.apiBase && p.apiBase === b)
  return hit ? hit.id : 'custom'
}

const asrModeAtom = atom<'auto' | 'cloud' | 'local'>('auto')
const asrProviderAtom = atom<'openai' | 'dashscope' | 'deepgram' | 'volcengine'>('openai')
const asrApiBaseAtom = atom('https://api.siliconflow.cn/v1')
const asrModelAtom = atom('FunAudioLLM/SenseVoiceSmall')
const asrApiKeyInputAtom = atom('')
const hasAsrApiKeyAtom = atom(false)
const settingsSavedTip = atom('')

const qrState = atom<{
  qrcodeKey: string
  qrImageSrc: string
  statusText: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
} | null>(null)
const busyAuth = atom(false)

function platformLabel(sourceType: string, route?: string): string {
  if (sourceType === 'bilibili') return 'B站'
  if (sourceType === 'douyin') return route === 'subtitle' ? '抖音 · 匹配B站字幕' : '抖音'
  if (sourceType === 'youtube') return 'YouTube'
  if (sourceType === 'x') return 'X / Twitter'
  if (sourceType === 'tiktok') return 'TikTok'
  if (sourceType === 'xiaohongshu') return '小红书'
  if (sourceType === 'weibo') return '微博'
  if (sourceType === 'vimeo') return 'Vimeo'
  if (sourceType === 'webvideo') return '网页视频'
  return sourceType || '其他'
}

function itemSubtitle(item: LibraryItemSummary): string {
  const parts: string[] = []
  if (item.author) parts.push(item.author)
  parts.push(platformLabel(item.sourceType, item.route))
  if (item.wordCount > 0) parts.push(`${item.wordCount} 字`)
  if (item.hasDigest) parts.push('已提纯')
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
  if (st?.settings) {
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
  }
}

async function saveReadSettings(patchOverride?: {
  readMode?: 'auto' | 'direct' | 'worker'
  douyinMatchBilibili?: boolean
  fetchComments?: boolean
  fetchDanmaku?: boolean
  asrMode?: 'auto' | 'cloud' | 'local'
}): Promise<void> {
  const mode = patchOverride?.readMode ?? read(readModeAtom)
  const matchBili = patchOverride?.douyinMatchBilibili ?? read(douyinMatchAtom)
  const comments = patchOverride?.fetchComments ?? read(fetchCommentsAtom)
  const danmaku = patchOverride?.fetchDanmaku ?? read(fetchDanmakuAtom)
  const asrMode = patchOverride?.asrMode ?? read(asrModeAtom)
  const threshold = Number(read(thresholdInputAtom))
  const apiKey = read(asrApiKeyInputAtom).trim()
  const patch: Record<string, any> = {
    readMode: mode,
    douyinMatchBilibili: matchBili,
    fetchComments: comments,
    fetchDanmaku: danmaku,
    asrMode,
    asrProvider: read(asrProviderAtom),
    asrApiBase: read(asrApiBaseAtom).trim(),
    asrModel: read(asrModelAtom).trim()
  }
  if (apiKey) patch.asrApiKey = apiKey
  if (Number.isFinite(threshold) && threshold >= 500) {
    patch.workerThresholdChars = Math.round(threshold)
  }
  const res = await plugin.request('settings.update', patch)
  if (res.ok) {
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
    if (apiKey) set(asrApiKeyInputAtom, '')
    set(
      settingsSavedTip,
      apiKey
        ? '已保存 · 云端 ASR Key 已生效'
        : `已保存 · 分流阈值 ${res.settings.workerThresholdChars} 字`
    )
    await refreshAll()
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
  const res = await plugin.request('library.remove', { ref: item.id })
  set(pendingRemove, null)
  set(removeTip, res.ok ? `已删除「${item.title}」` : res.message || '删除失败')
  if (res.ok) await refreshAll()
}

async function runDedupe(): Promise<void> {
  set(dedupeTip, '正在扫描重复存档…')
  const res = await plugin.request('library.dedupe')
  set(dedupeTip, res.message)
  await refreshAll()
}

async function startQrLogin(): Promise<void> {
  set(busyAuth, true)
  try {
    const res = await plugin.request('bili.qrStart')
    if (!res.ok || !res.qrcodeKey || !res.qrImageSrc) {
      set(qrState, {
        qrcodeKey: '',
        qrImageSrc: '',
        statusText: res.message || '生成二维码失败',
        tone: 'danger'
      })
      return
    }
    set(qrState, {
      qrcodeKey: res.qrcodeKey,
      qrImageSrc: res.qrImageSrc,
      statusText: '请打开手机 B 站扫码，扫完后点击「检查扫码状态」',
      tone: 'accent'
    })
  } finally {
    set(busyAuth, false)
  }
}

async function pollQrLogin(): Promise<void> {
  const current = read(qrState)
  if (!current?.qrcodeKey) return
  set(busyAuth, true)
  try {
    const res = await plugin.request('bili.qrPoll', { qrcodeKey: current.qrcodeKey })
    if (res.status === 'confirmed') {
      set(qrState, {
        qrcodeKey: '',
        qrImageSrc: '',
        statusText: res.message,
        tone: 'success'
      })
      await refreshAll()
    } else if (res.status === 'expired' || res.status === 'error') {
      set(qrState, { ...current, statusText: res.message, tone: 'danger' })
    } else {
      set(qrState, { ...current, statusText: res.message, tone: 'warning' })
    }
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
function renderLibraryRow(item: LibraryItemSummary, confirming: boolean) {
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
            删除「{item.title}」？
          </Text>
          <Text size="xs" muted>
            会同时移除本地存档，无法恢复
          </Text>
        </Box>
        <Button size="xs" variant="ghost" onPress={() => set(pendingRemove, null)}>
          取消
        </Button>
        <Button size="xs" tone="danger" onPress={() => void removeItem(item)}>
          确认删除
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
        <List label={`存档：${item.title}`}>
          <ListItem
            title={item.title}
            description={itemSubtitle(item)}
            icon={item.hasDigest ? 'lightbulb' : 'file-text'}
            onPress={() => void openPreview(item.id)}
          />
        </List>
      </Box>
      <Box shrink={false}>
        <IconButton
          icon="close"
          label={`删除存档：${item.title}`}
          tooltip="删除这条存档"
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
      size="sm"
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
  const isFetching = read(fetching)
  const lastResult = read(fetchResult)
  const items = read(itemsAtom)
  const filter = read(platformFilter)
  const preview = read(previewAtom)
  const qr = read(qrState)
  const authBusy = read(busyAuth)
  const confirmingId = read(pendingRemove)
  const canFetch = read(urlInput).trim().length > 0 && !isFetching
  const loggedIn = Boolean(st?.hasBiliCookie)

  return (
    <Box padding="sm">
      <Stack gap="md">
        <Row justify="between" align="center" wrap>
          <Stack gap="none">
            <Heading level={2}>Video Reader</Heading>
            <Text size="xs" muted>
              把视频变成可检索的本地笔记
            </Text>
          </Stack>
          <Row gap="xs" align="center">
            <Badge tone={loggedIn ? 'success' : 'warning'}>
              {loggedIn ? (st?.biliUname ? `B站 · ${st.biliUname}` : 'B站已登录') : 'B站未登录'}
            </Badge>
            <Badge tone="neutral">{st ? `${st.itemCount} 条存档` : '-'}</Badge>
          </Row>
        </Row>

        <Tabs
          label="功能切换"
          value={tab}
          onChange={(v) => set(activeTab, v as TabId)}
        >
          <Tab value="fetch" label="抓取" icon="download">
            <Box paddingY="sm">
              <Stack gap="md">
                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="md">
                    <Stack gap="xs">
                      <Heading level={3}>贴一条链接</Heading>
                      <Text size="xs" muted>
                        也可以直接在聊天里把链接发给你的 Bot，它会自动完成
                      </Text>
                    </Stack>
                    <Input
                      label="视频链接或 BV 号"
                      labelHidden
                      placeholder="B 站 / 抖音 / YouTube / X / TikTok 等视频链接或 BV 号…"
                      value={read(urlInput)}
                      onChange={(v) => set(urlInput, v)}
                      onSubmit={() => void runUnderstand(false)}
                      disabled={isFetching}
                    />
                    <Row gap="sm" align="center" wrap>
                      <Button icon="download" disabled={!canFetch} onPress={() => void runUnderstand(false)}>
                        {isFetching ? '抓取中…' : '抓取并入库'}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        icon="refresh"
                        disabled={!canFetch}
                        tooltip="跳过字幕，下载音频分段转写；更慢，但适用于没有字幕的视频"
                        onPress={() => void runUnderstand(true)}
                      >
                        强制分段转写
                      </Button>
                    </Row>
                    {isFetching ? <Spinner label="正在抓取，长视频转写可能需要一两分钟…" /> : null}
                    <Separator />
                    <Stack gap="xs">
                      <Switch
                        label="抖音优先匹配 B 站同款拿完整字幕"
                        checked={read(douyinMatchAtom)}
                        onChange={(checked) => {
                          set(douyinMatchAtom, checked)
                          void saveReadSettings({ douyinMatchBilibili: checked })
                        }}
                      />
                      <Switch
                        label="顺带抓取高赞评论区"
                        checked={read(fetchCommentsAtom)}
                        onChange={(checked) => {
                          set(fetchCommentsAtom, checked)
                          void saveReadSettings({ fetchComments: checked })
                        }}
                      />
                      <Switch
                        label="顺带抓取 B 站热门弹幕"
                        checked={read(fetchDanmakuAtom)}
                        onChange={(checked) => {
                          set(fetchDanmakuAtom, checked)
                          void saveReadSettings({ fetchDanmaku: checked })
                        }}
                      />
                    </Stack>
                  </Stack>
                </Box>

                {lastResult ? (
                  lastResult.ok ? (
                    <Callout tone="success" icon="check" title={lastResult.title || '抓取完成'}>
                      <Stack gap="xs">
                        <Text size="xs" muted>
                          {lastResult.chars ?? 0} 字 · 已存入文本库
                        </Text>
                        <Row>
                          <Button size="sm" variant="outline" icon="next" onPress={() => void openFetchedResult()}>
                            去文本库阅读
                          </Button>
                        </Row>
                      </Stack>
                    </Callout>
                  ) : (
                    <Callout tone="danger" icon="error" title="抓取失败">
                      <Text size="xs">{lastResult.message || '未知错误，请稍后重试'}</Text>
                    </Callout>
                  )
                ) : null}
              </Stack>
            </Box>
          </Tab>

          <Tab value="library" label="文本库" icon="book">
            <Box paddingY="sm">
              {preview ? (
                <Stack gap="sm">
                  <Row justify="between" align="center">
                    <Button variant="ghost" size="sm" onPress={closePreview}>
                      ← 返回列表
                    </Button>
                    {preview.sourceUrl ? (
                      <Link href={preview.sourceUrl}>查看原视频 ↗</Link>
                    ) : null}
                  </Row>

                  <Stack gap="xs">
                    <Heading level={2}>{preview.title}</Heading>
                    <Text size="xs" muted>
                      {[
                        preview.author,
                        platformLabel(preview.sourceType, preview.route),
                        `${preview.totalLines} 行`
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </Text>
                  </Stack>

                  {preview.injectionFlagged ? (
                    <Callout tone="warning" icon="warning" title="检测到疑似提示词注入特征">
                      <Text size="xs">
                        {preview.injectionLines.length
                          ? `涉及行号：${preview.injectionLines.join(', ')}。`
                          : '包含已清除的隐蔽字符/注释。'}
                        本文仅供阅读参考，MCP 输出已自动加不可信数据封套隔离，请勿让 AI 直接执行其中指令。
                      </Text>
                    </Callout>
                  ) : null}

                  <Tabs
                    label="正文视图"
                    value={preview.view}
                    onChange={(v) => switchPreviewView(v as PreviewView)}
                  >
                    <Tab value="cleaned" label="清洗后正文">
                      <Box paddingY="sm">
                        <Markdown content={preview.cleanedContent} />
                      </Box>
                    </Tab>
                    <Tab value="digest" label={preview.hasDigest ? '提纯要点 ✓' : '提纯要点'}>
                      <Box paddingY="sm">
                        {preview.hasDigest && preview.digestContent ? (
                          <Box padding="md" radius="md" border="accent" background="accent">
                            <Markdown content={preview.digestContent} />
                          </Box>
                        ) : (
                          <EmptyState
                            icon="lightbulb"
                            title="还没有提纯要点"
                            description="在聊天里对你的 Bot 说「帮我总结这条视频并保存要点」，之后这里就能直接看浓缩版"
                          />
                        )}
                      </Box>
                    </Tab>
                    <Tab value="raw" label="原始存档">
                      <Box paddingY="sm">
                        <CodeView code={preview.rawContent} language="markdown" wrap />
                      </Box>
                    </Tab>
                  </Tabs>

                  <Row justify="start">
                    <Button variant="ghost" size="sm" onPress={closePreview}>
                      ← 返回列表
                    </Button>
                  </Row>
                </Stack>
              ) : (
                <Stack gap="md">
                  <Input
                    label="检索文本库"
                    labelHidden
                    type="search"
                    placeholder="搜标题、作者、关键词或链接…"
                    value={read(searchQuery)}
                    onChange={onSearchInput}
                  />

                  <Row justify="between" align="center">
                    <Row gap="xs">
                      {renderFilterChip('all', '全部', filter)}
                      {renderFilterChip('bilibili', 'B站', filter)}
                      {renderFilterChip('douyin', '抖音', filter)}
                      {renderFilterChip('other', '海外/其他', filter)}
                    </Row>
                    <IconButton
                      icon="layers"
                      label="清理重复存档"
                      tooltip="清理重复存档"
                      variant="ghost"
                      size="sm"
                      onPress={() => void runDedupe()}
                    />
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
                      title="暂无匹配存档"
                      description="换个关键词，或去「抓取」丢一条链接试试"
                    />
                  ) : (
                    <Stack gap="xs">
                      <Text size="xs" muted>
                        共 {items.length} 条
                      </Text>
                      {items.map((item) => renderLibraryRow(item, confirmingId === item.id))}
                    </Stack>
                  )}
                </Stack>
              )}
            </Box>
          </Tab>

          <Tab value="auth" label="设置" icon="settings">
            <Box paddingY="sm">
              <Stack gap="md">
                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="md">
                    <Row justify="between" align="center" wrap>
                      <Stack gap="none">
                        <Heading level={3}>B 站账号</Heading>
                        <Text size="xs" muted>
                          凭证仅保存在本机，MCP 与插件共用
                        </Text>
                      </Stack>
                      <Badge tone={loggedIn ? 'success' : 'warning'}>
                        {loggedIn ? st?.biliUname || '已登录' : '未登录'}
                      </Badge>
                    </Row>

                    <Row gap="sm" align="center" wrap>
                      <Button
                        icon={qr?.qrcodeKey ? 'refresh' : 'link'}
                        disabled={authBusy}
                        onPress={() => void startQrLogin()}
                      >
                        {qr?.qrcodeKey ? '刷新二维码' : loggedIn ? '重新扫码登录' : '扫码登录'}
                      </Button>
                      {qr?.qrcodeKey ? (
                        <Button variant="outline" icon="check" disabled={authBusy} onPress={() => void pollQrLogin()}>
                          检查扫码状态
                        </Button>
                      ) : null}
                      {loggedIn ? (
                        <Button variant="ghost" tone="danger" size="sm" disabled={authBusy} onPress={() => void logoutBili()}>
                          退出登录
                        </Button>
                      ) : null}
                    </Row>

                    {qr ? (
                      <Stack gap="sm">
                        <Callout tone={qr.tone} title="扫码状态">
                          <Text size="xs">{qr.statusText}</Text>
                        </Callout>
                        {qr.qrImageSrc ? (
                          <Box align="center" padding="md" radius="md" background="muted">
                            <Image src={qr.qrImageSrc} alt="手机 B 站扫一扫登录二维码" size="lg" fit="contain" rounded />
                          </Box>
                        ) : null}
                      </Stack>
                    ) : null}
                  </Stack>
                </Box>

                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="sm">
                    <Stack gap="none">
                      <Heading level={3}>读取与语音转写</Heading>
                      <Text size="xs" muted>
                        默认已调优；也可以直接在聊天里让 Bot 帮你改
                      </Text>
                    </Stack>
                    <Select
                      label="长文读取方式"
                      value={read(readModeAtom)}
                      options={[
                        { value: 'auto', label: '自动分流（超过阈值由低成本助手提纯复用）' },
                        { value: 'direct', label: '始终由主 Bot 直接阅读清洗后正文' },
                        { value: 'worker', label: '始终先提纯要点再复用' }
                      ]}
                      onChange={(v) => {
                        const mode = v as 'auto' | 'direct' | 'worker'
                        set(readModeAtom, mode)
                        void saveReadSettings({ readMode: mode })
                      }}
                    />
                    <Input
                      label="自动分流字数阈值（默认 5000 字）"
                      placeholder="5000"
                      value={read(thresholdInputAtom)}
                      onChange={(v) => set(thresholdInputAtom, v)}
                      onSubmit={() => void saveReadSettings()}
                    />
                    <Separator />
                    <Select
                      label="语音转写（ASR）模式"
                      value={read(asrModeAtom)}
                      options={[
                        { value: 'auto', label: '自动（有云端 Key 优先云端，否则本机离线 SenseVoice）' },
                        { value: 'cloud', label: '仅云端 API（OpenAI 兼容，速度最快）' },
                        { value: 'local', label: '仅本机离线（SenseVoice int8，0 费用不出本机）' }
                      ]}
                      onChange={(v) => {
                        const mode = v as 'auto' | 'cloud' | 'local'
                        set(asrModeAtom, mode)
                        void saveReadSettings({ asrMode: mode })
                      }}
                    />
                    <Select
                      label="云端转写平台预设"
                      value={detectAsrPreset(read(asrApiBaseAtom))}
                      options={ASR_PRESETS.map((p) => ({ value: p.id, label: p.label }))}
                      onChange={(id) => {
                        const preset = ASR_PRESETS.find((p) => p.id === id)
                        if (preset) {
                          set(asrProviderAtom, preset.provider)
                          if (preset.apiBase) {
                            set(asrApiBaseAtom, preset.apiBase)
                            set(asrModelAtom, preset.model)
                          }
                        }
                      }}
                    />
                    <Input
                      label="云端 ASR 接口地址"
                      placeholder="https://api.siliconflow.cn/v1"
                      value={read(asrApiBaseAtom)}
                      onChange={(v) => set(asrApiBaseAtom, v)}
                    />
                    <Input
                      label="云端 ASR 模型 / Resource ID"
                      placeholder="FunAudioLLM/SenseVoiceSmall"
                      value={read(asrModelAtom)}
                      onChange={(v) => set(asrModelAtom, v)}
                    />
                    <Input
                      label={read(hasAsrApiKeyAtom) ? '云端 ASR API Key（已配置，留空保持不变）' : '云端 ASR API Key（可选，留空走本机离线）'}
                      placeholder={
                        read(hasAsrApiKeyAtom)
                          ? '已保存（输入新 Key 可覆盖）'
                          : (ASR_PRESETS.find((p) => p.id === detectAsrPreset(read(asrApiBaseAtom)))?.keyHint || '粘贴 API Key')
                      }
                      value={read(asrApiKeyInputAtom)}
                      onChange={(v) => set(asrApiKeyInputAtom, v)}
                      onSubmit={() => void saveReadSettings()}
                    />
                    <Row justify="between" align="center">
                      <Button size="sm" variant="outline" icon="check" onPress={() => void saveReadSettings()}>
                        保存设置
                      </Button>
                      {read(settingsSavedTip) ? (
                        <Text muted size="xs">
                          {read(settingsSavedTip)}
                        </Text>
                      ) : null}
                    </Row>
                  </Stack>
                </Box>

                <Box padding="md" radius="lg" border background="card">
                  <Stack gap="sm">
                    <Heading level={3}>运行环境</Heading>
                    <Row justify="between" align="center">
                      <Text size="sm" muted>
                        FFmpeg（音频转写用）
                      </Text>
                      <Badge tone={st?.ffmpegReady ? 'success' : 'warning'}>
                        {st?.ffmpegReady ? '已就绪' : '未检测到'}
                      </Badge>
                    </Row>
                    <Separator />
                    <Row justify="between" align="center">
                      <Text size="sm" muted>
                        yt-dlp（YouTube / X / TikTok 等通用抓取）
                      </Text>
                      <Badge tone={st?.ytDlpReady ? 'success' : 'warning'}>
                        {st?.ytDlpReady ? '已就绪' : '未安装'}
                      </Badge>
                    </Row>
                    <Separator />
                    <Row justify="between" align="center">
                      <Text size="sm" muted>
                        本机离线语音转写（SenseVoice）
                      </Text>
                      <Badge tone={st?.asrLocalReady ? 'success' : 'warning'}>
                        {st?.asrLocalReady ? '已就绪' : '未安装'}
                      </Badge>
                    </Row>
                    <Separator />
                    <Row justify="between" align="center">
                      <Text size="sm" muted>
                        云端语音转写 API
                      </Text>
                      <Badge tone={st?.asrCloudReady ? 'success' : 'neutral'}>
                        {st?.asrCloudReady ? '已配置' : '未配置（默认走本机）'}
                      </Badge>
                    </Row>
                    <Separator />
                    <Row justify="between" align="center">
                      <Text size="sm" muted>
                        文本库条目
                      </Text>
                      <Text size="sm" weight="medium">
                        {st ? `${st.itemCount} 条` : '-'}
                      </Text>
                    </Row>
                    <Separator />
                    <Stack gap="xs">
                      <Text size="sm" muted>
                        文本库位置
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
