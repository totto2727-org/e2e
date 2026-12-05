package driver

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

func stdioPathOperation(op string, path string, r request) (any, error) {
	switch op {
	case "kind":
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			return "missing", nil
		}
		if err != nil {
			return nil, err
		}
		switch mode := info.Mode(); {
		case mode.IsRegular():
			return "file", nil
		case mode.IsDir():
			return "directory", nil
		case mode&os.ModeSymlink != 0:
			return "symlink", nil
		default:
			return "other", nil
		}
	case "read":
		data, err := stdioReadFile(path)
		if err != nil {
			return nil, err
		}
		return base64.StdEncoding.EncodeToString(data), nil
	case "readlink":
		target, err := os.Readlink(path)
		if err != nil {
			return nil, err
		}
		return base64.StdEncoding.EncodeToString([]byte(target)), nil
	case "write":
		var mode uint32
		if err := json.Unmarshal(r["mode"], &mode); err != nil || (mode != 0644 && mode != 0755) {
			return nil, errors.New("write mode must be 0644 or 0755")
		}
		var encoded *string
		if err := json.Unmarshal(r["data"], &encoded); err != nil || encoded == nil || strings.ContainsAny(*encoded, "\r\n") {
			return nil, errors.New("write data must be base64")
		}
		if len(*encoded) > base64.StdEncoding.EncodedLen(stdioDataLimit) {
			return nil, errors.New("file write exceeds 16 MiB")
		}
		data, err := base64.StdEncoding.Strict().DecodeString(*encoded)
		if err != nil {
			return nil, fmt.Errorf("decode write data: %w", err)
		}
		if len(data) > stdioDataLimit {
			return nil, errors.New("file write exceeds 16 MiB")
		}
		return nil, stdioWriteFile(path, data, os.FileMode(mode))
	default:
		return nil, errors.New("unknown stdio operation")
	}
}

func stdioReadFile(path string) (data []byte, err error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("path is not a regular file: %s", path)
	}
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	file := os.NewFile(uintptr(fd), path)
	defer func() { err = errors.Join(err, file.Close()) }()
	info, err = file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("path is not a regular file: %s", path)
	}
	if info.Size() <= stdioDataLimit {
		data, err = io.ReadAll(io.LimitReader(file, stdioDataLimit+1))
		if err != nil {
			return nil, err
		}
		if len(data) <= stdioDataLimit {
			return data, nil
		}
	}
	return nil, errors.New("file read exceeds 16 MiB")
}

func stdioWriteFile(path string, data []byte, mode os.FileMode) (err error) {
	parent, leaf := filepath.Split(path)
	if leaf == "" {
		return errors.New("write needs a file name")
	}
	if parent == "" {
		parent = "."
	}
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() {
			return fmt.Errorf("path is not a regular file: %s", path)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	file, err := os.CreateTemp(parent, ".caseyard-write-*")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, os.Remove(file.Name()))
		}
	}()
	_, err = file.Write(data)
	if err == nil {
		err = file.Chmod(mode)
	}
	if err = errors.Join(err, file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}
