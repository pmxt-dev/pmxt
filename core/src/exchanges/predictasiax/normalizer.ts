import {
    Balance,
    MarketOutcome,
    Order,
    OrderBook,
    OrderLevel,
    Position,
    PriceCandle,
    Trade,
    UnifiedEvent,
    UnifiedMarket,
    UserTrade,
} from '../../types';
import { addBinaryOutcomes } from '../../utils/market-utils';
import { buildSourceMetadata } from '../../utils/metadata';
import {
    PaxSide,
    absoluteUrl,
    complement,
    eventUrl,
    mapMarketStatus,
    marketUrl,
    normalizeCategory,
    roundPrice,
    sideOf,
    toNumber,
    toOptionalNumber,
    toOutcomeId,
} from './utils';

// ----------------------------------------------------------------------------
// Raw venue shapes (only the fields the adapter reads)
// ----------------------------------------------------------------------------

/** A market from GET /v1/markets, GET /v1/markets/{id}, or a market row inside an event. */
export interface PaxRawMarket {
    id: string;
    title?: string;
    question?: string;
    category?: string;
    template_id?: string | null;
    prices?: { yes?: number | string; no?: number | string };
    yes_price?: number | string;
    volume_usd?: string | number;
    volume?: string | number;
    open_interest_usd?: string | number | null;
    status?: string;
    settlement_status?: string;
    settled_outcome?: string | null;
    settled_at?: string | null;
    void_reason?: string | null;
    image_url?: string | null;
    closes_at_ms?: number | null;
    created_at_ms?: number;
    [key: string]: unknown;
}

/** An event from GET /v1/events (with top_markets) or GET /v1/events/{id} (with markets). */
export interface PaxRawEvent {
    id: string;
    title?: string;
    subtitle?: string;
    description?: string;
    category?: string;
    event_date?: string | null;
    status?: string;
    winning_market_id?: string | null;
    image_url?: string | null;
    num_markets?: number;
    total_volume?: string | number;
    markets?: PaxRawMarket[];
    top_markets?: PaxRawMarket[];
    [key: string]: unknown;
}

export interface PaxRawLevel {
    price: string | number;
    size: string | number;
}

/** GET /v1/markets/{id}/book data: every resting order of both outcomes. */
export interface PaxRawBook {
    market_id?: string;
    yes?: { bids?: PaxRawLevel[]; asks?: PaxRawLevel[]; version?: number };
    no?: { bids?: PaxRawLevel[]; asks?: PaxRawLevel[]; version?: number };
    as_of_ms?: number;
}

export interface PaxRawPricePoint {
    time: number;
    probability: number | string;
}

/** A public trade from GET /v1/markets/{id}/trades: the taker's order, priced in that order's outcome. */
export interface PaxRawTrade {
    trade_id: string;
    market_id?: string;
    outcome_index?: number;
    side?: string;
    action?: string;
    price: string | number;
    size: string | number;
    executed_at_ms: number;
}

/** One of your fills from GET /v1/fills. */
export interface PaxRawFill {
    trade_id: string;
    order_id?: string;
    market_id: string;
    side?: string;
    action?: string;
    role?: 'maker' | 'taker';
    price: string | number;
    size: string | number;
    fee_usdt?: string | number;
    executed_at_ms: number;
}

/** An order from GET /v1/orders or GET /v1/orders/{id}. */
export interface PaxRawOrder {
    id: string;
    market_id: string;
    side?: string;
    action?: string;
    kind?: string;
    order_type?: string;
    price?: string | number | null;
    size?: string | number;
    filled_size?: string | number;
    status?: string;
    created_at_ms?: number;
    updated_at_ms?: number;
    client_order_id?: string;
    [key: string]: unknown;
}

export interface PaxRawPosition {
    market_id: string;
    side?: string;
    lots?: number | string;
    size?: number | string;
    avg_price?: number | string;
    notional?: number | string;
    current_price?: number | string;
    mark_price?: number | string;
    unrealized_pnl?: number | string;
    realized_pnl?: number | string;
    [key: string]: unknown;
}

