// tmarlog backend: PocketBase (auth + SQLite) with two custom sync endpoints.
//
//	go run . serve                      # dev, http://127.0.0.1:8090
//	go run . superuser upsert EMAIL PASS
package main

import (
	"log"

	"ganigeorgiev.com/pocketbase/pocketbase"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
	"ganigeorgiev.com/pocketbase/pocketbase/plugins/migratecmd"
	"ganigeorgiev.com/pocketbase/pocketbase/tools/osutils"

	_ "tmarlog/server/migrations"
)

func main() {
	app := pocketbase.New()

	// Collections are defined in ./migrations (Go). Automigrate only while developing
	// with `go run`, so dashboard changes made locally become migration files.
	migratecmd.MustRegister(app, app.RootCmd, migratecmd.Config{
		Automigrate: osutils.IsProbablyGoRun(),
	})

	registerDayHooks(app)
	registerMailGuard(app)
	app.OnServe().BindFunc(func(se *core.ServeEvent) error {
		registerSyncRoutes(se)
		return se.Next()
	})

	if err := app.Start(); err != nil {
		log.Fatal(err)
	}
}

// registerMailGuard sends no mail while SMTP is not configured. PocketBase would otherwise hand it
// to the system's sendmail, so a local install mails real addresses (e.g. new-login alerts for
// test accounts). Where SMTP is set up (production), mail goes out as usual.
func registerMailGuard(app core.App) {
	app.OnMailerSend().BindFunc(func(e *core.MailerEvent) error {
		if !e.App.Settings().SMTP.Enabled {
			e.App.Logger().Info("Mail not sent: SMTP is not configured", "subject", e.Message.Subject, "to", e.Message.To)
			return nil
		}
		return e.Next()
	})
}
