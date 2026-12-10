//go:build !linux

package runtime

import "errors"

var errNoRules = errors.New("the host rule needs linux")

// ruleDump exists only on the gateway. Elsewhere no rule can be read. Tests wrap it.
var ruleDump = func() ([]byte, error) { return nil, errNoRules }

// ruleRequest exists only on the gateway. Elsewhere no rule can be written.
func ruleRequest(uint16, uint16) error { return errNoRules }
