package catalogue

import (
	"bytes"
	"math"
)

// jsonValueBound reads a JSON document without building it, so an oversized one
// fails before encoding/json allocates for it. It is an upper bound on what the
// decoders build and is exact enough that legitimate routing sections do not
// count against the entries. YAML needs no such reading: the parser itself
// charges what it builds against the budget (internal/yaml/limit.go).

// jsonConfigKeys are the top-level keys any JSON parser here reads. encoding/json
// skips every other key of a config without allocating, so their values, such as
// Xray routing and sing-box route rules, are not counted.
var jsonConfigKeys = [][]byte{[]byte("remarks"), []byte("outbounds"), []byte("servers"), []byte("proxies")}

// jsonListKey is the one key that keeps the Xray and sing-box parsers from reading a
// root object whole as one outbound alone. Servers and proxies do not: those parsers
// ignore them, SIP008 has no other section, and Clash JSON is bounded whole.
var jsonListKey = jsonConfigKeys[1]

// jsonMaxDepth is encoding/json's nesting limit; deeper documents fail to decode.
const jsonMaxDepth = 10000

// jsonValueBound bounds the values encoding/json may build from data: one per
// value or key outside strings, skipping unread keys of each config object (the
// root object, or each object in a root array). A key that carries an escape is
// counted, since the decoder may match it after unescaping. A root object counts
// every key unless it has outbounds and no null one, nor a null under a key that may
// unescape to one. It reports false for a document nested deeper than
// encoding/json accepts.
func jsonValueBound(data []byte) (int, bool) {
	configDepth := 1
	if len(data) > 0 && data[0] == '[' {
		configDepth = 2
	}
	n, unread := 1, 0
	var stack []byte
	inString, escaped, candidate, keyEscaped := false, false, false, false
	expectKey, skipping := false, false
	// pending is whose value comes next at the root: outbounds' ('l'), or an
	// escaped key's ('e'), which may be it.
	var pending byte
	listed, nulled := false, false
	var key []byte
	start := 0
	for i, c := range data {
		if inString {
			switch {
			case escaped:
				escaped = false
			case c == '\\':
				escaped, keyEscaped = true, true
			case c == '"':
				inString = false
				if candidate {
					key = data[start:i]
				}
			}
			continue
		}
		if pending != 0 && c != ' ' && c != '\t' && c != '\n' && c != '\r' {
			nulled = nulled || c == 'n'
			listed = listed || pending == 'l' && c != 'n'
			pending = 0
		}
		atConfig := len(stack) == configDepth && stack[len(stack)-1] == '{'
		switch c {
		case '"':
			inString, start = true, i+1
			candidate, keyEscaped = atConfig && expectKey && !skipping, false
			key = nil
		case '{', '[':
			if len(stack) == jsonMaxDepth {
				return n, false
			}
			stack = append(stack, c)
			expectKey = c == '{'
			if skipping {
				unread++
			} else {
				n++
			}
		case '}', ']':
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
			if atConfig {
				skipping = false
			}
			expectKey = false
		case ',':
			if atConfig {
				skipping = false
			}
			expectKey = len(stack) > 0 && stack[len(stack)-1] == '{'
			if skipping {
				unread++
			} else {
				n++
			}
		case ':':
			if atConfig && key != nil {
				skipping = !keyEscaped && !matchKey(key, jsonConfigKeys)
				switch {
				case configDepth > 1:
				case keyEscaped:
					pending = 'e'
				case bytes.EqualFold(key, jsonListKey):
					pending = 'l'
				}
			}
			key, expectKey = nil, false
			if skipping {
				unread++
			} else {
				n++
			}
		}
	}
	if configDepth == 1 && (!listed || nulled) {
		n += unread
	}
	return n, true
}

// matchKey matches the way encoding/json matches a key to a field: Unicode case
// folding, as bytes.EqualFold does.
func matchKey(key []byte, keys [][]byte) bool {
	for _, k := range keys {
		if bytes.EqualFold(key, k) {
			return true
		}
	}
	return false
}

// MigrationLimits are DefaultLimits for reading a paste v0.1.0 stored. v0.1.0 read
// it before what aliases expand to and what each server's text takes counted against
// DecodedBytes, so these lift DecodedBytes: text v0.1.0 kept is never lost to a
// bound it never had. Only the owner's own stored text is read with them.
func MigrationLimits() Limits {
	l := DefaultLimits()
	l.DecodedBytes = math.MaxInt64
	return l
}
