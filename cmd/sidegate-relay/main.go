// Command sidegate-relay is the self-hosted remote-access relay: it joins each gateway to its browsers
// over WebSockets and serves the remote app's release files, never seeing inside a session.
//
//	sidegate-relay [--listen ADDR] [--secret-file FILE] [--releases-url URL] [--assets DIR]
//	               [--cache-dir DIR] [--min-version vX.Y.Z]
//
// The secret comes from --secret-file or RELAY_SECRET, at least 32 characters; without it the relay
// does not start. It listens on plain HTTP: put TLS in front of it (a reverse proxy or a tunnel).
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"sidegate/internal/relay"
)

type options struct {
	listen, secretFile, releases, assets, cacheDir, minVersion string
}

func parse(args []string, stderr io.Writer) (options, error) {
	var o options
	fs := flag.NewFlagSet("sidegate-relay", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.StringVar(&o.listen, "listen", "127.0.0.1:8443", "address to serve plain HTTP on")
	fs.StringVar(&o.secretFile, "secret-file", "", "file holding the relay secret (else RELAY_SECRET)")
	fs.StringVar(&o.releases, "releases-url", relay.DefaultReleases, "base the remote app's release files come from")
	fs.StringVar(&o.assets, "assets", "", "serve the remote app's files from this directory instead (dev, offline)")
	fs.StringVar(&o.cacheDir, "cache-dir", "", "keep fetched release files in this directory")
	fs.StringVar(&o.minVersion, "min-version", "v0.4.0", "oldest release the relay serves")
	if err := fs.Parse(args); err != nil {
		return o, err
	}
	if fs.NArg() > 0 {
		return o, fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}
	return o, nil
}

// secret reads the relay secret, trimming one trailing newline from a file, and fails closed.
func secret(o options, getenv func(string) string) ([]byte, error) {
	var s string
	if o.secretFile != "" {
		raw, err := os.ReadFile(o.secretFile)
		if err != nil {
			return nil, err
		}
		s = strings.TrimRight(string(raw), "\r\n")
	} else {
		s = getenv("RELAY_SECRET")
	}
	if len(s) < relay.MinSecret {
		return nil, errors.New("the relay secret is unset or shorter than 32 characters: set --secret-file or RELAY_SECRET")
	}
	return []byte(s), nil
}

func run(ctx context.Context, args []string, stderr io.Writer, ready func(net.Addr)) error {
	o, err := parse(args, stderr)
	if err != nil {
		return err
	}
	key, err := secret(o, os.Getenv)
	if err != nil {
		return err
	}
	srv, err := relay.New(relay.Config{Secret: key, MinVersion: o.minVersion, ReleasesURL: o.releases, Assets: o.assets, CacheDir: o.cacheDir})
	if err != nil {
		return err
	}
	ln, err := net.Listen("tcp", o.listen)
	if err != nil {
		return err
	}
	hs := &http.Server{Handler: srv, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute, ErrorLog: log.New(stderr, "", log.LstdFlags)}
	served := make(chan error, 1)
	go func() { served <- hs.Serve(ln) }()
	fmt.Fprintf(stderr, "sidegate-relay: listening on %s\n", ln.Addr())
	if ready != nil {
		ready(ln.Addr())
	}
	select {
	case err := <-served:
		return err
	case <-ctx.Done():
	}
	stop, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// Together: the HTTP server does not wait on hijacked sockets, so the relay closes those meanwhile.
	sockets := make(chan error, 1)
	go func() { sockets <- srv.Shutdown(stop) }()
	err = errors.Join(hs.Shutdown(stop), <-sockets)
	if errors.Is(err, context.DeadlineExceeded) {
		hs.Close()
	}
	return err
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stderr, nil); err != nil && !errors.Is(err, flag.ErrHelp) {
		fmt.Fprintln(os.Stderr, "sidegate-relay:", err)
		os.Exit(1)
	}
}
