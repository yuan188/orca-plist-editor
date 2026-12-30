import { readPlist } from './document'
import { plistTypes } from './plist'
import type { PlistNode, PlistType } from './plist'
import { stage, openDocument } from './sync'
import type { EditorContent, EditorDocument } from 'orca/frame'

const labels: Record<PlistType, string> = {
  dict: 'Dictionary', array: 'Array', string: 'String', integer: 'Integer', real: 'Real',
  boolean: 'Boolean', date: 'Date', data: 'Data',
}
const undo = document.querySelector<HTMLButtonElement>('#undo')!
const redo = document.querySelector<HTMLButtonElement>('#redo')!
const tree = document.querySelector<HTMLTableElement>('#tree')!
const rows = tree.tBodies[0]
const documentStatus = document.querySelector('#document-status')!
const editStatus = document.querySelector('#edit-status')!
const dialog = document.querySelector<HTMLDialogElement>('#editor')!
const form = dialog.querySelector('form')!
const title = document.querySelector('#editor-title')!
const fields = document.querySelector<HTMLFieldSetElement>('#fields')!
const formError = document.querySelector('#form-error')!

const apply = form.querySelector<HTMLButtonElement>('button[type="submit"]')!
const cancel = document.querySelector<HTMLButtonElement>('#cancel')!
const opened = await openDocument().catch((error) => {
  documentStatus.textContent = errorMessage(error)
  return undefined
})
const doc = opened?.api
let current = opened?.document
let source: EditorContent | undefined
let plist: ReturnType<typeof readPlist> | undefined
let saving = false
let pointerDown = false
let inline: {
  form: HTMLFormElement
  controls: HTMLFieldSetElement
  input: HTMLTextAreaElement | HTMLSelectElement
  restore(focus?: boolean): void
  change(): EditorContent
} | undefined
const staleDraft = document.querySelector<HTMLElement>('#stale-draft')!
let selected: number[] = []
let editColumn: 'key' | 'value' | undefined
const expanded = new Set([''])
const undoHistory: EditorContent[] = []
const redoHistory: EditorContent[] = []
// Bound history memory even for unusually large plists.
const historyBudget = 2_000_000
let root: PlistNode | undefined
let selectedButton: HTMLButtonElement | undefined
const rowShortcuts = new WeakMap<Element, (event: KeyboardEvent, target: EventTarget | null) => void>()
let parseError = ''

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readOnly() {
  return current?.readOnly !== false
}

function container(node: PlistNode): boolean {
  return node.type === 'dict' || node.type === 'array'
}

function selectedEntry() {
  let node = root
  let parent: PlistNode | undefined
  for (const index of selected) {
    parent = node
    node = node?.children[index]
  }
  return { node, parent }
}

function canEdit() {
  return !readOnly() && !saving && staleDraft.hidden && !dialog.open
}

function updateToolbar() {
  const editable = !readOnly() && !saving && staleDraft.hidden
  undo.disabled = !editable || undoHistory.length === 0
  redo.disabled = !editable || redoHistory.length === 0
  rows.querySelectorAll<HTMLButtonElement>('[data-selected] .row-actions button').forEach(button => {
    button.disabled = !editable
  })
}

function selectRow(path: number[], row: HTMLTableRowElement, button: HTMLButtonElement) {
  const previous = rows.querySelector<HTMLTableRowElement>('[data-selected]')
  previous?.removeAttribute('data-selected')
  previous?.querySelector('.node')?.setAttribute('aria-pressed', 'false')
  if (previous !== row) editColumn = undefined
  selected = path
  selectedButton = button
  row.dataset.selected = ''
  button.setAttribute('aria-pressed', 'true')
  updateToolbar()
}

function focusRowCell(row: Element | null | undefined, column: 'key' | 'value', preventScroll = false) {
  const key = row?.querySelector<HTMLButtonElement>('.node')
  const value = row?.querySelector<HTMLElement>('.value.editable')
  const editableKey = key?.closest('.key-content.editable') ? key : undefined
  // If neither cell is editable, the row label remains a target for tree navigation.
  const target = (column === 'value' ? value ?? editableKey : editableKey ?? value) ?? key
  target?.focus({ preventScroll })
}

function focusSelectedCell() {
  focusRowCell(selectedButton?.closest('tr'), editColumn ?? 'key', true)
}

