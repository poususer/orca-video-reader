import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import QRCode from 'qrcode'
import { createStandaloneRuntime } from '../../src/runtime/standalone-ctx.js'
import { clearBiliSession, createBiliQrLogin, pollBiliQrLogin } from '../../src/runtime/bili-auth.js'
import {
  buildMcpConfigInfo,
  installLocalAsr,
  listOrcaBots,
  registerMcpToAllBots,
  registerMcpToOrcaBot,
  unregisterMcpFromOrcaBot
} from '../../src/runtime/setup.js'
import { sanitizeUntrusted, scanInjection } from '../../src/core/guard.js'
import { DEFAULT_READER_PROMPT_GUIDE } from '../../src/runtime/reader.js'
import type { LibraryItemSummary, OrcaBotSummary, StatusOutput } from './protocol'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..')
const MCP_CONFIG_INFO = buildMcpConfigInfo(PLUGIN_ROOT)
const BOTS_CACHE_TTL_MS = 15_000

let activeQrServer: { server: http.Server; timer: NodeJS.Timeout } | null = null

function closeQrServer() {
  if (!activeQrServer) return
  clearTimeout(activeQrServer.timer)
  try {
    activeQrServer.server.closeAllConnections?.()
    activeQrServer.server.close()
  } catch {
    // ignore
  }
  activeQrServer = null
}

function renderHalfBlockQr(url: string, margin = 1): string {
  const qr = QRCode.create(url, { errorCorrectionLevel: 'L' })
  const size = qr.modules.size
  const total = size + margin * 2
  const dark = (r: number, c: number) => {
    const rr = r - margin
    const cc = c - margin
    if (rr < 0 || cc < 0 || rr >= size || cc >= size) return false
    return Boolean(qr.modules.get(rr, cc))
  }
  const lines: string[] = []
  for (let r = 0; r < total; r += 2) {
    let line = ''
    for (let c = 0; c < total; c++) {
      const top = dark(r, c)
      const bot = r + 1 < total ? dark(r + 1, c) : false
      line += top && bot ? '█' : top ? '▀' : bot ? '▄' : ' '
    }
    lines.push(line)
  }
  return lines.join('\n')
}

async function startEphemeralQrPage(svgMarkup: string): Promise<string> {
  closeQrServer()
  const token = crypto.randomBytes(12).toString('hex')
  const html = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<title>Video Reader · B 站扫码登录</title>',
    '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f7f9;font-family:system-ui,-apple-system,sans-serif;color:#111}',
    '.card{background:#fff;padding:28px 32px;border-radius:16px;box-shadow:0 8px 30px rgba(0,0,0,.08);text-align:center;max-width:360px}',
    'h2{margin:0 0 8px;font-size:18px}p{margin:0 0 18px;font-size:13px;color:#555}.qr{display:inline-block;padding:12px;background:#fff;border:1px solid #eee;border-radius:12px}.qr svg{display:block;width:260px;height:260px}</style></head>',
    `<body><div class="card"><h2>手机 B 站扫码登录</h2><p>扫完并在手机上点击确认后，回到 Orca 插件点「检查扫码状态」即可</p><div class="qr">${svgMarkup}</div></div></body></html>`
  ].join('')

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url === `/qr/${token}`) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(html)
        return
      }
      res.writeHead(404)
      res.end('Not Found')
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.unref()
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const timer = setTimeout(() => closeQrServer(), 5 * 60 * 1000)
      timer.unref()
      activeQrServer = { server, timer }
      resolve(`http://127.0.0.1:${port}/qr/${token}`)
    })
  })
}

let cachedRuntime: ReturnType<typeof createStandaloneRuntime> | null = null
let cachedRuntimeKey = ''

function getRuntime() {
  const key = `${process.env.VIDEO_UNDERSTAND_DATA_DIR || ''}|${process.env.TEXTLIB_ROOT || ''}`
  if (!cachedRuntime || cachedRuntimeKey !== key) {
    cachedRuntime = createStandaloneRuntime()
    cachedRuntimeKey = key
  }
  return cachedRuntime
}

