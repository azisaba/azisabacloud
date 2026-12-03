import { createContext, useContext, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useRouter } from '@tanstack/react-router'
import { useOperations } from '#/components/operations'
import { Button } from '#/components/ui/button'
import { Spinner } from '#/components/ui/spinner'
import { api, errorMessage } from '#/lib/api'
import type { Container } from '#/lib/api'

type ContainerAction = 'start' | 'stop' | 'restart' | 'delete'
const labels = {
  start: '起動',
  stop: '停止',
  restart: '再起動',
  delete: '削除',
}

const ActionContext = createContext<{
  container: Container
  locked: boolean
  canDelete: boolean
  sending: ContainerAction | null
  failure: string
  change: (action: ContainerAction) => Promise<void>
} | null>(null)

export function ContainerActionProvider({
  container,
  children,
}: {
  container: Container
  children: ReactNode
}) {
  const router = useRouter()
  const { track, entries } = useOperations()
  const [sending, setSending] = useState<ContainerAction | null>(null)
  const [failure, setFailure] = useState('')
  const requestInProgress = useRef(false)
  const inProgress =
    sending !== null ||
    ['provisioning', 'starting', 'stopping', 'deleting'].includes(
      container.observedState,
    ) ||
    entries.some(
      (entry) =>
        entry.containerId === container.id &&
        ['pending', 'running'].includes(entry.state),
    )

  const locked = inProgress || container.desiredState === 'deleting'
  const canDelete = !inProgress

  async function change(action: ContainerAction) {
    if (
      (action === 'delete' ? !canDelete : locked) ||
      requestInProgress.current
    )
      return
    requestInProgress.current = true
    setSending(action)
    setFailure('')
    try {
      const base = `/containers/${container.id}`
      const { operationId } = await api<{ operationId: string }>(
        action === 'delete' ? base : `${base}/${action}`,
        {
          method: action === 'delete' ? 'DELETE' : 'POST',
        },
      )
      track({
        id: operationId,
        kind: action,
        name: container.name,
        containerId: container.id,
      })
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      await router.invalidate().finally(() => {
        requestInProgress.current = false
        setSending(null)
      })
    }
  }

  return (
    <ActionContext.Provider
      value={{ container, locked, canDelete, sending, failure, change }}
    >
      {children}
    </ActionContext.Provider>
  )
}

export function useContainerActions() {
  const value = useContext(ActionContext)
  if (!value) throw new Error('Container action provider is missing')
  return value
}

export function ContainerActions({
  showDelete = false,
}: {
  showDelete?: boolean
}) {
  const { container, locked, canDelete, sending, failure, change } =
    useContainerActions()
  const dialog = useRef<HTMLDialogElement>(null)
  const running = container.observedState === 'running'
  const canStart =
    container.observedState === 'stopped' ||
    (container.observedState === 'error' &&
      container.desiredState === 'running')
  const actions = [
    { action: 'start', enabled: canStart },
    { action: 'stop', enabled: running || container.observedState === 'error' },
    {
      action: 'restart',
      enabled: running && container.desiredState === 'running',
    },
  ] as const

  return (
    <div className="space-y-2">
      <div
        className="flex flex-wrap gap-2"
        role="group"
        aria-label="コンテナ操作"
      >
        {actions.map(({ action, enabled }) => (
          <Button
            key={action}
            variant={action === 'start' ? 'default' : 'outline'}
            disabled={locked || !enabled}
            aria-busy={sending === action}
            onClick={() => void change(action)}
          >
            {sending === action && <Spinner aria-hidden="true" />}
            {labels[action]}
          </Button>
        ))}
        {showDelete && (
          <Button
            variant="destructive"
            disabled={!canDelete}
            aria-busy={sending === 'delete'}
            onClick={() => dialog.current?.showModal()}
          >
            {sending === 'delete' && <Spinner aria-hidden="true" />}
            {labels.delete}
          </Button>
        )}
      </div>
      {failure && (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      )}
      {showDelete && (
        <dialog
          ref={dialog}
          aria-labelledby="delete-title"
          className="m-auto w-sm max-w-[calc(100%-2rem)] rounded-lg border bg-card p-5 text-card-foreground backdrop:bg-black/50"
        >
          <h2 id="delete-title" className="text-lg font-semibold">
            コンテナを削除
          </h2>
          <p className="my-4 break-all">
            「{container.name}」の永続ボリュームのファイルと専用 DB
            のデータも削除されます。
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
      )}
    </div>
  )
}
