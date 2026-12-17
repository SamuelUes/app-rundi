import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import mapsService from '../../../services/map/mapsService';
import type { NearbyPlace } from '../../../services/map/googleMapsService';
import alertService from '../../../services/notification/alertService';
import { formatCoords, isValidCoordLocal, metersBetween, parseCoordsText, type Coords } from '../../../utils/geo/rideCoords';
import { checkLocationAllowed, type LocationValidationResult } from '../../../utils/geo/locationValidation';
import {
  loadRecentLocations,
  pushRecentLocation,
  saveRecentLocations,
  type RecentLocationKind,
  type RecentLocationsStore,
} from '../../../utils/ride/recentLocations';
import type { TFunction } from 'i18next';
import type { SearchRideState } from './useSearchRideState';

const DEFAULT_FALLBACK_COORDS = { latitude: 12.1364, longitude: -86.2514 };
const REGION_IDLE_DELAY_MS = 900;
const CURRENT_LOCATION_SNAP_METERS = 100;
const PLACE_NAME_SNAP_METERS = 75;

type MapSelectionState =
  | 'origin'
  | 'destination'
  | 'extra-new'
  | { type: 'extra-edit'; index: number }
  | null;

interface DefaultLabels {
  origin: string;
  destination: string;
  locationFallback: string;
  currentLocation: string;
  myLocation: string;
  service: string;
}

interface RecomputeRouteFn {
  (
    overrideOrigin?: Coords | null,
    overrideDestination?: Coords | null,
    overrideStops?: Array<{ address: string; coords: Coords | null }>,
  ): Promise<void>;
}

