package daemon

import (
	"time"

	"sidegate/internal/domain"
)

// hold is a pick's time on its server: For, one of Holds, begun At. While it lasts no comparison moves
// the owner off the server; a failure still does at once. The zero hold is none, and so is one of no
// length, which a row stored before a pick had one loads as.
type hold struct {
	At  time.Time
	For time.Duration
}

func (h hold) endsAt() time.Time { return h.At.Add(h.For) }

func (h hold) holds(now time.Time) bool { return !h.At.IsZero() && now.Before(h.endsAt()) }

func (h hold) same(o hold) bool { return h.At.Equal(o.At) && h.For == o.For }

// preference is a hold that lasts on one server, as a reader gets it.
type preference struct {
	Server domain.LineageID
	hold
}

// pickAt is where an owner's pick by hand stands. nil is none.
type pickAt interface{ pickAt() }

// queuedPick is a press's move, committed with its answer, until the evaluate that makes it. Its hold is
// on the move's lineage, zero once a Clear dropped it.
type queuedPick struct {
	move domain.ServerRef
	hold hold
}

// heldPick is a pick the owner is on: the hold its server keeps while the owner serves it, until it
// ends.
type heldPick struct {
	server domain.LineageID
	hold   hold
}

func (queuedPick) pickAt() {}
func (heldPick) pickAt()   {}

// handPick is an owner's pick by hand and the owner's last word: when the Test of its last press to land
// began, or when its last Clear that cleared a hold landed. A press whose Test began before the last word
// moves nothing, so the last word stands. No press is out across a restart, so the last word lives in
// memory only.
type handPick struct {
	at   pickAt
	said time.Time
}

type pickEvent interface{ pickEvent() }

// pressed is a press whose Test began at began landing on move, to hold it For.
type pressed struct {
	move  domain.ServerRef
	began time.Time
	For   time.Duration
}

// cleared is a Clear of the hold the page showed on server, ending at endsAt.
type cleared struct {
	server domain.LineageID
	endsAt time.Time
}

// settledOn is an evaluate leaving the owner on selection.
type settledOn struct{ selection domain.Selection }

// choseAnew is this memory going to a new Exit.
type choseAnew struct{}

// restarted is the pick as state.db loads it.
type restarted struct{}

func (pressed) pickEvent()   {}
func (cleared) pickEvent()   {}
func (settledOn) pickEvent() {}
func (choseAnew) pickEvent() {}
func (restarted) pickEvent() {}

// step is what ev leaves of the pick at now. Every press holds its server for its length from now, the
// server already held too, whose old deadline it replaces, shorter or longer. A Clear that names the
// hold that lasts ends it and is the last word; one that names anything else changes nothing. An
// evaluate keeps a hold only on the server it leaves the owner on, and only while it lasts.
func (h handPick) step(now time.Time, ev pickEvent) handPick {
	switch ev := ev.(type) {
	case pressed:
		return handPick{at: queuedPick{move: ev.move, hold: hold{At: now, For: ev.For}}, said: ev.began}
	case cleared:
		if p := h.holding(now); p == nil || p.Server != ev.server || !p.endsAt().Equal(ev.endsAt) {
			return h
		}
		h.said = now
		if q, ok := h.at.(queuedPick); ok {
			h.at = queuedPick{move: q.move}
		} else {
			h.at = nil
		}
	case settledOn:
		server, serving := ev.selection.Server()
		switch at := h.at.(type) {
		case queuedPick:
			h.at = nil
			if at.hold.holds(now) && serving && server.Lineage == at.move.Lineage {
				h.at = heldPick{server: at.move.Lineage, hold: at.hold}
			}
		case heldPick:
			if !at.hold.holds(now) || !serving || server.Lineage != at.server {
				h.at = nil
			}
		}
	case choseAnew:
		return handPick{}
	case restarted:
		h.said = time.Time{}
		switch at := h.at.(type) {
		case queuedPick:
			at.hold = at.hold.loaded(now)
			h.at = at
		case heldPick:
			if at.hold = at.hold.loaded(now); at.hold.At.IsZero() {
				h.at = nil
			} else {
				h.at = at
			}
		}
	}
	return h
}

// loaded is the hold as a restart at now finds it: one begun in the future begins now, so it never lasts
// past its length from now, and one that ran out while the daemon was down is none.
func (h hold) loaded(now time.Time) hold {
	if h.At.After(now) {
		h.At = now
	}
	if !h.holds(now) {
		return hold{}
	}
	return h
}

// stale says a press whose Test began at began came before the owner's last word.
func (h handPick) stale(began time.Time) bool { return began.Before(h.said) }

// queued is the move a press asked for, until the evaluate that makes it.
func (h handPick) queued() (domain.ServerRef, bool) {
	q, ok := h.at.(queuedPick)
	return q.move, ok
}

// holding is the hold while it lasts at now, queued or held, and nil once it is over, whether or not an
// evaluate has ended it yet.
func (h handPick) holding(now time.Time) *preference {
	switch at := h.at.(type) {
	case queuedPick:
		if at.hold.holds(now) {
			return &preference{Server: at.move.Lineage, hold: at.hold}
		}
	case heldPick:
		if at.hold.holds(now) {
			return &preference{Server: at.server, hold: at.hold}
		}
	}
	return nil
}

// holds says the owner's pick holds server against routine improvement at now.
func (h handPick) holds(server domain.LineageID, now time.Time) bool {
	p := h.holding(now)
	return p != nil && p.Server == server
}

// sameStored compares what state.db holds of two picks. The last word is memory only.
func (h handPick) sameStored(o handPick) bool {
	switch a := h.at.(type) {
	case queuedPick:
		b, ok := o.at.(queuedPick)
		return ok && a.move == b.move && a.hold.same(b.hold)
	case heldPick:
		b, ok := o.at.(heldPick)
		return ok && a.server == b.server && a.hold.same(b.hold)
	}
	return o.at == nil
}
