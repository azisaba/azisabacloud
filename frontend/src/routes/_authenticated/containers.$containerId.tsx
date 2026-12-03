import { useEffect } from 'react'
import {
  Link,
  Outlet,
  createFileRoute,
  useRouter,
} from '@tanstack/react-router'
import { ContainerActionProvider } from '#/components/container-actions'
import { api } from '#/lib/api'
import type { Capability, Container } from '#/lib/api'

export const Route = createFileRoute('/_authenticated/containers/$containerId')(
  {
    loader: ({ params, abortController }) =>
      api<Container>(`/containers/${params.containerId}`, {
        signal: abortController.signal,
      }),
    component: ContainerLayout,
  },
)

const tab =
  'border-b-2 border-transparent py-2 data-[status=active]:border-primary'

function ContainerLayout() {
  const container = Route.useLoaderData()
  const has = (capability: Capability) =>
    container.capabilities.includes(capability)
  const router = useRouter()
  useEffect(() => {
    const timer = window.setInterval(() => void router.invalidate(), 5_000)
    return () => window.clearInterval(timer)
  }, [router])

  return (
    <section className="space-y-5">
      <h1 className="break-all text-2xl font-semibold">{container.name}</h1>
      <nav
        aria-label="コンテナ管理"
        className="flex flex-wrap gap-4 border-b text-sm"
      >
        <Link
          to="/containers/$containerId"
          params={{ containerId: container.id }}
          activeOptions={{ exact: true }}
          className={tab}
        >
          概要
        </Link>
        <Link
          to="/containers/$containerId/settings"
          params={{ containerId: container.id }}
          className={tab}
        >
          設定
        </Link>
        {has('logs') && (
          <Link
            to="/containers/$containerId/console"
            params={{ containerId: container.id }}
            className={tab}
          >
            コンソール
          </Link>
        )}
        {has('files') && (
          <Link
            to="/containers/$containerId/files"
            params={{ containerId: container.id }}
            search={{ path: '' }}
            className={tab}
          >
            ファイル
          </Link>
        )}
        {has('databases') && (
          <Link
            to="/containers/$containerId/databases"
            params={{ containerId: container.id }}
            className={tab}
          >
            専用 DB
          </Link>
        )}
      </nav>
      <ContainerActionProvider key={container.id} container={container}>
        <Outlet />
      </ContainerActionProvider>
    </section>
  )
}
