package daemon

import (
	"errors"
	"net/http"
	"regexp/syntax"
	"strings"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// Reason names why the daemon refused, one name per cause, beside the message the CLI and the log
// read. The page words each in web/src/lib/troubles.ts's REFUSAL_WORDS, and web/tests/wire/enums.json
// holds the two lists equal. Every error body carries one.
type Reason string

const (
	// The request itself.
	RefusedNoRoute      Reason = "noRoute"
	RefusedBadQuery     Reason = "badQuery"
	RefusedKeyMissing   Reason = "keyMissing"
	RefusedKeyReused    Reason = "keyReused"
	RefusedToken        Reason = "tokenExpired"
	RefusedTooLarge     Reason = "tooLarge"
	RefusedNotJSON      Reason = "notJSON"
	RefusedMalformed    Reason = "malformed"
	RefusedNoRevision   Reason = "preconditionMissing"
	RefusedStale        Reason = "stale"
	RefusedUnavailable  Reason = "unavailable"
	RefusedBusy         Reason = "busy"
	RefusedNotSaved     Reason = "notSaved"
	RefusedUnfinished   Reason = "probeUnfinished"
	RefusedBadID        Reason = "badId"
	RefusedBadUserAgent Reason = "badUserAgent"
	RefusedBadRefresh   Reason = "badRefresh"
	RefusedNotHTTPS     Reason = "notHttps"

	// What the write names.
	RefusedSlotGone    Reason = "slotGone"
	RefusedGroupGone   Reason = "groupGone"
	RefusedSourceGone  Reason = "sourceGone"
	RefusedServerGone  Reason = "serverGone"
	RefusedUntestable  Reason = "notTestable"
	RefusedGroupEmpty  Reason = "groupEmpty"
	RefusedEmpty       Reason = "sourceEmpty"
	RefusedInUse       Reason = "inUse"
	RefusedRouted      Reason = "routed"
	RefusedSourcesGone Reason = "sourcesGone"

	// A split route and the rule lists it matches.
	RefusedBuiltInEmpty      Reason = "builtInEmpty"      // An Exit on All servers while no source has one.
	RefusedSplitRouteGone    Reason = "splitRouteGone"    // A slot or write names a split route that isn't there.
	RefusedRuleListGone      Reason = "ruleListGone"      // A rule, or a write, names a list that isn't there.
	RefusedRuleListEmpty     Reason = "ruleListEmpty"     // A rule on a list nothing was accepted of yet.
	RefusedDuplicateList     Reason = "duplicateRuleList" // Two rules of one split route on one list.
	RefusedTooManyRules      Reason = "tooManyRules"
	RefusedTooManyEntries    Reason = "tooManyEntries"
	RefusedNoEntries         Reason = "noUsableEntries"
	RefusedUnsupportedFormat Reason = "unsupportedFormat"     // Binary rule-set (.mrs/.srs) or unreadable archive.
	RefusedFetchFailed       Reason = "fetchFailed"           // Synchronous remote rule-list fetch failed; Detail says why.
	RefusedBadSelection      Reason = "badSelection"          // A selection of an unknown kind, or of no, too many, or malformed tags.
	RefusedFormatChanged     Reason = "formatChanged"         // The URL holds another shape than the write was made for.
	RefusedNotBundle         Reason = "notBundle"             // Tags were picked of a source that holds no bundle.
	RefusedMissingTag        Reason = "missingTag"            // A picked tag isn't in the bundle; Detail names each.
	RefusedBudgetExceeded    Reason = "budgetExceeded"        // The lists together would pass the room the routing has.
	RefusedDeeplink          Reason = "deeplinkNotSupported"  // A happ:// or incy:// link, whose lists are pinned, where a profile's URL belongs.
	RefusedRuleSourceGone    Reason = "ruleSourceGone"        // A write names a rule source that isn't there.
	RefusedDuplicateURL      Reason = "duplicateUrl"          // Another rule source reads that URL; existingSourceId names it.
	RefusedProfileManaged    Reason = "profileManaged"        // A routing profile's list, which the profile adds and takes away.
	RefusedBucketRemoved     Reason = "bucketRemoved"         // A new rule on a list whose bucket its profile no longer holds.
	RefusedSourceRevision    Reason = "sourceRevisionMissing" // Deleting a source's last list deletes the source: send ?sourceRevision.
	// A pasted line that is no entry. Its detail says which line and why.
	RefusedBadEntry Reason = "badRuleEntry"

	// A press of a server in a group or source, refused after its check passed.
	RefusedOwnerIdle     Reason = "ownerIdle"     // No slot follows the group or source.
	RefusedNotMember     Reason = "notMember"     // The server isn't one the group or source would use.
	RefusedServerChanged Reason = "serverChanged" // The server got a new revision, or the core restarted, during the check.
	RefusedFailedSince   Reason = "failedSince"   // The server failed after the check began.

	// Room.
	RefusedClientsFull Reason = "clientsFull"
	RefusedSlotsFull   Reason = "slotsFull"

	// A VPN Client in the wrong state for its fix.
	RefusedNotDisabled  Reason = "clientNotDisabled"
	RefusedClientExists Reason = "clientPresent"

	// An update.
	RefusedNoReleases   Reason = "noReleases"   // A development build, which takes none.
	RefusedNothingNewer Reason = "nothingNewer" // The last check offers no release.
	RefusedOfferChanged Reason = "offerChanged" // What was confirmed isn't what is offered now.
	RefusedLifecycle    Reason = "lifecycleRunning"

	// A field.
	RefusedNoName         Reason = "nameMissing"
	RefusedNameTaken      Reason = "nameTaken" // Another slot, or another UniFi network, has the slot's name, or another rule list the list's.
	RefusedNoURL          Reason = "urlMissing"
	RefusedNoText         Reason = "textMissing"
	RefusedNoRule         Reason = "ruleMissing" // A new group whose rule can hold no server.
	RefusedNotRemote      Reason = "notRemote"
	RefusedOriginFixed    Reason = "originFixed"
	RefusedRetentionRange Reason = "retentionRange"
	RefusedKeyRefused     Reason = "keyRefused"   // UniFi refused the API key the owner sent.
	RefusedNotAnswering   Reason = "notAnswering" // UniFi didn't answer a try of the key the owner sent.
	RefusedNoServers      Reason = "noUsableServers"
	RefusedUnreadable     Reason = "unreadableText"
	// A name pattern Go can't compile. Its detail is the parse error cut to its cause.
	RefusedPattern Reason = "badPattern"
)

// CommandKind names a refusal by the kinds web/API.md defines, so the handler can map
// it to its status without reading a message.
type CommandKind string

const (
	KindValidation  CommandKind = "validation"
	KindStale       CommandKind = "staleRevision"
	KindUnsupported CommandKind = "unsupported"
	KindCapacity    CommandKind = "capacity"
	KindReferenced  CommandKind = "referenced"
	KindUnavailable CommandKind = "unavailable"
	KindNotFound    CommandKind = "notFound"
	KindConflict    CommandKind = "conflict"
	// KindPrecondition is a write that needs a precondition it didn't send, as precondition says.
	KindPrecondition CommandKind = "precondition"
)

// CommandError is the daemon's own refusal. Message is for the CLI and the log, and the page words
// Reason. Revision is what is stored now, on a stale write.
type CommandError struct {
	Kind     CommandKind
	Reason   Reason
	Message  string
	Revision uint64
	Detail   string
	// ExistingSource is the rule source that already reads a URL, on a duplicateUrl refusal.
	ExistingSource *ExistingSource
	// UsedBy is what holds the thing an inUse refusal wouldn't delete.
	UsedBy []UsageRef
}

// ExistingSource names a rule source a refusal points at.
type ExistingSource struct {
	ID   domain.RuleSourceID
	Name string
}

func refuse(kind CommandKind, reason Reason, message string) error {
	return &CommandError{Kind: kind, Reason: reason, Message: message}
}

// errorBody is every error's JSON, with revision only on a stale write, detail only on a pattern
// Go can't read and a pasted rule list's line, diagnostics only on pasted text with no usable servers,
// and usedBy only on inUse.
type errorBody struct {
	Kind             string              `json:"kind"`
	Reason           Reason              `json:"reason"`
	Message          string              `json:"message"`
	Detail           string              `json:"detail,omitempty"`
	Revision         *uint64             `json:"revision,omitempty"`
	Diagnostics      []DiagnosticDTO     `json:"diagnostics,omitempty"`
	ExistingSourceID domain.RuleSourceID `json:"existingSourceId,omitempty"`
	ExistingName     string              `json:"existingName,omitempty"`
	UsedBy           []UsageRef          `json:"usedBy,omitempty"`
}

// admission refuses what a domain constructor wouldn't admit from the page: a pattern Go can't read
// names its cause, a slot with no name or with rules it can't take says so, and anything else is a request the page never makes.
func admission(err error) *Answer {
	var parse *syntax.Error
	var refusal *CommandError
	switch {
	case errors.As(err, &refusal):
		return refusal.answer()
	case errors.As(err, &parse):
		return answerOf(http.StatusUnprocessableEntity, errorBody{Kind: string(KindValidation), Reason: RefusedPattern, Message: sentence(err), Detail: patternCause(parse)})
	case errors.Is(err, domain.ErrNoName):
		return invalid(RefusedNoName, sentence(err))
	case errors.Is(err, domain.ErrTooManyRules):
		return invalid(RefusedTooManyRules, sentence(err))
	case errors.Is(err, domain.ErrDuplicateRuleList):
		return invalid(RefusedDuplicateList, sentence(err))
	}
	return invalid(RefusedMalformed, sentence(err))
}

// entriesRefused refuses pasted entries, naming the line that isn't one.
func entriesRefused(err error) *Answer {
	var line rulelist.LineError
	switch {
	case errors.As(err, &line):
		return answerOf(http.StatusUnprocessableEntity, errorBody{Kind: string(KindValidation), Reason: RefusedBadEntry, Message: sentence(err), Detail: line.Error()})
	case errors.Is(err, rulelist.ErrTooLarge):
		return invalid(RefusedTooLarge, sentence(err))
	case errors.Is(err, rulelist.ErrTooManyEntries):
		return invalid(RefusedTooManyEntries, sentence(err))
	case errors.Is(err, rulelist.ErrBinaryFormat), errors.Is(err, rulelist.ErrAmbiguousJSON):
		return invalid(RefusedUnsupportedFormat, sentence(err))
	case errors.Is(err, rulelist.ErrDeeplinkNotSupported):
		return deeplinkRefused()
	}
	return invalid(RefusedNoEntries, sentence(err))
}

// fetchRefused maps a synchronous rule-source read failure to a validation refusal without ever
// quoting the URL, headers, or body. missing names the picked tags a bundle lacked.
func fetchRefused(code catalogue.FailureCode, missing []string) *Answer {
	return fetchRefusal(code, missing).answer()
}

func fetchRefusal(code catalogue.FailureCode, missing []string) *CommandError {
	invalid := func(reason Reason, message string) *CommandError {
		return &CommandError{Kind: KindValidation, Reason: reason, Message: message}
	}
	switch code {
	case catalogue.FailTooLarge:
		return invalid(RefusedTooLarge, "The rule list is too large.")
	case catalogue.FailTooManyEntries:
		return invalid(RefusedTooManyEntries, "The rule list has too many entries.")
	case catalogue.FailNoUsableEntries:
		return invalid(RefusedNoEntries, "No domains or IPv4 addresses were found.")
	case catalogue.FailUnknownFormat:
		return invalid(RefusedUnsupportedFormat, "That file isn't a rule list the gateway can read.")
	case catalogue.FailMalformed:
		return invalid(RefusedUnsupportedFormat, "That routing profile is written wrong.")
	case catalogue.FailFormatChanged:
		return invalid(RefusedFormatChanged, "That URL holds something else now. Inspect it again.")
	case catalogue.FailMissingTag:
		return &CommandError{Kind: KindValidation, Reason: RefusedMissingTag, Message: "Some picked tags aren't in the bundle.", Detail: strings.Join(missing, ", ")}
	case catalogue.FailBudgetExceeded:
		return invalid(RefusedBudgetExceeded, "The rule lists together would hold more than the gateway has room for.")
	case catalogue.FailDeeplinkNotSupported:
		return invalid(RefusedDeeplink, sentence(rulelist.ErrDeeplinkNotSupported))
	}
	detail := fetchFailureDetail(code)
	return &CommandError{Kind: KindValidation, Reason: RefusedFetchFailed, Message: detail + ".", Detail: detail}
}

func deeplinkRefused() *Answer {
	return invalid(RefusedDeeplink, sentence(rulelist.ErrDeeplinkNotSupported))
}

func fetchFailureDetail(code catalogue.FailureCode) string {
	if status, ok := strings.CutPrefix(string(code), "http_"); ok {
		return "HTTP " + status
	}
	switch code {
	case catalogue.FailTimeout:
		return "Request timed out"
	case catalogue.FailNetwork:
		return "Could not connect"
	case catalogue.FailAddressBlocked:
		return "Private address blocked"
	case catalogue.FailRedirectRefused:
		return "Redirect to plain HTTP refused"
	case catalogue.FailTooManyRedirects:
		return "Too many redirects"
	case catalogue.FailBadEncoding:
		return "Unsupported content encoding"
	case catalogue.FailInvalidLocation:
		return "Must start with https://"
	default:
		return "Fetch failed"
	}
}

// patternCause is Go's parse error in the fewest words that say it. A code with no shorter words
// is Go's own.
func patternCause(e *syntax.Error) string {
	switch e.Code {
	case syntax.ErrInvalidPerlOp:
		switch e.Expr {
		case "(?=", "(?!":
			return "lookahead not supported"
		}
		return "unsupported syntax"
	case syntax.ErrInvalidNamedCapture:
		if strings.HasPrefix(e.Expr, "(?<=") || strings.HasPrefix(e.Expr, "(?<!") {
			return "lookbehind not supported"
		}
	case syntax.ErrInvalidRepeatOp:
		return "invalid repeat"
	case syntax.ErrMissingRepeatArgument:
		return "nothing to repeat"
	case syntax.ErrInvalidEscape:
		return "invalid escape"
	case syntax.ErrInvalidCharRange:
		return "invalid range"
	case syntax.ErrTrailingBackslash:
		return "trailing backslash"
	case syntax.ErrNestingDepth:
		return "nested too deeply"
	}
	return string(e.Code)
}
