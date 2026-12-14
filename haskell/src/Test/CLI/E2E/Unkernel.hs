{-# LANGUAGE OverloadedStrings #-}
{-# LANGUAGE ScopedTypeVariables #-}
module Test.CLI.E2E.Unkernel
  ( defaultUnkernelFlakeRef
  , defaultUnkernelFlakeAttr
  , UnkernelOptions(..)
  , defaultUnkernelOptions
  , PreparedUnkernelImage(..)
  , prepareUnkernelImage
  , UnkernelEnvironment
  , unkernelVmID
  , withUnkernelEnvironment
  , unkernelRun
  , unkernelWriteFile
  , unkernelReadFile
  , unkernelPathKind
  , unkernelReadSymlink
  , validateUnkernelOptions
  , encodeBase64
  , decodeBase64
  ) where

import Control.Concurrent.Async (async, cancel, waitCatch)
import Control.Concurrent.MVar (MVar, newMVar, withMVar)
import Control.Exception
import Control.Monad (unless, void, when)
import qualified Codec.Archive.Tar as Tar
import qualified Codec.Archive.Tar.Entry as Tar
import Data.Aeson hiding (Result)
import qualified Data.Aeson.KeyMap as KM
import Data.Aeson.Types (Parser, parseEither)
import Data.Bits (shiftL, shiftR, (.&.), (.|.))
import qualified Data.ByteString as BS
import qualified Data.ByteString.Char8 as B8
import qualified Data.ByteString.Lazy as LBS
import Data.IORef (IORef, atomicModifyIORef', newIORef)
import qualified Data.Map.Strict as Map
import Data.Maybe (catMaybes)
import qualified Data.Text as T
import qualified Data.Text.Encoding as TE
import Data.Word (Word8)
import System.Environment (lookupEnv)
import System.Exit (ExitCode(..))
import System.FilePath.Posix (takeDirectory, takeFileName)
import System.IO (Handle, hClose, hFlush, hGetLine, hSetBinaryMode)
import qualified System.IO as IO
import System.Process
  ( CreateProcess(std_in, std_out, std_err)
  , StdStream(CreatePipe)
  , createProcess
  , proc
  , terminateProcess
  , waitForProcess
  )
import System.Timeout (timeout)
import Test.CLI.E2E (PathKind(..))
import Test.CLI.E2E.Internal

defaultUnkernelFlakeRef :: String
defaultUnkernelFlakeRef = "github:totto2727-org/unkernel-nixos/a42037596628c8487d413bf12d46b7b68cbb2034"

defaultUnkernelFlakeAttr :: String
defaultUnkernelFlakeAttr = "nixos-kw-init-slim"

data UnkernelOptions = UnkernelOptions
  { unkernelFlakeDir :: Maybe FilePath
  , unkernelFlakeRef :: Maybe String
  , unkernelFlakeAttr :: Maybe String
  , unkernelDistroFile :: Maybe FilePath
  , unkernelCacheDir :: Maybe FilePath
  , unkernelHostBinary :: Maybe FilePath
  , unkernelMemoryMiB :: Maybe Int
  , unkernelVcpus :: Maybe Int
  } deriving (Eq, Show)

defaultUnkernelOptions :: UnkernelOptions
defaultUnkernelOptions = UnkernelOptions
  { unkernelFlakeDir = Nothing
  , unkernelFlakeRef = Nothing
  , unkernelFlakeAttr = Nothing
  , unkernelDistroFile = Nothing
  , unkernelCacheDir = Nothing
  , unkernelHostBinary = Nothing
  , unkernelMemoryMiB = Nothing
  , unkernelVcpus = Nothing
  }

data PreparedUnkernelImage = PreparedUnkernelImage
  { preparedInputHash :: String
  , preparedErofsPath :: FilePath
  , preparedSnapshotPath :: FilePath
  , preparedReusedErofs :: Bool
  , preparedReusedSnapshot :: Bool
  } deriving (Eq, Show)

data UnkernelHost = UnkernelHost
  { hostStdin :: Handle
  , hostStdout :: Handle
  , hostLock :: MVar ()
  , hostNextID :: IORef Int
  }

data UnkernelEnvironment = UnkernelEnvironment UnkernelHost String Deadline

unkernelVmID :: UnkernelEnvironment -> String
unkernelVmID (UnkernelEnvironment _ vid _) = vid

validateUnkernelOptions :: UnkernelOptions -> IO ()
validateUnkernelOptions opts = do
  let sources = length (catMaybes [unkernelFlakeDir opts, unkernelFlakeRef opts, unkernelDistroFile opts])
  when (sources > 1) $
    throwIO (InvalidInput "set at most one of unkernelFlakeDir, unkernelFlakeRef, or unkernelDistroFile")
  mapM_ validateOptString
    [ ("unkernelFlakeDir", unkernelFlakeDir opts)
    , ("unkernelFlakeRef", unkernelFlakeRef opts)
    , ("unkernelFlakeAttr", unkernelFlakeAttr opts)
    , ("unkernelDistroFile", unkernelDistroFile opts)
    , ("unkernelCacheDir", unkernelCacheDir opts)
    , ("unkernelHostBinary", unkernelHostBinary opts)
    ]
  case unkernelMemoryMiB opts of
    Just m | m <= 0 -> throwIO (InvalidInput "unkernelMemoryMiB must be positive")
    _ -> pure ()
  case unkernelVcpus opts of
    Just v | v <= 0 -> throwIO (InvalidInput "unkernelVcpus must be positive")
    _ -> pure ()
  where
    validateOptString (_, Nothing) = pure ()
    validateOptString (label, Just val) = do
      validateString val
      when (null val) (throwIO (InvalidInput (label ++ " must not be empty")))

resolveHostBinary :: UnkernelOptions -> IO FilePath
resolveHostBinary opts = case unkernelHostBinary opts of
  Just bin -> pure bin
  Nothing -> do
    fromEnv <- lookupEnv "CASEYARD_UNKERNEL_BIN"
    case fromEnv of
      Just bin | not (null bin) -> do
        validateString bin
        pure bin
      _ -> pure "caseyard-unkernel"

buildSubcommandArgs :: String -> UnkernelOptions -> [String]
buildSubcommandArgs subcommand opts =
  [subcommand]
    ++ sourceArgs
    ++ optFlag "--cache-dir" (unkernelCacheDir opts)
    ++ maybe [] (\m -> ["--mem", show m]) (unkernelMemoryMiB opts)
    ++ maybe [] (\v -> ["--cpus", show v]) (unkernelVcpus opts)
  where
    attr = maybe defaultUnkernelFlakeAttr id (unkernelFlakeAttr opts)
    sourceArgs = case (unkernelDistroFile opts, unkernelFlakeDir opts, unkernelFlakeRef opts) of
      (Just df, _, _) -> ["--distro-file", df]
      (_, Just fd, _) -> ["--flake-dir", fd, "--flake-attr", attr]
      (_, _, Just fr) -> ["--flake-ref", fr, "--flake-attr", attr]
      (Nothing, Nothing, Nothing) -> ["--flake-ref", defaultUnkernelFlakeRef, "--flake-attr", attr]
    optFlag _ Nothing = []
    optFlag flag (Just v) = [flag, v]

prepareUnkernelImage :: UnkernelOptions -> IO PreparedUnkernelImage
prepareUnkernelImage opts = do
  validateUnkernelOptions opts
  binary <- resolveHostBinary opts
  let cp = (proc binary (buildSubcommandArgs "prepare" opts))
        { std_out = CreatePipe
        , std_err = CreatePipe
        }
  (_, mOut, mErr, ph) <- createProcess cp
  case (mOut, mErr) of
    (Just hOut, Just hErr) -> do
      hSetBinaryMode hOut True
      hSetBinaryMode hErr True
      outAsync <- async (BS.hGetContents hOut)
      errAsync <- async (BS.hGetContents hErr)
      code <- waitForProcess ph
      outBytes <- either (throwIO . Infrastructure . show) pure =<< waitCatch outAsync
      errBytes <- either (throwIO . Infrastructure . show) pure =<< waitCatch errAsync
      case code of
        ExitSuccess -> decodePrepared outBytes
        ExitFailure n ->
          throwIO (Infrastructure ("caseyard-unkernel prepare failed (exit " ++ show n ++ "): " ++ B8.unpack errBytes))
    _ -> throwIO (Infrastructure "failed to capture caseyard-unkernel prepare pipes")
  where
    decodePrepared bytes = do
      value <- either (throwIO . Infrastructure . ("prepare JSON: " ++)) pure (eitherDecodeStrict' bytes)
      either (throwIO . Infrastructure . ("prepare fields: " ++)) pure (parseEither parser value)
    parser :: Value -> Parser PreparedUnkernelImage
    parser = withObject "PreparedUnkernelImage" $ \o ->
      PreparedUnkernelImage
        <$> o .: "inputHash"
        <*> o .: "erofsPath"
        <*> o .: "snapshotPath"
        <*> o .: "reusedErofs"
        <*> o .: "reusedSnapshot"

withUnkernelEnvironment :: UnkernelOptions -> (UnkernelEnvironment -> IO a) -> IO a
withUnkernelEnvironment opts use = do
  validateUnkernelOptions opts
  binary <- resolveHostBinary opts
  deadline <- newDeadline 60
  let cp = (proc binary (buildSubcommandArgs "serve" opts))
        { std_in = CreatePipe
        , std_out = CreatePipe
        , std_err = CreatePipe
        }
  mask $ \restore -> do
    (mIn, mOut, mErr, ph) <- createProcess cp
    case (mIn, mOut, mErr) of
      (Just hIn, Just hOut, Just hErr) -> do
        hSetBinaryMode hIn True
        hSetBinaryMode hOut True
        hSetBinaryMode hErr True
        stderrDrainer <- async (void (BS.hGetContents hErr))
        lock <- newMVar ()
        nextID <- newIORef 1
        let host = UnkernelHost hIn hOut lock nextID
        vmRef <- newIORef (Nothing :: Maybe String)
        let cleanup = do
              cleanupDeadline <- newDeadline 30
              mVm <- atomicModifyIORef' vmRef (\v -> (Nothing, v))
              bounded cleanupDeadline $ do
                case mVm of
                  Just vid -> void (try (hostRequest host (object ["op" .= ("close" :: String), "vmId" .= vid])) :: IO (Either SomeException Value))
                  Nothing -> pure ()
                void (try (hostRequest host (object ["op" .= ("shutdown" :: String)])) :: IO (Either SomeException Value))
                void (try (hClose hIn) :: IO (Either SomeException ()))
                void (try (hClose hOut) :: IO (Either SomeException ()))
                void (try (terminateProcess ph) :: IO (Either SomeException ()))
                void (try (waitForProcess ph) :: IO (Either SomeException ExitCode))
                cancel stderrDrainer
        result <- try $ restore $ do
          -- Wait for ready handshake
          bounded deadline $ do
            line <- hGetLine hOut
            val <- either (throwIO . Infrastructure . ("ready JSON: " ++)) pure (eitherDecodeStrict' (B8.pack line))
            ready <- either (throwIO . Infrastructure . ("ready field: " ++)) pure
              (parseEither (withObject "ready" (.: "ready")) val)
            unless ready (throwIO (Infrastructure "unkernel host did not report ready"))
          openVal <- bounded deadline (hostRequest host (object ["op" .= ("open" :: String)]))
          vmId <- either (throwIO . Infrastructure . ("open response: " ++)) pure
            (parseEither (withObject "open" (.: "vmId")) openVal)
          atomicModifyIORef' vmRef (\_ -> (Just vmId, ()))
          use (UnkernelEnvironment host vmId deadline)
        removed <- try cleanup
        case (result, removed) of
          (Right value, Right ()) -> pure value
          (Left err, Right ()) -> throwIO (err :: SomeException)
          (Right _, Left err) | Just (_ :: SomeAsyncException) <- fromException err -> throwIO err
          (Right _, Left err) -> throwIO (CleanupFailed err Nothing)
          (Left err, Left cleanupError) -> do
            void (try (timeout 1000000 (IO.hPutStrLn IO.stderr
              ("Haskell Unkernel E2E cleanup failed: " ++ displayException (cleanupError :: SomeException))))
              :: IO (Either SomeException (Maybe ())))
            throwIO (err :: SomeException)
      _ -> do
        void (try (terminateProcess ph) :: IO (Either SomeException ()))
        throwIO (Infrastructure "failed to open caseyard-unkernel serve pipes")

hostRequest :: UnkernelHost -> Value -> IO Value
hostRequest host payload = withMVar (hostLock host) $ \_ -> do
  reqID <- atomicModifyIORef' (hostNextID host) (\n -> (n + 1, n))
  let reqObj = case payload of
        Object km -> Object (KM.insert "id" (toJSON reqID) km)
        _ -> object ["id" .= reqID]
      encoded = LBS.toStrict (encode reqObj) <> "\n"
  BS.hPut (hostStdin host) encoded
  hFlush (hostStdin host)
  readMatching reqID
  where
    readMatching reqID = do
      line <- hGetLine (hostStdout host)
      if null line
        then readMatching reqID
        else do
          val <- either (throwIO . Infrastructure . ("host JSON: " ++)) pure (eitherDecodeStrict' (B8.pack line))
          parsed <- either (throwIO . Infrastructure . ("host envelope: " ++)) pure (parseEither parseEnvelope val)
          case parsed of
            (Just respID, ok, mErr)
              | respID == reqID ->
                  if ok
                    then pure val
                    else throwIO (Infrastructure (maybe "unkernel host error" id mErr))
              | respID == 0 && not ok ->
                  throwIO (Infrastructure (maybe "unkernel protocol error" id mErr))
            _ -> readMatching reqID
    parseEnvelope = withObject "HostResponse" $ \o ->
      (,,) <$> o .:? "id" <*> o .:? "ok" .!= False <*> o .:? "error"

parseEnvEntries :: [String] -> IO (Map.Map String String)
parseEnvEntries entries = Map.fromList <$> mapM splitEntry entries
  where
    splitEntry entry = case break (== '=') entry of
      ("", _) -> throwIO (InvalidInput "environment entry must have a nonempty key")
      (k, '=' : v) -> pure (k, v)
      _ -> throwIO (InvalidInput ("environment entry must be KEY=VALUE: " ++ entry))

unkernelExecRaw :: UnkernelEnvironment -> Command -> Maybe BS.ByteString -> IO Result
unkernelExecRaw (UnkernelEnvironment host vmId deadline) command mStdin = do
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
  val <- bounded deadline (hostRequest host (object (baseFields ++ cwdField ++ stdinField)))
  (code, outB64, errB64) <- either (throwIO . Infrastructure . ("exec response: " ++)) pure (parseEither parseExec val)
  outBytes <- either (throwIO . Infrastructure . ("stdout base64: " ++)) pure (decodeBase64 (TE.encodeUtf8 outB64))
  errBytes <- either (throwIO . Infrastructure . ("stderr base64: " ++)) pure (decodeBase64 (TE.encodeUtf8 errB64))
  pure (Result code outBytes errBytes)
  where
    parseExec = withObject "ExecResponse" $ \o ->
      (,,)
        <$> o .: "exitCode"
        <*> o .:? "stdoutBase64" .!= T.empty
        <*> o .:? "stderrBase64" .!= T.empty

unkernelRun :: UnkernelEnvironment -> Command -> IO Result
unkernelRun environment command = unkernelExecRaw environment command Nothing

unkernelWriteFile :: UnkernelEnvironment -> FilePath -> BS.ByteString -> IO ()
unkernelWriteFile environment path bytes = do
  validateString path
  let base = takeFileName path
      parent = takeDirectory path
  when (null base || base == "." || base == "..") (throwIO (InvalidInput "file path must name a file"))
  tarPath <- either (throwIO . InvalidInput) pure (Tar.toTarPath False base)
  let entry = (Tar.fileEntry tarPath (LBS.fromStrict bytes)) { Tar.entryPermissions = 0o644 }
      archive = LBS.toStrict (Tar.write [entry])
  dirCheck <- unkernelRun environment (Command ["test", "-d", parent] Nothing [])
  unless (exitCode dirCheck == 0) (throwIO (Infrastructure ("target directory does not exist: " ++ parent)))
  extracted <- unkernelExecRaw environment
    (Command ["tar", "-x", "-p", "--no-same-owner", "-f", "-", "-C", parent] Nothing [])
    (Just archive)
  unless (exitCode extracted == 0)
    (throwIO (Infrastructure ("tar extract failed (exit " ++ show (exitCode extracted) ++ "): " ++ B8.unpack (stderr extracted))))

unkernelReadFile :: UnkernelEnvironment -> FilePath -> IO BS.ByteString
unkernelReadFile environment path = do
  validateString path
  let base = takeFileName path
      parent = takeDirectory path
  when (null base || base == "." || base == "..") (throwIO (InvalidInput "file path must name a file"))
  archived <- unkernelRun environment (Command ["tar", "-c", "--no-recursion", "-f", "-", "-C", parent, "--", base] Nothing [])
  unless (exitCode archived == 0)
    (throwIO (Infrastructure ("tar create failed (exit " ++ show (exitCode archived) ++ "): " ++ B8.unpack (stderr archived))))
  let collect Tar.Done = pure []
      collect (Tar.Fail err) = throwIO (Infrastructure ("file archive: " ++ show err))
      collect (Tar.Next entry rest) = case Tar.entryContent entry of
        Tar.NormalFile content _ -> (LBS.toStrict content :) <$> collect rest
        _ -> throwIO (Infrastructure "file archive contains a non-regular entry")
  files <- collect (Tar.read (LBS.fromStrict (stdout archived)))
  case files of
    [content] -> pure content
    _ -> throwIO (Infrastructure "file archive must contain exactly one regular file")

unkernelProbe :: UnkernelEnvironment -> String -> FilePath -> IO Bool
unkernelProbe environment flag path = do
  result <- unkernelRun environment (Command ["test", flag, path] Nothing [])
  case exitCode result of
    0 -> pure True
    1 -> pure False
    code -> throwIO (Infrastructure ("path probe exit code " ++ show code ++ ": " ++ show result))

validatePhysicalPath :: FilePath -> IO ()
validatePhysicalPath path = do
  validateString path
  when (null path) (throwIO (InvalidInput "path must not be empty"))

unkernelPathKind :: UnkernelEnvironment -> FilePath -> IO PathKind
unkernelPathKind environment path = do
  validatePhysicalPath path
  classify [("-L", PathSymlink), ("-f", PathRegularFile), ("-d", PathDirectory), ("-e", PathOther)]
  where
    classify [] = pure PathMissing
    classify ((flag, kind):rest) = do
      matches <- unkernelProbe environment flag path
      if matches then pure kind else classify rest

unkernelReadSymlink :: UnkernelEnvironment -> FilePath -> IO BS.ByteString
unkernelReadSymlink environment path = do
  validatePhysicalPath path
  result <- unkernelRun environment (Command ["readlink", "--", path] Nothing [])
  case BS.unsnoc (stdout result) of
    Just (target, 10) | exitCode result == 0 && BS.null (stderr result) -> pure target
    _ -> throwIO (Infrastructure ("symbolic link read failed: " ++ show result))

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
