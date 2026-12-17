package projections

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"cloud.google.com/go/firestore"
	"github.com/rundi/functions-v2/internal/fs"
)

func TestSyncPublicRideTrackingProjection(t *testing.T) {
	if os.Getenv("FIRESTORE_EMULATOR_HOST") == "" {
		t.Skip("requires FIRESTORE_EMULATOR_HOST")
	}
	ctx := context.Background()
	client, err := firestore.NewClient(ctx, "demo-rundi-public-tracking")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })

	suffix := fmt.Sprintf("%d", time.Now().UnixNano())
	liveID := "public-live-" + suffix
	driverID := "public-driver-" + suffix
	code := "1234567890abcdefghij-_"
	expiresAt := time.Now().Add(time.Hour)
	mappingRef := client.Collection(fs.ColRideShareCodes).Doc(code)
	publicRef := client.Collection(fs.ColPublicRideTracking).Doc(code)
	liveRef := client.Collection(fs.ColTripsLive).Doc(liveID)
	_, err = mappingRef.Set(ctx, map[string]any{
		"liveId": liveID, "driverId": driverID, "status": "driver_on_route",
		"publicIdentity": map[string]any{
			"licenseNumber": "LIC-987654",
			"vehiclePlate":  "M123456",
		},
		"expiresAt": expiresAt,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = liveRef.Collection("locations").Doc(driverID).Set(ctx, map[string]any{
		"latitude": 12.13, "longitude": -86.23, "updatedAt": time.Now(),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = mappingRef.Delete(ctx)
		_, _ = publicRef.Delete(ctx)
		_, _ = liveRef.Collection("locations").Doc(driverID).Delete(ctx)
		_, _ = liveRef.Delete(ctx)
	})

	trip := map[string]any{
		"rideId": "private-ride-id", "clientId": "private-client-id",
		"driverId": driverID, "driverName": "Live Driver",
		"status": "driver_on_route", "vehicleType": "sedan",
		"origin":            map[string]any{"latitude": 12.1, "longitude": -86.2, "address": "hidden"},
		"extraDestinations": []map[string]any{{"lat": 12.12, "lng": -86.22, "address": "hidden"}},
		"destination":       map[string]any{"latitude": 12.15, "longitude": -86.25, "address": "hidden"},
	}
	if err := syncPublicRideTracking(ctx, client, liveID, trip); err != nil {
		t.Fatal(err)
	}
	publicSnap, err := publicRef.Get(ctx)
	if err != nil {
		t.Fatal(err)
	}
	publicData := publicSnap.Data()
	if publicData["status"] != "driver_on_route" || publicData["vehicleType"] != "sedan" ||
		publicData["location"] == nil ||
		publicData["driver"].(map[string]any)["licenseNumber"] != "LIC-987654" ||
		publicData["vehicle"].(map[string]any)["plate"] != "M123456" {
		t.Fatalf("incomplete public projection: %#v", publicData)
	}
	for _, field := range []string{"rideId", "clientId", "driverId", "liveId"} {
		if _, exists := publicData[field]; exists {
			t.Fatalf("private field %q leaked: %#v", field, publicData)
		}
	}

	trip["status"] = "completed"
	if err := syncPublicRideTracking(ctx, client, liveID, trip); err != nil {
		t.Fatal(err)
	}
	publicSnap, err = publicRef.Get(ctx)
	if err != nil {
		t.Fatal(err)
	}
	publicData = publicSnap.Data()
	if publicData["status"] != "completed" || publicData["location"] != nil {
		t.Fatalf("terminal projection retained location: %#v", publicData)
	}
	mappingSnap, err := mappingRef.Get(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if mappingSnap.Data()["status"] != "completed" {
		t.Fatalf("share authorization status not updated: %#v", mappingSnap.Data())
	}
}
