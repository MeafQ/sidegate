package daemon

import "context"

// Installer is what the daemon and the updater ask of internal/install, which cmd/sidegated wires in: the
// installer owns a bundle's format and the journal of a switch.
type Installer interface {
	// RestartsCore is an upgrade's own answer for a release with core digest: whether it restarts the core.
	RestartsCore(ctx context.Context, dataDir, proc, core string) (bool, error)
	// UnpackDaemon puts the bundle's own sidegated at to.
	UnpackDaemon(bundle, to string) error
	// ConfirmPutBack is the put-back release's daemon saying it answers, once its socket listens.
	ConfirmPutBack(ctx context.Context, dataDir, lockPath string, running *string)
}
