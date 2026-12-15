import { defineConfig } from 'vite-plus'

export default defineConfig({
  run: {
    tasks: {
      build: { cache: true, command: 'just build', dependsOn: ['build:guest-driver'] },
      'build:guest-driver': { cache: true, command: 'just build-guest-driver' },
      check: { cache: true, command: 'just check' },
      ci: { command: '', dependsOn: ['check', 'build', 'test'] },
      e2e: {
        command: 'just e2e',
        dependsOn: ['build:guest-driver', '@totto2727/caseyard-unkernel#build:release'],
      },
      fix: { cache: true, command: 'just fix' },
      test: { cache: true, command: 'just test' },
    },
  },
})
