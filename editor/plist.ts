export const plistTypes = ['dict', 'array', 'string', 'integer', 'real', 'boolean', 'date', 'data'] as const
export type PlistType = (typeof plistTypes)[number]

export type PlistNode = {
  type: PlistType
  value: string
  children: PlistNode[]
  key?: string
}

type Tag = { name: string; start: number; end: number; empty: boolean; closing: boolean }
type TextSpan = { start: number; end: number; cdata?: true }
type Element = { tag: Tag; end: number; closeStart: number; text: TextSpan[] }
type Location = Element & { source: string; parent?: PlistNode; key?: Element }

const locations = new WeakMap<PlistNode, Location>()
const maxDepth = 256
const invalidXmlChar = /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u
const xmlSpaceOnly = /^[ \t\r\n]*$/
const indentOnly = /^[ \t]*$/
const xmlDeclaration = /<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(['"])1\.0\1(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(['"])[Uu][Tt][Ff]-8\2)?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(['"])(?:yes|no)\3)?[ \t\r\n]*\?>/y
const appleDoctype = /<!DOCTYPE[ \t\r\n]+plist[ \t\r\n]+PUBLIC[ \t\r\n]+(['"])-\/\/Apple(?: Computer)?\/\/DTD PLIST 1\.0\/\/EN\1[ \t\r\n]+(['"])https?:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd\2[ \t\r\n]*>/y
const plistVersion = /[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(['"])1\.0\1/y
const tagStart = /<(\/?)([A-Za-z]+)(?=[ \t\r\n/>])/y
const tagEnd = /[ \t\r\n]*(\/?)>/y
const xmlSpace = /[ \t\r\n]+/y

function validateXmlChars(value: string): void {
  if (invalidXmlChar.test(value)) throw new Error('包含 XML 1.0 不允许的字符。')
}

function decodeText(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').replace(/&([^&;<> \t\r\n]+);|&/g, (_entity, name: string | undefined) => {
    switch (name) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'apos': return "'"
      case 'quot': return '"'
    }
    if (name && (/^#[0-9]+$/.test(name) || /^#x[0-9a-fA-F]+$/.test(name))) {
      const hex = name[1] === 'x'
      const codePoint = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10)
      if (codePoint > 0x10ffff) throw new Error('XML 数字字符引用超出有效范围。')
      const char = String.fromCodePoint(codePoint)
      validateXmlChars(char)
      return char
    }
    throw new Error('XML 包含未转义的 & 或不支持的实体引用。')
  })
}

export function validateValue(type: PlistType, value: string): void {
  validateXmlChars(value)
  switch (type) {
    case 'integer': {
      const parts = /^[ \t\r\n]*([+-]?)(?:(0[xX])([0-9a-fA-F]+)|([0-9]+))$/.exec(value)
      if (!parts) throw new Error('整数必须是十进制或 0x 开头的十六进制整数。')
      const digits = (parts[3] ?? parts[4]).replace(/^0+/, '') || '0'
      if (digits.length <= (parts[2] ? 16 : 20)) {
        const magnitude = BigInt((parts[2] ? '0x' : '') + digits)
        const max = parts[1] === '-' ? 0x8000_0000_0000_0000n : 0xffff_ffff_ffff_ffffn
        if (magnitude <= max) return
      }
      throw new Error('整数超出 Apple plist 支持的 64 位范围。')
    }
    case 'real':
      if (!/^(?:[ \t\r\n]*[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?|nan|[+-]?inf(?:inity)?)$/i.test(value)) {
        throw new Error('实数必须是有效的数字，例如 1.5 或 -2e3。')
      }
      return
    case 'boolean':
      if (value !== 'true' && value !== 'false') throw new Error('布尔值必须是 true 或 false。')
      return
    case 'date': {
      const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/.exec(value)
      if (match) {
        const [year, month, day, hour, minute, second] = match.slice(1).map(Number)
        const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
        const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
        if (month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1] && hour < 24 && minute < 60 && second < 60) return
      }
      throw new Error('日期必须是有效的 UTC 时间，格式为 YYYY-MM-DDTHH:mm:ssZ。')
    }
    case 'data': {
      const base64 = value.replace(/[ \t\r\n]/g, '')
      if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
        throw new Error('数据必须是有效的 Base64，末尾须按需使用 = 补齐。')
      }
      return
    }
  }
}

class Parser {
  private pos = 0
  private readonly source: string

  constructor(source: string) {
    this.source = source
  }

  private match(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.pos
    const result = pattern.exec(this.source)
    if (result) this.pos = pattern.lastIndex
    return result
  }

  private fail(message: string): never {
    const line = this.source.slice(0, this.pos).split(/\r\n|[\r\n]/).length
    throw new Error(`第 ${line} 行：${message}`)
  }

  private comment(): boolean {
    if (!this.source.startsWith('<!--', this.pos)) return false
    const end = this.source.indexOf('-->', this.pos + 4)
    if (end < 0 || /--|-$/.test(this.source.slice(this.pos + 4, end))) this.fail('XML 注释未闭合或包含非法的连字符。')
    this.pos = end + 3
    return true
  }

  private misc(): void {
    do { this.match(xmlSpace) } while (this.comment())
  }

  private readTag(): Tag {
    const start = this.pos
    const head = this.match(tagStart)
    if (!head) this.fail('此处需要 plist 标签。不支持额外声明、DTD 或处理指令。')
    const closing = head[1] === '/'
    const name = head[2]
    if (name === 'plist' && !closing) this.match(plistVersion)
    const tail = this.match(tagEnd)
    if (!tail || (closing && tail[1])) this.fail(`标签 <${name}> 的属性或语法不受支持。`)
    return { name, start, end: this.pos, empty: tail[1] === '/', closing }
  }

  private closeTag(name: string): number {
    const tag = this.readTag()
    if (!tag.closing || tag.name !== name) this.fail(`应以 </${name}> 结束。`)
    return tag.start
  }

  private readText(tag: Tag): Element & { value: string } {
    const text: TextSpan[] = []
    const values: string[] = []
    if (!tag.empty) {
      while (!this.source.startsWith('</', this.pos)) {
        if (this.comment()) continue
        if (this.source.startsWith('<![CDATA[', this.pos)) {
          const start = this.pos + 9
          const end = this.source.indexOf(']]>', start)
          if (end < 0) this.fail('CDATA 未闭合。')
          text.push({ start, end, cdata: true })
          values.push(this.source.slice(start, end).replace(/\r\n?/g, '\n'))
          this.pos = end + 3
          continue
        }
        const end = this.source.indexOf('<', this.pos)
        if (end < 0) this.fail(`缺少结束标签 </${tag.name}>。`)
        if (end === this.pos) this.fail(`<${tag.name}> 只允许文本、注释和 CDATA。`)
        const raw = this.source.slice(this.pos, end)
        if (raw.includes(']]>')) this.fail('普通 XML 文本中不能直接写 ]]>。')
        text.push({ start: this.pos, end })
        values.push(decodeText(raw))
        this.pos = end
      }
    }
    const closeStart = tag.empty ? tag.end : this.closeTag(tag.name)
    return { tag, end: this.pos, closeStart, text, value: values.join('') }
  }

  private readNode(depth: number, parent?: PlistNode, key?: Element & { value: string }): PlistNode {
    if (depth >= maxDepth) this.fail('plist 的嵌套层级过深。')
    const tag = this.readTag()
    const type = tag.name === 'true' || tag.name === 'false' ? 'boolean' : tag.name
    if (tag.closing || !plistTypes.includes(type as PlistType) || tag.name === 'boolean') {
      this.fail(`不支持 ${tag.closing ? '结束标签' : '标签'} <${tag.name}> 作为 plist 值。`)
    }
    const node: PlistNode = { type: type as PlistType, value: '', children: [] }
    if (key) node.key = key.value
    let element: Element
    if (type === 'dict' || type === 'array') {
      let closeStart = tag.end
      if (!tag.empty) {
        const keys = new Set<string>()
        this.misc()
        while (!this.source.startsWith('</', this.pos)) {
          let childKey: (Element & { value: string }) | undefined
          if (type === 'dict') {
            const keyTag = this.readTag()
            if (keyTag.closing || keyTag.name !== 'key') this.fail('字典中的每个值前都需要一个 <key>。')
            childKey = this.readText(keyTag)
            if (keys.has(childKey.value)) this.fail(`字典包含重复键 ${JSON.stringify(childKey.value)}。`)
            keys.add(childKey.value)
            this.misc()
          }
          node.children.push(this.readNode(depth + 1, node, childKey))
          this.misc()
        }
        closeStart = this.closeTag(tag.name)
      }
      element = { tag, end: this.pos, closeStart, text: [] }
    } else {
      const text = this.readText(tag)
      element = text
      if (type === 'boolean' && text.closeStart !== tag.end) this.fail(`<${tag.name}> 必须是空标签。`)
      node.value = type === 'boolean' ? tag.name : text.value
      validateValue(node.type, node.value)
    }
    locations.set(node, { ...element, source: this.source, parent, key })
    return node
  }

  parse(): PlistNode {
    if (this.source.startsWith('\ufeff')) this.pos++
    if (this.source.startsWith('bplist', this.pos)) throw new Error('不支持二进制 plist，请提供 XML plist。')
    validateXmlChars(this.source)
    if (this.source.startsWith('<?xml', this.pos) && !this.match(xmlDeclaration)) {
      this.fail('仅支持 UTF-8 的 XML 1.0 声明。')
    }
    this.misc()
    if (this.source.startsWith('<!DOCTYPE', this.pos)) {
      if (!this.match(appleDoctype)) this.fail('仅支持标准 Apple plist DOCTYPE，不能包含自定义 DTD 或实体。')
      this.misc()
    }
    const tag = this.readTag()
    if (tag.name !== 'plist' || tag.empty || tag.closing) this.fail('请提供以 <plist> 为根元素的 XML plist。')
    this.misc()
    const root = this.readNode(0)
    this.misc()
    this.closeTag('plist')
    this.misc()
    if (this.pos !== this.source.length) this.fail('</plist> 后只能包含空白或注释。')
    return root
  }
}

// 编辑操作使用当前解析树中的原始节点。文本改变后应重新解析再继续编辑。
export function parsePlist(source: string): PlistNode {
  return new Parser(source).parse()
}

function locate(source: string, node: PlistNode): Location {
  const location = locations.get(node)
  if (!location || location.source !== source) throw new Error('节点不属于当前 plist 文本，请重新解析文档后再编辑。')
  return location
}

function locateChild(source: string, parent: PlistNode, node: PlistNode): Location {
  locate(source, parent)
  const location = locate(source, node)
  if (location.parent !== parent) throw new Error('此节点不是所选容器的直接子节点。')
  return location
}

function splice(source: string, start: number, end: number, replacement: string): string {
  return source.slice(0, start) + replacement + source.slice(end)
}

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;')
}

