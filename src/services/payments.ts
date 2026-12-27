/**
 * Payment webhook handling.
 *
 * The mock provider signs each event as
 *     X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 *
 * Defences:
 *   * constant-time HMAC comparison over the **raw** body (never re-serialised JSON)
 *   * timestamp tolerance window (replay of an old signed body is rejected)
 *   * `webhook_events` primary key on the event id → replay of a valid event is
 *     acknowledged but processed once (idempotent, 200 with duplicate: true)
 *   * `payments.event_id` is UNIQUE and the order transition is guarded by the
 *     order state machine, so double-processing can never double-accept an order
 */
import { conflict, notFound, unprocessable, unauthorized } from '../lib/errors.js';
import { hmacSha256Hex, safeEqualHex } from '../lib/crypto.js';
import { newId } from '../lib/ids.js';
import { q1, type Db } from '../db/index.js';
import type { Config } from '../config.js';
import type { EventBus } from './events.js';
import type { OrderService, ActingUser } from './orders.js';
import type { OrderRow } from '../domain/types.js';

interface Logger {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
  debug: (obj: unknown, msg?: string) => void;
}

export interface WebhookResult {
  statusCode: number;
  body: Record<string, unknown>;
}

export interface SignatureCheck {
  ok: boolean;
  timestamp?: number;
  signature?: string;
  code?: string;
  message?: string;
}

export interface WebhookBody {
  id: string;
  type: string;
  data: { order_id: string; amount?: number; currency?: string };
}

export class PaymentService {
  readonly #db: Db;
  readonly #config: Config;
  readonly #bus: EventBus;
  readonly #orders: OrderService;
  readonly #log: Logger;
  #processed = 0;
  #duplicates = 0;
  #rejected = 0;

  constructor(deps: { db: Db; config: Config; bus: EventBus; orders: OrderService; log: Logger }) {
    this.#db = deps.db;
    this.#config = deps.config;
    this.#bus = deps.bus;
    this.#orders = deps.orders;
    this.#log = deps.log;
  }

  // -------------------------------------------------------------------------
  // Signature
  // -------------------------------------------------------------------------

