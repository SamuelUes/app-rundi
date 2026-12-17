package middleware

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	chimw "github.com/go-chi/chi/v5/middleware"
)

// WakeConsumerOnMutation — tras una mutación (POST/PUT/PATCH/DELETE) exitosa
// (<400) dispara el wake best-effort del consumer de outbox. Cubre a todos los
// handlers que emiten outbox sin cablear SetConsumerWakeup uno por uno.
func WakeConsumerOnMutation(wake func(context.Context) error) func(http.Handler) http.Handler {
	return WakeConsumerOnMutationExcept(wake, nil)
}

func SkipRideTelemetry(r *http.Request) bool {
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	return r.Method == http.MethodPost && len(parts) == 4 &&
		parts[0] == "v1" && parts[1] == "rides" && parts[2] != "" && parts[3] == "locations"
}

func WakeConsumerOnMutationExcept(wake func(context.Context) error, skip func(*http.Request) bool) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if wake == nil || r.Method == http.MethodGet || r.Method == http.MethodHead || (skip != nil && skip(r)) {
				next.ServeHTTP(w, r)
				return
			}
			ww := chimw.NewWrapResponseWriter(w, r.ProtoMajor)
			next.ServeHTTP(ww, r)
			if ww.Status() >= 400 {
				return
			}
			// Finish enqueueing before the request ends: Cloud Run may suspend
			// background goroutines as soon as the response is complete.
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			route := ""
			if rc := chi.RouteContext(r.Context()); rc != nil {
				route = rc.RoutePattern()
			}
			slog.Info("consumer.wake", "method", r.Method, "route", route)
			if err := wake(ctx); err != nil {
				slog.Warn("consumer wake-up failed; scheduled sweep will retry",
					"path", r.URL.Path, "err", err)
			}
		})
	}
}
