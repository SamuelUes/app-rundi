import {
  DRIVER_CANCELED_REASON,
  resolveCancellationReason,
} from './cancellationReason';

describe('resolveCancellationReason', () => {
  const translate = (key: string) =>
    key === 'driver.activeRide.notifications.canceledByDriver'
      ? 'El viaje fue cancelado.'
      : key;

  it.each([
    DRIVER_CANCELED_REASON,
    'driver.activeRide.notifications.canceledByDriver',
  ])('translates driver cancellation code %s', (reason) => {
    expect(resolveCancellationReason(reason, translate)).toBe('El viaje fue cancelado.');
  });

  it('keeps other cancellation reasons unchanged', () => {
    expect(resolveCancellationReason('plans_changed', translate)).toBe('plans_changed');
  });
});