export interface PaxRawBalanceRow {
    asset?: string;
    free?: number | string;
    reserved?: number | string;
    total?: number | string;
}

// Raw fields promoted to first-class unified columns: everything else lands in sourceMetadata.
const PROMOTED_MARKET_KEYS = [
    'id', 'title', 'question', 'category', 'prices', 'yes_price', 'volume_usd', 'volume',
    'open_interest_usd', 'status', 'settlement_status', 'image_url', 'closes_at_ms',
] as const;

const PROMOTED_EVENT_KEYS = [
    'id', 'title', 'description', 'category', 'image_url', 'markets', 'top_markets', 'total_volume',
] as const;

const SIDE_LABEL: Record<PaxSide, string> = { yes: 'Yes', no: 'No' };

export class PredictAsiaXNormalizer {
    // ------------------------------------------------------------------------
    // Markets and events
    // ------------------------------------------------------------------------

    normalizeMarket(raw: PaxRawMarket, eventId?: string): UnifiedMarket | null {
        if (!raw || !raw.id) return null;
        const marketId = String(raw.id);

        const yesPrice = toOptionalNumber(raw.prices?.yes ?? raw.yes_price);
        let noPrice = toOptionalNumber(raw.prices?.no);
        if (noPrice === undefined && yesPrice !== undefined) noPrice = complement(yesPrice);

        const settled = sideOf(raw.settled_outcome);
        const outcomes: MarketOutcome[] = (['yes', 'no'] as PaxSide[]).map((side) => ({
            outcomeId: toOutcomeId(marketId, side),
            marketId,
            label: SIDE_LABEL[side],
            price: (side === 'yes' ? yesPrice : noPrice) ?? 0,
            ...(settled ? { metadata: { winner: settled === side } } : {}),
        }));

        const category = normalizeCategory(raw.category);
        const status = mapMarketStatus(raw.status ?? raw.settlement_status, raw.settled_outcome);
        const openInterest = toOptionalNumber(raw.open_interest_usd);
        const closes = toOptionalNumber(raw.closes_at_ms);

        const market: UnifiedMarket = {
            marketId,
            eventId,
            title: String(raw.title ?? raw.question ?? marketId),
            description: String(raw.question ?? raw.title ?? ''),
            slug: marketId,
            outcomes,
            resolutionDate: closes !== undefined ? new Date(closes) : undefined,
            // The venue reports lifetime volume only; it does not publish a 24h figure per market.
            volume24h: 0,
            volume: toOptionalNumber(raw.volume_usd ?? raw.volume),
            // Resting depth is not part of the market object; read it with fetchOrderBook.
            liquidity: 0,
            openInterest,
            url: marketUrl(marketId),
            image: absoluteUrl(raw.image_url),
            category,
            tags: category ? [category] : [],
            tickSize: 0.01,
            status,
            sourceMetadata: buildSourceMetadata(raw as Record<string, unknown>, PROMOTED_MARKET_KEYS),
        };
        addBinaryOutcomes(market);
        return market;
    }

    normalizeEvent(raw: PaxRawEvent): UnifiedEvent | null {
        if (!raw || !raw.id) return null;
        const eventId = String(raw.id);
        const rows = raw.markets ?? raw.top_markets ?? [];
        const category = normalizeCategory(raw.category);
        const markets = rows
            .map((row) => this.normalizeMarket({ category: raw.category, ...row }, eventId))
            .filter((m): m is UnifiedMarket => m !== null);
        const summed = markets.some((m) => m.volume !== undefined)
            ? markets.reduce((sum, m) => sum + (m.volume ?? 0), 0)
            : undefined;
        return {
            id: eventId,
            title: String(raw.title ?? eventId),
            description: String(raw.description ?? raw.subtitle ?? ''),
            slug: eventId,
            markets,
            volume24h: 0,
            volume: toOptionalNumber(raw.total_volume) ?? summed,
            url: eventUrl(eventId),
            image: absoluteUrl(raw.image_url),
            category,
            tags: category ? [category] : [],
            sourceMetadata: buildSourceMetadata(raw as Record<string, unknown>, PROMOTED_EVENT_KEYS),
        };
    }

