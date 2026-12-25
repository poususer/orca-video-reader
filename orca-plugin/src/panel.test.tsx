import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

function makeHost(removed: string[] = []) {
  const items = [
    {
      id: 'tl-1',
      title: '测试视频',
      author: 'oil欧呦',
      sourceType: 'bilibili',
      sourceUrl: 'https://www.bilibili.com/video/BV1test',
      route: 'subtitle',
      wordCount: 1200,
      ingestedAt: '2026-12-23T00:00:00Z',
      path: 'items/tl-1.md',
      hasDigest: false
    },
    {
      id: 'tl-2',
      title: '第二条',
      author: '',
      sourceType: 'douyin',
      sourceUrl: '',
      route: 'asr',
      wordCount: 300,
      ingestedAt: '2026-12-23T00:00:00Z',
      path: 'items/tl-2.md',
      hasDigest: true
    }
  ]
  return mockHost({
    requests: {
      'status.get': () => ({
        hasBiliCookie: false,
        biliUname: '',
        biliMid: '',
        ffmpegReady: true,
        ytDlpReady: true,
        asrLocalReady: true,
        asrCloudReady: false,
        textlibRoot: '/tmp/textlib',
        itemCount: items.length,
        bridgeFallbackUrl: '',
        settings: {
          uiLanguage: 'zh',
          readMode: 'auto',
          workerThresholdChars: 5000,
          douyinMatchBilibili: true,
          fetchComments: false,
          fetchDanmaku: false,
          asrMode: 'auto',
          asrApiBase: 'https://api.siliconflow.cn/v1',
          asrModel: 'FunAudioLLM/SenseVoiceSmall',
          hasAsrApiKey: false
        }
      }),
      'library.list': () => ({ items: items.filter((i) => !removed.includes(i.id)) }),
      'library.show': ({ ref }) => ({
        ok: true,
        id: ref,
        title: '测试视频',
        author: 'oil欧呦',
        sourceType: 'bilibili',
        route: 'subtitle',
        path: 'items/tl-1.md',
        sourceUrl: 'https://www.bilibili.com/video/BV1test',
        view: 'cleaned',
        hasDigest: false,
        totalLines: 12,
        content: '# 正文\n\n这是清洗后的字幕。'
      }),
      'library.remove': ({ ref }) => {
        removed.push(ref)
        return { ok: true, message: 'removed' }
      },
      'video.understand': ({ source }) => ({
        ok: true,
        via: 'standalone',
        title: `已抓:${source}`,
        route: 'subtitle',
        chars: 1200,
        archiveId: 'tl-1',
        archivePath: '/tmp/textlib/tl-1.md'
      }),
      'bili.qrStart': () => ({
        ok: true,
        qrcodeKey: 'key-123',
        qrAscii: '█▀▀▀▀▀█ ▀▄█ █▀▀▀▀▀█\n█ ███ █ ▄▀▄ █ ███ █',
        qrPageUrl: 'http://127.0.0.1:43210/qr/token123',
        url: 'https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1'
      })
    }
  })
}

