import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useKeepAwake } from 'expo-keep-awake';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Linking,
  ScrollView,
  Animated,
  AppState,
  Platform,
  useWindowDimensions,
} from 'react-native';
import { LoadingIcon } from '../../components/ui/LoadingIcon';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import FloatingCompass from '../../components/driver/FloatingCompass';
import alertService from '../../services/notification/alertService';
import { useTheme } from '../../hooks/shared/theme/useTheme';
import { MapSkeleton } from '../../components/ui/SkeletonLoader';
import DynamicMap from '../../components/map/DynamicMap';
import { useAuth } from '../../hooks/shared/auth/useAuth';
import { useVoiceAssistant } from '../../context/VoiceAssistantContext';
import { useLocation, DRIVER_LOCATION_OPTIONS } from '../../hooks/shared/location/useLocation';
import { useChat } from '../../hooks/shared/chat/useChat';
import { RideProgressIndicator } from '../../components/shared/RideProgressIndicator';
import ridesService from '../../services/ride/ridesService';
import { extractVehicleTypeFromInfo, ensureVehicleIconSource } from '../../utils/driver/vehicleIcons';
import { getCrewRoleForRide, shouldShowSeparateCrewMarkers } from '../../utils/driver/designatedCrew';
import { fetchClientProfile, ClientProfile } from '../../services/user/clientProfilesService';
import { useTranslation } from 'react-i18next';
import SupportChatShortcut from '../../components/shared/SupportChatShortcut';
import {
  haversineDistanceMeters,
  computeTotalDistanceKm,
  fetchOsrmRoute,
} from '../../utils/ride/rideTrackingHelpers';
import { useRideData } from '../../hooks/shared/ride/useRideData';
import { useCollapsiblePanel } from '../../hooks/shared/ride/useCollapsiblePanel';
import { useRideCancellation } from '../../hooks/shared/ride/useRideCancellation';
import backgroundLocationService from '../../services/map/backgroundLocationService';
import firebaseTrackingService from '../../services/ride/firebaseTrackingService';
import { devRideTrackingStage } from '../../utils/devWriteMetrics';
import { ActiveRideSheetHeader } from '../../components/driver/ActiveRide/ActiveRideSheetHeader';
import { ActiveRideAddressesCard } from '../../components/driver/ActiveRide/ActiveRideAddressesCard';
import { ActiveRideCTAButtons } from '../../components/driver/ActiveRide/ActiveRideCTAButtons';
import { DesignatedDriverEvidenceModal } from '../../components/driver/ActiveRide/DesignatedDriverEvidenceModal';
import { RideVerificationCodeModal } from '../../components/driver/ActiveRide/RideVerificationCodeModal';
import inspectionsService from '../../services/driver/inspectionsService';
import { NavigationBanner } from '../../components/driver/ActiveRide/Nav/NavigationBanner';
import { NavigationAppSelector } from '../../components/driver/ActiveRide/Nav/NavigationAppSelector';
import { NavigationStatusBar } from '../../components/driver/ActiveRide/Nav/NavigationStatusBar';
import { useTurnByTurnNavigation } from '../../hooks/driver/ActiveRide/useTurnByTurnNavigation';
import type { NavVoiceCue } from '../../hooks/driver/ActiveRide/useTurnByTurnNavigation';
import {
  maneuverFallbackEs,
  maneuverTextKey,
} from '../../utils/navigation/maneuverIcons';
import { DRIVER_CANCELED_REASON } from '../../utils/ride/cancellationReason';

interface RouteParams {
  rideId: string;
}

