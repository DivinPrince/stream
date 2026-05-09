import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { createConnection } from 'node:net'
import { fileURLToPath } from 'node:url'

import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const STREAM_PORT = 8787

function waitForTcpOpen(host: string, port: number, timeoutMs: number) {
  const start = Date.now()
  return new Promise<void>((resolve, reject) => {
    const tryConnect = () => {
      if (Date.now() - start > timeoutMs) {
        reject(
          new Error(
            `Nothing accepted connections on ${host}:${port} within ${String(timeoutMs)}ms (is the stream server running?)`,
          ),
        )
        return
      }

      const socket = createConnection({ host, port })
      socket.once('connect', () => {
        socket.end()
        resolve()
      })
      socket.once('error', () => {
        socket.destroy()
        setTimeout(tryConnect, 120)
      })
    }

    tryConnect()
  })
}

function lanStreamBackendPlugin(opts: {
  streamPort: number
  skipEnvVar: string
}): Plugin {
  let proc: ChildProcess | null = null

  function killProc() {
    if (proc && !proc.killed) {
      proc.kill('SIGTERM')
    }
    proc = null
  }

  return {
    name: 'lan-stream-backend',
    apply: 'serve',
    async configureServer(server) {
      if (process.env[opts.skipEnvVar] === '1') {
        console.log(
          `[vite] ${opts.skipEnvVar}=1 — not spawning backend; expecting something on ${String(opts.streamPort)}`,
        )
        try {
          await waitForTcpOpen('127.0.0.1', opts.streamPort, 4_000)
        } catch {
          console.warn(
            `[vite] Still nothing on ${String(opts.streamPort)} (start it manually or omit ${opts.skipEnvVar}).`,
          )
        }
        return
      }

      try {
        await waitForTcpOpen('127.0.0.1', opts.streamPort, 400)
        console.log(
          `[vite] Port ${String(opts.streamPort)} already in use — reusing existing stream backend.`,
        )
        return
      } catch {
        /* spawn below */
      }

      const script = path.resolve(__dirname, 'server/stream.mjs')
      proc = spawn(process.execPath, [script], {
        cwd: __dirname,
        stdio: 'inherit',
        env: { ...process.env, PORT: String(opts.streamPort) },
      })

      proc.on('exit', (code, signal) => {
        if (code !== null && code !== 0 && signal !== 'SIGTERM') {
          console.error(
            `[stream] backend exited unexpectedly (code=${String(code)})`,
          )
        }
        proc = null
      })

      server.httpServer?.once('close', killProc)

      await waitForTcpOpen('127.0.0.1', opts.streamPort, 30_000)
      console.log(
        `[vite] Stream backend responding on http://127.0.0.1:${String(opts.streamPort)}`,
      )
    },
  }
}

export default defineConfig({
  plugins: [
    lanStreamBackendPlugin({
      streamPort: STREAM_PORT,
      skipEnvVar: 'SKIP_STREAM_SPAWN',
    }),
    react(),
  ],
  server: {
    host: true,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${String(STREAM_PORT)}`,
        changeOrigin: true,
      },
      '/media': {
        target: `http://127.0.0.1:${String(STREAM_PORT)}`,
        changeOrigin: true,
      },
      '/subtitle': {
        target: `http://127.0.0.1:${String(STREAM_PORT)}`,
        changeOrigin: true,
      },
    },
  },
  preview: {
    host: true,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${String(STREAM_PORT)}`,
        changeOrigin: true,
      },
      '/media': {
        target: `http://127.0.0.1:${String(STREAM_PORT)}`,
        changeOrigin: true,
      },
      '/subtitle': {
        target: `http://127.0.0.1:${String(STREAM_PORT)}`,
        changeOrigin: true,
      },
    },
  },
})