test('fetch tab: button stays disabled until a link is typed, then ingests and offers a jump to the library', async () => {
  const host = makeHost()
  const view = await mount(panel, { host })
  const fetchBtn = { type: 'Button', text: '抓取并入库' }
  assert.ok(view.find(fetchBtn)?.disabled)
  await view.type({ type: 'Input', label: '视频链接或 BV 号' }, 'BV1xx')
  assert.equal(view.find(fetchBtn)?.disabled, false)
  await view.press(fetchBtn)
  assert.ok(view.find({ type: 'Callout', text: /已抓:BV1xx/ }))
  assert.ok(view.find({ type: 'Button', text: '去文本库阅读' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('library: delete sits on the row itself, asks to confirm inline, then removes', async () => {
  const removed: string[] = []
  const host = makeHost(removed)
  const view = await mount(panel, { host, persisted: { plugin: { tab: 'library' } } })
  assert.ok(view.find({ type: 'ListItem', label: '测试视频' }))
  assert.ok(view.find({ type: 'ListItem', label: '第二条' }))
  const del = { type: 'IconButton', label: '删除存档：测试视频' }
  assert.ok(view.find(del))

  await view.press(del)
  assert.ok(view.find({ type: 'Button', text: '确认删除' }))
  await view.press({ type: 'Button', text: '取消' })
  assert.equal(view.find({ type: 'Button', text: '确认删除' }), null)
  assert.deepEqual(removed, [])

  await view.press(del)
  await view.press({ type: 'Button', text: '确认删除' })
  assert.deepEqual(removed, ['tl-1'])
  assert.equal(view.find({ type: 'ListItem', label: '测试视频' }), null)
  assert.ok(view.find({ type: 'ListItem', label: '第二条' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('library: platform filter and search run in memory with zero extra IPC', async () => {
  const host = makeHost()
  const view = await mount(panel, { host, persisted: { plugin: { tab: 'library' } } })
  const listCalls = () => host.callsOf('plugin.request').filter((c) => (c as { name?: string }).name === 'library.list' || JSON.stringify(c).includes('library.list')).length
  const before = listCalls()
  assert.ok(before >= 1)

  await view.press({ type: 'Button', text: '抖音' })
  assert.equal(view.find({ type: 'ListItem', label: '测试视频' }), null)
  assert.ok(view.find({ type: 'ListItem', label: '第二条' }))
  await view.press({ type: 'Button', text: 'B站' })
  assert.ok(view.find({ type: 'ListItem', label: '测试视频' }))
  assert.equal(view.find({ type: 'ListItem', label: '第二条' }), null)
  await view.press({ type: 'Button', text: '全部' })
  await view.type({ type: 'Input', label: '检索文本库' }, '欧呦')
  assert.ok(view.find({ type: 'ListItem', label: '测试视频' }))
  assert.equal(view.find({ type: 'ListItem', label: '第二条' }), null)
  await view.type({ type: 'Input', label: '检索文本库' }, 'zzz-none', { replace: true })
  assert.ok(view.find({ type: 'EmptyState', label: '暂无匹配存档' }))

  assert.equal(listCalls(), before)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('library detail: friendly "view original" chip, no raw URL text, no delete in detail', async () => {
  const host = makeHost()
  const view = await mount(panel, { host, persisted: { plugin: { tab: 'library' } } })
  await view.press({ type: 'ListItem', label: '测试视频' })
  const chip = view.find({ type: 'Link', text: /查看原视频/ })
  assert.ok(chip)
  assert.equal(chip.props.href, 'https://www.bilibili.com/video/BV1test')
  assert.ok(!chip.text.includes('https://'))
  assert.equal(view.find({ text: /打开原视频/ }), null)
  assert.equal(view.find({ type: 'Button', text: /删除/ }), null)
  assert.ok(view.find({ type: 'Button', text: /返回列表/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('auth tab: generates the QR image and shows status', async () => {
  const host = makeHost()
  const view = await mount(panel, { host, persisted: { plugin: { tab: 'auth' } } })
  await view.press({ type: 'Button', text: '扫码登录' })
  assert.ok(view.find({ type: 'Code' }))
  assert.ok(view.find({ type: 'Link', text: /高清二维码/ }))
  assert.ok(view.find({ type: 'Button', text: '检查扫码状态' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('i18n: renders English UI when uiLanguage is set to en', async () => {
  const host = mockHost({
    requests: {
      'status.get': () => ({
        hasBiliCookie: false,
        biliUname: '',
        biliMid: '',
        ffmpegReady: false,
        ytDlpReady: false,
        asrLocalReady: false,
        asrCloudReady: false,
        textlibRoot: '/tmp/textlib',
        itemCount: 0,
        bridgeFallbackUrl: '',
        settings: {
          uiLanguage: 'en',
          readMode: 'auto',
          workerThresholdChars: 5000,
          douyinMatchBilibili: true,
          fetchComments: false,
          fetchDanmaku: false,
          asrMode: 'auto',
          asrApiBase: 'https://api.siliconflow.cn/v1',
          asrModel: 'FunAudioLLM/SenseVoiceSmall',
          hasAsrApiKey: false
        }
      }),
      'library.list': () => ({ items: [] })
    }
  })
  const view = await mount(panel, { host, persisted: { plugin: { tab: 'fetch' } } })
  assert.ok(view.find({ type: 'Button', text: 'Fetch & Save' }))
  assert.ok(view.find({ type: 'Heading', text: 'Paste a video URL' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('settings tab: supports one-click MCP bot registration, disconnect, and on-demand offline ASR install', async () => {
  let registeredBot = ''
  let unregisteredBot = ''
  let unregisteredTool = ''
  let connected = false
  let installCalled = false
  const host = mockHost({
    requests: {
      'status.get': () => ({
        hasBiliCookie: false,
        biliUname: '',
        biliMid: '',
        ffmpegReady: true,
        ytDlpReady: true,
        asrLocalReady: false,
        asrCloudReady: false,
        textlibRoot: '/tmp/textlib',
        itemCount: 0,
        bridgeFallbackUrl: '',
        mcp: {
          serverPath: '/opt/vr/src/mcp/server.js',
          command: 'node /opt/vr/src/mcp/server.js',
          orcaCliCommand: 'orca bot tools add "node /opt/vr/src/mcp/server.js" --name video-reader',
          mcpJson: '{"mcpServers":{"video-reader":{"command":"node"}}}',
          bots: [{ id: 'b1', name: '梅丽', agent: 'antigravity', connected, toolName: connected ? 'video-reader' : '', removable: connected }]
        },
        settings: {
          uiLanguage: 'zh',
          readMode: 'auto',
          workerThresholdChars: 5000,
          douyinMatchBilibili: true,
          fetchComments: false,
          fetchDanmaku: false,
          asrMode: 'auto',
          asrApiBase: 'https://api.siliconflow.cn/v1',
          asrModel: 'FunAudioLLM/SenseVoiceSmall',
          hasAsrApiKey: false
        }
      }),
      'library.list': () => ({ items: [] }),
      'mcp.registerBot': ({ botName }) => {
        registeredBot = botName
        connected = true
        return { ok: true, message: `已接入 ${botName}` }
      },
      'mcp.unregisterBot': ({ botName, toolName }) => {
        unregisteredBot = botName
        unregisteredTool = toolName || ''
        connected = false
        return { ok: true, message: `已从 ${botName} 移除 ${unregisteredTool}` }
      },
      'asr.installLocal': () => {
        installCalled = true
        return { ok: true, message: '模型已就绪' }
      }
    }
  })
  const homeView = await mount(panel, { host, persisted: { plugin: { tab: 'fetch' } } })
  const botSwitch = { type: 'Switch', label: '梅丽 (antigravity)' }
  assert.equal(homeView.valueOf(botSwitch), false)
  await homeView.toggle(botSwitch)
  assert.equal(registeredBot, '梅丽')
  // Once >=1 bot is connected, MCP card collapses to a summary row on Home; open it to disconnect
  await homeView.toggle({ type: 'Collapsible', label: /MCP 接入 · 已接入 1 个 Bot/ })
  assert.equal(homeView.valueOf(botSwitch), true)
  await homeView.toggle(botSwitch)
  assert.equal(unregisteredBot, '梅丽')
  assert.equal(unregisteredTool, 'video-reader')
  assert.equal(homeView.valueOf(botSwitch), false)
  assert.deepEqual(homeView.errors, [])
  assert.deepEqual(homeView.warnings, [])
  await homeView.unmount()

  const settingsView = await mount(panel, { host, persisted: { plugin: { tab: 'auth' } } })
  await settingsView.press({ type: 'Button', text: '下载离线模型（~240MB）' })
  assert.equal(installCalled, true)
  assert.deepEqual(settingsView.errors, [])
  assert.deepEqual(settingsView.warnings, [])
  await settingsView.unmount()
})

test('reader model selector: fetches models on demand and renders Select with zero warnings', async () => {
  let savedModel = ''
  const host = mockHost({
    requests: {
      'status.get': () => ({
        hasBiliCookie: false,
        biliUname: '',
        biliMid: '',
        ffmpegReady: true,
        ytDlpReady: true,
        asrLocalReady: true,
        asrCloudReady: false,
        textlibRoot: '/tmp/textlib',
        itemCount: 0,
        bridgeFallbackUrl: '',
        readerClis: {
          codex: { ready: true, bin: 'codex' },
          agy: { ready: false, bin: '' },
          claude: { ready: false, bin: '' }
        },
        settings: {
          uiLanguage: 'zh',
          readMode: 'auto',
          workerThresholdChars: 5000,
          douyinMatchBilibili: true,
          fetchComments: false,
          fetchDanmaku: false,
          asrMode: 'auto',
          asrApiBase: 'https://api.siliconflow.cn/v1',
          asrModel: 'FunAudioLLM/SenseVoiceSmall',
          hasAsrApiKey: false,
          readerMode: 'cli_codex',
          readerModel: '',
          readerApiBase: '',
          readerReuseAsrKey: true,
          hasReaderApiKey: false
        }
      }),
      'library.list': () => ({ items: [] }),
      'reader.listModels': () => ({
        ok: true,
        source: 'local-config',
        models: ['gpt-5.4-mini', 'codex/gpt-6-luna'],
        message: '已获取 2 个模型'
      }),
      'settings.update': (patch: any) => {
        savedModel = patch?.readerModel ?? ''
        return {
          ok: true,
          settings: {
            uiLanguage: 'zh',
            readMode: 'auto',
            workerThresholdChars: 5000,
            douyinMatchBilibili: true,
            fetchComments: false,
            fetchDanmaku: false,
            asrMode: 'auto',
            asrApiBase: 'https://api.siliconflow.cn/v1',
            asrModel: 'FunAudioLLM/SenseVoiceSmall',
            hasAsrApiKey: false,
            readerMode: 'cli_codex',
            readerModel: savedModel,
            readerApiBase: '',
            readerReuseAsrKey: true,
            hasReaderApiKey: false
          }
        }
      }
    }
  })
  const view = await mount(panel, { host, persisted: { plugin: { tab: 'auth' } } })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.press({ type: 'Button', text: '获取模型列表' })
  assert.ok(view.find({ type: 'Text', text: '已获取 2 个模型' }))
  const modelSelect = view.find({ type: 'Select', label: '阅读脑模型' })
  assert.ok(modelSelect)
  const opts = (modelSelect.props.options as Array<{ value: string; label: string }>) || []
  assert.ok(opts.some((o) => o.value === 'gpt-5.4-mini'))
  assert.ok(opts.some((o) => o.value === 'codex/gpt-6-luna'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('home safety notice and settings ASR model Select fetch cleanly with zero warnings', async () => {
  const host = mockHost({
    requests: {
      'status.get': () => ({
        hasBiliCookie: false,
        biliUname: '',
        biliMid: '',
        ffmpegReady: true,
        ytDlpReady: true,
        asrLocalReady: true,
        asrCloudReady: true,
        textlibRoot: '/tmp/textlib',
        itemCount: 0,
        bridgeFallbackUrl: '',
        settings: {
          uiLanguage: 'zh',
          readMode: 'auto',
          workerThresholdChars: 5000,
          douyinMatchBilibili: true,
          fetchComments: false,
          fetchDanmaku: false,
          asrMode: 'auto',
          asrProvider: 'openai',
          asrApiBase: 'https://api.siliconflow.cn/v1',
          asrModel: 'FunAudioLLM/SenseVoiceSmall',
          hasAsrApiKey: true
        }
      }),
      'library.list': () => ({ items: [] }),
      'asr.listModels': () => ({
        ok: true,
        source: 'remote',
        models: ['FunAudioLLM/SenseVoiceSmall', 'Qwen/Qwen3-ASR-1.7B'],
        message: '已获取 2 个模型'
      })
    }
  })

  const homeView = await mount(panel, { host, persisted: { plugin: { tab: 'fetch' } } })
  assert.ok(homeView.find({ type: 'Callout', text: /知识抽取/ }))
  assert.deepEqual(homeView.errors, [])
  assert.deepEqual(homeView.warnings, [])
  await homeView.unmount()

  const settingsView = await mount(panel, { host, persisted: { plugin: { tab: 'auth' } } })
  await settingsView.toggle({ type: 'Collapsible', label: /云端 API 配置/ })
  await settingsView.press({ type: 'Button', text: '获取模型列表' })
  assert.ok(settingsView.find({ type: 'Text', text: '已获取 2 个模型' }))
  const asrSelect = settingsView.find({ type: 'Select', label: '转写模型' })
  assert.ok(asrSelect)
  const opts = (asrSelect.props.options as Array<{ value: string; label: string }>) || []
  assert.ok(opts.some((o) => o.value === 'Qwen/Qwen3-ASR-1.7B'))
  assert.deepEqual(settingsView.errors, [])
  assert.deepEqual(settingsView.warnings, [])
  await settingsView.unmount()
})

test('library: dynamic platform filter shows only present platforms and collapses >3 into compact overflow IconButton', async () => {
  const globalItems = [
    { id: 'g1', title: 'YT Talk 1', author: 'A', sourceType: 'youtube', sourceUrl: 'https://youtu.be/1', route: 'subtitle', wordCount: 500, ingestedAt: '2026-12-24T00:00:00Z', path: 'g1.md', hasDigest: false },
    { id: 'g2', title: 'X Thread', author: 'B', sourceType: 'x', sourceUrl: 'https://x.com/u/status/1', route: 'asr', wordCount: 300, ingestedAt: '2026-12-24T00:00:00Z', path: 'g2.md', hasDigest: false }
  ]
  const globalHost = mockHost({
    requests: {
      'status.get': () => ({
        hasBiliCookie: false,
        biliUname: '',
        biliMid: '',
        ffmpegReady: true,
        ytDlpReady: true,
        asrLocalReady: true,
        asrCloudReady: false,
        textlibRoot: '/tmp/textlib',
        itemCount: globalItems.length,
        bridgeFallbackUrl: '',
        settings: {
          uiLanguage: 'en',
          readMode: 'auto',
          workerThresholdChars: 5000,
          douyinMatchBilibili: true,
          fetchComments: false,
          fetchDanmaku: false,
          asrMode: 'auto',
          asrApiBase: 'https://api.siliconflow.cn/v1',
          asrModel: 'FunAudioLLM/SenseVoiceSmall',
          hasAsrApiKey: false
        }
      }),
      'library.list': () => ({ items: globalItems })
    }
  })
  const globalView = await mount(panel, { host: globalHost, persisted: { plugin: { tab: 'library' } } })
  assert.ok(globalView.find({ type: 'Button', text: 'All' }))
  assert.ok(globalView.find({ type: 'Button', text: 'YouTube' }))
  assert.ok(globalView.find({ type: 'Button', text: 'X' }))
  assert.equal(globalView.find({ type: 'Button', text: 'Bilibili' }), null)
  assert.equal(globalView.find({ type: 'Button', text: 'Douyin' }), null)
  assert.equal(globalView.find({ type: 'IconButton', label: /more platform/i }), null)
  assert.deepEqual(globalView.errors, [])
  assert.deepEqual(globalView.warnings, [])
  await globalView.unmount()

  const manyItems = [
    { id: 'm1', title: 'B站视频1', author: 'UP', sourceType: 'bilibili', sourceUrl: 'https://bilibili.com/video/BV1', route: 'subtitle', wordCount: 800, ingestedAt: '2026-12-24T00:00:00Z', path: 'm1.md', hasDigest: false },
    { id: 'm2', title: 'B站视频2', author: 'UP', sourceType: 'bilibili', sourceUrl: 'https://bilibili.com/video/BV2', route: 'subtitle', wordCount: 700, ingestedAt: '2026-12-24T00:00:00Z', path: 'm2.md', hasDigest: false },
    { id: 'm3', title: 'B站视频3', author: 'UP', sourceType: 'bilibili', sourceUrl: 'https://bilibili.com/video/BV3', route: 'subtitle', wordCount: 600, ingestedAt: '2026-12-24T00:00:00Z', path: 'm3.md', hasDigest: false },
    { id: 'm4', title: 'YouTube 1', author: 'YT', sourceType: 'youtube', sourceUrl: 'https://youtu.be/a', route: 'subtitle', wordCount: 500, ingestedAt: '2026-12-24T00:00:00Z', path: 'm4.md', hasDigest: false },
    { id: 'm5', title: 'YouTube 2', author: 'YT', sourceType: 'youtube', sourceUrl: 'https://youtu.be/b', route: 'subtitle', wordCount: 400, ingestedAt: '2026-12-24T00:00:00Z', path: 'm5.md', hasDigest: false },
    { id: 'm6', title: '抖音1', author: 'DY', sourceType: 'douyin', sourceUrl: 'https://douyin.com/video/1', route: 'asr', wordCount: 300, ingestedAt: '2026-12-24T00:00:00Z', path: 'm6.md', hasDigest: false },
    { id: 'm7', title: '抖音2', author: 'DY', sourceType: 'douyin', sourceUrl: 'https://douyin.com/video/2', route: 'asr', wordCount: 300, ingestedAt: '2026-12-24T00:00:00Z', path: 'm7.md', hasDigest: false },
    { id: 'm8', title: 'X Clip', author: 'X', sourceType: 'x', sourceUrl: 'https://x.com/a/status/1', route: 'asr', wordCount: 200, ingestedAt: '2026-12-24T00:00:00Z', path: 'm8.md', hasDigest: false },
    { id: 'm9', title: 'TikTok Clip', author: 'TT', sourceType: 'tiktok', sourceUrl: 'https://tiktok.com/@a/video/1', route: 'asr', wordCount: 150, ingestedAt: '2026-12-24T00:00:00Z', path: 'm9.md', hasDigest: false }
  ]
  const manyHost = mockHost({
    requests: {
      'status.get': () => ({
        hasBiliCookie: false,
        biliUname: '',
        biliMid: '',
        ffmpegReady: true,
        ytDlpReady: true,
        asrLocalReady: true,
        asrCloudReady: false,
        textlibRoot: '/tmp/textlib',
        itemCount: manyItems.length,
        bridgeFallbackUrl: '',
        settings: {
          uiLanguage: 'zh',
          readMode: 'auto',
          workerThresholdChars: 5000,
          douyinMatchBilibili: true,
          fetchComments: false,
          fetchDanmaku: false,
          asrMode: 'auto',
          asrApiBase: 'https://api.siliconflow.cn/v1',
          asrModel: 'FunAudioLLM/SenseVoiceSmall',
          hasAsrApiKey: false
        }
      }),
      'library.list': () => ({ items: manyItems }),
      'library.show': () => ({
        ok: true,
        id: 'm1',
        title: 'B站视频1',
        author: 'UP',
        sourceType: 'bilibili',
        route: 'subtitle',
        path: 'm1.md',
        sourceUrl: 'https://bilibili.com/video/BV1',
        view: 'cleaned',
        hasDigest: false,
        totalLines: 4,
        content: '[00:01] 正文内容',
        cleanedContent: '[00:01] 正文内容',
        rawContent: '# B站视频1\n\n## 字幕\n[00:01] 正文内容\n\n## 高赞评论\n- 某条评论'
      })
    }
  })
  const manyView = await mount(panel, { host: manyHost, persisted: { plugin: { tab: 'library' } } })
  // Top 3 by count show as chips: B站 (3), YouTube (2), 抖音 (2); overflow collapses into a compact IconButton
  assert.ok(manyView.find({ type: 'Button', text: '全部' }))
  assert.ok(manyView.find({ type: 'Button', text: 'B站' }))
  assert.ok(manyView.find({ type: 'Button', text: 'YouTube' }))
  assert.ok(manyView.find({ type: 'Button', text: '抖音' }))
  assert.equal(manyView.find({ type: 'Button', text: 'X' }), null)
  assert.equal(manyView.find({ type: 'Button', text: 'TikTok' }), null)
  await manyView.press({ type: 'IconButton', label: '展开其余 2 个平台' })
  assert.ok(manyView.find({ type: 'Button', text: 'X' }))
  assert.ok(manyView.find({ type: 'Button', text: 'TikTok' }))
  await manyView.press({ type: 'Button', text: 'TikTok' })
  assert.ok(manyView.find({ type: 'ListItem', label: 'TikTok Clip' }))
  assert.equal(manyView.find({ type: 'ListItem', label: 'B站视频1' }), null)
  assert.equal(manyView.find({ type: 'ListItem', label: 'X Clip' }), null)
  await manyView.press({ type: 'IconButton', label: '收起更多平台' })
  assert.equal(manyView.find({ type: 'Button', text: 'TikTok' }), null)

  // Return to all and open detail to check cleaned view excludes comments without noisy banner
  await manyView.press({ type: 'Button', text: '全部' })
  await manyView.press({ type: 'ListItem', label: 'B站视频1' })
  assert.equal(manyView.find({ type: 'Text', text: /已默认隔离评论与弹幕/ }), null)
  const cleanedMd = manyView.find({ type: 'Markdown' }) as any
  assert.ok(cleanedMd)
  assert.match(String(cleanedMd.props?.content ?? ''), /正文内容/)
  assert.equal(String(cleanedMd.props?.content ?? '').includes('某条评论'), false)
  assert.deepEqual(manyView.errors, [])
  assert.deepEqual(manyView.warnings, [])
  await manyView.unmount()
})

test('i18n: zh and en dictionaries stay key-aligned and en uses English China Platforms label', async () => {
  const { getMessages } = await import('./i18n.ts')
  const zh = getMessages('zh')
  const en = getMessages('en')
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  assert.equal(zh.chinaPlatformsLabel, '中国平台设置')
  assert.equal(en.chinaPlatformsLabel, 'China Platforms')
})

test('digest tab: prompt editor lives inline and distill status tip clears when switching documents', async () => {
  const savedPatches: any[] = []
  const docs: Record<string, any> = {
    a: {
      ok: true,
      id: 'a',
      title: '视频A',
      author: 'UP-A',
      sourceType: 'bilibili',
      route: 'subtitle',
      path: 'a.md',
      sourceUrl: 'https://www.bilibili.com/video/BV1aaaa',
      view: 'digest',
      hasDigest: true,
      totalLines: 4,
      content: '## 核心结论\n\nA 结论',
      cleanedContent: 'A 正文',
      digestContent: '## 核心结论\n\nA 结论',
      rawContent: '# A\nA 正文'
    },
    b: {
      ok: true,
      id: 'b',
      title: '视频B',
      author: 'UP-B',
      sourceType: 'bilibili',
      route: 'subtitle',
      path: 'b.md',
      sourceUrl: 'https://www.bilibili.com/video/BV1bbbb',
      view: 'digest',
      hasDigest: true,
      totalLines: 4,
      content: '## 核心结论\n\nB 结论',
      cleanedContent: 'B 正文',
      digestContent: '## 核心结论\n\nB 结论',
      rawContent: '# B\nB 正文'
    }
  }
  const host = mockHost({
    requests: {
      'status.get': () => ({
        hasBiliCookie: true,
        biliUname: 'tester',
        biliMid: '1',
        ffmpegReady: true,
        ytDlpReady: true,
        asrLocalReady: true,
        asrCloudReady: false,
        textlibRoot: '/tmp/tl',
        itemCount: 2,
        bridgeFallbackUrl: '',
        defaultReaderPrompt: '默认提示词示例',
        settings: {
          uiLanguage: 'zh',
          readMode: 'auto',
          workerThresholdChars: 5000,
          douyinMatchBilibili: true,
          fetchComments: false,
          fetchDanmaku: false,
          asrMode: 'auto',
          asrApiBase: 'https://api.siliconflow.cn/v1',
          asrModel: 'FunAudioLLM/SenseVoiceSmall',
          hasAsrApiKey: false,
          readerMode: 'cli_agy',
          readerModel: '',
          readerCustomPrompt: ''
        }
      }),
      'library.list': () => ({
        items: [
          { id: 'a', title: '视频A', author: 'UP-A', sourceType: 'bilibili', sourceUrl: 'https://www.bilibili.com/video/BV1aaaa', route: 'subtitle', wordCount: 500, ingestedAt: '2026-12-25T00:00:00Z', path: 'a.md', hasDigest: true },
          { id: 'b', title: '视频B', author: 'UP-B', sourceType: 'bilibili', sourceUrl: 'https://www.bilibili.com/video/BV1bbbb', route: 'subtitle', wordCount: 500, ingestedAt: '2026-12-25T00:00:00Z', path: 'b.md', hasDigest: true }
        ]
      }),
      'library.show': (input: any) => docs[input.ref],
      'library.distill': () => ({ ok: true, provider: 'cli_agy', model: 'agy-default', chars: 321, message: 'ok' }),
      'settings.update': (patch: any) => {
        savedPatches.push(patch)
        return {
          ok: true,
          settings: {
            uiLanguage: 'zh',
            readMode: 'auto',
            workerThresholdChars: 5000,
            douyinMatchBilibili: true,
            fetchComments: false,
            fetchDanmaku: false,
            asrMode: 'auto',
            asrApiBase: 'https://api.siliconflow.cn/v1',
            asrModel: 'FunAudioLLM/SenseVoiceSmall',
            hasAsrApiKey: false,
            readerMode: 'cli_agy',
            readerModel: '',
            readerCustomPrompt: patch.readerCustomPrompt ?? ''
          }
        }
      }
    }
  })

  const view = await mount(panel, { host, persisted: { plugin: { tab: 'library' } } })
  // Open doc A -> distill -> tip visible
  await view.press({ type: 'ListItem', label: '视频A' })
  await view.press({ type: 'Button', text: '重新提纯' })
  assert.ok(view.find({ type: 'Text', text: /提纯完成.*321 字/ }))

  // Inline custom prompt editor inside AI Digest tab
  await view.press({ type: 'Button', text: '提示词' })
  await view.type({ type: 'Textarea', label: '提纯提示词' }, '只输出三条核心结论')
  await view.press({ type: 'Button', text: '保存' })
  assert.equal(savedPatches[savedPatches.length - 1]?.readerCustomPrompt, '只输出三条核心结论')

  // Return to list and open doc B -> doc A's distill tip MUST NOT leak to doc B!
  await view.press({ type: 'Button', text: '← 返回列表' })
  await view.press({ type: 'ListItem', label: '视频B' })
  assert.equal(view.find({ type: 'Text', text: /提纯完成.*321 字/ }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('library tab: shows loading state before library.list resolves instead of flashing empty state, and decouples list from slow status.get', async () => {
  // 1. Before library.list resolves (initial mount of panel component before setup fetches):
  //    MUST show loading indicator + skeleton and MUST NOT flash "暂无匹配存档"
  const initialHost = mockHost({})
  const loadingView = await mount(panel.default, { host: initialHost, locale: 'zh-CN', persisted: { plugin: { tab: 'library' } } })
  assert.ok(loadingView.find({ type: 'Spinner', label: /加载文本库/ }))
  assert.ok(loadingView.find({ type: 'Skeleton' }))
  assert.equal(loadingView.find({ type: 'EmptyState', label: '暂无匹配存档' }), null)
  assert.deepEqual(loadingView.errors, [])
  assert.deepEqual(loadingView.warnings, [])
  await loadingView.unmount()

  // 2. When library.list resolves faster than status.get, items render cleanly without errors
  let listResolvedAt = 0
  let statusResolvedAt = 0
  const host = mockHost({
    requests: {
      'status.get': async () => {
        await new Promise((r) => setTimeout(r, 40))
        statusResolvedAt = Date.now()
        return {
          hasBiliCookie: false,
          biliUname: '',
          biliMid: '',
          ffmpegReady: true,
          ytDlpReady: true,
          asrLocalReady: true,
          asrCloudReady: false,
          textlibRoot: '/tmp/tl',
          itemCount: 1,
          bridgeFallbackUrl: '',
          settings: {
            uiLanguage: 'zh',
            readMode: 'auto',
            workerThresholdChars: 5000,
            douyinMatchBilibili: true,
            fetchComments: false,
            fetchDanmaku: false,
            asrMode: 'auto',
            asrApiBase: 'https://api.siliconflow.cn/v1',
            asrModel: 'FunAudioLLM/SenseVoiceSmall',
            hasAsrApiKey: false
          }
        }
      },
      'library.list': async () => {
        listResolvedAt = Date.now()
        return {
          items: [
            {
              id: 'fast-1',
              title: '秒出列表测试',
              author: 'UP',
              sourceType: 'bilibili',
              sourceUrl: 'https://www.bilibili.com/video/BV1fast',
              route: 'subtitle',
              wordCount: 800,
              ingestedAt: '2026-12-25T00:00:00Z',
              path: 'fast-1.md',
              hasDigest: false
            }
          ]
        }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'zh-CN', persisted: { plugin: { tab: 'library' } } })
  assert.ok(listResolvedAt > 0 && statusResolvedAt >= listResolvedAt)
  assert.equal(view.find({ type: 'Spinner', label: /加载文本库/ }), null)
  assert.ok(view.find({ type: 'ListItem', label: '秒出列表测试' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()

  // 3. When library.list resolves with 0 items, empty state is shown (and loading indicator disappears)
  const emptyHost = mockHost({
    requests: {
      'status.get': () => ({
        hasBiliCookie: false,
        biliUname: '',
        biliMid: '',
        ffmpegReady: true,
        ytDlpReady: true,
        asrLocalReady: true,
        asrCloudReady: false,
        textlibRoot: '/tmp/tl',
        itemCount: 0,
        bridgeFallbackUrl: '',
        settings: {
          uiLanguage: 'zh',
          readMode: 'auto',
          workerThresholdChars: 5000,
          douyinMatchBilibili: true,
          fetchComments: false,
          fetchDanmaku: false,
          asrMode: 'auto',
          asrApiBase: 'https://api.siliconflow.cn/v1',
          asrModel: 'FunAudioLLM/SenseVoiceSmall',
          hasAsrApiKey: false
        }
      }),
      'library.list': () => ({ items: [] })
    }
  })
  const emptyView = await mount(panel, { host: emptyHost, locale: 'zh-CN', persisted: { plugin: { tab: 'library' } } })
  assert.equal(emptyView.find({ type: 'Spinner', label: /加载文本库/ }), null)
  assert.ok(emptyView.find({ type: 'EmptyState', label: '暂无匹配存档' }))
  assert.deepEqual(emptyView.errors, [])
  assert.deepEqual(emptyView.warnings, [])
  await emptyView.unmount()
})

test('settings tab: readMode toggles threshold input and direct-read risk warning, and reader off shows worker fallback hint', async () => {
  const settingsState: any = {
    uiLanguage: 'zh',
    readMode: 'auto',
    workerThresholdChars: 5000,
    douyinMatchBilibili: true,
    fetchComments: false,
    fetchDanmaku: false,
    asrMode: 'auto',
    asrApiBase: 'https://api.siliconflow.cn/v1',
    asrModel: 'FunAudioLLM/SenseVoiceSmall',
    hasAsrApiKey: false,
    readerMode: 'off',
    readerModel: ''
  }
  const host = mockHost({
    requests: {
      'status.get': () => ({
        hasBiliCookie: false,
        biliUname: '',
        biliMid: '',
        ffmpegReady: true,
        ytDlpReady: true,
        asrLocalReady: true,
        asrCloudReady: false,
        textlibRoot: '/tmp/tl',
        itemCount: 0,
        bridgeFallbackUrl: '',
        settings: { ...settingsState }
      }),
      'library.list': () => ({ items: [] }),
      'settings.update': (patch: any) => {
        Object.assign(settingsState, patch)
        return { ok: true, settings: { ...settingsState } }
      }
    }
  })

  const view = await mount(panel, { host, persisted: { plugin: { tab: 'auth' } } })
  // auto mode: threshold visible, no direct warning, reader off hint visible
  assert.ok(view.find({ type: 'Input', label: '自动分流阈值（字）' }))
  assert.equal(view.find({ type: 'Callout', text: /高权限主 Bot 直读提醒/ }), null)
  assert.ok(view.find({ type: 'Text', text: /指引你的 Bot 派只读后台 Worker/ }))

  // direct mode: threshold hidden, warning Callout visible
  await view.select({ type: 'Select', label: '提纯策略' }, 'direct')
  assert.equal(view.find({ type: 'Input', label: '自动分流阈值（字）' }), null)
  assert.ok(view.find({ type: 'Callout', text: /高权限主 Bot 直读提醒/ }))

  // worker mode: threshold hidden, warning Callout hidden
  await view.select({ type: 'Select', label: '提纯策略' }, 'worker')
  assert.equal(view.find({ type: 'Input', label: '自动分流阈值（字）' }), null)
  assert.equal(view.find({ type: 'Callout', text: /高权限主 Bot 直读提醒/ }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})
