package driver

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

type stdioTestReply struct {
	ID      uint64          `json:"id"`
	OK      bool            `json:"ok"`
	Value   json.RawMessage `json:"value"`
	Error   string          `json:"error"`
	Partial *stdioOutput    `json:"partial"`
}

type stdioTestClient struct {
	conn net.Conn
	out  *json.Encoder
	in   *json.Decoder
	done <-chan error
}

func startStdioTestClient(t *testing.T) stdioTestClient {
	t.Helper()
	client, server := net.Pipe()
	t.Cleanup(func() { _ = client.Close() })
	if err := client.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		done <- errors.Join(ServeStdio(server, server), server.Close())
	}()
	c := stdioTestClient{client, json.NewEncoder(client), json.NewDecoder(client), done}
	var handshake map[string]int
	if err := c.in.Decode(&handshake); err != nil || handshake["ready"] != 1 {
		t.Fatalf("readiness: %v, %v", handshake, err)
	}
	return c
}

func (c stdioTestClient) send(t *testing.T, frame map[string]any) {
	t.Helper()
	if err := c.out.Encode(frame); err != nil {
		t.Fatal(err)
	}
}

func (c stdioTestClient) receive(t *testing.T, id uint64) stdioTestReply {
	t.Helper()
	var reply stdioTestReply
	if err := c.in.Decode(&reply); err != nil || reply.ID != id {
		t.Fatalf("reply ID %d: got %d, %v", id, reply.ID, err)
	}
	if (reply.OK && reply.Value == nil) || (!reply.OK && reply.Error == "") {
		t.Fatalf("invalid reply envelope: %+v", reply)
	}
	return reply
}

func (c stdioTestClient) stop(t *testing.T) {
	t.Helper()
	if err := c.conn.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-c.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("server did not clean up on EOF")
	}
}

