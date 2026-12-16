package netdiag

import (
	"syscall"
	"testing"
)

func TestProbeTCPDestroyRequiresSocketMarks(t *testing.T) {
	f := fakeDiag()
	f.record(socketMarks, syscall.EACCES)
	if f.ProbeTCPDestroy() || f.opened != 0 {
		t.Fatal("probed while socket marks were unavailable")
	}
	f.record(socketMarks, nil)
	if !f.ProbeTCPDestroy() || f.opened != 1 {
		t.Fatal("did not probe after socket marks recovered")
	}
	f.record(socketMarks, syscall.EPERM)
	if f.ProbeTCPDestroy() {
		t.Fatal("a past probe overrode loss of socket marks")
	}
}
