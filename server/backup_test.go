package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"ganigeorgiev.com/pocketbase/pocketbase/apis"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
)

const benchDay = `[{"id":"b1","name":"Bench","groups":[]}]`

// call sends one request to the sync routes and returns the status and body.
func call(t *testing.T, app core.App, token, method, path, body string) (int, []byte) {
	t.Helper()
	router, err := apis.NewRouter(app)
	if err != nil {
		t.Fatal(err)
	}
	registerSyncRoutes(&core.ServeEvent{App: app, Router: router})
	mux, err := router.BuildMux()
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", token)
	}
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec.Code, rec.Body.Bytes()
}

func importDays(t *testing.T, app core.App, token string, overwrite, dryRun bool, days string) ImportResult {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"overwrite": overwrite, "dryRun": dryRun, "days": json.RawMessage(days)})
	code, out := call(t, app, token, http.MethodPost, "/api/sync/import", string(body))
	if code != http.StatusOK {
		t.Fatalf("import: %d %s", code, out)
	}
	var r ImportResult
	if err := json.Unmarshal(out, &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// dayOf returns a user's day on the server: its data and version ("" data when there is none).
func dayOf(t *testing.T, app core.App, userId, date string) (string, string) {
	t.Helper()
	for _, r := range findDays(t, app, date) {
		if r.GetString("user_id") == userId {
			return dayFromRecord(r).Data.String(), r.GetString("version")
		}
	}
	return "", ""
}

func compact(s string) string {
	var v any
	_ = json.Unmarshal([]byte(s), &v)
	out, _ := json.Marshal(v)
	return string(out)
}

// A backup with: the same squat day (keys in another order), a different 11-24, a new 11-25
// (Bob has that date) and an empty 11-26, which the server has as a training.
const backup = `[
	{"date":"2026-11-23","schema":2,"data":[{"name":"Squat","id":"sq1","groups":[{"reps":"5","sets":"1","weight":"130","kind":"work","id":"g1"}]}]},
	{"date":"2026-11-24","schema":2,"data":[{"id":"x","name":"From backup","groups":[]}]},
	{"date":"2026-11-25","schema":2,"data":[{"id":"y","name":"New","groups":[]}]},
	{"date":"2026-11-26","schema":2,"data":[]}
]`

func importFixture(t *testing.T) (core.App, *core.Record, string, *core.Record, func()) {
	app := newApp(t)
	alice, token := createUser(t, app, "alice@example.com")
	bob, _ := createUser(t, app, "bob@example.com")
	saveDay(t, app, alice.Id, "2026-11-23", squatDay)
	saveDay(t, app, alice.Id, "2026-11-24", benchDay)
	saveDay(t, app, alice.Id, "2026-11-26", benchDay)
	saveDay(t, app, bob.Id, "2026-11-25", `[{"id":"bob","name":"BobDay","groups":[]}]`)
	return app, alice, token, bob, app.Cleanup
}

// Without overwrite an existing day never changes: only missing days are created.
func TestImportKeepsServerDays(t *testing.T) {
	app, alice, token, bob, done := importFixture(t)
	defer done()
	_, v24 := dayOf(t, app, alice.Id, "2026-11-24")
	_, v26 := dayOf(t, app, alice.Id, "2026-11-26")

	got := importDays(t, app, token, false, false, backup)
	if want := (ImportResult{Created: 1, Skipped: 1, Unchanged: 1, Empty: 1}); got != want {
		t.Fatalf("result = %+v, want %+v", got, want)
	}
	if data, v := dayOf(t, app, alice.Id, "2026-11-24"); compact(data) != compact(benchDay) || v != v24 {
		t.Errorf("differing day changed: %s (version %s → %s)", data, v24, v)
	}
	if data, v := dayOf(t, app, alice.Id, "2026-11-26"); compact(data) != compact(benchDay) || v != v26 {
		t.Errorf("empty day in the backup changed the server: %s", data)
	}
	if data, v := dayOf(t, app, alice.Id, "2026-11-25"); !strings.Contains(data, "New") || len(v) != versionLength {
		t.Errorf("missing day not created: %s %q", data, v)
	}
	if data, _ := dayOf(t, app, bob.Id, "2026-11-25"); !strings.Contains(data, "BobDay") {
		t.Errorf("Bob's day changed: %s", data)
	}
}

// With overwrite the server ends up with the backup's days (empty ones excepted).
func TestImportOverwrites(t *testing.T) {
	app, alice, token, _, done := importFixture(t)
	defer done()
	_, v23 := dayOf(t, app, alice.Id, "2026-11-23")
	_, v24 := dayOf(t, app, alice.Id, "2026-11-24")

	got := importDays(t, app, token, true, false, backup)
	if want := (ImportResult{Created: 1, Overwritten: 1, Unchanged: 1, Empty: 1}); got != want {
		t.Fatalf("result = %+v, want %+v", got, want)
	}
	if data, v := dayOf(t, app, alice.Id, "2026-11-24"); !strings.Contains(data, "From backup") || v == v24 {
		t.Errorf("day not overwritten with a new version: %s %q", data, v)
	}
	if _, v := dayOf(t, app, alice.Id, "2026-11-23"); v != v23 {
		t.Errorf("identical day was rewritten (new version)")
	}
	if data, _ := dayOf(t, app, alice.Id, "2026-11-26"); compact(data) != compact(benchDay) {
		t.Errorf("empty day in the backup deleted a training: %s", data)
	}
}

// A dry run counts what would happen and writes nothing.
func TestImportDryRun(t *testing.T) {
	app, alice, token, _, done := importFixture(t)
	defer done()
	got := importDays(t, app, token, true, true, backup)
	if want := (ImportResult{Created: 1, Overwritten: 1, Unchanged: 1, Empty: 1}); got != want {
		t.Fatalf("result = %+v, want %+v", got, want)
	}
	if data, _ := dayOf(t, app, alice.Id, "2026-11-25"); data != "" {
		t.Errorf("dry run created a day: %s", data)
	}
	if data, _ := dayOf(t, app, alice.Id, "2026-11-24"); compact(data) != compact(benchDay) {
		t.Errorf("dry run overwrote a day: %s", data)
	}
}

// A bad day anywhere in the backup refuses the whole import: nothing is written.
func TestImportIsAllOrNothing(t *testing.T) {
	app, alice, token, _, done := importFixture(t)
	defer done()
	for name, days := range map[string]string{
		"invalid date":  `[{"date":"2026-12-01","schema":2,"data":[]},{"date":"2026-02-30","schema":2,"data":[]}]`,
		"repeated date": `[{"date":"2026-12-01","schema":2,"data":[{"id":"a"}]},{"date":"2026-12-01","schema":2,"data":[]}]`,
		"not a list":    `[{"date":"2026-12-01","schema":2,"data":[{"id":"a"}]},{"date":"2026-12-02","schema":2,"data":{}}]`,
		"no schema":     `[{"date":"2026-12-01","schema":2,"data":[{"id":"a"}]},{"date":"2026-12-02","data":[{"id":"b"}]}]`,
	} {
		code, out := call(t, app, token, http.MethodPost, "/api/sync/import", `{"overwrite":true,"days":`+days+`}`)
		if code != http.StatusBadRequest {
			t.Errorf("%s: %d %s, want 400", name, code, out)
		}
	}
	big := `[{"date":"2026-12-01","schema":2,"data":[{"id":"a"}]},{"date":"2026-12-02","schema":2,"data":["` + strings.Repeat("x", 300*1024) + `"]}]`
	if code, _ := call(t, app, token, http.MethodPost, "/api/sync/import", `{"days":`+big+`}`); code != http.StatusRequestEntityTooLarge {
		t.Errorf("too large day: %d, want 413", code)
	}
	if data, _ := dayOf(t, app, alice.Id, "2026-12-01"); data != "" {
		t.Errorf("refused import wrote a day: %s", data)
	}
}

func TestExport(t *testing.T) {
	app, alice, token, _, done := importFixture(t)
	defer done()
	saveDay(t, app, alice.Id, "2026-01-05", `[]`) // emptied day: not in the backup

	code, out := call(t, app, token, http.MethodGet, "/api/sync/export", "")
	if code != http.StatusOK {
		t.Fatalf("export: %d %s", code, out)
	}
	var got struct{ Days []Day }
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatal(err)
	}
	if want := []string{"2026-11-23", "2026-11-24", "2026-11-26"}; !slices.Equal(dates(got.Days), want) {
		t.Fatalf("days = %v, want %v (own non-empty days, oldest first)", dates(got.Days), want)
	}
	if got.Days[0].Schema != 2 || !strings.Contains(string(got.Days[0].Data), "Squat") {
		t.Errorf("first day = %+v", got.Days[0])
	}
}

func TestBackupNeedsLogin(t *testing.T) {
	app := newApp(t)
	defer app.Cleanup()
	if code, _ := call(t, app, "", http.MethodGet, "/api/sync/export", ""); code != http.StatusUnauthorized {
		t.Errorf("export without login: %d", code)
	}
	if code, _ := call(t, app, "", http.MethodPost, "/api/sync/import", `{"days":[]}`); code != http.StatusUnauthorized {
		t.Errorf("import without login: %d", code)
	}
}
