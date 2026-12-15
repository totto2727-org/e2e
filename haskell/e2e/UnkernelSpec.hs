{-# LANGUAGE OverloadedStrings #-}
module UnkernelSpec (spec) where

import Prelude hiding (readFile, writeFile)
import qualified Data.ByteString as BS
import qualified Data.ByteString.Char8 as B8
import Data.List (isPrefixOf)
import System.Environment (lookupEnv)
import Test.Hspec
import Test.CLI.E2E

resolveOptions :: IO UnkernelOptions
resolveOptions = do
  mBin <- lookupEnv "CASEYARD_UNKERNEL_BIN"
  let bin = maybe "../unkernel/target/release/caseyard-unkernel" id mBin
  pure defaultUnkernelOptions { unkernelHostBinary = Just bin }

spec :: Spec
spec = describe "Unkernel NixOS backend (nixos-kw-init-slim)" $ do
  it "runs as non-root user with /home/user, passwordless sudo, nix, binary files, symlinks, and clean clone isolation" $ do
    opts <- resolveOptions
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

    withEnvironment opts $ \uEnv2 -> do
      pathKind uEnv2 "/home/user/hs-bin.dat" `shouldReturn` PathMissing
