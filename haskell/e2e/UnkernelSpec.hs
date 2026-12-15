{-# LANGUAGE OverloadedStrings #-}
module UnkernelSpec (spec) where

import Prelude hiding (readFile, writeFile)
import qualified Data.ByteString as BS
import qualified Data.ByteString.Char8 as B8
import Data.List (isPrefixOf)
import qualified Data.Map.Strict as Map
import System.Environment (lookupEnv)
import System.Info (arch)
import Test.Hspec
import Test.CLI.E2E

resolveOptions :: IO UnkernelOptions
resolveOptions = do
  mBin <- lookupEnv "CASEYARD_HOST_DRIVER_UNKERNEL_BIN"
  let bin = maybe "../unkernel/target/release/caseyard-host-driver-unkernel" id mBin
  pure defaultUnkernelOptions { unkernelHostBinary = Just bin }

driverPath :: FilePath
driverPath =
  let guestArch = if arch == "aarch64" then "aarch64" else "amd64"
   in "../go/target/caseyard-guest-driver-linux-" ++ guestArch

spec :: Spec
spec = describe "Unkernel NixOS backend (nixos-kw-init-slim)" $ do
  it "runs as non-root user with /home/user, passwordless sudo, nix, binary files, symlinks, static driver, and clean clone isolation" $ do
    opts <- resolveOptions
    driverBytes <- BS.readFile driverPath
    withEnvironment opts $ \uEnv -> do
      who <- run uEnv (Command ["id", "-un"] Nothing [])
      exitCode who `shouldBe` 0
      stdout who `shouldBe` "user\n"
      stderr who `shouldBe` BS.empty

      pwd <- run uEnv (Command ["pwd"] Nothing [])
      exitCode pwd `shouldBe` 0
      stdout pwd `shouldBe` "/home/user\n"

      sudoRes <- run uEnv (Command ["sudo", "-n", "id", "-u"] Nothing [])
      exitCode sudoRes `shouldBe` 0
      stdout sudoRes `shouldBe` "0\n"

      nixRes <- run uEnv (Command ["nix", "--version"] Nothing [])
      exitCode nixRes `shouldBe` 0
      B8.unpack (stdout nixRes) `shouldSatisfy` ("nix (Nix) " `isPrefixOf`)

      argRes <- run uEnv (Command ["printf", "%s|%s|%s", "", "hello world", "$HOME"] Nothing ["FOO=bar=baz"])
      exitCode argRes `shouldBe` 0
      stdout argRes `shouldBe` "|hello world|$HOME"

      let payload = BS.pack [0, 1, 2, 255, 10, 13, 128, 42]
      writeFile uEnv "/home/user/hs-bin.dat" payload
      readBack <- readFile uEnv "/home/user/hs-bin.dat"
      readBack `shouldBe` payload

      lnRes <- run uEnv (Command ["ln", "-s", "hs-bin.dat", "/home/user/hs-link"] Nothing [])
      exitCode lnRes `shouldBe` 0
      pathKind uEnv "/home/user/hs-link" `shouldReturn` PathSymlink
      readSymlink uEnv "/home/user/hs-link" `shouldReturn` "hs-bin.dat"

      driver <- installDriver uEnv driverBytes
      snap <- captureSnapshot driver ["/home/user/hs-bin.dat", "/home/user/hs-link"]
      snapshotEntries snap `shouldBe` Map.fromList
        [ ("/home/user/hs-bin.dat", RegularFile payload)
        , ("/home/user/hs-link", Symlink "hs-bin.dat")
        ]

      withTerminal
        driver
        (Command ["sh", "-c", "stty -echo < /dev/tty && printf ready >&2 && IFS= read -r line && printf '<%s>' \"$line\""] Nothing [])
        defaultTerminalOptions
        $ \term -> do
          _ <- expectTerminal term TerminalOutput "ready" 10
          _ <- sendTerminal term "hs-term\n"
          done <- waitTerminal term 10
          terminalStatus done `shouldBe` TerminalExited 0
          terminalStdout done `shouldBe` "<hs-term>"

    withEnvironment opts $ \uEnv2 -> do
      pathKind uEnv2 "/home/user/hs-bin.dat" `shouldReturn` PathMissing
