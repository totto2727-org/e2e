import { defineConfig } from 'vite-plus'

export default defineConfig({
  test: {
    project: ['native'],
    projects: [
      { test: { name: 'native', include: ['test/native.test.ts'] } },
      { test: { name: 'package', include: ['test/package.test.mjs'] } },
      { test: { name: 'docker', include: ['test/docker.test.ts'], testTimeout: 125_000 } },
      { test: { name: 'unkernel', include: ['test/unkernel.test.ts'], testTimeout: 95_000 } },
      { test: { name: 'timmy', include: ['test/timmy.test.ts'], testTimeout: 95_000 } },
    ],
  },
  pack: {
    entry: ['src/index.ts', 'src/unkernel.ts', 'src/timmy.ts'],
    format: ['esm'],
    platform: 'node',
    dts: true,
    clean: true,
  },
  run: {
    tasks: {
      build: {
        command: 'vp pack',
        cache: true,
      },
      check: { command: 'vp check', dependsOn: ['build'], cache: true },
      ci: { command: '', dependsOn: ['check', 'test'] },
      e2e: { command: 'vp test run --project docker', cache: false },
      'e2e:unkernel': {
        command: 'vp test run --project unkernel',
        dependsOn: ['build', '@totto2727/caseyard-go#build:driver'],
        cache: false,
      },
      'e2e:timmy': {
        command: 'vp test run --project timmy',
        dependsOn: ['build', '@totto2727/caseyard-go#build:driver'],
        cache: false,
      },
      // Generate the shared public declarations before fixers start writing sources.
      fix: { command: 'vp check --fix', dependsOn: ['build'], cache: true },
      test: { command: '', dependsOn: ['test:vitest', 'test:vitest-package'] },
      'test:vitest': { command: 'vp test run --project native', cache: true },
      'test:vitest-package': {
        command: 'vp test run --project package',
        dependsOn: ['build'],
        cache: true,
      },
    },
  },
})
