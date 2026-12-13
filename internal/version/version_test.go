package version

import (
	"cmp"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func readTable(t *testing.T, name string, into any) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

// The release scripts and browser use this same table.
func TestReleaseTags(t *testing.T) {
	var tags []struct {
		Tag     string
		Release bool
	}
	readTable(t, "release-tags.json", &tags)
	if len(tags) == 0 {
		t.Fatal("no tags")
	}
	for _, c := range tags {
		v, ok := Parse(c.Tag)
		if ok != c.Release {
			t.Errorf("%q is a release's version: %t", c.Tag, ok)
		}
		if ok && v.Candidate() != strings.Contains(c.Tag, "-rc.") {
			t.Errorf("%q is a candidate: %t", c.Tag, v.Candidate())
		}
	}
}

// ascending.json lists tags oldest first, in the same order the browser uses.
func TestOrder(t *testing.T) {
	var order []string
	readTable(t, "ascending.json", &order)
	if len(order) < 2 {
		t.Fatal("no order")
	}
	for i := range order {
		for j := range order {
			a, okA := Parse(order[i])
			b, okB := Parse(order[j])
			if !okA || !okB || a.Compare(b) != cmp.Compare(i, j) {
				t.Errorf("Compare(%s, %s) = %d", order[i], order[j], a.Compare(b))
			}
		}
	}
}
