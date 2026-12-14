//go:build unkernel

package e2e

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/totto2727-org/e2e/go/cli"
)

func unkernelHostBinary(t *testing.T) string {
	t.Helper()
	bin, err := filepath.Abs(filepath.Join("..", "..", "unkernel", "target", "release", "caseyard-unkernel"))
	if err != nil {
		t.Fatal(err)
	}
	return bin
}

func TestUnkernelNixOSContract(t *testing.T) {
	opts := cli.UnkernelOptions{HostBinary: unkernelHostBinary(t)}

	t.Run("user home sudo nix and commands", func(t *testing.T) {
		env := cli.NewUnkernelEnvironment(t, opts)
		who, err := env.Run(cli.Command{Args: []string{"id", "-un"}})
		if err != nil || who.ExitCode != 0 || who.Stdout != "user\n" {
			t.Fatalf("unexpected id: %+v err=%v", who, err)
		}
		pwd, err := env.Run(cli.Command{Args: []string{"pwd", "-P"}})
		if err != nil || pwd.ExitCode != 0 || pwd.Stdout != "/home/user\n" {
			t.Fatalf("unexpected pwd: %+v err=%v", pwd, err)
		}
		sudo, err := env.Run(cli.Command{Args: []string{"sudo", "-n", "id", "-u"}})
		if err != nil || sudo.ExitCode != 0 || sudo.Stdout != "0\n" {
			t.Fatalf("unexpected sudo: %+v err=%v", sudo, err)
		}
		nixVer, err := env.Run(cli.Command{Args: []string{"nix", "--version"}})
		if err != nil || nixVer.ExitCode != 0 || !strings.HasPrefix(nixVer.Stdout, "nix (Nix)") {
			t.Fatalf("unexpected nix --version: %+v err=%v", nixVer, err)
		}
	})

	t.Run("files symlinks driver snapshot and clone isolation", func(t *testing.T) {
		env := cli.NewUnkernelEnvironment(t, opts)
		data := []byte{0, 255, 10, 13, 1}
		if err := env.WriteFile("/home/user/go-bin.dat", data); err != nil {
			t.Fatalf("write file: %v", err)
		}
		got, err := env.ReadFile("/home/user/go-bin.dat")
		if err != nil || !bytes.Equal(got, data) {
			t.Fatalf("read file: got=%v err=%v", got, err)
		}
		if _, err := env.Run(cli.Command{Args: []string{"ln", "-s", "go-bin.dat", "/home/user/go-link"}}); err != nil {
			t.Fatalf("ln: %v", err)
		}
		kind, err := env.PathKind("/home/user/go-link")
		if err != nil || kind != cli.PathSymlink {
			t.Fatalf("pathKind symlink: kind=%v err=%v", kind, err)
		}
		target, err := env.ReadSymlink("/home/user/go-link")
		if err != nil || target != "go-bin.dat" {
			t.Fatalf("readSymlink: target=%q err=%v", target, err)
		}
		driverBytes, err := os.ReadFile(filepath.Join("..", "target", "driver-linux-arm64"))
		if err != nil {
			t.Fatalf("read driver: %v", err)
		}
		if err := env.InstallDriver(driverBytes); err != nil {
			t.Fatalf("install driver: %v", err)
		}
		snap, err := env.Snapshot([]string{"/home/user/go-bin.dat", "/home/user/go-link"})
		if err != nil || len(snap.Entries()) != 2 {
			t.Fatalf("snapshot: snap=%+v err=%v", snap.Entries(), err)
		}

		// Clean clone isolation check
		env2 := cli.NewUnkernelEnvironment(t, opts)
		missing, err := env2.PathKind("/home/user/go-bin.dat")
		if err != nil || missing != cli.PathMissing {
			t.Fatalf("expected clean clone, got kind=%v err=%v", missing, err)
		}
	})
}
