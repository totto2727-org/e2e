import preset from '@totto2727/oxlint/preset/library'
import { defineConfig } from 'vite-plus'

export default defineConfig({
  lint: {
    env: { node: true },
    extends: [preset],
    options: { typeAware: true, typeCheck: true },
  },
  pack: {
    clean: true,
    dts: true,
    entry: { index: 'src/caseyard.ts', unkernel: 'src/unkernel.ts' },
    format: ['esm'],
    platform: 'node',
  },
  run: {
    tasks: {
      build: {
        cache: true,
        command: 'vp pack',
      },
      check: { cache: true, command: 'vp check', dependsOn: ['build'] },
      ci: { command: '', dependsOn: ['check', 'test'] },
      e2e: { cache: false, command: 'vp test run --project docker', dependsOn: ['build'] },
      'e2e:unkernel': {
        cache: false,
        command: 'vp test run --project unkernel',
        dependsOn: ['build', '@totto2727/caseyard-go#build:driver', '@totto2727/caseyard-unkernel#build:release'],
      },
      // Generate the shared public declarations before fixers start writing sources.
      fix: { cache: true, command: 'vp check --fix', dependsOn: ['build'] },
      test: { command: '', dependsOn: ['test:vitest', 'test:vitest-package'] },
      'test:vitest': { cache: true, command: 'vp test run --project native' },
      'test:vitest-package': {
        cache: true,
        command: 'vp test run --project package',
        dependsOn: ['build'],
      },
    },
  },
  test: {
    project: ['native'],
    projects: [
      {
        resolve: {
          alias: [
            { find: '@totto2727/caseyard/unkernel', replacement: `${import.meta.dirname}/src/unkernel.ts` },
            { find: '@totto2727/caseyard', replacement: `${import.meta.dirname}/src/caseyard.ts` },
          ],
        },
        test: { include: ['test/native-*.test.ts'], name: 'native', setupFiles: ['test/native-backend.ts'] },
      },
      { test: { include: ['test/package.test.ts'], name: 'package' } },
      { test: { include: ['test/docker*.test.ts'], name: 'docker', testTimeout: 125_000 } },
      { test: { include: ['test/unkernel.test.ts'], name: 'unkernel', testTimeout: 125_000 } },
    ],
  },
})
