import WebSocket from 'ws';
import { gunzipSync } from 'zlib';
import { OrderBook, OrderLevel, QueuedPromise, Trade } from '../../types';
import { logger } from '../../utils/logger';
import { DEFAULT_WATCH_TIMEOUT_MS, withWatchTimeout } from '../../utils/watch-timeout';
import { mirrorBook } from './normalizer';
import { PaxSide, complement, roundPrice, toOptionalNumber, toOutcomeId } from './utils';

export interface PredictAsiaXWebSocketConfig {
    /** Reconnect delay in milliseconds (default 5000). */
    reconnectIntervalMs?: number;
    /** Timeout for watch methods, in milliseconds (default 30000). 0 = no timeout. */
    watchTimeoutMs?: number;
    /** Application ping interval in milliseconds (default 25000; the server closes a socket silent for 60 s). */
    pingIntervalMs?: number;
}

/** Busy price streams every socket starts subscribed to; this client does not use them. */
const DEFAULT_CHANNELS = ['ticker', 'fast_tick'];

interface MarketBookState {
    epoch: number;
    seq: number;
    bids: Map<number, number>;
    asks: Map<number, number>;
    timestamp: number;
}

/**
 * Public market data over wss://predictasiax.com/ws.
 *
 * One channel per market, `book:<market id>`. The server answers a subscription with a `book_snapshot`
 * {seq, epoch, bids, asks} of the consolidated YES book (the NO side's liquidity included), then sends
 * `book_delta` {seq, changes: [[bid|ask, price, absolute size]]} with seq rising by exactly one per change, and
 * `last_trade` {price, size, side} for every fill, in YES terms with the taker's direction. A gap in seq means a
 * lost delta: `BOOK_SNAPSHOT` asks for a fresh snapshot. The NO book is the complement of the YES book.
 */
export class PredictAsiaXWebSocket {
    private ws?: WebSocket;
    private isConnected = false;
    private isTerminated = false;
    private connectionPromise?: Promise<void>;
    private reconnectTimer?: NodeJS.Timeout;
    private pingTimer?: NodeJS.Timeout;

    private readonly subscribed = new Set<string>();
    private readonly books = new Map<string, MarketBookState>();
    /** Outcome keys that have been handed a book since their market's last snapshot. */
    private readonly deliveredBooks = new Set<string>();
    private readonly bookResolvers = new Map<string, QueuedPromise<OrderBook>[]>();
    private readonly tradeResolvers = new Map<string, QueuedPromise<Trade[]>[]>();
    private tradeCounter = 0;

    constructor(private readonly wsUrl: string, private readonly config: PredictAsiaXWebSocketConfig = {}) {}

    // ------------------------------------------------------------------------
    // Public API
    // ------------------------------------------------------------------------

    /** Resolves with the outcome's book on the next snapshot or change of its market. */
    async watchOrderBook(marketId: string, side: PaxSide): Promise<OrderBook> {
        const key = `${marketId}:${side}`;
        const promise = this.enqueue(this.bookResolvers, key);
        this.subscribe(marketId);
        // The first watch of an outcome gets the current book at once; later watches wait for the next change.
        const state = this.books.get(marketId);
        if (state && !this.deliveredBooks.has(key)) this.publishBook(marketId, state);
        return withWatchTimeout(promise, this.config.watchTimeoutMs ?? DEFAULT_WATCH_TIMEOUT_MS, `watchOrderBook('${key}')`);
    }

    /** Resolves with the next trade(s) of the market, in the outcome's terms. */
    async watchTrades(marketId: string, side: PaxSide): Promise<Trade[]> {
        const key = `${marketId}:${side}`;
        const promise = this.enqueue(this.tradeResolvers, key);
        this.subscribe(marketId);
        return withWatchTimeout(promise, this.config.watchTimeoutMs ?? DEFAULT_WATCH_TIMEOUT_MS, `watchTrades('${key}')`);
    }

    async unwatchOrderBook(marketId: string): Promise<void> {
        this.subscribed.delete(marketId);
        this.books.delete(marketId);
        this.deliveredBooks.delete(`${marketId}:yes`);
        this.deliveredBooks.delete(`${marketId}:no`);
        this.send({ method: 'UNSUBSCRIBE', params: [topic(marketId)] });
        this.rejectMarket(marketId, new Error(`Unsubscribed from ${marketId}`));
    }

    async close(): Promise<void> {
        this.isTerminated = true;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
        this.stopPing();
        for (const [, resolvers] of this.bookResolvers) resolvers.forEach((r) => r.reject(new Error('WebSocket closed')));
        for (const [, resolvers] of this.tradeResolvers) resolvers.forEach((r) => r.reject(new Error('WebSocket closed')));
        this.bookResolvers.clear();
        this.tradeResolvers.clear();
        this.subscribed.clear();
        this.books.clear();
        this.deliveredBooks.clear();
        const ws = this.ws;
        this.ws = undefined;
        this.isConnected = false;
        if (ws && ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING) {
            await new Promise<void>((resolve) => {
                ws.once('close', () => resolve());
                ws.close();
                setTimeout(resolve, 2_000).unref?.();
            });
        }
    }

