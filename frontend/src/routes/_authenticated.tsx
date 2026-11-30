import { useEffect, useState } from 'react'
import {
  Link,
  Outlet,
  createFileRoute,
  redirect,
  useRouter,
} from '@tanstack/react-router'
import { Server } from 'lucide-react'
import { OperationBell, OperationProvider } from '#/components/operations'
import { Button } from '#/components/ui/button'
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from '#/components/ui/sidebar'
import {
  api,
  clearOperationStorage,
  currentUser,
  errorMessage,
} from '#/lib/api'

export const Route = createFileRoute('/_authenticated')({
  beforeLoad: async ({ abortController }) => {
    const user = await currentUser(abortController.signal)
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
      clearOperationStorage()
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
      window.dispatchEvent(new Event('azisabacloud:unauthorized'))
    } catch (error) {
      setFailure(errorMessage(error))
      setSigningOut(false)
    }
  }

  if (ended) return null

  return (
    <OperationProvider userId={user.id} key={user.id}>
      <SidebarProvider>
        <Sidebar collapsible="offcanvas">
          <SidebarContent>
            <SidebarGroup>
              <Link to="/servers" className="px-2 py-3 font-semibold">
                AzisabaCloud
              </Link>
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton render={<Link to="/servers" />}>
                    <Server />
                    サーバー一覧
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroup>
          </SidebarContent>
        </Sidebar>
        <SidebarInset>
          <header className="flex min-h-14 items-center gap-3 border-b px-4">
            <SidebarTrigger aria-label="ナビゲーション" />
            <div className="ml-auto flex items-center gap-3">
              <OperationBell />
              <span className="text-sm">{user.username}</span>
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
        </SidebarInset>
      </SidebarProvider>
    </OperationProvider>
  )
}
