/**
 * Fixture tests for the PredictAsiaX adapter. No network I/O.
 *
 * PredictAsiaX runs binary YES/NO markets on one order book per market: a YES order at p also trades against NO
 * orders at 1 - p. The money-critical parts covered here:
 * - outcomeId <-> (market, side) round-trip (a broken encoding routes an order to the wrong outcome);
 * - the consolidated book (each outcome's book includes the other outcome's liquidity, complemented);
 * - trade direction when a trade printed on the other outcome is shown in this outcome's terms;
 * - order validation (tick grid, price range, notional) and the request body sent;
 * - the HMAC signature covers the exact bytes sent;
 * - the WebSocket book stays in sequence and resyncs on a gap.
 */

import { createHmac } from 'crypto';
import { PredictAsiaXExchange } from '../../src/exchanges/predictasiax';
import { PredictAsiaXAuth } from '../../src/exchanges/predictasiax/auth';
import { errorFromCode, predictasiaxErrorMapper } from '../../src/exchanges/predictasiax/errors';
import {
    PaxRawBook,
    PaxRawEvent,
    PaxRawMarket,
    PredictAsiaXNormalizer,
    mapOrderStatus,
    mirrorBook,
} from '../../src/exchanges/predictasiax/normalizer';
import {
    complement,
    intervalToMs,
    isOnTickGrid,
    parseOutcomeId,
    sideOf,
    toDecimalString,
    toOutcomeId,
} from '../../src/exchanges/predictasiax/utils';
import { PredictAsiaXWebSocket } from '../../src/exchanges/predictasiax/websocket';
import {
    AuthenticationError,
    InsufficientFunds,
    InvalidOrder,
    MarketNotFound,
    OrderNotFound,
    RateLimitExceeded,
    ValidationError,
} from '../../src/errors';

// ============================================================================
// Fixtures (shapes of the live /v1 API)
// ============================================================================

const rawMarket: PaxRawMarket = Object.freeze({
    id: 'btc-200000-hit-2026',
    template_id: null,
    title: 'Will Bitcoin reach $200,000 by end of 2026?',
    category: 'crypto',
    question: 'Will Bitcoin reach $200,000 by end of 2026?',
    prices: { yes: 0.0489, no: 0.9511 },
    volume_usd: '6943.421',
    open_interest_usd: '2383.33',
    status: 'open',
    opens_at_ms: null,
    closes_at_ms: 1798761599000,
    created_at_ms: 1796351553153,
}) as PaxRawMarket;

const rawEvent: PaxRawEvent = Object.freeze({
    id: 'dem-primary-2028-winner',
    title: 'Who will win the 2028 Democratic presidential nomination?',
    subtitle: 'Politics • US Election',
    description: 'The Democratic Party nominee for the 2028 US presidential election.',
    category: 'Politics',
    event_date: '2028-07-31T00:00:00.000Z',
    status: 'active',
    winning_market_id: null,
    image_url: null,
    num_markets: 2,
    total_volume: '26579.33',
    top_markets: [
        {
            id: 'harris-2028',
            title: 'Will Kamala Harris win the 2028 Democratic presidential nomination?',
            yes_price: '0.1527',
            volume: '11192.19',
            settlement_status: 'open',
            settled_outcome: null,
            image_url: '/market-images/harris-2028.jpg',
        },
        {
            id: 'whitmer-2028',
            title: 'Will Gretchen Whitmer win the 2028 Democratic presidential nomination?',
            yes_price: '0.06',
            volume: '15387.14',
            settlement_status: 'open',
            settled_outcome: null,
            image_url: '/market-images/whitmer-2028.jpg',
        },
    ],
}) as PaxRawEvent;

/** YES bids 0.93/0.92, YES ask 0.97; NO bid 0.02 (= YES ask 0.98), NO ask 0.06 (= YES bid 0.94). */
const rawBook: PaxRawBook = Object.freeze({
    market_id: 'm1',
    yes: { bids: [{ price: '0.93', size: '321' }, { price: '0.92', size: '325' }], asks: [{ price: '0.97', size: '308' }], version: 73 },
    no: { bids: [{ price: '0.02', size: '50' }], asks: [{ price: '0.06', size: '10' }, { price: '0.07', size: '4' }], version: 18 },
    as_of_ms: 1796481854860,
});

