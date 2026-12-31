import { eq } from 'drizzle-orm';
import type { Request, RequestHandler } from 'express';
import type { Db } from '../config/db.js';
import { PUBLIC_MENU_MAX_AGE_S } from '../config/menu.js';
import { restaurantTenant } from '../middlewares/tenant.js';
import { restaurants } from '../models/merchants.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { MenuImportService } from '../services/menu-import.service.js';
import { ALLERGEN_FILTER_NOTICE } from '../services/menu-filter.js';
import type { PublicMenuQuery } from '../validators/discovery.validators.js';
import type { PublicMenuService } from '../services/menu-public.service.js';
import type { MenuScope, MenuService } from '../services/menu.service.js';
import { AppError, Errors } from '../utils/errors.js';
import type {
  AllergensBody,
  AvailabilityBody,
  CreateCategoryBody,
  CreateGroupBody,
  CreateItemBody,
  CreateOptionBody,
  CreateVariantBody,
  ImportQuery,
  UpdateCategoryBody,
  UpdateGroupBody,
  UpdateItemBody,
  UpdateOptionBody,
  UpdateVariantBody,
} from '../validators/menu.validators.js';
import {
  categoryView,
  editorItemView,
  groupUpdatedView,
  groupView,
  merchantMenuView,
  optionView,
  variantView,
} from '../views/menu.view.js';

type Params = Record<string, string>;