    /** A market that belongs to no grouped event, presented as a one-market event. */
    marketAsEvent(market: UnifiedMarket): UnifiedEvent {
        return {
            id: market.marketId,
            title: market.title,
            description: market.description,
            slug: market.marketId,
            markets: [{ ...market, eventId: market.marketId }],
            volume24h: market.volume24h,
            volume: market.volume,
            url: market.url,
            image: market.image,
            category: market.category,
            tags: market.tags,
            sourceMetadata: { standalone_market: true },
        };
    }

    // ------------------------------------------------------------------------
    // Order book
    // ------------------------------------------------------------------------

    /**
     * The order book of one outcome, from both outcome books. A YES buy also fills against NO bids (at 1 - the NO
     * price) and a YES sell against NO asks, so for YES: bids = YES bids + (1 - NO asks), asks = YES asks + (1 - NO
     * bids). NO is the mirror image. Levels at the same price are summed.
     */
    normalizeOrderBook(raw: PaxRawBook, side: PaxSide, limit?: number): OrderBook {
        const own = (side === 'yes' ? raw.yes : raw.no) ?? {};
        const other = (side === 'yes' ? raw.no : raw.yes) ?? {};
        const bids = mergeLevels([
            ...toLevels(own.bids, false),
            ...toLevels(other.asks, true),
        ], 'desc');
        const asks = mergeLevels([
            ...toLevels(own.asks, false),
            ...toLevels(other.bids, true),
        ], 'asc');
        const timestamp = toOptionalNumber(raw.as_of_ms) ?? Date.now();
        return {
            bids: limit !== undefined ? bids.slice(0, limit) : bids,
            asks: limit !== undefined ? asks.slice(0, limit) : asks,
            timestamp,
            datetime: new Date(timestamp).toISOString(),
            sourceMetadata: {
                market_id: raw.market_id,
                yes_version: raw.yes?.version,
                no_version: raw.no?.version,
            },
        };
    }

    // ------------------------------------------------------------------------
    // Price history and trades
    // ------------------------------------------------------------------------

    /**
     * Candles from the probability series (YES price; NO = 1 - YES). Each point is a price observation; the venue
     * series carries no volume, so candles have none.
     */
    normalizeOHLCV(points: PaxRawPricePoint[], side: PaxSide, intervalMs: number): PriceCandle[] {
        const sorted = [...(points ?? [])]
            .filter((p) => p && Number.isFinite(Number(p.time)) && Number.isFinite(Number(p.probability)))
            .sort((a, b) => Number(a.time) - Number(b.time));
        const candles: PriceCandle[] = [];
        let current: PriceCandle | undefined;
        for (const point of sorted) {
            const t = Number(point.time);
            const yes = Number(point.probability);
            const price = roundPrice(side === 'yes' ? yes : 1 - yes);
            const bucket = t - (t % intervalMs);
            if (!current || current.timestamp !== bucket) {
                if (current) candles.push(current);
                current = { timestamp: bucket, open: price, high: price, low: price, close: price };
            } else {
                current.high = Math.max(current.high, price);
                current.low = Math.min(current.low, price);
                current.close = price;
            }
        }
        if (current) candles.push(current);
        return candles;
    }

    /**
     * A public trade in the terms of one outcome. A trade on the other outcome at price q is the same trade at 1 - q
     * in the opposite direction: buying NO at 0.30 sells YES at 0.70.
     */
    normalizeTrade(raw: PaxRawTrade, side: PaxSide): Trade {
        const tradeSide = sideOf(raw.side ?? raw.outcome_index) ?? 'yes';
        const action = String(raw.action ?? '').toLowerCase();
        const price = toNumber(raw.price);
        const same = tradeSide === side;
        let direction: Trade['side'] = 'unknown';
        if (action === 'buy' || action === 'sell') {
            direction = same ? action : (action === 'buy' ? 'sell' : 'buy');
        }
        return {
            id: String(raw.trade_id),
            timestamp: toNumber(raw.executed_at_ms),
            price: same ? price : complement(price),
            amount: toNumber(raw.size),
            side: direction,
            outcomeId: raw.market_id ? toOutcomeId(String(raw.market_id), side) : undefined,
        };
    }

