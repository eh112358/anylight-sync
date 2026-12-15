// Skylight shopping list operations.
// Each function is a thin wrapper around the HTTP client — no business logic here.
// Business logic (diffing, deciding what to create/update/delete) lives in src/sync/.

import type { SkylightClient } from '../client.js';
import { SkylightApiError } from '../client.js';
import { asResourceArray, unwrapResource } from '../json.js';
import type {
  JsonApiResponse,
  SkylightList,
  SkylightListAttributes,
  SkylightListItem,
  SkylightListItemAttributes,
  SkylightListWithItems,
} from '../types.js';

const FRAME_PATH = '/api/frames/{frameId}';

// Current clients send a real hex color. A null color is rejected.
const DEFAULT_LIST_COLOR = '#42D792';

export async function getAllLists(client: SkylightClient): Promise<SkylightList[]> {
  const response = await client.get<JsonApiResponse<SkylightListAttributes>>(`${FRAME_PATH}/lists`);
  return asResourceArray(response);
}

// Items live on their own route. The older `GET /lists/{id}?include=list_items`
// sideload is what this service used to call; current clients read /list_items.
export async function getListWithItems(
  client: SkylightClient,
  listId: string
): Promise<SkylightListWithItems> {
  const response = await client.get<JsonApiResponse<SkylightListItemAttributes>>(
    `${FRAME_PATH}/lists/${listId}/list_items`
  );

  return {
    list: {
      id: listId,
      type: 'list',
      attributes: {
        label: '',
        kind: 'shopping',
        color: null,
        default_grocery_list: false,
      },
    },
    items: asResourceArray(response),
  };
}

export async function createList(
  client: SkylightClient,
  label: string
): Promise<SkylightList> {
  // Flat body, matching the current app. The old JSON:API envelope is not what
  // the list create route expects, and color is required.
  return unwrapResource<SkylightListAttributes>(
    await client.post(`${FRAME_PATH}/lists`, {
      label,
      kind: 'shopping',
      color: DEFAULT_LIST_COLOR,
    }),
    'create list'
  );
}

export async function addItem(
  client: SkylightClient,
  listId: string,
  label: string,
  section: string | null = null
): Promise<SkylightListItem> {
  const body: Record<string, string> = { label };
  if (section !== null) body['section'] = section;

  return unwrapResource<SkylightListItemAttributes>(
    await client.post(`${FRAME_PATH}/lists/${listId}/list_items`, body),
    'add item'
  );
}

export async function updateItem(
  client: SkylightClient,
  listId: string,
  itemId: string,
  changes: Partial<SkylightListItemAttributes>
): Promise<SkylightListItem> {
  // Item updates are PATCH. PUT is what the older notes described.
  return unwrapResource<SkylightListItemAttributes>(
    await client.patch(`${FRAME_PATH}/lists/${listId}/list_items/${itemId}`, changes),
    'update item'
  );
}

export async function deleteItem(
  client: SkylightClient,
  listId: string,
  itemId: string
): Promise<void> {
  try {
    await client.delete(`${FRAME_PATH}/lists/${listId}/list_items/${itemId}`);
  } catch (error) {
    // Some captures only document bulk_destroy as the working delete. Fall
    // back when the single-item route is missing or rejects the call.
    if (error instanceof SkylightApiError && [404, 405, 422].includes(error.status)) {
      await client.delete(`${FRAME_PATH}/lists/${listId}/list_items/bulk_destroy`, { ids: [itemId] });
      return;
    }
    throw error;
  }
}