// ============================================================================
// Utils
// ============================================================================

describe('PredictAsiaX utils', () => {
    it('round-trips outcome ids', () => {
        expect(toOutcomeId('btc-200000-hit-2026', 'yes')).toBe('btc-200000-hit-2026:yes');
        expect(parseOutcomeId('btc-200000-hit-2026:no')).toEqual({ marketId: 'btc-200000-hit-2026', side: 'no' });
        expect(parseOutcomeId('m_1:YES')).toEqual({ marketId: 'm_1', side: 'yes' });
    });

    it('rejects malformed outcome ids', () => {
        for (const bad of ['', 'm1', 'm1:maybe', ':yes', 'm1:']) {
            expect(() => parseOutcomeId(bad)).toThrow(ValidationError);
        }
    });

    it('reads sides from every API spelling', () => {
        expect(sideOf('YES')).toBe('yes');
        expect(sideOf('no')).toBe('no');
        expect(sideOf(0)).toBe('yes');
        expect(sideOf('1')).toBe('no');
        expect(sideOf('maybe')).toBeUndefined();
    });

    it('complements without float noise', () => {
        expect(complement(0.95)).toBe(0.05);
        expect(complement(0.07)).toBe(0.93);
        expect(complement(0.0489)).toBe(0.9511);
    });

    it('checks the tick grid (0.01 from 0.04 to 0.96, 0.001 outside)', () => {
        expect(isOnTickGrid(0.5)).toBe(true);
        expect(isOnTickGrid(0.04)).toBe(true);
        expect(isOnTickGrid(0.96)).toBe(true);
        expect(isOnTickGrid(0.505)).toBe(false);
        expect(isOnTickGrid(0.035)).toBe(true);
        expect(isOnTickGrid(0.975)).toBe(true);
        expect(isOnTickGrid(0.0355)).toBe(false);
    });

    it('truncates decimal strings, never rounding up', () => {
        expect(toDecimalString(1.23456789, 6)).toBe('1.234567');
        expect(toDecimalString(10, 6)).toBe('10');
        expect(toDecimalString(0.1 + 0.2, 4)).toBe('0.3');
    });

    it('parses the resolutions the venue serves', () => {
        expect(intervalToMs('15m')).toBe(900_000);
        expect(intervalToMs('1d')).toBe(86_400_000);
        expect(() => intervalToMs('1w')).toThrow(ValidationError);
        expect(() => intervalToMs('2h')).toThrow(ValidationError);
    });
});

// ============================================================================
// Normalizer
// ============================================================================