    /** One of your fills: priced in your order's outcome, as filled. */
    normalizeUserTrade(raw: PaxRawFill): UserTrade {
        const side = sideOf(raw.side) ?? 'yes';
        const action = String(raw.action ?? '').toLowerCase();
        return {
            id: String(raw.trade_id),
            timestamp: toNumber(raw.executed_at_ms),
            price: toNumber(raw.price),
            amount: toNumber(raw.size),
            side: action === 'buy' || action === 'sell' ? action : 'unknown',
            outcomeId: toOutcomeId(String(raw.market_id), side),
            orderId: raw.order_id ? String(raw.order_id) : undefined,
            marketId: String(raw.market_id),
            fee: toOptionalNumber(raw.fee_usdt),
            txHash: null,
            chain: null,
            blockNumber: null,
        };
    }

    // ------------------------------------------------------------------------
    // Orders, positions, balance
    // ------------------------------------------------------------------------

    normalizeOrder(raw: PaxRawOrder): Order {
        const side = sideOf(raw.side) ?? 'yes';
        const kind = String(raw.kind ?? raw.order_type ?? 'limit').toLowerCase();
        const amount = toNumber(raw.size);
        const filled = toNumber(raw.filled_size);
        const status = mapOrderStatus(raw.status);
        const price = toOptionalNumber(raw.price);
        return {
            id: String(raw.id),
            marketId: String(raw.market_id),
            outcomeId: toOutcomeId(String(raw.market_id), side),
            side: String(raw.action ?? 'buy').toLowerCase() === 'sell' ? 'sell' : 'buy',
            type: kind === 'market' ? 'market' : 'limit',
            price: price && price > 0 ? price : undefined,
            amount,
            status,
            filled,
            filledShares: filled,
            remaining: status === 'open' || status === 'pending' ? Math.max(0, roundSize(amount - filled)) : 0,
            timestamp: toNumber(raw.created_at_ms, Date.now()),
            txHash: null,
            chain: null,
            blockNumber: null,
        };
    }

    /**
     * The answer of POST /v1/orders (or one ok item of POST /v1/orders/batch). Fills on arrival come in `fills`
     * (same outcome) and `mint_fills` (orders of the other outcome); both are priced in this order's outcome.
     */
    normalizePlacedOrder(
        data: Record<string, any>,
        request: { market_id: string; side: PaxSide; action: 'buy' | 'sell'; order_type: string; price?: string; size: string },
    ): Order {
        const nested = (data.order && typeof data.order === 'object') ? data.order : {};
        const status = String(data.status ?? nested.status ?? '').toUpperCase();
        const amount = Number(request.size);
        const fills = [...(Array.isArray(data.fills) ? data.fills : []), ...(Array.isArray(data.mint_fills) ? data.mint_fills : [])];
        let filled = fills.reduce((sum: number, f: any) => sum + toNumber(f?.size), 0);
        const filledSize = toOptionalNumber(nested.filled_size ?? data.filled_size);
        if (filledSize !== undefined) filled = filledSize;
        const resting = toOptionalNumber(data.resting_size);
        if (fills.length === 0 && filledSize === undefined) {
            if (status === 'FILLED') filled = amount;
            else if (resting !== undefined) filled = Math.max(0, roundSize(amount - resting));
        }
        const unified = mapOrderStatus(status);
        const remaining = unified === 'open'
            ? (resting !== undefined ? resting : Math.max(0, roundSize(amount - filled)))
            : 0;
        const price = request.price !== undefined ? Number(request.price) : undefined;
        return {
            id: String(data.order_id ?? data.orderId ?? data.id ?? nested.order_id ?? nested.id ?? ''),
            marketId: request.market_id,
            outcomeId: toOutcomeId(request.market_id, request.side),
            side: request.action,
            type: request.order_type === 'market' ? 'market' : 'limit',
            price,
            amount,
            status: unified,
            filled: roundSize(filled),
            filledShares: roundSize(filled),
            remaining: roundSize(remaining),
            timestamp: toNumber(nested.created_at_ms, Date.now()),
            txHash: null,
            chain: null,
            blockNumber: null,
        };
    }

