import { z } from 'zod';
import { GROUP_KEY_HEADER, GROUP_MAX_PARTICIPANTS } from '../../config/group-orders.js';
import { GROUP_ORDER_STATUSES } from '../../models/cart.js';
import {
  addCartItemBody,
  cartRestaurantParams,
  updateCartItemBody,
} from '../../validators/cart.validators.js';
import * as gv from '../../validators/group-order.validators.js';
import { problemResponse, registry } from '../registry.js';
import { CartSchema, LineOfferSchema } from './cart.docs.js';
import { ComboLineSchema } from './combo.docs.js';
import { json } from './merchant.docs.js';

// ---------- F39: group orders ----------

const person = z.object({ id: z.uuid(), name: z.string() });
const names = { nameDa: z.string(), nameEn: z.string().nullable() };
const shared = z.object({
  restaurant: z.object({ id: z.uuid(), slug: z.string().nullable(), name: z.string().nullable() }),
  hostName: z.string(),
  status: z.enum(GROUP_ORDER_STATUSES).openapi({ description: 'locked: the host closed the list' }),
  me: person.nullable().openapi({ description: `Who the ${GROUP_KEY_HEADER} header belongs to` }),
  participants: z.array(person),
  lines: z.array(
    z.object({
      id: z.uuid(),
      participantId: z.uuid().nullable().openapi({ description: 'null: the host' }),
      itemId: z.uuid().nullable(),
      comboId: z.uuid().nullable(),
      nameDa: z.string().nullable(),
      nameEn: z.string().nullable(),
      variant: z.object(names).nullable(),
      options: z.array(z.object(names)),
      combo: ComboLineSchema.nullable(),
      qty: z.number().int(),
      note: z.string().nullable().openapi({ description: 'Only on your own lines' }),
      available: z.boolean(),
      unitPriceOre: z.number().int().nullable(),
      lineTotalOre: z.number().int(),
      offer: LineOfferSchema.nullable(),
    }),
  ),
  subtotalOre: z.number().int(),
});
const SharedGroupSchema = registry.register('GroupOrder', shared);

const cartOk = { description: 'The host’s cart', ...json(CartSchema) };
const listOk = { description: 'The shared list', ...json(SharedGroupSchema) };
const host = '/api/v1/cart/restaurants/{restaurantId}/group';
const link = '/api/v1/group-orders/{token}';
const about =
  'F39: the host shares a link to one restaurant of their cart; others join with a name and add their own food. The host checks out as usual. The link never shows the host’s address, phone or payment.';
const keyHeader = z.object({
  [GROUP_KEY_HEADER]: z.string().openapi({ description: 'The `key` from joining' }),
});
const gone = { 404: problemResponse('GROUP_ORDER_NOT_FOUND (closed or already ordered)') };
const changeErrors = {
  ...gone,
  403: problemResponse('GROUP_KEY_INVALID (join first), CSRF_INVALID'),
  409: problemResponse(
    'GROUP_ORDER_LOCKED, GROUP_WRONG_RESTAURANT, ITEM_UNAVAILABLE, CART_LINE_LIMIT, CART_QTY_LIMIT',
  ),
};

registry.registerPath({
  method: 'post',
  path: host,
  tags: ['Group orders'],
  summary: 'Start a group order for a restaurant (host)',
  description: `${about} Starting again keeps the link. The link’s token is in \`groupOrders\` of the cart.`,
  request: { params: cartRestaurantParams, body: json(gv.startGroupBody) },
  responses: { 201: cartOk, 404: problemResponse('NOT_FOUND (restaurant)') },
});
registry.registerPath({
  method: 'patch',
  path: host,
  tags: ['Group orders'],
  summary: 'Lock or open the list (host)',
  request: { params: cartRestaurantParams, body: json(gv.groupStatusBody) },
  responses: { 200: cartOk, ...gone },
});
registry.registerPath({
  method: 'delete',
  path: host,
  tags: ['Group orders'],
  summary: 'End the group order; the others’ food leaves the cart (host)',
  request: { params: cartRestaurantParams },
  responses: { 200: cartOk, ...gone },
});
registry.registerPath({
  method: 'delete',
  path: `${host}/participants/{participantId}`,
  tags: ['Group orders'],
  summary: 'Remove one person and their food (host)',
  request: { params: gv.groupHostParticipantParams },
  responses: { 200: cartOk, 404: problemResponse('NOT_FOUND') },
});
registry.registerPath({
  method: 'get',
  path: link,
  tags: ['Group orders'],
  summary: 'The shared list behind a link',
  description: about,
  request: { params: gv.groupTokenParams, headers: keyHeader.partial() },
  responses: { 200: listOk, ...gone },
});
registry.registerPath({
  method: 'post',
  path: `${link}/join`,
  tags: ['Group orders'],
  summary: 'Join with a name; returns your own key',
  description: `Keep \`key\` on the device and send it as \`${GROUP_KEY_HEADER}\`. It is shown once. At most ${GROUP_MAX_PARTICIPANTS} people.`,
  request: { params: gv.groupTokenParams, body: json(gv.joinGroupBody) },
  responses: {
    201: { description: 'Joined', ...json(shared.extend({ key: z.string() })) },
    ...gone,
    409: problemResponse('GROUP_NAME_TAKEN, GROUP_ORDER_LOCKED, GROUP_ORDER_FULL'),
    429: problemResponse('RATE_LIMITED'),
  },
});
registry.registerPath({
  method: 'post',
  path: `${link}/items`,
  tags: ['Group orders'],
  summary: 'Add food of the group’s restaurant',
  request: { params: gv.groupTokenParams, headers: keyHeader, body: json(addCartItemBody) },
  responses: { 201: listOk, ...changeErrors },
});
registry.registerPath({
  method: 'patch',
  path: `${link}/items/{lineId}`,
  tags: ['Group orders'],
  summary: 'Change the quantity or note of your own line',
  request: { params: gv.groupLineParams, headers: keyHeader, body: json(updateCartItemBody) },
  responses: { 200: listOk, ...changeErrors },
});
registry.registerPath({
  method: 'delete',
  path: `${link}/items/{lineId}`,
  tags: ['Group orders'],
  summary: 'Remove your own line',
  request: { params: gv.groupLineParams, headers: keyHeader },
  responses: { 200: listOk, ...changeErrors },
});
