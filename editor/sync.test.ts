import { assert, mockEditorHost, test } from 'orca/testing'
import { openDocument, stage } from './sync'
import { parsePlist, updateValue } from './plist'

const plist = (value: string) => `<plist version="1.0"><string>${value}</string></plist>`

test('opening does not edit; applying stages only the updated XML', async () => {
  const host = mockEditorHost({ text: plist('initial') })
  try {
    const { api, document } = await openDocument()
    assert.equal(host.edits.length, 0)
    const source = document.content.kind === 'text' ? document.content.text : ''
    await stage(api, document, { kind: 'text', text: updateValue(source, parsePlist(source), 'changed & ready') })
    assert.equal(host.text, plist('changed &amp; ready'))
  } finally {
    host.dispose()
  }
})

test('rejected edit cannot overwrite a newer document or poison later saves', async () => {
  const host = mockEditorHost({ text: plist('initial') })
  try {
    const { api, document } = await openDocument()
    host.conflictNext(plist('outside'))
    await assert.rejects(stage(api, document, { kind: 'text', text: plist('mine') }), /文档版本已变化/)
    assert.equal(host.text, plist('outside'))
    await host.flush()
    const current = await api.get()
    assert.ok(current.version > document.version)
    await stage(api, current, { kind: 'text', text: plist('new edit') })
    assert.equal(host.text, plist('new edit'))
  } finally {
    host.dispose()
  }
})

test('readonly documents are never staged for editing', async () => {
  const host = mockEditorHost({ text: plist('initial') }, { readOnly: true })
  try {
    const { api, document } = await openDocument()
    await assert.rejects(stage(api, document, { kind: 'text', text: plist('ignored') }), /只读/)
    assert.equal(host.edits.length, 0)
    assert.equal(host.text, plist('initial'))
  } finally {
    host.dispose()
  }
})
