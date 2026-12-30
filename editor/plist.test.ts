import { assert, test } from 'orca/testing'
import { addChild, parsePlist, plistTypes, removeChild, renameKey, updateValue } from './plist'

const wrap = (body: string) => `<plist version="1.0">${body}</plist>`
const doctype = '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'

const sample = [
  '\ufeff<?xml version="1.0" encoding="UTF-8"?>',
  doctype,
  '<!-- top & <fake/> -->',
  '<plist version="1.0">',
  '<dict>',
  '  <key>all</key>',
  '  <array>',
  '    <dict/><array/>',
  '    <string>&lt;&gt;&amp;&quot;&apos;&#65;&#x1f600;<![CDATA[&<not-a-tag>]]></string>',
  '    <integer>18446744073709551615</integer>',
  '    <real>+1.250e-12</real>',
  '    <true/><false></false>',
  '    <date>2024-02-29T23:59:59Z</date>',
  '    <data>AQID',
  '      BA==</data>',
  '  </array>',
  '  <key/><string/>',
  '</dict>',
  '</plist>',
  '<!-- after -->',
  '',
].join('\r\n')

test('在 XML 中间插入字典或数组同级项，保留相邻注释、换行和顺序', () => {
  const before = wrap(['<dict>', '  <key>a</key>', '  <string/>', '  <!-- for b -->', '  <key>b</key>', '  <true/>', '</dict>'].join('\r\n'))
  const after = addChild(before, parsePlist(before), 'integer', 'new', 1)
  assert.equal(after, before.replace('  <!-- for b -->', '  <key>new</key>\r\n  <integer>0</integer>\r\n  <!-- for b -->'))
  assert.deepEqual(parsePlist(after).children.map(child => child.key), ['a', 'new', 'b'])
  const compact = wrap('<array><integer>1</integer> <integer>2</integer></array>')
  const inserted = addChild(compact, parsePlist(compact), 'string', undefined, 1)
  assert.equal(inserted, wrap('<array><integer>1</integer> <string/> <integer>2</integer></array>'))
  const commented = wrap('<array><integer>1</integer><!-- for 2 --><integer>2</integer></array>')
  assert.equal(addChild(commented, parsePlist(commented), 'string', undefined, 1),
    wrap('<array><integer>1</integer><string/><!-- for 2 --><integer>2</integer></array>'))
  const multilineComment = wrap('<array><true/><!-- for\nnext --><false/></array>')
  assert.equal(addChild(multilineComment, parsePlist(multilineComment), 'string', undefined, 1),
    wrap('<array><true/><string/><!-- for\nnext --><false/></array>'))
})

test('读取标准 Apple XML plist 的各类型、顺序、实体、CDATA 和大整数', () => {
  const root = parsePlist(sample)
  assert.equal(root.type, 'dict')
  assert.equal(root.value, '')
  assert.deepEqual(root.children.map(node => node.key), ['all', ''])
  assert.deepEqual(root.children[0].children.map(node => [node.type, node.value]), [
    ['dict', ''], ['array', ''], ['string', `<>&"'A😀&<not-a-tag>`],
    ['integer', '18446744073709551615'], ['real', '+1.250e-12'],
    ['boolean', 'true'], ['boolean', 'false'], ['date', '2024-02-29T23:59:59Z'],
    ['data', 'AQID\n      BA=='],
  ])
  assert.deepEqual(root.children[1], { type: 'string', value: '', children: [], key: '' })
  assert.equal(parsePlist(`<plist><integer>-0x8000000000000000</integer></plist>`).value, '-0x8000000000000000')
  assert.equal(parsePlist(wrap('<real>+infinity</real>')).value, '+infinity')
  assert.equal(parsePlist(wrap('<string>A\r\nB\rC&#13;D</string>')).value, 'A\nB\nC\rD')
  const legacy = doctype.replace('-//Apple//', '-//Apple Computer//').replace('http://', 'https://')
  assert.equal(parsePlist(`${legacy}\n<plist><array/></plist>`).type, 'array')
})

test('修改整数只替换目标文本，其他行和换行符逐字保留', () => {
  const node = parsePlist(sample).children[0].children[3]
  assert.equal(updateValue(sample, node, node.value), sample)
  const next = updateValue(sample, node, '-9223372036854775808')
  assert.equal(next, sample.replace('18446744073709551615', '-9223372036854775808'))
  assert.equal(parsePlist(next).children[0].children[3].value, '-9223372036854775808')
})

test('更新含注释及 CDATA 的字符串保留原标记，并正确处理 ]]> 和 CRLF', () => {
  const source = ['<plist>', '<string><![CDATA[old]]><!--留着-->tail<![CDATA[others]]></string>', '</plist>'].join('\r\n')
  const node = parsePlist(source)
  assert.equal(node.value, 'oldtailothers')
  const value = 'A & < ]]>\nB\rC'
  const next = updateValue(source, node, value)
  assert.equal(next, ['<plist>', '<string><![CDATA[A & < ]]]]><![CDATA[>', 'B]]>&#13;<![CDATA[C]]><!--留着--><![CDATA[]]></string>', '</plist>'].join('\r\n'))
  assert.equal(parsePlist(next).value, value)
})

