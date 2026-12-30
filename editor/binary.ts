import type { PlistNode } from './plist'

const header = Uint8Array.of(98, 112, 108, 105, 115, 116, 48, 48)
const epoch = Date.UTC(2001, 0, 1)
const maxNodes = 250_000
const maxDepth = 256
const maxBytes = 64 * 1024 * 1024
const originalNumber = new WeakMap<PlistNode, Uint8Array>()
const originalObject = new WeakMap<PlistNode, object>()

export function withBinaryKey(node: PlistNode, key: string): PlistNode {
  const copy = { ...node, key }
  const bytes = originalNumber.get(node)
  if (bytes) originalNumber.set(copy, bytes)
  const object = originalObject.get(node)
  if (object) originalObject.set(copy, object)
  return copy
}

function invalid(message: string): never {
  throw new Error(`二进制 plist：${message}`)
}

export function isBinary(bytes: ArrayBuffer): boolean {
  const input = new Uint8Array(bytes)
  return header.every((byte, index) => byte === input[index])
}

export function parseBinary(buffer: ArrayBuffer): PlistNode {
  if (!isBinary(buffer) || buffer.byteLength < 41) invalid('文件头或尾部不完整。')
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  const trailer = bytes.length - 32
  const offsetWidth = bytes[trailer + 6]
  const refWidth = bytes[trailer + 7]
  const uint = (at: number, width: number) => {
    let result = 0n
    for (let i = 0; i < width; i++) result = (result << 8n) | BigInt(bytes[at + i])
    return result
  }
  const bounded = (value: bigint, limit: number) => {
    if (value > BigInt(limit)) invalid('对象长度、数量或偏移超出范围。')
    return Number(value)
  }
  if (offsetWidth < 1 || offsetWidth > 8 || refWidth < 1 || refWidth > 8) invalid('无效的引用或偏移宽度。')
  const count = bounded(uint(trailer + 8, 8), maxNodes)
  if (!count) invalid('没有根对象。')
  const rootId = bounded(uint(trailer + 16, 8), count - 1)
  const table = bounded(uint(trailer + 24, 8), trailer)
  if (table < 9 || table + count * offsetWidth !== trailer) invalid('无效的偏移表。')
  const offsets = Array.from({ length: count }, (_, i) => bounded(uint(table + i * offsetWidth, offsetWidth), table - 1))
  const sorted = [...offsets].sort((a, b) => a - b)
  if (sorted[0] < 8 || new Set(offsets).size !== count) invalid('无效或重复的对象偏移。')
  const ends = new Map(sorted.map((offset, index) => [offset, sorted[index + 1] ?? table]))
  const active = new Set<number>()
  const originals = new Map<number, object>()
  const scalars = new Map<number, PlistNode>()
  let visited = 0
  let materializedBytes = 0
  function read(id: number, depth: number): PlistNode {
    if (++visited > maxNodes || depth >= maxDepth || active.has(id)) invalid('对象展开过大、嵌套过深或有循环引用。')
    const cached = scalars.get(id)
    if (cached) {
      const copy: PlistNode = { type: cached.type, value: cached.value, children: [] }
      const raw = originalNumber.get(cached)
      if (raw) originalNumber.set(copy, raw)
      originalObject.set(copy, originals.get(id)!)
      return copy
    }
    active.add(id)
    const start = offsets[id]
    const end = ends.get(start)!
    let p = start
    const marker = bytes[p++]
    const kind = marker >> 4
    const info = marker & 15
    const need = (size: number) => {
      if (size > end - p) invalid('对象数据不完整。')
    }
    const length = () => {
      if (info < 15) return info
      need(1)
      const tag = bytes[p++]
      const width = 2 ** (tag & 15)
      if ((tag >> 4) !== 1 || width > 8) invalid('无效的扩展长度。')
      need(width)
      const amount = bounded(uint(p, width), maxBytes)
      p += width
      return amount
    }
    const node: PlistNode = { type: 'string', value: '', children: [] }
    switch (kind) {
      case 0:
        if (marker !== 8 && marker !== 9) invalid('不支持空值或其他简单对象。')
        node.type = 'boolean'
        node.value = marker === 9 ? 'true' : 'false'
        break
      case 1: {
        const width = 2 ** info
        if (width > 16) invalid('不支持此宽度的整数。')
        need(width)
        const raw = uint(p, width)
        node.type = 'integer'
        node.value = (width >= 8 ? BigInt.asIntN(width * 8, raw) : raw).toString()
        originalNumber.set(node, bytes.slice(start, p + width))
        break
      }
      case 2: {
        if (info !== 2 && info !== 3) invalid('不支持此宽度的实数。')
        need(2 ** info)
        const number = info === 2 ? view.getFloat32(p) : view.getFloat64(p)
        node.type = 'real'
        node.value = Object.is(number, -0) ? '-0' : String(number)
        originalNumber.set(node, bytes.slice(start, p + 2 ** info))
        break
      }
      case 3: {
        if (info !== 3) invalid('无效的日期对象。')
        need(8)
        const seconds = view.getFloat64(p)
        let whole = Math.floor(seconds)
        let nanos = Math.round((seconds - whole) * 1e9)
        if (nanos === 1e9) { whole++; nanos = 0 }
        const date = new Date(epoch + whole * 1000)
        if (!Number.isFinite(date.getTime())) invalid('日期超出可显示范围。')
        const fraction = nanos ? '.' + String(nanos).padStart(9, '0').replace(/0+$/, '') : ''
        node.type = 'date'
        node.value = date.toISOString().replace(/\.000Z$/, fraction + 'Z')
        originalNumber.set(node, bytes.slice(start, p + 8))
        break
      }
      case 4:
      case 5:
      case 6:
      case 7: {
        const n = length()
        const size = n * (kind === 6 ? 2 : 1)
        need(size)
        materializedBytes += size
        if (materializedBytes > maxBytes) invalid('展开后的字符串或数据过大。')
        if (kind === 4) {
          node.type = 'data'
          const chunks = []
          for (let i = p; i < p + size; i += 24_576) {
            chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, Math.min(i + 24_576, p + size)))))
          }
          node.value = chunks.join('')
        } else if (kind === 6) {
          const chunks = []
          for (let i = p; i < p + size; i += 16_384) {
            const codes = []
            for (let j = i; j < Math.min(i + 16_384, p + size); j += 2) codes.push(view.getUint16(j))
            chunks.push(String.fromCharCode(...codes))
          }
          node.value = chunks.join('')
        } else {
          const text = bytes.subarray(p, p + size)
          if (kind === 5 && text.some((byte) => byte > 127)) invalid('无效的 ASCII 字符串。')
          try { node.value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(text) }
          catch { invalid('无效的 UTF-8 字符串。') }
        }
        break
      }
      case 10:
      case 13: {
        const n = length()
        const dict = kind === 13
        need(n * refWidth * (dict ? 2 : 1))
        if (n > maxNodes - visited) invalid('容器子项过多。')
        node.type = dict ? 'dict' : 'array'
        const keys = new Set<string>()
        const ref = (index: number) => bounded(uint(p + index * refWidth, refWidth), count - 1)
        for (let i = 0; i < n; i++) {
          const key = dict ? read(ref(i), depth + 1) : undefined
          if (key && (key.type !== 'string' || keys.has(key.value))) invalid('字典键不是字符串或存在重复键。')
          const child = read(ref(dict ? n + i : i), depth + 1)
          if (key) {
            child.key = key.value
            keys.add(key.value)
          }
          node.children.push(child)
        }
        break
      }
      default: invalid(`暂不支持对象类型 0x${kind.toString(16)}（例如 UID 或 Set）。`)
    }
    active.delete(id)
    const original = originals.get(id) ?? {}
    originals.set(id, original)
    originalObject.set(node, original)
    if (kind !== 10 && kind !== 13) scalars.set(id, node)
    return node
  }
  return read(rootId, 0)
}

