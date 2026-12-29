// predicted-crypto-week-02 — "Mochi Steady" grid-lite bot (BTC-USD spot only).
//
// Two modes:
//   Sandbox entrypoint (no arguments, run by the make.fun grader on Node 22):
//     copies PREDICTED.json from /bot to /output/PREDICTED.json. Nothing else.
//   Live bot (`node main.ts --live`, run on the entrant's own machine):
//     trades BTC-USD spot on https://api.predicted.gg with a small limit-order
//     grid around the Kraken mid price. Standard library only; the API key is
//     read from the CT_API_KEY environment variable and never stored in code.
//
// Live strategy (grid-lite):
//   - One buy limit and one sell limit straddle the mid, half-spread ±0.15%.
//   - Buy size 0.02 BTC; position is capped at 0.10 BTC; spot is long-only
//     (a sell is placed only for BTC actually held; no shorting, no perps).
//   - If no fill happens for 6 hours, the half-spread tightens to ±0.06%.
//   - When the position reaches 80% of the cap, the buy-side (adding
//     direction) spread widens to ±0.25% so the bot stops chasing size.
//   - Repricing: when the mid has moved >= 0.08% away from one of this bot's
//     own order prices and at least 45 s passed since the last action on that
//     side, that order alone is cancelled and re-placed at the fresh target.
//   - Only orders tagged mf1.<BOT_COMMIT8>.<n> are ever managed. The bind
//     order (client_order_id "mf1:...") and any untagged order are never
//     touched.
//   - 10 minutes before the window ends (2027-01-04T21:54:00Z) every own
//     order is cancelled and any held BTC is sold with one market order.
//   - If 5 consecutive ticks fail, the process exits so a supervisor can
//     restart it. The order counter `seq` is persisted in .bot-state.json.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Sandbox entrypoint
// ---------------------------------------------------------------------------