  verifySignature(rawBody: string, header: string | undefined): SignatureCheck {
    if (!header) {
      return { ok: false, code: 'MISSING_SIGNATURE', message: 'X-Signature header is required' };
    }
    const parts = header.split(',').map((part) => part.trim());
    let timestamp: number | undefined;
    const signatures: string[] = [];
    for (const part of parts) {
      const [key, value] = part.split('=');
      if (!key || !value) continue;
      if (key === 't') timestamp = Number(value);
      if (key === 'v1') signatures.push(value.toLowerCase());
    }
    if (!timestamp || !Number.isFinite(timestamp) || signatures.length === 0) {
      return { ok: false, code: 'INVALID_SIGNATURE', message: 'Malformed X-Signature header' };
    }
    const expected = hmacSha256Hex(this.#config.webhookSecret, `${timestamp}.${rawBody}`);
    const matched = signatures.some((candidate) => safeEqualHex(candidate, expected));
    if (!matched) {
      return { ok: false, code: 'INVALID_SIGNATURE', message: 'Signature does not match the payload' };
    }
    const skewSeconds = Math.abs(Math.floor(Date.now() / 1000) - timestamp);
    if (skewSeconds > this.#config.webhookToleranceSeconds) {
      return {
        ok: false,
        code: 'SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE',
        message: `Signature timestamp is ${skewSeconds}s away from now (max ${this.#config.webhookToleranceSeconds}s)`,
      };
    }
    return { ok: true, timestamp, signature: expected };
  }

  // -------------------------------------------------------------------------
  // Webhook
  // -------------------------------------------------------------------------

  async handleWebhook(input: { rawBody: string; signature?: string; sourceIp?: string }): Promise<WebhookResult> {
    const check = this.verifySignature(input.rawBody, input.signature);
    if (!check.ok) {
      this.#rejected += 1;
      this.#log.warn({ code: check.code, ip: input.sourceIp }, 'webhook rejected: bad signature');
      throw unauthorized(check.message ?? 'Invalid signature', check.code ?? 'INVALID_SIGNATURE');
    }

    let parsed: WebhookBody;
    try {
      parsed = JSON.parse(input.rawBody) as WebhookBody;
    } catch {
      throw unprocessable('INVALID_WEBHOOK_BODY', 'Webhook body must be valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string' || typeof parsed.type !== 'string') {
      throw unprocessable('INVALID_WEBHOOK_BODY', 'Webhook body must include "id" and "type"');
    }
    const orderId = parsed.data?.order_id;
    if (typeof orderId !== 'string' || !orderId) {
      throw unprocessable('INVALID_WEBHOOK_BODY', 'Webhook body must include "data.order_id"');
    }

    const order = await q1<OrderRow>(this.#db, 'SELECT * FROM orders WHERE id = $1', [orderId]);
    if (!order) throw notFound(`Order ${orderId} not found`, 'ORDER_NOT_FOUND');

    const amount = typeof parsed.data.amount === 'number' ? parsed.data.amount : Number(parsed.data.amount ?? 0);
    const amountMatched = Number.isFinite(amount) && amount === Number(order.total);

    if (parsed.type !== 'payment.succeeded') {
      // Acknowledge unknown event types so the provider stops retrying.
      return {
        statusCode: 200,
        body: { received: true, ignored: true, reason: `unhandled event type "${parsed.type}"`, event_id: parsed.id },
      };
    }

    const outcome = await this.#db.tx(async (tx) => {
      const insertedEvent = await tx.query(
        `INSERT INTO webhook_events (event_id, type, order_id, amount, signature_ts, raw_body, received_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [parsed.id, parsed.type, orderId, Number.isFinite(amount) ? amount : null, check.timestamp ?? null, input.rawBody, Date.now()],
      );
      if (insertedEvent.rowCount === 0) {
        return { duplicate: true as const };
      }

      if (!amountMatched && this.#config.strictPaymentAmount) {
        await tx.query(
          `INSERT INTO payments (id, order_id, event_id, provider, amount, status, amount_matched, created_at)
           VALUES ($1,$2,$3,'mockpay',$4,'AMOUNT_MISMATCH',0,$5)`,
          [newId('pay'), orderId, parsed.id, Number.isFinite(amount) ? amount : 0, Date.now()],
        );
        return { duplicate: false as const, mismatch: true as const, amount };
      }

      const alreadyPaid = await q1<{ payment_status: string }>(
        tx,
        'SELECT payment_status FROM orders WHERE id = $1',
        [orderId],
      );
      if (alreadyPaid?.payment_status === 'PAID') {
        return { duplicate: true as const, already_paid: true as const };
      }

      await tx.query(
        `INSERT INTO payments (id, order_id, event_id, provider, amount, status, amount_matched, created_at)
         VALUES ($1,$2,$3,'mockpay',$4,'SUCCEEDED',$5,$6)
         ON CONFLICT (event_id) DO NOTHING`,
        [newId('pay'), orderId, parsed.id, Number.isFinite(amount) ? amount : Number(order.total), amountMatched ? 1 : 0, Date.now()],
      );
      await tx.query(
        `UPDATE orders SET payment_status = 'PAID', updated_at = $2, version = version + 1 WHERE id = $1`,
        [orderId, Date.now()],
      );
      return { duplicate: false as const, mismatch: false as const, amount_matched: amountMatched };
    });

    if (outcome.duplicate) {
      this.#duplicates += 1;
      return {
        statusCode: 200,
        body: {
          received: true,
          duplicate: true,
          event_id: parsed.id,
          order_id: orderId,
          message: 'Event already processed',
        },
      };
    }

    if ('mismatch' in outcome && outcome.mismatch) {
      throw unprocessable('PAYMENT_AMOUNT_MISMATCH', 'Webhook amount does not match the order total', {
        order_id: orderId,
        expected: Number(order.total),
        received: outcome.amount,
      });
    }

    this.#processed += 1;

    // Post-commit side effects: payment confirms the order and can unblock
    // dispatch if the deployment gates dispatch on payment.
    const systemActor: ActingUser = { actorId: null, role: 'system' };
    let orderAfter = await this.#orders.getById(orderId);

    if (this.#config.autoAcceptAfterPayment && orderAfter.status === 'PLACED') {
      const result = await this.#orders.transition(orderId, 'ACCEPTED', systemActor, {
        payload: { reason: 'payment_succeeded', event_id: parsed.id },
      });
      orderAfter = result.order;
    }
    if (orderAfter.status === 'READY' && !orderAfter.rider_id) {
      await this.#orders.enqueueDispatch(orderId);
    }

    this.#bus.publish(
      `order:${orderId}`,
      'payment_succeeded',
      { payment_status: 'PAID', amount: Number(orderAfter.total), event_id: parsed.id },
      { orderId },
    );

    return {
      statusCode: 200,
      body: {
        received: true,
        duplicate: false,
        event_id: parsed.id,
        order_id: orderId,
        payment_status: 'PAID',
        amount: Number(orderAfter.total),
        amount_matched: outcome.amount_matched ?? true,
        order: await this.#orders.present(orderAfter),
      },
    };
  }

  // -------------------------------------------------------------------------
  // Mock provider (so the demo UI and tests can settle a payment without curl)
  // -------------------------------------------------------------------------

  async mockPay(orderId: string, actor: ActingUser): Promise<WebhookResult> {
    const order = await this.#orders.getById(orderId);
    await this.#orders.assertCanRead(order, actor);
    if (actor.role !== 'customer' && actor.role !== 'admin' && !(this.#config.evalMode && actor.isEval)) {
      throw conflict('PAYMENT_NOT_ALLOWED', 'Only the customer can pay for this order');
    }
    if (order.payment_status === 'PAID') {
      return {
        statusCode: 200,
        body: {
          received: true,
          duplicate: true,
          order_id: orderId,
          payment_status: 'PAID',
          order: await this.#orders.present(order),
        },
      };
    }
    const eventId = `evt_mock_${orderId}_${Date.now()}`;
    const rawBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: Number(order.total), currency: order.currency, provider: 'mockpay' },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = hmacSha256Hex(this.#config.webhookSecret, `${timestamp}.${rawBody}`);
    return this.handleWebhook({
      rawBody,
      signature: `t=${timestamp},v1=${signature}`,
      sourceIp: 'mock-provider',
    });
  }

  async forOrder(orderId: string): Promise<Record<string, unknown>> {
    const order = await this.#orders.getById(orderId);
    const { rows } = await this.#db.query(
      `SELECT id, event_id, provider, amount, status, amount_matched, created_at FROM payments
        WHERE order_id = $1 ORDER BY created_at DESC`,
      [orderId],
    );
    return {
      order_id: orderId,
      payment_status: order.payment_status,
      total: Number(order.total),
      currency: order.currency,
      payments: rows.map((row) => {
        const r = row as unknown as { created_at: number };
        return { ...row, created_at: new Date(Number(r.created_at)).toISOString() };
      }),
    };
  }

  stats(): Record<string, number> {
    return { processed: this.#processed, duplicates: this.#duplicates, rejected: this.#rejected };
  }
}

/** Build a valid signature header – exposed for the simulator and tests. */
export function signWebhook(secret: string, rawBody: string, at: number = Date.now()): string {
  const timestamp = Math.floor(at / 1000);
  const signature = hmacSha256Hex(secret, `${timestamp}.${rawBody}`);
  return `t=${timestamp},v1=${signature}`;
}
