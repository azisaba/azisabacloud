import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { createFileRoute, getRouteApi } from '@tanstack/react-router'
import { ApiError, api, currentUser, errorMessage, jsonBody } from '#/lib/api'
import type { Server } from '#/lib/api'
import { readLogs } from '#/lib/log-stream'
import { Button } from '#/components/ui/button'
import { Input } from '#/components/ui/input'

export const Route = createFileRoute(
  '/_authenticated/servers/$serverId/console',
)({ component: ConsolePage })
const detail = getRouteApi('/_authenticated/servers/$serverId')

function ConsolePage() {
  const server = detail.useLoaderData()
  return (
    <div className="space-y-5" key={server.id}>
      <Logs server={server} />
      <Commands server={server} />
    </div>
  )
}

function Logs({ server }: { server: Server }) {
  const eligible =
    server.desiredState !== 'deleting' &&
    ['starting', 'running', 'stopping', 'error'].includes(server.observedState)
  const [attempt, setAttempt] = useState(0)
  const [lines, setLines] = useState<Array<string>>([])
  const [status, setStatus] = useState('')
  const [active, setActive] = useState(false)
  const output = useRef<HTMLPreElement>(null)
  const follow = useRef(true)

  useEffect(() => {
    if (!eligible) return
    const controller = new AbortController()
    setActive(true)
    setStatus('ログに接続中…')
    setLines([])
    follow.current = true
    async function connect() {
      try {
        await readLogs(
          server.id,
          controller.signal,
          () => setStatus('接続中'),
          (newLines) => {
            setLines((previous) => [...previous, ...newLines].slice(-2000))
          },
        )
        if (controller.signal.aborted) return
        if (!(await currentUser(controller.signal)))
          window.dispatchEvent(new Event('azisabacloud:unauthorized'))
        setStatus('ログ配信が終了しました。')
      } catch (error) {
        if (controller.signal.aborted) return
        if (!(error instanceof ApiError)) {
          const user = await currentUser(controller.signal).catch(
            () => undefined,
          )
          if (user === null)
            window.dispatchEvent(new Event('azisabacloud:unauthorized'))
        }
        setStatus(
          error instanceof ApiError && error.status === 409
            ? 'ログを取得できる Pod がありません。'
            : errorMessage(error),
        )
      } finally {
        if (!controller.signal.aborted) setActive(false)
      }
    }
    void connect()
    return () => controller.abort()
  }, [eligible, server.id, attempt])

  useLayoutEffect(() => {
    const pre = output.current
    if (pre && follow.current) pre.scrollTop = pre.scrollHeight
  }, [lines])

  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">ライブログ</h2>
        <Button
          size="sm"
          variant="outline"
          disabled={!eligible || active}
          onClick={() => setAttempt((value) => value + 1)}
        >
          再接続
        </Button>
      </div>
      <p role="status" className="text-sm text-muted-foreground">
        {eligible ? status : '現在ログを取得できません。'}
      </p>
      <pre
        tabIndex={0}
        aria-label="Minecraft ログ"
        ref={output}
        onScroll={(event) => {
          const pre = event.currentTarget
          follow.current =
            pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24
        }}
        className="h-96 overflow-auto rounded-lg border bg-muted p-3 font-mono text-xs leading-relaxed"
      >
        {lines.join('\n')}
      </pre>
    </section>
  )
}

function Commands({ server }: { server: Server }) {
  const [command, setCommand] = useState('')
  const [result, setResult] = useState<string>()
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const running =
    server.desiredState === 'running' && server.observedState === 'running'

  async function send(event: FormEvent) {
    event.preventDefault()
    if (!running || sending) return
    setError('')
    setResult(undefined)
    if (
      !command.trim() ||
      /[\r\n\0]/.test(command) ||
      new TextEncoder().encode(command).length > 1400
    ) {
      setError(
        '改行や NUL を含まない1,400バイト以下のコマンドを入力してください。',
      )
      return
    }
    setSending(true)
    try {
      const reply = await api<{ result: string }>(
        `/servers/${server.id}/commands`,
        jsonBody({ command }),
      )
      setResult(reply.result)
      setCommand('')
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setSending(false)
    }
  }

  return (
    <section className="space-y-2">
      <h2 className="font-semibold">RCON</h2>
      <form onSubmit={(event) => void send(event)} className="flex gap-2">
        <Input
          aria-label="コマンド"
          value={command}
          disabled={!running || sending}
          onChange={(event) => setCommand(event.target.value)}
          placeholder="Minecraft コマンド"
        />
        <Button disabled={!running || sending} type="submit">
          {sending ? '送信中…' : '送信'}
        </Button>
      </form>
      {!running && (
        <p className="text-sm text-muted-foreground">
          コマンドはサーバーの稼働中に送信できます。
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {result !== undefined && (
        <pre
          aria-label="コマンドの結果"
          className="whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-sm"
        >
          {result || 'コマンドが完了しました。'}
        </pre>
      )}
    </section>
  )
}