    normalizePosition(raw: PaxRawPosition): Position {
        const side = sideOf(raw.side) ?? 'yes';
        const size = toNumber(raw.lots ?? raw.size);
        const entryPrice = toOptionalNumber(raw.avg_price);
        const currentPrice = toOptionalNumber(raw.current_price ?? raw.mark_price);
        const unrealized = toOptionalNumber(raw.unrealized_pnl);
        return {
            marketId: String(raw.market_id),
            outcomeId: toOutcomeId(String(raw.market_id), side),
            outcomeLabel: SIDE_LABEL[side],
            size,
            entryPrice: entryPrice ?? null,
            currentPrice: currentPrice ?? null,
            currentValue: currentPrice !== undefined ? size * currentPrice : null,
            unrealizedPnL: unrealized ?? (currentPrice !== undefined && entryPrice !== undefined ? size * (currentPrice - entryPrice) : null),
            realizedPnL: toOptionalNumber(raw.realized_pnl),
            txHash: null,
            chain: null,
            blockNumber: null,
        };
    }

    normalizeBalance(data: { balances?: PaxRawBalanceRow[] } | PaxRawBalanceRow[] | undefined): Balance[] {
        const rows = Array.isArray(data) ? data : (data?.balances ?? []);
        return rows
            .filter((row) => row && row.asset)
            .map((row) => {
                const available = toNumber(row.free);
                const locked = toNumber(row.reserved);
                const total = toOptionalNumber(row.total) ?? available + locked;
                return { currency: String(row.asset).toUpperCase(), total, available, locked };
            });
    }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

export function mapOrderStatus(status: unknown): Order['status'] {
    switch (String(status ?? '').toUpperCase()) {
        case 'OPEN':
        case 'PARTIAL':
        case 'PARTIALLY_FILLED':
        case 'DUPLICATE':
            return 'open';
        case 'FILLED':
            return 'filled';
        case 'CANCELLED':
        case 'CANCELED':
        case 'EXPIRED':
            return 'canceled';
        case 'REJECTED':
            return 'rejected';
        default:
            return 'pending';
    }
}

function roundSize(value: number): number {
    return Math.round(value * 1e6) / 1e6;
}

function toLevels(levels: PaxRawLevel[] | undefined, mirror: boolean): OrderLevel[] {
    const out: OrderLevel[] = [];
    for (const level of levels ?? []) {
        const price = toOptionalNumber(level?.price);
        const size = toOptionalNumber(level?.size);
        if (price === undefined || size === undefined || size <= 0) continue;
        out.push({ price: mirror ? complement(price) : roundPrice(price), size });
    }
    return out;
}

function mergeLevels(levels: OrderLevel[], order: 'asc' | 'desc'): OrderLevel[] {
    const byPrice = new Map<number, number>();
    for (const level of levels) {
        byPrice.set(level.price, roundSize((byPrice.get(level.price) ?? 0) + level.size));
    }
    return [...byPrice.entries()]
        .map(([price, size]) => ({ price, size }))
        .sort((a, b) => (order === 'asc' ? a.price - b.price : b.price - a.price));
}

/** The book of the other outcome from one consolidated book: bids = 1 - asks, asks = 1 - bids. */
export function mirrorBook(book: OrderBook): OrderBook {
    return {
        ...book,
        bids: book.asks.map((l) => ({ price: complement(l.price), size: l.size })),
        asks: book.bids.map((l) => ({ price: complement(l.price), size: l.size })),
    };
}