function lineStart(source: string, offset: number): number {
  if (offset === 0) return 0
  return Math.max(source.lastIndexOf('\n', offset - 1), source.lastIndexOf('\r', offset - 1)) + 1
}

function lineIndent(source: string, offset: number): string | undefined {
  const indent = source.slice(lineStart(source, offset), offset)
  return indentOnly.test(indent) ? indent : undefined
}

function lineEnding(source: string, start: number): string {
  if (start >= 2 && source.slice(start - 2, start) === '\r\n') return '\r\n'
  if (start > 0 && (source[start - 1] === '\n' || source[start - 1] === '\r')) return source[start - 1]
  return source.match(/\r\n|[\r\n]/)?.[0] ?? '\n'
}

function replaceText(source: string, element: Element, value: string): string {
  const { tag, text } = element
  const eol = lineEnding(source, lineStart(source, tag.start))
  const escaped = escapeText(value).replace(/\n/g, eol)
  if (tag.empty) return splice(source, tag.end - 2, tag.end, `>${escaped}</${tag.name}>`)
  if (!text.length) return splice(source, element.closeStart, element.closeStart, escaped)
  const first = text[0]
  // Literal CR must survive XML newline normalization, even inside CDATA.
  const replacement = first.cdata
    ? value.replace(/\]\]>|[\r\n]/g, chunk => chunk === '\r' ? ']]>&#13;<![CDATA[' : chunk === '\n' ? eol : ']]]]><![CDATA[>')
    : escaped
  // Keep the gaps between text spans, including comments and CDATA delimiters.
  let content = replacement
  let end = first.end
  for (const span of text.slice(1)) {
    content += source.slice(end, span.start)
    end = span.end
  }
  return splice(source, first.start, end, content)
}

