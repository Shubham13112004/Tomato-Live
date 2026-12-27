/**
 * Geospatial primitives.
 *
 * Locations are indexed with geohash cells (precision 5 ≈ 4.9 km × 4.9 km).
 * A write touches exactly one row (UPSERT on the rider) and a nearest-rider
 * query is an indexed `IN (...)` over the cells that cover the radius, then an
 * exact haversine filter in memory. This is the same trick PostGIS/Redis GEO
 * use under the hood and keeps writes O(1) at 1 ping / 5 s / rider.
 */

export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_M = 6_371_000;
const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
export const GEO_PRECISION = 5;

const toRad = (deg: number) => (deg * Math.PI) / 180;
const toDeg = (rad: number) => (rad * 180) / Math.PI;

/** Great-circle distance in metres. */
export function haversineMeters(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing (degrees clockwise from north) from a → b. */
export function bearingDegrees(a: LatLng, b: LatLng): number {
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const dLng = toRad(b.lng - a.lng);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

export function geohashEncode(point: LatLng, precision = GEO_PRECISION): string {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let hash = '';
  let bit = 0;
  let ch = 0;
  let even = true;

  while (hash.length < precision) {
    if (even) {
      const mid = (lngMin + lngMax) / 2;
      if (point.lng >= mid) {
        ch = (ch << 1) | 1;
        lngMin = mid;
      } else {
        ch <<= 1;
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (point.lat >= mid) {
        ch = (ch << 1) | 1;
        latMin = mid;
      } else {
        ch <<= 1;
        latMax = mid;
      }
    }
    even = !even;
    bit += 1;
    if (bit === 5) {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

export interface GeohashBox {
  latMin: number;
  latMax: number;
  lngMin: number;
  lngMax: number;
  latCenter: number;
  lngCenter: number;
  latError: number;
  lngError: number;
}

export function geohashDecode(hash: string): GeohashBox {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let even = true;
  for (const char of hash) {
    const idx = BASE32.indexOf(char);
    if (idx < 0) throw new Error(`Invalid geohash character: ${char}`);
    for (let mask = 16; mask > 0; mask >>= 1) {
      const bitSet = (idx & mask) !== 0;
      if (even) {
        const mid = (lngMin + lngMax) / 2;
        if (bitSet) lngMin = mid;
        else lngMax = mid;
      } else {
        const mid = (latMin + latMax) / 2;
        if (bitSet) latMin = mid;
        else latMax = mid;
      }
      even = !even;
    }
  }
  return {
    latMin,
    latMax,
    lngMin,
    lngMax,
    latCenter: (latMin + latMax) / 2,
    lngCenter: (lngMin + lngMax) / 2,
    latError: (latMax - latMin) / 2,
    lngError: (lngMax - lngMin) / 2,
  };
}

/**
 * All geohash cells that could contain a point within `radiusM` of `center`.
 * Cell size at precision 5 is ~4.9 km, so a 5 km radius needs a 3×3 block and
 * a 12 km radius a 5×5 block.
 */
export function coveringCells(center: LatLng, radiusM: number, precision = GEO_PRECISION): string[] {
  const box = geohashDecode(geohashEncode(center, precision));
  const latStep = box.latMax - box.latMin;
  const lngStep = box.lngMax - box.lngMin;
  const rings = Math.max(1, Math.ceil(radiusM / (latStep * 111_320)));
  const cells = new Set<string>();
  for (let dy = -rings - 1; dy <= rings + 1; dy += 1) {
    for (let dx = -rings - 1; dx <= rings + 1; dx += 1) {
      const lat = center.lat + dy * latStep;
      const lng = center.lng + dx * lngStep;
      if (lat < -90 || lat > 90) continue;
      cells.add(geohashEncode({ lat, lng: ((lng + 540) % 360) - 180 }, precision));
    }
  }
  return [...cells];
}

/** Moves `distanceM` metres from `origin` along `bearing` degrees. */
export function destinationPoint(origin: LatLng, distanceM: number, bearing: number): LatLng {
  const angular = distanceM / EARTH_RADIUS_M;
  const brng = toRad(bearing);
  const lat1 = toRad(origin.lat);
  const lng1 = toRad(origin.lng);
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(angular) + Math.cos(lat1) * Math.sin(angular) * Math.cos(brng));
  const lng2 =
    lng1 +
    Math.atan2(
      Math.sin(brng) * Math.sin(angular) * Math.cos(lat1),
      Math.cos(angular) - Math.sin(lat1) * Math.sin(lat2),
    );
  return { lat: toDeg(lat2), lng: toDeg(((lng2 + 3 * Math.PI) % (2 * Math.PI)) - Math.PI) };
}

/** Random point within `radiusM` of `center` (uniform-ish, good enough for seeding). */
export function jitterPoint(center: LatLng, radiusM: number, random = Math.random): LatLng {
  const distance = radiusM * Math.sqrt(random());
  const bearing = random() * 360;
  return destinationPoint(center, distance, bearing);
}

/** Road-network factor: a rider on a street is slower than the crow flies. */
export const ROAD_FACTOR = 1.35;
/** Average two-wheeler speed in dense Indian traffic (m/s ≈ 23 km/h). */
export const RIDER_SPEED_MPS = 6.4;
