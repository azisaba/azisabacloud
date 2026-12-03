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
import type { Container } from '#/lib/api'
import { readLogs } from '#/lib/log-stream'
import { ContainerActions } from '#/components/container-actions'
import { Button } from '#/components/ui/button'
import { Input } from '#/components/ui/input'

export const Route = createFileRoute(
  '/_authenticated/containers/$containerId/console',
)({ component: ConsolePage })
const detail = getRouteApi('/_authenticated/containers/$containerId')

function ConsolePage() {
  const container = detail.useLoaderData()
  return (
    <div className="space-y-5" key={container.id}>
      <ContainerActions />
      <Logs container={container} />
      {container.capabilities.includes('console') && (
        <Commands container={container} />
      )}
    </div>
  )
}

function Logs({ container }: { container: Container }) {
  const eligible =
    container.desiredState !== 'deleting' &&
    ['starting', 'running', 'stopping', 'error'].includes(
      container.observedState,
    )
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
    const { signal } = controller
    const maxRetries = 5
    let retryTimer: ReturnType<typeof setTimeout> | undefined

    async function connect(logTerminal: Terminal, retries: number) {
      let failure = 'ログ配信が終了しました。'
      let retryable = true
      const connection = { opened: false }
      try {
        await readLogs(
          container.id,
          signal,
          () => {
            if (signal.aborted) return
            connection.opened = true
            // The container sends its recent log history again on every connection.
            logTerminal.reset()
            logTerminal.write('\x1b[?25l')
            setStatus('接続済み')
          },
          (newLines) => {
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
      } catch (error) {
        if (signal.aborted) return
        failure =
          error instanceof ApiError && error.status === 409
            ? 'ログを取得できる Pod がありません。'
            : errorMessage(error)
        if (error instanceof ApiError) {
          retryable =
            error.status >= 500 || [408, 409, 429].includes(error.status)
        }
      }

      if (signal.aborted) return
      if (retryable) {
        const user = await currentUser(signal).catch(() => undefined)
        if (controller.signal.aborted) return
        if (user === null) {
          notifySessionEnded()
          return
        }
        // The server ends streams periodically; a stream that connected
        // successfully starts a new series of retries.
        if (connection.opened) retries = 0
        if (retries < maxRetries) {
          const nextRetry = retries + 1
          setStatus(
            `ログが切断されました。再接続を試みます（${nextRetry}/${maxRetries}）…`,
          )
          retryTimer = setTimeout(() => {
            if (!signal.aborted) void connect(logTerminal, nextRetry)
          }, 1000 * nextRetry)
          return
        }
        failure += ' 自動再接続を5回試みました。'
      }
      setStatus(failure)
      setActive(false)
    }

    void connect(term, 0)
    return () => {
      controller.abort()
      clearTimeout(retryTimer)
    }
  }, [eligible, container.id, attempt])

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
          aria-label="コンテナのログ"
          className="h-96 min-w-0"
        />
      </div>
    </section>
  )
}

function Commands({ container }: { container: Container }) {
  const [command, setCommand] = useState('')
  const [result, setResult] = useState<string>()
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const running =
    container.desiredState === 'running' &&
    container.observedState === 'running'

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
        `/containers/${container.id}/console`,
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
      <h2 className="font-semibold">コマンド</h2>
      <form onSubmit={(event) => void send(event)} className="flex gap-2">
        <Input
          aria-label="コマンド"
          value={command}
          disabled={!running || sending}
          onChange={(event) => setCommand(event.target.value)}
          placeholder={container.minecraft ? 'Minecraft コマンド' : 'コマンド'}
        />
        <Button disabled={!running || sending} type="submit">
          {sending ? '送信中…' : '送信'}
        </Button>
      </form>
      {!running && (
        <p className="text-sm text-muted-foreground">
          コマンドはコンテナの稼働中に送信できます。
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
