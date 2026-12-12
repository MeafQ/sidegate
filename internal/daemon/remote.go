package daemon

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"sidegate/internal/domain"
	"sidegate/internal/noise"
	"sidegate/internal/relay"
	"sidegate/internal/remote"
)

// RemoteConfig is remote access as the owner set it, kept in the settings row beside Settings. GatewayID
// is made once and kept through a disable, so the browsers paired with this gateway still know it.
type RemoteConfig struct {
	Enabled   bool   `json:"enabled"`
	RelayURL  string `json:"relayUrl"`
	GatewayID string `json:"gatewayId"`
}

// storedSettings is the settings row: Settings, which api/settings answers, and RemoteConfig, which it doesn't.
type storedSettings struct {
	Settings
	Remote RemoteConfig `json:"remote"`
}

// The remote secrets. The noise key is made once and kept through a disable; the tags are derived from the
// relay secret, which state.db never holds.
const (
	noiseKeyRef domain.SecretRef = "remote/noise-key"
	gwTagRef    domain.SecretRef = "remote/gw-tag"
	clTagRef    domain.SecretRef = "remote/cl-tag"
)

// seenEvery is how stale a device's seen_at gets before a session touches it again.
const seenEvery = 24 * time.Hour

// remoteDevice is one paired browser, a row of remote_devices.
type remoteDevice struct {
	ID           string
	Pubkey       [32]byte
	Name         string
	PairedBy     string // The device that paired it, or "" for the gateway's own page.
	PairedAt     time.Time
	SeenAt       time.Time
	AllowSecrets bool
}

func readDevices(ctx context.Context, db querier) (map[string]remoteDevice, error) {
	out := map[string]remoteDevice{}
	err := scanAll(ctx, db, `SELECT id, pubkey, name, paired_by, paired_at, seen_at, allow_secrets FROM remote_devices`, func(r *sql.Rows) error {
		var d remoteDevice
		var pub []byte
		var pairedBy sql.NullString
		var pairedAt, seenAt int64
		if err := r.Scan(&d.ID, &pub, &d.Name, &pairedBy, &pairedAt, &seenAt, &d.AllowSecrets); err != nil {
			return err
		}
		if len(pub) != len(d.Pubkey) {
			return fmt.Errorf("remote device %s: a key of %d bytes", d.ID, len(pub))
		}
		copy(d.Pubkey[:], pub)
		d.PairedBy, d.PairedAt, d.SeenAt = pairedBy.String, time.UnixMilli(pairedAt).UTC(), time.UnixMilli(seenAt).UTC()
		out[d.ID] = d
		return nil
	})
	return out, err
}

// descendants is id and every device it paired, and every one they paired, parents first.
func descendants(devices map[string]remoteDevice, id string) []string {
	out := []string{id}
	for i := 0; i < len(out); i++ {
		for _, d := range slices.SortedFunc(maps.Values(devices), func(a, b remoteDevice) int { return strings.Compare(a.ID, b.ID) }) {
			if d.PairedBy == out[i] && !slices.Contains(out, d.ID) {
				out = append(out, d.ID)
			}
		}
	}
	return out
}

func randomHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// remoteSnapshot is remote access as the last commit left it, which the HTTP handlers and the engine read.
type remoteSnapshot struct {
	config  RemoteConfig
	devices map[string]remoteDevice
	byKey   map[[32]byte]string
	key     *ecdh.PrivateKey // Nil until remote access is first turned on.
	gwTag   string
	clTag   string
}

func (s *remoteSnapshot) noisePub() string {
	if s.key == nil {
		return ""
	}
	return base64.RawURLEncoding.EncodeToString(s.key.PublicKey().Bytes())
}

func snapshotOf(cfg RemoteConfig, devices map[string]remoteDevice, secrets map[domain.SecretRef]domain.Secret) *remoteSnapshot {
	s := &remoteSnapshot{config: cfg, devices: maps.Clone(devices), byKey: map[[32]byte]string{}, gwTag: secrets[gwTagRef].Reveal(), clTag: secrets[clTagRef].Reveal()}
	for id, d := range devices {
		s.byKey[d.Pubkey] = id
	}
	if raw, err := base64.StdEncoding.DecodeString(secrets[noiseKeyRef].Reveal()); err == nil && len(raw) == noise.KeySize {
		s.key, _ = ecdh.X25519().NewPrivateKey(raw)
	}
	return s
}

