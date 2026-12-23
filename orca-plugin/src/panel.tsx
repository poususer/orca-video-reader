import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  CodeView,
  EmptyState,
  Heading,
  Image,
  Input,
  Link,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import type { LibraryItemSummary, StatusOutput, UnderstandOutput } from './protocol'

const activeTab = atom<'fetch' | 'library' | 'auth'>('tab', 'fetch', { persist: 'plugin' })
const statusAtom = atom<StatusOutput | null>(null)
const urlInput = atom('')
const fetching = atom(false)
const fetchResult = atom<UnderstandOutput | null>(null)

const searchQuery = atom('')
const platformFilter = atom<'all' | 'bilibili' | 'douyin'>('all')
const itemsAtom = atom<LibraryItemSummary[]>([])
const dedupeTip = atom('')
const selectedRef = atom<string | null>(null)
const previewAtom = atom<{
  id: string
  title: string
  author: string
  sourceType: string
  route: string
  path: string
  sourceUrl: string
  view: 'cleaned' | 'digest' | 'raw'
  hasDigest: boolean
  totalLines: number
  content: string
} | null>(null)
let searchTimer: ReturnType<typeof setTimeout> | null = null

const readModeAtom = atom<'auto' | 'direct' | 'worker'>('auto')
const thresholdInputAtom = atom('5000')
const douyinMatchAtom = atom(true)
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
  if (sourceType === 'douyin') return route === 'subtitle' ? '抖音（匹配B站字幕）' : '抖音'
  return sourceType || '其他'
}

function itemSubtitle(item: LibraryItemSummary): string {
  const parts: string[] = []
  if (item.author) parts.push(item.author)
  parts.push(platformLabel(item.sourceType, item.route))
  if (item.wordCount > 0) parts.push(`${item.wordCount} 字`)
  if (item.hasDigest) parts.push('已有提纯版')
  return parts.join(' · ')
}

async function refreshAll(): Promise<void> {
  const [st, lib] = await Promise.all([
    plugin.request('status.get'),
    plugin.request('library.list', {
      query: read(searchQuery),
      platform: read(platformFilter),
      limit: 30
    })
  ])
  set(statusAtom, st)
  set(itemsAtom, lib.items)
  if (st?.settings) {
    set(readModeAtom, st.settings.readMode)
    set(thresholdInputAtom, String(st.settings.workerThresholdChars))
    set(douyinMatchAtom, st.settings.douyinMatchBilibili !== false)
  }
}

async function saveReadSettings(patchOverride?: {
  readMode?: 'auto' | 'direct' | 'worker'
  douyinMatchBilibili?: boolean
}): Promise<void> {
  const mode = patchOverride?.readMode ?? read(readModeAtom)
  const matchBili = patchOverride?.douyinMatchBilibili ?? read(douyinMatchAtom)
  const threshold = Number(read(thresholdInputAtom))
  const patch: {
    readMode: 'auto' | 'direct' | 'worker'
    workerThresholdChars?: number
    douyinMatchBilibili: boolean
  } = {
    readMode: mode,
    douyinMatchBilibili: matchBili
  }
  if (Number.isFinite(threshold) && threshold >= 500) {
    patch.workerThresholdChars = Math.round(threshold)
  }
  const res = await plugin.request('settings.update', patch)
  if (res.ok) {
    set(readModeAtom, res.settings.readMode)
    set(thresholdInputAtom, String(res.settings.workerThresholdChars))
    set(douyinMatchAtom, res.settings.douyinMatchBilibili)
    set(settingsSavedTip, `已保存（阈值 ${res.settings.workerThresholdChars} 字）`)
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
      await refreshAll()
    }
  } finally {
    set(fetching, false)
  }
}

async function runSearch(nextQuery?: string, nextPlatform?: 'all' | 'bilibili' | 'douyin'): Promise<void> {
  if (nextQuery !== undefined) set(searchQuery, nextQuery)
  if (nextPlatform !== undefined) set(platformFilter, nextPlatform)
  const lib = await plugin.request('library.list', {
    query: read(searchQuery),
    platform: read(platformFilter),
    limit: 30
  })
  set(itemsAtom, lib.items)
}

function onSearchInput(nextQuery: string): void {
  set(searchQuery, nextQuery)
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    void runSearch()
  }, 150)
}

async function openPreview(ref: string, view?: 'cleaned' | 'digest' | 'raw'): Promise<void> {
  set(selectedRef, ref)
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
      content: res.content
    })
  }
}

function closePreview(): void {
  set(selectedRef, null)
  set(previewAtom, null)
}

