import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('worker answers status.get and library.list cleanly', async () => {
  const host = mockHost({})
  const worker = await mountWorker(main, { host })
  const st = await worker.request('status.get')
  assert.equal(typeof st.hasBiliCookie, 'boolean')
  assert.equal(typeof st.itemCount, 'number')

  const lib = await worker.request('library.list', { limit: 5 })
  assert.equal(Array.isArray(lib.items), true)
  if (lib.items.length > 0) {
    const shown = await worker.request('library.show', { ref: lib.items[0].id })
    assert.equal(shown.ok, true)
    assert.equal(typeof shown.content, 'string')
    assert.equal(shown.content.length > 0, true)
  }

  const bad = await worker.request('video.understand', { source: '' })
  assert.equal(bad.ok, false)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