function render() {
  const fragment = document.createDocumentFragment()
  selectedButton = undefined
  if (!selectedEntry().node) selected = []
  const selection = selected.join('.')

  function appendRow(node: PlistNode, path: number[]) {
    const id = path.join('.')
    const key = node.key ?? (path.length === 0 ? 'Root' : `[${path.at(-1)}]`)
    const row = document.createElement('tr')
    const keyCell = row.insertCell()
    const keyLine = document.createElement('div')
    keyLine.className = 'key'
    keyLine.style.setProperty('--depth', String(path.length))
    const name = document.createElement('button')
    name.type = 'button'
    name.className = 'node'
    name.textContent = key || '(Empty Key)'
    if (!node.key) name.lang = 'en'
    name.title = name.textContent
    const keyContent = document.createElement('div')
    keyContent.className = 'key-content'
    keyContent.append(name)
    name.setAttribute('aria-pressed', String(id === selection))
    if (id === selection) {
      row.dataset.selected = ''
      selectedButton = name
    }
    const hasChildren = container(node) && node.children.length > 0
    const editableValue = !readOnly() && !container(node)
    const valueOnly = editableValue && node.key === undefined
    if (valueOnly) name.tabIndex = -1
    function chooseRow() {
      selectRow(path, row, name)
    }
    function setExpanded(open: boolean) {
      if (open === expanded.has(id)) return
      chooseRow()
      if (open) expanded.add(id)
      else expanded.delete(id)
      render()
      focusSelectedCell()
    }
    row.addEventListener('click', (event) => {
      if (saving || (inline?.form.contains(event.target as Node))) return
      chooseRow()
      if (event.target instanceof Element) {
        if (event.target.closest('.value')) editColumn = 'value'
        else if (event.target.closest('.key-content')) editColumn = 'key'
      }
      focusSelectedCell()
    })
    row.addEventListener('focusin', (event) => {
      if (!(event.target instanceof HTMLButtonElement) && event.target !== value) return
      if (!saving && !inline && !pointerDown) {
        chooseRow()
        if (event.target === value) editColumn = 'value'
        else if (event.target === name) {
          editColumn = node.key === undefined ? undefined : 'key'
          if (valueOnly) value.focus({ preventScroll: true })
        }
      }
    })
    function handleShortcut(event: KeyboardEvent, target: EventTarget | null) {
      if (event.defaultPrevented || saving || inline || event.metaKey || event.altKey || event.isComposing) return
      let key = event.key
      if (event.ctrlKey) {
        if (event.shiftKey) return
        switch (key.toLowerCase()) {
          case 'f': key = 'ArrowRight'; break
          case 'b': key = 'ArrowLeft'; break
          case 'p': key = 'ArrowUp'; break
          case 'n': key = 'ArrowDown'; break
          default: return
        }
      }
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault()
        const sibling = key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling
        focusRowCell(sibling, target === value ? 'value' : 'key')
      } else if (!event.shiftKey && (key === 'ArrowLeft' || key === 'ArrowRight')) {
        const right = key === 'ArrowRight'
        if (event.ctrlKey) event.preventDefault()
        if (hasChildren) {
          event.preventDefault()
          setExpanded(right)
        } else if (!container(node) && canEdit() && (right || node.key !== undefined)) {
          event.preventDefault()
          chooseRow()
          editColumn = right ? 'value' : 'key'
          focusSelectedCell()
        }
      } else if (event.key === 'F2') {
        event.preventDefault()
        if (node.key !== undefined) openCellEditor('key')
        else openCellEditor('value')
      } else if (event.key === 'Enter' && (target === name || target === value) && !event.shiftKey) {
        event.preventDefault()
        if (!event.repeat) openCellEditor(target === value || node.key === undefined ? 'value' : 'key')
      }
    }
    rowShortcuts.set(row, handleShortcut)
    row.addEventListener('keydown', (event) => handleShortcut(event, event.target))
    if (hasChildren) {
      const toggle = document.createElement('button')
      toggle.type = 'button'
      toggle.className = 'toggle'
      toggle.textContent = expanded.has(id) ? '▾' : '▸'
      toggle.setAttribute('aria-expanded', String(expanded.has(id)))
      toggle.setAttribute('aria-label', key || '(Empty Key)')
      toggle.addEventListener('click', (event) => {
        event.stopPropagation()
        if (inline || saving) return
        setExpanded(!expanded.has(id))
      })
      keyLine.append(toggle)
    } else {
      const space = document.createElement('span')
      space.className = 'toggle-space'
      keyLine.append(space)
    }
    keyLine.append(keyContent)
    if (!readOnly()) {
      const actions = document.createElement('div')
      actions.className = 'row-actions'
      function action(className: string, icon: string, label: string, run: () => void) {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = className
        button.textContent = icon
        button.title = label
        button.setAttribute('aria-label', label)
        button.addEventListener('click', (event) => {
          event.stopPropagation()
          // Selecting the row may reveal this button under the second click of a double-click.
          if (event.detail > 1 || !canEdit() || inline) return
          chooseRow()
          run()
        })
        actions.append(button)
      }
      if (container(node) || path.length) action('add-row', '+', container(node) ? '添加子项' : '在下方添加同级项', addItem)
      if (path.length) action('remove-row', '−', '删除此项', removeItem)
      keyLine.append(actions)
    }
    keyCell.append(keyLine)
    const type = row.insertCell()
    type.lang = 'en'
    type.textContent = labels[node.type]
    const value = row.insertCell()
    value.className = 'value'
    if (editableValue) value.tabIndex = valueOnly ? 0 : -1
    function allowInline(target: HTMLElement, kind: 'key' | 'value', label: string) {
      target.classList.add('editable')
      target.title = label
      target.addEventListener('dblclick', (event) => {
        event.stopPropagation()
        if (!canEdit() || inline) return
        chooseRow()
        openCellEditor(kind)
      })
    }
    if (!readOnly() && node.key !== undefined) allowInline(keyContent, 'key', '双击编辑键')
    if (editableValue) allowInline(value, 'value', '双击编辑值')
    if (!editableValue && (container(node) || !node.value)) value.lang = 'en'
    value.textContent = container(node)
      ? `${node.children.length} ${node.children.length === 1 ? 'item' : 'items'}`
      : node.value.length > 300 ? `${node.value.slice(0, 300)}…` : node.value || '(Empty)'
    fragment.append(row)
    if (expanded.has(id)) node.children.forEach((child, index) => appendRow(child, [...path, index]))
  }

  if (root) appendRow(root, [])
  rows.replaceChildren(fragment)
  tree.hidden = !root
  documentStatus.textContent = parseError || (readOnly() ? '此文档为只读。' : '')
  documentStatus.toggleAttribute('hidden', !documentStatus.textContent)
  document.querySelector('#format')!.textContent = plist ? (plist.binary ? 'Binary plist' : 'XML plist') : ''
  updateToolbar()
}

