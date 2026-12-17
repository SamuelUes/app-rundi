package middleware

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestWakeConsumerAfterEachSuccessfulMutation(t *testing.T) {
	calls := 0
	handler := WakeConsumerOnMutation(func(context.Context) error {
		calls++
		return nil
	})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/failure" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))

	for _, tc := range []struct {
		method string
		path   string
		want   int
	}{
		{http.MethodPost, "/one", 1},
		{http.MethodPost, "/two", 2},
		{http.MethodGet, "/read", 2},
		{http.MethodPost, "/failure", 2},
	} {
		handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(tc.method, tc.path, nil))
		if calls != tc.want {
			t.Fatalf("%s %s: wakes = %d, want %d", tc.method, tc.path, calls, tc.want)
		}
	}
}

func TestSkipRideTelemetry(t *testing.T) {
	for _, tc := range []struct {
		method, path string
		skip         bool
	}{
		{"POST", "/v1/rides/123/locations", true},
		{"POST", "/v1/rides/123/proximity-notify", false},
		{"POST", "/v1/rides/123/accept", false},
		{"POST", "/v1/rides/123/other/locations", false},
		{"GET", "/v1/rides/123/locations", false},
	} {
		if got := SkipRideTelemetry(httptest.NewRequest(tc.method, tc.path, nil)); got != tc.skip {
			t.Errorf("%s %s: got %v", tc.method, tc.path, got)
		}
	}
}

func TestWakeConsumerExceptTelemetry(t *testing.T) {
	calls := 0
	h := WakeConsumerOnMutationExcept(func(context.Context) error { calls++; return nil }, SkipRideTelemetry)(
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("POST", "/v1/rides/123/locations", nil))
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("POST", "/v1/rides/123/proximity-notify", nil))
	if calls != 1 {
		t.Fatalf("wakes = %d, want 1", calls)
	}
}
