package netdiag

import (
	"encoding/binary"
	"errors"
	"fmt"
	"syscall"
)

const (
	nlmsgError      = 2
	nlmsgDone       = 3
	nlmsgOverrun    = 4
	dumpInterrupted = 0x10 // NLM_F_DUMP_INTR is missing from syscall on some Linux architectures.
)

// NLMSG_ERROR carries a signed native-endian errno. Zero acknowledges success.
func netlinkError(data []byte) error {
	if len(data) < 4 {
		return errors.New("netlink: truncated error")
	}
	code := int32(binary.NativeEndian.Uint32(data))
	if code > 0 {
		return errors.New("netlink: invalid error")
	}
	if code == 0 {
		return nil
	}
	return syscall.Errno(-code)
}

func dumpStatus(kind, flags uint16, data []byte) error {
	if flags&dumpInterrupted != 0 {
		return errors.New("inet_diag: interrupted socket dump")
	}
	switch kind {
	case nlmsgOverrun:
		return syscall.ENOBUFS
	case nlmsgDone:
		// A failed completion invalidates the sample, even if the payload
		// resembles an errno that would disable dispatch for this family.
		if len(data) != 0 && netlinkError(data) != nil {
			return errors.New("inet_diag: incomplete socket dump")
		}
	case nlmsgError:
		err := netlinkError(data)
		if errors.Is(err, syscall.ENOENT) {
			// The request names a family, never an individual socket.
			return fmt.Errorf("%w: SOCK_DIAG_BY_FAMILY: %w", ErrUnsupported, err)
		}
		return err
	}
	return nil
}
