import { useEffect, useState } from 'react'
import {
  Link,
  Outlet,
  createFileRoute,
  redirect,
  useMatch,
  useMatches,
  useRouter,
} from '@tanstack/react-router'
import { Box, ChevronDown, Menu, X } from 'lucide-react'
import { OperationBell, OperationProvider } from '#/components/operations'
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
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '#/components/ui/collapsible'
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '#/components/ui/sheet'
import { api, notifySessionEnded, sessionUser, errorMessage } from '#/lib/api'
import type { Container as ContainerRecord } from '#/lib/api'

export const Route = createFileRoute('/_authenticated')({
  beforeLoad: async ({ abortController }) => {
    const user = await sessionUser(abortController.signal)
    if (!user) throw redirect({ to: '/' })
    return { user }
  },
  component: AuthenticatedLayout,
})

function AuthenticatedLayout() {
  const { user } = Route.useRouteContext()
  const router = useRouter()
  const [ended, setEnded] = useState(false)
  const [failure, setFailure] = useState('')
  const [signingOut, setSigningOut] = useState(false)

  useEffect(() => {
    function endSession() {
      setEnded(true)
      void router.navigate({ to: '/', replace: true, ignoreBlocker: true })
    }
    window.addEventListener('azisabacloud:unauthorized', endSession)
    return () =>
      window.removeEventListener('azisabacloud:unauthorized', endSession)
  }, [router])

  async function logout() {
    setSigningOut(true)
    setFailure('')
    try {
      await api<void>('/auth/logout', { method: 'POST' })
      notifySessionEnded()
    } catch (error) {
      setFailure(errorMessage(error))
      setSigningOut(false)
    }
  }

  if (ended) return null

  return (
    <OperationProvider userId={user.id} key={user.id}>
      <div className="flex min-h-svh flex-col">
        <header className="flex min-h-14 items-center gap-3 border-b px-4">
          <NavigationMenu />
          <PageBreadcrumb />
          <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-3">
            <OperationBell />
            <span
              className="max-w-20 truncate text-sm sm:max-w-40"
              title={user.username}
            >
              {user.username}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={signingOut}
              onClick={() => void logout()}
            >
              ログアウト
            </Button>
          </div>
        </header>
        {failure && (
          <p className="px-4 pt-3 text-destructive" role="alert">
            {failure}
          </p>
        )}
        <main className="min-w-0 p-4 sm:p-6">
          <Outlet />
        </main>
      </div>
    </OperationProvider>
  )
}

const pageLabels = new Map([
  ['/_authenticated/containers/new', 'コンテナを作成'],
  ['/_authenticated/containers/$containerId/console', 'コンソール'],
  ['/_authenticated/containers/$containerId/files', 'ファイル'],
  ['/_authenticated/containers/$containerId/databases', '専用 DB'],
  ['/_authenticated/containers/$containerId/settings', '設定'],
])

function PageBreadcrumb() {
  const container = useMatch({
    from: '/_authenticated/containers/$containerId',
    shouldThrow: false,
  })
  const page = useMatches({ select: (matches) => matches.at(-1)?.routeId })
  const leaf = page === undefined ? undefined : pageLabels.get(page)
  const serverName = container?.loaderData?.name ?? 'コンテナ詳細'

  return (
    <Breadcrumb aria-label="現在のページ" className="min-w-0 py-2">
      <BreadcrumbList>
        <BreadcrumbItem>
          {container || leaf ? (
            <BreadcrumbLink render={<Link to="/containers" />}>
              コンテナ一覧
            </BreadcrumbLink>
          ) : (
            <BreadcrumbPage>コンテナ一覧</BreadcrumbPage>
          )}
        </BreadcrumbItem>
        {container && (
          <>
            <BreadcrumbSeparator />
            <BreadcrumbItem className="min-w-0 max-w-full">
              {leaf ? (
                <BreadcrumbLink
                  className="truncate"
                  title={serverName}
                  render={
                    <Link
                      to="/containers/$containerId"
                      params={container.params}
                    />
                  }
                >
                  {serverName}
                </BreadcrumbLink>
              ) : (
                <BreadcrumbPage className="truncate" title={serverName}>
                  {serverName}
                </BreadcrumbPage>
              )}
            </BreadcrumbItem>
          </>
        )}
        {leaf && (
          <>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <BreadcrumbPage>{leaf}</BreadcrumbPage>
            </BreadcrumbItem>
          </>
        )}
      </BreadcrumbList>
    </Breadcrumb>
  )
}

