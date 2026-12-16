package daemon

import (
	"encoding/json"
	"os"
	"testing"
)

func TestUpdateBootstrapPreservesOtherFields(t *testing.T) {
	dir := t.TempDir()
	path := BootstrapPath(dir)
	if err := os.WriteFile(path, []byte(`{"future":9007199254740993,"listenGroup":"old"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, changes := range []map[string]string{{"listenGroup": "new"}, {"networkCredentialFile": "key"}} {
		if err := UpdateBootstrap(dir, changes); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatal(err)
	}
	if string(fields["future"]) != "9007199254740993" || string(fields["listenGroup"]) != `"new"` || string(fields["networkCredentialFile"]) != `"key"` {
		t.Fatalf("updated bootstrap: %s", raw)
	}
}
