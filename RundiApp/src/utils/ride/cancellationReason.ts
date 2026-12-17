export const DRIVER_CANCELED_REASON = 'canceled_by_driver';
const LEGACY_DRIVER_CANCELED_REASON = 'driver.activeRide.notifications.canceledByDriver';

export function resolveCancellationReason(
  reason: string,
  translate: (key: string) => string,
): string {
  if (reason === DRIVER_CANCELED_REASON || reason === LEGACY_DRIVER_CANCELED_REASON) {
    return translate('driver.activeRide.notifications.canceledByDriver');
  }
  return reason;
}
