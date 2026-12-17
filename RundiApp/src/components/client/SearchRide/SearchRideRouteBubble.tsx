import React from 'react';
import { View, Text, TouchableOpacity, Image } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { formatCoords } from '../../../utils/geo/rideCoords';
import { MAP_ICONS } from '../../../constants/mapIcons';
import DestPinImg from '../../../assets/icons/final-marker/final-marker.svg';
import StopPinImg from '../../../assets/icons/extra-marker/extra-marker.svg';
type TrFunction = (path: string, options?: Record<string, any>) => string;
import type { Coords } from '../../../utils/geo/rideCoords';

const { ORIGIN_PIN } = MAP_ICONS;

interface RouteRow {
  kind: 'origin' | 'destination' | 'extra';
  index?: number;
}

interface ExtraDestination {
  address: string;
  coords: Coords | null;
}

interface SearchRideRouteBubbleProps {
  top?: number;
  orderedRouteRows: RouteRow[];
  canAddExtraStop: boolean;
  manualOriginLoading: boolean;
  manualOriginAddress: string;
  manualOriginDraft: Coords | null;
  manualDestinationLoading: boolean;
  manualDestinationDraft: Coords | null;
  destination: string;
  destinationCoords: Coords | null;
  mapSelectionMode: any;
  extraDestinations: ExtraDestination[];
  onRouteRowPress: (row: RouteRow) => void;
  onAddExtraStop: () => void;
  onRemoveStop: (index: number) => void;
  styles: any;
  colors: any;
  tr: TrFunction;
}

export function SearchRideRouteBubble({
  top = 0,
  orderedRouteRows,
  canAddExtraStop,
  manualOriginLoading,
  manualOriginAddress,
  manualOriginDraft,
  manualDestinationLoading,
  manualDestinationDraft,
  destination,
  destinationCoords,
  mapSelectionMode,
  extraDestinations,
  onRouteRowPress,
  onAddExtraStop,
  onRemoveStop,
  styles,
  colors,
  tr,
}: SearchRideRouteBubbleProps) {
  return (
    <View style={[styles.routeBubble, { top }]}>
      <View style={styles.routeTimeline}>
        {orderedRouteRows.map((row, idx) => {
          const isLast = idx === orderedRouteRows.length - 1;
          const isExtra = row.kind === 'extra';
          const isDestinationRow = row.kind === 'destination';
          let label = '';
          let subtitle = '';
          let hasValue = false;
          if (row.kind === 'origin') {
            label = manualOriginLoading ? tr('labels.searching') : manualOriginAddress || tr('labels.originPlaceholder');
            hasValue = !!manualOriginAddress && !manualOriginLoading;
            if (manualOriginDraft) subtitle = formatCoords(manualOriginDraft);
          } else if (row.kind === 'destination') {
            label = manualDestinationLoading ? tr('labels.searching') : destination || tr('labels.destinationPlaceholder');
            hasValue = !!destination && !manualDestinationLoading;
            if (manualDestinationDraft && mapSelectionMode === 'destination') subtitle = formatCoords(manualDestinationDraft);
            else if (destinationCoords) subtitle = formatCoords(destinationCoords);
          } else if (typeof row.index === 'number') {
            const stop = extraDestinations[row.index];
            label = stop?.address || tr('labels.stopLabel', { index: row.index + 1 });
            hasValue = !!stop?.address;
            if (stop?.coords) subtitle = formatCoords(stop.coords);
          }

          if (subtitle && subtitle === label) subtitle = '';

          return (
            <React.Fragment key={`${row.kind}-${row.index ?? 'final'}`}>
              {isDestinationRow && canAddExtraStop ? (
                <View style={styles.timelineRow}>
                  <View style={styles.timelineLeft}>
                    <View style={styles.addStopMarker}>
                      <StopPinImg width={20} height={20} />
                    </View>
                    {!isLast && <View style={styles.timelineConnector} />}
                  </View>
                  <View style={styles.timelineCenter}>
                    <TouchableOpacity
                      style={styles.addStopButton}
                      onPress={onAddExtraStop}
                      accessibilityRole="button"
                      accessibilityLabel={tr('accessibility.addExtraStop')}
                    >
                      <Text style={styles.addStopButtonIcon}>＋</Text>
                      <Text style={styles.addStopButtonText} numberOfLines={1}>
                        {tr('labels.inlineAddStop')}
                      </Text>
                    </TouchableOpacity>
                  </View>
                </View>
              ) : null}

              <View style={styles.timelineRow}>
                <View style={styles.timelineLeft}>
                  {row.kind === 'origin' ? (
                    <Image source={ORIGIN_PIN} style={styles.timelineIcon} resizeMode="contain" />
                  ) : row.kind === 'destination' ? (
                    <DestPinImg width={20} height={20} />
                  ) : (
                    <StopPinImg width={20} height={20} />
                  )}
                  {!isLast && <View style={styles.timelineConnector} />}
                </View>

                <View style={styles.timelineCenter}>
                  <TouchableOpacity
                    style={styles.timelineContent}
                    onPress={() => onRouteRowPress(row)}
                    accessibilityRole="button"
                    accessibilityLabel={label}
                  >
                    <View style={styles.timelineContentText}>
                      <Text
                        style={[styles.timelineLabel, !hasValue && styles.timelineLabelPlaceholder]}
                        numberOfLines={1}
                      >
                        {label}
                      </Text>
                      {/* {subtitle ? (
                        <Text style={styles.timelineSubtitle} numberOfLines={1}>
                          {subtitle}
                        </Text>
                      ) : null} */}
                    </View>
                    <Ionicons
                      name="search"
                      size={14}
                      color={colors.textSecondary || '#666666'}
                    />
                  </TouchableOpacity>
                </View>

                {isExtra && typeof row.index === 'number' ? (
                  <TouchableOpacity style={styles.timelineRemove} onPress={() => onRemoveStop(row.index!)}>
                    <Text style={styles.timelineRemoveText}>✕</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            </React.Fragment>
          );
        })}
      </View>
    </View>
  );
}