describe('PredictAsiaXNormalizer', () => {
    const normalizer = new PredictAsiaXNormalizer();

    describe('normalizeMarket', () => {
        const market = normalizer.normalizeMarket(rawMarket)!;

        it('maps identity, text and links', () => {
            expect(market.marketId).toBe('btc-200000-hit-2026');
            expect(market.slug).toBe('btc-200000-hit-2026');
            expect(market.title).toBe('Will Bitcoin reach $200,000 by end of 2026?');
            expect(market.url).toBe('https://predictasiax.com/market/btc-200000-hit-2026');
        });

        it('builds YES/NO outcomes with round-trippable ids', () => {
            expect(market.outcomes).toHaveLength(2);
            expect(market.yes?.outcomeId).toBe('btc-200000-hit-2026:yes');
            expect(market.no?.outcomeId).toBe('btc-200000-hit-2026:no');
            // pmxt promotes the market title into a bare 'Yes' label (cross-venue matching).
            expect(market.yes?.label).toBe(market.title);
            expect(market.no?.label).toBe(`Not ${market.title}`);
            expect(market.yes?.price).toBe(0.0489);
            expect(market.no?.price).toBe(0.9511);
            for (const o of market.outcomes) {
                expect(parseOutcomeId(o.outcomeId).marketId).toBe(market.marketId);
            }
        });

        it('maps numbers, dates, status and category', () => {
            expect(market.volume).toBeCloseTo(6943.421);
            expect(market.volume24h).toBe(0);
            expect(market.openInterest).toBeCloseTo(2383.33);
            expect(market.resolutionDate?.getTime()).toBe(1798761599000);
            expect(market.status).toBe('active');
            expect(market.category).toBe('Crypto');
            expect(market.tags).toEqual(['Crypto']);
            expect(market.tickSize).toBe(0.01);
        });

        it('keeps unpromoted fields in sourceMetadata', () => {
            expect(market.sourceMetadata).toMatchObject({ created_at_ms: 1796351553153, template_id: null });
            expect(market.sourceMetadata).not.toHaveProperty('prices');
        });

        it('derives NO from YES when only yes_price is given', () => {
            const m = normalizer.normalizeMarket({ id: 'x', yes_price: '0.1527' })!;
            expect(m.yes?.price).toBe(0.1527);
            expect(m.no?.price).toBe(0.8473);
        });

        it('marks the winner and closes a settled market', () => {
            const m = normalizer.normalizeMarket({ id: 'x', yes_price: '1', settlement_status: 'settled', settled_outcome: 'NO' })!;
            expect(m.status).toBe('closed');
            expect(m.yes?.metadata).toEqual({ winner: false });
            expect(m.no?.metadata).toEqual({ winner: true });
        });

        it('returns null without an id', () => {
            expect(normalizer.normalizeMarket({} as PaxRawMarket)).toBeNull();
        });
    });

    describe('normalizeEvent', () => {
        const event = normalizer.normalizeEvent(rawEvent)!;

        it('maps the event and its markets', () => {
            expect(event.id).toBe('dem-primary-2028-winner');
            expect(event.url).toBe('https://predictasiax.com/event/dem-primary-2028-winner');
            expect(event.volume).toBeCloseTo(26579.33);
            expect(event.category).toBe('Politics');
            expect(event.markets.map((m) => m.marketId)).toEqual(['harris-2028', 'whitmer-2028']);
            expect(event.markets[0].eventId).toBe('dem-primary-2028-winner');
            expect(event.markets[0].category).toBe('Politics');
            expect(event.markets[0].image).toBe('https://predictasiax.com/market-images/harris-2028.jpg');
            expect(event.markets[1].no?.price).toBe(0.94);
        });

        it('wraps a standalone market as a one-market event', () => {
            const market = normalizer.normalizeMarket(rawMarket)!;
            const wrapped = normalizer.marketAsEvent(market);
            expect(wrapped.id).toBe(market.marketId);
            expect(wrapped.markets).toHaveLength(1);
            expect(wrapped.markets[0].eventId).toBe(market.marketId);
        });
    });

    describe('normalizeOrderBook', () => {
        it('merges the NO book into YES (complemented)', () => {
            const book = normalizer.normalizeOrderBook(rawBook, 'yes');
            expect(book.bids).toEqual([
                { price: 0.94, size: 10 },
                { price: 0.93, size: 325 },
                { price: 0.92, size: 325 },
            ]);
            expect(book.asks).toEqual([
                { price: 0.97, size: 308 },
                { price: 0.98, size: 50 },
            ]);
            expect(book.timestamp).toBe(1796481854860);
        });

        it('builds the NO book as the mirror image', () => {
            const book = normalizer.normalizeOrderBook(rawBook, 'no');
            expect(book.bids[0]).toEqual({ price: 0.03, size: 308 });
            expect(book.asks[0]).toEqual({ price: 0.06, size: 10 });
            expect(book.asks).toContainEqual({ price: 0.07, size: 325 });
            const mirrored = mirrorBook(normalizer.normalizeOrderBook(rawBook, 'yes'));
            expect(mirrored.bids).toEqual(book.bids);
            expect(mirrored.asks).toEqual(book.asks);
        });

        it('applies the depth limit and keeps bids/asks sorted', () => {
            const book = normalizer.normalizeOrderBook(rawBook, 'yes', 1);
            expect(book.bids).toHaveLength(1);
            expect(book.asks).toHaveLength(1);
            expect(book.bids[0].price).toBeLessThan(book.asks[0].price);
        });

        it('handles an empty book', () => {
            const book = normalizer.normalizeOrderBook({}, 'yes');
            expect(book.bids).toEqual([]);
            expect(book.asks).toEqual([]);
        });
    });

    describe('normalizeTrade', () => {
        const trade = {
            trade_id: 't_1', market_id: 'm1', outcome_index: 0, side: 'NO', action: 'BUY',
            price: '0.07', size: 6, executed_at_ms: 1796481823246,
        };

        it('keeps a trade on the same outcome as printed', () => {
            const t = normalizer.normalizeTrade(trade, 'no');
            expect(t).toMatchObject({ id: 't_1', price: 0.07, amount: 6, side: 'buy', outcomeId: 'm1:no', timestamp: 1796481823246 });
        });

        it('shows a NO buy as a YES sell at 1 - price', () => {
            const t = normalizer.normalizeTrade(trade, 'yes');
            expect(t).toMatchObject({ price: 0.93, side: 'sell', outcomeId: 'm1:yes' });
        });
    });

    describe('orders, fills, positions, balance', () => {
        it('maps an order', () => {
            const o = normalizer.normalizeOrder({
                id: 'o1', market_id: 'm1', side: 'NO', action: 'SELL', kind: 'limit',
                price: '0.40', size: '10', filled_size: '4', status: 'PARTIALLY_FILLED', created_at_ms: 1,
            });
            expect(o).toMatchObject({
                id: 'o1', outcomeId: 'm1:no', side: 'sell', type: 'limit', price: 0.4,
                amount: 10, filled: 4, remaining: 6, status: 'open', timestamp: 1,
            });
        });

        it('maps order statuses', () => {
            expect(mapOrderStatus('OPEN')).toBe('open');
            expect(mapOrderStatus('partial')).toBe('open');
            expect(mapOrderStatus('FILLED')).toBe('filled');
            expect(mapOrderStatus('cancelled')).toBe('canceled');
            expect(mapOrderStatus('EXPIRED')).toBe('canceled');
            expect(mapOrderStatus('REJECTED')).toBe('rejected');
            expect(mapOrderStatus(undefined)).toBe('pending');
        });

        it('sums same-outcome and other-outcome fills of a placed order', () => {
            const o = normalizer.normalizePlacedOrder(
                { order_id: 'o9', status: 'PARTIAL', fills: [{ size: '2' }], mint_fills: [{ size: '3' }], resting_size: '5' },
                { market_id: 'm1', side: 'yes', action: 'buy', order_type: 'limit', price: '0.5', size: '10' },
            );
            expect(o).toMatchObject({ id: 'o9', outcomeId: 'm1:yes', filled: 5, remaining: 5, status: 'open', price: 0.5 });
        });

        it('treats a FILLED answer without fill rows as fully filled', () => {
            const o = normalizer.normalizePlacedOrder(
                { order_id: 'o10', status: 'FILLED' },
                { market_id: 'm1', side: 'no', action: 'buy', order_type: 'market', size: '3' },
            );
            expect(o).toMatchObject({ filled: 3, remaining: 0, status: 'filled', type: 'market' });
        });

        it('maps a fill', () => {
            const f = normalizer.normalizeUserTrade({
                trade_id: 't9', order_id: 'o1', market_id: 'm1', side: 'YES', action: 'BUY',
                price: '0.55', size: '2', fee_usdt: '0.011', executed_at_ms: 5,
            });
            expect(f).toMatchObject({ id: 't9', orderId: 'o1', outcomeId: 'm1:yes', side: 'buy', price: 0.55, amount: 2, fee: 0.011 });
        });

        it('maps a position', () => {
            const p = normalizer.normalizePosition({ market_id: 'm1', side: 'NO', lots: '10', avg_price: '0.3', current_price: '0.4' });
            expect(p).toMatchObject({ outcomeId: 'm1:no', outcomeLabel: 'No', size: 10, entryPrice: 0.3, currentPrice: 0.4 });
            expect(p.unrealizedPnL).toBeCloseTo(1);
        });

        it('maps balances', () => {
            expect(normalizer.normalizeBalance({ balances: [{ asset: 'usdt', free: '90', reserved: '10' }] }))
                .toEqual([{ currency: 'USDT', total: 100, available: 90, locked: 10 }]);
        });
    });

    it('maps candles with their volume', () => {
        const row = { start_ms: 1796428800000, open: '0.09', high: '0.98', low: '0.02', close: '0.96', volume: '20022', volume_usdt: '12535.201', trades: 1154 };
        expect(normalizer.normalizeOHLCV([row])).toEqual([
            { timestamp: 1796428800000, open: 0.09, high: 0.98, low: 0.02, close: 0.96, volume: 20022 },
        ]);
    });
});

