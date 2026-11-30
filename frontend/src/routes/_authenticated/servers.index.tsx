import { useEffect } from 'react'
import { Link, useRouter, createFileRoute } from '@tanstack/react-router'
import { VelocityName } from '#/components/velocity-name'
import { buttonVariants } from '#/components/ui/button'
import { serverStateLabels } from '#/lib/server-state'
import { api } from '#/lib/api'
import type { Server } from '#/lib/api'

export const Route = createFileRoute('/_authenticated/servers/')({
  loader: ({ abortController }) =>
    api<Array<Server>>('/servers', { signal: abortController.signal }),
  component: ServerList,
})

function ServerList() {
  const servers = Route.useLoaderData()
  const router = useRouter()
  useEffect(() => {
    const timer = window.setInterval(() => void router.invalidate(), 5_000)
    return () => window.clearInterval(timer)
  }, [router])
  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">サーバー一覧</h1>
        <Link to="/servers/new" className={buttonVariants()}>
          サーバーを作成
        </Link>
      </div>
      {servers.length === 0 ? (
        <p>サーバーがありません。</p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {servers.map((server) => (
            <li className="p-4" key={server.id}>
              <Link
                to="/servers/$serverId"
                params={{ serverId: server.id }}
                className="font-medium underline"
              >
                {server.name}
              </Link>
              <p className="text-sm text-muted-foreground">
                {server.minecraftVersion} ·{' '}
                {serverStateLabels[server.observedState]} ·{' '}
                <VelocityName name={server.velocityName} />
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
