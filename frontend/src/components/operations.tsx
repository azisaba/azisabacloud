import { createContext, useContext, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Popover } from '@base-ui/react/popover'
import { Link, useRouter } from '@tanstack/react-router'
import { Bell } from 'lucide-react'
import { ApiError, api, errorMessage } from '#/lib/api'
import type { DatabaseSlot, Operation, OperationKind } from '#/lib/api'
import { useIsMobile } from '#/hooks/use-mobile'
import { Button } from '#/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '#/components/ui/sheet'

type Accepted = {
  id: string
  name: string
  kind: OperationKind
  containerId?: string
  slot?: DatabaseSlot
}
type Entry = Accepted & {
  receivedAt: string
  state: Operation['state'] | 'unavailable'
  message?: string
  toastShown?: boolean
}

const Operations = createContext<{
  entries: Array<Entry>
  track: (operation: Accepted) => void
} | null>(null)

export function useOperations() {
  const context = useContext(Operations)
  if (!context) throw new Error('Operations provider is missing')
  return context
}

const labels = {
  create: '作成',
  start: '起動',
  stop: '停止',
  restart: '再起動',
  delete: '削除',
  database: 'DB 有効化',
}

function pending(entry: Entry) {
  return entry.state === 'pending' || entry.state === 'running'
}