function NavigationMenu() {
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [containers, setServers] = useState<Array<ContainerRecord>>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!open || !expanded) return
    const controller = new AbortController()
    void api<Array<ContainerRecord>>('/containers', {
      signal: controller.signal,
    }).then(
      (result) => {
        if (controller.signal.aborted) return
        setServers(result)
        setError('')
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(failure))
      },
    )
    return () => controller.abort()
  }, [open, expanded, attempt])

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label="ナビゲーションメニューを開く"
          />
        }
      >
        <Menu aria-hidden="true" />
      </SheetTrigger>
      <SheetContent
        side="left"
        showCloseButton={false}
        className="w-72 max-w-[85vw]"
      >
        <SheetHeader className="flex-row items-center gap-3 border-b p-3">
          <SheetClose
            render={
              <Button
                variant="ghost"
                size="icon"
                aria-label="ナビゲーションメニューを閉じる"
              />
            }
          >
            <X aria-hidden="true" />
          </SheetClose>
          <SheetTitle>AzisabaCloud</SheetTitle>
        </SheetHeader>
        <nav
          aria-label="メインナビゲーション"
          className="min-h-0 flex-1 overflow-y-auto p-3"
        >
          <Collapsible open={expanded} onOpenChange={setExpanded}>
            <div className="flex items-center gap-1">
              <Link
                to="/containers"
                activeOptions={{ exact: true }}
                onClick={() => setOpen(false)}
                className="flex min-w-0 flex-1 items-center gap-3 rounded-md px-3 py-2 text-sm font-medium hover:bg-muted data-[status=active]:bg-muted"
              >
                <Box className="size-4" aria-hidden="true" />
                コンテナ一覧
              </Link>
              <CollapsibleTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={
                      expanded ? 'コンテナを折りたたむ' : 'コンテナを展開する'
                    }
                  />
                }
              >
                <ChevronDown
                  aria-hidden="true"
                  className={expanded ? 'rotate-180' : undefined}
                />
              </CollapsibleTrigger>
            </div>
            <CollapsibleContent className="mt-1 ml-5 border-l pl-2">
              {error && (
                <div className="px-3 py-2">
                  <p role="alert" className="text-sm text-destructive">
                    {error}
                  </p>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setError('')
                      setAttempt((value) => value + 1)
                    }}
                  >
                    再試行
                  </Button>
                </div>
              )}
              {!containers && !error && (
                <p role="status" className="px-3 py-2 text-muted-foreground">
                  読み込み中…
                </p>
              )}
              {containers?.length === 0 && !error && (
                <p className="px-3 py-2 text-muted-foreground">
                  コンテナがありません。
                </p>
              )}
              {containers && containers.length > 0 && (
                <ul className="space-y-1">
                  {containers.map((container) => (
                    <li key={container.id}>
                      <Link
                        to="/containers/$containerId"
                        params={{ containerId: container.id }}
                        onClick={() => setOpen(false)}
                        className="block rounded-md px-3 py-2 text-sm wrap-anywhere hover:bg-muted data-[status=active]:bg-muted data-[status=active]:font-medium"
                      >
                        {container.name}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </CollapsibleContent>
          </Collapsible>
        </nav>
      </SheetContent>
    </Sheet>
  )
}
