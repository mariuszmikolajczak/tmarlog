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
	app.OnServe().BindFunc(func(se *core.ServeEvent) error {
		registerSyncRoutes(se)
		return se.Next()
	})

	if err := app.Start(); err != nil {
		log.Fatal(err)
	}
}