export default function ActiveRideScreen({ route, navigation }: any) {
  const { rideId } = route.params as RouteParams;
  useKeepAwake(undefined, { suppressDeactivateWarnings: true });
  const { colors } = useTheme();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const { isDark } = useTheme();
  const styles = useMemo(() => createStyles(colors, insets, isDark), [colors, insets, isDark]);
  const { user } = useAuth();
  const { settings: voiceSettings, speak: speakVoice, stopCategory: stopVoiceCategory } = useVoiceAssistant();
  const { coords } = useLocation(DRIVER_LOCATION_OPTIONS);
  const driverDisplayName = useMemo(
    () =>
      (typeof user?.name === 'string' && user.name?.trim().length ? user.name.trim() : null) ||
      (typeof user?.email === 'string' ? user.email : null) ||
      t('driver.activeRide.labels.driverFallback'),
    [user?.name, user?.email, t]
  );
  const { messages } = useChat(rideId, user?.id || '', driverDisplayName);
  const {
    ride,
    loading,
    loadError,
    normalizedStatus,
    paymentMethod,
    finalFare,
    isAccepted,
    isDriverOnRoute,
    isDriverArrived,
    isInProgress,
    isCompleted,
    isCanceled,
    isPendingPayment,
    refreshStatus,
  } = useRideData(rideId, t('driver.activeRide.alerts.rideNotFound'));
  const [updating, setUpdating] = useState(false);
  const [showDesignatedEvidenceModal, setShowDesignatedEvidenceModal] = useState(false);
  const [showVerificationModal, setShowVerificationModal] = useState(false);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [inspectionCompletedLocally, setInspectionCompletedLocally] = useState(false);
  const pendingVerificationRef = useRef(false);
  const verificationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isDesignatedRide = String(ride?.rideType ?? ride?.ride_type ?? '').toLowerCase() === 'designated_driver';
  const hasDesignatedEvidence = inspectionCompletedLocally || (
    ride?.vehicleInspection?.completed === true && ride?.vehicleInspection?.documentsConfirmed === true
  );
  const [routePolyline, setRoutePolyline] = useState<any[]>([]);
  const [pickupLegPolyline, setPickupLegPolyline] = useState<any[]>([]);
  const [stopsLegPolyline, setStopsLegPolyline] = useState<any[]>([]);
  const [recenterTarget, setRecenterTarget] = useState<{ latitude: number; longitude: number } | null>(null);
  const [clientProfile, setClientProfile] = useState<ClientProfile | null>(null);
  const [voicePaused, setVoicePaused] = useState(false);
  const [navMode, setNavMode] = useState(false);
  const [navigationSelectorStep, setNavigationSelectorStep] = useState<'apps' | 'googleMaps' | null>(null);
  const [progressNow, setProgressNow] = useState(() => Date.now());
  const lastRideAnnouncedRef = useRef<string | null>(null);
  const handledCancellationRef = useRef(false);
  const lastMessageIdSpokenRef = useRef<string | null>(null);
  const messagesInitializedRef = useRef(false);
  const lastRouteFetchRef = useRef<{ signature: string; time: number; point: { lat: number; lng: number } | null } | null>(null);
  const coordsRef = useRef(coords);
  useEffect(() => {
    coordsRef.current = coords;
  }, [coords]);

  const handleCompassPress = useCallback(() => {
    const current = coordsRef.current;
    if (!current) return;
    setRecenterTarget({ latitude: current.latitude, longitude: current.longitude });
  }, []);

  useEffect(() => {
    pendingVerificationRef.current = false;
    if (verificationTimerRef.current) clearTimeout(verificationTimerRef.current);
    setInspectionCompletedLocally(false);
    setShowDesignatedEvidenceModal(false);
    return () => {
      pendingVerificationRef.current = false;
      if (verificationTimerRef.current) clearTimeout(verificationTimerRef.current);
    };
  }, [rideId]);

  const formatCurrency = useCallback(
    (value?: number | null) =>
      t('driver.activeRide.labels.currency', { amount: Math.round(value ?? 0) }),
    [t],
  );

  const formatEstimatedMinutes = useCallback(
    (minutes?: number | null) =>
      t('driver.activeRide.labels.estimatedMinutes', { minutes: Math.max(0, Math.ceil(minutes ?? 0)) }),
    [t],
  );

  const formatEstimatedDistance = useCallback(
    (kilometers?: number | null) =>
      t('driver.activeRide.labels.estimatedDistance', {
        distance: (kilometers ?? 0).toFixed(1),
      }),
    [t],
  );

  const resolvedClientName = useMemo(
    () => clientProfile?.fullName || ride?.clientName || t('driver.activeRide.labels.clientFallback'),
    [clientProfile?.fullName, ride?.clientName, t],
  );

  const resolvedClientInitial = useMemo(() => {
    const value = resolvedClientName?.trim?.();
    return value && value.length > 0
      ? value.charAt(0).toUpperCase()
      : t('driver.activeRide.labels.initialFallback');
  }, [resolvedClientName, t]);

  // Bottom sheet state
  const minPanelHeight = 320 + Math.max(0, insets.bottom - 12);
  const { isPanelExpanded: panelExpanded, togglePanel, panelHeight, panHandlers } = useCollapsiblePanel({
    initialExpanded: true,
    minHeight: minPanelHeight,
    maxHeight: Math.max(minPanelHeight, Math.min(540, windowHeight - insets.top - 12)),
    useAnimatedHeight: true,
  });

  // Estado legible del viaje
  const getStatusLabel = useCallback(
    (status: string): string =>
      t(`driver.activeRide.status.${status}`, {
        defaultValue: t('driver.activeRide.status.default'),
      }),
    [t],
  );

  useEffect(() => {
    if (!isInProgress) {
      return;
    }
    const id = setInterval(() => {
      setProgressNow(Date.now());
    }, 20000);
    return () => {
      clearInterval(id);
    };
  }, [isInProgress]);

  // Tracking por viaje: mientras el viaje está vivo la app debe publicar la
  // posición en activeRides/{rideId}/driverLocation además del shard global
  // (driverLocationsByArea). El escritor foreground siempre queda habilitado;
  // el gate compartido evita duplicar entregas del task nativo.
  const rideLive = isAccepted || isDriverOnRoute || isDriverArrived || isInProgress || isPendingPayment;
  useEffect(() => {
    if (!rideId || !rideLive || !user?.id) return;
    let foregroundInterval: ReturnType<typeof setInterval> | null = null;
    let includeDriverLive = false;
    let disposed = false;

    const publishRideLocation = () => {
      const c = coordsRef.current;
      if (!c) return;
      void firebaseTrackingService
        .updateRideTracking(rideId, {
          driverLocation: {
            latitude: c.latitude,
            longitude: c.longitude,
            speed: c.speed ?? undefined,
            heading: c.heading ?? undefined,
            accuracy: c.accuracy ?? undefined,
            timestamp: c.timestamp ?? Date.now(),
          },
        })
        .catch(() => {});
    };

    const publishDriverLive = () => {
      const c = coordsRef.current;
      if (!c) return;
      void firebaseTrackingService
        .updateDriverLocation(user.id, {
          latitude: c.latitude,
          longitude: c.longitude,
          speed: c.speed ?? undefined,
          heading: c.heading ?? undefined,
          accuracy: c.accuracy ?? undefined,
        })
        .catch(() => {});
    };

    (async () => {
      try {
        const active = await backgroundLocationService.isTrackingActive();
        if (disposed) return;
        if (active) {
          devRideTrackingStage('tracking_already_active');
          await backgroundLocationService.updateTrackingRideId(rideId, 'captain');
        } else {
          const started = await backgroundLocationService.startBackgroundLocationTracking(
            user.id,
            'driver',
            rideId,
          );
          devRideTrackingStage(started ? 'tracking_started' : 'tracking_fallback');
          includeDriverLive = !started;
        }
        if (disposed) return;
        publishRideLocation();
        if (includeDriverLive) publishDriverLive();
        foregroundInterval = setInterval(() => {
          if (AppState.currentState !== 'active') return;
          if (includeDriverLive) publishDriverLive();
          publishRideLocation();
        }, 8000);
      } catch (error) {
        devRideTrackingStage('tracking_setup_failed');
        console.warn('[ActiveRide] No se pudo vincular el viaje al tracking:', error);
      }
    })();
    return () => {
      disposed = true;
      if (foregroundInterval) clearInterval(foregroundInterval);
      // No detenemos el tracking global (proximidad/disponibilidad del
      // conductor): solo desvinculamos el rideId para que deje de escribir en
      // el nodo del viaje y evitar permission_denied tras el archivado.
      void backgroundLocationService.updateTrackingRideId(null);
    };
  }, [rideId, rideLive, user?.id]);

  useEffect(() => {
    return () => {
      stopVoiceCategory('navigation');
      stopVoiceCategory('status');
    };
  }, [stopVoiceCategory]);

  // Cargar perfil del cliente
  useEffect(() => {
    if (!ride?.clientId) return;

    let cancelled = false;

    const loadProfile = async () => {
      try {
        const profile = await fetchClientProfile(ride.clientId, rideId);
        if (!cancelled && profile) {
          setClientProfile(profile);
        }
      } catch (error) {
        console.warn(t('driver.activeRide.alerts.clientProfileError'), error);
      }
    };

    loadProfile();

    return () => {
      cancelled = true;
    };
  }, [ride?.clientId]);

  const getAddressForSpeech = useCallback(
    (
      source?: {
        address?: string;
        lat?: number;
        lng?: number;
        latitude?: number;
        longitude?: number;
      },
    ) => {
      if (!source) return null;
      if (source.address && typeof source.address === 'string') {
        return source.address;
      }
      const lat = source.lat ?? source.latitude;
      const lng = source.lng ?? source.longitude;
      if (typeof lat === 'number' && typeof lng === 'number') {
        return t('driver.activeRide.voice.coords', {
          lat: lat.toFixed(4),
          lng: lng.toFixed(4),
        });
      }
      return null;
    },
    [t],
  );

  const dynamicProgress = useMemo(() => {
    if (!isInProgress || !ride) {
      return 0;
    }

    let estimatedDistanceM: number | null = null;
    if (typeof ride.estimatedDistance === 'number' && Number.isFinite(ride.estimatedDistance) && ride.estimatedDistance > 0) {
      estimatedDistanceM = ride.estimatedDistance;
    } else {
      const totalKm = computeTotalDistanceKm(ride);
      if (typeof totalKm === 'number' && Number.isFinite(totalKm) && totalKm > 0) {
        estimatedDistanceM = totalKm * 1000;
      }
    }

    const destLat = ride?.destination?.lat ?? ride?.destination?.latitude;
    const destLng = ride?.destination?.lng ?? ride?.destination?.longitude;

    let remainingDistanceM: number | null = null;
    if (
      coords &&
      typeof coords.latitude === 'number' &&
      typeof coords.longitude === 'number' &&
      typeof destLat === 'number' &&
      typeof destLng === 'number'
    ) {
      remainingDistanceM = haversineDistanceMeters(
        coords.latitude,
        coords.longitude,
        destLat,
        destLng,
      );
    }

    let distanceProgress: number | null = null;
    if (estimatedDistanceM && remainingDistanceM !== null) {
      distanceProgress = 1 - remainingDistanceM / estimatedDistanceM;
    }

    let estimatedDurationSec: number | null = null;
    if (typeof ride.estimatedDuration === 'number' && Number.isFinite(ride.estimatedDuration) && ride.estimatedDuration > 0) {
      estimatedDurationSec = ride.estimatedDuration;
    }

    let startedAtMs: number | null = null;
    const startedAtValue = ride.startedAt;
    if (typeof startedAtValue === 'number' && Number.isFinite(startedAtValue)) {
      startedAtMs = startedAtValue;
    } else if (startedAtValue && typeof startedAtValue === 'object') {
      if (typeof startedAtValue._seconds === 'number') {
        startedAtMs = startedAtValue._seconds * 1000;
      } else if (typeof startedAtValue.seconds === 'number') {
        startedAtMs = startedAtValue.seconds * 1000;
      }
    }

    let durationProgress: number | null = null;
    if (estimatedDurationSec && startedAtMs) {
      const elapsedSec = Math.max(0, (progressNow - startedAtMs) / 1000);
      durationProgress = elapsedSec / estimatedDurationSec;
    }

    let combined = 0;
    if (distanceProgress !== null && durationProgress !== null) {
      combined = (distanceProgress + durationProgress) / 2;
    } else if (distanceProgress !== null) {
      combined = distanceProgress;
    } else if (durationProgress !== null) {
      combined = durationProgress;
    }

    let percent = Math.min(Math.max(combined * 100, 0), 100);

    if (
      percent >= 95 &&
      remainingDistanceM !== null &&
      remainingDistanceM > 2000 &&
      estimatedDurationSec &&
      startedAtMs
    ) {
      const elapsedSec = Math.max(0, (progressNow - startedAtMs) / 1000);
      if (elapsedSec > estimatedDurationSec) {
        percent = Math.max(percent - 10, 0);
      }
    }

    return percent;
  }, [isInProgress, ride, coords?.latitude, coords?.longitude, haversineDistanceMeters, computeTotalDistanceKm, progressNow]);

  const announceRideSummary = useCallback(
    (force = false) => {
      if (!voiceSettings.enabled || !ride) return;
      if (voicePaused && !force) return;

      const originSpeech =
        getAddressForSpeech(ride.origin) || t('driver.activeRide.voice.originFallback');
      const destinationSpeech =
        getAddressForSpeech(ride.destination) ||
        t('driver.activeRide.voice.destinationFallback');
      const netPrice = Math.round(Number(ride?.finalFare || ride?.estimatedPrice || 0));
      const totalKm = computeTotalDistanceKm(ride);
      const distanceSpeech =
        typeof totalKm === 'number' && Number.isFinite(totalKm)
          ? t('driver.activeRide.voice.totalDistance', { distance: totalKm.toFixed(1) })
          : null;
      const signature = rideId;

      if (!force && lastRideAnnouncedRef.current === signature) {
        return;
      }

      lastRideAnnouncedRef.current = signature;

      const parts: string[] = [];
      parts.push(t('driver.activeRide.voice.origin', { origin: originSpeech }));
      parts.push(t('driver.activeRide.voice.destination', { destination: destinationSpeech }));
      parts.push(t('driver.activeRide.voice.netFare', { amount: netPrice }));
      if (distanceSpeech) parts.push(distanceSpeech);
      speakVoice(`${parts.join('. ')}.`, 'navigation', undefined, true);
    },
    [
      voiceSettings.enabled,
      ride,
      voicePaused,
      getAddressForSpeech,
      computeTotalDistanceKm,
      rideId,
      speakVoice,
      t,
    ],
  );

  useEffect(() => {
    if (!voiceSettings.enabled || !ride) {
      if (!voiceSettings.enabled) {
        lastRideAnnouncedRef.current = null;
      }
      return;
    }

    if (voicePaused) {
      return;
    }

    announceRideSummary();
  }, [voiceSettings.enabled, ride, voicePaused, announceRideSummary]);

  const handleVoiceToggle = useCallback(() => {
    if (voicePaused) {
      setVoicePaused(false);
      announceRideSummary(true);
      return;
    }

    setVoicePaused(true);
    stopVoiceCategory('navigation');
    stopVoiceCategory('status');
  }, [voicePaused, stopVoiceCategory, announceRideSummary]);

  useEffect(() => {
    if (!messages || messages.length === 0) {
      return;
    }

    const latestMessage = messages[messages.length - 1];

    if (!messagesInitializedRef.current) {
      messagesInitializedRef.current = true;
      lastMessageIdSpokenRef.current = latestMessage?.id ?? null;
      return;
    }

    if (!latestMessage || latestMessage.isOwn) {
      return;
    }

    if (lastMessageIdSpokenRef.current === latestMessage.id) {
      return;
    }

    lastMessageIdSpokenRef.current = latestMessage.id;

    const trimmedMessage = typeof latestMessage.message === 'string' ? latestMessage.message.trim() : '';
    if (trimmedMessage.length === 0) {
      return;
    }

    if (!voiceSettings.enabled || voicePaused) {
      return;
    }

    speakVoice(
      t('driver.activeRide.voice.messagePrefix', { message: trimmedMessage }),
      'status',
      undefined,
      true,
    );
  }, [messages, rideId, voiceSettings.enabled, voicePaused, speakVoice, t]);

  // Construir ruta real (OSRM) en tramos:
  // conductor → recogida (morado, solo mientras va al punto),
  // recogida/conductor → paradas (naranja, solo si hay destinos extra),
  // última parada/recogida → destino (azul)
  useEffect(() => {
    if (!ride) return;

    const toPoint = (lat?: number, lng?: number) =>
      typeof lat === 'number' && typeof lng === 'number' && !Number.isNaN(lat) && !Number.isNaN(lng)
        ? { latitude: lat, longitude: lng }
        : null;

    const headingToPickup =
      normalizedStatus === 'accepted' ||
      normalizedStatus === 'driver_on_route' ||
      normalizedStatus === 'driver_arrived';

    const driverPoint =
      coords && typeof coords.latitude === 'number' && typeof coords.longitude === 'number'
        ? { latitude: coords.latitude, longitude: coords.longitude }
        : null;

    const originPoint = toPoint(
      ride.origin?.lat || ride.origin?.latitude,
      ride.origin?.lng || ride.origin?.longitude,
    );
    const destinationPoint = toPoint(
      ride.destination?.lat || ride.destination?.latitude,
      ride.destination?.lng || ride.destination?.longitude,
    );
    const stopPoints: Array<{ latitude: number; longitude: number }> = (
      Array.isArray(ride?.extraDestinations) ? ride.extraDestinations : []
    )
      .map((stop: any) => toPoint(stop?.lat || stop?.latitude, stop?.lng || stop?.longitude))
      .filter(Boolean);

    // Punto donde arranca la porción "viaje del cliente": la recogida mientras
    // va al punto, el conductor una vez el viaje está en progreso.
    const anchorPoint = headingToPickup ? originPoint : driverPoint;
    const hasStops = stopPoints.length > 0;

    // Tramo de paradas: ancla → parada 1 → … → parada N (naranja)
    const stopsLegPoints =
      hasStops && anchorPoint ? [anchorPoint, ...stopPoints] : [];

    // Tramo final: última parada (o ancla sin paradas) → destino (azul)
    const tripStart = hasStops ? stopPoints[stopPoints.length - 1] : anchorPoint;
    const tripPoints =
      tripStart && destinationPoint ? [tripStart, destinationPoint] : [];

    // Throttle: el GPS emite cada ~2.5s/5m — 3 llamadas OSRM por tick serían
    // ruido puro. Solo refetcheamos si cambió la ruta (estado/paradas/extremos),
    // el conductor se movió ≥40 m desde el último fetch, o pasaron ≥60 s.
    const signature = JSON.stringify({
      s: normalizedStatus,
      o: originPoint,
      d: destinationPoint,
      stops: stopPoints,
      hasDriver: !!driverPoint,
    });
    const prevFetch = lastRouteFetchRef.current;
    const now = Date.now();
    const movedM =
      driverPoint && prevFetch?.point
        ? haversineDistanceMeters(
            prevFetch.point.lat,
            prevFetch.point.lng,
            driverPoint.latitude,
            driverPoint.longitude,
          )
        : Number.POSITIVE_INFINITY;
    if (
      prevFetch &&
      prevFetch.signature === signature &&
      movedM < 40 &&
      now - prevFetch.time < 60_000
    ) {
      return;
    }
    lastRouteFetchRef.current = {
      signature,
      time: now,
      point: driverPoint ? { lat: driverPoint.latitude, lng: driverPoint.longitude } : null,
    };

    let cancelled = false;
    const loadRoutes = async () => {
      const [pickupPoly, stopsPoly, tripPoly] = await Promise.all([
        headingToPickup && driverPoint && originPoint
          ? fetchOsrmRoute([driverPoint, originPoint])
          : Promise.resolve([]),
        stopsLegPoints.length >= 2 ? fetchOsrmRoute(stopsLegPoints) : Promise.resolve([]),
        fetchOsrmRoute(tripPoints),
      ]);
      if (cancelled) return;
      setPickupLegPolyline(pickupPoly);
      setStopsLegPolyline(stopsPoly);
      setRoutePolyline(tripPoly);
    };

    loadRoutes();
    return () => {
      cancelled = true;
    };
  }, [ride, coords?.latitude, coords?.longitude, normalizedStatus]);

  // Punto de navegación actual: hacia la recogida mientras va por el cliente,
  // hacia la primera parada/destino una vez iniciado el viaje.
  const navTarget = useMemo(() => {
    const toPoint = (p: any) =>
      p && typeof (p.lat ?? p.latitude) === 'number' && typeof (p.lng ?? p.longitude) === 'number'
        ? { lat: (p.lat ?? p.latitude) as number, lng: (p.lng ?? p.longitude) as number }
        : null;
    const destination = toPoint(ride?.destination);
    if (isAccepted || isDriverOnRoute || isDriverArrived) {
      return toPoint(ride?.origin) ?? destination;
    }
    if (isInProgress) {
      const stops = Array.isArray(ride?.extraDestinations) ? ride.extraDestinations : [];
      const firstStop = stops.map(toPoint).find(Boolean) ?? null;
      return firstStop ?? destination;
    }
    return destination;
  }, [
    ride?.origin,
    ride?.destination,
    ride?.extraDestinations,
    isAccepted,
    isDriverOnRoute,
    isDriverArrived,
    isInProgress,
  ]);

  const navTargetPoint = useMemo(
    () => (navTarget ? { latitude: navTarget.lat, longitude: navTarget.lng } : null),
    [navTarget],
  );

  const handleNavVoiceCue = useCallback(
    (cue: NavVoiceCue) => {
      if (!voiceSettings.enabled || voicePaused) return;
      const streetSuffix = cue.step?.streetName
        ? t('driver.activeRide.nav.onStreet', {
            street: cue.step.streetName,
            defaultValue: 'en {{street}}',
          })
        : '';
      const stepInstruction = cue.step
        ? `${t(maneuverTextKey(cue.step), { defaultValue: maneuverFallbackEs(cue.step) })}${streetSuffix ? ` ${streetSuffix}` : ''}`
        : '';
      let text: string;
      if (cue.kind === 'rerouted') {
        text = t('driver.activeRide.nav.voiceRerouted', { defaultValue: 'Ruta recalculada' });
      } else if (cue.kind === 'arrived') {
        text = t('driver.activeRide.nav.voiceArrived', { defaultValue: 'Has llegado a tu destino' });
      } else if (cue.kind === 'now') {
        text = t('driver.activeRide.nav.voiceNow', {
          instruction: stepInstruction,
          defaultValue: '{{instruction}} ahora',
        });
      } else {
        text = t('driver.activeRide.nav.voiceApproach', {
          distance: Math.max(10, Math.round(cue.distanceM / 10) * 10),
          instruction: stepInstruction,
          defaultValue: 'En {{distance}} metros, {{instruction}}',
        });
      }
      speakVoice(text, 'navigation', undefined, true);
    },
    [voiceSettings.enabled, voicePaused, speakVoice, t],
  );

  const nav = useTurnByTurnNavigation({
    active: navMode,
    coords,
    target: navTargetPoint,
    onVoiceCue: handleNavVoiceCue,
  });

  // Salir del modo navegación cuando el viaje deja de ser conducible.
  useEffect(() => {
    if (navMode && (isCompleted || isCanceled || isPendingPayment)) {
      setNavMode(false);
    }
  }, [navMode, isCompleted, isCanceled, isPendingPayment]);

  const navArrivalLabel = useMemo(
    () =>
      new Date(Date.now() + nav.remainingDurationSec * 1000).toLocaleTimeString(undefined, {
        hour: 'numeric',
        minute: '2-digit',
      }),
    [nav.remainingDurationSec],
  );

  // Handlers
  const handleCallClient = () => {
    if (ride?.clientPhone) {
      Linking.openURL(`tel:${ride.clientPhone}`);
    }
  };

  const handleOpenChat = () => {
    navigation.navigate('Chat', {
      rideId,
      otherUserId: ride?.clientId,
      otherUserName: resolvedClientName,
    });
  };

  const handleNavigate = () => {
    if (!navTarget) return;
    setNavigationSelectorStep('apps');
  };

  const handleOpenGoogleMapsApp = () => {
    if (!navTarget) return;
    const { lat, lng } = navTarget;
    setNavigationSelectorStep(null);
    const url =
      `https://www.google.com/maps/dir/?api=1` +
      `&destination=${encodeURIComponent(`${lat},${lng}`)}` +
      '&travelmode=driving&dir_action=navigate';
    void Linking.openURL(url);
  };

  const handleOpenWaze = () => {
    if (!navTarget) return;
    const { lat, lng } = navTarget;
    setNavigationSelectorStep(null);
    const url = `waze://?ll=${lat},${lng}&navigate=yes`;
    Linking.canOpenURL(url).then((supported) => {
      Linking.openURL(supported ? url : `https://www.waze.com/ul?ll=${lat},${lng}`);
    });
  };

  const handleSelectInRundi = () => {
    setNavigationSelectorStep(null);
    setNavMode(true);
  };

  const handleMarkDriverArrived = async () => {
    try {
      setUpdating(true);
      if (isAccepted) {
        try {
          await ridesService.markDriverOnRoute(rideId);
        } catch (error: any) {
          if (error?.response?.status !== 409) throw error;
          const status = await refreshStatus();
          if (['driver_arrived', 'in_progress', 'pending_payment', 'completed'].includes(status)) return;
          if (status !== 'driver_on_route') throw error;
        }
      }
      await ridesService.markDriverArrived(rideId);
      await refreshStatus().catch(() => {});
    } catch (error: any) {
      if (error?.response?.status === 409) {
        try {
          const status = await refreshStatus();
          if (['driver_arrived', 'in_progress', 'pending_payment', 'completed'].includes(status)) return;
        } catch {
          // Keep the original error if the authoritative status is unavailable.
        }
      }
      alertService.showErrorAlert(t('driver.activeRide.alerts.arriveError'));
    } finally {
      setUpdating(false);
    }
  };

  const handleStartRide = async () => {
    if (isDesignatedRide && !hasDesignatedEvidence) {
      try {
        setUpdating(true);
        const inspection = await inspectionsService.getInspectionByRideId(rideId);
        const complete = inspection?.driver_id === user?.id &&
          inspection?.documents_confirmed === true &&
          !!inspection?.insurance_document_photo && !!inspection?.registration_document_photo &&
          !!inspection?.vehicle_front_photo && !!inspection?.vehicle_rear_photo &&
          !!inspection?.interior_front_photo && !!inspection?.interior_rear_photo;
        if (!complete) {
          setShowDesignatedEvidenceModal(true);
          return;
        }
        setInspectionCompletedLocally(true);
      } catch (error: any) {
        console.warn('[designated evidence] inspection lookup failed', { status: error?.response?.status, message: error?.message });
        alertService.showErrorAlert(t('driver.activeRide.evidence.lookupError'));
        return;
      } finally {
        setUpdating(false);
      }
    }

    setVerificationError(null);
    setShowVerificationModal(true);
  };

  const handleSubmitPickupCode = async (code: string) => {
    try {
      setUpdating(true);
      setVerificationError(null);
      await ridesService.updateRideStatus(rideId, 'in_progress', { pickupCode: code });
      setShowVerificationModal(false);
    } catch (error: any) {
      const message = String(error?.message || '');
      if (/incorrect|incorrecto/i.test(message)) {
        setVerificationError(t('driver.activeRide.verification.incorrectCode'));
      } else if (/requiere|required|código/i.test(message)) {
        setVerificationError(t('driver.activeRide.verification.requiredCode'));
      } else {
        setVerificationError(message || t('driver.activeRide.alerts.startRideError'));
      }
    } finally {
      setUpdating(false);
    }
  };

  const handleCompleteRide = async () => {
    try {
      setUpdating(true);
      const startedAtValue = ride?.startedAt;
      const startedAtMs =
        typeof startedAtValue === 'number'
          ? startedAtValue
          : typeof startedAtValue?._seconds === 'number'
            ? startedAtValue._seconds * 1000
            : typeof startedAtValue?.seconds === 'number'
              ? startedAtValue.seconds * 1000
              : null;
      const totalKm = computeTotalDistanceKm(ride);
      await ridesService.updateRideStatus(rideId, 'pending_payment', {
        finalFare: ride?.finalFare || ride?.estimatedPrice,
        // Métricas reales del viaje para el registro en PostgreSQL (best-effort)
        actualDistance:
          typeof totalKm === 'number' && Number.isFinite(totalKm) && totalKm > 0
            ? Math.round(totalKm * 1000)
            : undefined,
        actualDuration: startedAtMs ? Math.max(0, Date.now() - startedAtMs) : undefined,
      });
      navigation.replace('PaymentConfirmation', {
        rideId,
        amount: ride?.finalFare || ride?.estimatedPrice,
        clientName: ride?.clientName || t('driver.activeRide.labels.clientFallback'),
        paymentMethod: paymentMethod as 'cash' | 'card',
      });
    } catch (error: any) {
      alertService.showErrorAlert(error.message || t('driver.activeRide.alerts.completeRideError'));
    } finally {
      setUpdating(false);
    }
  };

  const { isCancellingRide, cancelButtonScale, handleCancelRide } = useRideCancellation({
    rideId,
    cancelReason: DRIVER_CANCELED_REASON,
    cancelOptions: { canceledBy: 'driver' },
    canCancel: !isCompleted && !isCanceled,
    cannotCancelTitle: t('driver.activeRide.alerts.cannotCancelTitle'),
    cannotCancelMessage: t('driver.activeRide.alerts.cannotCancelMessage'),
    confirmTitle: t('driver.activeRide.alerts.cancelRideTitle'),
    confirmMessage: t('driver.activeRide.alerts.cancelRideMessage'),
    confirmLabel: t('driver.activeRide.alerts.cancelRideConfirm'),
    continueLabel: t('driver.activeRide.alerts.cancelRideKeep'),
    cancelErrorLabel: t('driver.activeRide.alerts.cancelRideError'),
    onSuccess: async () => {
      setUpdating(true);
      handledCancellationRef.current = true;
      navigation.reset({
        index: 0,
        routes: [{ name: 'DriverHome' }],
      });
      setUpdating(false);
    },
  });

  const statusAccent = useMemo(() => {
    switch (normalizedStatus) {
      case 'accepted':
      case 'driver_on_route':
        return colors.secondary;
      case 'driver_arrived':
        return colors.warning;
      case 'in_progress':
        return colors.success;
      case 'pending_payment':
        return colors.warning;
      default:
        return colors.textSecondary;
    }
  }, [normalizedStatus, colors]);

  const paymentLabel = useMemo(() => {
    if (paymentMethod === 'cash') return t('driver.activeRide.labels.paymentCash');
    if (paymentMethod === 'card') return t('driver.activeRide.labels.paymentCard');
    return null;
  }, [paymentMethod, t]);

  // Solo el monto: la tarifa es lo único que nunca debe truncarse en el meta row
  // (el estado lo refuerza el CTA, el método lo dice el chip de pago).
  const fareDisplay = useMemo(
    () => formatCurrency(ride?.finalFare || ride?.estimatedPrice || 0),
    [ride?.finalFare, ride?.estimatedPrice, formatCurrency],
  );

  const ctaMeta = useMemo(() => {
    const show =
      (isAccepted || isDriverOnRoute || isDriverArrived || isInProgress) &&
      !isCompleted &&
      !isCanceled;

    let key = 'markArrived';
    let icon: 'near-me' | 'flag' | 'check-circle' = 'near-me';
    let onPress: () => void | Promise<void> = handleMarkDriverArrived;
    if (isInProgress) {
      key = 'completeRide';
      icon = 'check-circle';
      onPress = handleCompleteRide;
    } else if (isDriverArrived) {
      key = 'startRide';
      icon = 'flag';
      onPress = handleStartRide;
    }

    return {
      show,
      label: t(`driver.activeRide.cta.${key}${updating ? 'Pending' : ''}`),
      icon,
      onPress,
    };
  }, [
    isAccepted,
    isDriverOnRoute,
    isDriverArrived,
    isDesignatedRide,
    hasDesignatedEvidence,
    handleMarkDriverArrived,
    isInProgress,
    isCompleted,
    isCanceled,
    updating,
    ride,
    t,
  ]);

  useEffect(() => {
    if (!ride || handledCancellationRef.current || isCancellingRide) {
      return;
    }

    const status = (ride?.status ?? ride?.state ?? '').toString().toLowerCase();
    if (status !== 'canceled') {
      return;
    }

    const canceledBy = (ride?.canceledBy ?? ride?.cancelledBy ?? '').toString().toLowerCase();
    handledCancellationRef.current = true;
    const canceledTitle = t('driver.activeRide.alerts.canceledTitle');
    const message =
      canceledBy === 'driver'
        ? t('driver.activeRide.alerts.canceledByDriverMessage')
        : t('driver.activeRide.alerts.canceledByClientMessage');

    alertService.showInfoAlert(canceledTitle, message, () => {
      navigation.reset({
        index: 0,
        routes: [{ name: 'DriverHome' }],
      });
    });
  }, [ride, isCancellingRide, navigation]);

  if (loading || !ride) {
    return (
      <View style={styles.loadingContainer}>
        <LoadingIcon size={32} color={colors.primary} />
        <Text style={[styles.loadingText, { color: colors.text }]}>
          {loading
            ? t('driver.activeRide.loader.loadingDetails')
            : t('driver.activeRide.loader.waitingData')}
        </Text>
      </View>
    );
  }

  const crewRole = getCrewRoleForRide(ride, user?.id);
  const showCrewMarkers = crewRole === 'captain' && shouldShowSeparateCrewMarkers(ride);
  const captainVehicleIcon = showCrewMarkers
    ? ensureVehicleIconSource(ride?.designatedDriverVehicle || 'auto')
    : ensureVehicleIconSource(extractVehicleTypeFromInfo(user));
  const followerLocation = ride?.follower?.location;
  const followerMarkers = showCrewMarkers && followerLocation
    ? [{
        id: 'crew-follower',
        latitude: followerLocation.latitude,
        longitude: followerLocation.longitude,
        heading: followerLocation.heading ?? undefined,
        vehicleIconSource: ensureVehicleIconSource(extractVehicleTypeFromInfo(user) || 'auto'),
      }]
    : [];

  return (
    <View style={styles.container}>
      {/* Mapa a pantalla completa */}
      <View style={styles.mapContainer}>
        {coords ? (
          <DynamicMap
            latitude={coords.latitude}
            longitude={coords.longitude}
            allowRouteZoomOut
            scrollEnabled={!navMode}
            zoomEnabled={!navMode}
            autoFitEnabled={!navMode}
            fitEdgePadding={{
              top: 100,
              left: 60,
              right: 60,
              bottom: Math.min(windowHeight - 180, (panelExpanded ? Math.max(minPanelHeight, Math.min(540, windowHeight - insets.top - 12)) : minPanelHeight) + 16),
            }}
            showMarker={!navMode}
            showUserLocation
            navigationMarker={navMode}
            userLocation={navMode ? { latitude: coords.latitude, longitude: coords.longitude } : undefined}
            markerPosition={{ latitude: coords.latitude, longitude: coords.longitude }}
            markerType="car"
            markerVehicleIconSource={captainVehicleIcon}
            markerVehicleHeading={typeof coords.heading === 'number' && Number.isFinite(coords.heading) ? coords.heading : undefined}
            cameraTarget={
              navMode
                ? {
                    latitude: coords.latitude,
                    longitude: coords.longitude,
                    heading: nav.camera?.heading ?? (typeof coords.heading === 'number' && coords.heading >= 0 ? coords.heading : 0),
                    pitch: 52,
                    zoom: 17.4,
                    durationMs: 900,
                  }
                : recenterTarget
            }
            nearbyDrivers={navMode ? [] : followerMarkers}
            originMarker={!navMode && (isAccepted || isDriverOnRoute || isDriverArrived) && ride?.origin ? {
              latitude: ride.origin.lat || ride.origin.latitude,
              longitude: ride.origin.lng || ride.origin.longitude,
            } : undefined}
            destinationMarker={!navMode && ride?.destination ? {
              latitude: ride.destination.lat || ride.destination.latitude,
              longitude: ride.destination.lng || ride.destination.longitude,
            } : undefined}
            extraStopMarkers={
              !navMode && Array.isArray(ride?.extraDestinations)
                ? ride!.extraDestinations.map((stop: any, idx: number) => ({
                    latitude: stop?.lat || stop?.latitude,
                    longitude: stop?.lng || stop?.longitude,
                    index: idx + 1,
                    title: t('common.mapPins.extraStop', { index: idx + 1 }),
                    label: stop?.address || undefined,
                  }))
                : []
            }
            originTitle={t('common.mapPins.origin')}
            destinationTitle={t('common.mapPins.destination')}
            originLabel={ride?.origin?.address}
            destinationLabel={ride?.destination?.address}
            showPinBubbles={!navMode}
            routeCoordinates={navMode ? nav.route?.coords ?? [] : routePolyline}
            routeColor={navMode ? '#1BD7E2' : undefined}
            secondaryRouteCoordinates={navMode ? [] : pickupLegPolyline}
            secondaryRouteColor={colors.SecondBorder}
            tertiaryRouteCoordinates={navMode ? [] : stopsLegPolyline}
            tertiaryRouteColor={colors.warning}
          />
        ) : (
          <MapSkeleton />
        )}
      </View>

      {navigationSelectorStep ? (
        <NavigationAppSelector
          step={navigationSelectorStep}
          onClose={() => setNavigationSelectorStep(null)}
          onSelectGoogleMaps={() => setNavigationSelectorStep('googleMaps')}
          onSelectWaze={handleOpenWaze}
          onSelectInRundi={handleSelectInRundi}
          onSelectGoogleMapsApp={handleOpenGoogleMapsApp}
        />
      ) : null}

      {navMode && nav.banner ? (
        <NavigationBanner banner={nav.banner} t={t} style={styles.navBanner} />
      ) : null}

      {!navMode && (
        <FloatingCompass
          heading={coords?.heading}
          onPress={handleCompassPress}
          style={styles.compass}
        />
      )}

      {/* Bottom Sheet Colapsable */}
      {navMode ? (
        <NavigationStatusBar
          remainingMin={nav.remainingDurationSec / 60}
          distanceKm={nav.remainingDistanceM / 1000}
          arrivalLabel={navArrivalLabel}
          routeStatus={nav.status}
          speedKmh={nav.speedKmh}
          onExit={() => {
            if (coords) setRecenterTarget({ latitude: coords.latitude, longitude: coords.longitude });
            setNavMode(false);
          }}
          ctaLabel={ctaMeta.show ? ctaMeta.label : undefined}
          ctaIcon={ctaMeta.icon}
          primaryColor={colors.primary}
          ctaLoading={updating}
          onCTAPress={ctaMeta.show ? ctaMeta.onPress : undefined}
          onCancelPress={handleCancelRide}
          cancelLoading={isCancellingRide}
          t={t}
          style={styles.navStatusBar}
        />
      ) : (
      <Animated.View style={[styles.bottomSheet, { height: panelHeight }]}>
        {/* Grabber */}
        <View {...panHandlers}>
          <TouchableOpacity
            style={styles.grabber}
            onPress={togglePanel}
            activeOpacity={0.8}
            accessibilityRole="button"
            accessibilityState={{ expanded: panelExpanded }}
            accessibilityLabel={t('driver.activeRide.accessibility.togglePanel')}
          >
            <View style={styles.grabberBar} />
          </TouchableOpacity>
        </View>

        {/* Header Compacto */}
        <ActiveRideSheetHeader
          clientPhotoUrl={clientProfile?.photoUrl}
          clientInitial={resolvedClientInitial}
          clientName={resolvedClientName}
          fareLabel={fareDisplay}
          statusLabel={getStatusLabel(normalizedStatus)}
          statusColor={statusAccent}
          paymentMethod={paymentMethod as 'cash' | 'card' | null}
          paymentLabel={paymentLabel}
          canCall={!!ride?.clientPhone}
          voicePaused={voicePaused}
          colors={colors}
          onOpenChat={handleOpenChat}
          onCallClient={handleCallClient}
          onToggleVoice={handleVoiceToggle}
          styles={styles}
          t={t}
        />

        {/* Contenido expandible */}
        {panelExpanded && (
          <ScrollView style={styles.sheetContent} showsVerticalScrollIndicator={false}>
            {/* Addresses Card */}
            <ActiveRideAddressesCard
              pickupLabel={t('driver.activeRide.labels.pickupLabel')}
              destinationLabel={t('driver.activeRide.labels.destinationLabel')}
              origin={ride?.origin}
              destination={ride?.destination}
              extraDestinations={ride?.extraDestinations}
              etaMinutesLabel={formatEstimatedMinutes((ride?.estimatedDuration || 0) / 60)}
              etaDistanceLabel={formatEstimatedDistance((ride?.estimatedDistance || 0) / 1000)}
              colors={colors}
              onNavigate={handleNavigate}
              styles={styles}
              t={t}
            />

            {/* Progreso */}
            {/* <View style={styles.progressIndicator}>
              <RideProgressIndicator
                progress={dynamicProgress}
                role="driver"
                rideStatus={ride.status}
                paymentMethod={paymentMethod as 'cash' | 'card'}
              />
            </View> */}

            {/* CTA Dinámico */}
            <ActiveRideCTAButtons
              show={ctaMeta.show}
              ctaLabel={ctaMeta.label}
              ctaIcon={ctaMeta.icon}
              updating={updating}
              isCancellingRide={isCancellingRide}
              cancelButtonScale={cancelButtonScale}
              colors={colors}
              onCTAPress={ctaMeta.onPress}
              onCancelRide={handleCancelRide}
              styles={styles}
              t={t}
            />

            <SupportChatShortcut
              style={{ marginTop: 16, marginHorizontal: 0 }}
              rideId={rideId}
              initialCategory="service"
              initialTitle={t('driver.activeRide.support.title')}
              label={t('driver.activeRide.support.label')}
              description={t('driver.activeRide.support.description')}
            />
          </ScrollView>
        )}

        {/* Acciones visibles en modo colapsado */}
        {!panelExpanded && (
          <View style={styles.collapsedActions}>
            <ActiveRideCTAButtons
              show={ctaMeta.show}
              ctaLabel={ctaMeta.label}
              ctaIcon={ctaMeta.icon}
              updating={updating}
              isCancellingRide={isCancellingRide}
              cancelButtonScale={cancelButtonScale}
              colors={colors}
              onCTAPress={ctaMeta.onPress}
              onCancelRide={handleCancelRide}
              styles={styles}
              t={t}
            />
          </View>
        )}
      </Animated.View>
      )}

      <DesignatedDriverEvidenceModal
        visible={showDesignatedEvidenceModal}
        rideId={rideId}
        driverId={user?.id || ''}
        onClose={() => {
          setShowDesignatedEvidenceModal(false);
          if (Platform.OS !== 'ios' && pendingVerificationRef.current) {
            verificationTimerRef.current = setTimeout(() => {
              if (pendingVerificationRef.current) {
                pendingVerificationRef.current = false;
                setVerificationError(null);
                setShowVerificationModal(true);
              }
            }, 350);
          }
        }}
        onDismiss={() => {
          if (pendingVerificationRef.current) {
            pendingVerificationRef.current = false;
            setVerificationError(null);
            setShowVerificationModal(true);
          }
        }}
        onCompleted={() => {
          setInspectionCompletedLocally(true);
          pendingVerificationRef.current = true;
        }}
        onCancelRide={handleCancelRide}
      />

      <RideVerificationCodeModal
        visible={showVerificationModal}
        loading={updating}
        error={verificationError}
        onClose={() => setShowVerificationModal(false)}
        onSubmit={handleSubmitPickupCode}
      />
    </View>
  );
}

