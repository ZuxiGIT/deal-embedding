/**
 * Convert a typed native event payload to the shared Session dispatch spelling.
 * Strings (including already-encoded structured payloads) and null pass through.
 * As on Android, nonfinite numbers have no spelling and negative zero becomes `0`.
 * Finite numbers use ECMAScript decimal text, not Kotlin Double.toString(); very
 * small or large values can have different spellings on the two platforms.
 */
export function rendererEventPayload(payload: string | number | boolean | null): string | null {
  if (payload === null) return null;
  if (typeof payload === 'string') return payload;
  if (typeof payload === 'number' && !Number.isFinite(payload)) {
    throw new RangeError('Event payload must be a finite number');
  }
  return payload.toString();
}
