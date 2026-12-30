import type { EditorContent, EditorDocument, EditorDocumentApi } from 'orca/frame'

export async function openDocument() {
  const api = orca.document
  if (!api) throw new Error('请在 Orca 的文件编辑器中打开 plist。')
  const document = await api.get()
  return { api, document }
}

/** Stage an edit against the exact open version; a refusal leaves Orca's buffer untouched. */
export async function stage(api: EditorDocumentApi, base: EditorDocument, content: EditorContent) {
  if (base.readOnly) throw new Error('此文档为只读。')
  try {
    await api.applyEdit({ baseVersion: base.version, content })
  } catch (error) {
    const code = (error as { code?: string } | null)?.code
    if (code === 'conflict') throw new Error('文档版本已变化，未应用此编辑。请检查最新内容。')
    if (code === 'too_large') throw new Error('内容超过 Orca 的大小限制，未应用此编辑。')
    if (code === 'not_permitted') throw new Error('Orca 不允许编辑此文档。')
    throw error
  }
}
