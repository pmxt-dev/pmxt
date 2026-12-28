import { MarketFilterParams, TradesParams } from '../../BaseExchange';
import { MarketNotFound, NotFound } from '../../errors';
import {
    PaxRawBook,
    PaxRawCandle,
    PaxRawEvent,
    PaxRawFill,
    PaxRawMarket,
    PaxRawOrder,
    PaxRawPosition,
    PaxRawTrade,
    PaxRawBalanceRow,
} from './normalizer';
import {
    CANDLES_PAGE_LIMIT,
    MARKETS_PAGE_LIMIT,
    MAX_MARKET_PAGES,
    MAX_ORDER_PAGES,
    ORDERS_PAGE_LIMIT,
    TRADES_PAGE_LIMIT,
    intervalToMs,
    unwrap,
    PaxSide,
} from './utils';

/** A signed private request: the exact query and body bytes are what gets signed and sent. */
export type PaxPrivateRequest = (
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    options?: { query?: Record<string, unknown>; body?: unknown; headers?: Record<string, string> },
) => Promise<any>;

export interface PaxFetcherContext {
    callApi(operationId: string, params?: Record<string, any>): Promise<any>;
    privateRequest: PaxPrivateRequest;
}

export interface PaxOrderListParams {
    status?: string;
    marketId?: string;
    since?: number;
    until?: number;
    limit?: number;
    cursor?: string;
}

function isNotFound(error: unknown): boolean {
    return error instanceof MarketNotFound || error instanceof NotFound;
}

export class PredictAsiaXFetcher {
    constructor(private readonly ctx: PaxFetcherContext) {}

    // ------------------------------------------------------------------------
    // Public market data
    // ------------------------------------------------------------------------

    /** Every listed (open) market, paged 100 at a time, stopping once `wanted` markets are collected. */
    async fetchRawMarkets(params: MarketFilterParams = {}, wanted?: number): Promise<PaxRawMarket[]> {
        const out: PaxRawMarket[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < MAX_MARKET_PAGES; page++) {
            const query: Record<string, any> = { limit: MARKETS_PAGE_LIMIT };
            if (params.query) query.q = params.query;
            if (cursor) query.cursor = cursor;
            const data = unwrap(await this.ctx.callApi('getMarkets', query)) ?? {};
            const rows: PaxRawMarket[] = Array.isArray(data.markets) ? data.markets : [];
            out.push(...rows);
            cursor = data.page?.next_cursor ?? undefined;
            if (!cursor || rows.length === 0) break;
            if (wanted !== undefined && out.length >= wanted) break;
        }
        return out;
    }

    /** One market by id, or null when the venue does not list it. */
    async fetchRawMarket(marketId: string): Promise<PaxRawMarket | null> {
        try {
            const data = unwrap(await this.ctx.callApi('getMarketsById', { id: marketId })) ?? {};
            return data.market ?? null;
        } catch (error) {
            if (isNotFound(error)) return null;
            throw error;
        }
    }

    async fetchRawEventList(): Promise<PaxRawEvent[]> {
        const data = unwrap(await this.ctx.callApi('getEvents', { limit: 100 })) ?? {};
        return Array.isArray(data.events) ? data.events : [];
    }

    /** One grouped event with all of its markets, or null when there is no such event. */
    async fetchRawEvent(eventId: string): Promise<PaxRawEvent | null> {
        try {
            const data = unwrap(await this.ctx.callApi('getEventsById', { id: eventId }));
            const event = data?.event ?? data;
            return event && event.id ? event : null;
        } catch (error) {
            if (isNotFound(error)) return null;
            throw error;
        }
    }

    async fetchRawBook(marketId: string): Promise<PaxRawBook> {
        return unwrap(await this.ctx.callApi('getMarketsBook', { id: marketId })) ?? {};
    }

    /**
     * A market's candles, oldest first. With `startMs` the range up to `endMs` is read in calls of at most 1000
     * candles; without it, the venue's most recent candles before `endMs` (or now).
     */
    async fetchRawCandles(marketId: string, side: PaxSide, interval: string, startMs?: number, endMs?: number): Promise<PaxRawCandle[]> {
        const read = async (query: Record<string, any>): Promise<PaxRawCandle[]> => {
            const data = unwrap(await this.ctx.callApi('getMarketsCandles', { id: marketId, interval, side, ...query })) ?? {};
            return Array.isArray(data.candles) ? data.candles : [];
        };
        if (startMs === undefined) return read(endMs === undefined ? {} : { end_ms: endMs });
        const intervalMs = intervalToMs(interval);
        const end = endMs ?? Date.now();
        const out: PaxRawCandle[] = [];
        // Buckets are aligned to UTC, so every call starts on a bucket boundary.
        for (let from = startMs - (startMs % intervalMs); from <= end; from += CANDLES_PAGE_LIMIT * intervalMs) {
            // The bucket that holds end_ms is included.
            const to = Math.min(from + CANDLES_PAGE_LIMIT * intervalMs - 1, end);
            out.push(...await read({ start_ms: from, end_ms: to, limit: CANDLES_PAGE_LIMIT }));
        }
        return out;
    }

