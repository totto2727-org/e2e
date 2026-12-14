{-# LANGUAGE OverloadedStrings #-}
module UnkernelSpec (spec) where

import qualified Data.ByteString as BS
import Test.Hspec
import Test.CLI.E2E (E2EError(..))
import Test.CLI.E2E.Unkernel

spec :: Spec
spec = describe "Test.CLI.E2E.Unkernel" $ do
  it "uses pinned totto2727-org/unkernel-nixos v0.2.1 nixos-kw-init-slim by default" $ do
    defaultUnkernelFlakeRef `shouldBe` "github:totto2727-org/unkernel-nixos/a42037596628c8487d413bf12d46b7b68cbb2034"
    defaultUnkernelFlakeAttr `shouldBe` "nixos-kw-init-slim"
    validateUnkernelOptions defaultUnkernelOptions `shouldReturn` ()

  it "rejects conflicting source options and invalid bounds" $ do
    let conflicting = defaultUnkernelOptions
          { unkernelFlakeDir = Just "/tmp/a"
          , unkernelFlakeRef = Just "github:org/repo"
          }
    validateUnkernelOptions conflicting `shouldThrow` isInvalidInput
    validateUnkernelOptions (defaultUnkernelOptions { unkernelMemoryMiB = Just 0 }) `shouldThrow` isInvalidInput
    validateUnkernelOptions (defaultUnkernelOptions { unkernelVcpus = Just (-1) }) `shouldThrow` isInvalidInput
    validateUnkernelOptions (defaultUnkernelOptions { unkernelFlakeAttr = Just "" }) `shouldThrow` isInvalidInput
    validateUnkernelOptions (defaultUnkernelOptions { unkernelCacheDir = Just "bad\0path" }) `shouldThrow` isInvalidInput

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
