import { ErrorMapper } from '../../utils/error-mapper';
import {
    AuthenticationError,
    BadRequest,
    BaseError,
    ExchangeNotAvailable,
    InsufficientFunds,
    InvalidOrder,
    MarketNotFound,
    NetworkError,
    NotFound,
    NotSupported,
    OrderNotFound,
    PermissionDenied,
    RateLimitExceeded,
    ValidationError,
} from '../../errors';

const EXCHANGE = 'PredictAsiaX';

type ErrorFactory = (message: string, retryAfter?: number) => BaseError;

const auth: ErrorFactory = (m) => new AuthenticationError(m, EXCHANGE);
const denied: ErrorFactory = (m) => new PermissionDenied(m, EXCHANGE);
const invalidOrder: ErrorFactory = (m) => new InvalidOrder(m, EXCHANGE);
const funds: ErrorFactory = (m) => new InsufficientFunds(m, EXCHANGE);
const bad: ErrorFactory = (m) => new BadRequest(m, EXCHANGE);
const validation: ErrorFactory = (m) => new ValidationError(m, undefined, EXCHANGE);
const unavailable: ErrorFactory = (m) => new ExchangeNotAvailable(m, EXCHANGE);

/** Venue error codes (`error.code`, or `error` when it is a string, or an order's `reject_reason`). */
const CODE_MAP: Record<string, ErrorFactory> = {
    AUTH_REQUIRED: auth,
    AUTH_INVALID: auth,
    WRONG_ENV_KEY: auth,
    SIGNATURE_INVALID: auth,
    TOKEN_EXPIRED: auth,
    TOKEN_REVOKED: auth,
    TOKEN_INVALID: auth,
    'missing-api-key': auth,
    TIMESTAMP_SKEW: auth,
    NONCE_REUSED: auth,
    SCOPE_MISSING: denied,
    SCOPE_NOT_ALLOWED: denied,
    ACCOUNT_MISMATCH: denied,
    TIER_UPGRADE_REQUIRED: denied,
    DELEGATION_MISSING: denied,
    DELEGATION_EXPIRED: denied,
    DELEGATION_SCOPE_MISMATCH: denied,
    JURISDICTION_BLOCKED: denied,
    SUBACCOUNT_FROZEN: denied,
    MARKET_NOT_FOUND: (m) => new MarketNotFound(m, EXCHANGE),
    MARKET_HALTED: invalidOrder,
    MARKET_CLOSED: invalidOrder,
    MARKET_NOT_APPROVED: invalidOrder,
    ORDER_NOT_FOUND: (m) => new OrderNotFound(m, EXCHANGE),
    NOT_FOUND: (m) => new NotFound(m, EXCHANGE),
    NOT_SUPPORTED: (m) => new NotSupported(m, EXCHANGE),
    VALIDATION_FAILED: validation,
    INVALID_FIELD: validation,
    BAD_REQUEST: bad,
    BELOW_MIN_NOTIONAL: invalidOrder,
    ABOVE_MAX_NOTIONAL: invalidOrder,
    RISK_LIMIT_BREACH: invalidOrder,
    SELF_TRADE: invalidOrder,
    TIER_LIMIT_EXCEEDED: invalidOrder,
    DELEGATION_DAILY_CAP_EXCEEDED: invalidOrder,
    invalid_tick: invalidOrder,
    post_only_would_cross: invalidOrder,
    IDEMPOTENCY_BODY_MISMATCH: invalidOrder,
    IDEMPOTENCY_IN_FLIGHT: invalidOrder,
    INSUFFICIENT_BALANCE: funds,
    insufficient_balance: funds,
    insufficient_position: funds,
    RATE_LIMITED: (m, retryAfter) => new RateLimitExceeded(m, retryAfter, EXCHANGE),
    MAINTENANCE: unavailable,
    SERVICE_UNAVAILABLE: unavailable,
    DEPENDENCY_NOT_READY: unavailable,
    ACCOUNT_UNAVAILABLE: unavailable,
    UPSTREAM_ERROR: unavailable,
    UPSTREAM_TIMEOUT: (m) => new NetworkError(m, EXCHANGE),
};

/** Reads `{ error: { code, message } }` or `{ error: "code" }` from a response body. */
export function extractVenueError(data: unknown): { code?: string; message?: string } {
    if (!data || typeof data !== 'object') return {};
    const err = (data as Record<string, unknown>).error;
    if (typeof err === 'string') return { code: err, message: err };
    if (err && typeof err === 'object') {
        const e = err as Record<string, unknown>;
        return {
            code: typeof e.code === 'string' ? e.code : undefined,
            message: typeof e.message === 'string' ? e.message : undefined,
        };
    }
    return {};
}

/** Maps a venue error code to a pmxt error, or undefined when the code is unknown. */
export function errorFromCode(code: string | undefined, message: string, retryAfter?: number): BaseError | undefined {
    if (!code) return undefined;
    const factory = CODE_MAP[code];
    return factory ? factory(message, retryAfter) : undefined;
}

export class PredictAsiaXErrorMapper extends ErrorMapper {
    constructor() {
        super(EXCHANGE);
    }

    protected override mapByStatusCode(status: number, message: string, data: unknown, response?: unknown): BaseError {
        const venue = extractVenueError(data);
        const text = venue.code && venue.message && venue.message !== venue.code
            ? `${venue.code}: ${venue.message}`
            : (venue.message || message);
        let retryAfter: number | undefined;
        const headers = (response as { headers?: Record<string, string> } | undefined)?.headers;
        if (headers?.['retry-after']) {
            const parsed = parseInt(headers['retry-after'], 10);
            retryAfter = Number.isFinite(parsed) ? parsed : undefined;
        }
        const mapped = errorFromCode(venue.code, text, retryAfter);
        if (mapped) return mapped;
        return super.mapByStatusCode(status, text, data, response);
    }
}

export const predictasiaxErrorMapper = new PredictAsiaXErrorMapper();
