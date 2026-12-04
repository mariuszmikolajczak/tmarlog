package main

import (
	"testing"

	"ganigeorgiev.com/pocketbase/pocketbase/mails"
)

// Without SMTP no mail leaves the server (no fallback to the system's sendmail); with SMTP it does.
func TestNoMailWithoutSMTP(t *testing.T) {
	for _, smtp := range []bool{false, true} {
		app := newApp(t)
		registerMailGuard(app)
		app.Settings().SMTP.Enabled = smtp
		user, _ := createUser(t, app, "alice@example.com")

		if err := mails.SendRecordAuthAlert(app, user, "Firefox"); err != nil {
			t.Fatal(err)
		}
		want := 0
		if smtp {
			want = 1
		}
		if got := app.TestMailer.TotalSend(); got != want {
			t.Errorf("SMTP enabled=%v: %d mails sent, want %d", smtp, got, want)
		}
		app.Cleanup()
	}
}
