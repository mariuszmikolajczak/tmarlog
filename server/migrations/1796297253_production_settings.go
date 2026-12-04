package migrations

import (
	"strings"

	"ganigeorgiev.com/pocketbase/pocketbase/core"
	m "ganigeorgiev.com/pocketbase/pocketbase/migrations"
)

// Link in the password reset email. The token goes after "#", so it never reaches server or
// proxy logs; public/reset-password.html reads it and sets the new password through the API.
// (PocketBase's default link points to the dashboard at /_/, which nginx does not expose.)
const resetPasswordPath = "/reset-password.html#token="

// authTokenDuration: how long a login lasts, in seconds (30 days).
const authTokenDuration = 30 * 24 * 60 * 60

const resetPasswordBody = `<p>Cześć,</p>
<p>Kliknij przycisk poniżej, aby ustawić nowe hasło do ` + core.EmailPlaceholderAppName + `.</p>
<p>
  <a class="btn" href="` + core.EmailPlaceholderAppURL + resetPasswordPath + core.EmailPlaceholderToken + `" target="_blank" rel="noopener">Ustaw nowe hasło</a>
</p>
<p><i>Link działa 30 minut. Jeśli to nie Ty prosisz o zmianę hasła, zignoruj tę wiadomość.</i></p>`

// Settings that are the same in every environment. Environment-specific ones (application URL,
// SMTP, sender address) are set in the dashboard: see server/deploy/README.md.
func init() {
	m.Register(func(app core.App) error {
		s := app.Settings()
		s.Meta.AppName = "tmarlog"

		// Rate limits per client IP (PocketBase's suggested rules, which are off by default).
		s.RateLimits.Enabled = true
		s.RateLimits.Rules = []core.RateLimitRule{
			{Label: "*:auth", MaxRequests: 2, Duration: 3},
			{Label: "*:create", MaxRequests: 20, Duration: 5},
			{Label: "/api/batch", MaxRequests: 3, Duration: 1},
			{Label: "/api/", MaxRequests: 300, Duration: 10},
		}
		// The client IP comes from nginx's X-Real-IP header (see server/deploy/nginx-tmarlog-api.conf).
		// Safe because PocketBase listens on 127.0.0.1 only, so every request passes nginx.
		s.TrustedProxy.Headers = []string{"X-Real-IP"}

		// Daily backup at 03:00 server time into pb_data/backups; the off-site copy is a
		// separate timer (server/deploy/tmarlog-backup-offsite.*).
		s.Backups.Cron = "0 3 * * *"
		s.Backups.CronMaxKeep = 7

		if err := app.Save(s); err != nil {
			return err
		}

		users, err := app.FindCollectionByNameOrId("users")
		if err != nil {
			return err
		}
		users.ResetPasswordTemplate.Subject = "Nowe hasło do " + core.EmailPlaceholderAppName
		users.ResetPasswordTemplate.Body = resetPasswordBody
		// Login lasts 30 days, renewed whenever the app starts online, so a phone used offline
		// at the gym for a few weeks stays logged in.
		users.AuthToken.Duration = authTokenDuration
		return app.Save(users)
	}, func(app core.App) error {
		s := app.Settings()
		s.RateLimits.Enabled = false
		s.TrustedProxy.Headers = nil
		s.Backups.Cron = ""
		if err := app.Save(s); err != nil {
			return err
		}

		users, err := app.FindCollectionByNameOrId("users")
		if err != nil {
			return err
		}
		// Back to a link into the dashboard, like PocketBase's default template.
		users.ResetPasswordTemplate.Subject = "Reset your " + core.EmailPlaceholderAppName + " password"
		users.ResetPasswordTemplate.Body = strings.Replace(
			resetPasswordBody, resetPasswordPath, "/_/#/auth/confirm-password-reset/", 1)
		users.AuthToken.Duration = 432000 // PocketBase's default, 5 days
		return app.Save(users)
	})
}