export function updateValue(source: string, node: PlistNode, value: string): string {
  const location = locate(source, node)
  if (node.type === 'dict' || node.type === 'array') throw new Error('请编辑容器中的子节点。')
  if (value === node.value) return source
  // Numeric whitespace and Base64 line breaks don't need literal CR references.
  if (node.type !== 'string') value = value.replace(/\r\n?/g, '\n')
  validateValue(node.type, value)
  if (value === node.value) return source
  if (node.type === 'boolean') {
    const { tag, closeStart } = location
    if (!tag.empty) source = splice(source, closeStart + 2, closeStart + 2 + tag.name.length, value)
    return splice(source, tag.start + 1, tag.start + 1 + tag.name.length, value)
  }
  return replaceText(source, location, value)
}

function ensureUniqueKey(parent: PlistNode, key: string, except?: PlistNode): void {
  validateXmlChars(key)
  if (parent.children.some(child => child !== except && child.key === key)) {
    throw new Error(`字典已包含键 ${JSON.stringify(key)}。`)
  }
}

export function renameKey(source: string, parent: PlistNode, node: PlistNode, key: string): string {
  const location = locateChild(source, parent, node)
  if (!location.key) throw new Error('只有字典中的节点可以重命名键。')
  ensureUniqueKey(parent, key, node)
  return key === node.key ? source : replaceText(source, location.key, key)
}

export const defaultValues = {
  dict: '<dict/>', array: '<array/>', string: '<string/>', integer: '<integer>0</integer>',
  real: '<real>0</real>', boolean: '<false/>', date: '<date>2001-01-01T00:00:00Z</date>', data: '<data/>',
} satisfies Record<PlistType, string>