function load(next: EditorContent, parsed?: ReturnType<typeof readPlist>) {
  source = next
  try {
    plist = parsed ?? readPlist(next)
    root = plist.root
    parseError = ''
  } catch (error) {
    plist = undefined
    root = undefined
    parseError = errorMessage(error)
  }
  render()
}

function remember(history: EditorContent[], value: EditorContent) {
  history.push(value)
  let size = 0
  // Always keep the immediately previous revision, even if it alone exceeds the budget.
  for (let index = history.length - 1; index >= 0; index--) {
    const entry = history[index]
    size += entry.kind === 'bytes' ? entry.bytes.byteLength : entry.text.length * 2
    if (size > historyBudget || history.length - index > 50) {
      history.splice(0, Math.min(index + 1, history.length - 1))
      break
    }
  }
}

let pending: Promise<void> | undefined

async function send(next: EditorContent, accepted: () => void) {
  const base = current
  if (!doc || !base || readOnly() || saving) return
  // Confirm the serialized document can be reopened before changing Orca's buffer.
  const parsed = readPlist(next)
  saving = true
  cancel.disabled = true
  apply.disabled = true
  fields.disabled = true
  if (inline) inline.controls.disabled = true
  apply.textContent = '应用中…'
  updateToolbar()
  editStatus.textContent = ''
  try {
    pending = stage(doc, base, next).then(() => {
      // An external replacement already rendered a newer document. Do not undo it here.
      if (current !== base) throw new Error('文档已更新，请从最新内容重新编辑。')
      accepted()
      load(next, parsed)
    })
    await pending
  } finally {
    pending = undefined
    saving = false
    cancel.disabled = false
    apply.disabled = !submit
    fields.disabled = false
    if (inline) inline.controls.disabled = false
    apply.textContent = '应用'
    updateToolbar()
  }
}

