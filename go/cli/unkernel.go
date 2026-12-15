package cli

import (
	"archive/tar"
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"path"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	// DefaultUnkernelFlakeRef pins totto2727-org/unkernel-nixos v0.2.1.
	DefaultUnkernelFlakeRef = "github:totto2727-org/unkernel-nixos/a42037596628c8487d413bf12d46b7b68cbb2034"
	// DefaultUnkernelFlakeAttr selects the kw-init slim NixOS variant.
	DefaultUnkernelFlakeAttr = "nixos-kw-init-slim"
	defaultUnkernelBinary    = "caseyard-host-driver-unkernel"
	defaultUnkernelMemoryMiB = 128
	defaultUnkernelCPUs      = 1
	defaultUnkernelUser      = "user"
	defaultUnkernelHome      = "/home/user"
	unkernelHostShutdownWait = 5 * time.Second
	unkernelScannerMaxBytes  = 64 * 1024 * 1024
	scenarioTimeout          = time.Minute
	containerCleanupTimeout  = 30 * time.Second
)

// UnkernelOptions configures the NixOS EROFS + unkernel-rs backend.
type UnkernelOptions struct {
	FlakeRef         string
	FlakeDir         string
	FlakeAttr        string
	DistroFile       string
	CacheDir         string
	UnkernelCacheDir string
	HostBinary       string
	MemoryMiB        int
	CPUs             int
	User             string
	HomeDir          string
	Offline          bool
}

// PreparedUnkernelImage describes cached EROFS and .ukram snapshot artifacts.
type PreparedUnkernelImage struct {
	ErofsHash        string `json:"erofsHash"`
	SnapshotHash     string `json:"snapshotHash"`
	ErofsPath        string `json:"erofsPath"`
	SnapshotPath     string `json:"snapshotPath"`
	ErofsCacheHit    bool   `json:"erofsCacheHit"`
	SnapshotCacheHit bool   `json:"snapshotCacheHit"`
}

func (o UnkernelOptions) normalize() (UnkernelOptions, error) {
	out := o
	if out.HostBinary == "" {
		out.HostBinary = defaultUnkernelBinary
	}
	if out.FlakeAttr == "" {
		out.FlakeAttr = DefaultUnkernelFlakeAttr
	}
	if out.MemoryMiB == 0 {
		out.MemoryMiB = defaultUnkernelMemoryMiB
	}
	if out.CPUs == 0 {
		out.CPUs = defaultUnkernelCPUs
	}
	if out.User == "" {
		out.User = defaultUnkernelUser
	}
	if out.HomeDir == "" {
		out.HomeDir = defaultUnkernelHome
	}

	selected := 0
	for _, s := range []string{out.FlakeRef, out.FlakeDir, out.DistroFile} {
		if s != "" {
			selected++
		}
	}
	if selected > 1 {
		return UnkernelOptions{}, errors.New("specify at most one of FlakeRef, FlakeDir, or DistroFile")
	}
	if selected == 0 {
		out.FlakeRef = DefaultUnkernelFlakeRef
	}
	if out.MemoryMiB < 0 {
		return UnkernelOptions{}, fmt.Errorf("MemoryMiB must be non-negative, got %d", out.MemoryMiB)
	}
	if out.CPUs < 0 {
		return UnkernelOptions{}, fmt.Errorf("CPUs must be non-negative, got %d", out.CPUs)
	}
	for _, s := range []string{
		out.FlakeRef, out.FlakeDir, out.FlakeAttr, out.DistroFile,
		out.CacheDir, out.UnkernelCacheDir, out.HostBinary, out.User, out.HomeDir,
	} {
		if strings.ContainsRune(s, '\x00') {
			return UnkernelOptions{}, errors.New("unkernel options must not contain NUL")
		}
	}
	return out, nil
}

func (o UnkernelOptions) commonArgs() []string {
	args := []string{
		"--mem", strconv.Itoa(o.MemoryMiB),
		"--cpus", strconv.Itoa(o.CPUs),
		"--user", o.User,
		"--home", o.HomeDir,
	}
	switch {
	case o.FlakeRef != "":
		args = append(args, "--flake-ref", o.FlakeRef, "--flake-attr", o.FlakeAttr)
	case o.FlakeDir != "":
		args = append(args, "--flake-dir", o.FlakeDir, "--flake-attr", o.FlakeAttr)
	case o.DistroFile != "":
		args = append(args, "--distro-file", o.DistroFile)
	}
	if o.CacheDir != "" {
		args = append(args, "--cache-dir", o.CacheDir)
	}
	if o.UnkernelCacheDir != "" {
		args = append(args, "--unkernel-cache-dir", o.UnkernelCacheDir)
	}
	if o.Offline {
		args = append(args, "--offline")
	}
	return args
}

