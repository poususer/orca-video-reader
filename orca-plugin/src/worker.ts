import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import QRCode from 'qrcode'
import { createStandaloneRuntime } from '../../src/runtime/standalone-ctx.js'
import { clearBiliSession, createBiliQrLogin, pollBiliQrLogin } from '../../src/runtime/bili-auth.js'
import { buildMcpConfigInfo, installLocalAsr, listOrcaBots, registerMcpToAllBots, registerMcpToOrcaBot } from '../../src/runtime/setup.js'
import { sanitizeUntrusted, scanInjection } from '../../src/core/guard.js'
import type { LibraryItemSummary, StatusOutput } from './protocol'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..')
const ASSETS_DIR = path.join(PLUGIN_ROOT, 'assets')

function cleanupOldQrImages() {
  try {
    if (!fs.existsSync(ASSETS_DIR)) return
    for (const f of fs.readdirSync(ASSETS_DIR)) {
      if (/^bili-qr.*\.png$/i.test(f)) {
        try { fs.unlinkSync(path.join(ASSETS_DIR, f)) } catch {}
      }
    }
  } catch {
    // ignore
  }
}

let cachedRuntime: ReturnType<typeof createStandaloneRuntime> | null = null

function getRuntime() {
  if (!cachedRuntime) {
    cachedRuntime = createStandaloneRuntime()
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

  orca.panels.handle('status.get', async (): Promise<StatusOutput> => {
    const rt = getRuntime()
    const st = rt.status()
    const count = Number(st.engine?.textlib?.items ?? 0)
    const mcpInfo = buildMcpConfigInfo(PLUGIN_ROOT)
    const bots = await listOrcaBots()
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
      itemCount: count,
      bridgeFallbackUrl: String(st.bridgeFallbackUrl || ''),
      mcp: { ...mcpInfo, bots },
      settings: st.settings as StatusOutput['settings']
    }
  })

  orca.panels.handle('settings.update', async (patch) => {
    const rt = getRuntime()
    const next = rt.updateSettings(patch || {})
    return { ok: true, settings: next as StatusOutput['settings'] }
  })

  orca.panels.handle('video.understand', async ({ source, forceAsr }) => {
    const target = String(source || '').trim()
    if (!target) return { ok: false, message: '请粘贴 B 站 / 抖音链接或 BV 号' }
    try {
      const rt = getRuntime()
      const r = await rt.understand(target, { forceAsr: forceAsr === true })
      const st = rt.status()
      orca.panels.post('library.changed', { itemCount: Number(st.engine?.textlib?.items ?? 0) })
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
    }
  })

  orca.panels.handle('library.list', async (input) => {
    const rt = getRuntime()
    const query = String(input?.query || '').trim()
    const platform = input?.platform || 'all'
    const limit = Math.min(Math.max(Number(input?.limit) || 200, 1), 500)
    let rows = query ? rt.textlib.find(query, { limit: 500 }) || [] : rt.textlib.list({ limit: 500 }) || []
    if (platform === 'bilibili' || platform === 'douyin') {
      rows = rows.filter((row: Record<string, any>) => String(row.source_type || row.sourceType || '') === platform)
    } else if (platform === 'other') {
      rows = rows.filter((row: Record<string, any>) => {
        const st = String(row.source_type || row.sourceType || '')
        return st !== 'bilibili' && st !== 'douyin'
      })
    }
    const digestSet = new Set<string>()
    try {
      const digestDir = path.join(rt.status().textlibRoot, 'digests')
      if (fs.existsSync(digestDir)) {
        for (const f of fs.readdirSync(digestDir)) {
          if (f.endsWith('.digest.md')) digestSet.add(f.slice(0, -'.digest.md'.length))
        }
      }
    } catch {
      // ignore
    }
    return {
      items: rows
        .slice(0, limit)
        .map((row: Record<string, any>) => {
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
    const cleanedSan = sanitizeUntrusted(rt.cleanMarkdown(rawContent, found.entry.source_type))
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
    const st = rt.status()
    orca.panels.post('library.changed', { itemCount: Number(st.engine?.textlib?.items ?? 0) })
    return { ok: true, message: `已将 ${out.id} 移入回收站` }
  })

  orca.panels.handle('library.distill', async ({ ref }) => {
    try {
      const rt = getRuntime()
      const out = await rt.distill(String(ref || '').trim())
      const st = rt.status()
      orca.panels.post('library.changed', { itemCount: Number(st.engine?.textlib?.items ?? 0) })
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

  orca.panels.handle('bili.qrStart', async () => {
    try {
      const qr = await createBiliQrLogin()
      fs.mkdirSync(ASSETS_DIR, { recursive: true })
      cleanupOldQrImages()
      const filename = `bili-qr-${Date.now()}.png`
      const pngPath = path.join(ASSETS_DIR, filename)
      await QRCode.toFile(pngPath, qr.url, {
        type: 'png',
        width: 260,
        margin: 2,
        color: { dark: '#000000', light: '#FFFFFF' }
      })
      return { ok: true, qrcodeKey: qr.qrcodeKey, qrImageSrc: `assets/${filename}`, url: qr.url }
    } catch (e: any) {
      return { ok: false, message: e?.message || '生成二维码失败' }
    }
  })

  orca.panels.handle('bili.qrPoll', async ({ qrcodeKey }) => {
    const rt = getRuntime()
    const res = await pollBiliQrLogin(String(qrcodeKey || '').trim(), rt.sessionPath)
    if (res.status === 'confirmed') {
      cleanupOldQrImages()
      orca.panels.post('auth.changed', { loggedIn: true, uname: String(res.uname || '') })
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
    clearBiliSession(rt.sessionPath)
    orca.panels.post('auth.changed', { loggedIn: false, uname: '' })
    return { ok: true, message: '已清除本机保存的 B 站登录态' }
  })

  orca.panels.handle('mcp.registerBot', async ({ botName }) => {
    return registerMcpToOrcaBot(String(botName || '').trim(), PLUGIN_ROOT)
  })

  orca.panels.handle('mcp.registerAllBots', async ({ botNames }) => {
    return registerMcpToAllBots(Array.isArray(botNames) ? botNames : [], PLUGIN_ROOT)
  })

  orca.panels.handle('asr.installLocal', async () => {
    if (asrInstallState.status === 'running') {
      return { ok: true, status: 'running' as const, message: asrInstallState.message || '正在后台安装本机离线模型…' }
    }
    const rt = getRuntime()
    const st = rt.status()
    asrInstallState = { status: 'running', message: '已在后台启动安装（约 1–3 分钟），完成后将自动刷新状态' }
    void installLocalAsr({ dataRoot: st.dataRoot })
      .then((res) => {
        if (res.ok) {
          cachedRuntime = null
          asrInstallState = { status: 'done', message: String(res.message || '本机离线语音模型已就绪') }
        } else {
          asrInstallState = { status: 'error', message: String(res.message || '安装失败') }
        }
        const nextRt = getRuntime()
        const nextCount = Number(nextRt.status().engine?.textlib?.items ?? 0)
        orca.panels.post('library.changed', { itemCount: nextCount })
      })
      .catch((e: any) => {
        asrInstallState = { status: 'error', message: e?.message || '安装过程异常中止' }
        orca.panels.post('library.changed', { itemCount: Number(st.engine?.textlib?.items ?? 0) })
      })
    return { ok: true, status: 'running' as const, message: asrInstallState.message }
  })
}
