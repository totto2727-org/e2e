import { describe, expect, it } from '@effect/vitest'
import * as caseyard from '@totto2727/caseyard'
import { Effect, Predicate } from 'effect'

describe('@totto2727/caseyard package exports', () => {
  it.effect('exposes Effect-native APIs and tagged errors from the built package entry', () =>
    Effect.sync(() => {
      expect({
        Environment: Boolean(caseyard.Environment),
        UnkernelHost: Boolean(caseyard.UnkernelHost),
        UnkernelHostLayer: Boolean(caseyard.UnkernelHostLayer),
        UnkernelHostLive: Boolean(caseyard.UnkernelHostLive),
        closeHosts: Boolean(caseyard.closeHosts),
        environmentLayer: typeof caseyard.environmentLayer,
        environmentLayerLive: typeof caseyard.environmentLayerLive,
        errors: [
          caseyard.DriverError,
          caseyard.DriverInstallationError,
          caseyard.DriverJsonError,
          caseyard.DriverProtocolError,
          caseyard.ExecutionError,
          caseyard.TerminalError,
          caseyard.UnkernelError,
          caseyard.ValidationError,
        ].every((ctor) => Predicate.isFunction(ctor)),
        installDriver: typeof caseyard.installDriver,
        makeEnvironment: typeof caseyard.makeEnvironment,
        makeTerminal: typeof caseyard.makeTerminal,
        prepareImage: typeof caseyard.prepareImage,
        withEnvironment: typeof caseyard.withEnvironment,
        withTerminal: typeof caseyard.withTerminal,
      }).toStrictEqual({
        Environment: true,
        UnkernelHost: true,
        UnkernelHostLayer: true,
        UnkernelHostLive: true,
        closeHosts: true,
        environmentLayer: 'function',
        environmentLayerLive: 'function',
        errors: true,
        installDriver: 'function',
        makeEnvironment: 'function',
        makeTerminal: 'function',
        prepareImage: 'function',
        withEnvironment: 'function',
        withTerminal: 'function',
      })
    }),
  )
})
