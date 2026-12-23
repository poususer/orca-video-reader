export interface LibraryItemSummary {
  id: string
  title: string
  sourceType: string
  sourceUrl: string
  wordCount: number
  ingestedAt: string
  path: string
}

export interface StatusOutput {
  hasBiliCookie: boolean
  biliUname: string
  biliMid: string
  ffmpegReady: boolean
  textlibRoot: string
  itemCount: number
  bridgeFallbackUrl: string
}

export interface UnderstandOutput {
  ok: boolean
  via?: string
  title?: string
  author?: string
  route?: string
  chars?: number
  archiveId?: string
  archivePath?: string
  message?: string
}

export interface QrStartOutput {
  ok: boolean
  qrcodeKey?: string
  qrImageSrc?: string
  url?: string
  message?: string
}

export interface QrPollOutput {
  status: 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'error'
  message: string
  uname?: string
  mid?: string
}

declare module 'orca' {
  interface PluginRequests {
    'status.get': { output: StatusOutput }
    'video.understand': {
      input: { source: string; forceAsr?: boolean }
      output: UnderstandOutput
    }
    'library.list': {
      input?: { query?: string; limit?: number }
      output: { items: LibraryItemSummary[] }
    }
    'library.show': {
      input: { ref: string; startLine?: number; endLine?: number }
      output: { ok: boolean; title?: string; path?: string; sourceUrl?: string; totalLines?: number; content?: string; message?: string }
    }
    'library.remove': {
      input: { ref: string }
      output: { ok: boolean; message: string }
    }
    'bili.qrStart': { output: QrStartOutput }
    'bili.qrPoll': { input: { qrcodeKey: string }; output: QrPollOutput }
    'bili.logout': { output: { ok: boolean; message: string } }
  }
  interface PluginPanelEvents {
    'library.changed': { itemCount: number }
    'auth.changed': { loggedIn: boolean; uname: string }
  }
}
