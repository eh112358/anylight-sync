// Skylight meal planning operations.
// Covers recipes (the persistent recipe box) and meal sittings (scheduled meals on the calendar).
// Requires a Skylight Plus subscription.

import type { SkylightClient } from '../client.js';
import { asResourceArray, unwrapResource } from '../json.js';
import type {
  JsonApiResponse,
  SkylightMealCategory,
  SkylightMealCategoryAttributes,
  SkylightMealSitting,
  SkylightMealSittingAttributes,
  SkylightRecipe,
  SkylightRecipeAttributes,
} from '../types.js';

const FRAME_PATH = '/api/frames/{frameId}';

export async function getMealCategories(client: SkylightClient): Promise<SkylightMealCategory[]> {
  const response = await client.get<JsonApiResponse<SkylightMealCategoryAttributes>>(
    `${FRAME_PATH}/meals/categories`
  );
  return asResourceArray(response);
}

export async function getAllRecipes(client: SkylightClient): Promise<SkylightRecipe[]> {
  const response = await client.get<JsonApiResponse<SkylightRecipeAttributes>>(
    `${FRAME_PATH}/meals/recipes`,
    { include: 'meal_category' }
  );
  return asResourceArray(response);
}

export async function createRecipe(
  client: SkylightClient,
  summary: string,
  mealCategoryId: string,
  description: string = ''
): Promise<SkylightRecipe> {
  return unwrapResource<SkylightRecipeAttributes>(
    await client.post(`${FRAME_PATH}/meals/recipes`, {
      summary,
      description,
      meal_category_id: mealCategoryId,
    }),
    'create recipe'
  );
}

// Current clients pass date_max through as an inclusive YYYY-MM-DD bound.
// Both date_min and date_max are required; omitting either is a 422.
export async function getMealSittings(
  client: SkylightClient,
  dateMin: string,
  dateMax: string
): Promise<SkylightMealSitting[]> {
  const response = await client.get<JsonApiResponse<SkylightMealSittingAttributes>>(
    `${FRAME_PATH}/meals/sittings`,
    { date_min: dateMin, date_max: dateMax }
  );
  return asResourceArray(response);
}

export async function scheduleMeal(
  client: SkylightClient,
  date: string,
  mealCategoryId: string,
  recipeId: string | null = null,
  summary: string = ''
): Promise<SkylightMealSitting> {
  // When a recipe is linked, a non-blank summary is rejected with
  // 422 {"errors":{"summary":["must be blank"]}}. The sitting takes its name
  // from the recipe. A sitting with no recipe still needs a summary.
  const body: Record<string, unknown> = {
    date,
    meal_category_id: mealCategoryId,
    summary: recipeId ? '' : summary,
  };
  if (recipeId) body['meal_recipe_id'] = recipeId;

  return unwrapResource<SkylightMealSittingAttributes>(
    await client.post(`${FRAME_PATH}/meals/sittings`, body),
    'schedule meal'
  );
}

// Sitting member routes are /meals/sittings/{id}/instances/{YYYY-MM-DD}.
// DELETE /meals/sittings/{id} is not the route current clients use.
export async function deleteMealSitting(
  client: SkylightClient,
  sittingId: string,
  date: string
): Promise<void> {
  await client.delete(`${FRAME_PATH}/meals/sittings/${sittingId}/instances/${date}`);
}
