{-# LANGUAGE OverloadedStrings #-}
module UnkernelSpec (spec) where

import Prelude hiding (readFile, writeFile)
import qualified Prelude as P
import Control.Concurrent.Async (concurrently)
import Control.Exception (bracket, try)
import qualified Data.ByteString as BS
import System.Process (callProcess)
import Test.Hspec
import Test.CLI.E2E

withTempScript :: String -> String -> (FilePath -> IO a) -> IO a
withTempScript name body action =
  bracket
    (do
      let path = "/tmp/caseyard-hs-unkernel-" ++ name
      P.writeFile path body
      callProcess "chmod" ["0755", path]
      pure path)
    (\path -> callProcess "rm" ["-f", path])
    action

spec :: Spec
spec = describe "Test.CLI.E2E" $ do
  it "uses pinned totto2727-org/unkernel-nixos v0.2.1 nixos-kw-init-slim by default" $ do
    defaultFlakeRef `shouldBe` "github:totto2727-org/unkernel-nixos/a42037596628c8487d413bf12d46b7b68cbb2034"
    defaultFlakeAttr `shouldBe` "nixos-kw-init-slim"
    validateUnkernelOptions defaultUnkernelOptions `shouldReturn` ()

  it "rejects invalid commands and conflicting source options" $ do
    validateCommand (Command [] Nothing []) `shouldThrow` isInvalidInput
    validateCommand (Command [""] Nothing []) `shouldThrow` isInvalidInput
    validateCommand (Command ["echo", "a\0b"] Nothing []) `shouldThrow` isInvalidInput
    validateCommand (Command ["echo"] (Just "") []) `shouldThrow` isInvalidInput
    let conflicting = defaultUnkernelOptions
          { unkernelFlakeDir = Just "/tmp/a"
          , unkernelFlakeRef = Just "github:org/repo"
          }
    validateUnkernelOptions conflicting `shouldThrow` isInvalidInput
    validateUnkernelOptions (defaultUnkernelOptions { unkernelMemoryMiB = Just 16 }) `shouldThrow` isInvalidInput
    validateUnkernelOptions (defaultUnkernelOptions { unkernelMemoryMiB = Just 4096 }) `shouldThrow` isInvalidInput
    validateUnkernelOptions (defaultUnkernelOptions { unkernelVcpus = Just 0 }) `shouldThrow` isInvalidInput
    validateUnkernelOptions (defaultUnkernelOptions { unkernelVcpus = Just 32 }) `shouldThrow` isInvalidInput
    validateUnkernelOptions (defaultUnkernelOptions { unkernelFlakeAttr = Just "" }) `shouldThrow` isInvalidInput
    validateUnkernelOptions (defaultUnkernelOptions { unkernelCacheDir = Just "bad\0path" }) `shouldThrow` isInvalidInput

  it "decodes caseyard-unkernel prepare JSON from the last non-empty stdout line" $ do
    let raw = "warning: noisy line\n{\"erofsHash\":\"eh1\",\"snapshotHash\":\"sh1\",\"erofsPath\":\"/tmp/e.erofs\",\"snapshotPath\":\"/tmp/s.ukram\",\"erofsCacheHit\":true,\"snapshotCacheHit\":false}\n"
    decodePreparedUnkernelImage raw `shouldBe` Right PreparedUnkernelImage
      { preparedErofsHash = "eh1"
      , preparedSnapshotHash = "sh1"
      , preparedErofsPath = "/tmp/e.erofs"
      , preparedSnapshotPath = "/tmp/s.ukram"
      , preparedErofsCacheHit = True
      , preparedSnapshotCacheHit = False
      }

  it "supports concurrent execs, preserves partial output on signal termination, and rejects empty workingDir" $ do
    let mockHost = unlines
          [ "#!/bin/sh"
          , "if [ \"$1\" = \"prepare\" ]; then"
          , "  echo '{\"erofsHash\":\"e1\",\"snapshotHash\":\"s1\",\"erofsPath\":\"/tmp/e.erofs\",\"snapshotPath\":\"/tmp/s.ukram\",\"erofsCacheHit\":true,\"snapshotCacheHit\":true}'"
          , "  exit 0"
          , "fi"
          , "echo '{\"ready\":true}'"
          , "while IFS= read -r line; do"
          , "  id=$(echo \"$line\" | sed -n 's/.*\"id\":\\([0-9]*\\).*/\\1/p')"
          , "  case \"$line\" in"
          , "    *'\"op\":\"open\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"vmId\\\":\\\"vm-1\\\"}\" ;;"
          , "    *'\"slow\"'*) (sleep 0.2; echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":0,\\\"stdoutBase64\\\":\\\"c2xvdw==\\\",\\\"stderrBase64\\\":\\\"\\\"}\") & ;;"
          , "    *'\"fast\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":0,\\\"stdoutBase64\\\":\\\"ZmFzdA==\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"sig\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":null,\\\"signal\\\":9,\\\"stdoutBase64\\\":\\\"aGVsbG8=\\\",\\\"stderrBase64\\\":\\\"ZXJy\\\"}\" ;;"
          , "    *'\"op\":\"close\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true}\" ;;"
          , "    *'\"op\":\"shutdown\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true}\"; exit 0 ;;"
          , "  esac"
          , "done"
          ]
    withTempScript "mock-host.sh" mockHost $ \scriptPath -> do
      let opts = defaultUnkernelOptions { unkernelHostBinary = Just scriptPath }
      prepared <- prepareImage opts
      preparedErofsHash prepared `shouldBe` "e1"
      preparedSnapshotHash prepared `shouldBe` "s1"

      withEnvironment opts $ \uEnv -> do
        run uEnv (Command ["fast"] (Just "") []) `shouldThrow` isInvalidInput

        (slowRes, fastRes) <- concurrently
          (run uEnv (Command ["slow"] Nothing []))
          (run uEnv (Command ["fast"] Nothing []))
        slowRes `shouldBe` Result 0 "slow" ""
        fastRes `shouldBe` Result 0 "fast" ""

        sigRes <- try (run uEnv (Command ["sig"] Nothing [])) :: IO (Either E2EError Result)
        case sigRes of
          Left (ExecutionFailed _ out) -> out `shouldBe` Output "hello" "err"
          other -> expectationFailure ("expected ExecutionFailed with partial output, got: " ++ show other)

  it "roundtrips arbitrary binary bytes through Base64" $ do
    let samples =
          [ BS.empty
          , BS.pack [0]
          , BS.pack [0, 1]
          , BS.pack [0, 1, 2]
          , BS.pack [0, 255, 10, 13, 128, 127, 65, 90]
          , BS.pack [0 .. 255]
          ]
    mapM_ (\bs -> decodeBase64 (encodeBase64 bs) `shouldBe` Right bs) samples
    decodeBase64 "abc" `shouldSatisfy` either (const True) (const False)
    decodeBase64 "!!!!" `shouldSatisfy` either (const True) (const False)

isInvalidInput :: E2EError -> Bool
isInvalidInput (InvalidInput _) = True
isInvalidInput _ = False
