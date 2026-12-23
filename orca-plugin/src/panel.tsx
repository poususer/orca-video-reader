import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  CodeView,
  EmptyState,
  Heading,
  Image,
  Input,
  KeyValue,
  Link,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Separator,
  set,
  Stack,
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
const itemsAtom = atom<LibraryItemSummary[]>([])
const selectedRef = atom<string | null>(null)
const previewAtom = atom<{ title: string; path: string; sourceUrl: string; totalLines: number; content: string } | null>(null)
let searchTimer: ReturnType<typeof setTimeout> | null = null

const qrState = atom<{
  qrcodeKey: string
  qrImageSrc: string
  statusText: string
  tone: 'neutral' | 'accent' | 'positive' | 'warning' | 'danger'
} | null>(null)
const busyAuth = atom(false)

async function refreshAll(): Promise<void> {
  const [st, lib] = await Promise.all([
    plugin.request('status.get'),
    plugin.request('library.list', { query: read(searchQuery), limit: 25 })
  ])
  set(statusAtom, st)
  set(itemsAtom, lib.items)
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

async function runSearch(nextQuery?: string): Promise<void> {
  if (nextQuery !== undefined) set(searchQuery, nextQuery)
  const lib = await plugin.request('library.list', { query: read(searchQuery), limit: 30 })
  set(itemsAtom, lib.items)
}

function onSearchInput(nextQuery: string): void {
  set(searchQuery, nextQuery)
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    void runSearch()
  }, 150)
}

async function openPreview(ref: string): Promise<void> {
  set(selectedRef, ref)
  const res = await plugin.request('library.show', { ref })
  if (res.ok && res.content !== undefined) {
    set(previewAtom, {
      title: res.title || ref,
      path: res.path || '',
      sourceUrl: res.sourceUrl || '',
      totalLines: res.totalLines || 0,
      content: res.content
    })
  }
}

async function removeSelected(): Promise<void> {
  const ref = read(selectedRef)
  if (!ref) return
  const res = await plugin.request('library.remove', { ref })
  if (res.ok) {
    set(selectedRef, null)
    set(previewAtom, null)
    await refreshAll()
  }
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
        tone: 'positive'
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
  const preview = read(previewAtom)
  const qr = read(qrState)
  const authBusy = read(busyAuth)

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Video Understand</Heading>
        <Row gap="xs">
          <Badge tone={st?.hasBiliCookie ? 'positive' : 'warning'}>
            {st?.hasBiliCookie ? (st.biliUname ? `B站: ${st.biliUname}` : 'B站已登录') : 'B站未登录'}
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
          <Stack gap="sm">
            <Input
              label="视频链接或 BV 号"
              placeholder="粘贴 B 站 BV/链接、抖音链接或口令…"
              value={read(urlInput)}
              onChange={(v) => set(urlInput, v)}
              onSubmit={() => void runUnderstand(false)}
              disabled={isFetching}
            />
            <Row gap="xs">
              <Button disabled={isFetching} onPress={() => void runUnderstand(false)}>
                {isFetching ? '抓取中…' : '抓取字幕并入库'}
              </Button>
              <Button variant="ghost" disabled={isFetching} onPress={() => void runUnderstand(true)}>
                强制分段 ASR
              </Button>
            </Row>
            {lastResult ? (
              lastResult.ok ? (
                <Callout tone="positive" title={lastResult.title || '抓取完成'}>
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
        </Tab>

        <Tab value="library" label="语义文本库">
          <Stack gap="sm">
            <Row gap="xs">
              <Input
                label="检索文本库"
                labelHidden
                type="search"
                placeholder="输入标题、关键词或 URL 即时筛选…"
                value={read(searchQuery)}
                onChange={onSearchInput}
                onSubmit={() => void runSearch()}
              />
              <Button variant="ghost" onPress={() => void runSearch()}>
                搜索
              </Button>
            </Row>

            {items.length === 0 ? (
              <EmptyState title="暂无匹配存档" description="先去「视频抓取」丢一条链接试试吧" />
            ) : (
              <List label="已归档视频列表">
                {items.map((item) => (
                  <ListItem
                    key={item.id}
                    title={item.title}
                    description={`${item.sourceType} · ${item.wordCount} 字 · ${item.id}`}
                    current={read(selectedRef) === item.id}
                    onPress={() => void openPreview(item.id)}
                  />
                ))}
              </List>
            )}

            {preview ? (
              <Card title={preview.title} description={`完整原文 · 共 ${preview.totalLines} 行 · ${preview.path}`}>
                <Stack gap="xs">
                  <Row justify="between">
                    {preview.sourceUrl ? (
                      <Link href={preview.sourceUrl}>打开原视频链接</Link>
                    ) : (
                      <Text muted size="xs">本地存档原文</Text>
                    )}
                    <Row gap="xs">
                      <Button
                        variant="ghost"
                        size="sm"
                        onPress={() => {
                          set(selectedRef, null)
                          set(previewAtom, null)
                        }}
                      >
                        收起原文
                      </Button>
                      <Button variant="ghost" tone="danger" size="sm" onPress={() => void removeSelected()}>
                        移入回收站
                      </Button>
                    </Row>
                  </Row>
                  <CodeView code={preview.content} language="markdown" maxHeight="lg" wrap />
                </Stack>
              </Card>
            ) : null}
          </Stack>
        </Tab>

        <Tab value="auth" label="B 站扫码与状态">
          <Stack gap="sm">
            <Card title="B 站登录态" description="扫码后凭证仅保存在本机私有目录，MCP 与插件共享，彻底脱离 DSH">
              <Stack gap="sm">
                <Row gap="xs">
                  <Button disabled={authBusy} onPress={() => void startQrLogin()}>
                    {qr?.qrcodeKey ? '刷新二维码' : '生成 B 站登录二维码'}
                  </Button>
                  {qr?.qrcodeKey ? (
                    <Button variant="ghost" disabled={authBusy} onPress={() => void pollQrLogin()}>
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

            <Separator />

            <KeyValue
              items={[
                { label: 'B 站登录', value: st?.hasBiliCookie ? (st.biliUname || '已登录') : '未登录', tone: st?.hasBiliCookie ? 'positive' : 'warning' },
                { label: 'FFmpeg', value: st?.ffmpegReady ? '已就绪' : '未检测到', tone: st?.ffmpegReady ? 'positive' : 'warning' },
                { label: '文本库条目', value: String(st ? st.itemCount : 0) },
                { label: '文本库路径', value: st?.textlibRoot || '-', code: true }
              ]}
            />
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}
