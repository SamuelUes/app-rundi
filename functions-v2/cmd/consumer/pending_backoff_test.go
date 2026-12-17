package main

import (
	"testing"
	"time"
)

func TestPendingEventBackoff(t *testing.T) {
	for _, tc := range []struct {
		failures int64
		want     time.Duration
	}{{0, 0}, {1, 5 * time.Second}, {2, 10 * time.Second}, {3, 20 * time.Second}, {4, 40 * time.Second}, {20, 5 * time.Minute}} {
		if got := pendingEventBackoff(tc.failures); got != tc.want {
			t.Errorf("failures %d: got %v, want %v", tc.failures, got, tc.want)
		}
	}
}

func TestPendingEventReady(t *testing.T) {
	now := time.Now()
	for _, tc := range []struct {
		data map[string]any
		want bool
	}{
		{map[string]any{}, true},
		{map[string]any{"nextAttemptAt": now.Add(time.Second)}, false},
		{map[string]any{"processingLeaseUntil": now.Add(time.Second)}, false},
		{map[string]any{"nextAttemptAt": now.Add(-time.Second)}, true},
	} {
		if got := pendingEventReady(tc.data, now); got != tc.want {
			t.Errorf("data %v: got %v", tc.data, got)
		}
	}
}
