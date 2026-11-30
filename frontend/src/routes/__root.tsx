import {
  Outlet,
  createRootRoute,
  Link,
  useRouter,
} from '@tanstack/react-router'
import { TooltipProvider } from '#/components/ui/tooltip'
import { Button } from '#/components/ui/button'
import { errorMessage } from '#/lib/api'
import '../styles.css'

export const Route = createRootRoute({
  component: () => (
    <TooltipProvider>
      <Outlet />
    </TooltipProvider>
  ),
  pendingComponent: () => (
    <p role="status" className="p-6">
      読み込み中…
    </p>
  ),
  notFoundComponent: () => (
    <main className="space-y-4 p-6">
      <h1 className="text-xl font-semibold">ページが見つかりません</h1>
      <Link to="/" className="underline">
        ホームへ戻る
      </Link>
    </main>
  ),
  errorComponent: RouteError,
})

function RouteError({ error }: { error: unknown }) {
  const router = useRouter()
  return (
    <main className="space-y-4 p-6">
      <p role="alert">{errorMessage(error)}</p>
      <Button onClick={() => void router.invalidate()}>再試行</Button>
    </main>
  )
}