function resetSelection() {
  expanded.clear()
  expanded.add('')
  selected = []
  editColumn = undefined
}

async function moveHistory(from: EditorContent[], to: EditorContent[]) {
  const previous = source
  if (!previous || readOnly() || saving || inline || !staleDraft.hidden || dialog.open) return
  const next = from.at(-1)
  if (next === undefined) return
  const hadTreeFocus = tree.contains(document.activeElement)
  try {
    await send(next, () => {
      from.pop()
      remember(to, previous)
      resetSelection()
    })
    if (hadTreeFocus && document.hasFocus() && document.activeElement === document.body) focusSelectedCell()
  } catch (error) {
    editStatus.textContent = `Orca 未应用操作：${errorMessage(error)}`
  }
}

let submit: (() => EditorContent) | undefined
let onAccepted: (() => void) | undefined

function openDialog(heading: string, controls: HTMLElement[], getSource: () => EditorContent, accepted?: () => void) {
  if (dialog.open || inline || saving) return
  title.textContent = heading
  fields.replaceChildren(...controls)
  formError.textContent = ''
  submit = getSource
  onAccepted = accepted
  apply.disabled = false
  cancel.textContent = '取消'
  dialog.showModal()
}

function textField(caption: string, value: string, rows?: number) {
  const input = document.createElement('textarea')
  if (rows) input.rows = rows
  // Textareas normalize literal CRs. JSON string notation keeps them distinguishable from LF.
  const escaped = value.includes('\r')
  input.value = escaped ? JSON.stringify(value) : value
  return {
    input,
    caption: escaped ? `${caption}（含回车，请用 JSON 字符串编辑）` : caption,
    read: () => {
      if (!escaped) return input.value
      let result: unknown
      try { result = JSON.parse(input.value) } catch { /* handled below */ }
      if (typeof result !== 'string') throw new Error('请输入带双引号的 JSON 字符串，使用 \\r 表示回车。')
      return result
    },
  }
}

function field(caption: string, input: HTMLElement): HTMLLabelElement {
  const label = document.createElement('label')
  label.append(caption, input)
  return label
}

function picker<T extends string>(options: readonly T[], names: Record<T, string>): HTMLSelectElement {
  const control = document.createElement('select')
  for (const item of options) control.add(new Option(names[item], item))
  return control
}

function openCellEditor(kind: 'key' | 'value') {
  const { node, parent } = selectedEntry()
  const row = selectedButton?.closest('tr')
  const cell = row?.querySelector<HTMLElement>(kind === 'key' ? '.key-content' : '.value')
  const activePlist = plist
  if (!activePlist || !cell || !canEdit() || inline || !node) return
  if (kind === 'key' ? parent?.type !== 'dict' || node.key === undefined : container(node)) return
  editColumn = kind
  const path = selected
  const initial = kind === 'key' ? (node.key ?? '') : node.value
  const text = textField(kind === 'key' ? '键' : labels[node.type], initial, 1)
  const input = kind === 'value' && node.type === 'boolean'
    ? picker(['true', 'false'], { true: 'true', false: 'false' }) : text.input
  if (input instanceof HTMLSelectElement) input.value = initial
  input.setAttribute('aria-label', text.caption)
  input.title = text.caption
  const inlineForm = document.createElement('form')
  inlineForm.className = 'inline-editor'
  const controls = document.createElement('fieldset')
  const confirm = document.createElement('button')
  confirm.type = 'submit'
  confirm.textContent = '✓'
  confirm.setAttribute('aria-label', kind === 'key' ? '应用键名' : '应用值')
  const discard = document.createElement('button')
  discard.type = 'button'
  discard.textContent = '×'
  discard.setAttribute('aria-label', '取消编辑')
  controls.append(input, confirm, discard)
  inlineForm.append(controls)
  const display = Array.from(cell.childNodes)
  const close = (focus = true) => {
    inline = undefined
    cell.replaceChildren(...display)
    cell.classList.remove('editing')
    editStatus.textContent = ''
    updateToolbar()
    if (focus) focusSelectedCell()
  }
  inline = {
    form: inlineForm, controls, input, restore: close,
    change: () => kind === 'key'
      ? activePlist.rename(parent!, node, path, text.read())
      : activePlist.value(node, path, input === text.input ? text.read() : input.value),
  }
  inlineForm.addEventListener('submit', (event) => {
    event.preventDefault()
    void commitInline().catch(() => { /* The inline draft and error are already visible. */ })
  })
  inlineForm.addEventListener('keydown', (event) => {
    if (event.isComposing) return
    if (event.key === 'Tab' && event.target === input && !saving &&
      (kind === 'key' && !event.shiftKey && !container(node) || kind === 'value' && event.shiftKey && parent?.type === 'dict')) {
      event.preventDefault()
      close()
      openCellEditor(kind === 'key' ? 'value' : 'key')
    } else if (event.key === 'Escape' && !saving) {
      event.preventDefault()
      close()
    } else if (event.key === 'Enter' && event.target === input && !event.shiftKey) {
      if (event.ctrlKey || event.altKey || event.metaKey) return
      event.preventDefault()
      if (!event.repeat) inlineForm.requestSubmit()
    }
  })
  discard.addEventListener('click', () => close())
  cell.replaceChildren(inlineForm)
  cell.classList.add('editing')
  editStatus.textContent = ''
  updateToolbar()
  input.focus()
  if (kind === 'key' && input instanceof HTMLTextAreaElement) input.select()
}