function runSandboxEntrypoint(): void {
  const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  mkdirSync(outputDir, { recursive: true });
  try {
    copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
  } catch (err) {
    console.error(`PREDICTED.json could not be copied from ${botDir}: ${(err as Error).message}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Live bot
// ---------------------------------------------------------------------------

const SYMBOL = 'BTC-USD';
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const ORDER_QTY = 0.02;
const MAX_POSITION = 0.10;
const BASE_HALF_SPREAD = 0.0015; // ±0.15%
const TIGHT_HALF_SPREAD = 0.0006; // ±0.06% after 6h without a fill
const WIDE_HALF_SPREAD = 0.0025; // ±0.25% on the adding side near the cap
const NO_FILL_TIGHTEN_MS = 6 * 60 * 60 * 1000;
const POSITION_WIDEN_FRACTION = 0.8;
const REPRICE_DRIFT = 0.0008; // 0.08%
const REPRICE_MIN_INTERVAL_MS = 45_000;
const TICK_MS = 30_000;
const MAX_CONSECUTIVE_TICK_FAILURES = 5;
const WINDOW_END_MS = Date.parse('2027-01-04T21:54:00Z');
const EXIT_LEAD_MS = 10 * 60 * 1000;
const TERMINAL_ORDER_STATUSES = new Set(['filled', 'cancelled', 'canceled', 'rejected', 'expired']);

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = join(SCRIPT_DIR, '.bot-state.json');

function log(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

interface BotState {
  seq: number;
  lastFillAt: number;
  lastActionAt: { buy: number; sell: number };
}

function loadState(): BotState {
  const fallback: BotState = { seq: 0, lastFillAt: 0, lastActionAt: { buy: 0, sell: 0 } };
  try {
    if (!existsSync(STATE_PATH)) return fallback;
    const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8')) as Partial<BotState>;
    return {
      seq: Number.isFinite(parsed.seq) ? Number(parsed.seq) : 0,
      lastFillAt: Number.isFinite(parsed.lastFillAt) ? Number(parsed.lastFillAt) : 0,
      lastActionAt: {
        buy: Number(parsed.lastActionAt?.buy ?? 0) || 0,
        sell: Number(parsed.lastActionAt?.sell ?? 0) || 0,
      },
    };
  } catch {
    return fallback;
  }
}

function saveState(state: BotState): void {
  writeFileSync(STATE_PATH, `${JSON.stringify(state)}\n`, 'utf8');
}

interface Venue {
  baseUrl: string;
  apiKey: string;
}

async function apiJson(venue: Venue, path: string, init: { method?: string; body?: unknown } = {}): Promise<any> {
  const res = await fetch(`${venue.baseUrl.replace(/\/+$/, '')}${path}`, {
    method: init.method ?? 'GET',
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${venue.apiKey}`,
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

/** Mid price for BTC-USD from Kraken's public ticker (predicted.gg serves no quotes). */
async function fetchMid(): Promise<number> {
  const res = await fetch('https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=BTC/USD', {
    signal: AbortSignal.timeout(15_000),
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const doc = (await res.json()) as any;
  const ticker = doc?.result?.['BTC/USD'];
  const ask = Number(ticker?.a?.[0]);
  const bid = Number(ticker?.b?.[0]);
  if (!(ask > 0 && bid > 0)) throw new Error('Kraken ticker missing ask/bid');
  return (ask + bid) / 2;
}

interface OpenOrder {
  id: string;
  clientOrderId: string;
  side: string;
  limitPrice: number;
  qty: number;
  filledQty: number;
}

function isOwnTag(clientOrderId: string, commit8: string): boolean {
  return clientOrderId.startsWith(`mf1.${commit8}.`);
}

function parseOpenOrders(doc: any, commit8: string): OpenOrder[] {
  const items: any[] = Array.isArray(doc?.items) ? doc.items : [];
  const out: OpenOrder[] = [];
  for (const item of items) {
    const status = String(item?.status ?? '').toLowerCase();
    if (TERMINAL_ORDER_STATUSES.has(status)) continue;
    const clientOrderId = String(item?.client_order_id ?? '');
    if (!isOwnTag(clientOrderId, commit8)) continue; // bind + untagged orders are never touched
    if (String(item?.symbol ?? '') !== SYMBOL) continue;
    out.push({
      id: String(item?.id ?? ''),
      clientOrderId,
      side: String(item?.side ?? ''),
      limitPrice: Number(item?.limit_price ?? 0),
      qty: Number(item?.qty ?? 0),
      filledQty: Number(item?.filled_qty ?? 0),
    });
  }
  return out;
}

function latestFillTimeMs(doc: any): number {
  const items: any[] = Array.isArray(doc?.items) ? doc.items : [];
  let latest = 0;
  for (const item of items) {
    for (const key of ['created_at', 'filled_at', 'ts', 'time', 'timestamp']) {
      const parsed = Date.parse(String(item?.[key] ?? ''));
      if (Number.isFinite(parsed) && parsed > latest) latest = parsed;
    }
  }
  return latest;
}

function formatPrice(price: number): string {
  // BTC-USD on predicted.gg is priced in steps of 0.1 (venue order_refused
  // "price_increment" otherwise), so round to the nearest 0.1.
  return (Math.round(price * 10) / 10).toFixed(1);
}

function formatQty(qty: number): string {
  return qty.toFixed(6).replace(/\.?0+$/, '');
}

async function cancelOrder(venue: Venue, order: OpenOrder): Promise<void> {
  try {
    await apiJson(venue, `/v1/orders/${encodeURIComponent(order.id)}`, { method: 'DELETE' });
    return;
  } catch {
    // Fall through to the POST cancel form.
  }
  await apiJson(venue, `/v1/orders/${encodeURIComponent(order.id)}/cancel`, { method: 'POST', body: {} });
}

interface Bot {
  venue: Venue;
  commit8: string;
  state: BotState;
  startedAt: number;
}

async function placeOrder(bot: Bot, side: 'buy' | 'sell', qty: number, limitPrice: number | null): Promise<void> {
  bot.state.seq += 1;
  saveState(bot.state);
  const clientOrderId = `mf1.${bot.commit8}.${bot.state.seq}`;
  const request: Record<string, unknown> = {
    client_order_id: clientOrderId,
    symbol: SYMBOL,
    asset_class: ASSET_CLASS,
    side,
    time_in_force: TIME_IN_FORCE,
  };
  if (limitPrice === null) {
    request.type = 'market';
    request.qty = formatQty(qty);
  } else {
    request.type = 'limit';
    request.qty = formatQty(qty);
    request.limit_price = formatPrice(limitPrice);
  }
  const accepted = await apiJson(bot.venue, '/v1/orders', { method: 'POST', body: request });
  const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
  const status = accepted?.order?.status ?? 'accepted';
  log(`placed ${side} ${request.qty} ${SYMBOL}${limitPrice === null ? ' market' : ` @ ${request.limit_price}`} tag=${clientOrderId} order=${orderId} status=${status}`);
  bot.state.lastActionAt[side] = Date.now();
}

async function reconcile(bot: Bot): Promise<void> {
  const [positionsDoc, ordersDoc, fillsDoc] = await Promise.all([
    apiJson(bot.venue, '/v1/positions'),
    apiJson(bot.venue, '/v1/orders?status=open'),
    apiJson(bot.venue, '/v1/fills'),
  ]);
  const positionCount = Array.isArray(positionsDoc?.items) ? positionsDoc.items.length : 0;
  const openOrders = parseOpenOrders(ordersDoc, bot.commit8);
  const fillCount = Array.isArray(fillsDoc?.items) ? fillsDoc.items.length : 0;
  const latestFill = latestFillTimeMs(fillsDoc);
  if (latestFill > bot.state.lastFillAt) bot.state.lastFillAt = latestFill;
  if (bot.state.lastFillAt === 0) bot.state.lastFillAt = bot.startedAt;
  saveState(bot.state);
  log(`reconcile positions=${positionCount} ownOpenOrders=${openOrders.length} fills=${fillCount} seq=${bot.state.seq}`);
}

async function windDown(bot: Bot): Promise<void> {
  log('window end approaching: cancelling own orders and flattening BTC position');
  const [positionsDoc, ordersDoc] = await Promise.all([
    apiJson(bot.venue, '/v1/positions'),
    apiJson(bot.venue, '/v1/orders?status=open'),
  ]);
  for (const order of parseOpenOrders(ordersDoc, bot.commit8)) {
    await cancelOrder(bot.venue, order);
    log(`cancelled ${order.clientOrderId} (${order.id})`);
  }
  const items: any[] = Array.isArray(positionsDoc?.items) ? positionsDoc.items : [];
  const btc = items.find((p) => String(p?.symbol ?? '') === SYMBOL);
  const held = Number(btc?.qty ?? 0);
  if (held > 0) {
    await placeOrder(bot, 'sell', held, null);
  }
  log('wind-down complete; exiting');
}

async function tick(bot: Bot): Promise<void> {
  const now = Date.now();
  if (now >= WINDOW_END_MS - EXIT_LEAD_MS) {
    await windDown(bot);
    process.exit(0);
  }

  const [accountDoc, positionsDoc, ordersDoc, fillsDoc, mid] = await Promise.all([
    apiJson(bot.venue, '/v1/account'),
    apiJson(bot.venue, '/v1/positions'),
    apiJson(bot.venue, '/v1/orders?status=open'),
    apiJson(bot.venue, '/v1/fills'),
    fetchMid(),
  ]);
  const equity = Number(accountDoc?.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');

  const items: any[] = Array.isArray(positionsDoc?.items) ? positionsDoc.items : [];
  const btc = items.find((p) => String(p?.symbol ?? '') === SYMBOL);
  const position = Math.max(0, Number(btc?.qty ?? 0));
  const positionText = String(btc?.qty ?? '0');

  const fillCount = Array.isArray(fillsDoc?.items) ? fillsDoc.items.length : 0;
  const latestFill = latestFillTimeMs(fillsDoc);
  if (latestFill > bot.state.lastFillAt) {
    bot.state.lastFillAt = latestFill;
    saveState(bot.state);
  }

  const ownOrders = parseOpenOrders(ordersDoc, bot.commit8);
  const ownBuy = ownOrders.find((o) => o.side === 'buy');
  const ownSell = ownOrders.find((o) => o.side === 'sell');
  const ownBuyOpenQty = ownBuy ? Math.max(0, ownBuy.qty - ownBuy.filledQty) : 0;

  const tightened = now - bot.state.lastFillAt >= NO_FILL_TIGHTEN_MS;
  const baseSpread = tightened ? TIGHT_HALF_SPREAD : BASE_HALF_SPREAD;
  const nearCap = position >= MAX_POSITION * POSITION_WIDEN_FRACTION;
  const buySpread = nearCap ? WIDE_HALF_SPREAD : baseSpread;
  const sellSpread = baseSpread;

  const wantBuy = position + ownBuyOpenQty + ORDER_QTY <= MAX_POSITION + 1e-9;
  const buyTarget = mid * (1 - buySpread);
  const wantSell = position > 0;
  const sellQty = Math.min(ORDER_QTY, position);
  const sellTarget = mid * (1 + sellSpread);

  const sides: Array<{
    side: 'buy' | 'sell';
    existing: OpenOrder | undefined;
    wanted: boolean;
    target: number;
    qty: number;
  }> = [
    { side: 'buy', existing: ownBuy, wanted: wantBuy, target: buyTarget, qty: ORDER_QTY },
    { side: 'sell', existing: ownSell, wanted: wantSell, target: sellTarget, qty: sellQty },
  ];

  for (const plan of sides) {
    if (plan.existing && !plan.wanted) {
      await cancelOrder(bot.venue, plan.existing);
      log(`cancelled undesired ${plan.side} ${plan.existing.clientOrderId}`);
      bot.state.lastActionAt[plan.side] = now;
      continue;
    }
    if (!plan.wanted) continue;
    if (!plan.existing) {
      await placeOrder(bot, plan.side, plan.qty, plan.target);
      continue;
    }
    const drift = Math.abs(plan.existing.limitPrice - plan.target) / mid;
    const qtyMismatch = Math.abs(plan.existing.qty - plan.qty) > 1e-9;
    const waited = now - (bot.state.lastActionAt[plan.side] || 0) >= REPRICE_MIN_INTERVAL_MS;
    if ((drift >= REPRICE_DRIFT || qtyMismatch) && waited) {
      await cancelOrder(bot.venue, plan.existing);
      log(`repricing ${plan.side} ${plan.existing.clientOrderId}: drift=${(drift * 100).toFixed(3)}%`);
      await placeOrder(bot, plan.side, plan.qty, plan.target);
    }
  }

  log(`tick mid=${mid.toFixed(2)} pos=${positionText} fills=${fillCount} seq=${bot.state.seq} spread=${(baseSpread * 100).toFixed(2)}%${nearCap ? ' buyWide=0.25%' : ''}`);
}

async function runLiveBot(): Promise<void> {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = (process.env.BOT_COMMIT8?.trim() || process.env.RACE_COMMIT8?.trim() || '00000000').toLowerCase();
  const bot: Bot = {
    venue: { baseUrl, apiKey },
    commit8,
    state: loadState(),
    startedAt: Date.now(),
  };
  log(`live bot start commit8=${commit8} symbol=${SYMBOL} asset_class=${ASSET_CLASS}`);
  await reconcile(bot);

  let failures = 0;
  for (;;) {
    try {
      await tick(bot);
      failures = 0;
    } catch (err) {
      failures += 1;
      log(`tick failed (${failures}/${MAX_CONSECUTIVE_TICK_FAILURES}): ${(err as Error).message}`);
      if (failures >= MAX_CONSECUTIVE_TICK_FAILURES) {
        log('too many consecutive tick failures; exiting for supervisor restart');
        process.exit(1);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, TICK_MS));
  }
}

// ---------------------------------------------------------------------------

if (process.argv.includes('--live')) {
  runLiveBot().catch((err) => {
    console.error(`fatal: ${(err as Error).message}`);
    process.exit(1);
  });
} else {
  runSandboxEntrypoint();
}