// ============================================================================
// Auth and errors
// ============================================================================

describe('PredictAsiaXAuth', () => {
    it('signs ts \\n nonce \\n METHOD \\n path?query \\n body with the secret', () => {
        const auth = new PredictAsiaXAuth({ apiKey: 'api_test', apiSecret: 'sk_live_test' });
        expect(auth.mode).toBe('hmac');
        const h = auth.headers('post', '/v1/orders', '{"a":1}');
        expect(h['PAX-ADDRESS']).toBe('api_test');
        expect(h['PAX-NONCE']).toMatch(/^[0-9a-f]{32}$/);
        const expected = createHmac('sha256', 'sk_live_test')
            .update(`${h['PAX-TIMESTAMP']}\n${h['PAX-NONCE']}\nPOST\n/v1/orders\n{"a":1}`)
            .digest('base64');
        expect(h['PAX-SIGNATURE']).toBe(expected);
    });

    it('uses a bearer token for a lone secret key or an access token', () => {
        expect(new PredictAsiaXAuth({ apiKey: 'sk_live_x' }).headers('GET', '/v1/balance', '')).toEqual({ Authorization: 'Bearer sk_live_x' });
        expect(new PredictAsiaXAuth({ apiToken: 'tok' }).mode).toBe('bearer');
    });

    it('needs the secret with a key id', () => {
        expect(() => new PredictAsiaXAuth({ apiKey: 'api_only' })).toThrow(AuthenticationError);
    });
});