const createStyles = (colors: any, insets: { top: number; bottom: number }, isDark: boolean) => StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  mapContainer: {
    flex: 1,
    width: '100%',
  },
  compass: {
    top: insets.top + 12,
    right: 16,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: colors.background,
  },
  loadingText: {
    marginTop: 16,
    fontSize: 15,
    textAlign: 'center',
  },
  navBanner: {
    position: 'absolute',
    top: insets.top + 12,
    left: 16,
    right: 16,
    zIndex: 30,
  },
  navStatusBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingBottom: Math.max(8, insets.bottom),
    zIndex: 30,
  },
  bottomSheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: colors.card,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 16,
    paddingBottom: Math.max(12, insets.bottom),
    elevation: 12,
    boxShadow: '0px -4px 16px rgba(0, 0, 0, 0.18)',
  },
  grabber: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    paddingVertical: 10,
  },
  grabberBar: {
    width: 36,
    height: 5,
    borderRadius: 3,
    backgroundColor: colors.border,
  },
  sheetHeader: {
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  headerTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    marginRight: 10,
  },
  clientPhoto: {
    width: 44,
    height: 44,
    borderRadius: 22,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: `${colors.primary}33`,
  },
  clientInitial: {
    fontSize: 18,
    fontWeight: '700',
  },
  headerText: {
    flex: 1,
    gap: 6,
  },
  clientName: {
    fontSize: 16,
    fontWeight: '600',
  },
  headerRight: {
    flexDirection: 'row',
    gap: 8,
  },
  headerAction: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.surface,
    borderWidth: 0.1,
    borderColor: colors.border,
    justifyContent: 'center',
    alignItems: 'center',
  },
  headerActionActive: {
    backgroundColor: `${colors.primary}1F`,
    borderColor: `${colors.primary}4D`,
  },
  statusChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 0.1,
    alignSelf: 'flex-start',
    maxWidth: '100%',
    flexShrink: 1,
    minWidth: 0,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statusChipText: {
    fontSize: 12,
    fontWeight: '600',
    flexShrink: 1,
  },
  fareStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    marginTop: 12,
    backgroundColor: colors.surface2,
    borderRadius: 14,
    borderWidth: 0.1,
    borderColor: colors.border,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  fareText: {
    fontSize: 20,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
    flexShrink: 0,
  },
  paymentChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 0.1,
    borderColor: colors.border,
    flexShrink: 0,
  },
  paymentChipText: {
    fontSize: 16,
    fontWeight: '600',
  },
  sheetContent: {
    flex: 1,
    paddingTop: 14,
  },
  routeCard: {
    backgroundColor: colors.surface,
    borderRadius: 16,
    borderWidth: 0.1,
    borderColor: colors.border,
    padding: 16,
    marginBottom: 12,
  },
  routeRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    minHeight: 44,
  },
  routeIconCol: {
    width: 24,
    alignItems: 'center',
  },
  routeLine: {
    width: 2,
    flex: 1,
    minHeight: 6,
    backgroundColor: colors.border,
  },
  routeLineHidden: {
    backgroundColor: 'transparent',
  },
  routeDot: {
    width: 12,
    height: 12,
    borderRadius: 6,
  },
  routeTextCol: {
    flex: 1,
    paddingLeft: 14,
    justifyContent: 'center',
    paddingVertical: 2,
  },
  locationLabel: {
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    color: colors.textTertiary,
    marginBottom: 2,
  },
  locationAddress: {
    fontSize: 15,
    lineHeight: 21,
    fontWeight: '500',
    color: colors.text,
  },
  routeFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 14,
    paddingTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  etaGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  etaCaption: {
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    color: colors.textTertiary,
  },
  etaValue: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.text,
    fontVariant: ['tabular-nums'],
  },
  navigateButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: isDark ? '#4e8f2f' : colors.success,
    height: 42,
    paddingHorizontal: 16,
    borderRadius: 12,
  },
  navigateButtonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  progressIndicator: {
    marginBottom: 10,
    marginHorizontal: 2,
  },
  primaryButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 54,
    borderRadius: 16,
    backgroundColor: colors.primary,
    marginBottom: 6,
    elevation: 3,
    boxShadow: '0px 3px 6px rgba(0, 0, 0, 0.15)',
  },
  primaryButtonText: {
    color: '#1C1917',
    fontWeight: '700',
    fontSize: 16,
  },
  cancelGhost: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.error,
    gap: 6,
    height: 46,
    borderRadius: 12,
    marginBottom: 8,
  },
  cancelGhostText: {
    fontSize: 15,
    fontWeight: '600',
    color: '#FFFFFF',
  },
  collapsedActions: {
    paddingTop: 12,
    paddingBottom: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  buttonDisabled: {
    opacity: 0.6,
  },
});
