import { defineConfig } from 'vite'
import { devtools } from '@tanstack/devtools-vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig(({ command, isPreview }) => {
  const apiTarget =
    process.env.AZCLOUD_DEV_API_TARGET ?? 'http://127.0.0.1:17300'

  return {
    resolve: { tsconfigPaths: true },
    plugins: [
      devtools(),
      tailwindcss(),
      tanstackRouter({ target: 'react', autoCodeSplitting: true }),
      viteReact(),
    ],
    ...(command === 'serve' &&
      !isPreview && {
        server: {
          allowedHosts: ["azisabacloud.acrylicstyle.dev"],
          port: 3000,
          strictPort: true,
          proxy: { '/api/': apiTarget, '/auth/': apiTarget },
        },
      }),
  }
})
