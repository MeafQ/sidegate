//go:build !linux

package netdiag

type noConntrack struct{}

func newConntrack() conntrackSocket                 { return noConntrack{} }
func (noConntrack) exchange([]byte) ([]byte, error) { return nil, ErrUnsupported }
func (noConntrack) close()                          {}
