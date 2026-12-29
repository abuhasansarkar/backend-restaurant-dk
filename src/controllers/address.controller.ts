import type { Request, RequestHandler } from 'express';
import type { AddressService } from '../services/address.service.js';
import type { CustomerAddressService } from '../services/customer-address.service.js';
import { Errors } from '../utils/errors.js';
import type {
  AutocompleteQuery,
  CreateSavedAddressBody,
  ReverseQuery,
  UpdateSavedAddressBody,
} from '../validators/address.validators.js';
import {
  addressView,
  areaView,
  postcodeView,
  savedAddressView,
  suggestionView,
} from '../views/address.view.js';

const userId = (req: Request) => {
  if (!req.auth) throw Errors.unauthorized();
  return req.auth.userId;
};
const addressId = (req: Request) => (req.valid.params as { addressId: string }).addressId;

export function createAddressController({
  addresses,
  saved,
}: {
  addresses: AddressService;
  saved: CustomerAddressService;
}) {
  return {
    autocomplete: (async (req, res) => {
      const { q, postcode } = req.valid.query as AutocompleteQuery;
      const [items, area] = await Promise.all([
        addresses.autocomplete(q, postcode),
        addresses.postcodeArea(q),
      ]);
      // What a person types is personal data: browsers may cache it, shared caches may not.
      res.set('Cache-Control', 'private, max-age=300');
      res.json({ items: items.map(suggestionView), area: area && areaView(area) });
    }) as RequestHandler,

    resolve: (async (req, res) => {
      const { providerId } = req.valid.params as { providerId: string };
      res.set('Cache-Control', 'public, max-age=3600');
      res.json(addressView(await addresses.resolve(providerId)));
    }) as RequestHandler,

    reverse: (async (req, res) => {
      const { lat, lng, accuracy } = req.valid.query as ReverseQuery;
      const result = await addresses.reverse({ lat, lng }, accuracy);
      res.set('Cache-Control', 'private, no-store');
      res.json({
        address: addressView(result.address),
        distanceMeters: result.distanceMeters,
        confirm: result.confirm,
      });
    }) as RequestHandler,

    postcode: (async (req, res) => {
      const { code } = req.valid.params as { code: string };
      res.set('Cache-Control', 'public, max-age=86400');
      res.json(postcodeView(await addresses.getPostcode(code)));
    }) as RequestHandler,

    // --- /me/addresses ---
    list: (async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      res.json({ items: (await saved.list(userId(req))).map(savedAddressView) });
    }) as RequestHandler,

    create: (async (req, res) => {
      const row = await saved.create(userId(req), req.valid.body as CreateSavedAddressBody);
      res.status(201).json(savedAddressView(row));
    }) as RequestHandler,

    update: (async (req, res) => {
      const row = await saved.update(
        userId(req),
        addressId(req),
        req.valid.body as UpdateSavedAddressBody,
      );
      res.json(savedAddressView(row));
    }) as RequestHandler,

    remove: (async (req, res) => {
      await saved.delete(userId(req), addressId(req));
      res.status(204).end();
    }) as RequestHandler,
  };
}

export type AddressController = ReturnType<typeof createAddressController>;
