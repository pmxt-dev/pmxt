import { ValidationError } from '../../errors';

export const DEFAULT_BASE_URL = 'https://api.predictasiax.com';
export const DEFAULT_WS_URL = 'wss://predictasiax.com/ws';
export const WEB_URL = 'https://predictasiax.com';
/** Every REST path starts with this prefix; the HMAC signature covers it. */
export const API_PREFIX = '/v1';
export const QUOTE_CURRENCY = 'USDT';

/** GET /v1/markets serves at most 100 markets per page. */
export const MARKETS_PAGE_LIMIT = 100;
export const MAX_MARKET_PAGES = 20;
/** GET /v1/orders and GET /v1/fills serve at most 200 rows per page. */
export const ORDERS_PAGE_LIMIT = 200;
export const MAX_ORDER_PAGES = 10;
/** GET /v1/markets/{id}/trades serves at most 200 trades per page. */
export const TRADES_PAGE_LIMIT = 200;
/** POST /v1/orders/batch takes at most 20 orders. */
export const MAX_BATCH_ORDERS = 20;

export const MIN_PRICE = 0.0001;
export const MAX_PRICE = 0.9999;
/** size x price (size x 1 for market orders) must fall inside this range, in USDT. */
export const MIN_NOTIONAL = 1;
export const MAX_NOTIONAL = 100_000;
/** Order sizes carry at most 6 decimals. */
export const SIZE_DECIMALS = 6;

export type PaxSide = 'yes' | 'no';

/** Outcome id = `<market id>:yes` or `<market id>:no`. Market ids never contain ':'. */
export function toOutcomeId(marketId: string, side: PaxSide): string {
    return `${marketId}:${side}`;
}

export function parseOutcomeId(outcomeId: string): { marketId: string; side: PaxSide } {
    const raw = String(outcomeId ?? '').trim();
    const colon = raw.lastIndexOf(':');
    const marketId = colon > 0 ? raw.slice(0, colon) : '';
    const side = colon > 0 ? raw.slice(colon + 1).toLowerCase() : '';
    if (!marketId || (side !== 'yes' && side !== 'no')) {
        throw new ValidationError(
            `Invalid PredictAsiaX outcome id "${outcomeId}". Expected "<market id>:yes" or "<market id>:no" ` +
            `(use market.yes.outcomeId / market.no.outcomeId from fetchMarkets).`,
            'outcomeId',
            'PredictAsiaX',
        );
    }
    return { marketId, side };
}

export function otherSide(side: PaxSide): PaxSide {
    return side === 'yes' ? 'no' : 'yes';
}

/** Converts a YES/NO token from the API ("YES", "no", 0, 1) to a side. */
export function sideOf(value: unknown): PaxSide | undefined {
    if (value === 0 || value === '0') return 'yes';
    if (value === 1 || value === '1') return 'no';
    const s = String(value ?? '').toLowerCase();
    if (s === 'yes') return 'yes';
    if (s === 'no') return 'no';
    return undefined;
}

export function toNumber(value: unknown, fallback = 0): number {
    if (value === null || value === undefined || value === '') return fallback;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : fallback;
}

export function toOptionalNumber(value: unknown): number | undefined {
    if (value === null || value === undefined || value === '') return undefined;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : undefined;
}

/** 1 - p, kept to 4 decimals so complements of grid prices stay exact (1 - 0.95 = 0.05, not 0.0500000004). */
export function complement(price: number): number {
    return Math.round((1 - price) * 10_000) / 10_000;
}

export function roundPrice(price: number): number {
    return Math.round(price * 10_000) / 10_000;
}

/**
 * Tick grid of `limit` and `post_only` orders: 0.01 steps from 0.04 to 0.96, 0.001 steps below 0.04 and above
 * 0.96. `ioc` and `fok` orders only need 4 decimals. A multiple of 0.01 is valid everywhere on the grid.
 */
export function tickSizeAt(price: number): number {
    return price >= 0.04 - 1e-9 && price <= 0.96 + 1e-9 ? 0.01 : 0.001;
}

