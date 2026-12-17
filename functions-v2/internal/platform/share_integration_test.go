package platform

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"cloud.google.com/go/firestore"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/rundi/functions-v2/internal/apperr"
	"github.com/rundi/functions-v2/internal/fs"
)

func TestCreateShareCodeUsesOpaqueCodeForLiveRide(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" || os.Getenv("FIRESTORE_EMULATOR_HOST") == "" {
		t.Skip("requiere TEST_DATABASE_URL y FIRESTORE_EMULATOR_HOST")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	firestoreClient, err := firestore.NewClient(ctx, "demo-rundi")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = firestoreClient.Close() })
	suffix := fmt.Sprintf("%d", time.Now().UnixNano())
	testLicense := "LIC-" + suffix[len(suffix)-6:]
	testPlate := "M" + suffix[len(suffix)-6:]
	client := "share-client-" + suffix
	driver := "share-driver-" + suffix
	if _, err := pool.Exec(ctx, `INSERT INTO public.users (id, role) VALUES ($1, 'client')`, client); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO public.users (id, role) VALUES ($1, 'driver')`, driver); err != nil {
		t.Fatal(err)
	}
	var driverRowID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO public.drivers (user_id, license_number)
		VALUES ($1, 'OLD-LICENSE') RETURNING id::text`, driver).Scan(&driverRowID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.driver_licenses (driver_id, license_number, is_current)
		VALUES ($1::uuid, $2, TRUE)`, driverRowID, testLicense); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.vehicles (driver_id, plate, type, is_active)
		VALUES ($1::uuid, $2, 'sedan', TRUE)`, driverRowID, testPlate); err != nil {
		t.Fatal(err)
	}
	liveID := "share-live-" + suffix
	t.Cleanup(func() {
		_, _ = pool.Exec(ctx, `DELETE FROM public.rides WHERE client_id = $1`, client)
		_, _ = pool.Exec(ctx, `DELETE FROM public.users WHERE id = $1`, client)
		_, _ = pool.Exec(ctx, `DELETE FROM public.drivers WHERE user_id = $1`, driver)
		_, _ = pool.Exec(ctx, `DELETE FROM public.users WHERE id = $1`, driver)
		shares, _ := firestoreClient.Collection(fs.ColTripsLive).Doc(liveID).
			Collection("publicShares").Documents(ctx).GetAll()
		batch := firestoreClient.Batch()
		for _, share := range shares {
			code := share.Ref.ID
			batch.Delete(firestoreClient.Collection(fs.ColPublicRideTracking).Doc(code))
			batch.Delete(firestoreClient.Collection(fs.ColRideShareCodes).Doc(code))
			batch.Delete(share.Ref)
		}
		batch.Delete(firestoreClient.Collection(fs.ColTripsLive).Doc(liveID).
			Collection("locations").Doc(driver))
		batch.Delete(firestoreClient.Collection(fs.ColTripsLive).Doc(liveID))
		_, _ = batch.Commit(ctx)
	})
	var rideID string
	if err := pool.QueryRow(ctx, `INSERT INTO public.rides(client_id, driver_id, firebase_ride_id, status, vehicle_type, pricing_snapshot, estimated_price)
		VALUES ($1, $2, $3, 'accepted', 'sedan', '{}', 100) RETURNING id::text`,
		client, driver, liveID).Scan(&rideID); err != nil {
		t.Fatal(err)
	}
	tripRef := firestoreClient.Collection(fs.ColTripsLive).Doc(liveID)
	if _, err := tripRef.Set(ctx, map[string]any{
		"rideId": rideID, "clientId": client, "driverId": driver,
		"driverName": "Test Driver", "status": "accepted", "vehicleType": "sedan",
		"origin":            map[string]any{"latitude": 12.1, "longitude": -86.2, "address": "private"},
		"extraDestinations": []map[string]any{{"lat": 12.12, "lng": -86.22, "address": "private"}},
		"destination":       map[string]any{"latitude": 12.15, "longitude": -86.25, "address": "private"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := tripRef.Collection("locations").Doc(driver).Set(ctx, map[string]any{
		"latitude": 12.13, "longitude": -86.23, "updatedAt": time.Now(),
	}); err != nil {
		t.Fatal(err)
	}
	svc := NewService(pool, firestoreClient, "")

	// El doc id vivo (firebase_ride_id) es el que llega del app — debe resolver.
	out, err := svc.CreateShareCode(ctx, client, liveID, 24)
	if err != nil {
		t.Fatalf("firebase_ride_id debe resolver al viaje: %v", err)
	}
	code, ok := out["code"].(string)
	if !ok || len(code) != 22 {
		t.Fatalf("se esperaba código opaco base64url de 22 caracteres, recibió %#v", out["code"])
	}
	if _, err := base64.RawURLEncoding.DecodeString(code); err != nil {
		t.Fatalf("código no es base64url: %v", err)
	}
	if strings.Contains(code, liveID) || strings.Contains(code, rideID) {
		t.Fatal("el código no debe contener IDs del viaje")
	}
	var storedHash string
	var storedRideID string
	if err := pool.QueryRow(ctx,
		`SELECT code_hash, ride_id::text FROM public.ride_share_codes WHERE code_hash = $1`,
		hashShareCode(code)).Scan(&storedHash, &storedRideID); err != nil {
		t.Fatalf("no se guardó hash del código: %v", err)
	}
	if storedHash == code || storedRideID != rideID {
		t.Fatalf("mapeo inesperado codeHash=%q rideID=%q", storedHash, storedRideID)
	}
	publicSnap, err := firestoreClient.Collection(fs.ColPublicRideTracking).Doc(code).Get(ctx)
	if err != nil {
		t.Fatal(err)
	}
	publicData := publicSnap.Data()
	if publicData["status"] != "accepted" || publicData["vehicleType"] != "sedan" ||
		publicData["location"] == nil || publicData["route"] == nil ||
		publicData["driver"].(map[string]any)["licenseNumber"] != testLicense ||
		publicData["vehicle"].(map[string]any)["plate"] != testPlate {
		t.Fatalf("public tracking document incomplete: %#v", publicData)
	}
	for _, privateField := range []string{"rideId", "clientId", "driverId", "firebaseRideId"} {
		if _, exists := publicData[privateField]; exists {
			t.Fatalf("private field %q leaked: %#v", privateField, publicData)
		}
	}
	publicResponse, err := svc.PublicTracking(ctx, code)
	if err != nil || publicResponse["vehicleType"] != "sedan" {
		t.Fatalf("public HTTP lookup didn't resolve share document: data=%#v err=%v", publicResponse, err)
	}

	// El uuid SQL sigue autorizando (pantallas/driver que ya lo tienen).
	if _, err := svc.CreateShareCode(ctx, client, rideID, 24); err != nil {
		t.Fatalf("uuid SQL debe autorizar: %v", err)
	}

	// Un ajeno al viaje sigue recibiendo 403 aunque conozca ambos ids.
	if _, err := svc.CreateShareCode(ctx, "stranger", rideID, 24); !errors.Is(err, apperr.ErrForbidden) {
		t.Fatalf("no participante con uuid: %v", err)
	}
	if _, err := svc.CreateShareCode(ctx, "stranger", liveID, 24); !errors.Is(err, apperr.ErrForbidden) {
		t.Fatalf("no participante con live id: %v", err)
	}
}