// PrepareImage builds or reuses the cached NixOS EROFS image and .ukram RAM snapshot.
func PrepareImage(ctx context.Context, options UnkernelOptions) (PreparedUnkernelImage, error) {
	opts, err := options.normalize()
	if err != nil {
		return PreparedUnkernelImage{}, err
	}
	args := append([]string{"prepare"}, opts.commonArgs()...)
	cmd := exec.CommandContext(ctx, opts.HostBinary, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return PreparedUnkernelImage{}, fmt.Errorf("caseyard-host-driver-unkernel prepare: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	lines := strings.Split(strings.TrimSpace(stdout.String()), "\n")
	if len(lines) == 0 || strings.TrimSpace(lines[len(lines)-1]) == "" {
		return PreparedUnkernelImage{}, errors.New("caseyard-host-driver-unkernel prepare returned empty output")
	}
	var prepared PreparedUnkernelImage
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &prepared); err != nil {
		return PreparedUnkernelImage{}, fmt.Errorf("decode prepare output: %w", err)
	}
	return prepared, nil
}

type unkernelHostResponse struct {
	ID           uint64 `json:"id"`
	OK           bool   `json:"ok"`
	Ready        bool   `json:"ready"`
	VMID         string `json:"vmId"`
	ExitCode     *int   `json:"exitCode"`
	Signal       *int   `json:"signal"`
	StdoutBase64 string `json:"stdoutBase64"`
	StderrBase64 string `json:"stderrBase64"`
	Error        string `json:"error"`
}

type unkernelHostResult struct {
	resp unkernelHostResponse
	err  error
}

type unkernelHost struct {
	cmd      *exec.Cmd
	stdin    io.WriteCloser
	stdinMu  sync.Mutex
	pendMu   sync.Mutex
	pending  map[uint64]chan unkernelHostResult
	nextID   atomic.Uint64
	done     chan struct{}
	closeErr error
}

func startUnkernelHost(ctx context.Context, opts UnkernelOptions) (*unkernelHost, error) {
	args := append([]string{"serve"}, opts.commonArgs()...)
	cmd := exec.Command(opts.HostBinary, args...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("open host stdin: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("open host stdout: %w", err)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start caseyard-host-driver-unkernel: %w", err)
	}

	h := &unkernelHost{
		cmd:     cmd,
		stdin:   stdin,
		pending: make(map[uint64]chan unkernelHostResult),
		done:    make(chan struct{}),
	}
	readyCh := make(chan error, 1)
	go func() {
		defer close(h.done)
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 64*1024), unkernelScannerMaxBytes)
		readySent := false
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			var resp unkernelHostResponse
			if err := json.Unmarshal([]byte(line), &resp); err != nil {
				failErr := fmt.Errorf("invalid host JSON: %w", err)
				if !readySent {
					readyCh <- failErr
				}
				h.failAll(failErr)
				if cmd.Process != nil {
					_ = cmd.Process.Kill()
				}
				_ = cmd.Wait()
				return
			}
			if !readySent && resp.Ready {
				readySent = true
				readyCh <- nil
				continue
			}
			h.pendMu.Lock()
			ch, ok := h.pending[resp.ID]
			if ok {
				delete(h.pending, resp.ID)
			}
			h.pendMu.Unlock()
			if ok {
				ch <- unkernelHostResult{resp: resp}
			}
		}
		waitErr := cmd.Wait()
		if scanErr := scanner.Err(); scanErr != nil {
			waitErr = errors.Join(scanErr, waitErr)
		}
		if waitErr == nil {
			waitErr = errors.New("caseyard-host-driver-unkernel host exited")
		} else if msg := strings.TrimSpace(stderr.String()); msg != "" {
			waitErr = fmt.Errorf("%w: %s", waitErr, msg)
		}
		if !readySent {
			readyCh <- waitErr
		}
		h.failAll(waitErr)
	}()

	select {
	case err := <-readyCh:
		if err != nil {
			_ = h.kill()
			return nil, err
		}
		return h, nil
	case <-ctx.Done():
		_ = h.kill()
		return nil, ctx.Err()
	}
}

