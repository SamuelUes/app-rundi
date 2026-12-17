package platform

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestPublicTrackingCORSAllowsLandingAndLocalDev(t *testing.T) {
	handler := NewHandler(nil).PublicRoutes()
	for _, test := range []struct {
		name           string
		origin         string
		expectedOrigin string
	}{
		{name: "apex", origin: "https://rundiapp.com", expectedOrigin: "https://rundiapp.com"},
		{name: "www", origin: "https://www.rundiapp.com", expectedOrigin: "https://www.rundiapp.com"},
		{name: "localhost", origin: "http://localhost:3000", expectedOrigin: "http://localhost:3000"},
		{name: "loopback", origin: "http://127.0.0.1:3000", expectedOrigin: "http://127.0.0.1:3000"},
		{name: "untrusted", origin: "https://attacker.example", expectedOrigin: ""},
		{name: "other local port", origin: "http://localhost:3001", expectedOrigin: ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodOptions, "/ride-tracking", nil)
			request.Header.Set("Origin", test.origin)
			response := httptest.NewRecorder()

			handler.ServeHTTP(response, request)

			if response.Code != http.StatusNoContent {
				t.Fatalf("unexpected status: %d", response.Code)
			}
			if actual := response.Header().Get("Access-Control-Allow-Origin"); actual != test.expectedOrigin {
				t.Fatalf("unexpected allow-origin: %q", actual)
			}
			if test.expectedOrigin != "" &&
				response.Header().Get("Access-Control-Allow-Methods") != "GET, OPTIONS" {
				t.Fatalf("preflight methods missing: %#v", response.Header())
			}
		})
	}
}
