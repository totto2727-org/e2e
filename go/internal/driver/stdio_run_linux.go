package driver

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

type stdioOutput struct {
	Stdout string `json:"stdout"`
	Stderr string `json:"stderr"`
}

type stdioCommandResult struct {
	stdioOutput
	ExitCode int `json:"exitCode"`
}

type stdioCapture struct {
	buffer   bytes.Buffer
	cancel   context.CancelFunc
	overflow bool
}

func (c *stdioCapture) Write(p []byte) (int, error) {
	if remaining := stdioDataLimit - c.buffer.Len(); len(p) > remaining {
		n, err := c.buffer.Write(p[:remaining])
		c.overflow = true
		c.cancel()
		return n, errors.Join(err, errStdioOutputLimit)
	}
	return c.buffer.Write(p)
}

var errStdioOutputLimit = errors.New("command stdout or stderr exceeds 16 MiB")

func stdioCommandFields(r request) ([]string, map[string]*string, string, error) {
	var args []*string
	if err := json.Unmarshal(r["argv"], &args); err != nil || len(args) == 0 {
		return nil, nil, "", errors.New("run requires nonempty argv")
	}
	argv := make([]string, len(args))
	for i, arg := range args {
		if arg == nil || strings.ContainsRune(*arg, 0) || (i == 0 && *arg == "") {
			return nil, nil, "", errors.New("run requires a nonempty executable and NUL-free string arguments")
		}
		argv[i] = *arg
	}
	var env map[string]*string
	if err := json.Unmarshal(r["env"], &env); err != nil || env == nil {
		return nil, nil, "", errors.New("run env must be an object")
	}
	for key, value := range env {
		if key == "" || strings.ContainsAny(key, "=\x00") || value == nil || strings.ContainsRune(*value, 0) {
			return nil, nil, "", errors.New("run env requires valid names and NUL-free string values")
		}
	}
	var cwd *string
	if raw, ok := r["cwd"]; ok {
		if err := json.Unmarshal(raw, &cwd); err != nil || cwd == nil || strings.ContainsRune(*cwd, 0) {
			return nil, nil, "", errors.New("run cwd must be a NUL-free string")
		}
		return argv, env, *cwd, nil
	}
	return argv, env, "", nil
}

func stdioExecutable(name string, cwd string, env map[string]*string) (string, error) {
	if strings.ContainsRune(name, '/') {
		return name, nil
	}
	search, set := os.LookupEnv("PATH")
	if value, ok := env["PATH"]; ok {
		search, set = *value, true
	}
	if set {
		for _, dir := range strings.Split(search, ":") {
			if dir == "" {
				dir = "."
			}
			candidate := dir + "/" + name
			check := candidate
			if cwd != "" && candidate[0] != '/' {
				check = cwd + "/" + candidate
			}
			if info, err := os.Stat(check); err == nil && info.Mode().IsRegular() && unix.Faccessat(unix.AT_FDCWD, check, unix.X_OK, unix.AT_EACCESS) == nil {
				return candidate, nil
			}
		}
	}
	return "", fmt.Errorf("executable %q not found in PATH: %w", name, exec.ErrNotFound)
}

func stdioRun(ctx context.Context, r request) (any, *stdioOutput, error) {
	argv, env, cwd, err := stdioCommandFields(r)
	if err != nil {
		return nil, nil, err
	}
	path, err := stdioExecutable(argv[0], cwd, env)
	if err != nil {
		return nil, nil, err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stdout := &stdioCapture{cancel: cancel}
	stderr := &stdioCapture{cancel: cancel}
	cmd := exec.CommandContext(ctx, path, argv[1:]...)
	cmd.Args = argv
	cmd.Dir = cwd
	cmd.Env = cmd.Environ()
	for key, value := range env {
		cmd.Env = append(cmd.Env, key+"="+*value)
	}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		err := unix.Kill(-cmd.Process.Pid, unix.SIGKILL)
		if errors.Is(err, unix.ESRCH) {
			return os.ErrProcessDone
		}
		return err
	}
	cmd.WaitDelay = time.Second
	err = cmd.Run()
	output := stdioOutput{
		Stdout: base64.StdEncoding.EncodeToString(stdout.buffer.Bytes()),
		Stderr: base64.StdEncoding.EncodeToString(stderr.buffer.Bytes()),
	}
	if stdout.overflow || stderr.overflow {
		return nil, &output, errStdioOutputLimit
	}
	if err != nil {
		var exited *exec.ExitError
		if ctx.Err() != nil || !errors.As(err, &exited) || exited.ExitCode() < 0 {
			return nil, &output, fmt.Errorf("execute %q: %w", argv[0], err)
		}
	}
	return stdioCommandResult{stdioOutput: output, ExitCode: cmd.ProcessState.ExitCode()}, nil, nil
}
