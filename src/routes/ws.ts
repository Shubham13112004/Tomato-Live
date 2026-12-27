/**
 * WebSocket gateway (in addition to SSE) — documented in the README.
 *
 * Client → server (JSON):
 *   {"t":"auth","token":"<jwt>"}                 authenticate (or use ?token=)
 *   {"t":"subscribe","order_id":"ord_..."}       subscribe to an order
 *   {"t":"unsubscribe","order_id":"ord_..."}
 *   {"t":"ping"}                                 keepalive
 *
 * Server → client (JSON):
 *   {"type":"welcome"|"snapshot"|"event"|"error"|"pong","data":{...},"at":"..."}
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { toAuthContext, type JwtPayload } from '../http/auth.js';
import { orderChannel, riderChannel } from '../services/events.js';
import { actingUserFromAuth } from '../services/orders.js';
import type { AppContext } from '../app.js';
import type { AuthContext } from '../domain/types.js';

interface WsLike {
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  readyState: number;
}

const OPEN = 1;

export async function wsRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get(
    '/ws',
    {
      websocket: true,
      schema: {
        tags: ['orders'],
        summary: 'Realtime gateway (WebSocket)',
        description: 'Auth then subscribe to an order or a rider channel. See README for the message protocol.',
        querystring: { type: 'object', additionalProperties: true, properties: { token: { type: 'string' } } },
      },
    },
    (socketArg: unknown, request: FastifyRequest) => {
      const socket = socketArg as WsLike;
      let auth: AuthContext | null = null;
      const unsubscribes = new Map<string, () => void>();

      const send = (type: string, data: unknown): void => {
        if (socket.readyState !== OPEN) return;
        try {
          socket.send(JSON.stringify({ type, data, at: new Date().toISOString() }));
        } catch {
          // socket closed
        }
      };

      const verify = (token: string | undefined): AuthContext | null => {
        if (!token) return null;
        try {
          return toAuthContext(app.jwt.verify<JwtPayload>(token));
        } catch {
          return null;
        }
      };

      const query = request.query as { token?: string };
      const header = request.headers.authorization;
      const headerToken =
        typeof header === 'string' && header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : undefined;
      auth = verify(query.token) ?? verify(headerToken);

      const subscribeOrder = async (orderId: string): Promise<void> => {
        if (!auth) {
          send('error', { code: 'UNAUTHORIZED', message: 'Send {"t":"auth","token":"<jwt>"} first' });
          return;
        }
        const order = await ctx.orders.findById(orderId);
        if (!order) {
          send('error', { code: 'ORDER_NOT_FOUND', message: `Order ${orderId} not found` });
          return;
        }
        try {
          await ctx.orders.assertCanRead(order, actingUserFromAuth(auth));
        } catch {
          send('error', { code: 'ORDER_ACCESS_DENIED', message: 'You cannot track this order' });
          return;
        }
        if (unsubscribes.has(orderId)) return;
        const off = ctx.bus.subscribe(orderChannel(orderId), (event) => {
          send('event', { channel: `order:${orderId}`, ...event });
        });
        unsubscribes.set(orderId, off);
        send('snapshot', await ctx.tracking.snapshot(orderId));
      };

      const subscribeRider = (riderId: string): void => {
        if (!auth) {
          send('error', { code: 'UNAUTHORIZED', message: 'Authenticate first' });
          return;
        }
        if (auth.role !== 'admin' && auth.riderId !== riderId) {
          send('error', { code: 'RIDER_SCOPE_FORBIDDEN', message: 'You may only stream your own rider channel' });
          return;
        }
        const channel = riderChannel(riderId);
        if (unsubscribes.has(channel)) return;
        const off = ctx.bus.subscribe(channel, (event) => {
          send('event', { channel, ...event });
        });
        unsubscribes.set(channel, off);
        send('subscribed', { channel });
      };

      socket.on('message', (raw: unknown) => {
        let message: Record<string, unknown>;
        try {
          const text = typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8');
          message = JSON.parse(text) as Record<string, unknown>;
        } catch {
          send('error', { code: 'INVALID_MESSAGE', message: 'Expected JSON' });
          return;
        }
        void (async () => {
          switch (message.t) {
            case 'auth': {
              auth = verify(typeof message.token === 'string' ? message.token : undefined);
              if (!auth) {
                send('error', { code: 'INVALID_TOKEN', message: 'Token rejected' });
                return;
              }
              send('welcome', { actor: { id: auth.actorId, role: auth.role, name: auth.name } });
              return;
            }
            case 'subscribe': {
              if (typeof message.rider_id === 'string') {
                subscribeRider(message.rider_id);
                return;
              }
              if (typeof message.order_id === 'string') {
                await subscribeOrder(message.order_id);
                return;
              }
              send('error', { code: 'INVALID_MESSAGE', message: 'subscribe needs order_id or rider_id' });
              return;
            }
            case 'unsubscribe': {
              const key = typeof message.order_id === 'string' ? orderChannel(message.order_id) : null;
              if (key && unsubscribes.has(key)) {
                unsubscribes.get(key)!();
                unsubscribes.delete(key);
              }
              send('unsubscribed', { order_id: message.order_id ?? null });
              return;
            }
            case 'ping':
              send('pong', { time: Date.now() });
              return;
            default:
              send('error', { code: 'INVALID_MESSAGE', message: `Unknown message type "${String(message.t)}"` });
          }
        })().catch((error: unknown) => {
          send('error', {
            code: 'WS_HANDLER_ERROR',
            message: error instanceof Error ? error.message : 'handler failed',
          });
        });
      });

      socket.on('close', () => {
        for (const off of unsubscribes.values()) off();
        unsubscribes.clear();
      });

      send('welcome', {
        service: 'tomato-live',
        authenticated: Boolean(auth),
        protocol: {
          client: ['auth', 'subscribe', 'unsubscribe', 'ping'],
          server: ['welcome', 'snapshot', 'event', 'error', 'pong', 'subscribed', 'unsubscribed'],
        },
      });
    },
  );
}