function put(bytes: Uint8Array, at: number, width: number, value: bigint) {
  for (let i = width - 1; i >= 0; i--) {
    bytes[at + i] = Number(value & 255n)
    value >>= 8n
  }
}

function intBytes(value: bigint, width: number): Uint8Array {
  const bytes = new Uint8Array(1 + width)
  bytes[0] = 0x10 | Math.log2(width)
  put(bytes, 1, width, value)
  return bytes
}

function sized(kind: number, length: number, body: number): Uint8Array {
  const width = length <= 255 ? 1 : length <= 65535 ? 2 : 4
  const inline = length < 15
  const bytes = new Uint8Array(1 + (inline ? 0 : 1 + width) + body)
  bytes[0] = kind | (inline ? length : 15)
  if (!inline) bytes.set(intBytes(BigInt(length), width), 1)
  return bytes
}

function float(marker: number, value: number): Uint8Array {
  const bytes = new Uint8Array(9)
  bytes[0] = marker
  new DataView(bytes.buffer).setFloat64(1, value)
  return bytes
}

export function binaryDate(value: string): number {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?Z$/.exec(value)
  if (!match || match[1].endsWith(':60')) invalid('日期请输入 UTC 时间，例如 2026-01-01T00:00:00.125Z。')
  const parsed = new Date(`${match[1]}Z`)
  if (!Number.isFinite(parsed.getTime()) || !parsed.toISOString().startsWith(`${match[1]}.`)) invalid('日期无效。')
  return (parsed.getTime() - epoch) / 1000 + Number(match[2] ?? 0)
}

