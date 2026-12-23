import fs from 'node:fs'
import type { OrcaWorkerApi } from 'orca/worker'
import QRCode from 'qrcode'
import { createStandaloneRuntime } from '../../src/runtime/standalone-ctx.js'
import { clearBiliSession, createBiliQrLogin, pollBiliQrLogin } from '../../src/runtime/bili-auth.js'
import type { LibraryItemSummary, StatusOutput } from './protocol'

let cachedRuntime: ReturnType<typeof createStandaloneRuntime> | null = null

function getRuntime() {
  if (!cachedRuntime) {
    cachedRuntime = createStandaloneRuntime()
  }
  return cachedRuntime
}

function mapSummary(raw: Record<string, any>): LibraryItemSummary {
  return {
    id: String(raw.id || ''),
    title: String(raw.title || '未命名'),
    sourceType: String(raw.source_type || raw.sourceType || '-'),
    sourceUrl: String(raw.source_url || raw.sourceUrl || ''),
    wordCount: Number(raw.word_count ?? raw.wordCount ?? 0),
    ingestedAt: String(raw.ingested_at || raw.ingestedAt || ''),
    path: String(raw.path || raw.relative || '')
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('status.get', async (): Promise<StatusOutput> => {
    const rt = getRuntime()
    const st = rt.status()
    const count = Number(st.engine?.textlib?.items ?? 0)
    return {
      hasBiliCookie: Boolean(st.hasBiliCookie),
      biliUname: String(st.biliAccount?.uname || ''),
      biliMid: st.biliAccount?.mid ? String(st.biliAccount.mid) : '',
      ffmpegReady: Boolean(st.ffmpeg),
      textlibRoot: String(st.textlibRoot || ''),
      itemCount: count,
      bridgeFallbackUrl: String(st.bridgeFallbackUrl || '')
    }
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
        archivePath: r.archive?.path || ''
      }
    } catch (e: any) {
      return { ok: false, message: e?.message || '视频理解失败' }
    }
  })

  orca.panels.handle('library.list', async (input) => {
    const rt = getRuntime()
    const query = String(input?.query || '').trim()
    const limit = Math.min(Math.max(Number(input?.limit) || 20, 1), 50)
    const rows = query ? rt.textlib.find(query, { limit }) || [] : rt.textlib.list({ limit }) || []
    return { items: rows.map((row: Record<string, any>) => mapSummary(row)) }
  })

  orca.panels.handle('library.show', async ({ ref, startLine, endLine }) => {
    const rt = getRuntime()
    const item = rt.textlib.get(String(ref || '').trim())
    if (!item || !item.path || !fs.existsSync(item.path)) {
      return { ok: false, message: '未找到对应存档文件' }
    }
    const lines = fs.readFileSync(item.path, 'utf8').split(/\r?\n/)
    const start = Math.max(1, Number(startLine) || 1)
    const end = Math.min(lines.length, Number(endLine) || start + 79)
    const content = lines
      .slice(start - 1, end)
      .map((l, idx) => `${start + idx}: ${l}`)
      .join('\n')
    return {
      ok: true,
      title: String(item.title || item.id),
      path: String(item.path),
      totalLines: lines.length,
      content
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

  orca.panels.handle('bili.qrStart', async () => {
    try {
      const qr = await createBiliQrLogin()
      const qrText = await QRCode.toString(qr.url, { type: 'utf8', small: true })
      return { ok: true, qrcodeKey: qr.qrcodeKey, qrText, url: qr.url }
    } catch (e: any) {
      return { ok: false, message: e?.message || '生成二维码失败' }
    }
  })

  orca.panels.handle('bili.qrPoll', async ({ qrcodeKey }) => {
    const rt = getRuntime()
    const res = await pollBiliQrLogin(String(qrcodeKey || '').trim(), rt.sessionPath)
    if (res.status === 'confirmed') {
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
}
