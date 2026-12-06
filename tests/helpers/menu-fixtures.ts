import type { Db } from '../../src/config/db.js';
import { menuCategories, menuItems } from '../../src/models/menu.js';

/** One available item with declared allergens (satisfies the NO_MENU_ITEMS go-live check). */
export async function insertPublishableItem(db: Db, restaurantId: string) {
  const [category] = await db
    .insert(menuCategories)
    .values({ restaurantId, nameDa: 'Menu' })
    .returning();
  const [item] = await db
    .insert(menuItems)
    .values({
      restaurantId,
      categoryId: category!.id,
      nameDa: 'Testret',
      basePriceOre: 9900,
      allergensDeclaredAt: new Date(),
    })
    .returning();
  return item!;
}