    // ------------------------------------------------------------------------
    // Message handling (public for tests)
    // ------------------------------------------------------------------------

    /** Decodes a frame: JSON text, or gzip-compressed JSON in a binary frame; one message or a list of them. */
    static decodeFrame(data: WebSocket.Data): any[] {
        try {
            let text: string;
            if (typeof data === 'string') {
                text = data;
            } else {
                const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
                text = buffer[0] === 0x1f && buffer[1] === 0x8b ? gunzipSync(buffer).toString('utf8') : buffer.toString('utf8');
            }
            const parsed = JSON.parse(text);
            const items = Array.isArray(parsed) ? parsed : [parsed];
            return items.filter((item) => item && typeof item === 'object');
        } catch {
            return [];
        }
    }

    handleMessage(message: any): void {
        const type = message?.type;
        const marketId = message?.market ? String(message.market) : undefined;
        if (type === 'error' || type === 'subscribe_denied' || type === 'book_error') {
            logger.warn('PredictAsiaX WebSocket error message', { message });
            const failed = marketId ?? String(message?.channel ?? '').replace(/^book:/, '');
            if (failed) this.rejectMarket(failed, new Error(`PredictAsiaX ${type}: ${message?.message ?? message?.error ?? failed}`));
            return;
        }
        if (!marketId || Number(message.outcome ?? 0) !== 0) return;
        if (type === 'book_snapshot') this.onSnapshot(marketId, message);
        else if (type === 'book_delta') this.onDelta(marketId, message);
        else if (type === 'last_trade') this.onTrade(marketId, message);
    }

    private onSnapshot(marketId: string, message: any): void {
        const state: MarketBookState = {
            epoch: Number(message.epoch ?? 0),
            seq: Number(message.seq ?? 0),
            bids: new Map(),
            asks: new Map(),
            timestamp: Number(message.ts ?? Date.now()),
        };
        for (const level of message.bids ?? []) applyLevel(state.bids, level?.[0], level?.[1]);
        for (const level of message.asks ?? []) applyLevel(state.asks, level?.[0], level?.[1]);
        this.books.set(marketId, state);
        this.publishBook(marketId, state);
    }

    private onDelta(marketId: string, message: any): void {
        const state = this.books.get(marketId);
        if (!state) return; // waiting for a snapshot
        const seq = Number(message.seq ?? 0);
        if (seq <= state.seq) return;
        if (seq !== state.seq + 1) {
            logger.info('PredictAsiaX order book skipped a delta; requesting a snapshot', { marketId, from: state.seq, to: seq });
            this.books.delete(marketId);
            this.send({ method: 'BOOK_SNAPSHOT', params: [topic(marketId)] });
            return;
        }
        state.seq = seq;
        state.timestamp = Number(message.ts ?? Date.now());
        for (const change of message.changes ?? []) {
            if (!Array.isArray(change) || change.length < 3) continue;
            if (change[0] === 'bid') applyLevel(state.bids, change[1], change[2]);
            else if (change[0] === 'ask') applyLevel(state.asks, change[1], change[2]);
        }
        this.publishBook(marketId, state);
    }

    private onTrade(marketId: string, message: any): void {
        const taker = String(message.side ?? '').toLowerCase();
        const price = toOptionalNumber(message.price);
        const size = toOptionalNumber(message.size);
        if (price === undefined || size === undefined) return;
        const timestamp = Number(message.ts ?? Date.now());
        const id = `${marketId}-${timestamp}-${++this.tradeCounter}`;
        for (const side of ['yes', 'no'] as PaxSide[]) {
            const key = `${marketId}:${side}`;
            const resolvers = this.tradeResolvers.get(key);
            if (!resolvers || resolvers.length === 0) continue;
            let direction: Trade['side'] = 'unknown';
            if (taker === 'buy' || taker === 'sell') {
                direction = side === 'yes' ? taker : (taker === 'buy' ? 'sell' : 'buy');
            }
            const trade: Trade = {
                id,
                timestamp,
                price: side === 'yes' ? roundPrice(price) : complement(price),
                amount: size,
                side: direction,
                outcomeId: toOutcomeId(marketId, side),
            };
            this.tradeResolvers.set(key, []);
            resolvers.forEach((r) => r.resolve([trade]));
        }
    }

    private publishBook(marketId: string, state: MarketBookState): void {
        const yes: OrderBook = {
            bids: sortedLevels(state.bids, 'desc'),
            asks: sortedLevels(state.asks, 'asc'),
            timestamp: state.timestamp,
            datetime: new Date(state.timestamp).toISOString(),
            sourceMetadata: { epoch: state.epoch, seq: state.seq },
        };
        for (const side of ['yes', 'no'] as PaxSide[]) {
            const key = `${marketId}:${side}`;
            const resolvers = this.bookResolvers.get(key);
            if (!resolvers || resolvers.length === 0) continue;
            const book = side === 'yes' ? yes : mirrorBook(yes);
            this.deliveredBooks.add(key);
            this.bookResolvers.set(key, []);
            resolvers.forEach((r) => r.resolve({ ...book, bids: [...book.bids], asks: [...book.asks] }));
        }
    }

