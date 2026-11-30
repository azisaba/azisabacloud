import { createFileRoute } from '@tanstack/react-router'
import { ServerTextSetting } from '#/components/server-text-setting'
import { ServerActions, useServerActions } from '#/components/server-actions'
import { VelocityName } from '#/components/velocity-name'
import { serverStateLabels } from '#/lib/server-state'

export const Route = createFileRoute('/_authenticated/servers/$serverId/')({
  component: Overview,
})

function Overview() {
  const { server, locked } = useServerActions()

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
            <VelocityName name={server.velocityName} />
          </dd>
        </div>
      </dl>
      <ServerTextSetting
        key={server.id + '/jar'}
        serverId={server.id}
        disabled={locked}
        setting="customServerJar"
      />
      <ServerTextSetting
        key={server.id + '/jvm'}
        serverId={server.id}
        disabled={locked}
        setting="jvmOpts"
      />
      <ServerActions showDelete />
    </div>
  )
}
