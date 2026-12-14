package cli

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestUnkernelOptionsNormalize(t *testing.T) {
	t.Parallel()

	opts, err := (UnkernelOptions{}).normalize()
	if err != nil {
		t.Fatalf("normalize default options: %v", err)
	}
	if opts.FlakeRef != DefaultUnkernelFlakeRef || opts.FlakeAttr != DefaultUnkernelFlakeAttr {
		t.Fatalf("unexpected defaults: %+v", opts)
	}
	args := opts.commonArgs()
	if !slices.Contains(args, DefaultUnkernelFlakeRef) || !slices.Contains(args, DefaultUnkernelFlakeAttr) {
		t.Fatalf("commonArgs missing pinned defaults: %v", args)
	}

	cases := []UnkernelOptions{
		{FlakeRef: "github:a/b", FlakeDir: "/tmp/a"},
		{FlakeDir: "/tmp/a", DistroFile: "/tmp/a.erofs"},
		{MemoryMiB: 16},
		{CPUs: 32},
		{User: "bad\x00user"},
	}
	for _, bad := range cases {
		if _, err := bad.normalize(); err == nil {
			t.Errorf("expected normalize error for %+v", bad)
		}
	}
}

func TestUnkernelMockHostDecodeAndCorruptJSONReap(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	prepareScript := filepath.Join(dir, "mock-prepare.sh")
	err := os.WriteFile(prepareScript, []byte("#!/bin/sh\necho '{\"erofsHash\":\"eh\",\"snapshotHash\":\"sh\",\"erofsPath\":\"/tmp/e.erofs\",\"snapshotPath\":\"/tmp/s.ukram\",\"erofsCacheHit\":true,\"snapshotCacheHit\":false}'\n"), 0o755)
	if err != nil {
		t.Fatalf("write prepare script: %v", err)
	}
	prepared, err := PrepareUnkernelImage(context.Background(), UnkernelOptions{HostBinary: prepareScript})
	if err != nil {
		t.Fatalf("PrepareUnkernelImage: %v", err)
	}
	if prepared.ErofsHash != "eh" || prepared.SnapshotHash != "sh" || !prepared.ErofsCacheHit || prepared.SnapshotCacheHit {
		t.Fatalf("unexpected prepared result: %+v", prepared)
	}

	corruptScript := filepath.Join(dir, "mock-corrupt.sh")
	err = os.WriteFile(corruptScript, []byte("#!/bin/sh\necho 'not-json'\nsleep 30\n"), 0o755)
	if err != nil {
		t.Fatalf("write corrupt script: %v", err)
	}
	norm, err := (UnkernelOptions{HostBinary: corruptScript}).normalize()
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	_, err = startUnkernelHost(context.Background(), norm)
	if err == nil || !strings.Contains(err.Error(), "invalid host JSON") {
		t.Fatalf("expected invalid host JSON error, got %v", err)
	}
}
