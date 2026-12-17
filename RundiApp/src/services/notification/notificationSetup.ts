import { Platform, PermissionsAndroid } from 'react-native';
import * as Notifications from 'expo-notifications';
import i18n from '../../i18n';

let channelsConfigured = false;
let permissionsRequested = false;

const tr = (path: string) => i18n.t(`common.services.notificationService.${path}`) as string;

export const setupAndroidChannels = async (): Promise<void> => {
  if (Platform.OS !== 'android' || channelsConfigured) {
    return;
  }

  const create = async (channelId: string, options: Notifications.NotificationChannelInput) => {
    try {
      await Notifications.setNotificationChannelAsync(channelId, options);
    } catch (error) {
      console.warn(`⚠️ [notificationSetup] No se pudo crear canal ${channelId}:`, error);
    }
  };

  await create('rundi-default-v2', {
    name: tr('channels.default'),
    importance: Notifications.AndroidImportance.MAX,
    bypassDnd: true,
    sound: 'notification.wav',
    vibrationPattern: [0, 250, 250, 250],
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    enableVibrate: true,
    enableLights: true,
    lightColor: '#FF9800',
    showBadge: true,
  });

  await create('rundi-chat-v1', {
    name: tr('channels.chat'),
    importance: Notifications.AndroidImportance.HIGH,
    sound: 'notification.wav',
    vibrationPattern: [0, 180, 100, 180],
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    enableVibrate: true,
    enableLights: true,
    lightColor: '#FF9800',
    showBadge: true,
  });

  await create('rundi-active-ride-v2', {
    name: tr('channels.activeRide'),
    importance: Notifications.AndroidImportance.HIGH,
    sound: 'notification.wav',
    vibrationPattern: [0, 250, 250, 250],
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    enableVibrate: true,
    enableLights: true,
    lightColor: '#D4AF37',
  });

  // Canal silencioso: no pasar `sound: null` — en algunos dispositivos el
  // bridge lanza NPE; omitir la key deja el default del sistema y
  // enableVibrate:false + LOW lo hacen no intrusivo.
  await create('rundi-client-ride-silent-v1', {
    name: tr('channels.activeRide'),
    importance: Notifications.AndroidImportance.LOW,
    enableVibrate: false,
    enableLights: false,
    showBadge: false,
  });

  channelsConfigured = true;
  console.log('✅ [notificationSetup] Android channels configured');
};

export const requestNotificationPermissions = async (): Promise<boolean> => {
  if (permissionsRequested) {
    const { status } = await Notifications.getPermissionsAsync();
    return status === 'granted';
  }

  permissionsRequested = true;

  try {
    if (Platform.OS === 'android') {
      const granted = await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
      );
      if (granted !== PermissionsAndroid.RESULTS.GRANTED) {
        console.log('❌ [notificationSetup] Notification permission denied (Android)');
        return false;
      }
    }

    const { status: existingStatus } = await Notifications.getPermissionsAsync();
    let finalStatus = existingStatus;

    if (existingStatus !== 'granted') {
      const { status } = await Notifications.requestPermissionsAsync();
      finalStatus = status;
    }

    if (finalStatus !== 'granted') {
      console.warn('⚠️ [notificationSetup] Notification permissions denied');
      return false;
    }

    console.log('✅ [notificationSetup] Notification permissions granted');
    return true;
  } catch (error) {
    console.error('❌ [notificationSetup] Error requesting permissions:', error);
    return false;
  }
};

export const initializeNotificationSetup = async (): Promise<boolean> => {
  await setupAndroidChannels();
  const granted = await requestNotificationPermissions();
  return granted;
};
