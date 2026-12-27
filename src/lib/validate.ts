/**
 * Small hand-rolled validators.
 *
 * Bodies are validated explicitly (rather than with Fastify JSON schemas) so we
 * can accept both snake_case and camelCase from clients while still returning
 * the single consistent error envelope with a precise `field`.
 */
import { badRequest, validationError } from './errors.js';

type Bag = Record<string, unknown>;

export function asBag(input: unknown): Bag {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw badRequest('Request body must be a JSON object');
  }
  return input as Bag;
}

/** Reads the first present key (supports snake_case and camelCase aliases). */
export function pick<T = unknown>(body: Bag, ...keys: string[]): T | undefined {
  for (const key of keys) {
    if (body[key] !== undefined && body[key] !== null) return body[key] as T;
  }
  return undefined;
}

export function requiredString(body: Bag, field: string, ...aliases: string[]): string {
  const value = pick(body, field, ...aliases);
  if (typeof value !== 'string' || value.trim() === '') {
    throw validationError(`"${field}" is required`, { field });
  }
  return value.trim();
}

export function optionalString(body: Bag, field: string, ...aliases: string[]): string | undefined {
  const value = pick(body, field, ...aliases);
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw validationError(`"${field}" must be a string`, { field });
  return value.trim();
}

export function optionalNumber(body: Bag, field: string, ...aliases: string[]): number | undefined {
  const value = pick(body, field, ...aliases);
  if (value === undefined) return undefined;
  const num = typeof value === 'string' ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isFinite(num)) {
    throw validationError(`"${field}" must be a number`, { field });
  }
  return num;
}

export function requiredNumber(body: Bag, field: string, ...aliases: string[]): number {
  const value = optionalNumber(body, field, ...aliases);
  if (value === undefined) throw validationError(`"${field}" is required`, { field });
  return value;
}

export function optionalInt(body: Bag, field: string, ...aliases: string[]): number | undefined {
  const value = optionalNumber(body, field, ...aliases);
  if (value === undefined) return undefined;
  if (!Number.isInteger(value)) throw validationError(`"${field}" must be an integer`, { field });
  return value;
}

export interface Coordinate {
  lat: number;
  lng: number;
}

export function coordinate(
  lat: unknown,
  lng: unknown,
  fields: { lat?: number | string; lng?: number | string } = {},
): Coordinate {
  const latNum = typeof lat === 'string' ? Number(lat) : lat;
  const lngNum = typeof lng === 'string' ? Number(lng) : lng;
  if (typeof latNum !== 'number' || !Number.isFinite(latNum)) {
    throw validationError('"lat" is required and must be a number', { field: 'lat' });
  }
  if (typeof lngNum !== 'number' || !Number.isFinite(lngNum)) {
    throw validationError('"lng" is required and must be a number', { field: 'lng' });
  }
  if (latNum < -90 || latNum > 90) throw validationError('"lat" must be between -90 and 90', { field: 'lat' });
  if (lngNum < -180 || lngNum > 180) {
    throw validationError('"lng" must be between -180 and 180', { field: 'lng' });
  }
  void fields;
  return { lat: latNum, lng: lngNum };
}

/** Accepts `{lat,lng}` / `{latitude,longitude}` / `{delivery_lat,delivery_lng}` shapes. */
export function optionalCoordinate(body: Bag, prefix = ''): Coordinate | undefined {
  const key = (name: string) => (prefix ? `${prefix}_${name}` : name);
  const lat = pick<unknown>(body, key('lat'), key('latitude'), 'lat', 'latitude');
  const lng = pick<unknown>(body, key('lng'), key('lon'), key('longitude'), 'lng', 'lon', 'longitude');
  if (lat === undefined && lng === undefined) return undefined;
  return coordinate(lat, lng);
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw validationError(`"${field}" must be one of ${allowed.join(', ')}`, { field, allowed });
  }
  return value as T;
}

export function boolFlag(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
  if (typeof value === 'number') return value !== 0;
  return fallback;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
