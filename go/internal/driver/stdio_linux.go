package driver

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"unicode/utf8"
)

const (
	stdioFrameLimit = 64 << 20
	stdioDataLimit  = 16 << 20
	stdioMaxID      = 1<<53 - 1
)

type stdioReply struct {
	ID    uint64 `json:"id"`
	OK    bool   `json:"ok"`
	Value any    `json:"value"`
}

type stdioFailure struct {
	ID      uint64       `json:"id"`
	OK      bool         `json:"ok"`
	Error   string       `json:"error"`
	Partial *stdioOutput `json:"partial,omitempty"`
}

func stdioLine(data []byte, atEOF bool) (int, []byte, error) {
	if newline := bytes.IndexByte(data, '\n'); newline >= 0 {
		return newline + 1, data[:newline], nil
	}
	if atEOF && len(data) > 0 {
		return 0, nil, errors.New("incomplete stdio request frame")
	}
	return 0, nil, nil
}

// ServeStdio serves concurrent requests in one guest until its control input closes.
func ServeStdio(input io.ReadCloser, output io.Writer) error {
	encoder := json.NewEncoder(output)
	if err := encoder.Encode(struct {
		Ready int `json:"ready"`
	}{1}); err != nil {
		return fmt.Errorf("write stdio readiness: %w", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var workers sync.WaitGroup
	var writeMu sync.Mutex
	var writeErr error
	respond := func(frame any) {
		writeMu.Lock()
		defer writeMu.Unlock()
		if ctx.Err() != nil {
			return
		}
		if err := encoder.Encode(frame); err != nil {
			cancel()
			writeErr = errors.Join(fmt.Errorf("write stdio reply: %w", err), input.Close())
		}
	}

	scanner := bufio.NewScanner(input)
	scanner.Buffer(nil, stdioFrameLimit)
	scanner.Split(stdioLine)
	var readErr error
	for scanner.Scan() {
		line := scanner.Bytes()
		if !utf8.Valid(line) {
			readErr = errors.New("stdio request is not UTF-8")
			break
		}
		var r request
		if err := json.Unmarshal(line, &r); err != nil {
			readErr = fmt.Errorf("decode stdio request: %w", err)
			break
		}
		var id uint64
		if err := json.Unmarshal(r["id"], &id); err != nil || id == 0 || id > stdioMaxID {
			readErr = errors.New("stdio request ID must be a positive safe integer")
			break
		}
		workers.Go(func() {
			value, partial, err := stdioOperation(ctx, r)
			if err == nil {
				respond(stdioReply{ID: id, OK: true, Value: value})
				return
			}
			message := err.Error()
			if len(message) > 4096 {
				message = message[:4096] + "…"
			}
			respond(stdioFailure{ID: id, Error: message, Partial: partial})
		})
	}
	if err := scanner.Err(); err != nil {
		readErr = fmt.Errorf("read stdio request: %w", err)
	}
	cancel()
	workers.Wait()
	return errors.Join(readErr, writeErr)
}

func stdioOperation(ctx context.Context, r request) (any, *stdioOutput, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	op, err := text(r, "op")
	if err != nil {
		return nil, nil, err
	}
	if op == "run" {
		return stdioRun(ctx, r)
	}
	path, err := text(r, "path")
	if err != nil {
		return nil, nil, err
	}
	value, err := stdioPathOperation(op, path, r)
	if err != nil {
		return nil, nil, fmt.Errorf("%s: %w", op, err)
	}
	return value, nil, nil
}
