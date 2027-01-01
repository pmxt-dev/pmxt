import { Hunch } from "../pmxt/client";

afterEach(() => {
    jest.restoreAllMocks();
});

it.each([false, true, null])("returns Hunch readiness with canBetMin=%s", async canBetMin => {
    const address = "0x" + "1".repeat(40);
    const readiness = {
        wallet: address,
        usdcBalanceUsd: canBetMin === null ? null : canBetMin ? 10 : 0,
        canBetMin,
        minBetUsd: 1,
        funding: { network: "base", usdcAddress: "usdc", docsUrl: "https://hunch.test/fund" },
    };
    const fetch = jest.spyOn(global, "fetch").mockResolvedValue(new Response(
        JSON.stringify({ success: true, data: { meta: {}, readiness } }),
        { headers: { "Content-Type": "application/json" } },
    ));
    const client = new Hunch({ baseUrl: "http://sidecar.test", autoStartServer: false });

    expect(await client.checkWallet(address)).toEqual(readiness);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("http://sidecar.test/api/hunch/callApi");
    expect(JSON.parse(init!.body as string)).toEqual({ args: ["checkWallet", { address }] });
});
