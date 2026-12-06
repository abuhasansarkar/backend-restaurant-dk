import { and, asc, count, desc, eq, ne } from 'drizzle-orm';
import { MAX_SAVED_ADDRESSES } from '../config/address.js';
import type { Db } from '../config/db.js';
import { customerAddresses, type CustomerAddress } from '../models/addresses.js';
import { customers } from '../models/users.js';
import { AppError, Errors } from '../utils/errors.js';
import { ensurePostcode, type AddressService } from './address.service.js';

export interface SavedAddressInput {
  providerId: string;
  label?: string | null;
  floor?: string | null;
  door?: string | null;
  instructions?: string | null;
  isDefault?: boolean;
}

export interface SavedAddressPatch {
  label?: string | null;
  floor?: string | null;
  door?: string | null;
  instructions?: string | null;
  /** Only `true`: moves the default here (there is always one default while addresses exist). */
  isDefault?: true;
}

const notFound = () => Errors.notFound('Address');

/**
 * Saved customer addresses (F09): at most 10, exactly one default while any exist. The address
 * itself always comes from the provider (resolved from `providerId`), never from free text.
 */
export function createCustomerAddressService({
  db,
  addresses,
}: {
  db: Db;
  addresses: AddressService;
}) {
  const own = (customerId: string, id: string) =>
    and(eq(customerAddresses.id, id), eq(customerAddresses.customerId, customerId));

  async function list(customerId: string): Promise<CustomerAddress[]> {
    return db
      .select()
      .from(customerAddresses)
      .where(eq(customerAddresses.customerId, customerId))
      .orderBy(desc(customerAddresses.isDefault), asc(customerAddresses.createdAt));
  }

  return {
    list,

    async create(customerId: string, input: SavedAddressInput): Promise<CustomerAddress> {
      let address;
      try {
        address = await addresses.resolve(input.providerId);
      } catch (err) {
        // The body names an address that does not exist: unprocessable, not "route not found".
        if (err instanceof AppError && err.code === 'ADDRESS_NOT_FOUND') {
          throw new AppError('ADDRESS_NOT_FOUND', 422, 'Choose an address from the suggestions');
        }
        throw err;
      }
      return db.transaction(async (tx) => {
        // Staff accounts may order too: they get a customer row on their first saved address.
        await tx.insert(customers).values({ userId: customerId }).onConflictDoNothing();
        // Serialises concurrent saves of one customer (limit and default stay exact).
        await tx.select().from(customers).where(eq(customers.userId, customerId)).for('update');
        const [{ n }] = (await tx
          .select({ n: count() })
          .from(customerAddresses)
          .where(eq(customerAddresses.customerId, customerId))) as [{ n: number }];
        if (n >= MAX_SAVED_ADDRESSES) {
          throw new AppError(
            'LIMIT_REACHED',
            409,
            `At most ${MAX_SAVED_ADDRESSES} saved addresses; delete one first`,
          );
        }
        const isDefault = n === 0 || input.isDefault === true;
        if (isDefault && n > 0) {
          await tx
            .update(customerAddresses)
            .set({ isDefault: false, updatedAt: new Date() })
            .where(
              and(
                eq(customerAddresses.customerId, customerId),
                eq(customerAddresses.isDefault, true),
              ),
            );
        }
        await ensurePostcode(tx, address);
        const [row] = await tx
          .insert(customerAddresses)
          .values({
            customerId,
            label: input.label ?? null,
            darId: address.id,
            street: address.street,
            houseNo: address.houseNo,
            floor: input.floor ?? null,
            door: input.door ?? null,
            postcode: address.postcode,
            city: address.city,
            location: address.location,
            instructions: input.instructions ?? null,
            isDefault,
          })
          .returning();
        return row!;
      });
    },

    async update(
      customerId: string,
      id: string,
      patch: SavedAddressPatch,
    ): Promise<CustomerAddress> {
      return db.transaction(async (tx) => {
        const [current] = await tx
          .select()
          .from(customerAddresses)
          .where(own(customerId, id))
          .for('update');
        if (!current) throw notFound();
        if (patch.isDefault && !current.isDefault) {
          await tx
            .update(customerAddresses)
            .set({ isDefault: false, updatedAt: new Date() })
            .where(
              and(
                eq(customerAddresses.customerId, customerId),
                eq(customerAddresses.isDefault, true),
              ),
            );
        }
        const { isDefault, ...fields } = patch;
        const [row] = await tx
          .update(customerAddresses)
          .set({ ...fields, ...(isDefault ? { isDefault: true } : {}), updatedAt: new Date() })
          .where(own(customerId, id))
          .returning();
        return row!;
      });
    },

    async delete(customerId: string, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const [removed] = await tx.delete(customerAddresses).where(own(customerId, id)).returning();
        if (!removed) throw notFound();
        if (!removed.isDefault) return;
        // The oldest remaining address becomes the default.
        const [next] = await tx
          .select({ id: customerAddresses.id })
          .from(customerAddresses)
          .where(and(eq(customerAddresses.customerId, customerId), ne(customerAddresses.id, id)))
          .orderBy(asc(customerAddresses.createdAt))
          .limit(1);
        if (next) {
          await tx
            .update(customerAddresses)
            .set({ isDefault: true, updatedAt: new Date() })
            .where(eq(customerAddresses.id, next.id));
        }
      });
    },
  };
}

export type CustomerAddressService = ReturnType<typeof createCustomerAddressService>;
