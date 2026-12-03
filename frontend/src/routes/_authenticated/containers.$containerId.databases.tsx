import { useEffect, useRef, useState } from 'react'
import { createFileRoute, getRouteApi, useRouter } from '@tanstack/react-router'
import { api, errorMessage } from '#/lib/api'
import type {
  Catalog,
  Databases,
  DatabaseSelection,
  DatabaseSlot,
  DatabaseStatus,
  Container,
} from '#/lib/api'
import { Button } from '#/components/ui/button'
import {
  DatabaseFields,
  databaseInput,
  engineNames,
} from '#/components/database-fields'
import { useOperations } from '#/components/operations'
import { useIdempotentPost } from '#/hooks/use-idempotent-post'

export const Route = createFileRoute(
  '/_authenticated/containers/$containerId/databases',
)({
  loader: async ({ params, abortController }) => {
    const signal = abortController.signal
    const [databases, catalog] = await Promise.all([
      api<Databases>(`/containers/${params.containerId}/databases`, { signal }),
      api<Catalog>('/catalog', { signal }),
    ])
    return { databases, catalog }
  },
  component: DatabasePage,
})

const detail = getRouteApi('/_authenticated/containers/$containerId')
const states = {
  disabled: '無効',
  provisioning: '払い出し中',
  ready: '利用可能',
  error: '異常',
}

function DatabasePage() {
  const container = detail.useLoaderData()
  const { databases, catalog } = Route.useLoaderData()
  const { entries } = useOperations()
  const busy =
    container.desiredState === 'deleting' ||
    ['provisioning', 'starting', 'stopping', 'deleting'].includes(
      container.observedState,
    ) ||
    entries.some(
      (entry) =>
        entry.containerId === container.id &&
        ['pending', 'running'].includes(entry.state),
    )

  return (
    <div className="grid max-w-4xl gap-4 lg:grid-cols-2">
      {(['sql', 'redis'] as const).map((slot) => (
        <DatabaseCard
          key={container.id + slot}
          container={container}
          slot={slot}
          status={databases[slot]}
          catalog={catalog}
          busy={busy}
        />
      ))}
    </div>
  )
}

function DatabaseCard({
  container,
  slot,
  status,
  catalog,
  busy,
}: {
  container: Container
  slot: DatabaseSlot
  status: DatabaseStatus
  catalog: Catalog
  busy: boolean
}) {
  const { track } = useOperations()
  const router = useRouter()
  const post = useIdempotentPost()
  const [selection, setSelection] = useState<DatabaseSelection>({
    engine: slot === 'sql' ? 'mysql' : 'redis',
  })
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState('')
  const [showConnection, setShowConnection] = useState(false)
  const path = `/containers/${container.id}/databases/${slot}`

  async function enable() {
    if (
      busy ||
      sending ||
      (status.state !== 'disabled' && status.state !== 'error')
    )
      return
    setFailure('')
    const input =
      status.state === 'error'
        ? { engine: status.engine, image: status.image }
        : databaseInput(selection, catalog)
    if (!input) {
      setFailure('イメージ指定を確認してください。')
      return
    }
    setSending(true)
    try {
      const { operationId } = await post(path, input)
      track({
        id: operationId,
        kind: 'database',
        containerId: container.id,
        name: container.name,
        slot,
      })
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      await router.invalidate()
      setSending(false)
    }
  }

  return (
    <section className="min-w-0 space-y-4 rounded-lg border p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold">{slot === 'sql' ? 'SQL' : 'Redis'}</h2>
        <span className="rounded-full bg-muted px-2 py-1 text-xs">
          {states[status.state]}
        </span>
      </div>
      {status.state === 'disabled' ? (
        <fieldset disabled={busy || sending}>
          <DatabaseFields
            slot={slot}
            selection={selection}
            catalog={catalog}
            onChange={setSelection}
          />
        </fieldset>
      ) : (
        <p className="break-all text-sm">
          {engineNames[status.engine]} · <code>{status.image}</code>
        </p>
      )}
      {(status.state === 'disabled' || status.state === 'error') && (
        <Button disabled={busy || sending} onClick={() => void enable()}>
          {sending ? '送信中…' : status.state === 'error' ? '再試行' : '有効化'}
        </Button>
      )}
      {status.state === 'ready' &&
        container.desiredState !== 'deleting' &&
        (showConnection ? (
          <Connection
            path={path + '/connection'}
            close={() => setShowConnection(false)}
          />
        ) : (
          <Button variant="outline" onClick={() => setShowConnection(true)}>
            接続情報を表示
          </Button>
        ))}
      {failure && (
        <p className="text-sm text-destructive" role="alert">
          {failure}
        </p>
      )}
    </section>
  )
}

type ConnectionInfo = {
  engine: DatabaseSelection['engine']
  host: string
  port: number
  username: string
  database: string | number
  password: string
}

function Connection({ path, close }: { path: string; close: () => void }) {
  const [data, setData] = useState<ConnectionInfo>()
  const [failure, setFailure] = useState('')
  const [visible, setVisible] = useState(false)
  const [message, setMessage] = useState('')
  const [attempt, setAttempt] = useState(0)
  const controllerRef = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    controllerRef.current = controller
    void api<ConnectionInfo>(path, {
      signal: controller.signal,
      cache: 'no-store',
    }).then(
      (result) => {
        if (!controller.signal.aborted) setData(result)
      },
      (error) => {
        if (!controller.signal.aborted) setFailure(errorMessage(error))
      },
    )
    return () => controller.abort()
  }, [path, attempt])

  async function copy() {
    if (!data) return
    try {
      await navigator.clipboard.writeText(data.password)
      setMessage('パスワードをコピーしました。')
    } catch {
      setMessage('コピーできませんでした。')
    }
  }

  return (
    <div className="space-y-3 rounded-md bg-muted p-3 text-sm">
      <p>接続先はクラスタ内部です。</p>
      {failure ? (
        <div className="space-y-2">
          <p role="alert" className="text-destructive">
            {failure}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setFailure('')
              setAttempt((value) => value + 1)
            }}
          >
            再試行
          </Button>
        </div>
      ) : !data ? (
        <p role="status">接続情報を取得中…</p>
      ) : (
        <dl className="space-y-2 break-all">
          <div>
            <dt>製品</dt>
            <dd>{engineNames[data.engine]}</dd>
          </div>
          <div>
            <dt>ホスト</dt>
            <dd>
              <code>{data.host}</code>
            </dd>
          </div>
          <div>
            <dt>ポート</dt>
            <dd>{data.port}</dd>
          </div>
          <div>
            <dt>ユーザー名</dt>
            <dd>
              <code>{data.username}</code>
            </dd>
          </div>
          <div>
            <dt>DB 名または番号</dt>
            <dd>
              <code>{data.database}</code>
            </dd>
          </div>
          <div>
            <dt>パスワード</dt>
            <dd>{visible ? <code>{data.password}</code> : '••••••••'}</dd>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setVisible((value) => !value)}
            >
              {visible ? '伏せる' : '表示する'}
            </Button>
            <Button variant="outline" size="sm" onClick={() => void copy()}>
              コピー
            </Button>
          </div>
        </dl>
      )}
      {message && <p role="status">{message}</p>}
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          controllerRef.current?.abort()
          close()
        }}
      >
        閉じる
      </Button>
    </div>
  )
}
