import { useEffect } from 'react'
import { Link, useRouter, createFileRoute } from '@tanstack/react-router'
import { VelocityName } from '#/components/velocity-name'
import { buttonVariants } from '#/components/ui/button'
import { stateLabels, templateLabel } from '#/lib/container-state'
import { api } from '#/lib/api'
import type { Catalog, Container } from '#/lib/api'

export const Route = createFileRoute('/_authenticated/containers/')({
  loader: async ({ abortController }) => {
    const signal = abortController.signal
    const [containers, catalog] = await Promise.all([
      api<Array<Container>>('/containers', { signal }),
      api<Catalog>('/catalog', { signal }).catch(() => undefined),
    ])
    return { containers, catalog }
  },
  component: ContainerList,
})

function ContainerList() {
  const { containers, catalog } = Route.useLoaderData()
  const router = useRouter()
  useEffect(() => {
    const timer = window.setInterval(() => void router.invalidate(), 5_000)
    return () => window.clearInterval(timer)
  }, [router])
  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">コンテナ一覧</h1>
        <Link to="/containers/new" className={buttonVariants()}>
          コンテナを作成
        </Link>
      </div>
      {containers.length === 0 ? (
        <p>コンテナがありません。</p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {containers.map((container) => (
            <li className="p-4" key={container.id}>
              <Link
                to="/containers/$containerId"
                params={{ containerId: container.id }}
                className="font-medium underline"
              >
                {container.name}
              </Link>
              <p className="text-sm break-all text-muted-foreground">
                {templateLabel(container.template, catalog)} ·{' '}
                {container.minecraft
                  ? container.minecraft.version
                  : container.image.requested}{' '}
                · {stateLabels[container.observedState]}
                {container.minecraft && (
                  <>
                    {' · '}
                    <VelocityName name={container.minecraft.velocityName} />
                  </>
                )}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
