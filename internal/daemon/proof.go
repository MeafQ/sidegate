package daemon

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"

	"sidegate/internal/durable"
)

// ProofPath is the root-only file that holds what the nginx hook sends as ProofHeader.
func ProofPath(dataDir string) string { return filepath.Join(dataDir, "nginx-proof") }

// loadProof returns nil when no usable proof exists. A file others could read proves
// nothing, so it counts as none.
func loadProof(dataDir string) []byte {
	proof, err := readProof(dataDir)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			log.Printf("nginx proof: %v", err)
		}
		return nil
	}
	return proof
}

// ensureProof makes the proof once, and keeps the one there.
func ensureProof(dataDir string) ([]byte, error) {
	if proof, err := readProof(dataDir); err == nil {
		return proof, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return nil, err
	}
	proof := []byte(base64.RawURLEncoding.EncodeToString(raw))
	return proof, durable.WriteFileAtomic(ProofPath(dataDir), proof, 0o600)
}

func readProof(dataDir string) ([]byte, error) {
	path := ProofPath(dataDir)
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("%s has mode %o; only root may read it", path, info.Mode().Perm())
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	proof := bytes.TrimSpace(raw)
	if len(proof) == 0 {
		return nil, fmt.Errorf("%s is empty", path)
	}
	return proof, nil
}

// VouchLocally is how root on the gateway asks the daemon directly: it can read the proof
// file, so it can already do anything the hook can.
func VouchLocally(dataDir string, h http.Header) error {
	proof, err := readProof(dataDir)
	if err != nil {
		return err
	}
	h.Set(AuthHeader, "local")
	h.Set(RoleHeader, "owner")
	h.Set(ProofHeader, string(proof))
	return nil
}