describe('PredictAsiaX errors', () => {
    it('maps venue codes to unified errors', () => {
        expect(errorFromCode('INSUFFICIENT_BALANCE', 'x')).toBeInstanceOf(InsufficientFunds);
        expect(errorFromCode('invalid_tick', 'x')).toBeInstanceOf(InvalidOrder);
        expect(errorFromCode('ORDER_NOT_FOUND', 'x')).toBeInstanceOf(OrderNotFound);
        expect(errorFromCode('SOMETHING_NEW', 'x')).toBeUndefined();
    });

    it('prefers the venue code over the HTTP status, with retry-after', () => {
        const rate = predictasiaxErrorMapper.mapError({
            isAxiosError: true,
            message: 'Request failed',
            response: { status: 429, data: { error: { code: 'RATE_LIMITED', message: 'slow down' } }, headers: { 'retry-after': '7' } },
        });
        expect(rate).toBeInstanceOf(RateLimitExceeded);
        expect((rate as RateLimitExceeded).retryAfter).toBe(7);

        const missing = predictasiaxErrorMapper.mapError({
            isAxiosError: true,
            message: 'Request failed',
            response: { status: 404, data: { error: { code: 'MARKET_NOT_FOUND', message: 'no such market' } }, headers: {} },
        });
        expect(missing).toBeInstanceOf(MarketNotFound);
    });
});

// ============================================================================
// Exchange: requests sent
// ============================================================================