async function commitInline() {
  const draft = inline
  const previous = source
  if (!draft || !previous || saving) return
  try {
    const next = draft.change()
    if (next !== previous) await send(next, () => {
      remember(undoHistory, previous)
      redoHistory.length = 0
      inline = undefined
    })
    if (inline === draft) draft.restore()
    else focusSelectedCell()
  } catch (error) {
    if (inline === draft) {
      editStatus.textContent = errorMessage(error)
      draft.input.focus()
    }
    throw error
  }
}

function addItem() {
  const { node, parent } = selectedEntry()
  const activePlist = plist
  if (!activePlist || !canEdit() || !node) return
  const inside = container(node)
  const target = inside ? node : parent
  if (!target) return
  const path = inside ? selected : selected.slice(0, -1)
  const index = inside ? target.children.length : selected.at(-1)! + 1
  const type = picker(plistTypes, labels)
  type.value = 'string'
  const controls = [field('类型', type)]
  const key = document.createElement('textarea')
  if (target.type === 'dict') {
    const keys = new Set(target.children.map(child => child.key))
    key.rows = 2
    key.value = '新键'
    for (let index = 2; keys.has(key.value); index++) key.value = `新键 ${index}`
    controls.unshift(field('键', key))
  }
  openDialog(inside ? '添加子项' : '添加同级项', controls, () =>
    activePlist.add(target, path, type.value as PlistType, target.type === 'dict' ? key.value : undefined, index), () => {
    shiftExpanded(path, index, 1)
    expanded.add(path.join('.'))
    selected = [...path, index]
    editColumn = undefined
  })
}

function shiftExpanded(parent: number[], index: number, offset: -1 | 1) {
  const oldExpansion = [...expanded]
  expanded.clear()
  for (const id of oldExpansion) {
    const path = id ? id.split('.').map(Number) : []
    if (path.length > parent.length && parent.every((part, depth) => part === path[depth])) {
      const child = path[parent.length]
      if (offset === -1 && child === index) continue
      if (child >= index) path[parent.length] += offset
    }
    expanded.add(path.join('.'))
  }
}

