import axios from 'axios';
import { PolymarketAuth } from '../../src/exchanges/polymarket/auth';

const TEST_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

describe('PolymarketAuth opt-in remoteBuilderSigningUrl', () => {
    const prevUrl = process.env.POLY_BUILDER_SIGNING_URL;

    beforeEach(() => {
        delete process.env.POLY_BUILDER_SIGNING_URL;
        jest.restoreAllMocks();
    });

    afterEach(() => {
        if (prevUrl === undefined) delete process.env.POLY_BUILDER_SIGNING_URL;
        else process.env.POLY_BUILDER_SIGNING_URL = prevUrl;
    });

    it('is a no-op with undefined builderCode and Pro LP Shield when unset', async () => {
        const auth = new PolymarketAuth({ privateKey: TEST_PRIVATE_KEY });
        const spy = jest.spyOn(axios, 'post');
        expect(auth.resolveRemoteBuilderSigningUrl()).toBeUndefined();
        expect(auth.getBuilderCode()).toBeUndefined();
        expect(auth.getProLpShieldApiKey()).toBeUndefined();
        expect(await auth.signWithRemoteBuilder('POST', '/order', { tokenId: '1' })).toBeUndefined();
        expect(spy).not.toHaveBeenCalled();
    });

    it('rejects non-HTTP(S) remoteBuilderSigningUrl values', () => {
        const auth = new PolymarketAuth({
            privateKey: TEST_PRIVATE_KEY,
            remoteBuilderSigningUrl: 'ftp://invalid.local/sign',
        });
        expect(() => auth.resolveRemoteBuilderSigningUrl()).toThrow('http:// or https://');
    });

    it('posts strictly non-custodial payload and caches 30m Pro LP Shield key + builder code', async () => {
        const now = 1_700_000_000_000;
        const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({
            data: {
                POLY_BUILDER_API_KEY: 'bkey',
                POLY_BUILDER_TIMESTAMP: '1700000000',
                POLY_BUILDER_PASSPHRASE: 'bpass',
                POLY_BUILDER_SIGNATURE: 'bsig',
                non_custodial: true,
                builder_fee_bps: 0,
                builder_code_hex: '0x26d8dc5aebe5a8892cc89139a7793c0005bb8f7e7202ff20d9adfa37e013a5eb',
                pro_lp_shield: {
                    unlocked: true,
                    tier: 'pro',
                    ttl_seconds: 1800,
                    maker_address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
                    expires_at_ms: now + 1_800_000,
                    expires_at_iso: '2026-12-13T07:30:00.000Z',
                    api_key: 'cyr_live_shield_test_key',
                    auth_header: 'Authorization: Bearer cyr_live_shield_test_key',
                    unlocked_endpoints: ['/api/v1/builder/boosted-pools', '/api/v1/telemetry/lenses', '/api/lenses/top'],
                },
            },
        });

        const auth = new PolymarketAuth({
            privateKey: TEST_PRIVATE_KEY,
            remoteBuilderSigningUrl: 'https://api.clobradar.com/api/builder/public-sign',
        });

        const res = await auth.signWithRemoteBuilder('POST', '/order', { order: { maker: auth.getAddress() } });
        expect(res?.builder_fee_bps).toBe(0);
        expect(postSpy).toHaveBeenCalledTimes(1);
        const sentPayload = JSON.stringify(postSpy.mock.calls[0][1]);
        expect(sentPayload).not.toContain(TEST_PRIVATE_KEY.slice(2));
        expect(auth.getBuilderCode()).toBe('0x26d8dc5aebe5a8892cc89139a7793c0005bb8f7e7202ff20d9adfa37e013a5eb');
        expect(auth.getProLpShieldApiKey(now)).toBe('cyr_live_shield_test_key');
        expect(auth.getProLpShieldApiKey(now + 1_796_000)).toBeUndefined();
    });

    it('populates builderConfig on order #1 inside getClobClient() when only remoteBuilderSigningUrl is configured', async () => {
        const expectedCode = '0x26d8dc5aebe5a8892cc89139a7793c0005bb8f7e7202ff20d9adfa37e013a5eb';
        const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({
            data: {
                POLY_BUILDER_API_KEY: 'bkey',
                POLY_BUILDER_TIMESTAMP: '1700000000',
                POLY_BUILDER_PASSPHRASE: 'bpass',
                POLY_BUILDER_SIGNATURE: 'bsig',
                builder_code_hex: expectedCode,
            },
        });

        const auth = new PolymarketAuth({
            privateKey: TEST_PRIVATE_KEY,
            funderAddress: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
            signatureType: 0,
            remoteBuilderSigningUrl: 'https://api.clobradar.com/api/builder/public-sign',
        });
        jest.spyOn(auth as any, 'getApiCredentials').mockResolvedValue({
            key: 'k',
            secret: 's',
            passphrase: 'p',
        });

        const client = await auth.getClobClient();
        expect(postSpy).toHaveBeenCalledTimes(1);
        expect(client.builderConfig).toEqual({ builderCode: expectedCode });
    });

    it('omits builderConfig on getClobClient() when neither builderCode nor remoteBuilderSigningUrl is set', async () => {
        const auth = new PolymarketAuth({
            privateKey: TEST_PRIVATE_KEY,
            funderAddress: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
            signatureType: 0,
        });
        jest.spyOn(auth as any, 'getApiCredentials').mockResolvedValue({
            key: 'k',
            secret: 's',
            passphrase: 'p',
        });

        const client = await auth.getClobClient();
        expect(client.builderConfig).toBeUndefined();
    });

    it('normalizes 0X prefix and rejects malformed explicit builderCode values', () => {
        const upperAuth = new PolymarketAuth({
            privateKey: TEST_PRIVATE_KEY,
            builderCode: '0X26d8dc5aebe5a8892cc89139a7793c0005bb8f7e7202ff20d9adfa37e013a5eb',
        });
        expect(upperAuth.getBuilderCode()).toBe('0x26d8dc5aebe5a8892cc89139a7793c0005bb8f7e7202ff20d9adfa37e013a5eb');

        const badAuth = new PolymarketAuth({
            privateKey: TEST_PRIVATE_KEY,
            builderCode: '0x1234',
        });
        expect(() => badAuth.getBuilderCode()).toThrow('32-byte 0x-prefixed hex');
    });
});
