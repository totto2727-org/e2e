//go:build !linux

package driver

import (
	"errors"
	"io"
)

func ServeStdio(_ io.ReadCloser, _ io.Writer) error {
	return errors.New("caseyard-driver serve-stdio requires Linux")
}