function restore(
  key: string,
  storage: 'localStorage' | 'sessionStorage' = 'localStorage',
): Array<Entry> {
  try {
    const value = JSON.parse(window[storage].getItem(key) ?? '[]')
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

export function OperationProvider({
  userId,
  children,
}: {
  userId: string
  children: ReactNode
}) {
  const key = `azisabacloud:operations:${userId}`
  const router = useRouter()
  const [entries, setEntries] = useState(() => {
    const saved = restore(key)
    const ids = new Set(saved.map((entry) => entry.id))
    return [
      ...saved,
      ...restore(key, 'sessionStorage').filter((entry) => !ids.has(entry.id)),
    ]
  })
  const [toasts, setToasts] = useState<Array<Entry>>([])
  const latest = useRef(entries)
  const kick = useRef<() => void>(() => {})

  function commit(entry: Entry) {
    const combined = new Map(latest.current.map((item) => [item.id, item]))
    for (const item of restore(key)) combined.set(item.id, item)
    const saved = combined.get(entry.id)
    if (!saved || pending(saved)) combined.set(entry.id, entry)
    let finished = 0
    latest.current = [...combined.values()]
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
      .filter((item) => pending(item) || ++finished <= 20)
    try {
      localStorage.setItem(key, JSON.stringify(latest.current))
      sessionStorage.removeItem(key)
    } catch {
      // Progress is still available in the current page.
    }
    setEntries(latest.current)
  }

  useEffect(() => {
    // Preserve notifications from before local storage was introduced.
    try {
      if (sessionStorage.getItem(key) !== null) {
        localStorage.setItem(key, JSON.stringify(latest.current))
        sessionStorage.removeItem(key)
      }
    } catch {
      // Storage may be unavailable in a restricted browser context.
    }

    const controller = new AbortController()
    const fetching = new Set<string>()

    function poll() {
      for (const entry of latest.current) {
        if (!pending(entry) || fetching.has(entry.id)) continue
        fetching.add(entry.id)
        void refresh(entry)
      }
    }

    async function refresh(entry: Entry) {
      try {
        const operation = await api<Operation>(`/operations/${entry.id}`, {
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        const next: Entry = {
          ...entry,
          containerId: operation.containerId,
          state: operation.state,
          message: operation.failureReason ?? undefined,
        }
        const showToast = !pending(next) && !entry.toastShown
        if (showToast) next.toastShown = true
        commit(next)
        if (!pending(next)) {
          if (showToast) setToasts((items) => [...items, next])
          const path = router.state.location.pathname.split('/')
          if (
            next.kind === 'delete' &&
            next.state === 'succeeded' &&
            path[1] === 'containers' &&
            path[2] === next.containerId
          ) {
            await router.navigate({
              to: '/containers',
              replace: true,
              ignoreBlocker: true,
            })
          }
          await router.invalidate()
        }
      } catch (error) {
        if (
          controller.signal.aborted ||
          (error instanceof ApiError && error.status === 401)
        )
          return
        const terminal =
          error instanceof ApiError && [403, 404].includes(error.status)
        commit({
          ...entry,
          state: terminal ? 'unavailable' : entry.state,
          message: terminal
            ? errorMessage(error)
            : '進捗を取得できません。再取得しています。',
        })
      } finally {
        fetching.delete(entry.id)
      }
    }

    kick.current = poll
    poll()
    const timer = window.setInterval(poll, 2_000)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      kick.current = () => {}
    }
  }, [key, router])

  function track(operation: Accepted) {
    if (latest.current.some((entry) => entry.id === operation.id)) return
    commit({
      ...operation,
      state: 'pending',
      receivedAt: new Date().toISOString(),
    })
    kick.current()
  }

  return (
    <Operations.Provider value={{ entries, track }}>
      {children}
      <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex max-w-[calc(100vw-2rem)] flex-col gap-2">
        {toasts.map((entry) => (
          <ResultToast
            key={entry.id}
            entry={entry}
            onDismiss={() =>
              setToasts((items) => items.filter((item) => item.id !== entry.id))
            }
          />
        ))}
      </div>
    </Operations.Provider>
  )
}

function ResultToast({
  entry,
  onDismiss,
}: {
  entry: Entry
  onDismiss: () => void
}) {
  const dismiss = useRef(onDismiss)
  useEffect(() => {
    dismiss.current = onDismiss
  }, [onDismiss])
  useEffect(() => {
    const timer = window.setTimeout(() => dismiss.current(), 7_000)
    return () => window.clearTimeout(timer)
  }, [])
  return (
    <div
      role={entry.state === 'failed' ? 'alert' : 'status'}
      className="pointer-events-auto flex items-center gap-3 rounded-lg border bg-popover p-3 text-sm shadow-lg"
    >
      <span>
        {entry.name}の{labels[entry.kind]}
        {entry.state === 'failed' ? 'に失敗しました' : 'が完了しました'}
      </span>
      <Button size="sm" variant="ghost" onClick={onDismiss}>
        閉じる
      </Button>
    </div>
  )
}

export function OperationBell() {
  const { entries } = useOperations()
  const mobile = useIsMobile()
  const [open, setOpen] = useState(false)
  const hasPending = entries.some(pending)
  const trigger = (
    <Button
      variant="ghost"
      size="icon"
      aria-label={hasPending ? '操作通知、処理中' : '操作通知'}
      className="relative"
    >
      <Bell aria-hidden="true" />
      {hasPending && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 rounded-full border-2 border-primary/25 border-t-primary motion-safe:animate-spin"
        />
      )}
    </Button>
  )
  const items = (
    <div className="max-h-[60vh] overflow-auto">
      {!entries.length && (
        <p className="p-4 text-sm text-muted-foreground">
          操作通知はありません。
        </p>
      )}
      <ul className="divide-y">
        {entries.map((entry) => (
          <li key={entry.id} className="space-y-1 p-4 text-sm">
            <p className="break-all font-medium">
              {entry.name} · {entry.slot?.toUpperCase()} {labels[entry.kind]}
            </p>
            <p className="text-muted-foreground">
              {pending(entry)
                ? '処理中'
                : {
                    succeeded: '完了',
                    failed: '失敗',
                    unavailable: '取得不可',
                  }[entry.state as 'succeeded' | 'failed' | 'unavailable']}
              {' · '}
              {new Date(entry.receivedAt).toLocaleString('ja-JP')}
            </p>
            {entry.message && <p className="break-all">{entry.message}</p>}
            {entry.kind === 'create' &&
              entry.state === 'succeeded' &&
              entry.containerId && (
                <Link
                  className="underline"
                  to="/containers/$containerId"
                  params={{ containerId: entry.containerId }}
                  onClick={() => setOpen(false)}
                >
                  コンテナを開く
                </Link>
              )}
          </li>
        ))}
      </ul>
    </div>
  )

  return mobile ? (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger render={trigger} />
      <SheetContent>
        <SheetHeader>
          <SheetTitle>操作通知</SheetTitle>
        </SheetHeader>
        {items}
      </SheetContent>
    </Sheet>
  ) : (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger render={trigger} />
      <Popover.Portal>
        <Popover.Positioner align="end" sideOffset={8} className="z-40">
          <Popover.Popup className="w-92 max-w-[calc(100vw-2rem)] rounded-lg border bg-popover text-popover-foreground shadow-lg">
            <Popover.Title className="border-b px-4 py-3 font-semibold">
              操作通知
            </Popover.Title>
            {items}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}
