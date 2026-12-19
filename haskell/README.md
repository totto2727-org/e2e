# Caseyard for Haskell

For library users who know `IO` and Hspec, backed by NixOS EROFS + `unkernel-rs` live RAM snapshots (`.ukram`).
See the [shared contract](../README.md) for command, file, path, snapshot, and terminal semantics.

## Setup

Requirements: GHC 9.10 / Cabal 3.0+, Nix, and `caseyard-host-driver-unkernel` on `PATH` (or via `CASEYARD_HOST_DRIVER_UNKERNEL_BIN` / `unkernelHostBinary`).

## Use the library

```haskell
{-# LANGUAGE OverloadedStrings #-}
module GreetingSpec (spec) where

import Prelude hiding (readFile, writeFile)
import Test.Hspec
import Test.CLI.E2E

spec :: Spec
spec =
  it "runs as non-root user" $
    withEnvironment defaultUnkernelOptions $ \env ->
      run env (Command ["id", "-un"] Nothing [])
        `shouldReturn` Result 0 "user\n" ""
```

## Values and operations

`Test.CLI.E2E` is the single exposed module.

| Value or operation | Haskell API                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| Scoped lifecycle   | `withEnvironment :: UnkernelOptions -> (Environment -> IO a) -> IO a`                                      |
| Pre-warm cache     | `prepareImage :: UnkernelOptions -> IO PreparedUnkernelImage`                                              |
| Options            | `defaultUnkernelOptions` (defaults to pinned `totto2727-org/unkernel-nixos` `v0.2.1` `nixos-kw-init-slim`) |
| Command & result   | `Command { args, workingDir, env }`, `Result { exitCode, stdout, stderr }`                                 |
| Operations         | `run`, `writeFile`, `readFile`, `pathKind`, `readSymlink`, `vmID`                                          |
| Static driver      | `installDriver`, `captureSnapshot`, `withTerminal`                                                         |

## Development

See [Haskell maintenance](../AGENTS.md#haskell).