export function createMenuController({
  db,
  menu,
  imports,
  publicMenu,
  publicUrl,
}: {
  db: Db;
  menu: MenuService;
  imports: MenuImportService;
  publicMenu: PublicMenuService;
  publicUrl: (key: string) => string;
}) {
  const scopeOf = (req: Request): MenuScope => {
    const t = restaurantTenant(req);
    return { restaurantId: t.restaurantId, merchantId: t.merchantId };
  };
  const p = (req: Request) => req.valid.params as Params;
  const ctx = auditContextFromRequest;
  const sendItem = async (
    req: Request,
    res: Parameters<RequestHandler>[1],
    id: string,
    status = 200,
  ) => {
    res.status(status).json(editorItemView(await menu.getItem(scopeOf(req), id), publicUrl));
  };

  const h = {
    get: (async (req, res) => {
      res.json(merchantMenuView(await menu.getMenu(scopeOf(req)), publicUrl));
    }) as RequestHandler,

    // categories
    createCategory: (async (req, res) => {
      const row = await menu.createCategory(
        scopeOf(req),
        req.valid.body as CreateCategoryBody,
        ctx(req),
      );
      res.status(201).json(categoryView(row));
    }) as RequestHandler,
    updateCategory: (async (req, res) => {
      const row = await menu.updateCategory(
        scopeOf(req),
        p(req).categoryId!,
        req.valid.body as UpdateCategoryBody,
        ctx(req),
      );
      res.json(categoryView(row));
    }) as RequestHandler,
    deleteCategory: (async (req, res) => {
      await menu.deleteCategory(scopeOf(req), p(req).categoryId!, ctx(req));
      res.status(204).end();
    }) as RequestHandler,
    orderCategories: (async (req, res) => {
      await menu.orderCategories(scopeOf(req), (req.valid.body as { ids: string[] }).ids, ctx(req));
      res.status(204).end();
    }) as RequestHandler,
    orderItems: (async (req, res) => {
      await menu.orderItems(
        scopeOf(req),
        p(req).categoryId!,
        (req.valid.body as { ids: string[] }).ids,
        ctx(req),
      );
      res.status(204).end();
    }) as RequestHandler,

    // items
    createItem: (async (req, res) => {
      const row = await menu.createItem(scopeOf(req), req.valid.body as CreateItemBody, ctx(req));
      await sendItem(req, res, row.id, 201);
    }) as RequestHandler,
    updateItem: (async (req, res) => {
      await menu.updateItem(
        scopeOf(req),
        p(req).itemId!,
        req.valid.body as UpdateItemBody,
        ctx(req),
      );
      await sendItem(req, res, p(req).itemId!);
    }) as RequestHandler,
    deleteItem: (async (req, res) => {
      await menu.deleteItem(scopeOf(req), p(req).itemId!, ctx(req));
      res.status(204).end();
    }) as RequestHandler,
    setItemGroups: (async (req, res) => {
      await menu.setItemGroups(
        scopeOf(req),
        p(req).itemId!,
        (req.valid.body as { groupIds: string[] }).groupIds,
        ctx(req),
      );
      await sendItem(req, res, p(req).itemId!);
    }) as RequestHandler,
    setAllergens: (async (req, res) => {
      await menu.setAllergens(
        scopeOf(req),
        p(req).itemId!,
        req.valid.body as AllergensBody,
        ctx(req),
      );
      await sendItem(req, res, p(req).itemId!);
    }) as RequestHandler,
    setItemAvailability: (async (req, res) => {
      await menu.setItemAvailability(
        scopeOf(req),
        p(req).itemId!,
        req.valid.body as AvailabilityBody,
        ctx(req),
      );
      await sendItem(req, res, p(req).itemId!);
    }) as RequestHandler,

    // variants
    createVariant: (async (req, res) => {
      const row = await menu.createVariant(
        scopeOf(req),
        p(req).itemId!,
        req.valid.body as CreateVariantBody,
        ctx(req),
      );
      res.status(201).json(variantView(row));
    }) as RequestHandler,
    updateVariant: (async (req, res) => {
      const row = await menu.updateVariant(
        scopeOf(req),
        p(req).itemId!,
        p(req).variantId!,
        req.valid.body as UpdateVariantBody,
        ctx(req),
      );
      res.json(variantView(row));
    }) as RequestHandler,
    deleteVariant: (async (req, res) => {
      await menu.deleteVariant(scopeOf(req), p(req).itemId!, p(req).variantId!, ctx(req));
      res.status(204).end();
    }) as RequestHandler,

    // modifier groups and options
    createGroup: (async (req, res) => {
      const g = await menu.createGroup(scopeOf(req), req.valid.body as CreateGroupBody, ctx(req));
      res.status(201).json(groupView(g));
    }) as RequestHandler,
    updateGroup: (async (req, res) => {
      const g = await menu.updateGroup(
        scopeOf(req),
        p(req).groupId!,
        req.valid.body as UpdateGroupBody,
        ctx(req),
      );
      res.json(groupUpdatedView(g));
    }) as RequestHandler,
    deleteGroup: (async (req, res) => {
      const r = await menu.deleteGroup(scopeOf(req), p(req).groupId!, ctx(req));
      res.json({ deleted: true, affectedItemCount: r.usedByItems });
    }) as RequestHandler,
    createOption: (async (req, res) => {
      const row = await menu.createOption(
        scopeOf(req),
        p(req).groupId!,
        req.valid.body as CreateOptionBody,
        ctx(req),
      );
      res.status(201).json(optionView(row));
    }) as RequestHandler,
    updateOption: (async (req, res) => {
      const row = await menu.updateOption(
        scopeOf(req),
        p(req).groupId!,
        p(req).optionId!,
        req.valid.body as UpdateOptionBody,
        ctx(req),
      );
      res.json(optionView(row));
    }) as RequestHandler,
    deleteOption: (async (req, res) => {
      await menu.deleteOption(scopeOf(req), p(req).groupId!, p(req).optionId!, ctx(req));
      res.status(204).end();
    }) as RequestHandler,
    setOptionAvailability: (async (req, res) => {
      const row = await menu.setOptionAvailability(
        scopeOf(req),
        p(req).optionId!,
        (req.valid.body as { isAvailable: boolean }).isAvailable,
        ctx(req),
      );
      res.json(optionView(row));
    }) as RequestHandler,
  };

  /** CSV (text/csv) or JSON body; dryRun defaults to true. */
  const runImport = async (req: Request, res: Parameters<RequestHandler>[1], scope: MenuScope) => {
    const query = req.valid.query as ImportQuery;
    const isCsv = req.is('text/csv') !== false && typeof req.body === 'string';
    if (
      !isCsv &&
      (typeof req.body !== 'object' || req.body === null || !req.is('application/json'))
    ) {
      throw new AppError('UNSUPPORTED_MEDIA_TYPE', 415, 'Send text/csv or application/json');
    }
    const result = await imports.run(
      scope,
      { format: isCsv ? 'csv' : 'json', body: req.body, dryRun: query.dryRun, mode: query.mode },
      ctx(req),
      req.auth?.userId ?? null,
    );
    res.json(result);
  };

  const importMenu: RequestHandler = (req, res) => runImport(req, res, scopeOf(req));

  /** Admin (sales/onboarding) import for any restaurant. */
  const adminImport: RequestHandler = async (req, res) => {
    const { id } = req.valid.params as { id: string };
    const [restaurant] = await db
      .select({ id: restaurants.id, merchantId: restaurants.merchantId })
      .from(restaurants)
      .where(eq(restaurants.id, id))
      .limit(1);
    if (!restaurant) throw Errors.notFound('Restaurant');
    await runImport(req, res, { restaurantId: restaurant.id, merchantId: restaurant.merchantId });
  };

  // --- Public ---
  const publicGet: RequestHandler = async (req, res) => {
    const { slug } = req.valid.params as { slug: string };
    const filters = (req.valid.query ?? {}) as PublicMenuQuery;
    const now = new Date();
    const result = await publicMenu.getBySlug(slug, now, filters);
    if (!result) throw Errors.notFound('Restaurant');
    const next = result.nextPriceChangeAt;
    // F42: no cache may keep an offer price past the moment it changes.
    const maxAge = next
      ? Math.min(PUBLIC_MENU_MAX_AGE_S, Math.floor((next.getTime() - now.getTime()) / 1000))
      : PUBLIC_MENU_MAX_AGE_S;
    res.set('Cache-Control', `public, max-age=${maxAge}`);
    // Without filters the response is exactly what it was before F26.
    const notice = filters.dietary?.length || filters.excludeAllergens?.length;
    // F28: `combos` only when the restaurant has some to show, so menus without combos are exactly
    // as before. Each carries its `categoryId` (null = the "Menuer" group).
    // `popular` (item ids, most ordered first) likewise only when there is real sales data.
    const body = {
      categories: result.categories,
      ...(result.combos.length ? { combos: result.combos } : {}),
      ...(result.popular.length ? { popular: result.popular } : {}),
      // F42: only while an offer is running or coming.
      ...(next ? { nextPriceChangeAt: next.toISOString() } : {}),
    };
    res.json(notice ? { ...body, notice: ALLERGEN_FILTER_NOTICE } : body);
  };

  const listAllergens: RequestHandler = async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({ items: await menu.listAllergens() });
  };

  return { ...h, importMenu, adminImport, publicGet, listAllergens };
}

export type MenuController = ReturnType<typeof createMenuController>;
