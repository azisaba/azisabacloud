import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { createFileRoute, getRouteApi } from '@tanstack/react-router'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import {
  ApiError,
  api,
  currentUser,
  errorMessage,
  jsonBody,
  notifySessionEnded,
} from '#/lib/api'
import type { Server } from '#/lib/api'
import { readLogs } from '#/lib/log-stream'
import { ServerActions } from '#/components/server-actions'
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
      <ServerActions />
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
  const [status, setStatus] = useState('')
  const [active, setActive] = useState(false)
  const output = useRef<HTMLDivElement>(null)
  const terminal = useRef<Terminal | null>(null)

  useEffect(() => {
    const host = output.current
    if (!host) return
    const term = new Terminal({
      disableStdin: true,
      convertEol: true,
      scrollback: 2000,
      fontFamily: 'ui-monospace, monospace',
      fontSize: 12,
      cursorInactiveStyle: 'none',
      theme: { background: '#111827', foreground: '#e5e7eb' },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    terminal.current = term
    fit.fit()
    const observer = new ResizeObserver(() => fit.fit())
    observer.observe(host)
    return () => {
      observer.disconnect()
      terminal.current = null
      term.dispose()
    }
  }, [])

  useEffect(() => {
    const term = terminal.current
    if (!eligible || !term) return
    const controller = new AbortController()
    setActive(true)
    setStatus('ログに接続中…')
    term.reset()
    term.write('\x1b[?25l')
    async function connect(logTerminal: Terminal) {
      try {
        await readLogs(
          server.id,
          controller.signal,
          () => setStatus('接続済み'),
          (newLines) => {
            const { signal } = controller
            if (signal.aborted || !newLines.length) return
            return new Promise<void>((resolve) => {
              const done = () => {
                signal.removeEventListener('abort', done)
                resolve()
              }
              signal.addEventListener('abort', done, { once: true })
              logTerminal.write(newLines.join('\n') + '\n', done)
            })
          },
        )
        if (controller.signal.aborted) return
        const user = await currentUser(controller.signal)
        controller.signal.throwIfAborted()
        if (!user) notifySessionEnded()
        setStatus('ログ配信が終了しました。')
      } catch (error) {
        if (controller.signal.aborted) return
        if (!(error instanceof ApiError)) {
          const user = await currentUser(controller.signal).catch(
            () => undefined,
          )
          if (user === null) notifySessionEnded()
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
    void connect(term)
    return () => controller.abort()
  }, [eligible, server.id, attempt])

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
      <div className="min-w-0 rounded-lg border bg-[#111827] p-3">
        <div
          ref={output}
          role="region"
          aria-label="Minecraft ログ"
          className="h-96 min-w-0"
        />
      </div>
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
