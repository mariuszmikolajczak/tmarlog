package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"ganigeorgiev.com/pocketbase/dbx"
	"ganigeorgiev.com/pocketbase/pocketbase/apis"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
	"ganigeorgiev.com/pocketbase/pocketbase/tools/types"

	"tmarlog/server/migrations"
)

// changesPageSize caps one GET /api/sync/changes response; the client asks again while `more` is true.
const changesPageSize = 500

// Day is one synced training day as the client sees it.
type Day struct {
	Date    string          `json:"date"`
	Rev     int             `json:"rev"`
	Schema  int             `json:"schema"`
	Data    json.RawMessage `json:"data"`
	Updated string          `json:"updated"`
}

type putDayBody struct {
	BaseRev int             `json:"baseRev"`
	Schema  int             `json:"schema"`
	Data    json.RawMessage `json:"data"`
}

// The sync API is the only way clients touch day_logs (its collection rules are superuser-only),
// and every query is scoped to the authenticated user.
func registerSyncRoutes(se *core.ServeEvent) {
	g := se.Router.Group("/api/sync")
	g.Bind(apis.RequireAuth("users"))
	g.GET("/changes", handleChanges)
	g.PUT("/days/{date}", handlePutDay).Bind(apis.BodyLimit(migrations.MaxDayBytes + 16*1024))
}

func dayFromRecord(r *core.Record) Day {
	data := json.RawMessage(r.GetString("data"))
	if len(data) == 0 || string(data) == "null" {
		data = json.RawMessage("[]")
	}
	return Day{
		Date:    r.GetString("date"),
		Rev:     r.GetInt("rev"),
		Schema:  r.GetInt("schema"),
		Data:    data,
		Updated: r.GetDateTime("updated").String(),
	}
}

// GET /api/sync/changes?since=<updated>
// Days changed at or after `since` (>= so a write in the same millisecond is never skipped;
// the client ignores repeats by rev). `cursor` is the next `since`.
func handleChanges(e *core.RequestEvent) error {
	since := e.Request.URL.Query().Get("since")
	records, err := e.App.FindRecordsByFilter(
		"day_logs",
		"user_id = {:user} && updated >= {:since}",
		"updated",
		changesPageSize,
		0,
		dbx.Params{"user": e.Auth.Id, "since": since},
	)
	if err != nil {
		return e.InternalServerError("", err)
	}

	days := make([]Day, 0, len(records))
	for _, r := range records {
		days = append(days, dayFromRecord(r))
	}
	cursor := since
	if len(days) > 0 {
		cursor = days[len(days)-1].Updated
	}
	return e.JSON(http.StatusOK, map[string]any{
		"days":   days,
		"cursor": cursor,
		"more":   len(records) == changesPageSize,
	})
}

// validDate accepts only real calendar dates written as YYYY-MM-DD.
func validDate(s string) bool {
	t, err := time.Parse(time.DateOnly, s)
	return err == nil && t.Format(time.DateOnly) == s
}

var errConflict = errors.New("conflict")

// PUT /api/sync/days/{date}  body: {baseRev, schema, data}
// Optimistic concurrency: the write succeeds only if baseRev equals the stored rev
// (0 = the day does not exist yet). Otherwise 409 with the server's current version.
func handlePutDay(e *core.RequestEvent) error {
	date := e.Request.PathValue("date")
	if !validDate(date) {
		return e.BadRequestError("Invalid date, expected YYYY-MM-DD.", nil)
	}

	var body putDayBody
	if err := json.NewDecoder(e.Request.Body).Decode(&body); err != nil {
		return e.BadRequestError("Invalid JSON body.", nil)
	}
	data := bytes.TrimSpace(body.Data)
	if len(data) == 0 || data[0] != '[' || !json.Valid(data) {
		return e.BadRequestError("`data` must be a JSON array.", nil)
	}
	if len(data) > migrations.MaxDayBytes {
		return e.Error(http.StatusRequestEntityTooLarge, "Day data is too large.", nil)
	}
	if body.Schema < 1 || body.BaseRev < 0 {
		return e.BadRequestError("Invalid `schema` or `baseRev`.", nil)
	}

	var result Day
	err := e.App.RunInTransaction(func(tx core.App) error {
		rec, err := tx.FindFirstRecordByFilter(
			"day_logs",
			"user_id = {:user} && date = {:date}",
			dbx.Params{"user": e.Auth.Id, "date": date},
		)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}

		if rec == nil {
			if body.BaseRev != 0 {
				// Client expects a version the server doesn't have (e.g. restored backup).
				result = Day{Date: date, Data: json.RawMessage("[]")}
				return errConflict
			}
			col, err := tx.FindCollectionByNameOrId("day_logs")
			if err != nil {
				return err
			}
			rec = core.NewRecord(col)
			rec.Set("user_id", e.Auth.Id)
			rec.Set("date", date)
		} else if rec.GetInt("rev") != body.BaseRev {
			result = dayFromRecord(rec)
			return errConflict
		}

		rec.Set("data", types.JSONRaw(data))
		rec.Set("schema", body.Schema)
		rec.Set("rev", body.BaseRev+1)
		if err := tx.Save(rec); err != nil {
			return err
		}
		result = dayFromRecord(rec)
		return nil
	})

	switch {
	case errors.Is(err, errConflict):
		return e.JSON(http.StatusConflict, result)
	case err != nil:
		return e.InternalServerError("", err)
	}
	return e.JSON(http.StatusOK, map[string]any{"rev": result.Rev, "updated": result.Updated})
}