func (h *unkernelHost) failAll(err error) {
	h.pendMu.Lock()
	h.closeErr = err
	for id, ch := range h.pending {
		delete(h.pending, id)
		ch <- unkernelHostResult{err: err}
	}
	h.pendMu.Unlock()
}

func (h *unkernelHost) request(ctx context.Context, payload map[string]any) (unkernelHostResponse, error) {
	if err := ctx.Err(); err != nil {
		return unkernelHostResponse{}, err
	}
	id := h.nextID.Add(1)
	payload["id"] = id
	encoded, err := json.Marshal(payload)
	if err != nil {
		return unkernelHostResponse{}, fmt.Errorf("marshal host request: %w", err)
	}
	encoded = append(encoded, '\n')

	ch := make(chan unkernelHostResult, 1)
	h.pendMu.Lock()
	if h.closeErr != nil {
		err := h.closeErr
		h.pendMu.Unlock()
		return unkernelHostResponse{}, err
	}
	h.pending[id] = ch
	h.pendMu.Unlock()

	h.stdinMu.Lock()
	_, writeErr := h.stdin.Write(encoded)
	h.stdinMu.Unlock()
	if writeErr != nil {
		h.pendMu.Lock()
		delete(h.pending, id)
		h.pendMu.Unlock()
		return unkernelHostResponse{}, fmt.Errorf("write host request: %w", writeErr)
	}

	select {
	case res := <-ch:
		if res.err != nil {
			return unkernelHostResponse{}, res.err
		}
		if !res.resp.OK {
			msg := res.resp.Error
			if msg == "" {
				msg = "host request failed"
			}
			return unkernelHostResponse{}, errors.New(msg)
		}
		return res.resp, nil
	case <-ctx.Done():
		h.pendMu.Lock()
		delete(h.pending, id)
		h.pendMu.Unlock()
		return unkernelHostResponse{}, ctx.Err()
	}
}

func (h *unkernelHost) kill() error {
	if h.cmd.Process != nil {
		_ = h.cmd.Process.Kill()
	}
	<-h.done
	return nil
}

func (h *unkernelHost) shutdown() error {
	ctx, cancel := context.WithTimeout(context.Background(), unkernelHostShutdownWait)
	defer cancel()
	_, err := h.request(ctx, map[string]any{"op": "shutdown"})
	if err != nil {
		return h.kill()
	}
	select {
	case <-h.done:
		return nil
	case <-time.After(unkernelHostShutdownWait):
		return h.kill()
	}
}

type unkernelRuntime struct {
	host *unkernelHost
	vmID string
}

func (u *unkernelRuntime) execRaw(ctx context.Context, command Command, stdin []byte) (unkernelHostResponse, error) {
	envMap := make(map[string]string, len(command.Env))
	for _, entry := range command.Env {
		key, val, ok := strings.Cut(entry, "=")
		if !ok || key == "" {
			return unkernelHostResponse{}, errors.New("environment entries must use NAME=value")
		}
		envMap[key] = val
	}
	payload := map[string]any{
		"op":        "exec",
		"vmId":      u.vmID,
		"args":      command.Args,
		"env":       envMap,
		"timeoutMs": int(scenarioTimeout / time.Millisecond),
	}
	if command.WorkingDir != "" {
		payload["cwd"] = command.WorkingDir
	}
	if stdin != nil {
		payload["stdinBase64"] = base64.StdEncoding.EncodeToString(stdin)
	}
	return u.host.request(ctx, payload)
}

func (u *unkernelRuntime) Run(ctx context.Context, command Command) (Result, error) {
	resp, err := u.execRaw(ctx, command, nil)
	if err != nil {
		return Result{}, err
	}
	stdout, err := base64.StdEncoding.DecodeString(resp.StdoutBase64)
	if err != nil {
		return Result{}, fmt.Errorf("decode stdout: %w", err)
	}
	stderr, err := base64.StdEncoding.DecodeString(resp.StderrBase64)
	if err != nil {
		return Result{}, fmt.Errorf("decode stderr: %w", err)
	}
	res := Result{Stdout: string(stdout), Stderr: string(stderr)}
	if resp.ExitCode == nil {
		return res, fmt.Errorf("guest process ended by signal %v", resp.Signal)
	}
	res.ExitCode = *resp.ExitCode
	return res, nil
}

func splitGuestFilePath(filePath string) (string, string, error) {
	if filePath == "" || strings.ContainsRune(filePath, '\x00') || strings.HasSuffix(filePath, "/") {
		return "", "", errors.New("expected a NUL-free file path")
	}
	name := path.Base(filePath)
	if name == "" || name == "." || name == ".." {
		return "", "", errors.New("expected a file path")
	}
	return path.Dir(filePath), name, nil
}