describe('PredictAsiaXExchange', () => {
    function exchangeWithHttp(response: unknown = { data: { order_id: 'o1', status: 'OPEN', resting_size: '10' } }) {
        const exchange = new PredictAsiaXExchange({ apiKey: 'api_test', apiSecret: 'sk_live_test' });
        const request = jest.fn().mockResolvedValue({ data: response });
        (exchange.http as any).request = request;
        return { exchange, request };
    }

    function verifySignature(config: any) {
        const url = new URL(config.url);
        const pathWithQuery = url.pathname + url.search;
        const body = typeof config.data === 'string' ? config.data : '';
        const h = config.headers;
        const expected = createHmac('sha256', 'sk_live_test')
            .update(`${h['PAX-TIMESTAMP']}\n${h['PAX-NONCE']}\n${config.method}\n${pathWithQuery}\n${body}`)
            .digest('base64');
        expect(h['PAX-SIGNATURE']).toBe(expected);
    }

    it('is named and advertises its capabilities', () => {
        const exchange = new PredictAsiaXExchange();
        expect(exchange.name).toBe('PredictAsiaX');
        expect(exchange.has.createOrder).toBe(true);
        expect(exchange.has.watchOrderBook).toBe(true);
        expect(exchange.has.fetchSeries).toBe(false);
    });

    it('reads the market list to its last page', async () => {
        const exchange = new PredictAsiaXExchange();
        const callApi = jest.fn().mockImplementation(async (_op: string, q: any) => {
            const page = Number(q.cursor ?? 0);
            return { data: { markets: [{ id: `m${page}` }], page: { next_cursor: page < 53 ? String(page + 1) : null } } };
        });
        (exchange as any).fetcher.ctx.callApi = callApi;
        const rows = await (exchange as any).fetcher.fetchRawMarkets();
        expect(rows).toHaveLength(54);
        expect(callApi).toHaveBeenCalledTimes(54);
        callApi.mockClear();
        await (exchange as any).fetcher.fetchRawMarkets({}, 3);
        expect(callApi).toHaveBeenCalledTimes(3);
    });

    it('reads candles in calls of at most 1000 buckets', async () => {
        const exchange = new PredictAsiaXExchange();
        const callApi = jest.fn().mockImplementation(async (_op: string, q: any) => ({
            data: { candles: [{ start_ms: q.start_ms ?? 0, open: '0.4', high: '0.5', low: '0.4', close: '0.5', volume: '3' }] },
        }));
        (exchange as any).fetcher.ctx.callApi = callApi;
        const start = 1796428800000;
        const candles = await exchange.fetchOHLCV('m1:no', {
            resolution: '1m', start: new Date(start + 5), end: new Date(start + 1500 * 60_000),
        });
        expect(candles.map((c) => c.timestamp)).toEqual([start, start + 1000 * 60_000]);
        expect(callApi.mock.calls.map((c) => c[1])).toEqual([
            { id: 'm1', interval: '1m', side: 'no', start_ms: start, end_ms: start + 1000 * 60_000 - 1, limit: 1000 },
            { id: 'm1', interval: '1m', side: 'no', start_ms: start + 1000 * 60_000, end_ms: start + 1500 * 60_000, limit: 1000 },
        ]);
        callApi.mockClear();
        await exchange.fetchOHLCV('m1:yes', { resolution: '1h' });
        expect(callApi.mock.calls[0][1]).toEqual({ id: 'm1', interval: '1h', side: 'yes' });
        await expect(exchange.fetchOHLCV('m1:yes', { resolution: '2h' })).rejects.toThrow(ValidationError);
    });

    it('places a limit order with the exact signed body', async () => {
        const { exchange, request } = exchangeWithHttp();
        const order = await exchange.createOrder({
            marketId: 'm1', outcomeId: 'm1:no', side: 'buy', type: 'limit', price: 0.35, amount: 10, clientOrderId: 'c-1',
        });
        const config = request.mock.calls[0][0];
        expect(config.method).toBe('POST');
        expect(config.url).toBe('https://api.predictasiax.com/v1/orders');
        expect(JSON.parse(config.data)).toEqual({
            market_id: 'm1', side: 'no', action: 'buy', order_type: 'limit', size: '10', client_order_id: 'c-1', price: '0.35',
        });
        expect(config.headers['Idempotency-Key']).toBe('c-1');
        verifySignature(config);
        expect(order).toMatchObject({ id: 'o1', outcomeId: 'm1:no', status: 'open', remaining: 10, price: 0.35 });
    });

    it('sends a priceless market order as IOC at the worst book level that covers it (both outcomes)', async () => {
        const { exchange, request } = exchangeWithHttp();
        (exchange as any).fetcher.fetchRawBook = jest.fn().mockResolvedValue(rawBook);
        // YES asks: 0.97 x 308 (YES), 0.98 x 50 (from the NO bid at 0.02). 330 shares reach the 0.98 level.
        const order = await exchange.createOrder({ marketId: 'm1', outcomeId: 'm1:yes', side: 'buy', type: 'market', amount: 330 });
        expect(JSON.parse(request.mock.calls[0][0].data)).toMatchObject({ order_type: 'ioc', price: '0.98', size: '330' });
        expect(order.type).toBe('market');

        const sell = exchangeWithHttp();
        (sell.exchange as any).fetcher.fetchRawBook = jest.fn().mockResolvedValue(rawBook);
        // YES bids: 0.94 x 10 (from the NO ask at 0.06), 0.93 x 325. 5 shares stay at 0.94.
        await sell.exchange.createOrder({ marketId: 'm1', outcomeId: 'm1:yes', side: 'sell', type: 'market', amount: 5 });
        expect(JSON.parse(sell.request.mock.calls[0][0].data)).toMatchObject({ order_type: 'ioc', price: '0.94' });
    });

    it('refuses a market order on an empty side of the book', async () => {
        const { exchange, request } = exchangeWithHttp();
        (exchange as any).fetcher.fetchRawBook = jest.fn().mockResolvedValue({});
        await expect(exchange.createOrder({ marketId: 'm1', outcomeId: 'm1:yes', side: 'buy', type: 'market', amount: 5 }))
            .rejects.toThrow(InvalidOrder);
        expect(request).not.toHaveBeenCalled();
    });

    it('maps order types and time in force', async () => {
        const cases: Array<[Record<string, unknown>, string]> = [
            [{ type: 'market', price: 0.6 }, 'ioc'],
            [{ type: 'limit', price: 0.6, timeInForce: 'IOC' }, 'ioc'],
            [{ type: 'limit', price: 0.6, timeInForce: 'FOK' }, 'fok'],
            [{ type: 'limit', price: 0.6, postOnly: true }, 'post_only'],
        ];
        for (const [extra, expected] of cases) {
            const { exchange, request } = exchangeWithHttp();
            await exchange.createOrder({ marketId: 'm1', outcomeId: 'm1:yes', side: 'buy', amount: 5, ...extra } as any);
            expect(JSON.parse(request.mock.calls[0][0].data).order_type).toBe(expected);
        }
    });

    it('rejects invalid orders before sending', async () => {
        const { exchange, request } = exchangeWithHttp();
        const base = { marketId: 'm1', outcomeId: 'm1:yes', side: 'buy' as const, type: 'limit' as const };
        await expect(exchange.createOrder({ ...base, price: 0.505, amount: 10 })).rejects.toThrow(InvalidOrder); // off grid
        await expect(exchange.createOrder({ ...base, price: 1.2, amount: 10 })).rejects.toThrow(InvalidOrder); // range
        await expect(exchange.createOrder({ ...base, price: 0.5, amount: 1 })).rejects.toThrow(InvalidOrder); // 0.5 USDT notional
        await expect(exchange.createOrder({ ...base, outcomeId: 'm2:yes', price: 0.5, amount: 10 })).rejects.toThrow(ValidationError);
        await expect(exchange.createOrder({ ...base, outcomeId: 'm1', price: 0.5, amount: 10 })).rejects.toThrow(ValidationError);
        expect(request).not.toHaveBeenCalled();
    });

    it('turns a REJECTED answer into an error', async () => {
        const { exchange } = exchangeWithHttp({ data: { status: 'REJECTED', reject_reason: 'insufficient_balance' } });
        await expect(exchange.createOrder({ marketId: 'm1', outcomeId: 'm1:yes', side: 'buy', type: 'limit', price: 0.5, amount: 10 }))
            .rejects.toThrow(InsufficientFunds);
    });

    it('signs list queries with sorted keys', async () => {
        const { exchange, request } = exchangeWithHttp({ data: { orders: [], next_cursor: null } });
        await exchange.fetchOpenOrders('m1:yes');
        const config = request.mock.calls[0][0];
        expect(config.method).toBe('GET');
        expect(config.url).toBe('https://api.predictasiax.com/v1/orders?limit=200&market_id=m1&status=open%2Cpartially_filled');
        expect(config.data).toBeUndefined();
        verifySignature(config);
    });

    it('raises OrderNotFound when cancelling an unknown order', async () => {
        const { exchange } = exchangeWithHttp({ data: { cancelled: false, current_status: 'not_found' } });
        await expect(exchange.cancelOrder('nope')).rejects.toThrow(OrderNotFound);
    });

    it('needs credentials for private calls', async () => {
        await expect(new PredictAsiaXExchange().fetchBalance()).rejects.toThrow(AuthenticationError);
    });
});

