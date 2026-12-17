package rideshare

import (
	"testing"
	"time"
)

func TestPublicDocumentContainsOnlyShareableFields(t *testing.T) {
	now := time.Now()
	expiresAt := now.Add(time.Hour)
	view := PublicDocument(
		map[string]any{
			"rideId":      "private-ride",
			"clientPhone": "+50500000000",
			"status":      "driver_on_route",
			"driverName":  "Driver",
			"vehicleType": "sedan",
			"origin":      map[string]any{"latitude": 12.1, "longitude": -86.2, "address": "private origin"},
			"extraDestinations": []any{
				map[string]any{"lat": 12.12, "lng": -86.22, "address": "private waypoint"},
			},
			"destination": map[string]any{"latitude": 12.15, "longitude": -86.25, "address": "private destination"},
		},
		map[string]any{
			"latitude": 12.13, "longitude": -86.23,
			"heading": 90.0, "updatedAt": now.Add(-5 * time.Second),
		},
		PublicIdentity{LicenseNumber: "LIC-987654", VehiclePlate: "M123456"},
		expiresAt, now,
	)

	if len(view) != 8 || view["status"] != "driver_on_route" || view["vehicleType"] != "sedan" {
		t.Fatalf("unexpected public schema: %#v", view)
	}
	for _, privateField := range []string{"rideId", "clientPhone", "driverId", "firebaseRideId"} {
		if _, exists := view[privateField]; exists {
			t.Fatalf("private field leaked: %s", privateField)
		}
	}
	route := view["route"].(map[string]any)
	if route["origin"].(map[string]any)["latitude"] != 12.1 ||
		route["destination"].(map[string]any)["longitude"] != -86.25 {
		t.Fatalf("route endpoints missing: %#v", route)
	}
	waypoints := route["waypoints"].([]map[string]any)
	if len(waypoints) != 1 || waypoints[0]["latitude"] != 12.12 {
		t.Fatalf("waypoints missing: %#v", waypoints)
	}
	driver := view["driver"].(map[string]any)
	if driver["name"] != "Driver" || driver["licenseNumber"] != "LIC-987654" {
		t.Fatalf("public driver identity missing: %#v", driver)
	}
	vehicle := view["vehicle"].(map[string]any)
	if vehicle["plate"] != "M123456" {
		t.Fatalf("public vehicle identity missing: %#v", vehicle)
	}
	location := view["location"].(map[string]any)
	if location["heading"] != 90.0 || view["updatedAt"] != now.Add(-5*time.Second) {
		t.Fatalf("live location missing: %#v", location)
	}
}

func TestPublicDocumentHidesStaleAndTerminalLocations(t *testing.T) {
	now := time.Now()
	trip := map[string]any{"status": "in_progress", "vehicleType": "suv"}
	stale := map[string]any{
		"latitude": 12.1, "longitude": -86.2, "updatedAt": now.Add(-2 * time.Minute),
	}
	view := PublicDocument(trip, stale, PublicIdentity{}, now.Add(time.Hour), now)
	if view["location"] != nil || view["updatedAt"] != nil {
		t.Fatalf("stale location exposed: %#v", view)
	}

	trip["status"] = "completed"
	view = PublicDocument(trip, map[string]any{
		"latitude": 12.1, "longitude": -86.2, "updatedAt": now,
	}, PublicIdentity{}, now.Add(time.Hour), now)
	if view["location"] != nil {
		t.Fatalf("terminal ride location exposed: %#v", view)
	}
}