    /** A market's trades, newest first, paged until `limit` trades or the start of the window. */
    async fetchRawTrades(marketId: string, params: TradesParams): Promise<PaxRawTrade[]> {
        const wanted = params.limit ?? 100;
        const startMs = params.start ? params.start.getTime() : undefined;
        const endMs = params.end ? params.end.getTime() : undefined;
        const out: PaxRawTrade[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 50; page++) {
            const query: Record<string, any> = { id: marketId, limit: TRADES_PAGE_LIMIT };
            if (cursor) query.cursor = cursor;
            const data = unwrap(await this.ctx.callApi('getMarketsTrades', query)) ?? {};
            const rows: PaxRawTrade[] = Array.isArray(data.trades) ? data.trades : [];
            let reachedStart = false;
            for (const row of rows) {
                const t = Number(row.executed_at_ms);
                if (endMs !== undefined && t > endMs) continue;
                if (startMs !== undefined && t < startMs) { reachedStart = true; break; }
                out.push(row);
                if (out.length >= wanted) break;
            }
            cursor = data.next_cursor ?? undefined;
            if (reachedStart || out.length >= wanted || !cursor || rows.length === 0) break;
        }
        return out;
    }

    // ------------------------------------------------------------------------
    // Private: account
    // ------------------------------------------------------------------------

    async fetchRawBalance(): Promise<PaxRawBalanceRow[]> {
        const data = unwrap(await this.ctx.privateRequest('GET', '/v1/balance')) ?? {};
        return Array.isArray(data.balances) ? data.balances : [];
    }

    async fetchRawPositions(): Promise<PaxRawPosition[]> {
        const data = unwrap(await this.ctx.privateRequest('GET', '/v1/positions')) ?? {};
        return Array.isArray(data.positions) ? data.positions : [];
    }

    /** Orders, newest first. Pages until `limit` orders or the last page. */
    async fetchRawOrders(params: PaxOrderListParams = {}): Promise<{ orders: PaxRawOrder[]; nextCursor?: string }> {
        const wanted = params.limit;
        const out: PaxRawOrder[] = [];
        let cursor = params.cursor;
        for (let page = 0; page < MAX_ORDER_PAGES; page++) {
            const pageLimit = wanted !== undefined ? Math.min(ORDERS_PAGE_LIMIT, wanted - out.length) : ORDERS_PAGE_LIMIT;
            const query: Record<string, unknown> = {
                limit: pageLimit,
                status: params.status,
                market_id: params.marketId,
                from_ms: params.since,
                to_ms: params.until,
                cursor,
            };
            const data = unwrap(await this.ctx.privateRequest('GET', '/v1/orders', { query })) ?? {};
            const rows: PaxRawOrder[] = Array.isArray(data.orders) ? data.orders : [];
            out.push(...rows);
            cursor = data.next_cursor ?? undefined;
            if (!cursor || rows.length === 0) break;
            if (wanted !== undefined && out.length >= wanted) break;
        }
        return { orders: out, nextCursor: cursor };
    }

    /** One of your orders by id, or null when it is not one of yours. */
    async fetchRawOrder(orderId: string): Promise<PaxRawOrder | null> {
        try {
            const data = unwrap(await this.ctx.privateRequest('GET', `/v1/orders/${encodeURIComponent(orderId)}`));
            const order = data?.order ?? data;
            return order && order.id ? order : null;
        } catch (error) {
            if (error instanceof NotFound) return null;
            throw error;
        }
    }

    /** Your fills, newest first. */
    async fetchRawFills(params: { marketId?: string; orderId?: string; since?: number; until?: number; limit?: number; cursor?: string }): Promise<PaxRawFill[]> {
        const wanted = params.limit ?? 100;
        const out: PaxRawFill[] = [];
        let cursor = params.cursor;
        for (let page = 0; page < MAX_ORDER_PAGES; page++) {
            const query: Record<string, unknown> = {
                limit: Math.min(ORDERS_PAGE_LIMIT, wanted - out.length),
                market_id: params.marketId,
                order_id: params.orderId,
                from_ms: params.since,
                to_ms: params.until,
                cursor,
            };
            const data = unwrap(await this.ctx.privateRequest('GET', '/v1/fills', { query })) ?? {};
            const rows: PaxRawFill[] = Array.isArray(data.fills) ? data.fills : [];
            out.push(...rows);
            cursor = data.next_cursor ?? undefined;
            if (!cursor || rows.length === 0 || out.length >= wanted) break;
        }
        return out.slice(0, wanted);
    }

    // ------------------------------------------------------------------------
    // Private: trading
    // ------------------------------------------------------------------------

    /** POST /v1/orders. The Idempotency-Key makes a retried request return the first answer. */
    async placeOrder(body: Record<string, unknown>, idempotencyKey: string): Promise<any> {
        return this.ctx.privateRequest('POST', '/v1/orders', { body, headers: { 'Idempotency-Key': idempotencyKey } });
    }

    async placeOrders(orders: Record<string, unknown>[], idempotencyKey: string): Promise<any> {
        return this.ctx.privateRequest('POST', '/v1/orders/batch', {
            body: { orders },
            headers: { 'Idempotency-Key': idempotencyKey },
        });
    }

    async cancelOrder(orderId: string): Promise<{ cancelled?: boolean; current_status?: string }> {
        return unwrap(await this.ctx.privateRequest('DELETE', `/v1/orders/${encodeURIComponent(orderId)}`)) ?? {};
    }

    async cancelAllOrders(marketId?: string): Promise<any> {
        return unwrap(await this.ctx.privateRequest('POST', '/v1/orders/cancel-all', {
            body: marketId ? { market_id: marketId } : {},
        })) ?? {};
    }
}