test('字符串自闭合标签和两种布尔写法均支持原位编辑', () => {
  const source = wrap('<array><string /><true /><false ></false ></array>')
  let next = updateValue(source, parsePlist(source).children[0], '<tag>&\r😃')
  assert.equal(next, wrap('<array><string >&lt;tag&gt;&amp;&#13;😃</string><true /><false ></false ></array>'))
  next = updateValue(next, parsePlist(next).children[1], 'false')
  next = updateValue(next, parsePlist(next).children[2], 'true')
  assert.equal(next, wrap('<array><string >&lt;tag&gt;&amp;&#13;😃</string><false /><true ></true ></array>'))
  assert.deepEqual(parsePlist(next).children.map(node => node.value), ['<tag>&\r😃', 'false', 'true'])
})

test('重命名键只改键的原范围，不能覆盖其他键或在数组上使用', () => {
  const source = wrap('<dict><key><![CDATA[a]]></key><!-- between --><true/><key>b</key><array><string/></array></dict>')
  const root = parsePlist(source)
  assert.equal(renameKey(source, root, root.children[0], 'a'), source)
  const next = renameKey(source, root, root.children[0], 'one<&>')
  assert.equal(next, source.replace('<![CDATA[a]]>', '<![CDATA[one<&>]]>'))
  assert.deepEqual(parsePlist(next).children.map(child => child.key), ['one<&>', 'b'])
  assert.throws(() => renameKey(source, root, root.children[0], 'b'), /已包含键/)
  assert.throws(() => renameKey(source, root.children[1], root.children[1].children[0], 'x'), /只有字典/)
  const empty = wrap('<dict><key/><false/></dict>')
  const dict = parsePlist(empty)
  assert.equal(renameKey(empty, dict, dict.children[0], '<&'), wrap('<dict><key>&lt;&amp;</key><false/></dict>'))
})

test('按 CRLF 及兄弟节点缩进追加字典键，不改周围注释或布局', () => {
  const source = [
    '<plist>', '  <dict>', '    <key>新键</key>', '    <string>x</string>',
    '    <!-- end -->', '  </dict>', '</plist>',
  ].join('\r\n')
  const root = parsePlist(source)
  const next = addChild(source, root, 'boolean')
  assert.equal(next, source.replace('  </dict>', '    <key>新键 2</key>\r\n    <false/>\r\n  </dict>'))
  assert.equal(parsePlist(next).children[1].key, '新键 2')
  assert.throws(() => addChild(source, root, 'integer', '新键'), /已包含键/)
})

test('展开空容器以及追加任何默认类型，都能重新解析，紧凑布局保持不变', () => {
  let source = wrap('<array />')
  for (const type of plistTypes) source = addChild(source, parsePlist(source), type)
  assert.equal(source, wrap('<array ><dict/><array/><string/><integer>0</integer><real>0</real><false/><date>2001-01-01T00:00:00Z</date><data/></array>'))
  const root = parsePlist(source)
  assert.deepEqual(root.children.map(node => node.type), [...plistTypes])
  assert.throws(() => addChild(source, root, 'string', 'x'), /数组.*不能有键/)
  assert.throws(() => addChild(source, root.children[2], 'string'), /只有字典和数组/)

  const block = '<plist>\n<array>\n\t<dict/>\n</array>\n</plist>'
  assert.equal(addChild(block, parsePlist(block).children[0], 'string', 'a<&'),
    '<plist>\n<array>\n\t<dict>\n\t\t<key>a&lt;&amp;</key>\n\t\t<string/>\n\t</dict>\n</array>\n</plist>')
  const compact = wrap('<dict><key>first</key><true/></dict>')
  assert.equal(addChild(compact, parsePlist(compact), 'integer', ''),
    wrap('<dict><key>first</key><true/><key></key><integer>0</integer></dict>'))
})

test('删除字典键和值，保留中间、旁边和其余节点的注释及内容', () => {
  const source = [
    '<plist>', '<dict>', '\t<!-- before -->', '\t<key>remove</key>', '\t<!-- between -->',
    '\t<array>', '\t\t<string>delete too</string>', '\t</array>', '\t<!-- after -->',
    '\t<key>keep</key><true/>', '</dict>', '</plist>',
  ].join('\n')
  const root = parsePlist(source)
  const next = removeChild(source, root, root.children[0])
  assert.equal(next, '<plist>\n<dict>\n\t<!-- before -->\n\t<!-- between -->\n\t<!-- after -->\n\t<key>keep</key><true/>\n</dict>\n</plist>')
  const compact = wrap('<array><true/><!-- next --><false/></array>')
  const array = parsePlist(compact)
  assert.equal(removeChild(compact, array, array.children[0]), wrap('<array><!-- next --><false/></array>'))
  const crlf = '<plist>\r\n<dict>\r\n  <key>x</key>\r\n  <true/>\r\n</dict>\r\n</plist>'
  const dict = parsePlist(crlf)
  assert.equal(removeChild(crlf, dict, dict.children[0]), '<plist>\r\n<dict>\r\n</dict>\r\n</plist>')
})

