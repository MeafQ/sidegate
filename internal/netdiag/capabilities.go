package netdiag

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"syscall"
	"time"
)

// ErrUnsupported means the kernel cannot perform this operation. The original
// errno remains available through errors.Is, including on a cached failure.
var ErrUnsupported = errors.New("netdiag: unsupported")

type Availability uint8

const (
	Unknown Availability = iota
	Available
	Unsupported
	Denied
)

// Capabilities reports only what the daemon has observed. A successful dump
// says nothing about SOCK_DESTROY, and an empty one says nothing about marks.
type Capabilities struct {
	TCPDump4, TCPDump6, SocketMarks, TCPDestroy4, ConntrackGet Availability
}

type feature uint8

const (
	tcpDump4 feature = iota
	tcpDump6
	socketMarks
	tcpDestroy4
	conntrackGet
)

var featureNames = [...]string{"TCPDump4", "TCPDump6", "SocketMarks", "TCPDestroy4", "ConntrackGet"}

type observation struct {
	state Availability
	err   error
	retry time.Time
}

// Diag is shared by the daemon's signal loop, activity samples, flow closes
// and recording webhooks. Never hold mu across kernel calls.
type Diag struct {
	mu       sync.Mutex
	observed [len(featureNames)]observation
	logf     func(string, ...any)

	open  func() (diagSocket, error)
	probe sync.Once
	owned func(context.Context, int) (map[uint32]bool, error)
	ctMu  sync.Mutex
	ct    conntrackSocket
	seq   uint32
}

func New(logf func(string, ...any)) *Diag {
	return &Diag{logf: logf, open: openDiag, owned: coreSockets, ct: newConntrack()}
}

func (d *Diag) Capabilities() Capabilities {
	d.mu.Lock()
	defer d.mu.Unlock()
	return Capabilities{
		TCPDump4: d.observed[tcpDump4].state, TCPDump6: d.observed[tcpDump6].state,
		SocketMarks: d.observed[socketMarks].state, TCPDestroy4: d.observed[tcpDestroy4].state,
		ConntrackGet: d.observed[conntrackGet].state,
	}
}

func (d *Diag) blocked(f feature) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	o := d.observed[f]
	if o.state == Unsupported || o.state == Denied && time.Now().Before(o.retry) {
		return o.err
	}
	return nil
}

func unsupported(err error) bool {
	return errors.Is(err, ErrUnsupported) || errors.Is(err, syscall.EPROTONOSUPPORT) || errors.Is(err, syscall.EOPNOTSUPP)
}

// record takes errors only at the operation that produced them. In particular,
// a missing /proc entry or a vanished socket cannot disable a family dump.
func (d *Diag) record(f feature, err error) error {
	next := observation{state: Available}
	switch {
	case err == nil:
	case unsupported(err):
		if !errors.Is(err, ErrUnsupported) {
			err = fmt.Errorf("%w: %w", ErrUnsupported, err)
		}
		next = observation{state: Unsupported, err: err}
	case errors.Is(err, syscall.EPERM), errors.Is(err, syscall.EACCES):
		// Recheck permissions once a minute even under a steady stream of webhooks.
		next = observation{state: Denied, err: err, retry: time.Now().Add(time.Minute)}
	default:
		return err
	}
	d.mu.Lock()
	prev := d.observed[f].state
	if prev != Unsupported {
		d.observed[f] = next
	}
	d.mu.Unlock()
	if d.logf != nil && prev != Unsupported && prev != next.state {
		if err != nil {
			d.logf("netdiag: %s unavailable: %v", featureNames[f], err)
		} else if prev == Denied {
			d.logf("netdiag: %s available again", featureNames[f])
		}
	}
	return err
}
