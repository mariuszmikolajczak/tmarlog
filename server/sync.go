package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"time"

	"ganigeorgiev.com/pocketbase/dbx"
	"ganigeorgiev.com/pocketbase/pocketbase/apis"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
	"ganigeorgiev.com/pocketbase/pocketbase/tools/security"
	"ganigeorgiev.com/pocketbase/pocketbase/tools/types"

	"tmarlog/server/migrations"
)

const (
	// maxPullDays caps the date range of one POST /api/sync/pull (the app asks for ~10 weeks).
	maxPullDays = 366
	// maxPullVersions caps the `versions` map of one pull.
	maxPullVersions = 1000
	versionLength   = 15
)

// Day is one synced training day as the client sees it.
type Day struct {
	Date    string          `json:"date"`
	Version string          `json:"version"`
	Schema  int             `json:"schema"`
	Data    json.RawMessage `json:"data"`
	Updated string          `json:"updated"`
}

type putDayBody struct {
	BaseVersion string          `json:"baseVersion"`
	Schema      int             `json:"schema"`
	Data        json.RawMessage `json:"data"`
}

type pullBody struct {
	From     string            `json:"from"`
	To       string            `json:"to"`
	Versions map[string]string `json:"versions"`
}

// registerDayHooks gives a day a new version on every write: the sync API, the dashboard and any
// future code alike, so a client never keeps a version whose content has changed.
func registerDayHooks(app core.App) {
	newVersion := func(e *core.RecordEvent) error {
		e.Record.Set("version", security.RandomString(versionLength))
		return e.Next()
	}
	app.OnRecordCreate("day_logs").BindFunc(newVersion)
	app.OnRecordUpdate("day_logs").BindFunc(newVersion)
}

// The sync API is the only way clients touch day_logs (its collection rules are superuser-only),
// and every query is scoped to the authenticated user.
func registerSyncRoutes(se *core.ServeEvent) {
	g := se.Router.Group("/api/sync")
	g.Bind(apis.RequireAuth("users"))
	g.POST("/pull", handlePull).Bind(apis.BodyLimit(64 * 1024))
	g.PUT("/days/{date}", handlePutDay).Bind(apis.BodyLimit(migrations.MaxDayBytes + 16*1024))
	g.GET("/export", handleExport)
	g.POST("/import", handleImport).Bind(apis.BodyLimit(maxImportBytes))
}

func dayFromRecord(r *core.Record) Day {
	data := json.RawMessage(r.GetString("data"))
	if len(data) == 0 || string(data) == "null" {
		data = json.RawMessage("[]")
	}
	return Day{
		Date:    r.GetString("date"),
		Version: r.GetString("version"),
		Schema:  r.GetInt("schema"),
		Data:    data,
		Updated: r.GetDateTime("updated").String(),
	}
}

// validDate accepts only real calendar dates written as YYYY-MM-DD.
func validDate(s string) bool {
	t, err := time.Parse(time.DateOnly, s)
	return err == nil && t.Format(time.DateOnly) == s
}

// weekOf returns the Monday and Sunday of the week that contains `date` (a valid YYYY-MM-DD).
func weekOf(date string) (string, string) {
	t, _ := time.Parse(time.DateOnly, date)
	monday := t.AddDate(0, 0, -((int(t.Weekday()) + 6) % 7))
	return monday.Format(time.DateOnly), monday.AddDate(0, 0, 6).Format(time.DateOnly)
}

