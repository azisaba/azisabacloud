import { createFileRoute } from '@tanstack/react-router'
import {
  ContainerActions,
  useContainerActions,
} from '#/components/container-actions'
import { VelocityName } from '#/components/velocity-name'
import { api } from '#/lib/api'
import type { Catalog } from '#/lib/api'
import { stateLabels, templateLabel } from '#/lib/container-state'

export const Route = createFileRoute(
  '/_authenticated/containers/$containerId/',
)({
  loader: ({ abortController }) =>
    api<Catalog>('/catalog', { signal: abortController.signal }).catch(
      () => undefined,
    ),
  component: Overview,
})

function Overview() {
  const catalog = Route.useLoaderData()
  const { container } = useContainerActions()

  return (
    <div className="space-y-5">
      <dl className="grid gap-4 rounded-lg border p-4 sm:grid-cols-2">
        <div>
          <dt className="text-sm text-muted-foreground">現在の状態</dt>
          <dd>{stateLabels[container.observedState]}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted-foreground">要求された状態</dt>
          <dd>{stateLabels[container.desiredState]}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted-foreground">テンプレート</dt>
          <dd>{templateLabel(container.template, catalog)}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted-foreground">プラン</dt>
          <dd>
            {container.plan.id} · CPU {container.plan.cpu} · メモリ{' '}
            {container.plan.memory} · 容量 {container.plan.storage}
          </dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-sm text-muted-foreground">イメージ</dt>
          <dd className="break-all">
            <code>{container.image.requested}</code>
            <span className="block text-sm text-muted-foreground">
              {container.image.resolved ? (
                <>
                  解決済み <code>{container.image.resolved}</code>
                </>
              ) : (
                '次回起動時に digest に固定されます。'
              )}
            </span>
          </dd>
        </div>
        {container.minecraft && (
          <>
            <div>
              <dt className="text-sm text-muted-foreground">Minecraft</dt>
              <dd>{container.minecraft.version}</dd>
            </div>
            <div>
              <dt className="text-sm text-muted-foreground">Velocity 登録名</dt>
              <dd className="break-all">
                <VelocityName name={container.minecraft.velocityName} />
              </dd>
            </div>
          </>
        )}
      </dl>
      <ContainerActions showDelete />
    </div>
  )
}
