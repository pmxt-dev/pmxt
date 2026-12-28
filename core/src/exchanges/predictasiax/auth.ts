import { createHmac, randomBytes } from 'crypto';
import { ExchangeCredentials } from '../../BaseExchange';
import { AuthenticationError } from '../../errors';

/**
 * PredictAsiaX API credentials. Two modes:
 *
 * - HMAC (recommended): `apiKey` = the key id (`api_...`), `apiSecret` = the secret key (`sk_live_...`).
 *   Every private request carries PAX-ADDRESS, PAX-TIMESTAMP (unix seconds), PAX-NONCE and PAX-SIGNATURE,
 *   where the signature is base64(HMAC-SHA256(secret, ts \n nonce \n METHOD \n /v1/path?query \n body)).
 *   The secret never leaves the machine.
 * - Bearer: only the secret key (`sk_live_...`, as `apiKey` or `apiSecret`), or an OAuth access token as
 *   `apiToken`. It is sent as `Authorization: Bearer <token>`.
 */
export class PredictAsiaXAuth {
    private readonly keyId?: string;
    private readonly secret?: string;
    private readonly bearer?: string;

    constructor(credentials: ExchangeCredentials) {
        const apiKey = credentials.apiKey?.trim() || undefined;
        const apiSecret = credentials.apiSecret?.trim() || undefined;
        const apiToken = credentials.apiToken?.trim() || undefined;

        if (apiKey && apiKey.startsWith('api_')) {
            if (!apiSecret) {
                throw new AuthenticationError(
                    'PredictAsiaX HMAC signing needs apiSecret (the sk_live_... key) together with apiKey (the api_... key id).',
                    'PredictAsiaX',
                );
            }
            this.keyId = apiKey;
            this.secret = apiSecret;
        } else {
            this.bearer = apiToken || apiSecret || apiKey;
        }

        if (!this.secret && !this.bearer) {
            throw new AuthenticationError(
                'PredictAsiaX needs apiKey (api_...) + apiSecret (sk_live_...), or a single sk_live_... key, or apiToken.',
                'PredictAsiaX',
            );
        }
    }

    get mode(): 'hmac' | 'bearer' {
        return this.secret ? 'hmac' : 'bearer';
    }

    /**
     * Headers for one private request.
     *
     * @param method        HTTP method
     * @param pathWithQuery path from the host root, with the query string exactly as sent (e.g. `/v1/orders?limit=200`)
     * @param body          request body exactly as sent ('' when there is none)
     */
    headers(method: string, pathWithQuery: string, body: string): Record<string, string> {
        if (this.secret && this.keyId) {
            const timestamp = Math.floor(Date.now() / 1000).toString();
            const nonce = randomBytes(16).toString('hex');
            const canonical = `${timestamp}\n${nonce}\n${method.toUpperCase()}\n${pathWithQuery}\n${body}`;
            const signature = createHmac('sha256', this.secret).update(canonical).digest('base64');
            return {
                'PAX-ADDRESS': this.keyId,
                'PAX-TIMESTAMP': timestamp,
                'PAX-NONCE': nonce,
                'PAX-SIGNATURE': signature,
            };
        }
        return { Authorization: `Bearer ${this.bearer}` };
    }
}