func TestStdioCommandResultAndInfrastructureError(t *testing.T) {
	cwd := t.TempDir()
	t.Setenv("CASEYARD_STDIO_INHERITED", "image")
	if err := os.Mkdir(filepath.Join(cwd, "bin"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cwd, "bin", "local-shell"), []byte("#!/bin/sh\nexec /bin/sh \"$@\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	c := startStdioTestClient(t)
	script := `if IFS= read -r line; then exit 9; fi; test "$(pwd -P)" = "$CASEYARD_STDIO_CWD" || exit 10; printf '\000\377<%s><%s>|%s|%s' "$1" "$2" "$CASEYARD_STDIO_INHERITED" "$MODE"; printf stderr >&2; exit 7`
	c.send(t, map[string]any{
		"id": 1, "op": "run", "cwd": cwd, "argv": []string{"local-shell", "-c", script, "case", "", "$HOME; literal"},
		"env": map[string]string{"PATH": "bin", "CASEYARD_STDIO_CWD": cwd, "MODE": "x=y"},
	})
	got := c.receive(t, 1)
	var result stdioCommandResult
	if err := json.Unmarshal(got.Value, &result); !got.OK || err != nil {
		t.Fatalf("run: %+v, %v", got, err)
	}
	out := base64.StdEncoding.EncodeToString([]byte("\x00\xff<><$HOME; literal>|image|x=y"))
	if result.ExitCode != 7 || result.Stdout != out || result.Stderr != "c3RkZXJy" {
		t.Fatalf("result: %+v", result)
	}
	c.send(t, map[string]any{"id": 2, "op": "run", "argv": []string{"/no-such-caseyard-executable"}, "env": map[string]string{}})
	if got := c.receive(t, 2); got.OK {
		t.Fatalf("missing executable reported as application exit: %+v", got)
	}
	c.send(t, map[string]any{"id": 3, "op": "run", "argv": []string{"/bin/sh", "-c", `printf before; kill -TERM $$`}, "env": map[string]string{}})
	if got := c.receive(t, 3); got.OK || got.Partial == nil || got.Partial.Stdout != "YmVmb3Jl" || got.Partial.Stderr != "" {
		t.Fatalf("signal did not return a partial result: %+v", got)
	}
	c.stop(t)
}

func TestStdioPhysicalPathsAndExactModes(t *testing.T) {
	dir := t.TempDir()
	file, link, fifo := filepath.Join(dir, "file"), filepath.Join(dir, "link"), filepath.Join(dir, "fifo")
	target := "./missing\xff"
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mkfifo(fifo, 0600); err != nil {
		t.Fatal(err)
	}
	c := startStdioTestClient(t)
	for i, mode := range []os.FileMode{0755, 0644} {
		id := uint64(i) + 1
		c.send(t, map[string]any{"id": id, "op": "write", "path": file, "data": "AP8NCg==", "mode": mode})
		if got := c.receive(t, id); !got.OK || string(got.Value) != "null" {
			t.Fatalf("write: %+v", got)
		}
		if info, err := os.Stat(file); err != nil || info.Mode().Perm() != mode {
			t.Fatalf("mode: %v, %v", info, err)
		}
	}
	for i, tc := range []struct{ op, path, value string }{
		{"read", file, `"AP8NCg=="`},
		{"kind", file, `"file"`},
		{"kind", dir, `"directory"`},
		{"kind", link, `"symlink"`},
		{"kind", fifo, `"other"`},
		{"kind", filepath.Join(dir, "absent"), `"missing"`},
		{"readlink", link, `"` + base64.StdEncoding.EncodeToString([]byte(target)) + `"`},
		{"kind", filepath.Join(file, "child"), ""},
		{"read", link, ""},
		{"read", fifo, ""},
		{"write", link, ""},
		{"write", filepath.Join(dir, "absent", "file"), ""},
	} {
		id := uint64(i) + 3
		c.send(t, map[string]any{"id": id, "op": tc.op, "path": tc.path, "data": "AA==", "mode": 0644})
		if got := c.receive(t, id); got.OK != (tc.value != "") || string(got.Value) != tc.value {
			t.Fatalf("%s %s: %+v", tc.op, tc.path, got)
		}
	}
	if err := os.Truncate(file, stdioDataLimit+1); err != nil {
		t.Fatal(err)
	}
	c.send(t, map[string]any{"id": 20, "op": "read", "path": file})
	if got := c.receive(t, 20); got.OK || !strings.Contains(got.Error, "16 MiB") {
		t.Fatalf("oversized read: %+v", got)
	}
	c.send(t, map[string]any{
		"id": 21, "op": "write", "path": file, "mode": 0644,
		"data": base64.StdEncoding.EncodeToString(make([]byte, stdioDataLimit+1)),
	})
	if got := c.receive(t, 21); got.OK || !strings.Contains(got.Error, "16 MiB") {
		t.Fatalf("oversized write: %+v", got)
	}
	c.stop(t)
}

func TestStdioConcurrentRequestsAndProcessGroupCancellation(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "started")
	c := startStdioTestClient(t)
	c.send(t, map[string]any{
		"id": 1, "op": "run", "env": map[string]string{},
		"argv": []string{"/bin/sh", "-c", `sleep 8 & printf '%s %s\n' "$$" "$!" > "$1"; wait`, "case", marker},
	})
	var parent, child int
	for deadline := time.Now().Add(3 * time.Second); ; {
		data, err := os.ReadFile(marker)
		if err == nil {
			if _, err := fmt.Sscanf(string(data), "%d %d", &parent, &child); err == nil {
				break
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
		if time.Now().After(deadline) {
			t.Fatal("application did not report its process IDs")
		}
		time.Sleep(time.Millisecond)
	}
	if group, err := unix.Getpgid(child); err != nil || group != parent {
		t.Fatalf("application child group: %d, %v", group, err)
	}
	c.send(t, map[string]any{"id": 2, "op": "kind", "path": marker})
	if got := c.receive(t, 2); !got.OK || string(got.Value) != `"file"` {
		t.Fatalf("file kind while command runs: %+v", got)
	}
	c.stop(t)
	if err := unix.Kill(parent, 0); !errors.Is(err, unix.ESRCH) {
		t.Fatalf("command was not reaped before server exit: %v", err)
	}
	for deadline := time.Now().Add(time.Second); ; {
		stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", child))
		if errors.Is(err, os.ErrNotExist) || (err == nil && strings.Contains(string(stat), ") Z ")) {
			break
		}
		if err != nil || time.Now().After(deadline) {
			t.Fatalf("descendant is still running: %s, %v", stat, err)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestStdioOutputBoundAndInheritedPipes(t *testing.T) {
	c := startStdioTestClient(t)
	c.send(t, map[string]any{
		"id": 1, "op": "run", "env": map[string]string{},
		"argv": []string{"/bin/sh", "-c", fmt.Sprintf("head -c %d /dev/zero", stdioDataLimit+1)},
	})
	got := c.receive(t, 1)
	if got.OK || !strings.Contains(got.Error, "16 MiB") || got.Partial == nil {
		t.Fatalf("output cap missing: %v", got.Error)
	}
	data, err := base64.StdEncoding.DecodeString(got.Partial.Stdout)
	if err != nil || len(data) != stdioDataLimit || got.Partial.Stderr != "" {
		t.Fatalf("output prefix length: %d, %v", len(data), err)
	}
	c.send(t, map[string]any{
		"id": 2, "op": "run", "env": map[string]string{},
		"argv": []string{"/bin/sh", "-c", `sleep 4 & printf kept`},
	})
	if got := c.receive(t, 2); got.OK || got.Partial == nil || got.Partial.Stdout != "a2VwdA==" {
		t.Fatalf("background child kept output pipe: %+v", got)
	}
	c.stop(t)
}

func TestStdioRejectsBrokenFraming(t *testing.T) {
	for _, input := range []string{"{", "{\n", "{\xff}\n", "{\"id\":0}\n", "{\"id\":9007199254740992}\n"} {
		var output bytes.Buffer
		if err := ServeStdio(io.NopCloser(strings.NewReader(input)), &output); err == nil || output.String() != "{\"ready\":1}\n" {
			t.Fatalf("malformed input %q: output=%q, err=%v", input, output.String(), err)
		}
	}
}
