import { assert, mockEditorHost, test } from 'orca/testing'
import { isBinary, parseBinary, writeBinary } from './binary'
import { readPlist } from './document'
import type { PlistNode } from './plist'
import { openDocument, stage } from './sync'

// examples/sample.plist converted by Apple plutil -convert binary1.
const fixture = '62706c6973743030d80102030405060708090a0b0c0f121314575061796c6f61645a5265747279436f756e74555363616c65594c616e677561676573574f7074696f6e7357456e61626c6564574170704e616d655b52656c6561736544617465430001021003233ff4000000000000a20d0e52656e577a682d48616e73d11011555468656d655653797374656d095a53616d706c65204170703341c782f8400000000819212c323c444c546064666f72757d80868d8e9900000000000001010000000000000015000000000000000000000000000000a2'
const appleBinary = () => Uint8Array.from(fixture.match(/../g)!, (hex) => Number.parseInt(hex, 16)).buffer
const node = (type: PlistNode['type'], value: string): PlistNode => ({ type, value, children: [] })

function bytes(content: ReturnType<ReturnType<typeof readPlist>['value']>) {
  if (content.kind !== 'bytes') throw new Error('expected bytes')
  return content.bytes
}

test('reads a plist written by Apple, and writes all eight types back as binary', () => {
  const root = parseBinary(appleBinary())
  const byKey = Object.fromEntries(root.children.map(child => [child.key, child]))
  assert.equal(byKey.Payload.value, 'AAEC')
  assert.equal(byKey.RetryCount.value, '3')
  assert.equal(byKey.Scale.value, '1.25')
  assert.equal(byKey.Languages.children[1].value, 'zh-Hans')
  assert.equal(byKey.Options.children[0].key, 'Theme')
  assert.equal(byKey.Enabled.value, 'true')
  assert.equal(byKey.AppName.value, 'Sample App')
  assert.equal(byKey.ReleaseDate.value, '2026-01-01T00:00:00Z')
  assert.deepEqual(parseBinary(writeBinary(root)), root)
})

test('keeps wide integers, non-ASCII, negative zero, and extended lengths', () => {
  const values = [node('string', '\ufeff中文🐈'.repeat(300)), node('integer', '-9223372036854775808'),
    node('integer', '18446744073709551615'), node('real', '-0'), node('real', 'NaN'),
    node('real', 'Infinity'), node('data', 'AAEC'.repeat(9_000)), node('date', '2001-01-01T00:00:00.125Z')]
  const root: PlistNode = { ...node('array', ''), children: [...values, ...Array.from({ length: 260 }, () => node('boolean', 'false'))] }
  assert.deepEqual(parseBinary(writeBinary(root)), root)
})

test('rejects an invalid offset table, circular reference, and unsupported UID', () => {
  const badTable = appleBinary().slice(0, -1)
  assert.throws(() => parseBinary(badTable), /二进制 plist/)
  const cycle = writeBinary({ ...node('array', ''), children: [node('string', 'value')] })
  new Uint8Array(cycle)[9] = 0
  assert.throws(() => parseBinary(cycle), /循环/)
  const uid = writeBinary(node('integer', '12'))
  new Uint8Array(uid)[8] = 0x80
  assert.throws(() => parseBinary(uid), /UID/)
})

test('editing one shared reference does not change other values; renamed dates keep precise binary bytes', () => {
  const shared = writeBinary({ ...node('array', ''), children: [node('integer', '1'), node('integer', '2')] })
  new Uint8Array(shared)[10] = 1
  const array = readPlist({ kind: 'bytes', bytes: shared })
  const edited = array.value(array.root.children[0], [0], '3')
  assert.deepEqual(parseBinary(bytes(edited)).children.map(child => child.value), ['3', '1'])
  const dated = writeBinary({ ...node('dict', ''), children: [{ ...node('date', '2001-01-01T00:00:00.125001Z'), key: 'date' }] })
  const document = readPlist({ kind: 'bytes', bytes: dated })
  const renamed = bytes(document.rename(document.root, document.root.children[0], [0], 'time'))
  const dateBits = (buffer: ArrayBuffer) => {
    const data = new Uint8Array(buffer)
    const offset = data.indexOf(0x33, 8)
    return data.slice(offset, offset + 9)
  }
  assert.deepEqual(dateBits(renamed), dateBits(dated))
  assert.equal(parseBinary(renamed).children[0].key, 'time')
})

test('a small edit preserves shared large binary values without expanding the file', () => {
  const large = 'AAEC'.repeat(350_000)
  const buffer = writeBinary({ ...node('array', ''), children: [node('data', large), node('integer', '3'), node('integer', '4')] })
  new Uint8Array(buffer)[10] = 1 // Both first and second array positions refer to the large data.
  const doc = readPlist({ kind: 'bytes', bytes: buffer })
  const edited = bytes(doc.value(doc.root.children[2], [2], '77'))
  assert.ok(edited.byteLength <= buffer.byteLength)
  const children = parseBinary(edited).children
  assert.equal(children[0].value, large)
  assert.equal(children[1].value, large)
  assert.equal(children[2].value, '77')
})

test('inserts a sibling immediately after the selected row in a binary plist', () => {
  const root = { ...node('array', ''), children: [node('integer', '1'), node('integer', '2')] }
  const document = readPlist({ kind: 'bytes', bytes: writeBinary(root) })
  const updated = bytes(document.add(document.root, [], 'string', undefined, 1))
  assert.ok(isBinary(updated))
  assert.deepEqual(parseBinary(updated).children.map(child => [child.type, child.value]), [['integer', '1'], ['string', ''], ['integer', '2']])
})

test('reuses equal dictionary keys and renames only the selected entry', () => {
  const key = 'shared-field-'.repeat(10_000)
  const dict = (value: string): PlistNode => ({ ...node('dict', ''), children: [{ ...node('integer', value), key }] })
  const initial = writeBinary({ ...node('array', ''), children: [dict('1'), dict('2'), dict('3')] })
  assert.ok(initial.byteLength < key.length * 1.1)
  const doc = readPlist({ kind: 'bytes', bytes: initial })
  const parent = doc.root.children[1]
  const after = bytes(doc.rename(parent, parent.children[0], [1, 0], 'different'))
  assert.deepEqual(parseBinary(after).children.map(item => item.children[0].key), [key, 'different', key])
  assert.ok(after.byteLength < key.length * 1.1)
})

test('the Orca bytes editor preserves XML BOM, CRLF and sibling text, and stages binary edits as binary', async () => {
  const text = '\ufeff<plist>\r\n<!-- Keep -->\r\n<integer>3</integer>\r\n</plist>\r\n'
  const xml = readPlist({ kind: 'bytes', bytes: new TextEncoder().encode(text).buffer })
  const updated = bytes(xml.value(xml.root, [], '7'))
  assert.equal(new TextDecoder('utf-8', { ignoreBOM: true }).decode(updated), text.replace('>3<', '>7<'))
  const host = mockEditorHost({ bytes: appleBinary() }, { fileType: 'plist' })
  try {
    const { api, document } = await openDocument()
    const binary = readPlist(document.content)
    const index = binary.root.children.findIndex(child => child.key === 'RetryCount')
    await stage(api, document, binary.value(binary.root.children[index], [index], '99'))
    const changed = bytes((await api.get()).content)
    assert.equal(isBinary(changed), true)
    assert.equal(parseBinary(changed).children[index].value, '99')
  } finally {
    host.dispose()
  }
})