// POST /api/sync/pull  body: {from, to, versions: {date: version}}
// The days of [from, to] plus the last week with training before `from` (the app's "last time"
// hints and "copy previous week" need it, however long ago it was). `versions` holds what the
// app has; the reply carries only what differs:
//   - days: days the app lacks or holds in another version,
//   - missing: dates the app has a version for but the server has no day (e.g. after a backup
//     restore); the app uploads them again,
//   - previousWeek: Monday of that earlier week, or null when there is none.
func handlePull(e *core.RequestEvent) error {
	var body pullBody
	if err := json.NewDecoder(e.Request.Body).Decode(&body); err != nil {
		return e.BadRequestError("Invalid JSON body.", nil)
	}
	if !validDate(body.From) || !validDate(body.To) || body.From > body.To {
		return e.BadRequestError("Invalid `from` or `to`, expected YYYY-MM-DD with from <= to.", nil)
	}
	from, _ := time.Parse(time.DateOnly, body.From)
	to, _ := time.Parse(time.DateOnly, body.To)
	if to.Sub(from) >= maxPullDays*24*time.Hour {
		return e.BadRequestError("Date range is too long.", nil)
	}
	if len(body.Versions) > maxPullVersions {
		return e.BadRequestError("Too many `versions`.", nil)
	}
	for date := range body.Versions {
		if !validDate(date) {
			return e.BadRequestError("Invalid date in `versions`, expected YYYY-MM-DD.", nil)
		}
	}

	user := e.Auth.Id
	inScope := func(d string) bool { return d >= body.From && d <= body.To }

	records, err := e.App.FindRecordsByFilter(
		"day_logs",
		"user_id = {:user} && date >= {:from} && date <= {:to}",
		"date", 0, 0,
		dbx.Params{"user": user, "from": body.From, "to": body.To},
	)
	if err != nil {
		return e.InternalServerError("", err)
	}

	// Last day with training before the range ('[]' = an emptied day, not a training).
	var previousWeek *string
	var lastDate string
	err = e.App.DB().
		Select("date").
		From("day_logs").
		Where(dbx.NewExp(
			"user_id = {:user} AND date < {:from} AND json_valid(data) AND json_array_length(data) > 0",
			dbx.Params{"user": user, "from": body.From},
		)).
		OrderBy("date DESC").
		Limit(1).
		Row(&lastDate)
	switch {
	case errors.Is(err, sql.ErrNoRows):
	case err != nil:
		return e.InternalServerError("", err)
	default:
		monday, sunday := weekOf(lastDate)
		previousWeek = &monday
		week, err := e.App.FindRecordsByFilter(
			"day_logs",
			"user_id = {:user} && date >= {:monday} && date <= {:sunday} && date < {:from}",
			"date", 0, 0,
			dbx.Params{"user": user, "monday": monday, "sunday": sunday, "from": body.From},
		)
		if err != nil {
			return e.InternalServerError("", err)
		}
		records = append(week, records...)
		inRange := inScope
		inScope = func(d string) bool { return inRange(d) || (d >= monday && d <= sunday && d < body.From) }
	}

	days := []Day{}
	onServer := make(map[string]bool, len(records))
	for _, r := range records {
		day := dayFromRecord(r)
		onServer[day.Date] = true
		if have, ok := body.Versions[day.Date]; !ok || have != day.Version {
			days = append(days, day)
		}
	}
	missing := []string{}
	for date, version := range body.Versions {
		if version != "" && inScope(date) && !onServer[date] {
			missing = append(missing, date)
		}
	}
	sort.Strings(missing)

	return e.JSON(http.StatusOK, map[string]any{
		"days":         days,
		"missing":      missing,
		"previousWeek": previousWeek,
	})
}

var errConflict = errors.New("conflict")

// PUT /api/sync/days/{date}  body: {baseVersion, schema, data}
// Optimistic concurrency: the write succeeds only if baseVersion is the day's current version
// ("" = the day does not exist yet). Otherwise 409 with the server's day (version "" when it
// has none). Every write gives the day a new version (registerDayHooks).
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
	if body.Schema < 1 {
		return e.BadRequestError("Invalid `schema`.", nil)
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
			if body.BaseVersion != "" {
				// Client edited a version the server doesn't have (e.g. restored backup).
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
		} else if body.BaseVersion == "" || rec.GetString("version") != body.BaseVersion {
			result = dayFromRecord(rec)
			return errConflict
		}

		rec.Set("data", types.JSONRaw(data))
		rec.Set("schema", body.Schema)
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
	return e.JSON(http.StatusOK, map[string]any{"version": result.Version, "updated": result.Updated})
}