test('拒绝无效编辑值、非法字符和过期或非直接子节点的范围', () => {
  for (const [xml, values, error] of [
    ['<integer>0</integer>', ['1.5', '123 ', '18446744073709551616', '-9223372036854775809'], /整数/],
    ['<real>0</real>', ['1e', '0xff', '+NaN'], /实数/],
    ['<date>2024-02-29T00:00:00Z</date>', ['2023-02-29T00:00:00Z', '2024-04-31T00:00:00Z', '2024-01-01T24:00:00Z', '2024-01-01T00:00:00+00:00'], /日期/],
    ['<data/>', ['A', 'TQ===', 'TQ=-', 'A===', 'A\u00a0QID'], /Base64/],
    ['<true/>', ['True', '1', ''], /布尔值/],
    ['<string/>', ['\u0000', '\ud800', '\uffff'], /XML 1\.0 不允许/],
  ] as const) {
    const source = wrap(xml)
    const node = parsePlist(source)
    for (const value of values) assert.throws(() => updateValue(source, node, value), error)
  }
  const source = wrap('<array><dict><key>x</key><string/></dict></array>')
  const root = parsePlist(source)
  const dict = root.children[0]
  assert.throws(() => updateValue(`\n${source}`, dict.children[0], 'x'), /不属于当前/)
  assert.throws(() => updateValue(source, root, 'x'), /子节点/)
  assert.throws(() => removeChild(source, root, dict.children[0]), /直接子节点/)
  assert.throws(() => addChild(source, dict, 'string', '\u000b'), /XML 1\.0 不允许/)
  assert.throws(() => renameKey(source, dict, dict.children[0], '\u000b'), /XML 1\.0 不允许/)
})

test('拒绝重复键、非 plist 格式、不安全的声明及损坏的 XML', () => {
  for (const [source, error] of [
    ['bplist00\u0000\u0000', /二进制/],
    ['{key = value;}', /plist/],
    ['<?xml version="1.1"?><plist><dict/></plist>', /XML 1\.0/],
    ['<?xml version="1.0" encoding="UTF-16"?><plist><dict/></plist>', /UTF-8/],
    ['<!DOCTYPE plist SYSTEM "https://example.test/remote.dtd"><plist><dict/></plist>', /DOCTYPE/],
    [`${doctype.slice(0, -1)} [<!ENTITY bad SYSTEM "file:///private/file">]><plist><string>&bad;</string></plist>`, /自定义/],
    [wrap('<string>&custom;</string>'), /实体/],
    [wrap('<string>&;</string>'), /实体/],
    [wrap('<string>&#xD800;</string>'), /XML 1\.0 不允许/],
    [wrap('<string>&#x110000;</string>'), /超出有效范围/],
    [wrap('<string>x]]>y</string>'), /普通 XML 文本/],
    [wrap('<string><![CDATA[x</string>'), /CDATA/],
    [wrap('<string>\udfff</string>'), /XML 1\.0 不允许/],
    [wrap('<dict><key>a</key><true/><key>&#97;</key><false/></dict>'), /重复键/],
    [wrap('<dict><key>a</key></dict>'), /结束标签/],
    [wrap('<dict><true/></dict>'), /需要一个 <key>/],
    [wrap('<array><!-- x--y --></array>'), /注释/],
    [wrap('<string></integer>'), /以 <\/string> 结束/],
    [wrap('<array/><array/>'), /以 <\/plist> 结束/],
    [wrap('<unsupported/>'), /不支持/],
    [wrap('<integer/>'), /整数/],
    [wrap('<false>yes</false>'), /必须是空标签/],
    [wrap('<string/><!DOCTYPE plist>'), /DTD/],
    [`${wrap('<dict/>')}<dict/>`, /后只能包含/],
  ] as const) {
    assert.throws(() => parsePlist(source), error)
  }
})

test('过深的输入及会突破同一限制的插入均被拒绝', () => {
  const source = wrap('<array>'.repeat(255) + '<array/>' + '</array>'.repeat(255))
  let node = parsePlist(source)
  while (node.children.length) node = node.children[0]
  assert.throws(() => addChild(source, node, 'string'), /层级过深/)
  assert.throws(() => parsePlist(wrap('<array>'.repeat(256) + '<array/>' + '</array>'.repeat(256))), /层级过深/)
})
