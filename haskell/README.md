# Caseyard for Haskell

Write CLI E2E tests with `IO` and Hspec.
See [README.md](../README.md) for shared prerequisites, values, operations, snapshots, and terminal contracts.

## Setup

Add `caseyard >=0.1.0.0 && <0.2`, `hspec >=2.10 && <2.12`, and `build-tool-depends: hspec-discover:hspec-discover >=2.10 && <2.12` to your test suite in `.cabal` (with `packages: .` in `cabal.project`).

## Use the library

`test/GreetingSpec.hs`:

```haskell
{-# LANGUAGE OverloadedStrings #-}
module GreetingSpec (spec) where

import Test.Hspec
import Test.CLI.E2E

spec :: Spec
spec =
  it "greeting" $
    withEnvironment "e2e-example:local" $ \environment ->
      run environment (Command ["echo", "hello from e2e"] Nothing [])
        `shouldReturn` Result 0 "hello from e2e\n" ""
```

`test/Spec.hs`: `{-# OPTIONS_GHC -F -pgmF hspec-discover #-}`.
More examples: [MultipleScenariosSpec.hs](../.agents/skills/cli-e2e/references/example/haskell/MultipleScenariosSpec.hs) ([details](../.agents/skills/cli-e2e/references/example/haskell/MultipleScenariosSpec.md)).

## Values and operations

`Test.CLI.E2E` is the only exposed module (use `import Prelude hiding (readFile, writeFile)` for unqualified file calls).

| API                        | Signature / Notes                                                                                                                             |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `withEnvironment`          | `String -> (Environment -> IO a) -> IO a` (`Environment` is opaque; do not retain after callback).                                            |
| `Command` / `Result`       | `Command { args :: [String], workingDir :: Maybe String, env :: [String] }`; `Result { exitCode :: Int, stdout, stderr :: ByteString }`       |
| `run`                      | `Environment -> Command -> IO Result`                                                                                                         |
| `writeFile` / `readFile`   | `Environment -> FilePath -> ByteString -> IO ()` / `IO ByteString` (use absolute container paths; `readFile` expects one regular-file entry). |
| `pathKind` / `readSymlink` | `Environment -> FilePath -> IO PathKind` (`PathMissing`, `PathRegularFile`, `PathDirectory`, `PathSymlink`, `PathOther`); `IO ByteString`     |
| `containerID`              | `Environment -> String` (read-only identity).                                                                                                 |

Outputs are strict `ByteString`s without decoding (use `Data.Text.Encoding.encodeUtf8` for non-ASCII literals).

## Driver installation

See [docs/driver.md](../docs/driver.md) and [shared driver setup](../README.md#static-driver-for-snapshots-and-terminals).

- `installDriver :: Environment -> ByteString -> IO Driver`: atomic once-per-environment reservation; a second or concurrent call throws `InvalidInput`, and a failed install consumes the reservation (use a fresh environment to retry).

## Filesystem snapshots

See [shared snapshots](../README.md#file-state-snapshots) and [CLISpec.hs](e2e/CLISpec.hs) ([details](e2e/CLISpec.md#filesystem-snapshots)).

- `captureSnapshot :: Driver -> [FilePath] -> IO FileSystemSnapshot` (`snapshotEntries :: Map FilePath SnapshotEntry` where `SnapshotEntry` is `Missing | RegularFile ByteString | Directory | Symlink ByteString`).
- Rejects empty paths, NUL, and trailing separators other than `/`. Unselected paths are absent map keys.

## Scoped terminals

See [shared terminal sessions](../README.md#terminal-sessions) and [CLISpec.hs](e2e/CLISpec.hs) ([details](e2e/CLISpec.md#scoped-terminals)).

| API               | Haskell signature / notes                                                                                                                                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `withTerminal`    | `Driver -> Command -> TerminalOptions -> (Terminal -> IO a) -> IO a` (closes on return, exception, or async cancellation with fresh 30s budget).                                                                                                     |
| `TerminalOptions` | `terminalRows, terminalColumns :: Int`, `terminalInput :: Maybe ByteString`, `terminalTimeout :: Double` (`defaultTerminalOptions`).                                                                                                                 |
| Operations        | `observeTerminal`, `expectTerminal`, `sendTerminal`, `resizeTerminal`, `signalTerminal`, `waitTerminal` → `IO TerminalObservation`.                                                                                                                  |
| Supporting types  | `TerminalChannel` (`StandardOutput \| TerminalOutput`), `TerminalSignal` (`Interrupt \| Terminate \| Hangup \| Quit \| Kill \| User1 \| User2`), `TerminalStatus` (`TerminalRunning \| TerminalExited Int \| TerminalSignaled Int`), `TermiosValue`. |
| `TerminalError`   | `TerminalFailed String (Maybe TerminalObservation)` or `TerminalPartialFailure String ByteString ByteString`; malformed protocol throws `Infrastructure`.                                                                                            |

## Errors, deadlines, and Docker support

- Typed `E2EError`: `ExecutionFailed cause output`, `DeadlineExceeded output`, `CleanupFailed cleanupCause Nothing`, `InvalidInput`, `Infrastructure`.
- On callback or async-cancellation failure, cleanup still runs and the original exception is rethrown (secondary cleanup failure is logged best-effort to stderr). Do not wrap calls in `uninterruptibleMask`.
- **Docker endpoints**: defaults to `unix:///var/run/docker.sock`; accepts `unix:///...`, `tcp://host:port`, `http://host:port` (trusted local endpoints only). Rejects `https://`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH`, and `DOCKER_API_VERSION`.

## Development

See [AGENTS.md](../AGENTS.md).
