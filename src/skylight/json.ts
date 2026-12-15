// Helpers for the two response shapes Skylight uses: a JSON:API document
// (`{ data, included }`) and, on some write routes, the resource itself.

import type { JsonApiResource, JsonApiResponse } from './types.js';

export function asResourceArray<T>(response: JsonApiResponse<T> | null | undefined): JsonApiResource<T>[] {
  if (!response || response.data == null) return [];
  return Array.isArray(response.data) ? response.data : [response.data];
}

export function unwrapResource<T>(response: unknown, what: string): JsonApiResource<T> {
  const record = response && typeof response === 'object' ? response as { data?: unknown; id?: unknown } : undefined;
  const data = record && 'data' in record ? record.data : record;
  const resource = Array.isArray(data) ? data[0] : data;

  if (resource && typeof resource === 'object' && 'id' in resource && typeof resource.id === 'string') {
    return resource as JsonApiResource<T>;
  }

  throw new Error(`Skylight ${what} response did not include a resource id`);
}
