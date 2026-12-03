import { createFileRoute, redirect } from '@tanstack/react-router'
import { buttonVariants } from '#/components/ui/button'
import { sessionUser } from '#/lib/api'

export const Route = createFileRoute('/')({
  loader: async ({ abortController }) => {
    if (await sessionUser(abortController.signal))
      throw redirect({ to: '/containers' })
  },
  component: Login,
})

function Login() {
  return (
    <main className="grid min-h-svh place-items-center bg-muted/40 p-6">
      <section className="w-full max-w-sm space-y-5 rounded-xl border bg-card p-8 shadow-sm">
        <h1 className="text-2xl font-semibold">AzisabaCloud</h1>
        <p className="text-sm text-muted-foreground">
          コンテナ管理（Minecraft テストサーバー、Bot、ランナーなど）
        </p>
        <a
          href="/auth/discord"
          className={buttonVariants({ className: 'w-full' })}
        >
          Discord でログイン
        </a>
      </section>
    </main>
  )
}
