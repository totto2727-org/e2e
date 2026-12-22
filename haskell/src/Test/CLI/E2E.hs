{-# LANGUAGE OverloadedStrings #-}
{-# LANGUAGE ScopedTypeVariables #-}
module Test.CLI.E2E
  ( Command(..), Result(..), Output(..), E2EError(..), Environment
  , defaultFlakeRef, defaultFlakeAttr
  , UnkernelOptions(..), defaultUnkernelOptions
  , PreparedUnkernelImage(..), decodePreparedUnkernelImage, prepareImage
  , validateUnkernelOptions, validateCommand
  , withEnvironment, vmID, Driver, installDriver
  , run, writeFile, readFile, PathKind(..), pathKind, readSymlink
  , SnapshotEntry(..), FileSystemSnapshot(..), captureSnapshot
  , module Test.CLI.E2E.Terminal
  , encodeBase64, decodeBase64
  ) where

import Prelude hiding (readFile, writeFile)
import Control.Concurrent.Async (async, cancel, waitCatch)
import Control.Concurrent.MVar (MVar, modifyMVar, newEmptyMVar, newMVar, takeMVar, tryPutMVar)
import Control.Exception
import Control.Monad (unless, void, when)
import qualified Codec.Archive.Tar as Tar
import qualified Codec.Archive.Tar.Entry as Tar
import Data.Aeson hiding (Result)
import Data.Aeson.Types (Parser, parseEither)
import qualified Data.ByteString as BS
import qualified Data.ByteString.Char8 as B8
import qualified Data.ByteString.Lazy as LBS
import Data.IORef (IORef, atomicModifyIORef', newIORef, readIORef)
import Data.List (isPrefixOf)
import qualified Data.Map.Strict as Map
import Data.Maybe (catMaybes)
import qualified Data.Set as Set
import qualified Data.Text as T
import qualified Data.Text.Encoding as TE
import System.Environment (lookupEnv)
import System.Exit (ExitCode(..))
import System.FilePath.Posix (takeDirectory, takeFileName)
import System.IO (Handle, hClose, hSetBinaryMode)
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
import Test.CLI.E2E.Internal
import Test.CLI.E2E.Terminal

defaultFlakeRef :: String
defaultFlakeRef = "github:totto2727-org/unkernel-nixos/a42037596628c8487d413bf12d46b7b68cbb2034"

defaultFlakeAttr :: String
defaultFlakeAttr = "nixos-kw-init-slim"

stderrTailLimit :: Int
stderrTailLimit = 16 * 1024

data UnkernelOptions = UnkernelOptions
  { unkernelFlakeDir :: Maybe FilePath
  , unkernelFlakeRef :: Maybe String
  , unkernelFlakeAttr :: Maybe String
  , unkernelDistroFile :: Maybe FilePath
  , unkernelCacheDir :: Maybe FilePath
  , unkernelKernelCacheDir :: Maybe FilePath
  , unkernelHostBinary :: Maybe FilePath
  , unkernelMemoryMiB :: Maybe Int
  , unkernelVcpus :: Maybe Int
  , unkernelUser :: Maybe String
  , unkernelHomeDir :: Maybe FilePath
  , unkernelOffline :: Bool
  } deriving (Eq, Show)

defaultUnkernelOptions :: UnkernelOptions
defaultUnkernelOptions = UnkernelOptions
  { unkernelFlakeDir = Nothing
  , unkernelFlakeRef = Nothing
  , unkernelFlakeAttr = Nothing
  , unkernelDistroFile = Nothing
  , unkernelCacheDir = Nothing
  , unkernelKernelCacheDir = Nothing
  , unkernelHostBinary = Nothing
  , unkernelMemoryMiB = Nothing
  , unkernelVcpus = Nothing
  , unkernelUser = Nothing
  , unkernelHomeDir = Nothing
  , unkernelOffline = False
  }

data PreparedUnkernelImage = PreparedUnkernelImage
  { preparedErofsHash :: String
  , preparedSnapshotHash :: String
  , preparedErofsPath :: FilePath
  , preparedSnapshotPath :: FilePath
  , preparedErofsCacheHit :: Bool
  , preparedSnapshotCacheHit :: Bool
  } deriving (Eq, Show)

vmID :: Environment -> String
vmID (Environment _ ident _ _) = ident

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
    , ("unkernelKernelCacheDir", unkernelKernelCacheDir opts)
    , ("unkernelHostBinary", unkernelHostBinary opts)
    , ("unkernelUser", unkernelUser opts)
    , ("unkernelHomeDir", unkernelHomeDir opts)
    ]
  case unkernelMemoryMiB opts of
    Just m | m < 0 -> throwIO (InvalidInput "unkernelMemoryMiB must be non-negative")
    _ -> pure ()
  case unkernelVcpus opts of
    Just v | v < 0 -> throwIO (InvalidInput "unkernelVcpus must be non-negative")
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
    fromEnv <- lookupEnv "CASEYARD_HOST_DRIVER_UNKERNEL_BIN"
    case fromEnv of
      Just bin | not (null bin) -> do
        validateString bin
        pure bin
      _ -> pure "caseyard-host-driver-unkernel"

buildSubcommandArgs :: String -> UnkernelOptions -> [String]
buildSubcommandArgs subcommand opts =
  [subcommand]
    ++ sourceArgs
    ++ optFlag "--cache-dir" (unkernelCacheDir opts)
    ++ optFlag "--unkernel-cache-dir" (unkernelKernelCacheDir opts)
    ++ maybe [] (\m -> ["--mem", show m]) (unkernelMemoryMiB opts)
    ++ maybe [] (\v -> ["--cpus", show v]) (unkernelVcpus opts)
    ++ optFlag "--user" (unkernelUser opts)
    ++ optFlag "--home" (unkernelHomeDir opts)
    ++ ["--offline" | unkernelOffline opts]
  where
    attr = maybe defaultFlakeAttr id (unkernelFlakeAttr opts)
    sourceArgs = case (unkernelDistroFile opts, unkernelFlakeDir opts, unkernelFlakeRef opts) of
      (Just df, _, _) -> ["--distro-file", df]
      (_, Just fd, _) -> ["--flake-dir", fd, "--flake-attr", attr]
      (_, _, Just fr) -> ["--flake-ref", fr, "--flake-attr", attr]
      (Nothing, Nothing, Nothing) -> ["--flake-ref", defaultFlakeRef, "--flake-attr", attr]
    optFlag _ Nothing = []
    optFlag flag (Just v) = [flag, v]

trimAscii :: BS.ByteString -> BS.ByteString
trimAscii = BS.dropWhile isSpace . BS.dropWhileEnd isSpace
  where
    isSpace b = b == 32 || b == 9 || b == 10 || b == 13

decodePreparedUnkernelImage :: BS.ByteString -> Either String PreparedUnkernelImage
decodePreparedUnkernelImage raw = do
  let nonEmptyLines = filter (not . BS.null) (map trimAscii (B8.lines raw))
  lastLine <- case reverse nonEmptyLines of
    (l : _) -> Right l
    [] -> Left "empty output from caseyard-host-driver-unkernel prepare"
  value <- either (Left . ("prepare JSON: " ++)) Right (eitherDecodeStrict' lastLine)
  either (Left . ("prepare fields: " ++)) Right (parseEither parser value)
  where
    parser :: Value -> Parser PreparedUnkernelImage
    parser = withObject "PreparedUnkernelImage" $ \o ->
      PreparedUnkernelImage
        <$> o .: "erofsHash"
        <*> o .: "snapshotHash"
        <*> o .: "erofsPath"
        <*> o .: "snapshotPath"
        <*> o .: "erofsCacheHit"
        <*> o .: "snapshotCacheHit"

prepareImage :: UnkernelOptions -> IO PreparedUnkernelImage
prepareImage opts = do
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
      let reap = do
            void (try (terminateProcess ph) :: IO (Either SomeException ()))
            void (try (waitForProcess ph) :: IO (Either SomeException ExitCode))
            cancel outAsync
            cancel errAsync
      (`onException` reap) $ do
        code <- waitForProcess ph
        outBytes <- either (throwIO . Infrastructure . show) pure =<< waitCatch outAsync
        errBytes <- either (throwIO . Infrastructure . show) pure =<< waitCatch errAsync
        case code of
          ExitSuccess -> either (throwIO . Infrastructure) pure (decodePreparedUnkernelImage outBytes)
          ExitFailure n ->
            throwIO (Infrastructure ("caseyard-host-driver-unkernel prepare failed (exit " ++ show n ++ "): " ++ B8.unpack errBytes))
    _ -> do
      void (try (terminateProcess ph) :: IO (Either SomeException ()))
      void (try (waitForProcess ph) :: IO (Either SomeException ExitCode))
      throwIO (Infrastructure "failed to capture caseyard-host-driver-unkernel prepare pipes")

failAllPending :: MVar PendingState -> MVar (Either E2EError ()) -> E2EError -> IO ()
failAllPending pendingVar readyVar err = do
  void (tryPutMVar readyVar (Left err))
  waiters <- modifyMVar pendingVar $ \st ->
    pure (PendingState Map.empty (Just err), Map.elems (pendingRequests st))
  mapM_ (\mv -> void (tryPutMVar mv (Left err))) waiters

drainStderrTail :: Handle -> IORef BS.ByteString -> IO ()
drainStderrTail hErr tailRef = loop
  where
    loop = do
      chunk <- BS.hGetSome hErr 4096
      unless (BS.null chunk) $ do
        atomicModifyIORef' tailRef $ \prev ->
          let combined = prev <> chunk
              trimmed = if BS.length combined > stderrTailLimit
                then BS.drop (BS.length combined - stderrTailLimit) combined
                else combined
           in (trimmed, ())
        loop

withEnvironment :: UnkernelOptions -> (Environment -> IO a) -> IO a
withEnvironment opts use = do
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
        stderrTailRef <- newIORef BS.empty
        stderrDrainer <- async (void (try (drainStderrTail hErr stderrTailRef) :: IO (Either SomeException ())))
        writeLock <- newMVar ()
        pendingVar <- newMVar (PendingState Map.empty Nothing)
        readyVar <- newEmptyMVar
        nextID <- newIORef 1
        let host = UnkernelHost hIn writeLock pendingVar nextID
            parseEnvelope = withObject "HostResponse" $ \o ->
              (,,,) <$> o .:? "ready" <*> o .:? "id" <*> o .:? "ok" .!= False <*> o .:? "error"
            readerLoop = do
              lineRes <- try (B8.hGetLine hOut) :: IO (Either IOException BS.ByteString)
              case lineRes of
                Left _ -> do
                  tailBytes <- readIORef stderrTailRef
                  let suffix = if BS.null (trimAscii tailBytes)
                        then ""
                        else ": " ++ B8.unpack (trimAscii tailBytes)
                  failAllPending pendingVar readyVar (Infrastructure ("caseyard-host-driver-unkernel host exited unexpectedly" ++ suffix))
                Right rawLine -> do
                  let line = trimAscii rawLine
                  if BS.null line
                    then readerLoop
                    else case eitherDecodeStrict' line of
                      Left decodeErr ->
                        failAllPending pendingVar readyVar (Infrastructure ("host JSON: " ++ decodeErr))
                      Right val -> case parseEither parseEnvelope val of
                        Left envErr ->
                          failAllPending pendingVar readyVar (Infrastructure ("host envelope: " ++ envErr))
                        Right (Just True, _, _, _) -> do
                          void (tryPutMVar readyVar (Right ()))
                          readerLoop
                        Right (_, Just 0, False, mErrMsg) ->
                          failAllPending pendingVar readyVar (Infrastructure (maybe "unkernel protocol error" id mErrMsg))
                        Right (_, Just respID, ok, mErrMsg) -> do
                          mWaiter <- modifyMVar pendingVar $ \st ->
                            pure (st { pendingRequests = Map.delete respID (pendingRequests st) }, Map.lookup respID (pendingRequests st))
                          case mWaiter of
                            Just mv ->
                              let outcome = if ok
                                    then Right val
                                    else Left (Infrastructure (maybe "unkernel host error" id mErrMsg))
                               in void (tryPutMVar mv outcome)
                            Nothing -> pure ()
                          readerLoop
                        Right _ -> readerLoop
        stdoutReader <- async readerLoop
        vmRef <- newIORef (Nothing :: Maybe String)
        let forceReap = do
              void (try (hClose hIn) :: IO (Either SomeException ()))
              void (try (hClose hOut) :: IO (Either SomeException ()))
              void (try (hClose hErr) :: IO (Either SomeException ()))
              void (try (terminateProcess ph) :: IO (Either SomeException ()))
              void (try (timeout 5000000 (waitForProcess ph)) :: IO (Either SomeException (Maybe ExitCode)))
              cancel stdoutReader
              cancel stderrDrainer
            cleanup = (`finally` forceReap) $ do
              cleanupDeadline <- newDeadline 30
              mVm <- atomicModifyIORef' vmRef (\v -> (Nothing, v))
              bounded cleanupDeadline $ do
                case mVm of
                  Just vid -> void (try (hostRequest host (object ["op" .= ("close" :: String), "vmId" .= vid])) :: IO (Either SomeException Value))
                  Nothing -> pure ()
                void (try (hostRequest host (object ["op" .= ("shutdown" :: String)])) :: IO (Either SomeException Value))
        result <- try $ restore $ do
          readyRes <- bounded deadline (takeMVar readyVar)
          either throwIO pure readyRes
          openVal <- bounded deadline (hostRequest host (object ["op" .= ("open" :: String)]))
          vmId <- either (throwIO . Infrastructure . ("open response: " ++)) pure
            (parseEither (withObject "open" (.: "vmId")) openVal)
          atomicModifyIORef' vmRef (\_ -> (Just vmId, ()))
          installed <- newIORef False
          use (Environment host vmId deadline installed)
        removed <- try cleanup
        case (result, removed) of
          (Right value, Right ()) -> pure value
          (Left err, Right ()) -> throwIO (err :: SomeException)
          (Right _, Left err) | Just (_ :: SomeAsyncException) <- fromException err -> throwIO err
          (Right _, Left err) -> throwIO (CleanupFailed err Nothing)
          (Left err, Left cleanupError) -> do
            void (try (timeout 1000000 (IO.hPutStrLn IO.stderr
              ("Haskell E2E cleanup failed: " ++ displayException (cleanupError :: SomeException))))
              :: IO (Either SomeException (Maybe ())))
            throwIO (err :: SomeException)
      _ -> do
        void (try (terminateProcess ph) :: IO (Either SomeException ()))
        void (try (waitForProcess ph) :: IO (Either SomeException ExitCode))
        throwIO (Infrastructure "failed to open caseyard-host-driver-unkernel serve pipes")

writeFile :: Environment -> FilePath -> BS.ByteString -> IO ()
writeFile = writeFileMode 0o644

writeFileMode :: Tar.Permissions -> Environment -> FilePath -> BS.ByteString -> IO ()
writeFileMode permissions environment path bytes = do
  validateString path
  let base = takeFileName path
      parent = takeDirectory path
  when (null base || base == "." || base == "..") (throwIO (InvalidInput "file path must name a file"))
  tarPath <- either (throwIO . InvalidInput) pure (Tar.toTarPath False base)
  let entry = (Tar.fileEntry tarPath (LBS.fromStrict bytes)) { Tar.entryPermissions = permissions }
      archive = LBS.toStrict (Tar.write [entry])
  dirCheck <- run environment (Command ["test", "-d", parent] Nothing [])
  case exitCode dirCheck of
    0 -> pure ()
    1 -> throwIO (Infrastructure ("target directory does not exist: " ++ parent))
    code -> throwIO (Infrastructure ("target directory probe failed with exit code " ++ show code ++ ": " ++ parent))
  extracted <- execRaw environment
    (Command ["tar", "-x", "-p", "--no-same-owner", "-f", "-", "-C", parent] Nothing [])
    (Just archive)
  unless (exitCode extracted == 0)
    (throwIO (Infrastructure ("tar extract failed (exit " ++ show (exitCode extracted) ++ "): " ++ B8.unpack (stderr extracted))))

readFile :: Environment -> FilePath -> IO BS.ByteString
readFile environment path = do
  validateString path
  let base = takeFileName path
      parent = takeDirectory path
  when (null base || base == "." || base == "..") (throwIO (InvalidInput "file path must name a file"))
  archived <- run environment (Command ["tar", "-c", "--no-recursion", "-f", "-", "-C", parent, "--", base] Nothing [])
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

probe :: Environment -> String -> FilePath -> IO Bool
probe environment flag path = do
  result <- run environment (Command ["test", flag, path] Nothing [])
  case exitCode result of
    0 -> pure True
    1 -> pure False
    code -> throwIO (Infrastructure ("path probe exit code " ++ show code ++ ": " ++ show result))

data PathKind = PathMissing | PathRegularFile | PathDirectory | PathSymlink | PathOther
  deriving (Eq, Show)

validatePhysicalPath :: FilePath -> IO ()
validatePhysicalPath path = do
  validateString path
  when (null path) (throwIO (InvalidInput "path must not be empty"))

pathKind :: Environment -> FilePath -> IO PathKind
pathKind environment path = do
  validatePhysicalPath path
  classify [("-L", PathSymlink), ("-f", PathRegularFile), ("-d", PathDirectory), ("-e", PathOther)]
  where
    classify [] = pure PathMissing
    classify ((flag, kind):rest) = do
      matches <- probe environment flag path
      if matches then pure kind else classify rest

readSymlink :: Environment -> FilePath -> IO BS.ByteString
readSymlink environment path = do
  validatePhysicalPath path
  result <- run environment (Command ["readlink", "--", path] Nothing [])
  case BS.unsnoc (stdout result) of
    Just (target, 10) | exitCode result == 0 && BS.null (stderr result) -> pure target
    _ -> throwIO (Infrastructure ("symbolic link read failed: " ++ show result))

-- A directory records its kind only. Links retain their literal, unresolved target.
data SnapshotEntry = Missing | RegularFile BS.ByteString | Directory | Symlink BS.ByteString
  deriving (Eq, Show)
newtype FileSystemSnapshot = FileSystemSnapshot { snapshotEntries :: Map.Map FilePath SnapshotEntry }
  deriving (Eq, Show)

installDriver :: Environment -> BS.ByteString -> IO Driver
installDriver environment@(Environment _ _ _ installed) bytes = do
  when (BS.null bytes) (throwIO (InvalidInput "driver binary must not be empty"))
  alreadyInstalled <- atomicModifyIORef' installed (\previous -> (True, previous))
  when alreadyInstalled (throwIO (InvalidInput "driver installation has already been attempted in this environment"))
  created <- run environment (Command ["mktemp", "-d", "/tmp/caseyard-guest-driver-XXXXXXXXXXXX"] Nothing [])
  unless (exitCode created == 0 && BS.null (stderr created))
    (throwIO (Infrastructure ("driver directory creation failed: " ++ show created)))
  text <- either (throwIO . Infrastructure . show) (pure . T.unpack) (TE.decodeUtf8' (stdout created))
  let prefix = "/tmp/caseyard-guest-driver-"
  directory <- case lines text of
    [path] | prefix `isPrefixOf` path,
      let suffix = drop (length prefix) path,
      not (null suffix), all (`elem` (['a'..'z'] ++ ['A'..'Z'] ++ ['0'..'9'])) suffix -> pure path
    _ -> throwIO (Infrastructure "invalid private driver directory")
  let executable = directory ++ "/driver"
  writeFileMode 0o755 environment executable bytes
  pure (Driver environment executable)

captureSnapshot :: Driver -> [FilePath] -> IO FileSystemSnapshot
captureSnapshot (Driver environment executable) paths = do
  mapM_ validatePath paths
  let selected = Set.fromList paths
      requestBody = object ["paths" .= Set.toAscList selected]
  result <- run environment (Command [executable, "snapshot", T.unpack (TE.decodeUtf8 (LBS.toStrict (encode requestBody)))] Nothing [])
  unless (exitCode result == 0 && BS.null (stderr result))
    (throwIO (Infrastructure ("filesystem snapshot failed: " ++ show result)))
  value <- either (throwIO . Infrastructure . ("snapshot JSON: " ++)) pure (eitherDecodeStrict' (stdout result))
  entries <- either (throwIO . Infrastructure . ("snapshot structure: " ++)) pure (parseEither decodeReply value)
  let captured = Map.fromList entries
  unless (Map.size captured == length entries && Map.keysSet captured == selected)
    (throwIO (Infrastructure "snapshot returned duplicate, missing, or unselected paths"))
  pure (FileSystemSnapshot captured)
  where
    validatePath path = do
      validateString path
      when (null path) (throwIO (InvalidInput "snapshot path must not be empty"))
      when (path /= "/" && last path == '/')
        (throwIO (InvalidInput "snapshot path must not have a trailing separator"))
    decodeReply = withObject "snapshot reply" $ \o -> do
      ok <- o .: "ok"
      unless ok (fail "snapshot helper failed")
      o .: "value" >>= withArray "snapshot entries" (mapM decodeEntry . foldr (:) [])
    decodeEntry = withObject "snapshot entry" $ \o -> do
      path <- o .: "path"
      kind <- o .: "kind"
      bytes <- o .: "data" >>= decodeBytes
      target <- o .: "target" >>= decodeBytes
      entry <- case kind :: String of
        "missing" | BS.null bytes && BS.null target -> pure Missing
        "file" | BS.null target -> pure (RegularFile bytes)
        "directory" | BS.null bytes && BS.null target -> pure Directory
        "symlink" | BS.null bytes -> pure (Symlink target)
        _ -> fail "unsupported or inconsistent physical path kind"
      pure (path, entry)
    decodeBytes value = do
      bytes <- parseJSON value
      unless (all (\n -> n >= (0 :: Int) && n <= 255) bytes) (fail "invalid snapshot byte array")
      pure (BS.pack (map fromIntegral bytes))
