import { useEffect, useRef, useState } from 'react'
import {
  createFileRoute,
  getRouteApi,
  Link,
  useBlocker,
} from '@tanstack/react-router'
import { ApiError, api, errorMessage, request } from '#/lib/api'
import { Button } from '#/components/ui/button'
import { Input } from '#/components/ui/input'
import { Folder, File } from 'lucide-react'

type Entry = { name: string; type: 'directory' | 'file'; size: number }
type Directory = { type: 'directory'; entries: Array<Entry> }
type Editor = { path: string; original: string; text: string; bom: boolean }
type Confirm = { title: string; name: string; run: () => Promise<void> }

export const Route = createFileRoute('/_authenticated/servers/$serverId/files')(
  {
    validateSearch: (input: Record<string, unknown>) => ({
      path: typeof input.path === 'string' ? input.path : '',
    }),
    component: FilePage,
  },
)
const detail = getRouteApi('/_authenticated/servers/$serverId')
const editorLimit = 1024 * 1024

function FilePage() {
  const server = detail.useLoaderData()
  const { path } = Route.useSearch()
  return (
    <Files
      key={JSON.stringify([server.id, path])}
      serverId={server.id}
      path={path}
      deleting={server.desiredState === 'deleting'}
    />
  )
}

function fileError(error: unknown) {
  if (error instanceof ApiError && error.status === 413)
    return 'ファイルが転送サイズの上限を超えています。'
  return errorMessage(error)
}

