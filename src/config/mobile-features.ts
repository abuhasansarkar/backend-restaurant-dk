// API and worker share the same rollout switches. Production requires explicit opt-in.
function enabled(value: string | undefined) {
  return value === undefined ? process.env.NODE_ENV !== 'production' : value === 'true';
}
export const gpsEnabled = () => enabled(process.env.DELIVERY_GPS_ENABLED);
export const expoEnabled = () => enabled(process.env.EXPO_PUSH_ENABLED);
