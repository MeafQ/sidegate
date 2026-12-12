package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const goodSecret = "0123456789abcdef0123456789abcdef"

func TestSecretFailsClosed(t *testing.T) {
	env := func(v string) func(string) string { return func(string) string { return v } }
	if _, err := secret(options{}, env("")); err == nil {
		t.Fatal("no secret starts")
	}
	if _, err := secret(options{}, env(goodSecret[:31])); err == nil {
		t.Fatal("a 31-character secret starts")
	}
	if s, err := secret(options{}, env(goodSecret)); err != nil || string(s) != goodSecret {
		t.Fatal(s, err)
	}
	dir := t.TempDir()
	file := filepath.Join(dir, "secret")
	os.WriteFile(file, []byte(goodSecret+"\n"), 0o600)
	if s, err := secret(options{secretFile: file}, env("ignored-because-the-file-wins-000000")); err != nil || string(s) != goodSecret {
		t.Fatal("secret file:", string(s), err)
	}
	os.WriteFile(file, []byte(strings.Repeat("x", 31)+"\n"), 0o600)
	if _, err := secret(options{secretFile: file}, env(goodSecret)); err == nil {
		t.Fatal("a short secret file starts")
	}
	if _, err := secret(options{secretFile: filepath.Join(dir, "missing")}, env(goodSecret)); err == nil {
		t.Fatal("a missing secret file starts")
	}
}

func TestParse(t *testing.T) {
	o, err := parse(nil, io.Discard)
	if err != nil || o.listen != "127.0.0.1:8443" || o.minVersion != "v0.4.0" || o.releases != "https://github.com/MeafQ/sidegate/releases/download" {
		t.Fatalf("defaults: %+v %v", o, err)
	}
	if _, err := parse([]string{"--acme"}, io.Discard); err == nil {
		t.Fatal("an unknown flag")
	}
	if _, err := parse([]string{"serve"}, io.Discard); err == nil {
		t.Fatal("a stray argument")
	}
}

func TestRunServesAndStops(t *testing.T) {
	t.Setenv("RELAY_SECRET", goodSecret)
	ctx, cancel := context.WithCancel(context.Background())
	addrs := make(chan net.Addr, 1)
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{"--listen", "127.0.0.1:0", "--min-version", "v0.5.0"}, io.Discard, func(a net.Addr) { addrs <- a })
	}()
	var addr net.Addr
	select {
	case addr = <-addrs:
	case err := <-done:
		t.Fatal(err)
	}
	resp, err := http.Get("http://" + addr.String() + "/relay.json")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !strings.Contains(string(body), `"minVersion":"v0.5.0"`) {
		t.Fatalf("relay.json: %s", body)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no graceful stop")
	}
	if err := run(context.Background(), []string{"--min-version", "0.4"}, io.Discard, nil); err == nil {
		t.Fatal("a bad min version starts")
	}
}
