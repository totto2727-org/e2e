//go:build e2e

package e2e

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/totto2727-org/e2e/go/cli"
)

func unkernelHostBinary(t *testing.T) string {
	t.Helper()
	bin, err := filepath.Abs(filepath.Join("..", "..", "unkernel", "target", "release", "caseyard-host-driver-unkernel"))
	if err != nil {
		t.Fatal(err)
	}
	return bin
}

func TestUnkernelNixOSContract(t *testing.T) {
	opts := cli.UnkernelOptions{HostBinary: unkernelHostBinary(t)}

	t.Run("user home sudo nix and commands", func(t *testing.T) {
		env := cli.NewEnvironment(t, opts)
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
		env := cli.NewEnvironment(t, opts)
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
		guestArch := runtime.GOARCH
		if guestArch == "arm64" {
			guestArch = "aarch64"
		}
		driverBytes, err := os.ReadFile(filepath.Join("..", "target", "caseyard-guest-driver-linux-"+guestArch))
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
		err = env.WithTerminal(
			cli.Command{Args: []string{"sh", "-c", `stty -echo < /dev/tty && printf ready >&2 && IFS= read -r line && printf '<%s>' "$line"`}},
			cli.TerminalOptions{Rows: 40, Columns: 120},
			func(term *cli.Terminal) error {
				if _, err := term.Expect(cli.TerminalOutput, []byte("ready"), 10*time.Second); err != nil {
					return err
				}
				if _, err := term.SendInput([]byte("go-term\n")); err != nil {
					return err
				}
				obs, err := term.Wait(10 * time.Second)
				if err != nil {
					return err
				}
				if obs.Status.Kind != "exited" || obs.Status.ExitCode != 0 || string(obs.Stdout) != "<go-term>" {
					t.Fatalf("unexpected terminal observation: %+v", obs)
				}
				return nil
			},
		)
		if err != nil {
			t.Fatalf("WithTerminal: %v", err)
		}

		// Clean clone isolation check
		env2 := cli.NewEnvironment(t, opts)
		missing, err := env2.PathKind("/home/user/go-bin.dat")
		if err != nil || missing != cli.PathMissing {
			t.Fatalf("expected clean clone, got kind=%v err=%v", missing, err)
		}
	})
}