// publishRemote makes the committed remote state the one the handlers read and the engine runs on.
func (c *controller) publishRemote() {
	s := snapshotOf(c.state.remote, c.state.devices, c.state.secrets)
	c.app.remoteState.Store(s)
	c.app.remote.Configure(remote.Config{Enabled: s.config.Enabled, RelayURL: s.config.RelayURL, GatewayID: s.config.GatewayID, GatewayTag: s.gwTag, Key: s.key})
}

// PutRemote turns remote access on or off, on a relay, with the tags a relay secret derives. Only the
// tags are stored: the secret goes once they are made. Turning it on needs a relay URL, and a relay secret
// unless tags are stored already. The gateway's id and noise key are made the first time and kept.
type PutRemote struct {
	Request     domain.RequestID
	Enabled     bool
	RelayURL    string
	RelaySecret domain.Secret
}

// PairDevice stores a browser whose pairing token was proven and used up. The engine sends it, never
// the page.
type PairDevice struct {
	ID           string
	Pubkey       [32]byte
	Name         string
	PairedBy     string
	AllowSecrets bool
}

// TouchDevice says a paired device confirmed a session now.
type TouchDevice struct{ ID string }

// EditDevice renames a paired device, or lets it read secrets or stops it.
type EditDevice struct {
	Request      domain.RequestID
	ID           string
	Name         *string
	AllowSecrets *bool
}

// DeleteDevice unpairs a device and every device it paired, and ends their sessions at once.
type DeleteDevice struct {
	Request domain.RequestID
	ID      string
}

func (cmd PutRemote) request() domain.RequestID    { return cmd.Request }
func (cmd PairDevice) request() domain.RequestID   { return "" }
func (cmd TouchDevice) request() domain.RequestID  { return "" }
func (cmd EditDevice) request() domain.RequestID   { return cmd.Request }
func (cmd DeleteDevice) request() domain.RequestID { return cmd.Request }

func (cmd PutRemote) digest() string {
	return fmt.Sprintf("remote %t %q %t", cmd.Enabled, cmd.RelayURL, cmd.RelaySecret.Reveal() != "")
}
func (cmd PairDevice) digest() string  { return "pair " + cmd.ID }
func (cmd TouchDevice) digest() string { return "touch " + cmd.ID }
func (cmd EditDevice) digest() string {
	name, allow := "-", "-"
	if cmd.Name != nil {
		name = fmt.Sprintf("%q", *cmd.Name)
	}
	if cmd.AllowSecrets != nil {
		allow = fmt.Sprint(*cmd.AllowSecrets)
	}
	return fmt.Sprintf("device %s name=%s allowSecrets=%s", cmd.ID, name, allow)
}
func (cmd DeleteDevice) digest() string { return "unpair " + cmd.ID }

func (cmd PutRemote) perform(c *controller, s *stage) error {
	cfg := c.state.remote
	secrets := map[domain.SecretRef]domain.Secret{}
	if cfg.GatewayID == "" {
		cfg.GatewayID = randomHex(16)
	}
	if _, made := c.state.secrets[noiseKeyRef]; !made {
		key, err := noise.GenerateKey()
		if err != nil {
			return err
		}
		secrets[noiseKeyRef] = domain.NewSecret(base64.StdEncoding.EncodeToString(key.Bytes()))
	}
	cfg.Enabled = cmd.Enabled
	if cmd.RelayURL != "" {
		cfg.RelayURL = cmd.RelayURL
	}
	rekeyed := false
	if secret := cmd.RelaySecret.Reveal(); secret != "" {
		if len(secret) < relay.MinSecret {
			return refuse(KindValidation, RefusedRelaySecret, fmt.Sprintf("A relay secret is at least %d characters.", relay.MinSecret))
		}
		gw, cl := relay.GatewayTag([]byte(secret), cfg.GatewayID), relay.ClientTag([]byte(secret), cfg.GatewayID)
		rekeyed = c.state.secrets[gwTagRef].Reveal() != gw || c.state.secrets[clTagRef].Reveal() != cl
		_, had := c.state.secrets[gwTagRef]
		s.tx.OwesErase = rekeyed && had
		secrets[gwTagRef], secrets[clTagRef] = domain.NewSecret(gw), domain.NewSecret(cl)
	}
	if cfg.Enabled {
		switch _, tagged := c.state.secrets[gwTagRef]; {
		case cfg.RelayURL == "":
			return refuse(KindValidation, RefusedRelayURL, "Remote access needs a relay URL.")
		case !tagged && len(secrets[gwTagRef].Reveal()) == 0:
			return refuse(KindValidation, RefusedRelaySecret, "Remote access needs the relay's secret the first time.")
		}
	}
	s.tx.Settings = &storedSettings{Settings: c.state.settings, Remote: cfg}
	s.tx.Secrets = secrets
	s.then(func() {
		c.state.remote = cfg
		maps.Copy(c.state.secrets, secrets)
		if !cfg.Enabled || rekeyed {
			c.app.pairings.Clear() // A link carries the client tag, and pairs only while remote access is on.
		}
		c.publishRemote()
		c.change("remote", "", "")
	})
	return nil
}

