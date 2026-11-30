import { useEffect } from 'react'
import {
  Link,
  Outlet,
  createFileRoute,
  useRouter,
} from '@tanstack/react-router'
import { ServerActionProvider } from '#/components/server-actions'
import { api } from '#/lib/api'
import type { Server } from '#/lib/api'

export const Route = createFileRoute('/_authenticated/servers/$serverId')({
  loader: ({ params, abortController }) =>
    api<Server>(`/servers/${params.serverId}`, {
      signal: abortController.signal,
    }),
  component: ServerLayout,
})

function ServerLayout() {
  const server = Route.useLoaderData()
  const router = useRouter()
  useEffect(() => {
    const timer = window.setInterval(() => void router.invalidate(), 5_000)
    return () => window.clearInterval(timer)
  }, [router])

  return (
    <section className="space-y-5">
      <h1 className="break-all text-2xl font-semibold">{server.name}</h1>
      <nav
        aria-label="サーバー管理"
        className="flex flex-wrap gap-4 border-b text-sm"
      >
        <Link
          to="/servers/$serverId"
          params={{ serverId: server.id }}
          activeOptions={{ exact: true }}
          className="border-b-2 border-transparent py-2 data-[status=active]:border-primary"
        >
          概要
        </Link>
        <Link
          to="/servers/$serverId/databases"
          params={{ serverId: server.id }}
          className="border-b-2 border-transparent py-2 data-[status=active]:border-primary"
        >
          専用 DB
        </Link>
        <Link
          to="/servers/$serverId/console"
          params={{ serverId: server.id }}
          className="border-b-2 border-transparent py-2 data-[status=active]:border-primary"
        >
          コンソール
        </Link>
        <Link
          to="/servers/$serverId/files"
          params={{ serverId: server.id }}
          search={{ path: '' }}
          className="border-b-2 border-transparent py-2 data-[status=active]:border-primary"
        >
          ファイル
        </Link>
      </nav>
      <ServerActionProvider key={server.id} server={server}>
        <Outlet />
      </ServerActionProvider>
    </section>
  )
}
