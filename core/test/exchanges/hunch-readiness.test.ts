import { HunchExchange } from '../../src/exchanges/hunch';

it('maps checkWallet to the public Hunch readiness GET without a signer', async () => {
    const exchange = new HunchExchange({ baseUrl: 'https://hunch.test' });
    const address = '0x' + '1'.repeat(40);
    const data = { meta: {}, readiness: { wallet: address, usdcBalanceUsd: null, canBetMin: null } };
    const request = jest.spyOn(exchange.http, 'request').mockResolvedValue({ data });

    const response = await exchange.checkWallet({ address });

    expect(response).toEqual(data);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'GET',
        url: `https://hunch.test/api/agent/v1/wallet/${address}/readiness`,
    }));
});