export function isOnTickGrid(price: number): boolean {
    const units = price * 10_000;
    const rounded = Math.round(units);
    if (Math.abs(units - rounded) > 1e-6) return false;
    return tickSizeAt(price) === 0.01 ? rounded % 100 === 0 : rounded % 10 === 0;
}

export function hasAtMostDecimals(value: number, decimals: number): boolean {
    const scaled = value * 10 ** decimals;
    return Math.abs(scaled - Math.round(scaled)) < 1e-6;
}

/** Plain decimal string with at most `decimals` places, truncated (never rounded up). */
export function toDecimalString(value: number, decimals: number): string {
    const factor = 10 ** decimals;
    const truncated = Math.trunc(value * factor + (value >= 0 ? 1e-7 : -1e-7)) / factor;
    return truncated.toFixed(decimals).replace(/\.?0+$/, '');
}

/** Canonical capitalisation of a venue category ("politics" and "Politics" are the same category). */
export function normalizeCategory(category: unknown): string | undefined {
    const s = String(category ?? '').trim();
    if (!s) return undefined;
    return s.charAt(0).toUpperCase() + s.slice(1);
}

export function absoluteUrl(url: unknown): string | undefined {
    const s = String(url ?? '').trim();
    if (!s) return undefined;
    if (/^https?:\/\//i.test(s)) return s;
    return s.startsWith('/') ? `${WEB_URL}${s}` : undefined;
}

export function marketUrl(marketId: string): string {
    return `${WEB_URL}/market/${encodeURIComponent(marketId)}`;
}

export function eventUrl(eventId: string): string {
    return `${WEB_URL}/event/${encodeURIComponent(eventId)}`;
}

/** Venue market status -> unified status. The list endpoint serves open markets only. */
export function mapMarketStatus(status: unknown, settledOutcome?: unknown): 'active' | 'closed' {
    const s = String(status ?? '').toLowerCase();
    if (settledOutcome !== null && settledOutcome !== undefined && settledOutcome !== '') return 'closed';
    if (s === '' || s === 'open' || s === 'active') return 'active';
    return 'closed';
}

/** Unwraps the `{ data: ... }` envelope most /v1 responses use. */
export function unwrap<T = any>(response: any): T {
    if (response && typeof response === 'object' && 'data' in response && response.data !== undefined) {
        return response.data as T;
    }
    return response as T;
}

/** Parses an interval such as "1m", "15m", "1h", "4h", "1d" or "30s" into milliseconds. */
export function intervalToMs(resolution: string): number {
    const match = /^(\d+)([smhd])$/.exec(String(resolution ?? '').trim());
    if (!match) {
        throw new ValidationError(
            `Invalid resolution "${resolution}". Use a value like 1m, 5m, 15m, 1h, 4h or 1d.`,
            'resolution',
            'PredictAsiaX',
        );
    }
    const n = Number(match[1]);
    const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as 's' | 'm' | 'h' | 'd'];
    if (n <= 0) {
        throw new ValidationError(`Invalid resolution "${resolution}".`, 'resolution', 'PredictAsiaX');
    }
    return n * unit;
}

/** Price-history ranges the venue serves, shortest first. */
export const PRICE_HISTORY_RANGES: ReadonlyArray<{ range: string; spanMs: number }> = [
    { range: '1h', spanMs: 3_600_000 },
    { range: '6h', spanMs: 21_600_000 },
    { range: '1d', spanMs: 86_400_000 },
    { range: '7d', spanMs: 604_800_000 },
    { range: '30d', spanMs: 2_592_000_000 },
    { range: '90d', spanMs: 7_776_000_000 },
];

/** Smallest served range that covers `spanMs` (the longest one when none does). */
export function priceHistoryRangeFor(spanMs: number): string {
    for (const r of PRICE_HISTORY_RANGES) {
        if (spanMs <= r.spanMs) return r.range;
    }
    return PRICE_HISTORY_RANGES[PRICE_HISTORY_RANGES.length - 1].range;
}
