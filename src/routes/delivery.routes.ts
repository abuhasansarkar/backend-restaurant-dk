import { point } from './mobile.routes.js';
import { Router } from 'express';
import type { createDeliveryController } from '../controllers/delivery.controller.js';
import { authorize, tenantScope } from '../middlewares/tenant.js';
import { validate } from '../middlewares/validate.js';
import type { AccessService } from '../services/access.service.js';
import * as dv from '../validators/delivery.validators.js';

/**
 * /api/v1/delivery: the driver app (F16). Any staff member holding `delivery.own` in at least one
 * restaurant (drivers; owners hold everything). The service limits every query to the driver's
 * own assignments in restaurants they still drive for.
 */
export function deliveryRoutes(
  access: AccessService,
  controller: ReturnType<typeof createDeliveryController>,
) {
  const router = Router();
  router.use(tenantScope(access), authorize('delivery.own'));

  router.post('/shifts/start', validate({ body: dv.startShiftBody }), controller.startShift);
  router.get('/shifts/current', controller.currentShifts);
  router.post('/shifts/:shiftId/end', validate({ params: dv.shiftParams }), controller.endShift);

  router.put(
    '/tasks/:taskId/location',
    validate({ params: dv.taskParams, body: point }),
    controller.location,
  );
  router.get('/tasks', validate({ query: dv.taskListQuery }), controller.listTasks);
  router.get('/tasks/:taskId', validate({ params: dv.taskParams }), controller.getTask);
  const step = validate({ params: dv.taskParams, body: dv.taskStepBody });
  router.post('/tasks/:taskId/accept', step, controller.accept);
  router.post('/tasks/:taskId/picked-up', step, controller.pickedUp);
  router.post('/tasks/:taskId/out-for-delivery', step, controller.outForDelivery);
  router.post(
    '/tasks/:taskId/complete',
    validate({ params: dv.taskParams, body: dv.completeTaskBody }),
    controller.complete,
  );
  router.post(
    '/tasks/:taskId/fail',
    validate({ params: dv.taskParams, body: dv.failTaskBody }),
    controller.fail,
  );
  return router;
}