function scalar(node: PlistNode): Uint8Array {
  const preserved = originalNumber.get(node)
  if (preserved) return preserved
  switch (node.type) {
    case 'boolean': return Uint8Array.of(node.value === 'true' ? 9 : 8)
    case 'integer': {
      const value = BigInt(node.value)
      if (value < -(1n << 127n) || value >= (1n << 127n)) invalid('整数超出范围。')
      const width = value >= 0n && value <= 255n ? 1 : value >= 0n && value <= 65535n ? 2
        : value >= 0n && value <= 0xffffffffn ? 4 : BigInt.asIntN(64, value) === value ? 8 : 16
      return intBytes(value, width)
    }
    case 'real': {
      const text = node.value.trim().toLowerCase()
      const value = /^[+-]?inf(?:inity)?$/.test(text) ? (text.startsWith('-') ? -Infinity : Infinity) : Number(text)
      return float(0x23, value)
    }
    case 'date': return float(0x33, binaryDate(node.value))
    case 'data': {
      const raw = atob(node.value.replace(/[ \t\r\n]/g, ''))
      const bytes = sized(0x40, raw.length, raw.length)
      const start = bytes.length - raw.length
      for (let i = 0; i < raw.length; i++) bytes[start + i] = raw.charCodeAt(i)
      return bytes
    }
    case 'string': {
      const raw = node.value
      const width = /[^\x00-\x7f]/.test(raw) ? 2 : 1
      const bytes = sized(width === 2 ? 0x60 : 0x50, raw.length, raw.length * width)
      const start = bytes.length - raw.length * width
      if (width === 1) {
        for (let i = 0; i < raw.length; i++) bytes[start + i] = raw.charCodeAt(i)
      } else {
        const view = new DataView(bytes.buffer)
        for (let i = 0; i < raw.length; i++) view.setUint16(start + i * 2, raw.charCodeAt(i))
      }
      return bytes
    }
    default: invalid('无效的标量类型。')
  }
}

export function writeBinary(root: PlistNode): ArrayBuffer {
  const objects: ({ bytes: Uint8Array } | { dict: boolean; refs: number[] })[] = []
  const reused = new Map<object, number>()
  const keys = new Map<string, number>()
  function visit(node: PlistNode, depth: number): number {
    const original = originalObject.get(node)
    const existing = original ? reused.get(original) : undefined
    if (existing !== undefined) return existing
    if (objects.length >= maxNodes || depth >= maxDepth) invalid('对象数量过多或嵌套过深。')
    const id = objects.length
    if (original) reused.set(original, id)
    if (node.type === 'dict' || node.type === 'array') {
      const dict = node.type === 'dict'
      const object = { dict, refs: [] as number[] }
      objects.push(object)
      if (dict) for (const child of node.children) {
        const key = child.key!
        let keyId = keys.get(key)
        if (keyId === undefined) {
          keyId = visit({ type: 'string', value: key, children: [] }, depth + 1)
          keys.set(key, keyId)
        }
        object.refs.push(keyId)
      }
      for (const child of node.children) object.refs.push(visit(child, depth + 1))
    } else objects.push({ bytes: scalar(node) })
    return id
  }
  const first = visit(root, 0)
  const widthOf = (value: number) => value <= 255 ? 1 : value <= 65535 ? 2 : 4
  const refWidth = widthOf(objects.length - 1)
  const parts = objects.map((object) => {
    if ('bytes' in object) return object.bytes
    const bytes = sized(object.dict ? 0xd0 : 0xa0, object.refs.length / (object.dict ? 2 : 1), object.refs.length * refWidth)
    let at = bytes.length - object.refs.length * refWidth
    for (const ref of object.refs) {
      put(bytes, at, refWidth, BigInt(ref))
      at += refWidth
    }
    return bytes
  })
  const table = parts.reduce((size, bytes) => size + bytes.length, header.length)
  const offsetWidth = widthOf(table)
  const trailer = table + parts.length * offsetWidth
  if (trailer + 32 > maxBytes) invalid('文件超过 Orca 的大小限制。')
  const bytes = new Uint8Array(trailer + 32)
  bytes.set(header)
  let at = header.length
  let offset = table
  for (const part of parts) {
    put(bytes, offset, offsetWidth, BigInt(at))
    offset += offsetWidth
    bytes.set(part, at)
    at += part.length
  }
  bytes[trailer + 6] = offsetWidth
  bytes[trailer + 7] = refWidth
  put(bytes, trailer + 8, 8, BigInt(parts.length))
  put(bytes, trailer + 16, 8, BigInt(first))
  put(bytes, trailer + 24, 8, BigInt(table))
  return bytes.buffer
}
