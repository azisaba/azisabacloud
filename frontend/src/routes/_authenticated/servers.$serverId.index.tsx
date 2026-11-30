import { useRef, useState } from 'react'
import { createFileRoute, getRouteApi, useRouter } from '@tanstack/react-router'
import { JvmOptions } from '#/components/jvm-options'
import { Button } from '#/components/ui/button'
import { useOperations } from '#/components/operations'
import { serverStateLabels } from '#/lib/server-state'
import { api, errorMessage } from '#/lib/api'

export const Route = createFileRoute('/_authenticated/servers/$serverId/')({
  component: Overview,
})

const detail = getRouteApi('/_authenticated/servers/$serverId')

function Overview() {
  const server = detail.useLoaderData()
  const router = useRouter()
  const { track, entries } = useOperations()
  const [sending, setSending] = useState(false)
  const [message, setMessage] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const busy =
    sending ||
    entries.some(
      (entry) =>
        entry.serverId === server.id &&
        ['pending', 'running'].includes(entry.state),
    )
  const transition = [
    'provisioning',
    'starting',
    'stopping',
    'deleting',
  ].includes(server.observedState)

  async function change(kind: 'start' | 'stop' | 'delete') {
    setSending(true)
    setMessage('')
    try {
      const base = `/servers/${server.id}`
      const { operationId } = await api<{ operationId: string }>(
        kind === 'delete' ? base : `${base}/${kind}`,
        {
          method: kind === 'delete' ? 'DELETE' : 'POST',
        },
      )
      track({ id: operationId, kind, name: server.name, serverId: server.id })
    } catch (error) {
      setMessage(errorMessage(error))
    } finally {
      await router.invalidate()
      setSending(false)
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(server.velocityName)
      setMessage('Velocity 登録名をコピーしました。')
    } catch {
      setMessage('コピーできませんでした。')
    }
  }

  return (
    <div className="space-y-5">
      <dl className="grid gap-4 rounded-lg border p-4 sm:grid-cols-2">
        <div>
          <dt className="text-sm text-muted-foreground">現在の状態</dt>
          <dd>{serverStateLabels[server.observedState]}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted-foreground">要求された状態</dt>
          <dd>{serverStateLabels[server.desiredState]}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted-foreground">Minecraft</dt>
          <dd>{server.minecraftVersion}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted-foreground">Velocity 登録名</dt>
          <dd className="break-all">
            <code>{server.velocityName}</code>{' '}
            <Button size="sm" variant="ghost" onClick={() => void copy()}>
              コピー
            </Button>
          </dd>
        </div>
      </dl>
      <JvmOptions
        key={server.id}
        serverId={server.id}
        disabled={busy || transition || server.desiredState === 'deleting'}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={
            busy ||
            transition ||
            server.desiredState === 'deleting' ||
            !(
              server.observedState === 'stopped' ||
              (server.observedState === 'error' &&
                server.desiredState === 'running')
            )
          }
          onClick={() => void change('start')}
        >
          起動
        </Button>
        <Button
          variant="outline"
          disabled={
            busy ||
            transition ||
            server.desiredState === 'deleting' ||
            !(
              server.observedState === 'running' ||
              server.observedState === 'error'
            )
          }
          onClick={() => void change('stop')}
        >
          停止
        </Button>
        <Button
          variant="destructive"
          disabled={busy || transition}
          onClick={() => dialog.current?.showModal()}
        >
          削除
        </Button>
      </div>
      {sending && <p role="status">送信中…</p>}
      {message && <p role="status">{message}</p>}
      <dialog
        ref={dialog}
        aria-labelledby="delete-title"
        className="m-auto w-sm max-w-[calc(100%-2rem)] rounded-lg border bg-card p-5 text-card-foreground backdrop:bg-black/50"
      >
        <h2 id="delete-title" className="text-lg font-semibold">
          サーバーを削除
        </h2>
        <p className="my-4 break-all">
          「{server.name}」のゲームファイルと専用 DB のデータも削除されます。
        </p>
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            onClick={() => dialog.current?.close()}
            autoFocus
          >
            キャンセル
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              dialog.current?.close()
              void change('delete')
            }}
          >
            削除する
          </Button>
        </div>
      </dialog>
    </div>
  )
}
