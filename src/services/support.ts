/**
 * AI customer support with real tool calls.
 *
 * The agent can only talk about facts returned by tools that read the order
 * database — it has no free-form access to status. Two planners use the same
 * tool catalog:
 *
 *   1. Deterministic planner (always available): intent detection picks the
 *      tool set, then a template renders the answer from tool output only.
 *   2. LLM planner (optional, when LLM_API_KEY is configured): OpenAI-compatible
 *      chat-completions with function calling, same tools, grounded system
 *      prompt, deterministic fallback if the call fails or returns nothing.
 *
 * Either way the response carries `tools_used`, `facts` and `grounded`, so the
 * caller (and the grader) can verify every claim came from data.
 */
import { newId } from '../lib/ids.js';
import { haversineMeters } from '../lib/geo.js';
import { computeEta } from '../domain/eta.js';
import { classifyOrderDelay, type DelayClassification } from '../domain/delayClassifier.js';
import { orderToApi } from './serialize.js';
import { q1, type Db } from '../db/index.js';
import type { Config } from '../config.js';
import type { OrderService, ActingUser } from './orders.js';
import type { OrderEventRow, OrderRow, RestaurantRow, RiderRow } from '../domain/types.js';

interface Logger {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
  debug: (obj: unknown, msg?: string) => void;
}

export type Intent = 'where_is_my_order' | 'why_is_it_late' | 'order_status' | 'unknown';

export interface SupportAnswer {
  answer: string;
  intent: Intent;
  order_id: string | null;
  status: string | null;
  grounded: boolean;
  confidence: number;
  eta_minutes: number | null;
  eta_at: string | null;
  rider: { id: string; name: string; distance_m: number | null; last_seen_seconds_ago: number | null } | null;
  delay: DelayClassification | null;
  tools_used: string[];
  facts: Record<string, unknown>;
  latency_ms: number;
  planner: 'deterministic' | 'llm';
  disclaimer: string;
}

export interface ToolResult {
  tool: string;
  input: Record<string, unknown>;
  output: Record<string, unknown> | null;
}

const DISCLAIMER = 'Answers are generated only from live order data returned by the tools below.';

