import { gpsEnabled } from '../config/mobile-features.js';
import type { Redis } from 'ioredis';
import type { Request, RequestHandler, Response } from 'express';
import { IDEMPOTENCY_KEY_PATTERN } from '../config/checkout.js';
import {
  hasPermission,
  merchantTenant,
  type RestaurantTenantContext,
} from '../middlewares/tenant.js';
import type { DeliveryService, TaskRow } from '../services/delivery.service.js';
import type { IdempotencyService } from '../services/idempotency.service.js';
import type { OrderService, StaffContext } from '../services/order.service.js';
import { sha256 } from '../utils/crypto.js';
import { AppError, Errors } from '../utils/errors.js';
import { stableStringify } from '../utils/order-number.js';
import type {
  AssignBody,
  CompleteTaskBody,
  DriversQuery,
  FailTaskBody,
  ResolveBody,
  TaskListQuery,
  TaskStepBody,
} from '../validators/delivery.validators.js';
import { assignmentView, driverView, shiftView, taskView } from '../views/delivery.view.js';
import { merchantOrderDetailView } from '../views/order.view.js';

function staffContext(req: Request): StaffContext {
  const tenant = req.tenant as RestaurantTenantContext;
  return {
    restaurantId: tenant.restaurantId,
    userId: tenant.userId,
    role: tenant.roles.includes('owner') ? 'owner' : (tenant.roles[0] ?? 'staff'),
    can: (permission) => hasPermission(tenant, permission),
  };
}

