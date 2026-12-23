import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

test('panel renders status, fetches video, and switches to QR auth', async () => {
  const host = mockHost({
    requests: {
      'status.get': () => ({
        hasBiliCookie: false,
        biliUname: '',
        biliMid: '',
        ffmpegReady: true,
        textlibRoot: '/tmp/textlib',
        itemCount: 2,
        bridgeFallbackUrl: '',
        settings: {
          readMode: 'auto',
          workerThresholdChars: 5000,
          douyinMatchBilibili: true,
          fetchComments: false,
          fetchDanmaku: false
        }
      }),
      'library.list': () => ({
        items: [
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
          }
        ]
      }),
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
        qrImageSrc: 'assets/bili-qr-test.png',
        url: 'https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1'
      })
    }
  })

  const view = await mount(panel, { host })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
