import { existsSync } from 'node:fs'
import { defineConfig } from 'vitest/config'

if (existsSync('.env')) process.loadEnvFile('.env')

export default defineConfig({
  test: {
    globalSetup: './test/global-setup.ts',
    // Os arquivos compartilham o mesmo banco de teste.
    fileParallelism: false,
  },
})
