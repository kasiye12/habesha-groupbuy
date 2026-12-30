/**
 * Map-based Geo-distance, Unlimited Location Zones & OpenStreetMap Nominatim Geocoding.
 * No hard limit to Addis Ababa / Sebeta Hawas — supports any map coordinate or city worldwide.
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
  { key: 'bishoftu', name: 'Bishoftu (Debre Zeit)', zone: 'Bishoftu', lat: 8.7523, lng: 38.9785 },
  { key: 'adama', name: 'Adama (Nazret)', zone: 'Adama', lat: 8.54, lng: 39.27 },
  { key: 'hawassa', name: 'Hawassa', zone: 'Hawassa', lat: 7.0621, lng: 38.4764 },
  { key: 'bahir dar', name: 'Bahir Dar', zone: 'Bahir Dar', lat: 11.5742, lng: 37.3614 },
  { key: 'dire dawa', name: 'Dire Dawa', zone: 'Dire Dawa', lat: 9.6009, lng: 41.8501 },
  { key: 'mekelle', name: 'Mekelle', zone: 'Mekelle', lat: 13.4967, lng: 39.4753 },
  { key: 'jimma', name: 'Jimma', zone: 'Jimma', lat: 7.6734, lng: 36.8344 },
  { key: 'gondar', name: 'Gondar', zone: 'Gondar', lat: 12.6, lng: 37.4667 },
  { key: 'shashemene', name: 'Shashemene', zone: 'Shashemene', lat: 7.2, lng: 38.6 },
  { key: 'arba minch', name: 'Arba Minch', zone: 'Arba Minch', lat: 6.0206, lng: 37.5641 },
  { key: 'harar', name: 'Harar', zone: 'Harar', lat: 9.3139, lng: 42.1182 },
];

const ZONE_DEFAULTS = {
  addis_ababa: { name: 'Addis Ababa Center', lat: 9.0108, lng: 38.7613 },
  sebeta_hawas: { name: 'Sebeta Hawas', lat: 8.9114, lng: 38.6223 },
};

function isValidCoord(lat, lng) {
  if (lat === null || lat === undefined || lat === '' || lng === null || lng === undefined || lng === '') return false;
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

function normalizeZoneLabel(zone, locationName = '') {
  const raw = String(zone || '').trim();
  if (raw) return raw.slice(0, 100);
  const loc = String(locationName || '').trim();
  if (loc) {
    const parts = loc.split(',').map((s) => s.trim()).filter(Boolean);
    return (parts[parts.length - 1] || loc).slice(0, 100);
  }
  return 'addis_ababa';
}

function formatZoneDisplay(zone) {
  const z = String(zone || '').trim();
  if (!z || z === 'addis_ababa') return 'Addis Ababa';
  if (z === 'sebeta_hawas') return 'Sebeta Hawas';
  return z.replace(/_/g, ' ');
}

function resolveDeliveryFee(zone, lat, lng, settings) {
  const z = String(zone || '').toLowerCase();
  if (z === 'addis_ababa' || z.includes('addis')) return Number(settings.deliveryFeeAddis ?? 60);
  if (z === 'sebeta_hawas' || z.includes('sebeta') || z.includes('alem gena')) return Number(settings.deliveryFeeSebeta ?? 95);
  // Distance-based fallback from Addis Ababa center when pinned anywhere else
  if (isValidCoord(lat, lng)) {
    const dist = distanceKm(9.0108, 38.7613, lat, lng);
    if (dist !== null && dist <= 18) return Number(settings.deliveryFeeAddis ?? 60);
  }
  return Number(settings.deliveryFeeSebeta ?? 95);
}

function inferCoordinates(address = '', zone = 'addis_ababa') {
  const text = `${String(address || '')} ${String(zone || '')}`.toLowerCase();
  for (const loc of ETHIOPIA_LOCATIONS) {
    if (text.includes(loc.key)) {
      return { lat: loc.lat, lng: loc.lng, name: String(address || '').trim() || loc.name };
    }
  }
  const fallback = ZONE_DEFAULTS[zone === 'sebeta_hawas' ? 'sebeta_hawas' : 'addis_ababa'];
  return { lat: fallback.lat, lng: fallback.lng, name: String(address || '').trim() || formatZoneDisplay(zone) };
}

function attachDistance(group, userLat, userLng) {
  if (isValidCoord(userLat, userLng) && isValidCoord(group.latitude, group.longitude)) {
    group.distance_km = distanceKm(userLat, userLng, group.latitude, group.longitude);
  } else {
    group.distance_km = null;
  }
  return group;
}

// Lightweight in-memory cache for OpenStreetMap Nominatim results
const geoCache = new Map();
function cacheGet(key) {
  const hit = geoCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > 10 * 60 * 1000) {
    geoCache.delete(key);
    return null;
  }
  return hit.value;
}
function cacheSet(key, value) {
  if (geoCache.size > 300) {
    const firstKey = geoCache.keys().next().value;
    geoCache.delete(firstKey);
  }
  geoCache.set(key, { at: Date.now(), value });
}

function shortenDisplayName(item) {
  const addr = item.address || {};
  const primary = addr.neighbourhood || addr.suburb || addr.quarter || addr.road || addr.amenity || addr.town || addr.city_district || '';
  const secondary = addr.city || addr.town || addr.county || addr.state_district || addr.state || '';
  const combined = [primary, secondary].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ');
  if (combined) return combined.slice(0, 180);
  return String(item.display_name || '').split(',').slice(0, 3).join(', ').trim().slice(0, 180);
}

function zoneFromAddress(addr = {}, fallbackName = '') {
  const city = String(addr.city || addr.town || addr.county || addr.state || '').trim();
  const low = `${city} ${fallbackName}`.toLowerCase();
  if (low.includes('sebeta') || low.includes('alem gena')) return 'sebeta_hawas';
  if (low.includes('addis ababa') || low.includes('addis abeba') || low.includes('kirkos') || low.includes('bole') || low.includes('yeka') || low.includes('arada')) return 'addis_ababa';
  if (city) return city.slice(0, 100);
  return normalizeZoneLabel('', fallbackName);
}

async function searchPlaces(query) {
  const q = String(query || '').trim();
  if (q.length < 2) return [];
  const cacheKey = `s:${q.toLowerCase()}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  // Always include matching local Ethiopian presets first for instant UX
  const localMatches = ETHIOPIA_LOCATIONS
    .filter((l) => l.name.toLowerCase().includes(q.toLowerCase()) || l.key.includes(q.toLowerCase()))
    .slice(0, 5)
    .map((l) => ({
      name: l.name,
      display_name: `${l.name}, Ethiopia`,
      zone: l.zone,
      lat: l.lat,
      lng: l.lng,
      source: 'preset',
    }));

  try {
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=8&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'HibretGebeya/1.0 (https://github.com/hibret-gebeya)',
        'Accept-Language': 'en',
      },
      signal: AbortSignal.timeout(7000),
    });
    if (res.ok) {
      const data = await res.json();
      const remote = (Array.isArray(data) ? data : []).map((item) => {
        const name = shortenDisplayName(item);
        return {
          name,
          display_name: item.display_name,
          zone: zoneFromAddress(item.address, name),
          lat: Number(Number(item.lat).toFixed(6)),
          lng: Number(Number(item.lon).toFixed(6)),
          source: 'osm',
        };
      });
      const merged = [...remote];
      for (const lm of localMatches) {
        if (!merged.some((m) => distanceKm(m.lat, m.lng, lm.lat, lm.lng) < 0.8)) {
          merged.unshift(lm);
        }
      }
      const out = merged.slice(0, 10);
      cacheSet(cacheKey, out);
      return out;
    }
  } catch (_) {}

  return localMatches;
}

async function reverseGeocode(lat, lng) {
  const la = Number(lat);
  const lo = Number(lng);
  if (!isValidCoord(la, lo)) return null;
  const cacheKey = `r:${la.toFixed(4)},${lo.toFixed(4)}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&addressdetails=1&zoom=16&lat=${encodeURIComponent(la)}&lon=${encodeURIComponent(lo)}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'HibretGebeya/1.0 (https://github.com/hibret-gebeya)',
        'Accept-Language': 'en',
      },
      signal: AbortSignal.timeout(7000),
    });
    if (res.ok) {
      const item = await res.json();
      const name = shortenDisplayName(item) || `${la.toFixed(4)}, ${lo.toFixed(4)}`;
      const result = {
        name,
        display_name: item.display_name || name,
        zone: zoneFromAddress(item.address, name),
        lat: Number(la.toFixed(6)),
        lng: Number(lo.toFixed(6)),
        source: 'osm',
      };
      cacheSet(cacheKey, result);
      return result;
    }
  } catch (_) {}

  // Offline / fallback: closest known Ethiopian preset if within 25km
  let best = null;
  let bestDist = Infinity;
  for (const l of ETHIOPIA_LOCATIONS) {
    const d = distanceKm(la, lo, l.lat, l.lng);
    if (d !== null && d < bestDist) {
      bestDist = d;
      best = l;
    }
  }
  if (best && bestDist <= 25) {
    return {
      name: `${best.name} (${la.toFixed(3)}, ${lo.toFixed(3)})`,
      display_name: best.name,
      zone: best.zone,
      lat: Number(la.toFixed(6)),
      lng: Number(lo.toFixed(6)),
      source: 'preset_fallback',
    };
  }
  const fallbackName = `Pinned (${la.toFixed(4)}, ${lo.toFixed(4)})`;
  return {
    name: fallbackName,
    display_name: fallbackName,
    zone: 'Custom Location',
    lat: Number(la.toFixed(6)),
    lng: Number(lo.toFixed(6)),
    source: 'coords',
  };
}

module.exports = {
  ETHIOPIA_LOCATIONS,
  ZONE_DEFAULTS,
  isValidCoord,
  distanceKm,
  normalizeZoneLabel,
  formatZoneDisplay,
  resolveDeliveryFee,
  inferCoordinates,
  attachDistance,
  searchPlaces,
  reverseGeocode,
};