    // ------------------------------------------------------------------------
    // Connection
    // ------------------------------------------------------------------------

    private subscribe(marketId: string): void {
        if (this.isTerminated) return;
        const isNew = !this.subscribed.has(marketId);
        this.subscribed.add(marketId);
        if (this.isConnected) {
            // The first watch of a market subscribes (answered with a snapshot); later watches wait for its next change.
            if (isNew) this.send({ method: 'SUBSCRIBE', params: [topic(marketId)] });
            return;
        }
        this.connect().catch((error) => {
            logger.warn('PredictAsiaX WebSocket connect failed', { error: String(error) });
            this.scheduleReconnect();
        });
    }

    private connect(): Promise<void> {
        if (this.isConnected || this.isTerminated) return Promise.resolve();
        if (this.connectionPromise) return this.connectionPromise;
        this.connectionPromise = new Promise<void>((resolve, reject) => {
            const ws = new WebSocket(this.wsUrl, { headers: { 'User-Agent': 'pmxt (https://github.com/pmxt-dev/pmxt)' } });
            this.ws = ws;
            const timer = setTimeout(() => {
                ws.terminate();
                this.connectionPromise = undefined;
                reject(new Error('PredictAsiaX WebSocket connection timed out'));
            }, 30_000);
            ws.on('open', () => {
                clearTimeout(timer);
                this.isConnected = true;
                this.connectionPromise = undefined;
                this.books.clear();
                this.send({ method: 'UNSUBSCRIBE', params: DEFAULT_CHANNELS });
                if (this.subscribed.size > 0) {
                    this.send({ method: 'SUBSCRIBE', params: [...this.subscribed].map(topic) });
                }
                this.startPing();
                resolve();
            });
            ws.on('message', (data: WebSocket.Data) => {
                for (const message of PredictAsiaXWebSocket.decodeFrame(data)) this.handleMessage(message);
            });
            ws.on('error', (error: Error) => {
                clearTimeout(timer);
                if (!this.isConnected) {
                    this.connectionPromise = undefined;
                    reject(error);
                }
                logger.warn('PredictAsiaX WebSocket error', { error: String(error) });
            });
            ws.on('close', () => {
                clearTimeout(timer);
                this.isConnected = false;
                this.connectionPromise = undefined;
                this.stopPing();
                this.books.clear();
                if (this.ws === ws) this.ws = undefined;
                if (!this.isTerminated) this.scheduleReconnect();
            });
        });
        return this.connectionPromise;
    }

    private scheduleReconnect(): void {
        if (this.isTerminated || this.reconnectTimer) return;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            this.connect().catch(() => this.scheduleReconnect());
        }, this.config.reconnectIntervalMs ?? 5_000);
        this.reconnectTimer.unref?.();
    }

    private startPing(): void {
        this.stopPing();
        this.pingTimer = setInterval(() => this.send({ type: 'ping' }), this.config.pingIntervalMs ?? 25_000);
        this.pingTimer.unref?.();
    }

    private stopPing(): void {
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = undefined;
    }

    private send(payload: unknown): void {
        if (this.ws && this.isConnected && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(payload));
        }
    }

    private enqueue<T>(map: Map<string, QueuedPromise<T>[]>, key: string): Promise<T> {
        if (this.isTerminated) return Promise.reject(new Error('WebSocket closed'));
        return new Promise<T>((resolve, reject) => {
            const list = map.get(key);
            if (list) list.push({ resolve, reject });
            else map.set(key, [{ resolve, reject }]);
        });
    }

    private rejectMarket(marketId: string, error: Error): void {
        for (const side of ['yes', 'no']) {
            const key = `${marketId}:${side}`;
            this.bookResolvers.get(key)?.forEach((r) => r.reject(error));
            this.tradeResolvers.get(key)?.forEach((r) => r.reject(error));
            this.bookResolvers.delete(key);
            this.tradeResolvers.delete(key);
        }
    }
}

function topic(marketId: string): string {
    return `book:${marketId}`;
}

function applyLevel(levels: Map<number, number>, rawPrice: unknown, rawSize: unknown): void {
    const price = toOptionalNumber(rawPrice);
    const size = toOptionalNumber(rawSize);
    if (price === undefined || size === undefined) return;
    const key = roundPrice(price);
    if (size <= 0) levels.delete(key);
    else levels.set(key, size);
}

function sortedLevels(levels: Map<number, number>, order: 'asc' | 'desc'): OrderLevel[] {
    return [...levels.entries()]
        .map(([price, size]) => ({ price, size }))
        .sort((a, b) => (order === 'asc' ? a.price - b.price : b.price - a.price));
}
