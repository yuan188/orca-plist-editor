import type { EditorContent } from 'orca/frame'
import { binaryDate, isBinary, parseBinary, withBinaryKey, writeBinary } from './binary'
import { addChild, defaultValues, parsePlist, removeChild, renameKey, updateValue, validateValue } from './plist'
import type { PlistNode, PlistType } from './plist'

export function readPlist(content: EditorContent) {
  const binary = content.kind === 'bytes' && isBinary(content.bytes)
  const text = content.kind === 'text' ? content.text : binary ? '' :
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content.bytes)
  const root = binary ? parseBinary(content.bytes) : parsePlist(text)
  const xml = (next: string): EditorContent => next === text ? content : content.kind === 'text'
    ? { kind: 'text', text: next }
    : { kind: 'bytes', bytes: new TextEncoder().encode(next).buffer }
  const replace = (path: number[], operation: (node: PlistNode) => PlistNode): EditorContent => {
    function visit(node: PlistNode, depth: number): PlistNode {
      if (depth === path.length) return operation(node)
      const index = path[depth]
      const child = visit(node.children[index], depth + 1)
      if (child === node.children[index]) return node
      const children = node.children.slice()
      children[index] = child
      return { ...node, children }
    }
    const next = visit(root, 0)
    return next === root ? content : { kind: 'bytes', bytes: writeBinary(next) }
  }
  const unique = (parent: PlistNode, key: string, except?: PlistNode) => {
    if (parent.children.some(child => child !== except && child.key === key)) throw new Error('字典已包含该键。')
  }
  return {
    root,
    binary,
    value(node: PlistNode, path: number[], value: string) {
      if (!binary) return xml(updateValue(text, node, value))
      if (value === node.value) return content
      if (node.type === 'date') binaryDate(value)
      else if (node.type === 'integer') {
        if (!/^[+-]?\d+$/.test(value) || value.length > 40) throw new Error('请输入十进制整数。')
      } else if (node.type !== 'string') validateValue(node.type, value)
      return replace(path, current => ({ ...current, value }))
    },
    rename(parent: PlistNode, node: PlistNode, path: number[], key: string) {
      if (!binary) return xml(renameKey(text, parent, node, key))
      if (key === node.key) return content
      unique(parent, key, node)
      return replace(path, current => withBinaryKey(current, key))
    },
    add(parent: PlistNode, path: number[], type: PlistType, key?: string, index = parent.children.length) {
      if (!binary) return xml(addChild(text, parent, type, key, index))
      const child = parsePlist(`<plist>${defaultValues[type]}</plist>`)
      if (key !== undefined) {
        unique(parent, key)
        child.key = key
      }
      return replace(path, current => {
        const children = current.children.slice()
        children.splice(index, 0, child)
        return { ...current, children }
      })
    },
    remove(parent: PlistNode, node: PlistNode, path: number[]) {
      if (!binary) return xml(removeChild(text, parent, node))
      return replace(path.slice(0, -1), current => ({ ...current, children: current.children.filter(child => child !== node) }))
    },
  }
}