// ============================================================================
// WebSocket book
// ============================================================================

describe('PredictAsiaXWebSocket', () => {
    function socket() {
        const ws = new PredictAsiaXWebSocket('wss://example.invalid/ws', { watchTimeoutMs: 1_000 });
        const sent: any[] = [];
        (ws as any).subscribe = () => undefined;
        (ws as any).send = (payload: unknown) => sent.push(payload);
        return { ws, sent };
    }

    const snapshot = { type: 'book_snapshot', market: 'm1', outcome: 0, epoch: 1, seq: 10, ts: 1000, bids: [[0.4, 5], [0.39, 2]], asks: [[0.45, 3]] };

    afterEach(() => jest.useRealTimers());

    it('serves the snapshot, then applies in-order deltas', async () => {
        const { ws } = socket();
        const first = ws.watchOrderBook('m1', 'yes');
        ws.handleMessage(snapshot);
        expect((await first).bids).toEqual([{ price: 0.4, size: 5 }, { price: 0.39, size: 2 }]);

        const next = ws.watchOrderBook('m1', 'yes');
        ws.handleMessage({ type: 'book_delta', market: 'm1', outcome: 0, seq: 11, ts: 1001, changes: [['bid', 0.4, 0], ['ask', 0.44, 7]] });
        const book = await next;
        expect(book.bids).toEqual([{ price: 0.39, size: 2 }]);
        expect(book.asks).toEqual([{ price: 0.44, size: 7 }, { price: 0.45, size: 3 }]);
        expect(book.sourceMetadata).toMatchObject({ seq: 11 });
        await ws.close();
    });

    it('hands a first NO watcher the current book, mirrored', async () => {
        const { ws } = socket();
        const yes = ws.watchOrderBook('m1', 'yes');
        ws.handleMessage(snapshot);
        await yes;
        const no = await ws.watchOrderBook('m1', 'no');
        expect(no.bids).toEqual([{ price: 0.55, size: 3 }]);
        expect(no.asks).toEqual([{ price: 0.6, size: 5 }, { price: 0.61, size: 2 }]);
        await ws.close();
    });

    it('requests a fresh snapshot on a sequence gap', async () => {
        const { ws, sent } = socket();
        const first = ws.watchOrderBook('m1', 'yes');
        ws.handleMessage(snapshot);
        await first;
        ws.handleMessage({ type: 'book_delta', market: 'm1', outcome: 0, seq: 13, changes: [['bid', 0.41, 1]] });
        expect(sent).toContainEqual({ method: 'BOOK_SNAPSHOT', params: ['book:m1'] });
        await ws.close();
    });

    it('streams trades in each outcome\'s terms', async () => {
        const { ws } = socket();
        const yes = ws.watchTrades('m1', 'yes');
        const no = ws.watchTrades('m1', 'no');
        ws.handleMessage({ type: 'last_trade', market: 'm1', outcome: 0, price: 0.93, size: 6, side: 'sell', ts: 5 });
        expect((await yes)[0]).toMatchObject({ price: 0.93, amount: 6, side: 'sell', outcomeId: 'm1:yes' });
        expect((await no)[0]).toMatchObject({ price: 0.07, amount: 6, side: 'buy', outcomeId: 'm1:no' });
        await ws.close();
    });

    it('decodes gzip and batched frames', () => {
        const { gzipSync } = require('zlib');
        const frame = gzipSync(Buffer.from(JSON.stringify([{ type: 'a' }, { type: 'b' }])));
        expect(PredictAsiaXWebSocket.decodeFrame(frame)).toEqual([{ type: 'a' }, { type: 'b' }]);
        expect(PredictAsiaXWebSocket.decodeFrame('{"type":"c"}')).toEqual([{ type: 'c' }]);
        expect(PredictAsiaXWebSocket.decodeFrame('not json')).toEqual([]);
    });
});
