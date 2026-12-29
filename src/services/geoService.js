/**
 * Geo-distance & Ethiopian neighborhood coordinate helpers
 * Supports Addis Ababa & Sebeta Hawas group-buy proximity matching.
 */

const ETHIOPIA_LOCATIONS = [
  { key: 'bole', name: 'Bole Medhanialem, Addis Ababa', zone: 'addis_ababa', lat: 8.9977, lng: 38.7868 },
  { key: 'kazanchis', name: 'Kazanchis, Kirkos', zone: 'addis_ababa', lat: 9.0155, lng: 38.7654 },
  { key: 'mexico', name: 'Mexico Square, Addis Ababa', zone: 'addis_ababa', lat: 9.0102, lng: 38.7445 },
  { key: 'merkato', name: 'Merkato, Addis Ketema', zone: 'addis_ababa', lat: 9.0315, lng: 38.7386 },
  { key: 'piassa', name: 'Piassa, Arada', zone: 'addis_ababa', lat: 9.0348, lng: 38.7525 },
  { key: 'megenagna', name: 'Megenagna, Yeka', zone: 'addis_ababa', lat: 9.0205, lng: 38.8011 },
  { key: 'cmc', name: 'CMC / Ayat, Addis Ababa', zone: 'addis_ababa', lat: 9.0191, lng: 38.8475 },
  { key: 'sarbet', name: 'Sarbet, Nifas Silk', zone: 'addis_ababa', lat: 8.9958, lng: 38.7351 },
  { key: 'jemo', name: 'Jemo 1, Nifas Silk-Lafto', zone: 'addis_ababa', lat: 8.9585, lng: 38.7172 },
  { key: 'alem gena', name: 'Alem Gena, Sebeta Hawas', zone: 'sebeta_hawas', lat: 8.9367, lng: 38.6658 },
  { key: 'sebeta', name: 'Sebeta Town Center', zone: 'sebeta_hawas', lat: 8.9114, lng: 38.6223 },
];

const ZONE_DEFAULTS = {
  addis_ababa: { name: 'Addis Ababa Center', lat: 9.0108, lng: 38.7613 },
  sebeta_hawas: { name: 'Sebeta Hawas', lat: 8.9114, lng: 38.6223 },
};

function isValidCoord(lat, lng) {
  const la = Number(lat);
  const lo = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return false;
  if (la < -90 || la > 90 || lo < -180 || lo > 180) return false;
  if (Math.abs(la) < 0.001 && Math.abs(lo) < 0.001) return false;
  return true;
}

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle Haversine distance in kilometers.
 */
function distanceKm(lat1, lon1, lat2, lon2) {
  if (!isValidCoord(lat1, lon1) || !isValidCoord(lat2, lon2)) return null;
  const R = 6371;
  const dLat = toRad(Number(lat2) - Number(lat1));
  const dLon = toRad(Number(lon2) - Number(lon1));
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(Number(lat1))) * Math.cos(toRad(Number(lat2))) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}

function inferCoordinates(address = '', zone = 'addis_ababa') {
  const text = String(address || '').toLowerCase();
  for (const loc of ETHIOPIA_LOCATIONS) {
    if (text.includes(loc.key)) {
      return { lat: loc.lat, lng: loc.lng, name: address.trim() || loc.name };
    }
  }
  const fallback = ZONE_DEFAULTS[zone === 'sebeta_hawas' ? 'sebeta_hawas' : 'addis_ababa'];
  return { lat: fallback.lat, lng: fallback.lng, name: (address || '').trim() || fallback.name };
}

function attachDistance(group, userLat, userLng) {
  if (isValidCoord(userLat, userLng) && isValidCoord(group.latitude, group.longitude)) {
    group.distance_km = distanceKm(userLat, userLng, group.latitude, group.longitude);
  } else {
    group.distance_km = null;
  }
  return group;
}

module.exports = {
  ETHIOPIA_LOCATIONS,
  ZONE_DEFAULTS,
  isValidCoord,
  distanceKm,
  inferCoordinates,
  attachDistance,
};
