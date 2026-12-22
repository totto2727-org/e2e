{-# LANGUAGE DeriveDataTypeable #-}
{-# LANGUAGE OverloadedStrings #-}
{-# LANGUAGE ScopedTypeVariables #-}
module Test.CLI.E2E.Internal where

import Control.Concurrent.MVar
  ( MVar
  , modifyMVar
  , modifyMVar_
  , newEmptyMVar
  , takeMVar
  , withMVar
  )
import Control.Exception
import Control.Monad (when)
import Data.Aeson hiding (Result)
import qualified Data.Aeson.KeyMap as KM
import Data.Aeson.Types (Parser, parseEither)
import Data.Bits (shiftL, shiftR, (.&.), (.|.))
import qualified Data.ByteString as BS
import qualified Data.ByteString.Char8 as B8
import qualified Data.ByteString.Lazy as LBS
import Data.IORef (IORef, atomicModifyIORef')
import qualified Data.Map.Strict as Map
import qualified Data.Text as T
import qualified Data.Text.Encoding as TE
import Data.Typeable (Typeable)
import Data.Word (Word64, Word8)
import GHC.Clock (getMonotonicTimeNSec)
import System.IO (Handle, hFlush)
import System.Timeout (timeout)

-- Output has no exit code when execution fails or ends by signal.
data Output = Output { capturedStdout :: BS.ByteString, capturedStderr :: BS.ByteString }
  deriving (Eq, Show)

data E2EError
  = InvalidInput String
  | Infrastructure String
  | DeadlineExceeded Output
  | ExecutionFailed SomeException Output
  | CleanupFailed SomeException (Maybe SomeException)
  deriving (Show, Typeable)
instance Exception E2EError

data Command = Command { args :: [String], workingDir :: Maybe String, env :: [String] }
  deriving (Eq, Show)

data Result = Result { exitCode :: Int, stdout :: BS.ByteString, stderr :: BS.ByteString }
  deriving (Eq, Show)

newtype Deadline = Deadline Word64

data PendingState = PendingState
  { pendingRequests :: Map.Map Int (MVar (Either E2EError Value))
  , pendingFailure :: Maybe E2EError
  }

data UnkernelHost = UnkernelHost
  { hostStdin :: Handle
  , hostWriteLock :: MVar ()
  , hostPending :: MVar PendingState
  , hostNextID :: IORef Int
  }

data Environment = Environment UnkernelHost String Deadline (IORef Bool)

-- Bound to one environment. The private staged executable is removed with its VM.
data Driver = Driver Environment FilePath

validateCommand :: Command -> IO ()
validateCommand c = do
  case args c of
    [] -> throwIO (InvalidInput "argv must contain an executable")
    "" : _ -> throwIO (InvalidInput "executable must not be empty")
    _ -> pure ()
  case workingDir c of
    Just "" -> throwIO (InvalidInput "working directory must not be empty")
    _ -> pure ()
  mapM_ validateString (args c ++ maybe [] (:[]) (workingDir c) ++ env c)

validateString :: String -> IO ()
validateString s = when ('\0' `elem` s) (throwIO (InvalidInput "NUL is not permitted"))

newDeadline :: Int -> IO Deadline
newDeadline seconds = do
  now <- getMonotonicTimeNSec
  pure (Deadline (now + fromIntegral seconds * 1000000000))

bounded :: Deadline -> IO a -> IO a
bounded (Deadline deadline) action = do
  now <- getMonotonicTimeNSec
  when (now >= deadline) (throwIO (DeadlineExceeded (Output BS.empty BS.empty)))
  result <- timeout (fromIntegral ((deadline - now) `div` 1000)) action
  maybe (throwIO (DeadlineExceeded (Output BS.empty BS.empty))) pure result

hostRequest :: UnkernelHost -> Value -> IO Value
hostRequest host payload = do
  reqID <- atomicModifyIORef' (hostNextID host) (\n -> (n + 1, n))
  respVar <- newEmptyMVar
  registered <- modifyMVar (hostPending host) $ \st ->
    case pendingFailure st of
      Just err -> pure (st, Left err)
      Nothing -> pure (st { pendingRequests = Map.insert reqID respVar (pendingRequests st) }, Right ())
  case registered of
    Left err -> throwIO err
    Right () -> do
      let unregister = modifyMVar_ (hostPending host) $ \st ->
            pure (st { pendingRequests = Map.delete reqID (pendingRequests st) })
          reqObj = case payload of
            Object km -> Object (KM.insert "id" (toJSON reqID) km)
            _ -> object ["id" .= reqID]
          encoded = LBS.toStrict (encode reqObj) <> "\n"
      (`onException` unregister) $ do
        withMVar (hostWriteLock host) $ \_ -> do
          BS.hPut (hostStdin host) encoded
          hFlush (hostStdin host)
        res <- takeMVar respVar
        either throwIO pure res

parseEnvEntries :: [String] -> IO (Map.Map String String)
parseEnvEntries entries = Map.fromList <$> mapM splitEntry entries
  where
    splitEntry entry = case break (== '=') entry of
      ("", _) -> throwIO (InvalidInput "environment entry must have a nonempty key")
      (k, '=' : v) -> pure (k, v)
      _ -> throwIO (InvalidInput ("environment entry must be KEY=VALUE: " ++ entry))

execRaw :: Environment -> Command -> Maybe BS.ByteString -> IO Result
execRaw (Environment host vmId deadline _) command mStdin = do
  validateCommand command
  envMap <- parseEnvEntries (env command)
  let baseFields =
        [ "op" .= ("exec" :: String)
        , "vmId" .= vmId
        , "args" .= args command
        , "env" .= envMap
        ]
      cwdField = maybe [] (\d -> ["cwd" .= d]) (workingDir command)
      stdinField = maybe [] (\b -> ["stdinBase64" .= TE.decodeUtf8 (encodeBase64 b)]) mStdin
      execute = do
        val <- bounded deadline (hostRequest host (object (baseFields ++ cwdField ++ stdinField)))
        (mCode, mSignal, outB64, errB64) <- either (throwIO . Infrastructure . ("exec response: " ++)) pure (parseEither parseExec val)
        outBytes <- either (throwIO . Infrastructure . ("stdout base64: " ++)) pure (decodeBase64 (TE.encodeUtf8 outB64))
        errBytes <- either (throwIO . Infrastructure . ("stderr base64: " ++)) pure (decodeBase64 (TE.encodeUtf8 errB64))
        case mCode of
          Just code -> pure (Result code outBytes errBytes)
          Nothing ->
            let reason = Infrastructure ("command terminated by signal " ++ maybe "unknown" show mSignal)
             in throwIO (ExecutionFailed (toException reason) (Output outBytes errBytes))
  execute `catch` \(failure :: SomeException) ->
    case fromException failure of
      Just (_ :: SomeAsyncException) -> throwIO failure
      Nothing -> case fromException failure of
        Just (DeadlineExceeded _) -> throwIO failure
        Just (InvalidInput _) -> throwIO failure
        Just (ExecutionFailed _ _) -> throwIO failure
        _ -> throwIO (ExecutionFailed failure (Output BS.empty BS.empty))
  where
    parseExec :: Value -> Parser (Maybe Int, Maybe Int, T.Text, T.Text)
    parseExec = withObject "ExecResponse" $ \o ->
      (,,,)
        <$> o .:? "exitCode"
        <*> o .:? "signal"
        <*> o .:? "stdoutBase64" .!= T.empty
        <*> o .:? "stderrBase64" .!= T.empty

run :: Environment -> Command -> IO Result
run environment command = execRaw environment command Nothing

-- | Standard RFC 4648 Base64 encoder (no extra Hackage dependency).
encodeBase64 :: BS.ByteString -> BS.ByteString
encodeBase64 bs = BS.pack (go (BS.unpack bs))
  where
    alphabet = B8.pack "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    enc :: Int -> Word8
    enc i = BS.index alphabet i
    pad :: Word8
    pad = 61 -- '='
    go [] = []
    go [a] =
      let x = fromIntegral a :: Int
       in [enc (x `shiftR` 2), enc ((x .&. 0x03) `shiftL` 4), pad, pad]
    go [a, b] =
      let x = (fromIntegral a `shiftL` 8) .|. fromIntegral b :: Int
       in [enc (x `shiftR` 10), enc ((x `shiftR` 4) .&. 0x3F), enc ((x .&. 0x0F) `shiftL` 2), pad]
    go (a:b:c:rest) =
      let x = (fromIntegral a `shiftL` 16) .|. (fromIntegral b `shiftL` 8) .|. fromIntegral c :: Int
       in enc (x `shiftR` 18)
          : enc ((x `shiftR` 12) .&. 0x3F)
          : enc ((x `shiftR` 6) .&. 0x3F)
          : enc (x .&. 0x3F)
          : go rest

-- | Standard RFC 4648 Base64 decoder.
decodeBase64 :: BS.ByteString -> Either String BS.ByteString
decodeBase64 raw =
  let cleaned = BS.filter (\b -> b /= 10 && b /= 13 && b /= 32 && b /= 9) raw
   in if BS.length cleaned `mod` 4 /= 0
        then Left "base64 length must be a multiple of 4"
        else BS.pack <$> go (BS.unpack cleaned)
  where
    dec :: Word8 -> Either String Int
    dec w
      | w >= 65 && w <= 90 = Right (fromIntegral (w - 65))
      | w >= 97 && w <= 122 = Right (fromIntegral (w - 71))
      | w >= 48 && w <= 57 = Right (fromIntegral (w + 4))
      | w == 43 = Right 62
      | w == 47 = Right 63
      | otherwise = Left ("invalid base64 byte: " ++ show w)
    go [] = Right []
    go [a, b, 61, 61] = do
      va <- dec a
      vb <- dec b
      let x = (va `shiftL` 6) .|. vb
      Right [fromIntegral (x `shiftR` 4)]
    go [a, b, c, 61] = do
      va <- dec a
      vb <- dec b
      vc <- dec c
      let x = (va `shiftL` 12) .|. (vb `shiftL` 6) .|. vc
      Right [fromIntegral (x `shiftR` 10), fromIntegral ((x `shiftR` 2) .&. 0xFF)]
    go (a:b:c:d:rest) = do
      va <- dec a
      vb <- dec b
      vc <- dec c
      vd <- dec d
      let x = (va `shiftL` 18) .|. (vb `shiftL` 12) .|. (vc `shiftL` 6) .|. vd
      tailBytes <- go rest
      Right (fromIntegral (x `shiftR` 16) : fromIntegral ((x `shiftR` 8) .&. 0xFF) : fromIntegral (x .&. 0xFF) : tailBytes)
    go _ = Left "truncated base64 quantum"
