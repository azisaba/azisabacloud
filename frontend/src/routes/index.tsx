import { createFileRoute } from '@tanstack/react-router'
import {Button} from "#/components/ui/button.tsx";
import {Spinner} from "#/components/ui/spinner.tsx";

export const Route = createFileRoute('/')({ component: Home })

function Home() {
  return (
    <div className="p-8">
      <h1 className="text-4xl font-bold">Welcome to TanStack Start</h1>
      <p className="mt-4 text-lg">
        Edit <code>src/routes/index.tsx</code> to get started.
      </p>
      <p>
        <Button variant="outline" disabled>
          <Spinner data-icon="inline-start" />
          Creating
        </Button>
      </p>
    </div>
  )
}
