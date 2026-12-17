package projections

import (
	"context"
	"errors"
	"time"

	"cloud.google.com/go/firestore"
	"github.com/rundi/functions-v2/internal/fs"
	"github.com/rundi/functions-v2/internal/rideshare"
)

func syncPublicRideTracking(ctx context.Context, c *firestore.Client, liveID string, trip map[string]any) error {
	shares, err := c.Collection(fs.ColRideShareCodes).
		Where("liveId", "==", liveID).
		Where("expiresAt", ">", time.Now()).
		Documents(ctx).GetAll()
	if err != nil {
		return errors.New("list public ride shares")
	}
	if len(shares) == 0 {
		return nil
	}

	now := time.Now()
	batch := c.Batch()
	for _, share := range shares {
		code := share.Ref.ID
		mapping := share.Data()
		expiresAt, ok := mapping["expiresAt"].(time.Time)
		if !ok || !expiresAt.After(now) {
			continue
		}
		driverID, _ := trip["driverId"].(string)
		status, _ := trip["status"].(string)
		location, err := currentDriverLocation(ctx, c, liveID, driverID, status)
		if err != nil {
			return err
		}
		identity := rideshare.PublicIdentity{}
		if publicIdentity, ok := mapping["publicIdentity"].(map[string]any); ok {
			identity.LicenseNumber, _ = publicIdentity["licenseNumber"].(string)
			identity.VehiclePlate, _ = publicIdentity["vehiclePlate"].(string)
		}
		mappingRef := c.Collection(fs.ColRideShareCodes).Doc(code)
		publicRef := c.Collection(fs.ColPublicRideTracking).Doc(code)
		batch.Set(mappingRef, map[string]any{
			"driverId": driverID,
			"status":   status,
		}, firestore.MergeAll)
		batch.Set(publicRef,
			rideshare.PublicDocument(trip, location, identity, expiresAt, now),
			firestore.MergeAll)
	}
	if _, err := batch.Commit(ctx); err != nil {
		return errors.New("sync public ride shares")
	}
	return nil
}

func currentDriverLocation(ctx context.Context, c *firestore.Client, liveID, driverID, status string) (map[string]any, error) {
	switch status {
	case "accepted", "driver_on_route", "driver_arrived", "in_progress":
	default:
		return nil, nil
	}
	if driverID == "" {
		return nil, nil
	}
	snap, err := c.Collection(fs.ColTripsLive).Doc(liveID).
		Collection("locations").Doc(driverID).Get(ctx)
	if err != nil {
		return nil, errors.New("read current share location")
	}
	if !snap.Exists() {
		return nil, nil
	}
	return snap.Data(), nil
}