func (cmd PutRemote) answer(c *controller, s *stage) (int, any) {
	secrets := maps.Clone(c.state.secrets)
	maps.Copy(secrets, s.tx.Secrets)
	return http.StatusOK, remoteViewOf(snapshotOf(s.tx.Settings.Remote, c.state.devices, secrets), c.app.remote.Status(), "")
}

func (cmd PairDevice) perform(c *controller, s *stage) error {
	switch {
	case !c.state.remote.Enabled:
		return refuse(KindUnavailable, RefusedRemoteOff, "Remote access is off.")
	case cmd.PairedBy != "" && !hasDevice(c.state.devices, cmd.PairedBy):
		return refuse(KindNotFound, RefusedDeviceGone, "The device that made the pairing link is no longer paired.")
	case cmd.PairedBy != "" && cmd.AllowSecrets && !c.state.devices[cmd.PairedBy].AllowSecrets:
		return refuse(KindConflict, RefusedSecretDenied, "The device that made the pairing link is no longer allowed secrets.")
	case hasDevice(c.state.devices, cmd.ID):
		return errors.New("remote: a device id taken twice")
	}
	for _, d := range c.state.devices {
		if d.Pubkey == cmd.Pubkey {
			return refuse(KindConflict, RefusedDeviceGone, "That browser is paired already.")
		}
	}
	d := remoteDevice{ID: cmd.ID, Pubkey: cmd.Pubkey, Name: deviceName(cmd.Name), PairedBy: cmd.PairedBy, PairedAt: s.now.UTC(), SeenAt: s.now.UTC(), AllowSecrets: cmd.AllowSecrets}
	c.stageDevice(s, d)
	return nil
}

func (cmd TouchDevice) perform(c *controller, s *stage) error {
	d, ok := c.state.devices[cmd.ID]
	if !ok {
		return refuse(KindNotFound, RefusedDeviceGone, "That device is no longer paired.")
	}
	d.SeenAt = s.now.UTC()
	c.stageDevice(s, d)
	return nil
}

func (cmd EditDevice) perform(c *controller, s *stage) error {
	d, ok := c.state.devices[cmd.ID]
	if !ok {
		return refuse(KindNotFound, RefusedDeviceGone, "That device is no longer paired.")
	}
	if cmd.Name != nil {
		name := strings.TrimSpace(*cmd.Name)
		switch {
		case name == "":
			return refuse(KindValidation, RefusedNoName, "A device needs a name.")
		case utf8.RuneCountInString(name) > domain.MaxNameLength:
			return refuse(KindValidation, RefusedNameTooLong, fmt.Sprintf("A device's name is at most %d characters.", domain.MaxNameLength))
		case strings.ContainsFunc(name, unicode.IsControl):
			return refuse(KindValidation, RefusedMalformed, "A device's name is one line.")
		}
		d.Name = name
	}
	if cmd.AllowSecrets != nil {
		d.AllowSecrets = *cmd.AllowSecrets
	}
	c.stageDevice(s, d)
	if !d.AllowSecrets {
		s.then(func() { c.app.pairings.RevokeSecrets(d.ID) }) // Its open links pair no device allowed secrets.
	}
	return nil
}

func (cmd DeleteDevice) perform(c *controller, s *stage) error {
	if !hasDevice(c.state.devices, cmd.ID) {
		return refuse(KindNotFound, RefusedDeviceGone, "That device is no longer paired.")
	}
	gone := descendants(c.state.devices, cmd.ID)
	s.tx.DeletedDevices = gone
	s.then(func() {
		for _, id := range gone {
			delete(c.state.devices, id)
		}
		c.app.pairings.Revoke(gone...)
		c.publishRemote()
		c.app.remote.Kick(gone...)
		c.change("remote", "", "")
	})
	return nil
}

