import { eq } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { adminUsers, customers, users, type User } from '../models/users.js';

/** A db instance or an open transaction. */
export type DbOrTx = Pick<Db, 'select' | 'insert' | 'update' | 'delete' | 'execute'>;

export const usersRepository = {
  async findById(db: DbOrTx, id: string): Promise<User | undefined> {
    const [row] = await db.select().from(users).where(eq(users.id, id)).limit(1);
    return row;
  },

  async findByEmail(db: DbOrTx, email: string): Promise<User | undefined> {
    const [row] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    return row;
  },

  async findAdminRole(db: DbOrTx, userId: string) {
    const [row] = await db
      .select({ role: adminUsers.role })
      .from(adminUsers)
      .where(eq(adminUsers.userId, userId))
      .limit(1);
    return row?.role;
  },

  async findAdmin(db: DbOrTx, userId: string) {
    const [row] = await db.select().from(adminUsers).where(eq(adminUsers.userId, userId)).limit(1);
    return row;
  },

  async createCustomer(
    db: DbOrTx,
    data: Pick<User, 'email' | 'passwordHash' | 'firstName' | 'lastName' | 'locale'> &
      Partial<Pick<User, 'emailVerifiedAt' | 'lastLoginAt'>>,
  ): Promise<User> {
    const [user] = await db.insert(users).values(data).returning();
    await db.insert(customers).values({ userId: user!.id });
    return user!;
  },

  async update(db: DbOrTx, id: string, data: Partial<Omit<User, 'id' | 'createdAt'>>) {
    await db.update(users).set(data).where(eq(users.id, id));
  },
};