export function createDeliveryController({
  redis,
  delivery,
  orders,
  idempotency,
}: {
  redis: Redis;
  delivery: DeliveryService;
  orders: OrderService;
  idempotency: IdempotencyService;
}) {
  const driver = (req: Request) => merchantTenant(req).access;
  const taskId = (req: Request) => (req.valid.params as { taskId: string }).taskId;
  const orderId = (req: Request) => (req.valid.params as { orderId: string }).orderId;

  /**
   * 🔁 Driver steps: an Idempotency-Key is optional (the PWA sends one with queued offline
   * actions); a replay returns the stored answer. Each step also accepts a repeat of itself.
   */
  async function step(req: Request, res: Response, name: string, run: () => Promise<TaskRow>) {
    res.set('Cache-Control', 'private, no-store');
    const exec = async () => taskView(await run());
    const key = req.get('idempotency-key');
    if (!key) {
      res.json(await exec());
      return;
    }
    if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
      throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 400, 'Idempotency-Key has an invalid format');
    }
    const result = await idempotency.run(
      {
        scope: `u:${req.auth!.userId}`,
        key,
        route: `delivery.${name} ${taskId(req)}`,
        requestHash: sha256(stableStringify(req.valid.body ?? {})),
      },
      async () => ({ status: 200, body: await exec() }),
      {
        // F30 B: the step committed before a crash: answer with the task as it is now.
        recover: async () => ({
          status: 200,
          body: taskView(await delivery.getTask(driver(req), taskId(req))),
        }),
      },
    );
    if (result.replayed) res.set('Idempotent-Replayed', 'true');
    res.status(result.status).json(result.body);
  }

  // ---------- driver ----------

  const startShift: RequestHandler = async (req, res) => {
    const { restaurantId } = req.valid.body as { restaurantId: string };
    const { shift, created } = await delivery.startShift(driver(req), restaurantId);
    res.status(created ? 201 : 200).json(shiftView(shift));
  };

  const endShift: RequestHandler = async (req, res) => {
    const { shiftId } = req.valid.params as { shiftId: string };
    res.json(shiftView(await delivery.endShift(driver(req), shiftId)));
  };

  const currentShifts: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ items: (await delivery.currentShifts(driver(req))).map(shiftView) });
  };

  const listTasks: RequestHandler = async (req, res) => {
    const page = await delivery.listTasks(driver(req), req.valid.query as TaskListQuery);
    const now = new Date();
    res.set('Cache-Control', 'private, no-store');
    res.json({
      items: page.items.map((t) => taskView(t, now)),
      nextBefore: page.next?.toISOString() ?? null,
    });
  };

  const getTask: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(taskView(await delivery.getTask(driver(req), taskId(req))));
  };

  const version = (req: Request) => (req.valid.body as TaskStepBody | undefined)?.version;

  const accept: RequestHandler = (req, res) =>
    step(req, res, 'accept', () => delivery.accept(driver(req), taskId(req), version(req)));
  const pickedUp: RequestHandler = (req, res) =>
    step(req, res, 'picked_up', () => delivery.pickedUp(driver(req), taskId(req), version(req)));
  const outForDelivery: RequestHandler = (req, res) =>
    step(req, res, 'out_for_delivery', () =>
      delivery.outForDelivery(driver(req), taskId(req), version(req)),
    );
  const complete: RequestHandler = (req, res) =>
    step(req, res, 'complete', () =>
      delivery.complete(driver(req), taskId(req), req.valid.body as CompleteTaskBody),
    );
  const fail: RequestHandler = (req, res) =>
    step(req, res, 'fail', () =>
      delivery.fail(driver(req), taskId(req), req.valid.body as FailTaskBody),
    );

  // ---------- merchant ----------

  const listDrivers: RequestHandler = async (req, res) => {
    const tenant = req.tenant as RestaurantTenantContext;
    const { onShift } = req.valid.query as DriversQuery;
    res.set('Cache-Control', 'private, no-store');
    res.json({ items: (await delivery.listDrivers(tenant.restaurantId, onShift)).map(driverView) });
  };

  const assign: RequestHandler = async (req, res) => {
    const out = await delivery.assign(
      staffContext(req),
      orderId(req),
      (req.valid.body as AssignBody).driverUserId,
    );
    res.json({ assignment: assignmentView(out.assignment), warnings: out.warnings });
  };

  const unassign: RequestHandler = async (req, res) => {
    res.json(assignmentView(await delivery.unassign(staffContext(req), orderId(req))));
  };

  /** The full order (items, payment, history, delivery) after a retry or close. */
  const respondOrder = async (req: Request, res: Response) => {
    const ctx = staffContext(req);
    res.json(merchantOrderDetailView(await orders.get(ctx.restaurantId, orderId(req))));
  };

  const retry: RequestHandler = async (req, res) => {
    await delivery.retry(staffContext(req), orderId(req), (req.valid.body as ResolveBody).version);
    await respondOrder(req, res);
  };

  const close: RequestHandler = async (req, res) => {
    await delivery.close(staffContext(req), orderId(req), (req.valid.body as ResolveBody).version);
    await respondOrder(req, res);
  };

  const location: RequestHandler = async (req, res) => {
    if (!gpsEnabled()) throw Errors.notFound('Location');
    const task = await delivery.getTask(driver(req), taskId(req));
    if (!['out_for_delivery', 'picked_up'].includes(task.assignment.status))
      throw Errors.notFound('Active delivery');
    const sample = req.valid.body as { at: string };
    const age = Date.now() - Date.parse(sample.at);
    if (age > 90000 || age < -10000)
      throw new AppError('LOCATION_STALE', 422, 'Location timestamp outside allowed window');
    const result = await redis.eval(
      `local old=redis.call('get',KEYS[1])
if old and cjson.decode(old).at>=ARGV[1] then return 0 end
if redis.call('set',KEYS[2],'1','NX','EX',5)==false then return -1 end
redis.call('set',KEYS[1],ARGV[2],'EX',300)
return 1`,
      2,
      'gps:' + taskId(req),
      'gps:limit:' + taskId(req),
      new Date(sample.at).toISOString(),
      JSON.stringify({ ...sample, at: new Date(sample.at).toISOString() }),
    );
    if (result === -1) throw new AppError('LOCATION_RATE_LIMIT', 429, 'Wait five seconds');
    res.sendStatus(204);
  };
  return {
    location,
    startShift,
    endShift,
    currentShifts,
    listTasks,
    getTask,
    accept,
    pickedUp,
    outForDelivery,
    complete,
    fail,
    listDrivers,
    assign,
    unassign,
    retry,
    close,
  };
}