async function removeSelected(): Promise<void> {
  const ref = read(selectedRef)
  if (!ref) return
  const res = await plugin.request('library.remove', { ref })
  if (res.ok) {
    closePreview()
    await refreshAll()
  }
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

  return (
    <Box padding="sm">
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading>Video Understand</Heading>
          <Row gap="xs" align="center">
            <Badge tone={st?.hasBiliCookie ? 'success' : 'warning'}>
              {st?.hasBiliCookie ? (st.biliUname ? `B站 · ${st.biliUname}` : 'B站已登录') : 'B站未登录'}
            </Badge>
            <Badge tone="neutral">{st ? `${st.itemCount} 条存档` : '-'}</Badge>
          </Row>
        </Row>

        <Tabs
          label="功能切换"
          value={tab}
          onChange={(v) => set(activeTab, v as 'fetch' | 'library' | 'auth')}
        >
          <Tab value="fetch" label="视频抓取">
            <Box padding="xs">
              <Stack gap="md">
                <Card title="抓取视频字幕与转写" description="支持 B 站 BV 号/链接、抖音链接或分享口令，抓取结果自动归档至本地语义文本库">
                  <Stack gap="md">
                    <Input
                      label="视频链接或 BV 号"
                      placeholder="粘贴 B 站 BV/链接、抖音链接或口令…"
                      value={read(urlInput)}
                      onChange={(v) => set(urlInput, v)}
                      onSubmit={() => void runUnderstand(false)}
                      disabled={isFetching}
                    />
                    <Row gap="sm">
                      <Button disabled={isFetching} onPress={() => void runUnderstand(false)}>
                        {isFetching ? '抓取中…' : '抓取字幕并入库'}
                      </Button>
                      <Button disabled={isFetching} onPress={() => void runUnderstand(true)}>
                        {isFetching ? '转写中…' : '强制分段 ASR'}
                      </Button>
                    </Row>
                  </Stack>
                </Card>

                {lastResult ? (
                  lastResult.ok ? (
                    <Callout tone="success" title={lastResult.title || '抓取完成'}>
                      <Text size="xs">
                        路线：{lastResult.route} · 字数：{lastResult.chars} · 通道：{lastResult.via}
                      </Text>
                      {lastResult.archivePath ? (
                        <Text muted size="xs">
                          存档：{lastResult.archivePath}
                        </Text>
                      ) : null}
                    </Callout>
                  ) : (
                    <Callout tone="danger" title="抓取失败">
                      <Text size="xs">{lastResult.message || '未知错误'}</Text>
                    </Callout>
                  )
                ) : null}
              </Stack>
            </Box>
          </Tab>

          <Tab value="library" label="语义文本库">
            <Box padding="xs">
              {preview ? (
                <Stack gap="md">
                  <Row justify="between" align="center">
                    <Button variant="ghost" size="sm" onPress={closePreview}>
                      ← 返回列表
                    </Button>
                    <Row gap="xs" align="center">
                      {preview.sourceUrl ? <Link href={preview.sourceUrl}>原视频</Link> : null}
                      <Button variant="ghost" tone="danger" size="sm" onPress={() => void removeSelected()}>
                        删除
                      </Button>
                    </Row>
                  </Row>

                  <Card
                    title={preview.title}
                    description={[
                      preview.author,
                      platformLabel(preview.sourceType, preview.route),
                      `共 ${preview.totalLines} 行`
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  >
                    <Stack gap="sm">
                      <Row gap="xs">
                        <Button
                          size="sm"
                          variant={preview.view === 'cleaned' ? 'solid' : 'outline'}
                          onPress={() => void openPreview(preview.id, 'cleaned')}
                        >
                          清洗后正文
                        </Button>
                        <Button
                          size="sm"
                          variant={preview.view === 'digest' ? 'solid' : 'outline'}
                          onPress={() => void openPreview(preview.id, 'digest')}
                        >
                          {preview.hasDigest ? '提纯要点 ✓' : '提纯要点'}
                        </Button>
                        <Button
                          size="sm"
                          variant={preview.view === 'raw' ? 'solid' : 'outline'}
                          onPress={() => void openPreview(preview.id, 'raw')}
                        >
                          原始存档
                        </Button>
                      </Row>
                      <CodeView code={preview.content} language="markdown" maxHeight="lg" wrap />
                      <Text muted size="xs">
                        存档 ID：{preview.id} · {preview.path}
                      </Text>
                    </Stack>
                  </Card>
                </Stack>
              ) : (
                <Stack gap="md">
                  <Input
                    label="检索文本库"
                    labelHidden
                    type="search"
                    placeholder="输入标题、作者、关键词或 URL 即时筛选…"
                    value={read(searchQuery)}
                    onChange={onSearchInput}
                    onSubmit={() => void runSearch()}
                  />

                  <Row justify="between" align="center">
                    <Row gap="xs">
                      <Button
                        size="sm"
                        variant={filter === 'all' ? 'solid' : 'outline'}
                        onPress={() => void runSearch(undefined, 'all')}
                      >
                        全部
                      </Button>
                      <Button
                        size="sm"
                        variant={filter === 'bilibili' ? 'solid' : 'outline'}
                        onPress={() => void runSearch(undefined, 'bilibili')}
                      >
                        B站
                      </Button>
                      <Button
                        size="sm"
                        variant={filter === 'douyin' ? 'solid' : 'outline'}
                        onPress={() => void runSearch(undefined, 'douyin')}
                      >
                        抖音
                      </Button>
                    </Row>
                    <Button variant="ghost" size="sm" onPress={() => void runDedupe()}>
                      清理重复
                    </Button>
                  </Row>

                  {read(dedupeTip) ? (
                    <Callout tone="neutral" title="去重结果">
                      <Text size="xs">{read(dedupeTip)}</Text>
                    </Callout>
                  ) : null}

                  {items.length === 0 ? (
                    <EmptyState title="暂无匹配存档" description="换个关键词或去「视频抓取」丢一条链接试试吧" />
                  ) : (
                    <List label="已归档视频列表">
                      {items.map((item) => (
                        <ListItem
                          key={item.id}
                          title={item.title}
                          description={itemSubtitle(item)}
                          onPress={() => void openPreview(item.id)}
                        />
                      ))}
                    </List>
                  )}
                </Stack>
              )}
            </Box>
          </Tab>

          <Tab value="auth" label="设置与登录">
            <Box padding="xs">
              <Stack gap="md">
                <Card
                  title="长文读取与抓取策略"
                  description="控制 MCP 返回给 Bot 的读取建议与平台抓取偏好，插件与 MCP 实时共享"
                >
                  <Stack gap="sm">
                    <Select
                      label="长文处理方式"
                      value={read(readModeAtom)}
                      options={[
                        { value: 'auto', label: '自动分流（推荐：超过阈值建议派 Worker 提纯复用）' },
                        { value: 'direct', label: '始终由主 Bot 直接读取清洗后正文' },
                        { value: 'worker', label: '始终建议派 Worker 提纯重点后复用' }
                      ]}
                      onChange={(v) => {
                        const mode = v as 'auto' | 'direct' | 'worker'
                        set(readModeAtom, mode)
                        void saveReadSettings({ readMode: mode })
                      }}
                    />
                    <Input
                      label="自动分流字数阈值（默认 5000 字，范围 500–100000）"
                      placeholder="5000"
                      value={read(thresholdInputAtom)}
                      onChange={(v) => set(thresholdInputAtom, v)}
                      onSubmit={() => void saveReadSettings()}
                    />
                    <Switch
                      label="抖音视频优先匹配 B 站同款拿完整字幕（更快更准）"
                      checked={read(douyinMatchAtom)}
                      onChange={(checked) => {
                        set(douyinMatchAtom, checked)
                        void saveReadSettings({ douyinMatchBilibili: checked })
                      }}
                    />
                    <Row justify="between" align="center">
                      <Button size="sm" onPress={() => void saveReadSettings()}>
                        保存设置
                      </Button>
                      {read(settingsSavedTip) ? (
                        <Text muted size="xs">{read(settingsSavedTip)}</Text>
                      ) : null}
                    </Row>
                  </Stack>
                </Card>

                <Card title="B 站登录态" description="扫码后凭证仅保存在本机私有目录，MCP 与插件共享">
                  <Stack gap="sm">
                    <Row gap="sm">
                      <Button disabled={authBusy} onPress={() => void startQrLogin()}>
                        {qr?.qrcodeKey ? '刷新二维码' : '生成 B 站登录二维码'}
                      </Button>
                      {qr?.qrcodeKey ? (
                        <Button disabled={authBusy} onPress={() => void pollQrLogin()}>
                          检查扫码状态
                        </Button>
                      ) : null}
                      {st?.hasBiliCookie ? (
                        <Button variant="ghost" tone="danger" disabled={authBusy} onPress={() => void logoutBili()}>
                          退出登录
                        </Button>
                      ) : null}
                    </Row>

                    {qr ? (
                      <Stack gap="xs">
                        <Callout tone={qr.tone} title="扫码状态">
                          <Text size="xs">{qr.statusText}</Text>
                        </Callout>
                        {qr.qrImageSrc ? (
                          <Image src={qr.qrImageSrc} alt="手机 B 站扫一扫登录二维码" size="lg" fit="contain" rounded />
                        ) : null}
                      </Stack>
                    ) : null}
                  </Stack>
                </Card>

                <Card title="运行环境状态">
                  <Stack gap="xs">
                    <Row justify="between" align="center">
                      <Text muted size="xs">B 站登录</Text>
                      <Badge tone={st?.hasBiliCookie ? 'success' : 'warning'}>
                        {st?.hasBiliCookie ? (st.biliUname || '已登录') : '未登录'}
                      </Badge>
                    </Row>
                    <Separator />
                    <Row justify="between" align="center">
                      <Text muted size="xs">FFmpeg</Text>
                      <Badge tone={st?.ffmpegReady ? 'success' : 'warning'}>
                        {st?.ffmpegReady ? '已就绪' : '未检测到'}
                      </Badge>
                    </Row>
                    <Separator />
                    <Row justify="between" align="center">
                      <Text muted size="xs">文本库条目</Text>
                      <Text size="xs">{st ? `${st.itemCount} 条` : '-'}</Text>
                    </Row>
                    <Separator />
                    <Stack gap="xs">
                      <Text muted size="xs">文本库路径</Text>
                      <Text size="xs">{st?.textlibRoot || '-'}</Text>
                    </Stack>
                  </Stack>
                </Card>
              </Stack>
            </Box>
          </Tab>
        </Tabs>
      </Stack>
    </Box>
  )
}
