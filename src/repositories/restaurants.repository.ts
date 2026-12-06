import { and, eq } from 'drizzle-orm';
import type { RestaurantTenantContext } from '../middlewares/tenant.js';
import { restaurants, type Restaurant } from '../models/merchants.js';
import type { DbOrTx } from './users.repository.js';

/**
 * Tenant-scoped restaurant access (F03 §5). Every function takes the tenant context, and every
 * query also filters by merchant_id: defence in depth if a context were ever built wrongly.
 */
export const restaurantsRepository = {
  async getForTenant(db: DbOrTx, tenant: RestaurantTenantContext): Promise<Restaurant | undefined> {
    const [row] = await db
      .select()
      .from(restaurants)
      .where(
        and(eq(restaurants.id, tenant.restaurantId), eq(restaurants.merchantId, tenant.merchantId)),
      )
      .limit(1);
    return row;
  },
};
