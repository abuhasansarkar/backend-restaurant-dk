import type { RequestHandler } from 'express';
import type { DiscoveryService } from '../services/discovery.service.js';
import type { DiscoveryQuery, SearchQuery } from '../validators/discovery.validators.js';
import { discoveryListView, searchView } from '../views/discovery.view.js';
import type { PublicUrl } from '../views/media.view.js';

/**
 * Public discovery (F11). Answers are computed per request (status, pauses and zones are always
 * current) and never shared-cached: the URL carries the customer's position.
 */
export function createDiscoveryController({
  discovery,
  publicUrl,
}: {
  discovery: DiscoveryService;
  publicUrl: PublicUrl;
}) {
  const list: RequestHandler = async (req, res) => {
    const result = await discovery.list(req.valid.query as DiscoveryQuery);
    res.set('Cache-Control', 'private, no-store');
    res.json(discoveryListView(result, publicUrl));
  };

  const search: RequestHandler = async (req, res) => {
    const result = await discovery.search(req.valid.query as SearchQuery);
    res.set('Cache-Control', 'private, no-store');
    res.json(searchView(result, publicUrl));
  };

  return { list, search };
}

export type DiscoveryController = ReturnType<typeof createDiscoveryController>;
