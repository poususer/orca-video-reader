export interface LibraryItemSummary {
  id: string
  title: string
  author: string
  sourceType: string
  sourceUrl: string
  route: string
  wordCount: number
  ingestedAt: string
  path: string
  hasDigest: boolean
}

export type ReaderMode = 'off' | 'cli_codex' | 'cli_agy' | 'cli_claude' | 'http'

export interface ReadSettings {
  uiLanguage?: 'auto' | 'zh' | 'en'
  readMode: 'auto' | 'direct' | 'worker'
  workerThresholdChars: number
  douyinMatchBilibili: boolean
  fetchComments: boolean
  fetchDanmaku: boolean
  asrMode: 'auto' | 'cloud' | 'local'
  asrProvider?: 'openai' | 'dashscope' | 'deepgram' | 'volcengine'
  asrApiBase: string
  asrModel: string
  hasAsrApiKey: boolean
  asrApiKeyMasked?: string
  asrApiKeysMasked?: Record<string, string>
  asrApiKey?: string
  readerMode?: ReaderMode
  readerModel?: string
  readerApiBase?: string
  readerReuseAsrKey?: boolean
  hasReaderApiKey?: boolean
  readerApiKeyMasked?: string
  readerApiKeysMasked?: Record<string, string>
  readerApiKey?: string
  autoDistill?: boolean
  readerCustomPrompt?: string
}

export interface ReaderCliStatus {
  codex: { ready: boolean; path: string | null }
  agy: { ready: boolean; path: string | null }
  claude: { ready: boolean; path: string | null }
}

export interface OrcaBotSummary {
  id: string
  name: string
  agent: string
  connected?: boolean
  toolName?: string
  removable?: boolean
}

export interface McpSetupInfo {
  serverPath: string
  command: string
  orcaCliCommand: string
  orcaCliRemoveCommand?: string
  claudeCliCommand?: string
  codexCliCommand?: string
  mcpJson: string
  bots: OrcaBotSummary[]
}

export interface AsrInstallState {
  status: 'idle' | 'running' | 'done' | 'error'
  message: string
}

export interface StatusOutput {
  hasBiliCookie: boolean
  biliUname: string
  biliMid: string
  ffmpegReady: boolean
  ytDlpReady: boolean
  asrLocalReady: boolean
  asrCloudReady: boolean
  asrInstallState?: AsrInstallState
  readerClis?: ReaderCliStatus
  textlibRoot: string
  itemCount: number
  bridgeFallbackUrl: string
  defaultReaderPrompt?: string
  mcp?: McpSetupInfo
  settings: ReadSettings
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
  recommendedReadMode?: string
  guidance?: string
  message?: string
}

export interface QrStartOutput {
  ok: boolean
  qrcodeKey?: string
  qrImageSrc?: string
  qrAscii?: string
  qrPageUrl?: string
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
    'settings.update': {
      input: Partial<ReadSettings>
      output: { ok: boolean; settings: ReadSettings }
    }
    'video.understand': {
      input: { source: string; forceAsr?: boolean; autoDistill?: boolean }
      output: UnderstandOutput
    }
    'library.list': {
      input?: { query?: string; platform?: string; limit?: number }
      output: { items: LibraryItemSummary[] }
    }
    'library.show': {
      input: { ref: string; view?: 'cleaned' | 'digest' | 'raw'; startLine?: number; endLine?: number }
      output: {
        ok: boolean
        id?: string
        title?: string
        author?: string
        sourceType?: string
        route?: string
        path?: string
        sourceUrl?: string
        view?: 'cleaned' | 'digest' | 'raw'
        hasDigest?: boolean
        totalLines?: number
        content?: string
        cleanedContent?: string
        digestContent?: string
        rawContent?: string
        injectionFlagged?: boolean
        injectionLines?: number[]
        message?: string
      }
    }
    'library.dedupe': {
      output: { ok: boolean; removedCount: number; keptCount: number; message: string }
    }
    'library.remove': {
      input: { ref: string }
      output: { ok: boolean; message: string }
    }
    'library.distill': {
      input: { ref: string }
      output: { ok: boolean; provider?: string; model?: string; chars?: number; message: string }
    }
    'reader.listModels': {
      input?: { mode?: ReaderMode; readerApiBase?: string; readerApiKey?: string; readerReuseAsrKey?: boolean }
      output: { ok: boolean; source?: string; models: string[]; message?: string }
    }
    'asr.listModels': {
      input?: { asrProvider?: string; asrApiBase?: string; asrApiKey?: string }
      output: { ok: boolean; source?: string; models: string[]; message?: string }
    }
    'bili.qrStart': { output: QrStartOutput }
    'bili.qrPoll': { input: { qrcodeKey: string }; output: QrPollOutput }
    'bili.logout': { output: { ok: boolean; message: string } }
    'mcp.registerBot': { input: { botName: string }; output: { ok: boolean; message: string } }
    'mcp.unregisterBot': { input: { botName: string; toolName?: string }; output: { ok: boolean; message: string } }
    'mcp.registerAllBots': { input: { botNames: string[] }; output: { ok: boolean; message: string } }
    'asr.installLocal': { output: { ok: boolean; status?: 'running' | 'done' | 'error'; message: string } }
  }
  interface PluginPanelEvents {
    'library.changed': { itemCount: number }
    'auth.changed': { loggedIn: boolean; uname: string }
    'video.progress': { active: boolean; percent: number; stage: string; detail?: string }
  }
}
