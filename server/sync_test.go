package main

import (
	"net/http"
	"strings"
	"testing"

	"ganigeorgiev.com/pocketbase/dbx"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
	"ganigeorgiev.com/pocketbase/pocketbase/tests"
)

const squatDay = `[{"id":"sq1","name":"Squat","groups":[{"id":"g1","kind":"work","weight":"130","sets":"1","reps":"5"}]}]`

// newApp: a fresh, empty data dir with system + our migrations and the sync routes registered.
func newApp(t testing.TB) *tests.TestApp {
	app, err := tests.NewTestApp(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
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

func saveDay(t testing.TB, app core.App, userId, date string, rev int, data string) {
	col, err := app.FindCollectionByNameOrId("day_logs")
	if err != nil {
		t.Fatal(err)
	}
	r := core.NewRecord(col)
	r.Set("user_id", userId)
	r.Set("date", date)
	r.Set("schema", 2)
	r.Set("rev", rev)
	r.Set("data", data)
	if err := app.Save(r); err != nil {
		t.Fatal(err)
	}
}

func findDays(t testing.TB, app core.App, date string) []*core.Record {
	recs, err := app.FindRecordsByFilter("day_logs", "date = {:d}", "", 0, 0, dbx.Params{"d": date})
	if err != nil {
		t.Fatal(err)
	}
	return recs
}

// seeded returns a factory for an app where Alice owns 2026-11-23 (rev 3, "Squat")
// and Bob owns 2026-11-24 (rev 1, "BobDay"). Unless anonymous, the scenario is
// sent as Alice: her token only exists once the factory has run, and the test
// runner reads Headers after calling the factory.
func seeded(s *tests.ApiScenario, anonymous bool) func(testing.TB) *tests.TestApp {
	return func(t testing.TB) *tests.TestApp {
		app := newApp(t)
		alice, aliceToken := createUser(t, app, "alice@example.com")
		bob, _ := createUser(t, app, "bob@example.com")
		saveDay(t, app, alice.Id, "2026-11-23", 3, squatDay)
		saveDay(t, app, bob.Id, "2026-11-24", 1, `[{"id":"b1","name":"BobDay","groups":[]}]`)
		if !anonymous {
			s.Headers = map[string]string{"Authorization": aliceToken}
		}
		return app
	}
}

func TestSyncEndpoints(t *testing.T) {
	type tc struct {
		scenario  tests.ApiScenario
		anonymous bool
	}
	cases := []tc{
		{anonymous: true, scenario: tests.ApiScenario{
			Name:            "changes without auth → 401",
			Method:          http.MethodGet,
			URL:             "/api/sync/changes",
			ExpectedStatus:  401,
			ExpectedContent: []string{`"status":401`},
		}},
		{anonymous: true, scenario: tests.ApiScenario{
			Name:            "put without auth → 401",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-23",
			Body:            strings.NewReader(`{"baseRev":3,"schema":2,"data":[]}`),
			ExpectedStatus:  401,
			ExpectedContent: []string{`"status":401`},
		}},
		{scenario: tests.ApiScenario{
			Name:               "changes returns only own days",
			Method:             http.MethodGet,
			URL:                "/api/sync/changes",
			ExpectedStatus:     200,
			ExpectedContent:    []string{`"date":"2026-11-23"`, `"rev":3`, `"Squat"`, `"more":false`},
			NotExpectedContent: []string{`BobDay`, `2026-11-24`},
		}},
		{scenario: tests.ApiScenario{
			Name:               "changes since a future cursor is empty",
			Method:             http.MethodGet,
			URL:                "/api/sync/changes?since=2999-01-01",
			ExpectedStatus:     200,
			ExpectedContent:    []string{`"days":[]`, `"cursor":"2999-01-01"`},
			NotExpectedContent: []string{`Squat`},
		}},
		{scenario: tests.ApiScenario{
			Name:            "new day with baseRev 0 → created with rev 1",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-25",
			Body:            strings.NewReader(`{"baseRev":0,"schema":2,"data":[]}`),
			ExpectedStatus:  200,
			ExpectedContent: []string{`"rev":1`, `"updated":"`},
			AfterTestFunc: func(t testing.TB, app *tests.TestApp, res *http.Response) {
				recs := findDays(t, app, "2026-11-25")
				if len(recs) != 1 || recs[0].GetInt("rev") != 1 || recs[0].GetInt("schema") != 2 {
					t.Fatalf("unexpected records: %v", recs)
				}
			},
		}},
		{scenario: tests.ApiScenario{
			Name:            "update with current baseRev → rev+1 and data saved",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-23",
			Body:            strings.NewReader(`{"baseRev":3,"schema":2,"data":[{"id":"x","name":"Deadlift","groups":[]}]}`),
			ExpectedStatus:  200,
			ExpectedContent: []string{`"rev":4`},
			AfterTestFunc: func(t testing.TB, app *tests.TestApp, res *http.Response) {
				r := findDays(t, app, "2026-11-23")[0]
				if r.GetInt("rev") != 4 || !strings.Contains(r.GetString("data"), "Deadlift") {
					t.Fatalf("not saved: rev=%d data=%s", r.GetInt("rev"), r.GetString("data"))
				}
			},
		}},
		{scenario: tests.ApiScenario{
			Name:            "stale baseRev → 409 with the server version, nothing written",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-23",
			Body:            strings.NewReader(`{"baseRev":2,"schema":2,"data":[]}`),
			ExpectedStatus:  409,
			ExpectedContent: []string{`"rev":3`, `"Squat"`, `"date":"2026-11-23"`},
			AfterTestFunc: func(t testing.TB, app *tests.TestApp, res *http.Response) {
				if r := findDays(t, app, "2026-11-23")[0]; r.GetInt("rev") != 3 {
					t.Fatalf("rev changed to %d", r.GetInt("rev"))
				}
			},
		}},
		{scenario: tests.ApiScenario{
			Name:            "baseRev 0 on an existing day → 409",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-23",
			Body:            strings.NewReader(`{"baseRev":0,"schema":2,"data":[]}`),
			ExpectedStatus:  409,
			ExpectedContent: []string{`"rev":3`},
		}},
		{scenario: tests.ApiScenario{
			Name:            "baseRev > 0 on a missing day → 409 with rev 0",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-12-01",
			Body:            strings.NewReader(`{"baseRev":5,"schema":2,"data":[]}`),
			ExpectedStatus:  409,
			ExpectedContent: []string{`"rev":0`, `"data":[]`},
		}},
		{scenario: tests.ApiScenario{
			// Bob has a record for 2026-11-24; Alice writing the same date gets her own record.
			Name:            "writing another user's date never touches their record",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-24",
			Body:            strings.NewReader(`{"baseRev":0,"schema":2,"data":[]}`),
			ExpectedStatus:  200,
			ExpectedContent: []string{`"rev":1`},
			AfterTestFunc: func(t testing.TB, app *tests.TestApp, res *http.Response) {
				recs := findDays(t, app, "2026-11-24")
				if len(recs) != 2 {
					t.Fatalf("expected Bob's and Alice's records, got %d", len(recs))
				}
				for _, r := range recs {
					if strings.Contains(r.GetString("data"), "BobDay") && r.GetInt("rev") != 1 {
						t.Fatal("Bob's record was modified")
					}
				}
			},
		}},
		{scenario: tests.ApiScenario{
			Name:            "invalid calendar date → 400",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-02-30",
			Body:            strings.NewReader(`{"baseRev":0,"schema":2,"data":[]}`),
			ExpectedStatus:  400,
			ExpectedContent: []string{`Invalid date`},
		}},
		{scenario: tests.ApiScenario{
			Name:            "non-date path → 400",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/abc",
			Body:            strings.NewReader(`{"baseRev":0,"schema":2,"data":[]}`),
			ExpectedStatus:  400,
			ExpectedContent: []string{`Invalid date`},
		}},
		{scenario: tests.ApiScenario{
			Name:            "data must be an array → 400",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-25",
			Body:            strings.NewReader(`{"baseRev":0,"schema":2,"data":{"x":1}}`),
			ExpectedStatus:  400,
			ExpectedContent: []string{`JSON array`},
		}},
		{scenario: tests.ApiScenario{
			Name:            "oversized body → 413",
			Method:          http.MethodPut,
			URL:             "/api/sync/days/2026-11-25",
			Body:            strings.NewReader(`{"baseRev":0,"schema":2,"data":["` + strings.Repeat("x", 300*1024) + `"]}`),
			ExpectedStatus:  413,
			ExpectedContent: []string{`"status":413`},
		}},
	}

	for i := range cases {
		s := &cases[i].scenario
		s.TestAppFactory = seeded(s, cases[i].anonymous)
		s.Test(t)
	}
}

func TestChangesCursorIncludesLaterUpdates(t *testing.T) {
	app := newApp(t)
	defer app.Cleanup()
	alice, _ := createUser(t, app, "alice@example.com")
	saveDay(t, app, alice.Id, "2026-11-23", 1, squatDay)
	saveDay(t, app, alice.Id, "2026-11-24", 1, squatDay)

	cursor := findDays(t, app, "2026-11-24")[0].GetDateTime("updated").String()
	r := findDays(t, app, "2026-11-23")[0]
	r.Set("rev", 2)
	if err := app.Save(r); err != nil {
		t.Fatal(err)
	}

	recs, err := app.FindRecordsByFilter("day_logs", "user_id = {:u} && updated >= {:s}", "updated", 0, 0,
		dbx.Params{"u": alice.Id, "s": cursor})
	if err != nil {
		t.Fatal(err)
	}
	// >= returns the cursor record again (the client dedups by rev) plus the later update.
	// Both writes can land in the same millisecond, so order between them is not asserted.
	got := map[string]int{}
	for _, x := range recs {
		got[x.GetString("date")] = x.GetInt("rev")
	}
	if len(got) != 2 || got["2026-11-23"] != 2 || got["2026-11-24"] != 1 {
		t.Fatalf("changes since cursor = %v", got)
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