export function useSearchRideLocation(
  state: SearchRideState,
  userId: string | undefined,
  coords: Coords | null,
  defaultLabels: DefaultLabels,
  tr: (path: string, options?: Record<string, any>) => string,
  recomputeRouteWith: RecomputeRouteFn,
) {
  const {
    origin, setOrigin,
    destination, setDestination,
    originCoords, setOriginCoords,
    destinationCoords, setDestinationCoords,
    extraDestinations, setExtraDestinations,
    originServiceAreaId, setOriginServiceAreaId,
    destinationServiceAreaId, setDestinationServiceAreaId,
    manualOriginDraft, setManualOriginDraft,
    manualOriginAddress, setManualOriginAddress,
    manualOriginLoading, setManualOriginLoading,
    manualOriginDragging, setManualOriginDragging,
    manualDestinationDraft, setManualDestinationDraft,
    manualDestinationLoading, setManualDestinationLoading,
    manualDestinationDragging, setManualDestinationDragging,
    extraStopSelectionLoading, setExtraStopSelectionLoading,
    hasManualOriginOverride, setHasManualOriginOverride,
    hasPinnedOrigin, setHasPinnedOrigin,
    cameraTarget, setCameraTarget,
    mapSelectionMode, setMapSelectionMode,
    setRecentOriginLocations,
    setRecentDestinationLocations,
  } = state;

  const locationValidationCacheRef = useRef<Record<string, LocationValidationResult>>({});

  // v2: ubicación manual del cliente es local (AsyncStorage) — ver useClientLocation.
  const [savedLocation, setSavedLocation] = useState<any>(null);
  useEffect(() => {
    if (!userId) return;
    let mounted = true;
    import('@react-native-async-storage/async-storage').then(({ default: AsyncStorage }) =>
      AsyncStorage.getItem(`clientLocation:${userId}`),
    ).then((raw) => {
      if (mounted && raw) setSavedLocation(JSON.parse(raw));
    }).catch(() => {});
    return () => {
      mounted = false;
    };
  }, [userId]);

  const ensureLocationAllowed = useCallback(
    async (coordsToCheck: Coords): Promise<LocationValidationResult> => {
      return checkLocationAllowed(
        coordsToCheck,
        locationValidationCacheRef.current,
        tr('alerts.serviceValidationFailed'),
      );
    },
    [tr],
  );

  const validateLocationForContext = useCallback(
    async (coordsToCheck: Coords, context: 'origin' | 'destination' | 'stop') => {
      const validation = await ensureLocationAllowed(coordsToCheck);
      if (!validation.allowed) {
        alertService.showInfoAlert(
          tr('alerts.unavailableZoneTitle'),
          validation.message || tr('alerts.unavailableZoneMessage'),
        );
        return null;
      }
      if (context === 'origin') {
        setOriginServiceAreaId(validation.serviceAreaId ?? null);
      } else if (context === 'destination') {
        setDestinationServiceAreaId(validation.serviceAreaId ?? null);
      }
      return validation;
    },
    [ensureLocationAllowed, tr],
  );

  // Historial local por campo: últimas 5 ubicaciones de origen y de
  // destino, persistidas en AsyncStorage por usuario. Se alimenta de
  // cualquier selección (sugerencia, guardada, pin o tap en mapa).
  const recentStoreRef = useRef<RecentLocationsStore>({ origin: [], destination: [] });
  useEffect(() => {
    if (!userId) return;
    let mounted = true;
    loadRecentLocations(userId).then((store) => {
      if (!mounted) return;
      recentStoreRef.current = store;
      setRecentOriginLocations(store.origin);
      setRecentDestinationLocations(store.destination);
    });
    return () => {
      mounted = false;
    };
  }, [userId, setRecentOriginLocations, setRecentDestinationLocations]);

  const rememberRecentLocation = useCallback(
    (
      target: 'origin' | 'destination' | 'new-stop' | number,
      label: string,
      coordsValue: Coords | null,
    ) => {
      if (!coordsValue) return;
      const kind: RecentLocationKind = target === 'origin' ? 'origin' : 'destination';
      const next = pushRecentLocation(recentStoreRef.current[kind], { label, coords: coordsValue });
      recentStoreRef.current = { ...recentStoreRef.current, [kind]: next };
      if (kind === 'origin') setRecentOriginLocations(next);
      else setRecentDestinationLocations(next);
      if (userId) void saveRecentLocations(userId, recentStoreRef.current);
    },
    [userId, setRecentOriginLocations, setRecentDestinationLocations],
  );

  const manualOriginAddressRef = useRef(manualOriginAddress);
  useEffect(() => {
    manualOriginAddressRef.current = manualOriginAddress;
  }, [manualOriginAddress]);

  // Etiqueta preferida para la ubicación guardada: el nombre almacenado si
  // no es texto de coordenadas ("12.12141, -86.25242"); "Ubicación actual"
  // si el punto coincide con el GPS; o las coords formateadas como
  // provisional (luego se resuelve un nombre coloquial).
  const savedOriginLabel = useCallback(
    (point: Coords): string => {
      const raw = typeof savedLocation?.address === 'string' ? savedLocation.address.trim() : '';
      if (raw && !parseCoordsText(raw)) return raw;
      if (coords && metersBetween(coords, point) <= CURRENT_LOCATION_SNAP_METERS) {
        return defaultLabels.currentLocation;
      }
      return formatCoords(point);
    },
    [savedLocation?.address, coords, defaultLabels.currentLocation],
  );

  // Cuando la ubicación guardada solo trae coordenadas, resuelve un nombre
  // coloquial (lugar cercano → reverse geocode). Solo aplica el resultado si
  // el label sigue siendo el provisional, para no pisar una selección
  // posterior del usuario.
  const resolveColloquialOriginLabel = useCallback(
    async (point: Coords, provisionalLabel: string) => {
      let friendly: string | null = null;
      try {
        const places = await mapsService.getNearbyPlaces(point);
        let nearest: NearbyPlace | null = null;
        let best = PLACE_NAME_SNAP_METERS;
        for (const place of places) {
          const dist = metersBetween(point, place);
          if (dist <= best) {
            nearest = place;
            best = dist;
          }
        }
        friendly = nearest?.name?.trim() || null;
      } catch {
        friendly = null;
      }
      if (!friendly) {
        const address = await mapsService.reverseGeocode(point).catch(() => null);
        friendly = address?.trim() || null;
      }
      if (!friendly) return;
      if (manualOriginAddressRef.current !== provisionalLabel) return;
      setOrigin(friendly);
      setManualOriginAddress(friendly);
    },
    [setOrigin, setManualOriginAddress],
  );

  // Initialize origin from saved location or GPS
  useEffect(() => {
    if (hasManualOriginOverride) return;

    if (savedLocation?.coords) {
      const firebaseCoords = {
        latitude: savedLocation.coords.latitude,
        longitude: savedLocation.coords.longitude,
      };
      const sameAsCurrent =
        originCoords &&
        Math.abs(originCoords.latitude - firebaseCoords.latitude) < 0.000001 &&
        Math.abs(originCoords.longitude - firebaseCoords.longitude) < 0.000001;
      const savedAddress = savedOriginLabel(firebaseCoords);
      const savedIsCoords = !!parseCoordsText(savedAddress);
      // Con coords iguales el label aún puede venir viejo (formatCoords del
      // efecto de borrador que corre antes de que llegue savedLocation).
      const labelOutOfSync =
        savedAddress !== manualOriginAddress &&
        (!savedIsCoords || !manualOriginAddress.trim() || !!parseCoordsText(manualOriginAddress));
      if (!sameAsCurrent || labelOutOfSync) {
        setOriginCoords(firebaseCoords);
        setOrigin(savedAddress);
        setManualOriginAddress(savedAddress);
        setManualOriginDraft(firebaseCoords);
        setHasPinnedOrigin(true);
        if (!sameAsCurrent) setCameraTarget(firebaseCoords);
        if (savedIsCoords) void resolveColloquialOriginLabel(firebaseCoords, savedAddress);
      }
      return;
    }

    if (!originCoords && coords) {
      const gpsCoords = { latitude: coords.latitude, longitude: coords.longitude };
      setOriginCoords(gpsCoords);
      setOrigin(defaultLabels.origin);
      setManualOriginAddress(defaultLabels.origin);
      setManualOriginDraft(gpsCoords);
      setHasPinnedOrigin(true);
      setCameraTarget(gpsCoords);
    }
  }, [coords, hasManualOriginOverride, originCoords, savedLocation, defaultLabels.origin, defaultLabels.currentLocation, manualOriginAddress, savedOriginLabel, resolveColloquialOriginLabel]);

  // Ensure manualOriginDraft has a base value
  useEffect(() => {
    const base = originCoords || savedLocation?.coords || coords;
    if (!manualOriginDraft && base) {
      setManualOriginDraft(base);
      if (!manualOriginAddress) {
        setManualOriginAddress(origin || savedOriginLabel(base));
      }
      if (!hasPinnedOrigin) {
        setHasPinnedOrigin(true);
      }
    }
  }, [originCoords, coords, manualOriginDraft, manualOriginAddress, origin, savedLocation?.coords, hasPinnedOrigin, savedOriginLabel]);

  // Destination selection mode: set initial draft once per entry.
  // No re-seedear mientras el usuario mueve el mapa: cada frame de pan
  // actualiza manualDestinationDraft con el centro y este efecto lo
  // restauraría al origen, produciendo un bucle ping-pong de setState
  // ("Maximum update depth exceeded").
  const destinationDraftSeededRef = useRef(false);
  useEffect(() => {
    if (mapSelectionMode === 'destination') {
      if (destinationDraftSeededRef.current) return;
      destinationDraftSeededRef.current = true;
      setManualDestinationDragging(false);
      const baseDestination =
        destinationCoords ?? manualOriginDraft ?? originCoords ?? coords ?? DEFAULT_FALLBACK_COORDS;
      if (!manualDestinationDraft || metersBetween(manualDestinationDraft, baseDestination) > 5) {
        setManualDestinationDraft(baseDestination);
      }
    } else {
      destinationDraftSeededRef.current = false;
      if (manualDestinationDragging) {
        setManualDestinationDragging(false);
      }
    }
  }, [mapSelectionMode, manualDestinationDraft, destinationCoords, manualOriginDraft, originCoords, coords, manualDestinationDragging]);

  const destinationPromptShownRef = useRef(false);
  const previousStopsCountRef = useRef(0);

  const promptDestinationSelection = useCallback(() => {
    if (destinationPromptShownRef.current) return;
    if (destination?.trim()?.length) return;
    destinationPromptShownRef.current = true;
    alertService.showInfoAlert(tr('alerts.destinationPromptTitle'), tr('alerts.destinationPromptMessage'));
  }, [destination, tr]);

  useEffect(() => {
    if (!destination && !destinationCoords) {
      destinationPromptShownRef.current = false;
    }
  }, [destination, destinationCoords]);

  useEffect(() => {
    const stopsWithCoords = extraDestinations.filter((stop) => !!stop.coords).length;
    if (stopsWithCoords > previousStopsCountRef.current && !destination && !destinationCoords) {
      promptDestinationSelection();
    }
    previousStopsCountRef.current = stopsWithCoords;
  }, [extraDestinations, destination, destinationCoords, promptDestinationSelection]);

  const applySelectionForTarget = useCallback(
    async (target: 'origin' | 'destination' | number | 'new-stop', label: string, coordsValue: Coords | null) => {
      if (!target) return;
      const sanitizedLabel = label.trim() || defaultLabels.locationFallback;

      if (target === 'origin') {
        if (!coordsValue) {
          alertService.showInfoAlert(tr('alerts.selectValidPointTitle'), tr('alerts.selectValidOriginMessage'));
          return;
        }
        const validation = await validateLocationForContext(coordsValue, 'origin');
        if (!validation) return;
        setOrigin(sanitizedLabel);
        setManualOriginAddress(sanitizedLabel);
        setManualOriginDraft(coordsValue);
        setOriginCoords(coordsValue);
        rememberRecentLocation('origin', sanitizedLabel, coordsValue);
        setHasPinnedOrigin(true);
        setHasManualOriginOverride(true);
        setCameraTarget(coordsValue);
        await recomputeRouteWith(coordsValue, undefined, undefined);
        return;
      }

      if (target === 'destination') {
        if (!coordsValue) {
          alertService.showInfoAlert(tr('alerts.selectValidPointTitle'), tr('alerts.selectValidDestinationMessage'));
          return;
        }
        const validation = await validateLocationForContext(coordsValue, 'destination');
        if (!validation) return;
        setDestination(sanitizedLabel);
        setDestinationCoords(coordsValue);
        setManualDestinationDraft(null);
        setManualDestinationLoading(false);
        setManualDestinationDragging(false);
        rememberRecentLocation('destination', sanitizedLabel, coordsValue);
        setCameraTarget(coordsValue);
        await recomputeRouteWith(undefined, coordsValue, undefined);
        return;
      }

      if (target === 'new-stop') {
        if (!isValidCoordLocal(coordsValue)) {
          alertService.showInfoAlert(tr('alerts.selectValidPointTitle'), tr('alerts.selectValidStopMessage'));
          return;
        }
        const safeCoords = coordsValue as Coords;
        const validation = await validateLocationForContext(safeCoords, 'stop');
        if (!validation) return;
        const nextStops = [...extraDestinations, { address: sanitizedLabel, coords: safeCoords }];
        setExtraDestinations(nextStops);
        rememberRecentLocation('destination', sanitizedLabel, safeCoords);
        setCameraTarget(safeCoords);
        await recomputeRouteWith(undefined, undefined, nextStops);
        return;
      }

      if (typeof target === 'number') {
        if (!isValidCoordLocal(coordsValue)) {
          alertService.showInfoAlert(tr('alerts.selectValidPointTitle'), tr('alerts.selectValidStopMessage'));
          return;
        }
        const safeCoords = coordsValue as Coords;
        const validation = await validateLocationForContext(safeCoords, 'stop');
        if (!validation) return;
        const nextStops = extraDestinations.map((stop, index) =>
          index === target ? { address: sanitizedLabel, coords: safeCoords } : stop,
        );
        setExtraDestinations(nextStops);
        rememberRecentLocation('destination', sanitizedLabel, safeCoords);
        setCameraTarget(safeCoords);
        await recomputeRouteWith(undefined, undefined, nextStops);
      }
    },
    [extraDestinations, rememberRecentLocation, recomputeRouteWith, validateLocationForContext, defaultLabels.locationFallback, tr],
  );

  const handleManualOriginDragStart = useCallback((startCoords: Coords) => {
    setManualOriginDragging(true);
    setManualOriginDraft((prev) => prev ?? startCoords);
  }, []);

  const handleManualOriginDragEnd = useCallback(
    async (newCoords: Coords) => {
      setManualOriginDraft(newCoords);
      setManualOriginDragging(false);
      setManualOriginLoading(true);
      setHasManualOriginOverride(true);
      try {
        const validation = await validateLocationForContext(newCoords, 'origin');
        if (!validation) return;
        const coordLabel = formatCoords(newCoords);
        let address: string | null = null;
        try {
          address = await mapsService.reverseGeocode(newCoords);
        } catch (reverseError) {
          console.warn('reverseGeocode origin (drag) failed', reverseError);
        }
        const displayAddress = address?.trim()?.length ? address : coordLabel;

        setManualOriginAddress(displayAddress);
        setOriginCoords(newCoords);
        setOrigin(displayAddress);
        rememberRecentLocation('origin', displayAddress, newCoords);
        setCameraTarget(newCoords);
        await recomputeRouteWith(newCoords, undefined, undefined);
        promptDestinationSelection();
      } catch (error) {
        console.warn('Manual origin geocode failed', error);
        const fallbackAddress = formatCoords(newCoords);
        setManualOriginAddress(fallbackAddress);
        setOriginCoords(newCoords);
        setOrigin(fallbackAddress);
        rememberRecentLocation('origin', fallbackAddress, newCoords);
        setCameraTarget(newCoords);
        await recomputeRouteWith(newCoords, undefined, undefined);
        promptDestinationSelection();
      } finally {
        setManualOriginLoading(false);
        setManualOriginDraft(null);
      }
    },
    [rememberRecentLocation, recomputeRouteWith, promptDestinationSelection, validateLocationForContext],
  );

  // Center-pin selection
  const lastAppliedOriginCenterRef = useRef<Coords | null>(null);
  const originCenterIdleTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastAppliedDestinationCenterRef = useRef<Coords | null>(null);
  const destinationCenterIdleTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastExtraCenterRef = useRef<Coords | null>(null);

  const clearOriginIdleTimeout = useCallback(() => {
    if (originCenterIdleTimeoutRef.current) {
      clearTimeout(originCenterIdleTimeoutRef.current);
      originCenterIdleTimeoutRef.current = null;
    }
  }, []);

  const clearDestinationIdleTimeout = useCallback(() => {
    if (destinationCenterIdleTimeoutRef.current) {
      clearTimeout(destinationCenterIdleTimeoutRef.current);
      destinationCenterIdleTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearOriginIdleTimeout();
      clearDestinationIdleTimeout();
    };
  }, [clearDestinationIdleTimeout, clearOriginIdleTimeout]);

  const handleRegionChangeCenter = useCallback(
    (center: Coords) => {
      if (mapSelectionMode === 'origin') {
        clearOriginIdleTimeout();
        setManualOriginDragging(true);
        setManualOriginDraft(center);
      } else if (mapSelectionMode === 'destination') {
        clearDestinationIdleTimeout();
        setManualDestinationDragging(true);
        setManualDestinationDraft(center);
      } else if (mapSelectionMode) {
        // Modos de parada extra: el pin central también está activo,
        // guardamos el último centro para la confirmación manual.
        lastExtraCenterRef.current = center;
      }
    },
    [clearDestinationIdleTimeout, clearOriginIdleTimeout, mapSelectionMode],
  );

  const applyCenterPinOrigin = useCallback(
    async (center: Coords) => {
      const last = lastAppliedOriginCenterRef.current;
      if (last && metersBetween(last, center) < 20) return;
      setManualOriginLoading(true);
      try {
        const validation = await validateLocationForContext(center, 'origin');
        if (!validation) return;
        const coordLabel = formatCoords(center);
        let address: string | null = null;
        try {
          address = await mapsService.reverseGeocode(center);
        } catch (reverseError) {
          console.warn('reverseGeocode origin (center pin) failed', reverseError);
        }
        const displayAddress = address?.trim()?.length ? address : coordLabel;

        setManualOriginAddress(displayAddress);
        setOriginCoords(center);
        setOrigin(displayAddress);
        setHasManualOriginOverride(true);
        rememberRecentLocation('origin', displayAddress, center);
        lastAppliedOriginCenterRef.current = center;
        await recomputeRouteWith(center, undefined, undefined);
        promptDestinationSelection();
      } catch (err) {
        console.warn('center-pin origin selection failed', err);
        const fallback = formatCoords(center);
        setManualOriginAddress(fallback);
        setOriginCoords(center);
        setOrigin(fallback);
        setHasManualOriginOverride(true);
        rememberRecentLocation('origin', fallback, center);
        await recomputeRouteWith(center, undefined, undefined);
        promptDestinationSelection();
      } finally {
        setManualOriginLoading(false);
        setMapSelectionMode(null);
        setManualOriginDraft(null);
        setHasPinnedOrigin(true);
        clearOriginIdleTimeout();
      }
    },
    [clearOriginIdleTimeout, rememberRecentLocation, recomputeRouteWith, promptDestinationSelection, validateLocationForContext],
  );

  const applyCenterPinDestination = useCallback(
    async (center: Coords) => {
      const last = lastAppliedDestinationCenterRef.current;
      if (last && metersBetween(last, center) < 20) return;
      setManualDestinationLoading(true);
      try {
        const coordLabel = formatCoords(center);
        let address: string | null = null;
        try {
          address = await mapsService.reverseGeocode(center);
        } catch (reverseError) {
          console.warn('reverseGeocode destination (center pin) failed', reverseError);
        }
        const displayAddress = address?.trim()?.length ? address : coordLabel;

        setDestination(displayAddress);
        setDestinationCoords(center);
        rememberRecentLocation('destination', displayAddress, center);
        lastAppliedDestinationCenterRef.current = center;
        await recomputeRouteWith(undefined, center, undefined);
      } catch (err) {
        console.warn('center-pin destination selection failed', err);
        const fallback = formatCoords(center);
        setDestination(fallback);
        setDestinationCoords(center);
        rememberRecentLocation('destination', fallback, center);
        await recomputeRouteWith(undefined, center, undefined);
      } finally {
        setManualDestinationLoading(false);
        setMapSelectionMode(null);
        setManualDestinationDraft(null);
        clearDestinationIdleTimeout();
      }
    },
    [clearDestinationIdleTimeout, rememberRecentLocation, recomputeRouteWith],
  );

  const handleRegionChangeCompleteCenter = useCallback(
    (center: Coords) => {
      if (mapSelectionMode === 'origin') {
        setManualOriginDragging(false);
        clearOriginIdleTimeout();
        originCenterIdleTimeoutRef.current = setTimeout(() => {
          void applyCenterPinOrigin(center);
        }, REGION_IDLE_DELAY_MS);
        return;
      }

      if (mapSelectionMode !== 'destination') return;
      setManualDestinationDragging(false);
      clearDestinationIdleTimeout();
      destinationCenterIdleTimeoutRef.current = setTimeout(() => {
        void applyCenterPinDestination(center);
      }, REGION_IDLE_DELAY_MS);
    },
    [applyCenterPinDestination, applyCenterPinOrigin, clearDestinationIdleTimeout, clearOriginIdleTimeout, mapSelectionMode],
  );

  // Confirmación manual del pin central: mismo flujo que el auto-idle,
  // pero inmediato — respaldo por si el gesto/idle no responde.
  // Definido más abajo (tras handleMapPress) para poder reutilizarlo
  // también en los modos de paradas extra.


  const handleMapPress = useCallback(
    async (event: { latitude: number; longitude: number }) => {
      if (mapSelectionMode === 'origin' || mapSelectionMode === 'destination') return;
      const selectedPoint: Coords = { latitude: event.latitude, longitude: event.longitude };
      const isExtraStopMode =
        mapSelectionMode === 'extra-new' ||
        (mapSelectionMode && typeof mapSelectionMode === 'object' && mapSelectionMode.type === 'extra-edit');

      if (isExtraStopMode) {
        setExtraStopSelectionLoading(true);
      }

      try {
        const address = (await mapsService.reverseGeocode(selectedPoint)) || formatCoords(selectedPoint);

        if (mapSelectionMode === 'extra-new') {
          await applySelectionForTarget('new-stop', address, selectedPoint);
          setMapSelectionMode(null);
          return;
        }

        if (mapSelectionMode && typeof mapSelectionMode === 'object' && mapSelectionMode.type === 'extra-edit') {
          await applySelectionForTarget(mapSelectionMode.index, address, selectedPoint);
          setMapSelectionMode(null);
          return;
        }

        if (!destinationCoords) {
          await applySelectionForTarget('destination', address, selectedPoint);
          return;
        }

        if (!originCoords) {
          await applySelectionForTarget('origin', address, selectedPoint);
          return;
        }

        const canAddExtraStop = extraDestinations.length < 3;
        if (canAddExtraStop) {
          await applySelectionForTarget('new-stop', address, selectedPoint);
        }
      } finally {
        if (isExtraStopMode) {
          setExtraStopSelectionLoading(false);
        }
      }
    },
    [mapSelectionMode, applySelectionForTarget, destinationCoords, originCoords, extraDestinations.length],
  );

  // Confirmación manual del pin central: mismo flujo que el auto-idle/tap,
  // pero inmediato — respaldo por si el gesto no responde.
  const confirmCenterPinSelection = useCallback(() => {
    if (mapSelectionMode === 'origin') {
      const center = manualOriginDraft ?? originCoords ?? coords;
      if (!center) return;
      setManualOriginDragging(false);
      clearOriginIdleTimeout();
      void applyCenterPinOrigin(center);
      return;
    }
    if (mapSelectionMode === 'destination') {
      const center =
        manualDestinationDraft ?? destinationCoords ?? manualOriginDraft ?? originCoords ?? coords;
      if (!center) return;
      setManualDestinationDragging(false);
      clearDestinationIdleTimeout();
      void applyCenterPinDestination(center);
      return;
    }
    if (mapSelectionMode) {
      const center = lastExtraCenterRef.current ?? manualOriginDraft ?? originCoords ?? coords;
      if (!center) return;
      void handleMapPress(center);
    }
  }, [
    mapSelectionMode,
    manualOriginDraft,
    manualDestinationDraft,
    originCoords,
    destinationCoords,
    coords,
    clearOriginIdleTimeout,
    clearDestinationIdleTimeout,
    applyCenterPinOrigin,
    applyCenterPinDestination,
    handleMapPress,
  ]);

  const manualOriginMarkerPosition = useMemo(() => {
    if (manualOriginDraft) return manualOriginDraft;
    if (originCoords) return originCoords;
    if (coords) return coords;
    return DEFAULT_FALLBACK_COORDS;
  }, [manualOriginDraft, originCoords, coords]);

  return {
    savedLocation,
    validateLocationForContext,
    rememberRecentLocation,
    applySelectionForTarget,
    handleManualOriginDragStart,
    handleManualOriginDragEnd,
    handleRegionChangeCenter,
    handleRegionChangeCompleteCenter,
    confirmCenterPinSelection,
    handleMapPress,
    manualOriginMarkerPosition,
    promptDestinationSelection,
  };
}
