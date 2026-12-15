//go:build !linux

package netdiag

type noConntrack struct{}

func newConntrack() conntrackSocket                 { return noConntrack{} }
func (noConntrack) exchange([]byte) ([]byte, error) { return nil, ErrUnsupported }
func (noConntrack) close()                          {}

func DumpConntrack(uint8) ([]ConntrackEntry, error)        { return nil, ErrUnsupported }
func DeleteConntrack(uint8, ConntrackMatcher) (int, error) { return 0, ErrUnsupported }
