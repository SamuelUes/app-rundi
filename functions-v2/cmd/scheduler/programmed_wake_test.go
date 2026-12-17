package main

import (
	"context"
	"errors"
	"testing"
)

func TestProcessProgrammedWakesConsumer(t *testing.T) {
	for _, tc := range []struct {
		name     string
		promoted int
		err      error
		wantWake bool
	}{
		{"promoted", 1, nil, true},
		{"empty", 0, nil, false},
		{"partial failure", 0, errors.New("failed"), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			wakes := 0
			p, _, err := processProgrammed(context.Background(), func(context.Context, string) (int, int, error) {
				return tc.promoted, 0, tc.err
			}, func(context.Context) error { wakes++; return nil }, "test")
			if p != tc.promoted || !errors.Is(err, tc.err) || (wakes == 1) != tc.wantWake {
				t.Fatalf("promoted=%d err=%v wakes=%d", p, err, wakes)
			}
		})
	}
}
