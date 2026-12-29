import * as webpush from 'web-push';
import { logger } from '../../config/logger.js';

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Small on purpose (F18 §8): order number and status, never personal details. */
export interface PushPayload {
  title: string;
  body: string;
  /** Path in the web app to open on click. */
  url?: string;
  tag?: string;
}

/** `gone`: the browser dropped the subscription (404/410); the caller deletes it. */
export type PushResult = 'sent' | 'gone';

export interface PushProvider {
  readonly name: string;
  /** null when push is switched off (no VAPID keys): clients then do not subscribe. */
  readonly publicKey: string | null;
  send(target: PushTarget, payload: PushPayload, ttlSeconds: number): Promise<PushResult>;
}

/** Real web push (VAPID). */
export class WebPushProvider implements PushProvider {
  readonly name = 'web-push';

  constructor(
    readonly publicKey: string,
    privateKey: string,
    subject: string,
  ) {
    webpush.setVapidDetails(subject, publicKey, privateKey);
  }

  async send(target: PushTarget, payload: PushPayload, ttlSeconds: number): Promise<PushResult> {
    try {
      await webpush.sendNotification(
        { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
        JSON.stringify(payload),
        { TTL: ttlSeconds, urgency: 'high' },
      );
      return 'sent';
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) return 'gone';
      throw err;
    }
  }
}

/**
 * Development/test provider: records the messages. `goneEndpoints` simulates expired
 * subscriptions. Without VAPID keys in development it still "sends" so flows can be tried.
 */
export class RecordingPushProvider implements PushProvider {
  readonly name = 'recording';
  readonly sent: { target: PushTarget; payload: PushPayload }[] = [];
  readonly goneEndpoints = new Set<string>();

  constructor(readonly publicKey: string | null = 'test-public-key') {}

  async send(target: PushTarget, payload: PushPayload): Promise<PushResult> {
    if (this.goneEndpoints.has(target.endpoint)) return 'gone';
    this.sent.push({ target, payload });
    logger.info({ title: payload.title, body: payload.body }, '[dev push]');
    return 'sent';
  }
}
