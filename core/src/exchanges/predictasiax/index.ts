import { randomUUID } from 'crypto';
import {
    EventFetchParams,
    ExchangeCredentials,
    ExchangeOptions,
    FetchOrderBookParams,
    HistoryFilterParams,
    MarketFetchParams,
    MyTradesParams,
    OHLCVParams,
    OrderHistoryParams,
    PredictionMarketExchange,
    TradesParams,
} from '../../BaseExchange';
import {
    Balance,
    CreateOrderParams,
    Order,
    OrderBook,
    Position,
    PriceCandle,
    Trade,
    UnifiedEvent,
    UnifiedMarket,
    UserTrade,
} from '../../types';
import { AuthenticationError, InvalidOrder, NotSupported, OrderNotFound, ValidationError } from '../../errors';
import { parseOpenApiSpec } from '../../utils/openapi';
import { validateTradesLimit } from '../../utils/validation';
import { logger } from '../../utils/logger';
import { predictasiaxApiSpec } from './api';
import { PredictAsiaXAuth } from './auth';
import { errorFromCode, predictasiaxErrorMapper } from './errors';
import { PredictAsiaXFetcher } from './fetcher';
import { PaxRawEvent, PaxRawMarket, PredictAsiaXNormalizer } from './normalizer';
import {
    DEFAULT_BASE_URL,
    DEFAULT_WS_URL,
    MAX_BATCH_ORDERS,
    MAX_NOTIONAL,
    MAX_PRICE,
    MIN_NOTIONAL,
    MIN_PRICE,
    PaxSide,
    SIZE_DECIMALS,
    hasAtMostDecimals,
    intervalToMs,
    isOnTickGrid,
    parseOutcomeId,
    priceHistoryRangeFor,
    tickSizeAt,
    toDecimalString,
    unwrap,
} from './utils';
import { PredictAsiaXWebSocket, PredictAsiaXWebSocketConfig } from './websocket';

/** Extra, optional order fields this venue understands on top of CreateOrderParams. */
export interface PredictAsiaXOrderExtras {
    /** GTC (default), IOC, FOK, or PO (post-only). */
    timeInForce?: 'GTC' | 'IOC' | 'FOK' | 'PO';
    /** Rest only; rejected if the order would fill on arrival. Same as timeInForce 'PO'. */
    postOnly?: boolean;
    /** Your id for the order; a retry with the same id is not placed twice. Generated when omitted. */
    clientOrderId?: string;
    /** 0 = the main account (default); 1-63 = one of its subaccounts. */
    subaccountSlot?: number;
}

interface WireOrder {
    market_id: string;
    side: PaxSide;
    action: 'buy' | 'sell';
    order_type: 'limit' | 'market' | 'ioc' | 'fok' | 'post_only';
    size: string;
    price?: string;
    client_order_id: string;
    subaccount_slot?: number;
}

const OPEN_STATUSES = 'open,partially_filled';
const CLOSED_STATUSES = 'filled,cancelled,expired,rejected';

/**
 * PredictAsiaX: binary YES/NO prediction markets settled in USDT, traded on one order book per market.
 *
 * - Market id: the venue id (e.g. `btc-200000-hit-2026`). Outcome id: `<market id>:yes` / `<market id>:no`.
 * - A YES order also trades against NO orders (YES at p = NO at 1 - p), so every book this adapter returns
 *   already includes the other outcome's liquidity.
 * - Prices are USDT per share, 0.0001-0.9999; a winning share settles at 1 USDT. Amounts are shares.
 * - Credentials: `apiKey` (api_... key id) + `apiSecret` (sk_live_...) for HMAC signing, or a single sk_live_...
 *   key, or `apiToken` (OAuth access token). Market data needs no key.
 */
export class PredictAsiaXExchange extends PredictionMarketExchange {
    protected override readonly capabilityOverrides = {
        fetchSeries: false as const,
    };

    private readonly auth?: PredictAsiaXAuth;
    private readonly baseUrl: string;
    private readonly wsUrl: string;
    private readonly wsConfig: PredictAsiaXWebSocketConfig;
    private ws?: PredictAsiaXWebSocket;
    private readonly fetcher: PredictAsiaXFetcher;
    private readonly normalizer = new PredictAsiaXNormalizer();

