package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"ganigeorgiev.com/pocketbase/dbx"
	"ganigeorgiev.com/pocketbase/pocketbase/apis"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
	"ganigeorgiev.com/pocketbase/pocketbase/tests"
)

const squatDay = `[{"id":"sq1","name":"Squat","groups":[{"id":"g1","kind":"work","weight":"130","sets":"1","reps":"5"}]}]`

// newApp: a fresh, empty data dir with system + our migrations, the day hooks and the sync routes.
func newApp(t testing.TB) *tests.TestApp {
	app, err := tests.NewTestApp(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	registerDayHooks(app)
	app.OnServe().BindFunc(func(se *core.ServeEvent) error {
		registerSyncRoutes(se)
		return se.Next()
	})
	return app
}

func createUser(t testing.TB, app core.App, email string) (*core.Record, string) {
	users, err := app.FindCollectionByNameOrId("users")
	if err != nil {
		t.Fatal(err)
	}
	u := core.NewRecord(users)
	u.SetEmail(email)
	u.SetPassword("secret-password-123")
	if err := app.Save(u); err != nil {
		t.Fatal(err)
	}
	token, err := u.NewAuthToken()
	if err != nil {
		t.Fatal(err)
	}
	return u, token
}

// saveDay writes a day directly (like the dashboard would) and returns its version.
func saveDay(t testing.TB, app core.App, userId, date, data string) string {
	col, err := app.FindCollectionByNameOrId("day_logs")
	if err != nil {
		t.Fatal(err)
	}
	r := core.NewRecord(col)
	r.Set("user_id", userId)
	r.Set("date", date)
	r.Set("schema", 2)
	r.Set("data", data)
	if err := app.Save(r); err != nil {
		t.Fatal(err)
	}
	return r.GetString("version")
}

func findDays(t testing.TB, app core.App, date string) []*core.Record {
	recs, err := app.FindRecordsByFilter("day_logs", "date = {:d}", "", 0, 0, dbx.Params{"d": date})
	if err != nil {
		t.Fatal(err)
	}
	return recs
}

// seeded returns a factory for an app where Alice owns 2026-11-23 ("Squat") and Bob owns
// 2026-11-24 ("BobDay"). Unless anonymous, the scenario is sent as Alice. `body` builds the
// request body from the version of Alice's day, which is random. (The test runner reads Headers
// and Body after calling the factory.)
func seeded(s *tests.ApiScenario, anonymous bool, body func(version string) string) func(testing.TB) *tests.TestApp {
	return func(t testing.TB) *tests.TestApp {
		app := newApp(t)
		alice, aliceToken := createUser(t, app, "alice@example.com")
		bob, _ := createUser(t, app, "bob@example.com")
		version := saveDay(t, app, alice.Id, "2026-11-23", squatDay)
		saveDay(t, app, bob.Id, "2026-11-24", `[{"id":"b1","name":"BobDay","groups":[]}]`)
		if !anonymous {
			s.Headers = map[string]string{"Authorization": aliceToken}
		}
		if body != nil {
			s.Body = strings.NewReader(body(version))
		}
		return app
	}
}

// put builds a PUT body; "$V" in baseVersion stands for the version of Alice's seeded day.
func put(baseVersion, data string) func(string) string {
	return func(v string) string {
		return `{"baseVersion":"` + strings.ReplaceAll(baseVersion, "$V", v) + `","schema":2,"data":` + data + `}`
	}
}

func TestSyncEndpoints(t *testing.T) {
	type tc struct {
		scenario  tests.ApiScenario
		anonymous bool
		body      func(version string) string
	}
	week := func(versions string) func(string) string {
		return func(v string) string {
			return `{"from":"2026-11-23","to":"2026-11-29","versions":` + strings.ReplaceAll(versions, "$V", v) + `}`
		}
	}
	cases := []tc{
		{anonymous: true, body: week(`{}`), scenario: tests.ApiScenario{
			Name:            "pull without auth → 401",
			Method:          http.MethodPost,
			URL:             "/api/sync/pull",
			ExpectedStatus:  401,
			ExpectedContent: []string{`"status":401`},
		}},
		{anonymous: true, body: put("$V", "[]"), scenario: tests.ApiScenario{
			Name:            "put without auth → 401",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-23",
			ExpectedStatus:  401,
			ExpectedContent: []string{`"status":401`},
		}},
		{body: week(`{}`), scenario: tests.ApiScenario{
			Name:               "pull returns only own days",
			Method:             http.MethodPost,
			URL:                "/api/sync/pull",
			ExpectedStatus:     200,
			ExpectedContent:    []string{`"date":"2026-11-23"`, `"Squat"`, `"missing":[]`, `"previousWeek":null`},
			NotExpectedContent: []string{`BobDay`, `2026-11-24`},
		}},
		{body: week(`{"2026-11-23":"$V"}`), scenario: tests.ApiScenario{
			Name:               "pull with the current versions is empty",
			Method:             http.MethodPost,
			URL:                "/api/sync/pull",
			ExpectedStatus:     200,
			ExpectedContent:    []string{`"days":[]`, `"missing":[]`},
			NotExpectedContent: []string{`Squat`},
		}},
		{body: week(`{"2026-11-23":"old"}`), scenario: tests.ApiScenario{
			Name:            "pull with an old version returns the day",
			Method:          http.MethodPost,
			URL:             "/api/sync/pull",
			ExpectedStatus:  200,
			ExpectedContent: []string{`"date":"2026-11-23"`, `"Squat"`},
		}},
		{body: week(`{"2026-11-23":"$V","2026-11-25":"gone","2026-11-26":"","2026-12-01":"gone"}`), scenario: tests.ApiScenario{
			Name:            "days the server lacks come back as missing (only in range, only with a version)",
			Method:          http.MethodPost,
			URL:             "/api/sync/pull",
			ExpectedStatus:  200,
			ExpectedContent: []string{`"days":[]`, `"missing":["2026-11-25"]`},
		}},
		{body: func(string) string { return `{"from":"2026-11-29","to":"2026-11-23","versions":{}}` }, scenario: tests.ApiScenario{
			Name:            "pull with from after to → 400",
			Method:          http.MethodPost,
			URL:             "/api/sync/pull",
			ExpectedStatus:  400,
			ExpectedContent: []string{"Invalid `from` or `to`"},
		}},
		{body: func(string) string { return `{"from":"2025-01-01","to":"2026-12-31","versions":{}}` }, scenario: tests.ApiScenario{
			Name:            "pull over more than a year → 400",
			Method:          http.MethodPost,
			URL:             "/api/sync/pull",
			ExpectedStatus:  400,
			ExpectedContent: []string{"Date range is too long"},
		}},
		{body: week(`{"23.11.2026":"x"}`), scenario: tests.ApiScenario{
			Name:            "pull with a bad date in versions → 400",
			Method:          http.MethodPost,
			URL:             "/api/sync/pull",
			ExpectedStatus:  400,
			ExpectedContent: []string{"Invalid date in `versions`"},
		}},
		{body: put("", "[]"), scenario: tests.ApiScenario{
			Name:            "new day without baseVersion → created with a version",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-25",
			ExpectedStatus:  200,
			ExpectedContent: []string{`"version":"`, `"updated":"`},
			AfterTestFunc: func(t testing.TB, app *tests.TestApp, res *http.Response) {
				recs := findDays(t, app, "2026-11-25")
				if len(recs) != 1 || len(recs[0].GetString("version")) != versionLength || recs[0].GetInt("schema") != 2 {
					t.Fatalf("unexpected records: %v", recs)
				}
			},
		}},
		{body: put("$V", `[{"id":"x","name":"Deadlift","groups":[]}]`), scenario: tests.ApiScenario{
			Name:            "update with the current version → saved with a new version",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-23",
			ExpectedStatus:  200,
			ExpectedContent: []string{`"version":"`},
			AfterTestFunc: func(t testing.TB, app *tests.TestApp, res *http.Response) {
				var got struct{ Version string }
				if err := json.NewDecoder(res.Body).Decode(&got); err != nil {
					t.Fatal(err)
				}
				r := findDays(t, app, "2026-11-23")[0]
				if r.GetString("version") != got.Version || !strings.Contains(r.GetString("data"), "Deadlift") {
					t.Fatalf("not saved: version=%q (reply %q) data=%s", r.GetString("version"), got.Version, r.GetString("data"))
				}
			},
		}},
		{body: put("old", "[]"), scenario: tests.ApiScenario{
			Name:            "stale baseVersion → 409 with the server's day, nothing written",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-23",
			ExpectedStatus:  409,
			ExpectedContent: []string{`"Squat"`, `"date":"2026-11-23"`, `"version":"`},
			AfterTestFunc: func(t testing.TB, app *tests.TestApp, res *http.Response) {
				if r := findDays(t, app, "2026-11-23")[0]; !strings.Contains(r.GetString("data"), "Squat") {
					t.Fatal("day changed")
				}
			},
		}},
		{body: put("", "[]"), scenario: tests.ApiScenario{
			Name:            "no baseVersion on an existing day → 409",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-23",
			ExpectedStatus:  409,
			ExpectedContent: []string{`"Squat"`},
		}},
		{body: put("abc", "[]"), scenario: tests.ApiScenario{
			Name:            "baseVersion on a missing day → 409 with an empty version",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-12-01",
			ExpectedStatus:  409,
			ExpectedContent: []string{`"version":""`, `"data":[]`},
		}},
		{body: put("", "[]"), scenario: tests.ApiScenario{
			// Bob has a record for 2026-11-24; Alice writing the same date gets her own record.
			Name:            "writing another user's date never touches their record",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-24",
			ExpectedStatus:  200,
			ExpectedContent: []string{`"version":"`},
			AfterTestFunc: func(t testing.TB, app *tests.TestApp, res *http.Response) {
				recs := findDays(t, app, "2026-11-24")
				if len(recs) != 2 {
					t.Fatalf("expected Bob's and Alice's records, got %d", len(recs))
				}
				bob := 0
				for _, r := range recs {
					if strings.Contains(r.GetString("data"), "BobDay") {
						bob++
					}
				}
				if bob != 1 {
					t.Fatal("Bob's record was modified")
				}
			},
		}},
		{body: put("", "[]"), scenario: tests.ApiScenario{
			Name:            "invalid calendar date → 400",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-02-30",
			ExpectedStatus:  400,
			ExpectedContent: []string{`Invalid date`},
		}},
		{body: put("", "[]"), scenario: tests.ApiScenario{
			Name:            "non-date path → 400",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/abc",
			ExpectedStatus:  400,
			ExpectedContent: []string{`Invalid date`},
		}},
		{body: put("", `{"x":1}`), scenario: tests.ApiScenario{
			Name:            "data must be an array → 400",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-25",
			ExpectedStatus:  400,
			ExpectedContent: []string{`JSON array`},
		}},
		{body: put("", `["`+strings.Repeat("x", 300*1024)+`"]`), scenario: tests.ApiScenario{
			Name:            "oversized body → 413",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-25",
			ExpectedStatus:  413,
			ExpectedContent: []string{`"status":413`},
		}},
	}

	for i := range cases {
		s := &cases[i].scenario
		s.TestAppFactory = seeded(s, cases[i].anonymous, cases[i].body)
		s.Test(t)
	}
}

type pullReply struct {
	Days         []Day    `json:"days"`
	Missing      []string `json:"missing"`
	PreviousWeek *string  `json:"previousWeek"`
}

func pull(t *testing.T, app core.App, token, body string) pullReply {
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
	req := httptest.NewRequest(http.MethodPost, "/api/sync/pull", strings.NewReader(body))
	req.Header.Set("Authorization", token)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("pull: %d %s", rec.Code, rec.Body.String())
	}
	var out pullReply
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func dates(days []Day) []string {
	out := []string{}
	for _, d := range days {
		out = append(out, d.Date)
	}
	return out
}

// The last week with training before the range comes along, however long ago, so "last time"
// hints and "copy previous week" work after a break. Emptied days don't count as training.
func TestPullIncludesLastTrainingWeek(t *testing.T) {
	app := newApp(t)
	defer app.Cleanup()
	alice, token := createUser(t, app, "alice@example.com")
	bob, _ := createUser(t, app, "bob@example.com")
	mon := saveDay(t, app, alice.Id, "2026-10-05", squatDay) // Monday
	saveDay(t, app, alice.Id, "2026-10-07", squatDay)
	saveDay(t, app, alice.Id, "2026-10-20", `[]`)     // emptied later: not a training
	saveDay(t, app, alice.Id, "2026-11-23", squatDay) // in range
	saveDay(t, app, bob.Id, "2026-11-02", squatDay)   // Bob's training is not Alice's

	got := pull(t, app, token, `{"from":"2026-11-16","to":"2026-11-29","versions":{}}`)
	if got.PreviousWeek == nil || *got.PreviousWeek != "2026-10-05" {
		t.Fatalf("previousWeek = %v, want 2026-10-05", got.PreviousWeek)
	}
	if want := []string{"2026-10-05", "2026-10-07", "2026-11-23"}; !slices.Equal(dates(got.Days), want) {
		t.Fatalf("days = %v, want %v", dates(got.Days), want)
	}

	// Known versions are skipped; a version for a day the server lacks counts as missing only
	// inside the range or that week.
	got = pull(t, app, token, `{"from":"2026-11-16","to":"2026-11-29","versions":{
		"2026-10-05":"`+mon+`","2026-10-06":"gone","2026-10-20":"x","2026-09-01":"gone"}}`)
	if want := []string{"2026-10-07", "2026-11-23"}; !slices.Equal(dates(got.Days), want) {
		t.Fatalf("days = %v, want %v", dates(got.Days), want)
	}
	if want := []string{"2026-10-06"}; !slices.Equal(got.Missing, want) {
		t.Fatalf("missing = %v, want %v", got.Missing, want)
	}
}

// Every write gets a new version, also outside the sync API (dashboard), so no device keeps
// a version whose content changed.
func TestEveryWriteGetsANewVersion(t *testing.T) {
	app := newApp(t)
	defer app.Cleanup()
	alice, _ := createUser(t, app, "alice@example.com")
	first := saveDay(t, app, alice.Id, "2026-11-23", squatDay)

	r := findDays(t, app, "2026-11-23")[0]
	r.Set("data", "[]")
	if err := app.Save(r); err != nil {
		t.Fatal(err)
	}
	if second := r.GetString("version"); len(first) != versionLength || second == first || len(second) != versionLength {
		t.Fatalf("versions %q then %q, want two different %d-character ids", first, second, versionLength)
	}
}

func TestValidDate(t *testing.T) {
	for in, want := range map[string]bool{
		"2026-11-23": true, "2028-02-29": true, "2026-02-29": false, "2026-02-30": false,
		"2026-1-5": false, "abc": false, "": false, "2026-11-23T00:00:00Z": false,
	} {
		if validDate(in) != want {
			t.Errorf("validDate(%q) = %v, want %v", in, !want, want)
		}
	}
}
