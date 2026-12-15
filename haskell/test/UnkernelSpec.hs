{-# LANGUAGE OverloadedStrings #-}
module UnkernelSpec (spec) where

import Prelude hiding (readFile, writeFile)
import qualified Prelude as P
import Control.Concurrent.Async (concurrently)
import Control.Exception (bracket, try)
import qualified Data.ByteString as BS
import qualified Data.ByteString.Char8 as B8
import Data.IORef (newIORef, readIORef, writeIORef)
import qualified Data.Map.Strict as Map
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

b64 :: String -> String
b64 = B8.unpack . encodeBase64 . B8.pack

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
    validateUnkernelOptions (defaultUnkernelOptions { unkernelUser = Just "" }) `shouldThrow` isInvalidInput
    validateUnkernelOptions (defaultUnkernelOptions { unkernelHomeDir = Just "bad\0home" }) `shouldThrow` isInvalidInput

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

  it "supports concurrent execs, signal partial output, pathKind/readSymlink, tar validation, installDriver, captureSnapshot, and withTerminal" $ do
    let snapReply = b64 "{\"ok\":true,\"value\":[{\"path\":\"/a\",\"kind\":\"file\",\"data\":[1,2],\"target\":[]},{\"path\":\"/b\",\"kind\":\"symlink\",\"data\":[],\"target\":[116]},{\"path\":\"/c\",\"kind\":\"directory\",\"data\":[],\"target\":[]},{\"path\":\"/d\",\"kind\":\"missing\",\"data\":[],\"target\":[]}]}"
        startReply = b64 "{\"ok\":true,\"value\":{\"path\":\"/tmp/caseyard-pty-test/sock\"}}"
        obsReply = b64 "{\"ok\":true,\"value\":{\"stdout\":[111,107],\"terminal\":[114],\"unreadInput\":[],\"status\":{\"kind\":\"exited\",\"code\":0},\"termiosRestored\":true,\"initialTermios\":[1,2],\"currentTermios\":[1,2]}}"
        closeReply = b64 "{\"ok\":true,\"value\":null}"
        mktempReply = b64 "/tmp/caseyard-driver-AbCdEf123456\n"
        symlinkReply = b64 "../target\n"
        badTarReply = b64 "not-a-tar-archive"
        mockHost = unlines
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
          , "    *'\"mktemp\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":0,\\\"stdoutBase64\\\":\\\"" ++ mktempReply ++ "\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"-L\",\"/link\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":0,\\\"stdoutBase64\\\":\\\"\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"-L\",\"/probe-err\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":2,\\\"stdoutBase64\\\":\\\"\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"-d\",\"/missing-parent\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":1,\\\"stdoutBase64\\\":\\\"\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"-d\",\"/probe-parent\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":2,\\\"stdoutBase64\\\":\\\"\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"-d\",\"/tmp/caseyard-driver-'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":0,\\\"stdoutBase64\\\":\\\"\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"test\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":1,\\\"stdoutBase64\\\":\\\"\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"readlink\",\"--\",\"/link\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":0,\\\"stdoutBase64\\\":\\\"" ++ symlinkReply ++ "\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"readlink\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":1,\\\"stdoutBase64\\\":\\\"\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"tar\",\"-c\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":0,\\\"stdoutBase64\\\":\\\"" ++ badTarReply ++ "\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"tar\",\"-x\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":0,\\\"stdoutBase64\\\":\\\"\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"snapshot\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":0,\\\"stdoutBase64\\\":\\\"" ++ snapReply ++ "\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"start\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":0,\\\"stdoutBase64\\\":\\\"" ++ startReply ++ "\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"request\"'*'close'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":0,\\\"stdoutBase64\\\":\\\"" ++ closeReply ++ "\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
          , "    *'\"request\"'*) echo \"{\\\"id\\\":$id,\\\"ok\\\":true,\\\"exitCode\\\":0,\\\"stdoutBase64\\\":\\\"" ++ obsReply ++ "\\\",\\\"stderrBase64\\\":\\\"\\\"}\" ;;"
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
        -- Empty workingDir rejected before daemon exec
        run uEnv (Command ["fast"] (Just "") []) `shouldThrow` isInvalidInput

        -- Concurrent execs on the same VM must not deadlock (out-of-order reply)
        (slowRes, fastRes) <- concurrently
          (run uEnv (Command ["slow"] Nothing []))
          (run uEnv (Command ["fast"] Nothing []))
        slowRes `shouldBe` Result 0 "slow" ""
        fastRes `shouldBe` Result 0 "fast" ""

        -- Signal termination surfaces ExecutionFailed with partial stdout/stderr
        sigRes <- try (run uEnv (Command ["sig"] Nothing [])) :: IO (Either E2EError Result)
        case sigRes of
          Left (ExecutionFailed _ out) -> out `shouldBe` Output "hello" "err"
          other -> expectationFailure ("expected ExecutionFailed with partial output, got: " ++ show other)

        -- pathKind & readSymlink
        pathKind uEnv "" `shouldThrow` isInvalidInput
        pathKind uEnv "/link" `shouldReturn` PathSymlink
        pathKind uEnv "/absent" `shouldReturn` PathMissing
        pathKind uEnv "/probe-err" `shouldThrow` isInfrastructure
        readSymlink uEnv "/link" `shouldReturn` "../target"
        readSymlink uEnv "/missing" `shouldThrow` isInfrastructure

        -- writeFile parent checks and readFile corrupt tar rejection
        writeFile uEnv "/missing-parent/f" "x" `shouldThrow` isInfrastructure
        writeFile uEnv "/probe-parent/f" "x" `shouldThrow` isInfrastructure
        readFile uEnv "/bad-tar" `shouldThrow` isInfrastructure

        -- installDriver validation & single-install guarantee
        installDriver uEnv BS.empty `shouldThrow` isInvalidInput
        driver <- installDriver uEnv "mock-driver-elf"
        installDriver uEnv "second-driver" `shouldThrow` isInvalidInput

        -- captureSnapshot validation & decoding
        captureSnapshot driver ["/bad/"] `shouldThrow` isInvalidInput
        snap <- captureSnapshot driver ["/a", "/b", "/c", "/d"]
        snapshotEntries snap `shouldBe` Map.fromList
          [ ("/a", RegularFile (BS.pack [1, 2]))
          , ("/b", Symlink "t")
          , ("/c", Directory)
          , ("/d", Missing)
          ]

        -- withTerminal validation, protocol roundtrip, and post-scope handle invalidation
        withTerminal driver (Command ["sh"] Nothing []) (defaultTerminalOptions { terminalRows = 0 }) (\_ -> pure ())
          `shouldThrow` isInvalidInput
        withTerminal driver (Command ["sh"] Nothing []) (defaultTerminalOptions { terminalTimeout = 61 }) (\_ -> pure ())
          `shouldThrow` isInvalidInput
        escapedRef <- newIORef (Nothing :: Maybe Terminal)
        withTerminal driver (Command ["sh"] Nothing []) defaultTerminalOptions $ \term -> do
          writeIORef escapedRef (Just term)
          obs <- waitTerminal term 5
          terminalStatus obs `shouldBe` TerminalExited 0
          terminalStdout obs `shouldBe` "ok"
          terminalOutput obs `shouldBe` "r"
        mEscaped <- readIORef escapedRef
        case mEscaped of
          Just t -> observeTerminal t `shouldThrow` isInvalidInput
          Nothing -> expectationFailure "expected terminal handle"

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

isInfrastructure :: E2EError -> Bool
isInfrastructure (Infrastructure _) = True
isInfrastructure _ = False
