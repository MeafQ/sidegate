package domain

import (
	"slices"
	"testing"
)

func pageIDs(c Catalogue, source SourceID, country string, after LineageID) []LineageID {
	var out []LineageID
	for l := range c.After(source, country, after) {
		out = append(out, l.ID)
	}
	return out
}

// After reads on from any ID in ID order, through a source's or a country's index or both.
func TestCatalogueAfterReadsOnInIDOrder(t *testing.T) {
	at := func(id LineageID, source SourceID, country string) Lineage {
		return Lineage{ID: id, Source: source, Country: Country{Code: country}}
	}
	c := NewCatalogue(1, []Lineage{at("d", "x", "DE"), at("a", "x", "NL"), at("c", "y", "DE"), at("b", "y", ""), at("e", "x", "DE")})
	cases := []struct {
		source  SourceID
		country string
		after   LineageID
		want    []LineageID
	}{
		{"", "", "", []LineageID{"a", "b", "c", "d", "e"}},
		{"", "", "b", []LineageID{"c", "d", "e"}},
		{"", "", "bb", []LineageID{"c", "d", "e"}},
		{"", "", "e", nil},
		{"x", "", "a", []LineageID{"d", "e"}},
		{"", "DE", "c", []LineageID{"d", "e"}},
		{"x", "DE", "", []LineageID{"d", "e"}},
		{"y", "NL", "", nil},
		{"none", "", "", nil},
	}
	for _, tc := range cases {
		if got := pageIDs(c, tc.source, tc.country, tc.after); !slices.Equal(got, tc.want) {
			t.Errorf("After(%q, %q, %q) = %v, want %v", tc.source, tc.country, tc.after, got, tc.want)
		}
	}
}

// A catalogue's instance changes with its lineages, whatever its revision does, and stays through a revision alone.
func TestACatalogueInstanceNamesItsLineages(t *testing.T) {
	c := NewCatalogue(1, []Lineage{{ID: "a", Source: "x"}, {ID: "b", Source: "x"}})
	if again := NewCatalogue(1, c.All()); again.Instance() == c.Instance() {
		t.Error("a catalogue built again, as a restart builds it, kept the instance")
	}
	if next := c.With(2, nil); next.Instance() != c.Instance() || next.Revision() != 2 {
		t.Error("a revision with no lineage changed made another instance")
	}
	if next := c.With(2, []Lineage{{ID: "c", Source: "x"}}); next.Instance() == c.Instance() {
		t.Error("a new lineage kept the instance")
	}
	if gone := c.Without([]LineageID{"a"}); gone.Instance() == c.Instance() || gone.Revision() != c.Revision() {
		t.Error("a collection kept the instance or moved the revision")
	}
	if same := c.Without([]LineageID{"none"}); same.Instance() != c.Instance() {
		t.Error("collecting nothing it holds made another instance")
	}
}