    constructor(credentials?: ExchangeCredentials, options?: ExchangeOptions & { websocket?: PredictAsiaXWebSocketConfig }) {
        super(credentials, options);
        // markets:read allows 600 requests per minute per key (or per IP without one).
        this.rateLimit = 100;

        if (credentials?.apiKey || credentials?.apiSecret || credentials?.apiToken) {
            this.auth = new PredictAsiaXAuth(credentials);
        }

        this.baseUrl = (credentials?.baseUrl || process.env.PREDICTASIAX_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
        this.wsUrl = process.env.PREDICTASIAX_WS_URL || DEFAULT_WS_URL;
        this.wsConfig = options?.websocket ?? {};

        this.defineImplicitApi(parseOpenApiSpec(predictasiaxApiSpec, this.baseUrl));

        this.fetcher = new PredictAsiaXFetcher({
            callApi: this.callApi.bind(this),
            privateRequest: this.privateRequest.bind(this),
        });
    }

    get name(): string {
        return 'PredictAsiaX';
    }

    // ------------------------------------------------------------------------
    // Transport
    // ------------------------------------------------------------------------

    private ensureAuth(): PredictAsiaXAuth {
        if (!this.auth) {
            throw new AuthenticationError(
                'This operation needs credentials: apiKey (api_...) + apiSecret (sk_live_...), or a single sk_live_... key.',
                'PredictAsiaX',
            );
        }
        return this.auth;
    }

    /**
     * Auth headers for implicit-API private calls. The query string is serialised the way the HTTP client sends it
     * (insertion order, form encoding, null/undefined skipped) and the body as JSON, so the signature covers the
     * exact bytes on the wire.
     */
    protected override sign(method: string, path: string, params: Record<string, any>): Record<string, string> {
        const auth = this.ensureAuth();
        const upper = method.toUpperCase();
        if (upper === 'GET' || upper === 'DELETE') {
            const qs = new URLSearchParams();
            for (const [k, v] of Object.entries(params ?? {})) {
                if (v === undefined || v === null) continue;
                if (Array.isArray(v)) v.forEach((x) => qs.append(k, String(x)));
                else qs.append(k, String(v));
            }
            const query = qs.toString();
            return auth.headers(upper, query ? `${path}?${query}` : path, '');
        }
        const body = params && Object.keys(params).length > 0 ? JSON.stringify(params) : '';
        return auth.headers(upper, path, body);
    }

    protected override mapImplicitApiError(error: any): any {
        throw predictasiaxErrorMapper.mapError(error);
    }

    /** A signed private request. Query keys are sorted; the signed bytes are the sent bytes. */
    private async privateRequest(
        method: 'GET' | 'POST' | 'DELETE',
        path: string,
        options: { query?: Record<string, unknown>; body?: unknown; headers?: Record<string, string> } = {},
    ): Promise<any> {
        const auth = this.ensureAuth();
        const qs = new URLSearchParams();
        for (const key of Object.keys(options.query ?? {}).sort()) {
            const value = options.query![key];
            if (value === undefined || value === null || value === '') continue;
            qs.append(key, String(value));
        }
        const query = qs.toString();
        const pathWithQuery = query ? `${path}?${query}` : path;
        const body = options.body !== undefined ? JSON.stringify(options.body) : '';
        const headers: Record<string, string> = {
            Accept: 'application/json',
            ...(options.headers ?? {}),
            ...auth.headers(method, pathWithQuery, body),
        };
        if (body) headers['Content-Type'] = 'application/json';
        try {
            const response = await this.http.request({
                method,
                url: `${this.baseUrl}${pathWithQuery}`,
                data: body || undefined,
                headers,
                // Send the body string as signed; never re-serialise it.
                transformRequest: [(data: unknown) => data],
            });
            return response.data;
        } catch (error) {
            throw predictasiaxErrorMapper.mapError(error);
        }
    }

    // ------------------------------------------------------------------------
    // Markets and events
    // ------------------------------------------------------------------------

    protected override async fetchMarketsImpl(params?: MarketFetchParams): Promise<UnifiedMarket[]> {
        const p = params ?? {};

        const directId = p.marketId ?? p.slug ?? (p.outcomeId ? parseOutcomeId(p.outcomeId).marketId : undefined);
        if (directId) {
            const raw = await this.fetcher.fetchRawMarket(directId);
            const market = raw ? this.normalizer.normalizeMarket(raw) : null;
            return market ? [market] : [];
        }

        if (p.eventId) {
            const event = await this.fetcher.fetchRawEvent(p.eventId);
            if (event) return this.normalizer.normalizeEvent(event)?.markets ?? [];
            const raw = await this.fetcher.fetchRawMarket(p.eventId);
            const market = raw ? this.normalizer.normalizeMarket(raw) : null;
            return market ? [market] : [];
        }

        // The market list serves open markets only; a settled market is still returned by a direct id lookup.
        if (p.status === 'closed' || p.status === 'inactive') return [];

        const searchIn = p.searchIn ?? 'title';
        const serverQuery = p.query && searchIn === 'title' ? p.query : undefined;
        const raws = await this.fetcher.fetchRawMarkets(
            { query: serverQuery },
            p.sort || (p.query && !serverQuery) ? undefined : p.limit,
        );
        let markets = raws
            .map((raw) => this.normalizer.normalizeMarket(raw))
            .filter((m): m is UnifiedMarket => m !== null);
        if (p.query && !serverQuery) {
            markets = markets.filter((m) => textMatches(p.query!, searchIn, m.title, m.description));
        }
        return sortMarkets(markets, p.sort);
    }

    protected override async fetchEventsImpl(params: EventFetchParams): Promise<UnifiedEvent[]> {
        // The venue has no recurring-series concept.
        if (params.series !== undefined) return [];

        const directId = params.eventId ?? params.slug;
        if (directId) {
            const event = await this.fetcher.fetchRawEvent(directId);
            if (event) {
                const unified = this.normalizer.normalizeEvent(event);
                return unified ? [unified] : [];
            }
            const raw = await this.fetcher.fetchRawMarket(directId);
            const market = raw ? this.normalizer.normalizeMarket(raw) : null;
            return market ? [this.normalizer.marketAsEvent(market)] : [];
        }

        if (params.status === 'closed' || params.status === 'inactive') return [];

        const [eventRows, marketRows] = await Promise.all([
            this.fetcher.fetchRawEventList(),
            this.fetcher.fetchRawMarkets({}),
        ]);
        const fullEvents = await Promise.all(eventRows.map((row) => this.withAllMarkets(row)));
        const events = fullEvents
            .map((row) => this.normalizer.normalizeEvent(row))
            .filter((e): e is UnifiedEvent => e !== null);

        // A market inside a grouped event is listed there, not again on its own.
        const grouped = new Set(events.flatMap((e) => e.markets.map((m) => m.marketId)));
        for (const raw of marketRows) {
            if (grouped.has(String(raw.id))) continue;
            const market = this.normalizer.normalizeMarket(raw);
            if (market) events.push(this.normalizer.marketAsEvent(market));
        }

        let result = events;
        if (params.query) {
            const searchIn = params.searchIn ?? 'title';
            result = result.filter((e) => textMatches(
                params.query!,
                searchIn,
                [e.title, ...e.markets.map((m) => m.title)].join('\n'),
                [e.description, ...e.markets.map((m) => m.description)].join('\n'),
            ));
        }
        if (params.sort === 'volume') result = [...result].sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0));
        return result;
    }

    /** The event list carries the first few markets of an event; fetch the event when it has more. */
    private async withAllMarkets(row: PaxRawEvent): Promise<PaxRawEvent> {
        if (Array.isArray(row.markets)) return row;
        const listed = Array.isArray(row.top_markets) ? row.top_markets.length : 0;
        if (row.num_markets !== undefined && Number(row.num_markets) <= listed) return row;
        return (await this.fetcher.fetchRawEvent(row.id)) ?? row;
    }

    // ------------------------------------------------------------------------
    // Market data
    // ------------------------------------------------------------------------

    async fetchOHLCV(outcomeId: string, params: OHLCVParams): Promise<PriceCandle[]> {
        if (!params?.resolution) {
            throw new ValidationError('fetchOHLCV requires a resolution parameter.', 'resolution', 'PredictAsiaX');
        }
        const { marketId, side } = parseOutcomeId(outcomeId);
        const intervalMs = intervalToMs(params.resolution);
        const now = Date.now();
        const endMs = params.end ? params.end.getTime() : now;
        let startMs = params.start ? params.start.getTime() : undefined;
        if (startMs === undefined && params.limit) startMs = endMs - params.limit * intervalMs;
        const range = priceHistoryRangeFor(now - (startMs ?? now - 86_400_000));
        const points = await this.fetcher.fetchRawPriceHistory(marketId, range);
        let candles = this.normalizer.normalizeOHLCV(points, side, intervalMs)
            .filter((c) => c.timestamp <= endMs && (startMs === undefined || c.timestamp + intervalMs > startMs));
        if (params.limit) candles = candles.slice(-params.limit);
        return candles;
    }

    async fetchOrderBook(outcomeId: string, limit?: number, params?: FetchOrderBookParams): Promise<OrderBook> {
        const resolved = await this.resolveOutcomeAlias(outcomeId, params);
        const { marketId, side } = parseOutcomeId(resolved.outcomeId);
        const raw = await this.fetcher.fetchRawBook(marketId);
        return this.normalizer.normalizeOrderBook(raw, side, limit);
    }

    async fetchOrderBooks(outcomeIds: string[]): Promise<Record<string, OrderBook>> {
        const parsed = outcomeIds.map((id) => ({ id, ...parseOutcomeId(id) }));
        const markets = [...new Set(parsed.map((p) => p.marketId))];
        const books = new Map<string, Awaited<ReturnType<PredictAsiaXFetcher['fetchRawBook']>>>();
        for (const marketId of markets) books.set(marketId, await this.fetcher.fetchRawBook(marketId));
        const result: Record<string, OrderBook> = {};
        for (const p of parsed) result[p.id] = this.normalizer.normalizeOrderBook(books.get(p.marketId)!, p.side);
        return result;
    }

    async fetchTrades(outcomeId: string, params: TradesParams | HistoryFilterParams = {}): Promise<Trade[]> {
        validateTradesLimit(params.limit);
        if ('resolution' in params && params.resolution !== undefined) {
            logger.warn('The "resolution" parameter is deprecated for fetchTrades() and will be ignored.');
        }
        const { marketId, side } = parseOutcomeId(outcomeId);
        const rows = await this.fetcher.fetchRawTrades(marketId, { start: params.start, end: params.end, limit: params.limit });
        return rows.map((row) => this.normalizer.normalizeTrade(row, side));
    }

    // ------------------------------------------------------------------------
    // Account
    // ------------------------------------------------------------------------

    async fetchBalance(_address?: string): Promise<Balance[]> {
        this.ensureAuth();
        return this.normalizer.normalizeBalance(await this.fetcher.fetchRawBalance());
    }

    async fetchPositions(_address?: string): Promise<Position[]> {
        this.ensureAuth();
        const rows = await this.fetcher.fetchRawPositions();
        return rows.map((row) => this.normalizer.normalizePosition(row));
    }

    async fetchMyTrades(params: MyTradesParams = {}): Promise<UserTrade[]> {
        this.ensureAuth();
        const outcome = params.outcomeId ? parseOutcomeId(params.outcomeId) : undefined;
        const rows = await this.fetcher.fetchRawFills({
            marketId: outcome?.marketId ?? params.marketId,
            since: params.since?.getTime(),
            until: params.until?.getTime(),
            limit: params.limit,
            cursor: params.cursor,
        });
        const trades = rows.map((row) => this.normalizer.normalizeUserTrade(row));
        return outcome ? trades.filter((t) => t.outcomeId === params.outcomeId) : trades;
    }

    // ------------------------------------------------------------------------
    // Orders
    // ------------------------------------------------------------------------

    /**
     * Places an order. `amount` is in shares. `type: 'limit'` rests until filled or cancelled; `type: 'market'` fills
     * what the book offers now and cancels the rest. A market order is sent as IOC capped at `price`, or, without a
     * price, at the worst level of the current book (both outcomes) needed to fill `amount`, so it reaches the same
     * liquidity fetchOrderBook shows and its slippage is bounded by that book.
     * Optional extras: `timeInForce` (GTC | IOC | FOK | PO), `postOnly`, `clientOrderId`, `subaccountSlot`.
     */
    async createOrder(params: CreateOrderParams & PredictAsiaXOrderExtras): Promise<Order> {
        this.ensureAuth();
        const priced = await this.withMarketPrice(params);
        const wire = this.buildWireOrder(priced);
        const response = await this.fetcher.placeOrder({ ...wire }, wire.client_order_id);
        const data = unwrap(response) ?? {};
        const status = String(data.status ?? data.order?.status ?? '').toUpperCase();
        if (status === 'REJECTED') {
            const reason = String(data.reject_reason ?? data.rejectReason ?? 'rejected');
            const detail = data.tick ? `${reason} (tick ${data.tick})` : reason;
            throw errorFromCode(reason, `Order rejected: ${detail}`) ?? new InvalidOrder(`Order rejected: ${detail}`, 'PredictAsiaX');
        }
        return { ...this.normalizer.normalizePlacedOrder(data, wire), type: params.type };
    }

    /**
     * A market order without a price gets the worst price of the book levels that cover its amount: asks for a buy,
     * bids for a sell, each outcome's book including the other outcome's orders. With too little depth, the deepest
     * level's price is used and the rest of the order is cancelled.
     */
    private async withMarketPrice<T extends CreateOrderParams>(params: T): Promise<T> {
        if (params.type !== 'market' || (params.price !== undefined && params.price !== null)) return params;
        const { marketId, side } = parseOutcomeId(params.outcomeId);
        const book = this.normalizer.normalizeOrderBook(await this.fetcher.fetchRawBook(marketId), side);
        const levels = params.side === 'buy' ? book.asks : book.bids;
        if (levels.length === 0) {
            throw new InvalidOrder(`No ${params.side === 'buy' ? 'asks' : 'bids'} on the book of ${params.outcomeId} for a market order.`, 'PredictAsiaX');
        }
        const amount = Number(params.amount);
        let covered = 0;
        let worst = levels[0].price;
        for (const level of levels) {
            worst = level.price;
            covered += level.size;
            if (covered >= amount - 1e-9) break;
        }
        return { ...params, price: worst };
    }

    /**
     * Places up to 20 orders in one request (counts once against the orders:create limit). A failed item comes back
     * with status 'rejected' and the others are still placed.
     */
    async createOrders(orders: Array<CreateOrderParams & PredictAsiaXOrderExtras>): Promise<Order[]> {
        this.ensureAuth();
        if (orders.length === 0) return [];
        if (orders.length > MAX_BATCH_ORDERS) {
            throw new InvalidOrder(`createOrders takes at most ${MAX_BATCH_ORDERS} orders per call.`, 'PredictAsiaX');
        }
        const priced = await Promise.all(orders.map((o) => this.withMarketPrice(o)));
        const wire = priced.map((o) => this.buildWireOrder(o));
        const response = await this.fetcher.placeOrders(wire.map((w) => ({ ...w })), `pmxt-batch-${randomUUID()}`);
        const data = unwrap(response) ?? {};
        const byIndex = new Map<number, any>();
        for (const row of Array.isArray(data.results) ? data.results : []) byIndex.set(Number(row.index), row);
        return wire.map((w, i) => {
            const row = byIndex.get(i);
            if (row?.ok && row.data && String(row.data.status ?? '').toUpperCase() !== 'REJECTED') {
                return { ...this.normalizer.normalizePlacedOrder(row.data, w), type: orders[i].type };
            }
            const placed = row?.data ? this.normalizer.normalizePlacedOrder(row.data, w) : undefined;
            return {
                ...(placed ?? {
                    id: '',
                    marketId: w.market_id,
                    outcomeId: `${w.market_id}:${w.side}`,
                    side: w.action,
                    type: orders[i].type,
                    price: w.price !== undefined ? Number(w.price) : undefined,
                    amount: Number(w.size),
                    filled: 0,
                    remaining: 0,
                    timestamp: Date.now(),
                }),
                status: 'rejected',
                filled: placed?.filled ?? 0,
                remaining: 0,
            } as Order;
        });
    }

    async cancelOrder(orderId: string): Promise<Order> {
        this.ensureAuth();
        const result = await this.fetcher.cancelOrder(orderId);
        if (result.cancelled === false && String(result.current_status ?? '').toLowerCase() === 'not_found') {
            throw new OrderNotFound(orderId, 'PredictAsiaX');
        }
        const raw = await this.fetcher.fetchRawOrder(orderId);
        if (raw) return this.normalizer.normalizeOrder(raw);
        return {
            id: orderId,
            marketId: '',
            outcomeId: '',
            side: 'buy',
            type: 'limit',
            amount: 0,
            status: result.cancelled ? 'canceled' : 'pending',
            filled: 0,
            remaining: 0,
            timestamp: Date.now(),
        };
    }

    /** Cancels every resting order, or those of one market (market id or outcome id). Returns the cancelled order ids. */
    async cancelAllOrders(marketId?: string): Promise<string[]> {
        this.ensureAuth();
        const market = marketId ? (marketId.includes(':') ? parseOutcomeId(marketId).marketId : marketId) : undefined;
        const data = await this.fetcher.cancelAllOrders(market);
        const rows: any[] = Array.isArray(data.results) ? data.results : [];
        return rows.filter((r) => r?.cancelled).map((r) => String(r.order_id));
    }

    async fetchOrder(orderId: string): Promise<Order> {
        this.ensureAuth();
        const raw = await this.fetcher.fetchRawOrder(orderId);
        if (!raw) throw new OrderNotFound(orderId, 'PredictAsiaX');
        return this.normalizer.normalizeOrder(raw);
    }

    /** Resting orders, of every market or of one (market id or outcome id). */
    async fetchOpenOrders(marketId?: string): Promise<Order[]> {
        this.ensureAuth();
        const outcome = marketId && marketId.includes(':') ? parseOutcomeId(marketId) : undefined;
        const { orders } = await this.fetcher.fetchRawOrders({ status: OPEN_STATUSES, marketId: outcome?.marketId ?? marketId });
        const unified = orders.map((o) => this.normalizer.normalizeOrder(o));
        return outcome ? unified.filter((o) => o.outcomeId === marketId) : unified;
    }

    async fetchClosedOrders(params: OrderHistoryParams = {}): Promise<Order[]> {
        return this.fetchOrderHistory(CLOSED_STATUSES, params);
    }

    async fetchAllOrders(params: OrderHistoryParams = {}): Promise<Order[]> {
        return this.fetchOrderHistory(undefined, params);
    }

    private async fetchOrderHistory(status: string | undefined, params: OrderHistoryParams): Promise<Order[]> {
        this.ensureAuth();
        const outcome = params.marketId && params.marketId.includes(':') ? parseOutcomeId(params.marketId) : undefined;
        const { orders } = await this.fetcher.fetchRawOrders({
            status,
            marketId: outcome?.marketId ?? params.marketId,
            since: params.since?.getTime(),
            until: params.until?.getTime(),
            limit: params.limit,
            cursor: params.cursor,
        });
        const unified = orders.map((o) => this.normalizer.normalizeOrder(o));
        return outcome ? unified.filter((o) => o.outcomeId === params.marketId) : unified;
    }

    /** Validates an order locally (tick grid, price range, size decimals, notional) and builds the request body. */
    private buildWireOrder(params: CreateOrderParams & PredictAsiaXOrderExtras): WireOrder {
        const { marketId, side } = parseOutcomeId(params.outcomeId);
        if (params.marketId && params.marketId !== marketId) {
            throw new ValidationError(
                `outcomeId "${params.outcomeId}" does not belong to market "${params.marketId}".`,
                'outcomeId',
                'PredictAsiaX',
            );
        }
        if (params.side !== 'buy' && params.side !== 'sell') {
            throw new InvalidOrder('side must be "buy" or "sell".', 'PredictAsiaX');
        }
        if (params.denom === 'usdc') {
            throw new InvalidOrder('PredictAsiaX order amounts are in shares (denom "shares").', 'PredictAsiaX');
        }
        const amount = Number(params.amount);
        const size = Number.isFinite(amount) && amount > 0 ? toDecimalString(amount, SIZE_DECIMALS) : '';
        if (!size || Number(size) <= 0) {
            throw new InvalidOrder(`amount must be a positive number of shares (at most ${SIZE_DECIMALS} decimals).`, 'PredictAsiaX');
        }

        const tif = params.timeInForce ? String(params.timeInForce).toUpperCase() : undefined;
        let orderType: WireOrder['order_type'];
        if (params.type === 'market') {
            orderType = params.price !== undefined && params.price !== null ? 'ioc' : 'market';
        } else if (params.type === 'limit') {
            if (params.postOnly || tif === 'PO') orderType = 'post_only';
            else if (tif === 'IOC') orderType = 'ioc';
            else if (tif === 'FOK') orderType = 'fok';
            else if (tif === undefined || tif === 'GTC') orderType = 'limit';
            else throw new NotSupported(`timeInForce must be GTC, IOC, FOK or PO (orders have no time-based expiry).`, 'PredictAsiaX');
        } else {
            throw new InvalidOrder('type must be "limit" or "market".', 'PredictAsiaX');
        }

        let price: string | undefined;
        if (orderType !== 'market') {
            const p = Number(params.price);
            if (!Number.isFinite(p)) {
                throw new InvalidOrder(`A ${orderType} order needs a price.`, 'PredictAsiaX');
            }
            if (p < MIN_PRICE || p > MAX_PRICE) {
                throw new InvalidOrder(`price must be between ${MIN_PRICE} and ${MAX_PRICE}.`, 'PredictAsiaX');
            }
            if (!hasAtMostDecimals(p, 4)) {
                throw new InvalidOrder('price takes at most 4 decimal places.', 'PredictAsiaX');
            }
            if ((orderType === 'limit' || orderType === 'post_only') && !isOnTickGrid(p)) {
                throw new InvalidOrder(
                    `price ${p} is off the tick grid (${tickSizeAt(p)} here: 0.01 steps from 0.04 to 0.96, 0.001 outside). ` +
                    'Use timeInForce IOC or FOK for a 4-decimal price.',
                    'PredictAsiaX',
                );
            }
            price = toDecimalString(p, 4);
        }

        const notional = Number(size) * (price !== undefined ? Number(price) : 1);
        if (params.side === 'buy' && notional < MIN_NOTIONAL) {
            throw new InvalidOrder(
                `Order value ${notional.toFixed(4)} USDT is below the ${MIN_NOTIONAL} USDT minimum (size x price; size x 1 for market orders).`,
                'PredictAsiaX',
            );
        }
        if (notional > MAX_NOTIONAL) {
            throw new InvalidOrder(`Order value ${notional} USDT is above the ${MAX_NOTIONAL} USDT maximum.`, 'PredictAsiaX');
        }

        const wire: WireOrder = {
            market_id: marketId,
            side,
            action: params.side,
            order_type: orderType,
            size,
            client_order_id: params.clientOrderId ? String(params.clientOrderId) : `pmxt-${randomUUID()}`,
        };
        if (price !== undefined) wire.price = price;
        if (params.subaccountSlot !== undefined) wire.subaccount_slot = params.subaccountSlot;
        return wire;
    }

    // ------------------------------------------------------------------------
    // WebSocket
    // ------------------------------------------------------------------------

    private socket(): PredictAsiaXWebSocket {
        if (!this.ws) this.ws = new PredictAsiaXWebSocket(this.wsUrl, this.wsConfig);
        return this.ws;
    }

    async watchOrderBook(outcomeId: string, limit?: number, params: Record<string, any> = {}): Promise<OrderBook> {
        const resolved = await this.resolveOutcomeAlias(outcomeId, params);
        const { marketId, side } = parseOutcomeId(resolved.outcomeId);
        const book = await this.socket().watchOrderBook(marketId, side);
        return limit !== undefined ? { ...book, bids: book.bids.slice(0, limit), asks: book.asks.slice(0, limit) } : book;
    }

    async watchTrades(outcomeId: string, _address?: string, _since?: number, _limit?: number): Promise<Trade[]> {
        const { marketId, side } = parseOutcomeId(outcomeId);
        return this.socket().watchTrades(marketId, side);
    }

    async unwatchOrderBook(outcomeId: string): Promise<void> {
        const { marketId } = parseOutcomeId(outcomeId);
        if (this.ws) await this.ws.unwatchOrderBook(marketId);
    }

    async close(): Promise<void> {
        if (this.ws) {
            await this.ws.close();
            this.ws = undefined;
        }
    }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function textMatches(query: string, searchIn: 'title' | 'description' | 'both', title: string, description: string): boolean {
    const needle = query.toLowerCase();
    const inTitle = title.toLowerCase().includes(needle);
    const inDescription = description.toLowerCase().includes(needle);
    if (searchIn === 'description') return inDescription;
    if (searchIn === 'both') return inTitle || inDescription;
    return inTitle;
}

function sortMarkets(markets: UnifiedMarket[], sort?: MarketFetchParams['sort']): UnifiedMarket[] {
    if (sort === 'volume') return [...markets].sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0));
    if (sort === 'liquidity') return [...markets].sort((a, b) => (b.openInterest ?? 0) - (a.openInterest ?? 0));
    if (sort === 'newest') {
        const created = (m: UnifiedMarket) => Number((m.sourceMetadata as Record<string, unknown> | undefined)?.created_at_ms ?? 0);
        return [...markets].sort((a, b) => created(b) - created(a));
    }
    return markets;
}

export type { PaxRawMarket };