function mapSummary(raw: Record<string, any>, hasDigest: boolean): LibraryItemSummary {
  return {
    id: String(raw.id || ''),
    title: String(raw.title || '未命名'),
    author: String(raw.author || ''),
    sourceType: String(raw.source_type || raw.sourceType || '-'),
    sourceUrl: String(raw.source_url || raw.sourceUrl || ''),
    route: String(raw.route || ''),
    wordCount: Number(raw.word_count ?? raw.wordCount ?? 0),
    ingestedAt: String(raw.ingested_at || raw.ingestedAt || ''),
    path: String(raw.path || raw.relative || ''),
    hasDigest
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  let asrInstallState: { status: 'idle' | 'running' | 'done' | 'error'; message: string } = {
    status: 'idle',
    message: ''
  }

  let botsCache: { items: OrcaBotSummary[]; expiresAt: number } | null = null
  let botsInFlight: Promise<OrcaBotSummary[]> | null = null

  async function getBotsCached(): Promise<OrcaBotSummary[]> {
    const now = Date.now()
    if (botsCache && now < botsCache.expiresAt) return botsCache.items
    if (!botsInFlight) {
      botsInFlight = listOrcaBots()
        .then((items) => {
          botsCache = { items, expiresAt: Date.now() + BOTS_CACHE_TTL_MS }
          return items
        })
        .finally(() => {
          botsInFlight = null
        })
    }
    return botsInFlight
  }

  function invalidateBotsCache() {
    botsCache = null
  }

  let digestDirCache: { dir: string; mtimeMs: number; set: Set<string> } = {
    dir: '',
    mtimeMs: -1,
    set: new Set()
  }

  function getDigestSet(textlibRoot: string): Set<string> {
    const digestDir = path.join(textlibRoot, 'digests')
    try {
      const st = fs.statSync(digestDir)
      if (digestDirCache.dir === digestDir && digestDirCache.mtimeMs === st.mtimeMs) {
        return digestDirCache.set
      }
      const next = new Set<string>()
      for (const f of fs.readdirSync(digestDir)) {
        if (f.endsWith('.digest.md')) next.add(f.slice(0, -'.digest.md'.length))
      }
      digestDirCache = { dir: digestDir, mtimeMs: st.mtimeMs, set: next }
      return next
    } catch {
      return new Set()
    }
  }

  orca.panels.handle('status.get', async (): Promise<StatusOutput> => {
    const rt = getRuntime()
    const st = rt.status()
    const bots = await getBotsCached()
    return {
      hasBiliCookie: Boolean(st.hasBiliCookie),
      biliUname: String(st.biliAccount?.uname || ''),
      biliMid: st.biliAccount?.mid ? String(st.biliAccount.mid) : '',
      ffmpegReady: Boolean(st.ffmpeg),
      ytDlpReady: Boolean(st.ytDlp),
      asrLocalReady: Boolean(st.asr?.localReady),
      asrCloudReady: Boolean(st.asr?.cloudReady),
      asrInstallState,
      readerClis: st.readerClis as StatusOutput['readerClis'],
      textlibRoot: String(st.textlibRoot || ''),
      itemCount: Number(st.engine?.textlib?.items ?? 0),
      bridgeFallbackUrl: String(st.bridgeFallbackUrl || ''),
      defaultReaderPrompt: DEFAULT_READER_PROMPT_GUIDE,
      mcp: { ...MCP_CONFIG_INFO, bots },
      settings: st.settings as StatusOutput['settings']
    }
  })

  orca.panels.handle('settings.update', async (patch) => {
    const rt = getRuntime()
    const next = rt.updateSettings(patch || {})
    return { ok: true, settings: next as StatusOutput['settings'] }
  })

  orca.panels.handle('video.understand', async ({ source, forceAsr, autoDistill }) => {
    const target = String(source || '').trim()
    if (!target) return { ok: false, message: '请粘贴 B 站 / 抖音链接或 BV 号' }
    let lastPostedAt = 0
    const onProgress = (p: { stage?: string; percent?: number; detail?: string }) => {
      const now = Date.now()
      const pct = Math.max(0, Math.min(100, Math.round(Number(p?.percent) || 0)))
      if (pct < 100 && now - lastPostedAt < 120) return
      lastPostedAt = now
      orca.panels.post('video.progress', {
        active: pct < 100,
        percent: pct,
        stage: String(p?.stage || 'working'),
        detail: String(p?.detail || '')
      })
    }
    try {
      const rt = getRuntime()
      const r = await rt.understand(target, {
        forceAsr: forceAsr === true,
        autoDistill: autoDistill === true,
        onProgress
      })
      orca.panels.post('library.changed', { itemCount: rt.textlib.count() })
      return {
        ok: true,
        via: r.via,
        title: String(r.meta?.title || target),
        author: String(r.meta?.author || ''),
        route: String(r.route || ''),
        chars: Number(r.chars || 0),
        archiveId: r.archive?.id || '',
        archivePath: r.archive?.path || '',
        recommendedReadMode: r.readStrategy?.recommendedReadMode || '',
        guidance: r.readStrategy?.guidance || ''
      }
    } catch (e: any) {
      return { ok: false, message: e?.message || '视频理解失败' }
    } finally {
      orca.panels.post('video.progress', { active: false, percent: 100, stage: 'done', detail: '' })
    }
  })

  orca.panels.handle('library.list', async (input) => {
    const rt = getRuntime()
    const query = String(input?.query || '').trim()
    const platform = String(input?.platform || 'all').trim().toLowerCase()
    const limit = Math.min(Math.max(Number(input?.limit) || 200, 1), 1000)
    let rows = query ? rt.textlib.find(query, { limit: 1000 }) || [] : rt.textlib.list({ limit: 1000 }) || []
    if (platform && platform !== 'all') {
      rows = rows.filter((row: Record<string, any>) => {
        const raw = String(row.source_type || row.sourceType || '').trim().toLowerCase()
        return (!raw || raw === '-' || raw === 'unknown' ? 'other' : raw) === platform
      })
    }
    const digestSet = getDigestSet(rt.textlibRoot)
    return {
      items: rows.slice(0, limit).map((row: Record<string, any>) => {
        const safeId = String(row.id || '').replace(/[^A-Za-z0-9._-]/g, '-')
        return mapSummary(row, digestSet.has(safeId))
      })
    }
  })

  orca.panels.handle('library.dedupe', async () => {
    const rt = getRuntime()
    const out = rt.dedupe()
    if (out.removedCount > 0) {
      orca.panels.post('library.changed', { itemCount: out.keptCount })
    }
    return {
      ok: true,
      removedCount: out.removedCount,
      keptCount: out.keptCount,
      message: out.removedCount > 0
        ? `已清理 ${out.removedCount} 条重复存档（已安全移入回收站），当前保留 ${out.keptCount} 条`
        : `未发现重复存档（共 ${out.keptCount} 条）`
    }
  })

  orca.panels.handle('library.show', async ({ ref, view }) => {
    const rt = getRuntime()
    const found = rt.textlib.show(String(ref || '').trim())
    if (!found || !found.path || !fs.existsSync(found.path)) {
      return { ok: false, message: '未找到对应存档文件' }
    }
    const digest = rt.getDigest(found.entry.id)
    const rawContent = String(found.text || '')
    const cleanedSan = sanitizeUntrusted(
      rt.cleanMarkdown(rawContent, found.entry.source_type, { include: ['description'] })
    )
    const cleanedContent = cleanedSan.text
    const digestContent = digest ? sanitizeUntrusted(digest.content).text : ''
    const activeView: 'cleaned' | 'digest' | 'raw' =
      view === 'digest' || view === 'raw' || view === 'cleaned'
        ? view
        : digest
          ? 'digest'
          : 'raw'

    const activeContent =
      activeView === 'digest' ? digestContent : activeView === 'raw' ? rawContent : cleanedContent
    const lines = activeContent.split(/\r?\n/)
    const hint =
      activeView === 'cleaned'
        ? scanInjection(cleanedContent, { strippedHidden: cleanedSan.strippedHidden })
        : scanInjection(activeContent)
    return {
      ok: true,
      id: String(found.entry?.id || ref),
      title: String(found.entry?.title || found.entry?.id || ref),
      author: String(found.entry?.author || ''),
      sourceType: String(found.entry?.source_type || ''),
      route: String(found.entry?.route || ''),
      path: String(found.path),
      sourceUrl: String(found.entry?.source_url || ''),
      view: activeView,
      hasDigest: Boolean(digest),
      totalLines: lines.length,
      content: activeContent,
      cleanedContent,
      digestContent,
      rawContent,
      injectionFlagged: Boolean(hint.flagged),
      injectionLines: hint.lines
    }
  })

  orca.panels.handle('library.remove', async ({ ref }) => {
    const rt = getRuntime()
    const out = rt.textlib.remove(String(ref || '').trim(), { reason: 'orca_panel_remove' })
    if (!out?.ok) return { ok: false, message: out?.message || '移入回收站失败' }
    orca.panels.post('library.changed', { itemCount: rt.textlib.count() })
    return { ok: true, message: `已将 ${out.id} 移入回收站` }
  })

  orca.panels.handle('library.distill', async ({ ref }) => {
    try {
      const rt = getRuntime()
      const out = await rt.distill(String(ref || '').trim())
      digestDirCache.mtimeMs = -1
      orca.panels.post('library.changed', { itemCount: rt.textlib.count() })
      return {
        ok: true,
        provider: out.provider,
        model: out.model,
        chars: out.chars,
        message: `提纯完成（${out.model} · ${out.chars} 字）`
      }
    } catch (e: any) {
      return { ok: false, message: e?.message || '内置阅读脑提纯失败' }
    }
  })

  orca.panels.handle('reader.listModels', async (input) => {
    try {
      const rt = getRuntime()
      const patch: Record<string, any> = {}
      if (input?.readerApiBase !== undefined) patch.readerApiBase = input.readerApiBase
      if (input?.readerApiKey) patch.readerApiKey = input.readerApiKey
      if (typeof input?.readerReuseAsrKey === 'boolean') patch.readerReuseAsrKey = input.readerReuseAsrKey
      const res = await rt.listReaderModels({ mode: input?.mode, settingsPatch: patch })
      return { ok: true, source: res.source, models: res.models, message: `已获取 ${res.models.length} 个模型` }
    } catch (e: any) {
      return { ok: false, models: [], message: e?.message || '获取模型列表失败' }
    }
  })

  orca.panels.handle('asr.listModels', async (input) => {
    try {
      const rt = getRuntime()
      const res = await rt.listAsrModels({
        asrProvider: input?.asrProvider,
        asrApiBase: input?.asrApiBase,
        asrApiKey: input?.asrApiKey
      })
      return { ok: true, source: res.source, models: res.models, message: `已获取 ${res.models.length} 个模型` }
    } catch (e: any) {
      return { ok: false, models: [], message: e?.message || '获取语音模型列表失败' }
    }
  })

  orca.panels.handle('bili.qrStart', async () => {
    try {
      const qr = await createBiliQrLogin()
      const qrAscii = renderHalfBlockQr(qr.url, 1)
      const qrSvg = await QRCode.toString(qr.url, { type: 'svg', margin: 2, width: 260 })
      const qrPageUrl = await startEphemeralQrPage(qrSvg).catch(() => '')
      return { ok: true, qrcodeKey: qr.qrcodeKey, qrAscii, qrPageUrl, url: qr.url }
    } catch (e: any) {
      return { ok: false, message: e?.message || '生成二维码失败' }
    }
  })

  orca.panels.handle('bili.qrPoll', async ({ qrcodeKey }) => {
    const rt = getRuntime()
    const res = await pollBiliQrLogin(String(qrcodeKey || '').trim(), rt.sessionPath)
    if (res.status === 'confirmed') {
      closeQrServer()
      orca.panels.post('auth.changed', { loggedIn: true, uname: String(res.uname || '') })
    } else if (res.status === 'expired') {
      closeQrServer()
    }
    return {
      status: res.status as 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'error',
      message: res.message,
      uname: res.uname ? String(res.uname) : '',
      mid: res.mid ? String(res.mid) : ''
    }
  })

  orca.panels.handle('bili.logout', async () => {
    const rt = getRuntime()
    closeQrServer()
    clearBiliSession(rt.sessionPath)
    orca.panels.post('auth.changed', { loggedIn: false, uname: '' })
    return { ok: true, message: '已清除本机保存的 B 站登录态' }
  })

  orca.panels.handle('mcp.registerBot', async ({ botName }) => {
    const res = await registerMcpToOrcaBot(String(botName || '').trim(), PLUGIN_ROOT)
    invalidateBotsCache()
    return res
  })

  orca.panels.handle('mcp.unregisterBot', async ({ botName, toolName }) => {
    const res = await unregisterMcpFromOrcaBot(String(botName || '').trim(), {
      toolName: toolName ? String(toolName).trim() : undefined
    })
    invalidateBotsCache()
    return res
  })

  orca.panels.handle('mcp.registerAllBots', async ({ botNames }) => {
    const res = await registerMcpToAllBots(Array.isArray(botNames) ? botNames : [], PLUGIN_ROOT)
    invalidateBotsCache()
    return res
  })

  orca.panels.handle('asr.installLocal', async () => {
    if (asrInstallState.status === 'running') {
      return { ok: true, status: 'running' as const, message: asrInstallState.message || '正在后台安装本机离线模型…' }
    }
    const rt = getRuntime()
    asrInstallState = { status: 'running', message: '已在后台启动安装（约 1–3 分钟），完成后将自动刷新状态' }
    void installLocalAsr({ dataRoot: rt.dataRoot })
      .then((res) => {
        if (res.ok) {
          rt.invalidateProbes()
          asrInstallState = { status: 'done', message: String(res.message || '本机离线语音模型已就绪') }
        } else {
          asrInstallState = { status: 'error', message: String(res.message || '安装失败') }
        }
        orca.panels.post('library.changed', { itemCount: rt.textlib.count() })
      })
      .catch((e: any) => {
        asrInstallState = { status: 'error', message: e?.message || '安装过程异常中止' }
        orca.panels.post('library.changed', { itemCount: rt.textlib.count() })
      })
    return { ok: true, status: 'running' as const, message: asrInstallState.message }
  })
}

export function deactivate(): void {
  closeQrServer()
}
