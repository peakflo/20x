import { copyFileSync, mkdirSync } from 'fs'
import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { build as buildVite, type PluginOption } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

function defineEnv(name: string): string {
  return JSON.stringify(process.env[name] ?? '')
}

/**
 * Copies the voice workers next to the main bundle instead of bundling them.
 * Each worker is a plain CommonJS script that requires the local speech runtime
 * by name at run time, so it must stay unbundled and must exist as a real file
 * for `child_process.fork`.
 *
 * One worker recognises speech, the other produces it.
 */
const VOICE_WORKER_FILES = ['voice-worker.js', 'voice-tts-worker.js']

function copyVoiceWorker(): PluginOption {
  return {
    name: 'copy-voice-worker',
    closeBundle() {
      const outDir = resolve(__dirname, 'out/main/voice')
      mkdirSync(outDir, { recursive: true })
      for (const file of VOICE_WORKER_FILES) {
        copyFileSync(resolve(__dirname, 'src/main/voice', file), resolve(outDir, file))
      }
    }
  }
}

/** A single file is needed because external Node cannot load chunks from asar. */
function buildMcpBridge(): PluginOption {
  return {
    name: 'build-mcp-http-bridge',
    async closeBundle() {
      await buildVite({ configFile: false, ssr: { noExternal: true }, build: {
        ssr: resolve(__dirname, 'src/main/mcp-servers/http-bridge.ts'), target: 'node22',
        outDir: resolve(__dirname, 'out/main/mcp-servers'), emptyOutDir: false,
        minify: false, rollupOptions: { output: { format: 'cjs', entryFileNames: 'http-bridge.js', inlineDynamicImports: true } }
      } })
    }
  }
}

export default defineConfig({
  main: {
    define: {
      __POSTHOG_KEY__: defineEnv('POSTHOG_KEY'),
      __POSTHOG_HOST__: defineEnv('POSTHOG_HOST'),
      __TELEMETRY_ENABLED__: defineEnv('TELEMETRY_ENABLED'),
      __TELEMETRY_FLUSH_BATCH_SIZE__: defineEnv('TELEMETRY_FLUSH_BATCH_SIZE'),
      __TELEMETRY_MAX_BUFFERED_EVENTS__: defineEnv('TELEMETRY_MAX_BUFFERED_EVENTS')
    },
    plugins: [buildMcpBridge(), externalizeDepsPlugin({
      exclude: [
        '@electron-toolkit/utils',
        '@paralleldrive/cuid2',
        '@modelcontextprotocol/client',
        '@modelcontextprotocol/server',
        // Bundle pure-JS deps to enable tree-shaking and avoid shipping them in node_modules
        'js-yaml',
        'cron-parser',
        '@opencode-ai/sdk',
        'electron-updater'
      ]
    }), copyVoiceWorker()],
    resolve: {
      extensions: ['.js', '.ts', '.jsx', '.tsx', '.json']
    },
    build: {
      rollupOptions: {
        external: ['better-sqlite3', 'node-pty'],
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          'macos-swap-watchdog-worker': resolve(__dirname, 'src/main/macos-swap-watchdog-worker.ts'),
          'workspace-cleanup-worker': resolve(__dirname, 'src/main/workspace-cleanup-worker.ts'),
          // worker_threads entry for read-only SQLite reads (see db-read-client.ts).
          'db-read-worker': resolve(__dirname, 'src/main/db-read/db-read-worker.ts'),
          // Built from the TypeScript entry, which shares every tool definition
          // with the in-process endpoint. A duplicate hand-maintained .js copy
          // used to be the build input, and the two copies could drift apart.
          'mcp-servers/command-worker': resolve(__dirname, 'src/main/mcp-servers/command-worker.ts'),
          'mcp-servers/task-management-mcp': resolve(__dirname, 'src/main/mcp-servers/task-management-mcp.ts')
        },
        output: {
          entryFileNames: '[name].js'
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    resolve: {
      alias: {
        '@': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    plugins: [react(), tailwindcss()]
  }
})
