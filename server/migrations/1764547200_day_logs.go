package migrations

import (
	"ganigeorgiev.com/pocketbase/pocketbase/core"
	m "ganigeorgiev.com/pocketbase/pocketbase/migrations"
	"ganigeorgiev.com/pocketbase/pocketbase/tools/types"
)

// MaxDayBytes is the max size of one day's `data` JSON (exercises of a single day).
const MaxDayBytes = 256 * 1024

// day_logs: one record per user per calendar day; the day's exercises are a JSON document.
// All collection API rules stay nil (superuser only): clients go through /api/sync/*.
func init() {
	m.Register(func(app core.App) error {
		users, err := app.FindCollectionByNameOrId("users")
		if err != nil {
			return err
		}

		// Accounts are created by the admin for now; login with email + password.
		users.CreateRule = nil
		users.PasswordAuth.Enabled = true
		if err := app.Save(users); err != nil {
			return err
		}

		c := core.NewBaseCollection("day_logs")
		c.Fields.Add(
			&core.RelationField{
				Name:          "user_id",
				CollectionId:  users.Id,
				CascadeDelete: true,
				MaxSelect:     1,
				Required:      true,
			},
			// Calendar date without time zone, e.g. "2026-11-23". Stored as text on purpose:
			// PocketBase's date field is a UTC timestamp and could shift the day.
			&core.TextField{
				Name:     "date",
				Pattern:  `^\d{4}-\d{2}-\d{2}$`,
				Min:      10,
				Max:      10,
				Required: true,
			},
			&core.JSONField{Name: "data", MaxSize: MaxDayBytes},
			&core.NumberField{Name: "schema", OnlyInt: true},
			// Random id of the day's current content, new on every write (see server/sync.go).
			// Clients send it back to prove which version they edited, and compare it to find
			// changed days. Random, not a counter: after a backup restore no id comes back with
			// different content.
			&core.TextField{Name: "version", Max: 32},
			&core.AutodateField{Name: "created", OnCreate: true},
			&core.AutodateField{Name: "updated", OnCreate: true, OnUpdate: true},
		)
		c.AddIndex("idx_day_logs_user_date", true, "user_id, date", "")

		return app.Save(c)
	}, func(app core.App) error {
		c, err := app.FindCollectionByNameOrId("day_logs")
		if err != nil {
			return err
		}
		if err := app.Delete(c); err != nil {
			return err
		}
		// Restore PocketBase's default public sign-up.
		users, err := app.FindCollectionByNameOrId("users")
		if err != nil {
			return err
		}
		users.CreateRule = types.Pointer("")
		return app.Save(users)
	})
}