export function addChild(source: string, parent: PlistNode, type: PlistType, key?: string, index = parent.children.length): string {
  const { tag, closeStart, parent: ancestor } = locate(source, parent)
  if (tag.name !== 'dict' && tag.name !== 'array') throw new Error('只有字典和数组可以添加子节点。')
  if (!plistTypes.includes(type)) throw new Error('不支持此 plist 节点类型。')
  let depth = 1
  for (let node = ancestor; node; node = locate(source, node).parent) depth++
  if (depth >= maxDepth) throw new Error('plist 的嵌套层级过深。')
  if (tag.name === 'dict') {
    if (key === undefined) {
      const keys = new Set(parent.children.map(child => child.key))
      key = '新键'
      for (let i = 2; keys.has(key); i++) key = `新键 ${i}`
    }
    ensureUniqueKey(parent, key)
  } else if (key !== undefined) {
    throw new Error('数组中的节点不能有键。')
  }

  const closeLineStart = lineStart(source, closeStart)
  const tagIndent = lineIndent(source, tag.start)
  const closeIndent = tag.empty ? tagIndent : lineIndent(source, closeStart)
  const followingBreak = /[ \t]*[\r\n]/y
  followingBreak.lastIndex = tag.end
  const multiline = closeIndent !== undefined && (tag.empty ? followingBreak.test(source) : closeLineStart >= tag.end)
  const eol = lineEnding(source, tag.empty ? lineStart(source, tag.start) : closeLineStart)
  const neighbor = parent.children[index] ?? parent.children.at(-1)
  const sibling = neighbor && locate(source, neighbor)
  const siblingEntry = sibling?.key ?? sibling
  const ancestorIndent = ancestor && lineIndent(source, locate(source, ancestor).tag.start)
  const delta = tagIndent && ancestorIndent !== undefined && tagIndent.startsWith(ancestorIndent)
    ? tagIndent.slice(ancestorIndent.length)
    : ''
  const indent = (siblingEntry && lineIndent(source, siblingEntry.tag.start)) ??
    ((closeIndent ?? '') + (delta || /[\r\n]([ \t]+)<[A-Za-z]/.exec(source)?.[1] || '\t'))
  let separator = multiline ? eol + indent : ''
  if (key !== undefined && sibling?.key) {
    const gap = source.slice(sibling.key.end, sibling.tag.start)
    if (xmlSpaceOnly.test(gap)) separator = gap
  }
  const keyText = key === undefined ? '' : `<key>${escapeText(key).replace(/\n/g, eol)}</key>${separator}`
  const item = keyText + defaultValues[type]
  if (tag.empty) {
    const body = multiline ? `${eol}${indent}${item}${eol}${closeIndent}` : item
    return splice(source, tag.end - 2, tag.end, `>${body}</${tag.name}>`)
  }
  if (index < parent.children.length && siblingEntry) {
    const start = siblingEntry.tag.start
    const previous = parent.children[index - 1]
    const previousEnd = previous && locate(source, previous).end
    if (previousEnd !== undefined) {
      const gap = source.slice(previousEnd, start)
      if (xmlSpaceOnly.test(gap) && lineIndent(source, start) === undefined) {
        return splice(source, previousEnd, previousEnd, gap + item)
      }
      if (/^[ \t]*[\r\n]/.test(gap)) {
        return splice(source, previousEnd, previousEnd, eol + indent + item)
      }
      if (gap.includes('<!--')) {
        return splice(source, previousEnd, previousEnd, (/^[ \t]*/.exec(gap)?.[0] ?? '') + item)
      }
    }
    if (lineIndent(source, start) !== undefined) {
      const line = lineStart(source, start)
      return splice(source, line, line, indent + item + eol)
    }
    return splice(source, start, start, item)
  }
  if (multiline) return splice(source, closeLineStart, closeLineStart, `${indent}${item}${eol}`)
  return splice(source, closeStart, closeStart, item)
}

function deleteElement(source: string, start: number, end: number): string {
  const line = lineStart(source, start)
  const lineEnd = /[ \t]*(?:\r\n|[\r\n])/y
  lineEnd.lastIndex = end
  if (indentOnly.test(source.slice(line, start)) && lineEnd.test(source)) {
    return splice(source, line, lineEnd.lastIndex, '')
  }
  return splice(source, start, end, '')
}

export function removeChild(source: string, parent: PlistNode, node: PlistNode): string {
  const { tag, end, key } = locateChild(source, parent, node)
  if (!key) return deleteElement(source, tag.start, end)
  if (xmlSpaceOnly.test(source.slice(key.end, tag.start))) return deleteElement(source, key.tag.start, end)
  return deleteElement(deleteElement(source, tag.start, end), key.tag.start, key.end)
}
