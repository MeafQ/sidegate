//go:build !linux

package runtime

import "errors"

var errNoRules = errors.New("the host rule needs linux")

// getHostRule exists only on the gateway. Elsewhere no rule can be read.
func getHostRule() (bool, error) { return false, errNoRules }

// ruleRequest exists only on the gateway. Elsewhere no rule can be written.
func ruleRequest(uint16, uint16) error { return errNoRules }
