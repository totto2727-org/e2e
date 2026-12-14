package cli

import (
	"slices"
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
		{PoolSize: -1},
		{User: "bad\x00user"},
	}
	for _, bad := range cases {
		if _, err := bad.normalize(); err == nil {
			t.Errorf("expected normalize error for %+v", bad)
		}
	}
}
