package daemon

import (
	"os"
	"runtime/debug"
	"testing"
)

func TestMain(m *testing.M) {
	// The virtual-clock timelines allocate much and hold little, so at 100 they mostly collect.
	debug.SetGCPercent(400)
	os.Exit(m.Run())
}
