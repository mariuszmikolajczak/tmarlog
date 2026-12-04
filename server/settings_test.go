package main

import (
	"strings"
	"testing"

	"ganigeorgiev.com/pocketbase/pocketbase/mails"
)

// Production settings come from a migration, so a fresh install has them without the dashboard.
func TestProductionSettings(t *testing.T) {
	app := newApp(t)
	defer app.Cleanup()

	s := app.Settings()
	if !s.RateLimits.Enabled || len(s.RateLimits.Rules) == 0 {
		t.Errorf("rate limits: enabled=%v rules=%d, want enabled with rules", s.RateLimits.Enabled, len(s.RateLimits.Rules))
	}
	if len(s.TrustedProxy.Headers) != 1 || s.TrustedProxy.Headers[0] != "X-Real-IP" {
		t.Errorf("trusted proxy headers = %v, want [X-Real-IP]", s.TrustedProxy.Headers)
	}
	if s.Backups.Cron != "0 3 * * *" || s.Backups.CronMaxKeep != 7 {
		t.Errorf("backups = %q keep %d, want daily at 03:00, keep 7", s.Backups.Cron, s.Backups.CronMaxKeep)
	}

	users, err := app.FindCollectionByNameOrId("users")
	if err != nil {
		t.Fatal(err)
	}
	if d := users.AuthToken.Duration; d != 30*24*60*60 {
		t.Errorf("login lasts %d s, want 30 days", d)
	}
}

// The reset email links to the app's reset page (the dashboard at /_/ is not public),
// with the token after "#" so it stays out of server logs.
func TestPasswordResetEmailLinksToApp(t *testing.T) {
	app := newApp(t)
	defer app.Cleanup()
	app.Settings().Meta.AppURL = "https://tmarlog.example"
	user, _ := createUser(t, app, "alice@example.com")

	if err := mails.SendRecordPasswordReset(app, user); err != nil {
		t.Fatal(err)
	}
	html := app.TestMailer.LastMessage().HTML
	if !strings.Contains(html, `href="https://tmarlog.example/reset-password.html#token=`) {
		t.Errorf("reset email has no link to the app's reset page:\n%s", html)
	}
	if strings.Contains(html, "/_/") {
		t.Errorf("reset email still links to the dashboard:\n%s", html)
	}
}