function removeItem() {
  const { node, parent } = selectedEntry()
  const activePlist = plist
  const path = selected
  if (!activePlist || !canEdit() || !node || !parent) return
  const description = document.createElement('p')
  description.textContent = `删除 ${node.key ?? `[${selected.at(-1)}]`} 及其所有子项？`
  openDialog('删除节点', [description], () => activePlist.remove(parent, node, path), () => {
    const removedIndex = path.at(-1)!
    const prefix = path.slice(0, -1)
    shiftExpanded(prefix, removedIndex, -1)
    selected = parent.children.length > 1 ? [...prefix, Math.min(removedIndex, parent.children.length - 2)] : prefix
    editColumn = undefined
  })
}

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  const previous = source
  if (!submit || !previous || readOnly() || saving) return
  const base = current
  try {
    const next = submit()
    if (next !== previous) {
      await send(next, () => {
        remember(undoHistory, previous)
        redoHistory.length = 0
        onAccepted?.()
      })
    }
    dialog.close()
    focusSelectedCell()
    selectedButton?.scrollIntoView({ block: 'nearest' })
  } catch (error) {
    if (base === current) formError.textContent = errorMessage(error)
  }
})
cancel.addEventListener('click', () => dialog.close())
dialog.addEventListener('cancel', (event) => { if (saving) event.preventDefault() })
undo.addEventListener('click', () => moveHistory(undoHistory, redoHistory))
redo.addEventListener('click', () => moveHistory(redoHistory, undoHistory))
// Clicking outside an editor is cancellation, never implicit confirmation.
function cancelOutside(event: Event) {
  if (!saving && inline && event.target instanceof Node && !inline.form.contains(event.target)) inline.restore(false)
}
// Keep the row geometry stable from pointer-down to click, including for multiline drafts.
document.addEventListener('pointerdown', (event) => { if (event.isPrimary) pointerDown = true }, true)
document.addEventListener('pointerup', (event) => { if (event.isPrimary) pointerDown = false }, true)
document.addEventListener('pointercancel', (event) => { if (event.isPrimary) pointerDown = false }, true)
window.addEventListener('blur', () => { pointerDown = false })
document.addEventListener('click', cancelOutside, true)
document.addEventListener('dblclick', cancelOutside, true)
document.addEventListener('focusin', (event) => { if (!pointerDown) cancelOutside(event) }, true)
document.addEventListener('keydown', (event) => {
  if (dialog.open || inline || !(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 'z') return
  event.preventDefault()
  if (event.shiftKey) moveHistory(redoHistory, undoHistory)
  else moveHistory(undoHistory, redoHistory)
})
if (doc && current) {
  function isPreviewUnfocused() {
    const active = document.activeElement
    return document.visibilityState === 'visible' && (active === document.body || active === document.documentElement) &&
      !dialog.open && !inline && staleDraft.hidden
  }
  function focusPreview() {
    if (isPreviewUnfocused()) focusSelectedCell()
  }
  load(current.content)
  focusPreview()
  window.addEventListener('focus', focusPreview)
  document.addEventListener('visibilitychange', focusPreview)
  document.addEventListener('keydown', (event) => {
    if (event.target !== document.body && event.target !== document.documentElement && event.target !== document) return
    if (event.defaultPrevented || !isPreviewUnfocused() || saving || event.isComposing ||
      event.metaKey || event.altKey || event.shiftKey) return
    const navigates = event.ctrlKey
      ? /^[fbpn]$/i.test(event.key)
      : /^Arrow(Up|Down|Left|Right)$/.test(event.key) || event.key === 'Enter' || event.key === 'F2'
    if (!navigates) return
    focusSelectedCell()
    const row = selectedButton?.closest('tr')
    if (row) rowShortcuts.get(row)?.(event, document.activeElement)
  })
  orca.on('editor.flush', () => {
    if (pending) return pending
    inline?.restore()
  })
  staleDraft.querySelector('button')!.addEventListener('click', () => {
    staleDraft.hidden = true
    staleDraft.querySelector('textarea')!.value = ''
    updateToolbar()
  })
  doc.onDidChange((next: EditorDocument) => {
    if (next.version === current?.version) return
    current = next
    if (inline) {
      staleDraft.querySelector('textarea')!.value = inline.input.value
      staleDraft.hidden = false
      inline = undefined
    }
    if (dialog.open) {
      submit = undefined
      onAccepted = undefined
      apply.disabled = true
      cancel.textContent = '关闭草稿'
      formError.textContent = '文档已更新，此草稿不可提交。可以先复制输入，再关闭草稿并重新编辑。'
    } else {
      editStatus.textContent = '文档已更新，已刷新内容和撤销记录。'
    }
    undoHistory.length = 0
    redoHistory.length = 0
    const hadTreeFocus = tree.contains(document.activeElement)
    resetSelection()
    load(next.content)
    if (hadTreeFocus) focusPreview()
  })
}
