import type { DragEvent } from 'react'
import { Fragment, useEffect, useRef, useState } from 'react'
import {
  createFileRoute,
  getRouteApi,
  Link,
  useBlocker,
} from '@tanstack/react-router'
import { ApiError, api, errorMessage, request, uploadFile } from '#/lib/api'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '#/components/ui/breadcrumb'
import { Button } from '#/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu'
import { Input } from '#/components/ui/input'
import {
  Progress,
  ProgressLabel,
  ProgressValue,
} from '#/components/ui/progress'
import { Folder, File, Ellipsis } from 'lucide-react'

type Entry = { name: string; type: 'directory' | 'file'; size: number }
const fileNameOrder = new Intl.Collator('en', { sensitivity: 'base' })
type Directory = { type: 'directory'; entries: Array<Entry> }
type Editor = { path: string; original: string; text: string; bom: boolean }
type Confirm = {
  title: string
  name: string
  description?: string
  run: () => Promise<void>
}
const transferLabels = { rename: '名前を変更', copy: 'コピー', move: '移動' }
type TransferKind = keyof typeof transferLabels
type Transfer = { entry: Entry; kind: TransferKind; destination: string }

function validPathSegment(name: string) {
  return (
    Boolean(name.trim()) &&
    name !== '.' &&
    name !== '..' &&
    !/[/\\]/.test(name) &&
    !Array.from(name).some((char) => char.charCodeAt(0) < 32)
  )
}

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
  if (error instanceof ApiError && error.code === 'path_exists')
    return '同じ名前のファイルまたはフォルダが既にあります。'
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
  const [selectedPlugins, setSelectedPlugins] = useState<Array<string>>([])
  const [pluginPresets, setPluginPresets] = useState<Array<string>>([])
  const [entries, setEntries] = useState<Array<Entry>>()
  const [attempt, setAttempt] = useState(0)
  const [pluginDirectory, setPluginDirectory] = useState<{
    attempt: number
    entries?: Array<Entry>
  }>()
  const [listingError, setListingError] = useState('')
  const [message, setMessage] = useState('')
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const [uploadProgress, setUploadProgress] = useState<{
    name: string
    percent: number
    saving: boolean
  }>()
  const [newFolder, setNewFolder] = useState<string | null>(null)
  const [editor, setEditor] = useState<Editor>()
  const [confirm, setConfirm] = useState<Confirm>()
  const dialog = useRef<HTMLDialogElement>(null)
  const transferDialog = useRef<HTMLDialogElement>(null)
  const [transfer, setTransfer] = useState<Transfer>()
  const [transferError, setTransferError] = useState('')
  const [draggingFiles, setDraggingFiles] = useState(false)
  const uploadInput = useRef<HTMLInputElement>(null)
  const dirty = editor !== undefined && editor.text !== editor.original
  const parts = path ? path.split('/') : []

  useBlocker({
    shouldBlockFn: () =>
      dirty && !window.confirm('未保存の変更を破棄しますか？'),
    enableBeforeUnload: dirty,
  })

  function url(targetPath: string, options?: Record<string, string>) {
    return `/servers/${serverId}/files?${new URLSearchParams({ path: targetPath, ...options })}`
  }
  const listingUrl = url(path)
  const pluginDirectoryUrl = url('plugins')
  const pluginEntries =
    path === 'plugins'
      ? listingError
        ? undefined
        : entries
      : pluginDirectory?.attempt === attempt
        ? pluginDirectory.entries
        : undefined
  const pluginEntriesByName = new Map(
    pluginEntries?.map((entry) => [entry.name, entry]),
  )
  const installableSelection = selectedPlugins.filter(
    (name) => !pluginEntriesByName.has(name),
  )

  useEffect(() => {
    if (path && path !== 'plugins') return
    const controller = new AbortController()
    void api<Array<string>>(`/servers/${serverId}/plugin-presets`, {
      signal: controller.signal,
    }).then(
      (presets) => {
        if (!controller.signal.aborted) setPluginPresets(presets)
      },
      () => {},
    )
    return () => controller.abort()
  }, [path, serverId])

  useEffect(() => {
    if (path || !pluginPresets.length) return
    const controller = new AbortController()
    void api<Directory>(pluginDirectoryUrl, { signal: controller.signal }).then(
      (directory) => {
        if (controller.signal.aborted) return
        setPluginDirectory({
          attempt,
          entries: directory.entries,
        })
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        setPluginDirectory({
          attempt,
          entries:
            error instanceof ApiError && error.status === 404 ? [] : undefined,
        })
      },
    )
    return () => controller.abort()
  }, [attempt, path, pluginDirectoryUrl, pluginPresets.length])

  async function installSelectedPlugins() {
    if (unavailable || !installableSelection.length) return
    await perform(async () => {
      const installed: Array<string> = []
      const failures: Array<string> = []
      for (const name of installableSelection) {
        try {
          await api<void>(url(name, { action: 'install-plugin' }), {
            method: 'POST',
          })
          installed.push(name)
        } catch (error) {
          failures.push(`${name} — ${fileError(error)}`)
          if (error instanceof ApiError && error.status === 401) break
        }
      }
      setSelectedPlugins((names) =>
        names.filter((name) => !installed.includes(name)),
      )
      if (installed.length) {
        setMessage(
          `${installed.join('、')} を plugins フォルダに追加しました。次回起動時に読み込まれます。`,
        )
        refresh()
      }
      if (failures.length) {
        setFailure(failures.join('\n'))
        if (!installed.length) refresh()
      }
    })
  }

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
        setEntries(
          directory.entries.sort((left, right) => {
            if (left.type !== right.type)
              return left.type === 'directory' ? -1 : 1
            return fileNameOrder.compare(left.name, right.name)
          }),
        )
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

  async function createFolder(name: string) {
    const folder = name.trim()
    if (!validPathSegment(folder)) {
      setFailure('フォルダ名には単一の名前を指定してください。')
      return
    }
    await perform(async () => {
      await api<void>(url(relative(folder)), { method: 'POST' })
      setNewFolder(null)
      setMessage('フォルダを作成しました。')
      refresh()
    })
  }

  function chooseTransfer(entry: Entry, kind: TransferKind) {
    setTransfer({
      entry,
      kind,
      destination: kind === 'rename' ? entry.name : '',
    })
    setTransferError('')
    transferDialog.current?.showModal()
  }

  async function submitTransfer(current: Transfer) {
    const { kind, entry } = current
    const source = relative(entry.name)
    const segments =
      kind === 'rename' ? [current.destination] : current.destination.split('/')
    if (!segments.every(validPathSegment)) {
      setTransferError(
        kind === 'rename'
          ? '新しい名前を1つ入力してください。'
          : 'ルートからの相対パスを入力してください。',
      )
      return
    }
    const destination =
      kind === 'rename' ? relative(segments[0]) : segments.join('/')
    if (destination === source || destination.startsWith(source + '/')) {
      setTransferError(
        '移動先・コピー先には、元の項目やその配下を指定できません。',
      )
      return
    }

    setBusy(true)
    setTransferError('')
    setFailure('')
    setMessage('')
    try {
      await api<void>(
        url(source, { action: kind === 'copy' ? 'copy' : 'move', destination }),
        { method: 'POST' },
      )
      if (kind !== 'copy') {
        setEditor((currentEditor) => {
          if (
            !currentEditor ||
            (currentEditor.path !== source &&
              !currentEditor.path.startsWith(source + '/'))
          )
            return currentEditor
          return {
            ...currentEditor,
            path: destination + currentEditor.path.slice(source.length),
          }
        })
      }
      transferDialog.current?.close()
      setMessage(
        kind === 'rename'
          ? '名前を変更しました。'
          : `${transferLabels[kind]}しました。`,
      )
      refresh()
    } catch (error) {
      setTransferError(fileError(error))
    } finally {
      setBusy(false)
    }
  }

  async function uploadOne(file: File) {
    setUploadProgress({ name: file.name, percent: 0, saving: false })
    try {
      await uploadFile(
        url(relative(file.name)),
        file,
        (bytesSent) => {
          const percent = file.size
            ? Math.min(100, Math.floor((bytesSent / file.size) * 100))
            : 0
          setUploadProgress({ name: file.name, percent, saving: false })
        },
        () =>
          setUploadProgress({ name: file.name, percent: 100, saving: true }),
      )
    } finally {
      setUploadProgress(undefined)
    }
  }

  async function upload(files: Array<File>, hasDirectories = false) {
    if (unavailable || !entries) return
    const names = new Set<string>()
    const valid: Array<File> = []
    const failures = hasDirectories
      ? ['フォルダはアップロードできません。']
      : []
    for (const file of files) {
      if (!validPathSegment(file.name) || names.has(file.name)) {
        failures.push(
          `${file.name || '名前なし'} — ファイル名が無効、または選択内で重複しています。`,
        )
      } else if (
        entries.some(
          (entry) => entry.name === file.name && entry.type === 'directory',
        )
      ) {
        failures.push(`${file.name} — 同名のフォルダが既にあります。`)
      } else {
        names.add(file.name)
        valid.push(file)
      }
    }

    const run = async () => {
      const uploaded: Array<string> = []
      for (const file of valid) {
        try {
          await uploadOne(file)
          uploaded.push(file.name)
        } catch (error) {
          failures.push(`${file.name} — ${fileError(error)}`)
          if (error instanceof ApiError && error.status === 401) break
        }
      }
      if (uploaded.length) {
        setMessage(`${uploaded.join('、')} をアップロードしました。`)
        refresh()
      }
      if (failures.length) setFailure(failures.join('\n'))
    }
    const overwrites = valid.filter((file) =>
      entries.some((entry) => entry.name === file.name),
    )
    if (overwrites.length) {
      ask({
        title: 'ファイルを上書き',
        name: overwrites.map((file) => file.name).join('、'),
        run,
      })
    } else await perform(run)
  }

  function dropFiles(event: DragEvent<HTMLDivElement>) {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    setDraggingFiles(false)
    if (unavailable || !entries) return
    let hasDirectories = false
    const items = Array.from(event.dataTransfer.items)
    const files = items.length
      ? items.flatMap((item) => {
          if (item.kind !== 'file') return []
          if (item.webkitGetAsEntry()?.isDirectory) {
            hasDirectories = true
            return []
          }
          const file = item.getAsFile()
          return file ? [file] : []
        })
      : Array.from(event.dataTransfer.files)
    void upload(files, hasDirectories)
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
        <Breadcrumb aria-label="ファイルの場所" className="min-w-0">
          <BreadcrumbList className="break-all">
            <BreadcrumbItem>
              {parts.length ? (
                <BreadcrumbLink
                  render={
                    <Link
                      to="/servers/$serverId/files"
                      params={{ serverId }}
                      search={{ path: '' }}
                    />
                  }
                >
                  ルート
                </BreadcrumbLink>
              ) : (
                <BreadcrumbPage>ルート</BreadcrumbPage>
              )}
            </BreadcrumbItem>
            {parts.map((name, index) => {
              const prefix = parts.slice(0, index + 1).join('/')
              return (
                <Fragment key={prefix}>
                  <BreadcrumbSeparator />
                  <BreadcrumbItem>
                    {index === parts.length - 1 ? (
                      <BreadcrumbPage>{name}</BreadcrumbPage>
                    ) : (
                      <BreadcrumbLink
                        render={
                          <Link
                            to="/servers/$serverId/files"
                            params={{ serverId }}
                            search={{ path: prefix }}
                          />
                        }
                      >
                        {name}
                      </BreadcrumbLink>
                    )}
                  </BreadcrumbItem>
                </Fragment>
              )
            })}
          </BreadcrumbList>
        </Breadcrumb>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={unavailable || !entries || newFolder !== null}
            onClick={() => {
              setFailure('')
              setNewFolder('')
            }}
          >
            新規フォルダ
          </Button>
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
          {pluginPresets.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="outline" size="sm" disabled={unavailable} />
                }
              >
                プラグインを導入
              </DropdownMenuTrigger>
              <DropdownMenuContent className="w-72 max-w-[calc(100vw-2rem)]">
                <div className="max-h-64 overflow-y-auto">
                  {pluginPresets.map((name) => {
                    const existing = pluginEntriesByName.get(name)
                    return (
                      <DropdownMenuCheckboxItem
                        key={name}
                        checked={!existing && selectedPlugins.includes(name)}
                        disabled={Boolean(existing)}
                        closeOnClick={false}
                        onCheckedChange={(checked) =>
                          setSelectedPlugins((names) =>
                            checked
                              ? [...names, name]
                              : names.filter((item) => item !== name),
                          )
                        }
                      >
                        <span className="min-w-0 break-all">{name}</span>
                        {existing && (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {existing.type === 'file'
                              ? '導入済み'
                              : '同名フォルダ'}
                          </span>
                        )}
                      </DropdownMenuCheckboxItem>
                    )
                  })}
                </div>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={!installableSelection.length || unavailable}
                  onClick={() => void installSelectedPlugins()}
                >
                  選択した {installableSelection.length} 件をコピー
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <Input
            ref={uploadInput}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              const files = Array.from(event.target.files ?? [])
              event.target.value = ''
              if (files.length) void upload(files)
            }}
          />
        </div>
      </div>
      {uploadProgress && (
        <div className="space-y-1">
          <Progress value={uploadProgress.percent}>
            <ProgressLabel className="min-w-0 break-all">
              {uploadProgress.name}
            </ProgressLabel>
            <ProgressValue />
          </Progress>
          <p role="status" className="text-sm text-muted-foreground">
            {uploadProgress.saving ? 'サーバーに保存中…' : '送信中…'}
          </p>
        </div>
      )}
      {busy && !uploadProgress && <p role="status">処理中…</p>}
      {message && <p role="status">{message}</p>}
      {failure && (
        <p
          role="alert"
          className="whitespace-pre-line break-all text-sm text-destructive"
        >
          {failure}
        </p>
      )}
      {newFolder !== null && (
        <form
          className="flex flex-wrap items-end gap-2 rounded-lg border p-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (!unavailable) void createFolder(newFolder)
          }}
        >
          <label className="min-w-40 flex-1 space-y-1 text-sm">
            <span>フォルダ名</span>
            <Input
              autoFocus
              required
              disabled={unavailable}
              value={newFolder}
              onChange={(event) => setNewFolder(event.target.value)}
            />
          </label>
          <Button
            type="submit"
            size="sm"
            disabled={unavailable || !newFolder.trim()}
          >
            作成
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              setNewFolder(null)
              setFailure('')
            }}
          >
            キャンセル
          </Button>
        </form>
      )}
      {listingError && (
        <p role="alert" className="text-sm text-destructive">
          {listingError}
        </p>
      )}
      {!entries && !listingError && <p role="status">読み込み中…</p>}
      {entries && !deleting && (
        <p className="text-sm text-muted-foreground">
          ファイルを一覧にドロップしてアップロードできます。
        </p>
      )}
      <div
        className={draggingFiles ? 'rounded-lg ring-2 ring-primary' : undefined}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return
          event.preventDefault()
          event.dataTransfer.dropEffect =
            unavailable || !entries ? 'none' : 'copy'
          setDraggingFiles(!unavailable && Boolean(entries))
        }}
        onDragLeave={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            setDraggingFiles(false)
          }
        }}
        onDrop={dropFiles}
      >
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
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          disabled={unavailable}
                          aria-label={`${entry.name} の操作`}
                        >
                          <Ellipsis aria-hidden="true" />
                        </Button>
                      }
                    />
                    <DropdownMenuContent align="end">
                      {(['rename', 'copy', 'move'] as const).map((kind) => (
                        <DropdownMenuItem
                          key={kind}
                          onClick={() => chooseTransfer(entry, kind)}
                        >
                          {transferLabels[kind]}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={unavailable}
                    onClick={() =>
                      ask({
                        title: '削除',
                        name: entry.name,
                        description:
                          entry.type === 'directory'
                            ? 'フォルダ内のファイルとサブフォルダも削除されます。'
                            : undefined,
                        run: async () => {
                          const target = relative(entry.name)
                          const options =
                            entry.type === 'directory'
                              ? { recursive: 'true' }
                              : undefined
                          await api<void>(url(target, options), {
                            method: 'DELETE',
                          })
                          if (
                            editor?.path === target ||
                            editor?.path.startsWith(target + '/')
                          )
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
      </div>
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
      <dialog
        ref={transferDialog}
        aria-labelledby="file-transfer-title"
        onCancel={(event) => {
          if (busy) event.preventDefault()
        }}
        className="m-auto w-sm max-w-[calc(100%-2rem)] rounded-lg border bg-card p-5 text-card-foreground backdrop:bg-black/50"
      >
        {transfer && (
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault()
              if (!unavailable) void submitTransfer(transfer)
            }}
          >
            <h2 id="file-transfer-title" className="text-lg font-semibold">
              {transferLabels[transfer.kind]}
            </h2>
            <p className="break-all text-sm">{relative(transfer.entry.name)}</p>
            <label className="block space-y-1 text-sm">
              <span>
                {transfer.kind === 'rename' ? '新しい名前' : '宛先パス'}
              </span>
              <Input
                required
                autoFocus
                disabled={unavailable}
                value={transfer.destination}
                onChange={(event) =>
                  setTransfer({ ...transfer, destination: event.target.value })
                }
              />
              {transfer.kind !== 'rename' && (
                <span className="block text-muted-foreground">
                  ルートからの相対パスを、最後の名前まで入力してください。
                </span>
              )}
            </label>
            {transferError && (
              <p role="alert" className="text-sm text-destructive">
                {transferError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => transferDialog.current?.close()}
              >
                キャンセル
              </Button>
              <Button
                type="submit"
                disabled={unavailable || !transfer.destination.trim()}
              >
                {transferLabels[transfer.kind]}
              </Button>
            </div>
          </form>
        )}
      </dialog>
      <dialog
        ref={dialog}
        aria-labelledby="file-confirm-title"
        className="m-auto w-sm max-w-[calc(100%-2rem)] rounded-lg border bg-card p-5 text-card-foreground backdrop:bg-black/50"
      >
        <h2 id="file-confirm-title" className="text-lg font-semibold">
          {confirm?.title}
        </h2>
        <p className="my-4 break-all">{confirm?.name}</p>
        {confirm?.description && (
          <p className="my-4 text-sm">{confirm.description}</p>
        )}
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