func (cmd PairDevice) answer(c *controller, s *stage) (int, any)  { return c.deviceAnswer(s, cmd.ID) }
func (cmd TouchDevice) answer(c *controller, s *stage) (int, any) { return c.deviceAnswer(s, cmd.ID) }
func (cmd EditDevice) answer(c *controller, s *stage) (int, any)  { return c.deviceAnswer(s, cmd.ID) }
func (cmd DeleteDevice) answer(c *controller, _ *stage) (int, any) {
	return http.StatusOK, struct {
		Deleted []string `json:"deleted"`
	}{descendants(c.state.devices, cmd.ID)}
}

// stageDevice stages one device's row, and makes it current once committed.
func (c *controller) stageDevice(s *stage, d remoteDevice) {
	s.tx.Devices = []remoteDevice{d}
	s.then(func() {
		c.state.devices[d.ID] = d
		c.publishRemote()
		c.change("remote", "", "")
	})
}

func (c *controller) deviceAnswer(s *stage, id string) (int, any) {
	d := c.state.devices[id]
	for _, staged := range s.tx.Devices {
		if staged.ID == id {
			d = staged
		}
	}
	return http.StatusOK, deviceViewOf(d, c.app.remote.Status())
}

func hasDevice(devices map[string]remoteDevice, id string) bool {
	_, ok := devices[id]
	return ok
}

// deviceName is what a pairing browser calls itself, made one line of a name's length, or "Browser".
func deviceName(name string) string {
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, strings.TrimSpace(name))
	if runes := []rune(name); len(runes) > domain.MaxNameLength {
		name = strings.TrimSpace(string(runes[:domain.MaxNameLength]))
	}
	if name == "" {
		return "Browser"
	}
	return name
}

// RemoteView is api/remote's answer. It never carries the tags or the noise key.
type RemoteView struct {
	Enabled      bool               `json:"enabled"`
	GatewayID    string             `json:"gatewayId"`
	RelayURL     string             `json:"relayUrl"`
	NoisePubkey  string             `json:"noisePubkey"`
	HasRelayAuth bool               `json:"hasRelayAuth"`
	Connected    bool               `json:"connected"`
	Via          string             `json:"via"`
	RelayError   string             `json:"relayError"`
	ThisDeviceID string             `json:"thisDeviceId"`
	Devices      []RemoteDeviceView `json:"devices"`
}

// RemoteDeviceView is one paired device. PairedBy is null for one the gateway's own page paired.
type RemoteDeviceView struct {
	ID           string    `json:"id"`
	Name         string    `json:"name"`
	PairedBy     *string   `json:"pairedBy"`
	PairedAt     time.Time `json:"pairedAt"`
	SeenAt       time.Time `json:"seenAt"`
	AllowSecrets bool      `json:"allowSecrets"`
	Online       bool      `json:"online"`
}

func deviceViewOf(d remoteDevice, status remote.Status) RemoteDeviceView {
	v := RemoteDeviceView{ID: d.ID, Name: d.Name, PairedAt: d.PairedAt, SeenAt: d.SeenAt, AllowSecrets: d.AllowSecrets, Online: slices.Contains(status.Online, d.ID)}
	if d.PairedBy != "" {
		by := d.PairedBy
		v.PairedBy = &by
	}
	return v
}

// remoteViewOf is s as the caller this names reads it, oldest pairing first.
func remoteViewOf(s *remoteSnapshot, status remote.Status, this string) RemoteView {
	v := RemoteView{Enabled: s.config.Enabled, GatewayID: s.config.GatewayID, RelayURL: s.config.RelayURL, NoisePubkey: s.noisePub(),
		HasRelayAuth: s.gwTag != "" && s.clTag != "", Connected: status.Connected, Via: status.Via, RelayError: status.Error, ThisDeviceID: this, Devices: []RemoteDeviceView{}}
	for _, d := range s.devices {
		v.Devices = append(v.Devices, deviceViewOf(d, status))
	}
	slices.SortFunc(v.Devices, func(a, b RemoteDeviceView) int {
		if c := a.PairedAt.Compare(b.PairedAt); c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	})
	return v
}