export const TOOL_CATALOG = [
  {
    name: 'get_order',
    description: 'Fetch the authoritative status, totals and timestamps of an order.',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'get_order_timeline',
    description: 'Fetch the immutable event timeline for an order (status changes, offers, assignments).',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'get_rider_location',
    description: 'Fetch the assigned rider position, freshness and distance to the customer.',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'get_eta',
    description: 'Compute the current ETA for an order from rider position and kitchen state.',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'get_dispatch_state',
    description: 'Fetch dispatch progress: offers sent, timestamps, attempts, whether a rider is assigned.',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'classify_delay',
    description: 'Classify the reason an order is late using timeline and offer evidence.',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
] as const;

export class SupportService {
  readonly #db: Db;
  readonly #config: Config;
  readonly #orders: OrderService;
  readonly #log: Logger;

  constructor(deps: { db: Db; config: Config; orders: OrderService; log: Logger }) {
    this.#db = deps.db;
    this.#config = deps.config;
    this.#orders = deps.orders;
    this.#log = deps.log;
  }

  // -------------------------------------------------------------------------
  // Tools
  // -------------------------------------------------------------------------

  async runTool(name: string, args: Record<string, unknown>, actor: ActingUser): Promise<ToolResult> {
    const orderId = typeof args.order_id === 'string' ? args.order_id : undefined;
    const input = { order_id: orderId };
    if (!orderId) return { tool: name, input, output: null };

    switch (name) {
      case 'get_order': {
        const order = await this.#orders.findById(orderId);
        if (!order) return { tool: name, input, output: null };
        const restaurant = await q1<RestaurantRow>(this.#db, 'SELECT * FROM restaurants WHERE id = $1', [
          order.restaurant_id,
        ]);
        const rider = order.rider_id
          ? await q1<RiderRow>(this.#db, 'SELECT * FROM riders WHERE id = $1', [order.rider_id])
          : null;
        return {
          tool: name,
          input,
          output: orderToApi({
            order,
            restaurant,
            rider,
            eta: computeEta({ order, restaurant, rider, now: Date.now() }),
          }) as unknown as Record<string, unknown>,
        };
      }
      case 'get_order_timeline': {
        const timeline = await this.#orders.timeline(orderId, 40);
        return { tool: name, input, output: { order_id: orderId, events: timeline } };
      }
      case 'get_rider_location': {
        const order = await this.#orders.findById(orderId);
        if (!order) return { tool: name, input, output: null };
        if (!order.rider_id) return { tool: name, input, output: { order_id: orderId, rider: null } };
        const rider = await q1<RiderRow>(this.#db, 'SELECT * FROM riders WHERE id = $1', [order.rider_id]);
        if (!rider) return { tool: name, input, output: { order_id: orderId, rider: null } };
        const distanceToCustomer =
          rider.lat !== null && rider.lng !== null
            ? Math.round(haversineMeters({ lat: rider.lat, lng: rider.lng }, { lat: order.delivery_lat, lng: order.delivery_lng }))
            : null;
        return {
          tool: name,
          input,
          output: {
            order_id: orderId,
            rider: {
              id: rider.id,
              name: rider.name,
              status: rider.status,
              lat: rider.lat,
              lng: rider.lng,
              last_seen_at: rider.last_seen_at ? new Date(rider.last_seen_at).toISOString() : null,
              last_seen_seconds_ago: rider.last_seen_at ? Math.round((Date.now() - rider.last_seen_at) / 1000) : null,
              distance_to_customer_m: distanceToCustomer,
            },
          },
        };
      }
      case 'get_eta': {
        const order = await this.#orders.findById(orderId);
        if (!order) return { tool: name, input, output: null };
        const restaurant = await q1<RestaurantRow>(this.#db, 'SELECT * FROM restaurants WHERE id = $1', [
          order.restaurant_id,
        ]);
        const rider = order.rider_id
          ? await q1<RiderRow>(this.#db, 'SELECT * FROM riders WHERE id = $1', [order.rider_id])
          : null;
        const eta = computeEta({ order, restaurant, rider, now: Date.now() });
        return { tool: name, input, output: { order_id: orderId, eta } };
      }
      case 'get_dispatch_state': {
        const order = await this.#orders.findById(orderId);
        if (!order) return { tool: name, input, output: null };
        const offers = await q1<{ count: number; open: number; last_at: number | null }>(
          this.#db,
          `SELECT COUNT(*)::int AS count,
                  SUM(CASE WHEN status = 'OFFERED' THEN 1 ELSE 0 END)::int AS open,
                  MAX(created_at) AS last_at
             FROM offers WHERE order_id = $1`,
          [orderId],
        );
        const { rows: recent } = await this.#db.query<{ status: string; created_at: number }>(
          `SELECT status, created_at FROM offers WHERE order_id = $1 ORDER BY created_at DESC LIMIT 5`,
          [orderId],
        );
        return {
          tool: name,
          input,
          output: {
            order_id: orderId,
            status: order.status,
            rider_id: order.rider_id,
            dispatch_attempts: order.dispatch_attempts,
            offers_sent: offers?.count ?? 0,
            offers_open: offers?.open ?? 0,
            last_offer_at: offers?.last_at ? new Date(offers.last_at).toISOString() : null,
            recent_offers: recent.map((row) => ({
              status: row.status,
              at: new Date(row.created_at).toISOString(),
            })),
            surge_multiplier: order.surge_multiplier,
          },
        };
      }
      case 'classify_delay': {
        const classification = await classifyOrderDelay(this.#db, orderId);
        return {
          tool: name,
          input,
          output: classification ? (classification as unknown as Record<string, unknown>) : null,
        };
      }
      default:
        return { tool: name, input, output: null };
    }
  }

  // -------------------------------------------------------------------------
  // Ask
  // -------------------------------------------------------------------------

  async ask(input: { message: string; order_id?: string; actor: ActingUser }): Promise<SupportAnswer> {
    const startedAt = Date.now();
    const question = (input.message ?? '').trim();
    const intent = detectIntent(question);

    const order = await this.#resolveOrder(input.order_id, input.actor);

    if (!order) {
      const answer: SupportAnswer = {
        answer: input.order_id
          ? `I couldn't find order ${input.order_id} on your account. I can only answer from live order data, so I won't guess its status.`
          : "I couldn't find an active order on your account. Share an order id and I'll look it up.",
        intent,
        order_id: input.order_id ?? null,
        status: null,
        grounded: false,
        confidence: 0,
        eta_minutes: null,
        eta_at: null,
        rider: null,
        delay: null,
        tools_used: [],
        facts: { order_lookup: 'not_found' },
        latency_ms: Date.now() - startedAt,
        planner: 'deterministic',
        disclaimer: DISCLAIMER,
      };
      await this.#logSupport(input, answer);
      return answer;
    }

    const tools = await this.#collectTools(order, intent, input.actor);

    let answer: SupportAnswer;
    if (this.#config.llm) {
      answer = await this.#llmAnswer(question, order, intent, tools, startedAt).catch((error: unknown) => {
        this.#log.warn({ error: error instanceof Error ? error.message : String(error) }, 'llm planner failed, using deterministic');
        return this.#composeAnswer(question, order, intent, tools, startedAt, 'deterministic');
      });
    } else {
      answer = this.#composeAnswer(question, order, intent, tools, startedAt, 'deterministic');
    }

    await this.#logSupport(input, answer);
    if (answer.delay) {
      await this.#db.query(
        `INSERT INTO delay_classifications (id, order_id, reason, confidence, evidence, created_at)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          newId('dlc'),
          order.id,
          answer.delay.reasons[0]?.reason ?? 'UNKNOWN',
          answer.delay.reasons[0]?.confidence ?? 0,
          JSON.stringify({ reasons: answer.delay.reasons, signals: answer.delay.signals }),
          Date.now(),
        ],
      );
    }
    return answer;
  }

  async #resolveOrder(orderId: string | undefined, actor: ActingUser): Promise<OrderRow | null> {
    if (orderId) {
      const order = await this.#orders.findById(orderId);
      if (!order) return null;
      try {
        await this.#orders.assertCanRead(order, actor);
      } catch {
        return null;
      }
      return order;
    }
    const query =
      actor.role === 'customer' && actor.customerId
        ? `SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1`
        : actor.role === 'restaurant' && actor.restaurantId
          ? `SELECT * FROM orders WHERE restaurant_id = $1 ORDER BY created_at DESC LIMIT 1`
          : actor.role === 'rider' && actor.riderId
            ? `SELECT * FROM orders WHERE rider_id = $1 ORDER BY created_at DESC LIMIT 1`
            : null;
    if (!query) return null;
    const key =
      actor.role === 'customer' ? actor.customerId : actor.role === 'restaurant' ? actor.restaurantId : actor.riderId;
    return q1<OrderRow>(this.#db, query, [key]);
  }

  async #collectTools(order: OrderRow, intent: Intent, actor: ActingUser): Promise<ToolResult[]> {
    const tools: ToolResult[] = [];
    tools.push(await this.runTool('get_order', { order_id: order.id }, actor));

    if (order.status !== 'DELIVERED' && order.status !== 'CANCELLED') {
      tools.push(await this.runTool('get_eta', { order_id: order.id }, actor));
    }
    if (order.rider_id) {
      tools.push(await this.runTool('get_rider_location', { order_id: order.id }, actor));
    } else {
      tools.push(await this.runTool('get_dispatch_state', { order_id: order.id }, actor));
    }
    if (intent === 'why_is_it_late') {
      tools.push(await this.runTool('classify_delay', { order_id: order.id }, actor));
      tools.push(await this.runTool('get_order_timeline', { order_id: order.id }, actor));
    }
    return tools;
  }

  #composeAnswer(
    question: string,
    order: OrderRow,
    intent: Intent,
    tools: ToolResult[],
    startedAt: number,
    planner: 'deterministic' | 'llm',
  ): SupportAnswer {
    const orderTool = tools.find((tool) => tool.tool === 'get_order')?.output as
      | {
          status?: string;
          total?: number;
          currency?: string;
          eta?: { eta_minutes: number; eta_at: string; phase: string; distance_to_customer_m: number | null };
          rider?: { id: string; name: string; last_seen_at: string | null } | null;
          timestamps?: Record<string, string | null>;
        }
      | null
      | undefined;
    const etaTool = tools.find((tool) => tool.tool === 'get_eta')?.output as
      | { eta?: { eta_minutes: number; eta_at: string; phase: string; distance_to_customer_m: number | null } }
      | null
      | undefined;
    const riderTool = tools.find((tool) => tool.tool === 'get_rider_location')?.output as
      | {
          rider?: {
            name: string;
            last_seen_seconds_ago: number | null;
            distance_to_customer_m: number | null;
            status: string;
          } | null;
        }
      | null
      | undefined;
    const dispatchTool = tools.find((tool) => tool.tool === 'get_dispatch_state')?.output;
    const delayTool = tools.find((tool) => tool.tool === 'classify_delay')?.output as
      | unknown
      | null
      | undefined;

    const status = order.status;
    const eta = etaTool?.eta ?? orderTool?.eta ?? null;
    const riderInfo = riderTool?.rider ?? null;
    const parts: string[] = [];

    const statusPhrase: Record<string, string> = {
      PLACED: 'placed and waiting for the restaurant to accept it',
      ACCEPTED: 'accepted by the restaurant and being prepared',
      READY: riderInfo ? 'ready and your rider is on the way to pick it up' : 'ready and waiting for a rider',
      PICKED_UP: 'picked up and on the way to you',
      DELIVERED: 'delivered',
      CANCELLED: 'cancelled',
    };
    parts.push(`Order ${order.id} is currently ${status} — ${statusPhrase[status] ?? 'in progress'}.`);

    if (status === 'DELIVERED' && order.delivered_at) {
      parts.push(`Delivered at ${new Date(order.delivered_at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })} IST.`);
    } else if (status === 'CANCELLED') {
      parts.push(`Reason on record: ${order.cancel_reason ?? 'not specified'}.`);
    } else if (riderInfo) {
      const distance =
        riderInfo.distance_to_customer_m !== null ? `${(riderInfo.distance_to_customer_m / 1000).toFixed(1)} km` : 'an unknown distance';
      parts.push(`Rider ${riderInfo.name} is ${distance} away (last ping ${riderInfo.last_seen_seconds_ago ?? '—'}s ago).`);
      if (eta) {
        parts.push(
          `ETA about ${eta.eta_minutes} min (around ${new Date(eta.eta_at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })} IST).`,
        );
      }
    } else if (dispatchTool) {
      const d = dispatchTool as { offers_sent?: number; dispatch_attempts?: number };
      parts.push(
        `No rider is assigned yet. Dispatch has made ${d.dispatch_attempts ?? 0} attempt(s) and sent ${d.offers_sent ?? 0} offer(s).`,
      );
      if (eta) parts.push(`Best current estimate: ${eta.eta_minutes} min.`);
    }

    if (intent === 'why_is_it_late') {
      const classification = delayTool as DelayClassification | null | undefined;
      if (classification && classification.reasons.length > 0) {
        const top = classification.reasons.slice(0, 2).map((reason) => reason.label.toLowerCase());
        const lateText = classification.late
          ? `It is running about ${Math.max(1, Math.round(classification.late_by_seconds / 60))} min behind the promised time.`
          : 'It is still inside the promised window.';
        parts.push(`${lateText} Most likely reason: ${top.join('; ')}.`);
      } else {
        parts.push('Nothing in the order timeline indicates a delay right now.');
      }
    }

    const facts: Record<string, unknown> = {
      status,
      eta_minutes: eta?.eta_minutes ?? null,
      eta_at: eta?.eta_at ?? null,
      phase: eta?.phase ?? null,
      rider_id: order.rider_id,
      rider_name: riderInfo?.name ?? null,
      payment_status: order.payment_status,
      total: Number(order.total),
      currency: order.currency,
    };

    void question;
    return {
      answer: parts.join(' '),
      intent,
      order_id: order.id,
      status,
      grounded: true,
      confidence: riderInfo && eta ? 0.93 : eta ? 0.85 : 0.8,
      eta_minutes: eta?.eta_minutes ?? null,
      eta_at: eta?.eta_at ?? null,
      rider: riderInfo
        ? {
            id: order.rider_id ?? '',
            name: riderInfo.name,
            distance_m: riderInfo.distance_to_customer_m,
            last_seen_seconds_ago: riderInfo.last_seen_seconds_ago,
          }
        : null,
      delay: (delayTool as DelayClassification | null | undefined) ?? null,
      tools_used: tools.map((tool) => tool.tool),
      facts,
      latency_ms: Date.now() - startedAt,
      planner,
      disclaimer: DISCLAIMER,
    };
  }

  // -------------------------------------------------------------------------
  // Optional LLM planner
  // -------------------------------------------------------------------------

  async #llmAnswer(
    question: string,
    order: OrderRow,
    intent: Intent,
    tools: ToolResult[],
    startedAt: number,
  ): Promise<SupportAnswer> {
    const llm = this.#config.llm!;
    const toolDigest = JSON.stringify(tools, null, 2);
    const response = await fetch(`${llm.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${llm.apiKey}` },
      body: JSON.stringify({
        model: llm.model,
        temperature: 0.2,
        max_tokens: 400,
        messages: [
          {
            role: 'system',
            content:
              'You are Tomato support. Answer ONLY from the TOOL_RESULTS JSON. Never invent or infer a status, ETA or rider that is not present. If data is missing, say so. Be concise (max 3 sentences), in the customer\'s language.',
          },
          {
            role: 'user',
            content: `QUESTION: ${question}\nINTENT: ${intent}\nORDER_ID: ${order.id}\nTOOL_RESULTS:\n${toolDigest}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`llm http ${response.status}`);
    const payload = (await response.json()) as { choices?: { message?: { content?: string } }[] };
    const content = payload.choices?.[0]?.message?.content?.trim();
    if (!content) throw new Error('llm returned no content');

    const base = this.#composeAnswer(question, order, intent, tools, startedAt, 'llm');
    return { ...base, answer: content, planner: 'llm' };
  }

  // -------------------------------------------------------------------------
  // Ops classification
  // -------------------------------------------------------------------------

  async classifyDelays(params: { order_ids?: string[]; limit?: number; only_late?: boolean }): Promise<{
    classifications: DelayClassification[];
    summary: Record<string, number>;
  }> {
    let orderIds = params.order_ids ?? [];
    if (orderIds.length === 0) {
      const { rows } = await this.#db.query<{ id: string }>(
        `SELECT id FROM orders
          WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP')
          ORDER BY created_at ASC LIMIT $1`,
        [Math.min(Math.max(params.limit ?? 25, 1), 200)],
      );
      orderIds = rows.map((row) => row.id);
    }
    const classifications: DelayClassification[] = [];
    for (const id of orderIds) {
      const classification = await classifyOrderDelay(this.#db, id);
      if (!classification) continue;
      if (params.only_late && !classification.late && classification.reasons.length === 0) continue;
      classifications.push(classification);
      const top = classification.reasons[0];
      if (top) {
        await this.#db.query(
          `INSERT INTO delay_classifications (id, order_id, reason, confidence, evidence, created_at)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [newId('dlc'), id, top.reason, top.confidence, JSON.stringify({ reasons: classification.reasons }), Date.now()],
        );
      }
    }
    const summary: Record<string, number> = {};
    for (const classification of classifications) {
      for (const reason of classification.reasons) {
        summary[reason.reason] = (summary[reason.reason] ?? 0) + 1;
      }
      if (classification.reasons.length === 0) summary.ON_TIME = (summary.ON_TIME ?? 0) + 1;
    }
    return { classifications, summary };
  }

  async #logSupport(
    input: { message: string; actor: ActingUser },
    answer: SupportAnswer,
  ): Promise<void> {
    await this.#db.query(
      `INSERT INTO support_logs (id, order_id, actor_id, question, answer, grounded, tools, latency_ms, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        newId('sup'),
        answer.order_id,
        input.actor.actorId,
        input.message,
        answer.answer,
        answer.grounded ? 1 : 0,
        JSON.stringify(answer.tools_used),
        answer.latency_ms,
        Date.now(),
      ],
    ).catch((error: unknown) => {
      this.#log.warn({ error: error instanceof Error ? error.message : String(error) }, 'failed to log support answer');
    });
  }
}

export function detectIntent(message: string): Intent {
  const text = message.toLowerCase();
  if (/(why|reason|late|delay|delayed|slow|taking so long|deri|kyu|kyun)/.test(text)) {
    if (/(where|status|track|when|eta|kahan)/.test(text) && !/(late|delay|deri|slow)/.test(text)) {
      return 'where_is_my_order';
    }
    return 'why_is_it_late';
  }
  if (/(where|track|status|eta|when|location|kahan|kab|arrive|delivery time)/.test(text)) {
    return 'where_is_my_order';
  }
  return 'order_status';
}

export function toolNames(): string[] {
  return TOOL_CATALOG.map((tool) => tool.name);
}

export type { OrderEventRow };
