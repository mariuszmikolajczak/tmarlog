package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"

	"ganigeorgiev.com/pocketbase/dbx"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
	"ganigeorgiev.com/pocketbase/pocketbase/tools/types"

	"tmarlog/server/migrations"
)

const (
	// maxImportBytes caps the body of one import: years of training fit easily (a day is a few KB).
	maxImportBytes = 32 << 20
	// maxImportDays caps the days of one import (over 27 years of daily training).
	maxImportDays = 10000
)

type importDay struct {
	Date   string          `json:"date"`
	Schema int             `json:"schema"`
	Data   json.RawMessage `json:"data"`
}

type importBody struct {
	// Overwrite: days that differ from the server take the backup's content. Without it they stay.
	Overwrite bool `json:"overwrite"`
	// DryRun: count only, write nothing (the app shows the counts before the import).
	DryRun bool        `json:"dryRun"`
	Days   []importDay `json:"days"`
}

// ImportResult counts the backup's days by what happened (or would happen, in a dry run).
type ImportResult struct {
	// Created: days the server did not have.
	Created int `json:"created"`
	// Overwritten: days that differed and took the backup's content (overwrite).
	Overwritten int `json:"overwritten"`
	// Skipped: days that differ and were left as they are (no overwrite).
	Skipped int `json:"skipped"`
	// Unchanged: days the server already has with the same content.
	Unchanged int `json:"unchanged"`
	// Empty: days without exercises in the backup; they never delete a training on the server.
	Empty int `json:"empty"`
}

// GET /api/sync/export: all of the user's days, oldest first (the app builds the backup file).
// Days without exercises are left out.
func handleExport(e *core.RequestEvent) error {
	records, err := e.App.FindRecordsByFilter(
		"day_logs",
		"user_id = {:user}",
		"date", 0, 0,
		dbx.Params{"user": e.Auth.Id},
	)
	if err != nil {
		return e.InternalServerError("", err)
	}
	days := []Day{}
	for _, r := range records {
		if day := dayFromRecord(r); string(day.Data) != "[]" {
			days = append(days, day)
		}
	}
	return e.JSON(http.StatusOK, map[string]any{"days": days})
}

// POST /api/sync/import  body: {overwrite, dryRun, days: [{date, schema, data}]}
// Writes a backup to the server in one transaction: an error writes nothing. A missing day is
// created; a different one is replaced only with `overwrite`; an empty one never changes the
// server. Every write gives the day a new version, so devices pull it with their next sync.
// Reply: ImportResult.
func handleImport(e *core.RequestEvent) error {
	var body importBody
	if err := json.NewDecoder(e.Request.Body).Decode(&body); err != nil {
		return e.BadRequestError("Invalid JSON body.", nil)
	}
	if len(body.Days) > maxImportDays {
		return e.BadRequestError("Too many days.", nil)
	}
	seen := make(map[string]bool, len(body.Days))
	for i := range body.Days {
		d := &body.Days[i]
		if !validDate(d.Date) || seen[d.Date] {
			return e.BadRequestError("Invalid or repeated date: "+d.Date, nil)
		}
		seen[d.Date] = true
		d.Data = bytes.TrimSpace(d.Data)
		if len(d.Data) == 0 || d.Data[0] != '[' || !json.Valid(d.Data) || d.Schema < 1 {
			return e.BadRequestError("Invalid day "+d.Date+": `data` must be a JSON array, `schema` >= 1.", nil)
		}
		if len(d.Data) > migrations.MaxDayBytes {
			return e.Error(http.StatusRequestEntityTooLarge, "Day "+d.Date+" is too large.", nil)
		}
	}

	var result ImportResult
	err := e.App.RunInTransaction(func(tx core.App) error {
		col, err := tx.FindCollectionByNameOrId("day_logs")
		if err != nil {
			return err
		}
		for _, d := range body.Days {
			if isEmptyList(d.Data) {
				result.Empty++
				continue
			}
			rec, err := tx.FindFirstRecordByFilter(
				"day_logs",
				"user_id = {:user} && date = {:date}",
				dbx.Params{"user": e.Auth.Id, "date": d.Date},
			)
			switch {
			case errors.Is(err, sql.ErrNoRows):
				result.Created++
				rec = core.NewRecord(col)
				rec.Set("user_id", e.Auth.Id)
				rec.Set("date", d.Date)
			case err != nil:
				return err
			case sameJSON(rec.GetString("data"), d.Data):
				result.Unchanged++
				continue
			case !body.Overwrite:
				result.Skipped++
				continue
			default:
				result.Overwritten++
			}
			if body.DryRun {
				continue
			}
			rec.Set("data", types.JSONRaw(d.Data))
			rec.Set("schema", d.Schema)
			if err := tx.Save(rec); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return e.InternalServerError("", err)
	}
	return e.JSON(http.StatusOK, result)
}

func isEmptyList(data []byte) bool {
	var list []any
	return json.Unmarshal(data, &list) == nil && len(list) == 0
}

// sameJSON compares two JSON documents by value (key order and spacing don't matter).
func sameJSON(a string, b []byte) bool {
	var x, y any
	if json.Unmarshal([]byte(a), &x) != nil || json.Unmarshal(b, &y) != nil {
		return false
	}
	return reflect.DeepEqual(x, y)
}