function Files({
  serverId,
  path,
  deleting,
}: {
  serverId: string
  path: string
  deleting: boolean
}) {
  const [entries, setEntries] = useState<Array<Entry>>()
  const [attempt, setAttempt] = useState(0)
  const [listingError, setListingError] = useState('')
  const [message, setMessage] = useState('')
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const [editor, setEditor] = useState<Editor>()
  const [confirm, setConfirm] = useState<Confirm>()
  const dialog = useRef<HTMLDialogElement>(null)
  const uploadInput = useRef<HTMLInputElement>(null)
  const dirty = editor !== undefined && editor.text !== editor.original
  const parts = path ? path.split('/') : []

  useBlocker({
    shouldBlockFn: () =>
      dirty && !window.confirm('未保存の変更を破棄しますか？'),
    enableBeforeUnload: dirty,
  })

  function url(targetPath: string) {
    return `/servers/${serverId}/files?${new URLSearchParams({ path: targetPath })}`
  }
  const listingUrl = url(path)

  useEffect(() => {
    const controller = new AbortController()
    let timer: number | undefined
    let retries = 0
    async function loadDirectory() {
      try {
        const response = await request(listingUrl, {
          signal: controller.signal,
        })
        if (
          !response.headers.get('Content-Type')?.startsWith('application/json')
        ) {
          await response.body?.cancel()
          throw new ApiError(
            409,
            'not_directory',
            'ディレクトリを指定してください。',
          )
        }
        const directory: Directory = await response.json()
        if (controller.signal.aborted) return
        setEntries(directory.entries)
        setListingError('')
      } catch (error) {
        if (controller.signal.aborted) return
        if (
          error instanceof ApiError &&
          error.code === 'runtime_unavailable' &&
          retries < 10
        ) {
          retries++
          setListingError(
            'ファイルサービスに接続できません。再取得しています。',
          )
          timer = window.setTimeout(() => void loadDirectory(), 3_000)
          return
        }
        setListingError(fileError(error))
      }
    }
    void loadDirectory()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [listingUrl, attempt])

  function refresh() {
    setListingError('')
    setAttempt((value) => value + 1)
  }

  async function perform(action: () => Promise<void>) {
    setBusy(true)
    setMessage('')
    setFailure('')
    try {
      await action()
    } catch (error) {
      setFailure(fileError(error))
    } finally {
      setBusy(false)
    }
  }

  function relative(name: string) {
    return path ? `${path}/${name}` : name
  }

  function ask(action: Confirm) {
    setConfirm(action)
    dialog.current?.showModal()
  }

  async function upload(file: globalThis.File) {
    if (
      !file.name ||
      file.name === '.' ||
      file.name === '..' ||
      /[/\\]/.test(file.name) ||
      Array.from(file.name).some((char) => char.charCodeAt(0) < 32)
    ) {
      setFailure('ファイル名を確認してください。')
      return
    }
    const run = async () => {
      await api<void>(url(relative(file.name)), { method: 'PUT', body: file })
      setMessage('アップロードしました。')
      refresh()
    }
    if (entries?.some((entry) => entry.name === file.name))
      ask({ title: 'ファイルを上書き', name: file.name, run })
    else await perform(run)
  }

  async function download(entry: Entry) {
    const response = await request(url(relative(entry.name)))
    const blob = await response.blob()
    const href = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = href
    link.download = entry.name
    document.body.append(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(href), 30_000)
  }

  async function edit(entry: Entry) {
    if (dirty && !window.confirm('未保存の変更を破棄しますか？')) return
    const target = relative(entry.name)
    const response = await request(url(target))
    if (
      !response.headers
        .get('Content-Type')
        ?.startsWith('application/octet-stream')
    ) {
      await response.body?.cancel()
      throw new ApiError(409, 'not_file', 'ファイルを指定してください。')
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length > editorLimit)
      throw new ApiError(413, 'editor_limit', '編集上限')
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (text.includes('\0')) throw new Error('NUL')
    } catch {
      throw new ApiError(
        400,
        'not_text',
        'このファイルはテキストとして編集できません。',
      )
    }
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    setEditor({ path: target, original: text, text, bom })
  }

  function save(current: Editor) {
    const bytes = new TextEncoder().encode(
      (current.bom ? '\uFEFF' : '') + current.text,
    )
    if (bytes.length > editorLimit || current.text.includes('\0')) {
      setFailure(
        '1 MiB 以下で NUL を含まない UTF-8 テキストを入力してください。',
      )
      return
    }
    ask({
      title: 'ファイルを上書き',
      name: current.path,
      run: async () => {
        await api<void>(url(current.path), { method: 'PUT', body: bytes })
        setEditor({ ...current, original: current.text })
        setMessage('保存しました。')
        refresh()
      },
    })
  }

  const unavailable = busy || deleting
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <nav
          aria-label="ファイルの場所"
          className="flex flex-wrap gap-2 break-all text-sm"
        >
          <Link
            to="/servers/$serverId/files"
            params={{ serverId }}
            search={{ path: '' }}
            className="underline"
          >
            ルート
          </Link>
          {parts.map((name, index) => {
            const prefix = parts.slice(0, index + 1).join('/')
            return (
              <span key={prefix}>
                /{' '}
                <Link
                  to="/servers/$serverId/files"
                  params={{ serverId }}
                  search={{ path: prefix }}
                  className="underline"
                >
                  {name}
                </Link>
              </span>
            )
          })}
        </nav>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={refresh}>
            更新
          </Button>
          <Button
            size="sm"
            disabled={unavailable || !entries}
            onClick={() => uploadInput.current?.click()}
          >
            アップロード
          </Button>
          <Input
            ref={uploadInput}
            type="file"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file && !unavailable) void upload(file)
            }}
          />
        </div>
      </div>
      {listingError && (
        <p role="alert" className="text-sm text-destructive">
          {listingError}
        </p>
      )}
      {!entries && !listingError && <p role="status">読み込み中…</p>}
      {entries?.length === 0 && (
        <p className="rounded-lg border p-4 text-muted-foreground">
          このディレクトリは空です。
        </p>
      )}
      {entries && entries.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {entries.map((entry) => (
            <li
              key={entry.name}
              className="flex flex-wrap items-center justify-between gap-2 p-3"
            >
              <div className="flex min-w-0 items-center gap-2 text-sm">
                {entry.type === 'directory' ? (
                  <>
                    <Folder className="size-4 shrink-0" />
                    <Link
                      to="/servers/$serverId/files"
                      params={{ serverId }}
                      search={{ path: relative(entry.name) }}
                      className="break-all underline"
                    >
                      {entry.name}
                    </Link>
                  </>
                ) : (
                  <>
                    <File className="size-4 shrink-0" />
                    <span className="break-all">{entry.name}</span>
                    <span className="shrink-0 text-muted-foreground">
                      {entry.size.toLocaleString()} B
                    </span>
                  </>
                )}
              </div>
              <div className="flex gap-1">
                {entry.type === 'file' && (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={unavailable}
                      onClick={() => void perform(() => download(entry))}
                    >
                      ダウンロード
                    </Button>
                    {entry.size <= editorLimit && (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={unavailable}
                        onClick={() => void perform(() => edit(entry))}
                      >
                        編集
                      </Button>
                    )}
                  </>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={unavailable}
                  onClick={() =>
                    ask({
                      title: '削除',
                      name: entry.name,
                      run: async () => {
                        await api<void>(url(relative(entry.name)), {
                          method: 'DELETE',
                        })
                        if (editor?.path === relative(entry.name))
                          setEditor(undefined)
                        setMessage('削除しました。')
                        refresh()
                      },
                    })
                  }
                >
                  削除
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {editor && (
        <section className="space-y-3 rounded-lg border p-4">
          <label className="block space-y-2">
            <span className="break-all text-sm font-medium">{editor.path}</span>
            <textarea
              className="min-h-64 w-full rounded-md border bg-background p-3 font-mono text-sm"
              spellCheck={false}
              disabled={unavailable}
              value={editor.text}
              onChange={(event) =>
                setEditor({ ...editor, text: event.target.value })
              }
            />
          </label>
          <div className="flex gap-2">
            <Button
              disabled={!dirty || unavailable}
              onClick={() => save(editor)}
            >
              保存
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                if (!dirty || window.confirm('未保存の変更を破棄しますか？'))
                  setEditor(undefined)
              }}
            >
              閉じる
            </Button>
          </div>
        </section>
      )}
      {busy && <p role="status">処理中…</p>}
      {message && <p role="status">{message}</p>}
      {failure && (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      )}
      <dialog
        ref={dialog}
        aria-labelledby="file-confirm-title"
        className="m-auto w-sm max-w-[calc(100%-2rem)] rounded-lg border bg-card p-5 text-card-foreground backdrop:bg-black/50"
      >
        <h2 id="file-confirm-title" className="text-lg font-semibold">
          {confirm?.title}
        </h2>
        <p className="my-4 break-all">{confirm?.name}</p>
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            autoFocus
            onClick={() => dialog.current?.close()}
          >
            キャンセル
          </Button>
          <Button
            variant="destructive"
            disabled={unavailable}
            onClick={() => {
              dialog.current?.close()
              if (confirm) void perform(confirm.run)
            }}
          >
            実行
          </Button>
        </div>
      </dialog>
    </div>
  )
}
