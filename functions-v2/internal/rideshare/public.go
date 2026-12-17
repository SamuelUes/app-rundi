package rideshare

import (
	"math"
	"time"
)

type PublicIdentity struct {
	LicenseNumber string
	VehiclePlate  string
}

// PublicDocument builds the allowlisted Firestore document for one share code.
func PublicDocument(
	trip, location map[string]any,
	identity PublicIdentity,
	expiresAt, now time.Time,
) map[string]any {
	status, _ := trip["status"].(string)
	name, _ := trip["driverName"].(string)
	var driver any
	if name != "" || identity.LicenseNumber != "" {
		var publicName, licenseNumber any
		if name != "" {
			publicName = name
		}
		if identity.LicenseNumber != "" {
			licenseNumber = identity.LicenseNumber
		}
		driver = map[string]any{
			"name":          publicName,
			"licenseNumber": licenseNumber,
		}
	}

	var vehicle any
	if identity.VehiclePlate != "" {
		vehicle = map[string]any{"plate": identity.VehiclePlate}
	}

	vehicleType, _ := trip["vehicleType"].(string)
	route := map[string]any{
		"origin":      point(trip["origin"]),
		"waypoints":   waypoints(trip["extraDestinations"]),
		"destination": point(trip["destination"]),
	}
	var publicLocation any
	var updatedAt any
	if isTrackable(status) && location != nil {
		if loc, at, ok := freshLocation(location, now); ok {
			publicLocation = loc
			updatedAt = at
		}
	}

	return map[string]any{
		"status":      status,
		"driver":      driver,
		"vehicle":     vehicle,
		"vehicleType": vehicleType,
		"route":       route,
		"location":    publicLocation,
		"updatedAt":   updatedAt,
		"expiresAt":   expiresAt,
	}
}

func isTrackable(status string) bool {
	switch status {
	case "accepted", "driver_on_route", "driver_arrived", "in_progress":
		return true
	default:
		return false
	}
}

func freshLocation(location map[string]any, now time.Time) (map[string]any, time.Time, bool) {
	latitude, latOK := number(location["latitude"])
	longitude, lngOK := number(location["longitude"])
	updatedAt, timeOK := location["updatedAt"].(time.Time)
	if !latOK || !lngOK || !timeOK ||
		math.IsNaN(latitude) || math.IsInf(latitude, 0) ||
		math.IsNaN(longitude) || math.IsInf(longitude, 0) ||
		latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 ||
		now.Sub(updatedAt) > 90*time.Second || updatedAt.Sub(now) > 30*time.Second {
		return nil, time.Time{}, false
	}
	result := map[string]any{"latitude": latitude, "longitude": longitude}
	if heading, ok := number(location["heading"]); ok && heading >= 0 && heading < 360 {
		result["heading"] = heading
	}
	return result, updatedAt, true
}

func point(value any) map[string]any {
	m, ok := value.(map[string]any)
	if !ok {
		return nil
	}
	lat, latOK := number(m["latitude"])
	if !latOK {
		lat, latOK = number(m["lat"])
	}
	lng, lngOK := number(m["longitude"])
	if !lngOK {
		lng, lngOK = number(m["lng"])
	}
	if !latOK || !lngOK || math.IsNaN(lat) || math.IsInf(lat, 0) ||
		math.IsNaN(lng) || math.IsInf(lng, 0) ||
		lat < -90 || lat > 90 || lng < -180 || lng > 180 {
		return nil
	}
	return map[string]any{"latitude": lat, "longitude": lng}
}

func waypoints(value any) []map[string]any {
	result := make([]map[string]any, 0)
	switch values := value.(type) {
	case []any:
		for _, item := range values {
			if p := point(item); p != nil {
				result = append(result, p)
			}
		}
	case []map[string]any:
		for _, item := range values {
			if p := point(item); p != nil {
				result = append(result, p)
			}
		}
	}
	return result
}

func number(value any) (float64, bool) {
	switch n := value.(type) {
	case float64:
		return n, true
	case float32:
		return float64(n), true
	case int:
		return float64(n), true
	case int32:
		return float64(n), true
	case int64:
		return float64(n), true
	default:
		return 0, false
	}
}
