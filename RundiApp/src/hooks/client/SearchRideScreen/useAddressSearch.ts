import { useCallback, useEffect, useRef, useState } from 'react';
import mapsService from '../../../services/map/mapsService';
import type { NearbyPlace } from '../../../services/map/googleMapsService';
import { normalizeSuggestion, type NormalizedSuggestion } from '../../../utils/ride/suggestions';
import {
  formatCoords,
  metersBetween,
  parseCoordsText,
  type Coords,
} from '../../../utils/geo/rideCoords';

const CURRENT_LOCATION_SNAP_METERS = 100;
const PLACE_NAME_SNAP_METERS = 75;

export function useAddressSearch(
  visible: boolean,
  query: string,
  coords: Coords | null | undefined,
  fallbackLabel: string,
  noResultsLabel: string,
  errorLabel: string,
  currentLocationLabel: string,
) {
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [searchResults, setSearchResults] = useState<NormalizedSuggestion[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const coordsResultCacheRef = useRef(new Map<string, NormalizedSuggestion>());

  useEffect(() => {
    if (!visible) {
      setDebouncedSearch('');
      coordsResultCacheRef.current.clear();
      return;
    }

    const handler = setTimeout(() => {
      setDebouncedSearch(query.trim());
    }, 450);

    return () => clearTimeout(handler);
  }, [query, visible]);

  // Entrada de coordenadas ("12.12654, -86.24640"): resuelve el punto a un
  // nombre coloquial (lugar cercano o dirección) en vez de ir a autocomplete,
  // que no entiende pares lat/lng y devolvía "Sin coincidencias".
  const buildCoordsSuggestion = useCallback(
    async (point: Coords): Promise<NormalizedSuggestion> => {
      const coordLabel = formatCoords(point);
      if (coords && metersBetween(coords, point) <= CURRENT_LOCATION_SNAP_METERS) {
        return {
          mainText: currentLocationLabel,
          secondaryText: coordLabel,
          fullText: currentLocationLabel,
          placeId: null,
          coords: point,
        };
      }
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
        if (nearest?.name?.trim()) {
          const name = nearest.name.trim();
          return {
            mainText: name,
            secondaryText: coordLabel,
            fullText: name,
            placeId: nearest.id ?? null,
            coords: point,
          };
        }
      } catch {
        // Sin nombre de lugar: cae a reverse geocode.
      }
      const address = await mapsService.reverseGeocode(point).catch(() => null);
      const label = address?.trim() || coordLabel;
      return {
        mainText: label,
        secondaryText: label === coordLabel ? '' : coordLabel,
        fullText: label,
        placeId: null,
        coords: point,
      };
    },
    [coords, currentLocationLabel],
  );

  useEffect(() => {
    if (!visible || debouncedSearch.length < 2) {
      setSearchResults([]);
      setSearchLoading(false);
      if (debouncedSearch.length === 0) {
        setSearchError(null);
      }
      return;
    }

    let cancelled = false;
    const coordsQuery = parseCoordsText(debouncedSearch);
    const fetchSuggestions = async () => {
      try {
        setSearchLoading(true);
        if (coordsQuery) {
          const cached = coordsResultCacheRef.current.get(debouncedSearch);
          const suggestion =
            cached ?? (await buildCoordsSuggestion(coordsQuery));
          if (!cancelled) {
            coordsResultCacheRef.current.set(debouncedSearch, suggestion);
            setSearchResults([suggestion]);
            setSearchError(null);
          }
          return;
        }
        const results = await mapsService.autocomplete(debouncedSearch, coords ?? undefined);
        if (!cancelled) {
          setSearchResults(results.map((item) => normalizeSuggestion(item, fallbackLabel)));
          setSearchError(results.length === 0 ? noResultsLabel : null);
        }
      } catch (error) {
        console.warn('autocomplete failed', error);
        if (!cancelled) {
          setSearchError(errorLabel);
          setSearchResults([]);
        }
      } finally {
        if (!cancelled) setSearchLoading(false);
      }
    };

    fetchSuggestions();
    return () => {
      cancelled = true;
    };
  }, [visible, debouncedSearch, coords, fallbackLabel, noResultsLabel, errorLabel, buildCoordsSuggestion]);

  const reset = useCallback(() => {
    setSearchResults([]);
    setSearchError(null);
    setSearchLoading(false);
    coordsResultCacheRef.current.clear();
  }, []);

  return {
    searchResults,
    searchLoading,
    setSearchLoading,
    searchError,
    setSearchError,
    reset,
  };
}