func (u *unkernelRuntime) CopyToContainer(ctx context.Context, content []byte, filePath string, mode int64) error {
	dir, name, err := splitGuestFilePath(filePath)
	if err != nil {
		return err
	}
	probe, err := u.Run(ctx, Command{Args: []string{"test", "-d", dir}})
	if err != nil {
		return err
	}
	if probe.ExitCode == 1 {
		return fmt.Errorf("parent directory does not exist: %s", filePath)
	}
	if probe.ExitCode != 0 {
		return fmt.Errorf("parent directory probe failed with exit code %d: %s", probe.ExitCode, filePath)
	}
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	hdr := &tar.Header{
		Name: name,
		Mode: mode,
		Size: int64(len(content)),
	}
	if err := tw.WriteHeader(hdr); err != nil {
		return fmt.Errorf("write tar header: %w", err)
	}
	if _, err := tw.Write(content); err != nil {
		return fmt.Errorf("write tar body: %w", err)
	}
	if err := tw.Close(); err != nil {
		return fmt.Errorf("close tar archive: %w", err)
	}
	resp, err := u.execRaw(ctx, Command{Args: []string{"tar", "-x", "-p", "--no-same-owner", "-f", "-", "-C", dir}}, buf.Bytes())
	if err != nil {
		return err
	}
	if resp.ExitCode == nil || *resp.ExitCode != 0 {
		stderrBytes, _ := base64.StdEncoding.DecodeString(resp.StderrBase64)
		return fmt.Errorf("guest file write failed: %s", string(stderrBytes))
	}
	return nil
}

func (u *unkernelRuntime) CopyFileFromContainer(ctx context.Context, filePath string) (io.ReadCloser, error) {
	dir, name, err := splitGuestFilePath(filePath)
	if err != nil {
		return nil, err
	}
	resp, err := u.execRaw(ctx, Command{Args: []string{"tar", "-c", "--no-recursion", "-f", "-", "-C", dir, "--", name}}, nil)
	if err != nil {
		return nil, err
	}
	if resp.ExitCode == nil || *resp.ExitCode != 0 {
		stderrBytes, _ := base64.StdEncoding.DecodeString(resp.StderrBase64)
		return nil, fmt.Errorf("guest file read failed: %s", string(stderrBytes))
	}
	archiveBytes, err := base64.StdEncoding.DecodeString(resp.StdoutBase64)
	if err != nil {
		return nil, fmt.Errorf("decode archive: %w", err)
	}
	tr := tar.NewReader(bytes.NewReader(archiveBytes))
	var found []byte
	count := 0
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("read tar archive: %w", err)
		}
		if hdr.Typeflag != tar.TypeReg {
			return nil, errors.New("expected one regular file in guest archive")
		}
		data, err := io.ReadAll(tr)
		if err != nil {
			return nil, fmt.Errorf("read tar entry: %w", err)
		}
		found = data
		count++
	}
	if count != 1 {
		return nil, errors.New("expected one regular file in guest archive")
	}
	return io.NopCloser(bytes.NewReader(found)), nil
}

// NewEnvironment prepares an isolated NixOS EROFS + unkernel-rs guest environment
// cloned from a cached live RAM snapshot (.ukram). Defaults to totto2727-org/unkernel-nixos
// v0.2.1 (nixos-kw-init-slim) running as non-root user in /home/user with passwordless sudo.
func NewEnvironment(t *testing.T, options UnkernelOptions) *Environment {
	t.Helper()
	opts, err := options.normalize()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), scenarioTimeout)
	defer t.Cleanup(cancel)

	host, err := startUnkernelHost(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := host.shutdown(); err != nil {
			t.Error(err)
		}
	})

	openResp, err := host.request(ctx, map[string]any{"op": "open"})
	if err != nil {
		t.Fatal(err)
	}
	if openResp.VMID == "" {
		t.Fatal("caseyard-host-driver-unkernel open returned empty vmId")
	}
	vmID := openResp.VMID
	t.Cleanup(func() {
		closeCtx, closeCancel := context.WithTimeout(context.Background(), containerCleanupTimeout)
		defer closeCancel()
		if _, err := host.request(closeCtx, map[string]any{"op": "close", "vmId": vmID}); err != nil {
			t.Error(err)
		}
	})

	return &Environment{
		ctx:       ctx,
		container: &unkernelRuntime{host: host, vmID: vmID},
	}
}
