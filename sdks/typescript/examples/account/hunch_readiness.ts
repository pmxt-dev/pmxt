// Run from the built TypeScript SDK with a local PMXT sidecar and a public Base address.
// npx ts-node examples/account/hunch_readiness.ts <address> [--from-solana]
import { Hunch } from "pmxtjs";

const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

async function main() {
    const [address, source, ...extra] = process.argv.slice(2);
    if (!/^0x[0-9a-fA-F]{40}$/.test(address) || extra.length || (source && source !== "--from-solana")) {
        throw new Error("Provide a Base address and optionally --from-solana");
    }

    const client = new Hunch({ autoStartServer: false });
    const result = await client.checkWallet(address);
    const { wallet, canBetMin, usdcBalanceUsd, minBetUsd, funding } = result ?? {};

    if (typeof wallet !== "string" || wallet.toLowerCase() !== address.toLowerCase() ||
        canBetMin == null || usdcBalanceUsd == null || !Number.isFinite(usdcBalanceUsd) ||
        usdcBalanceUsd < 0 || !Number.isFinite(minBetUsd)) {
        console.log("Readiness is unknown. Check the balance again before funding.");
        return;
    }
    console.log("Base USDC balance", usdcBalanceUsd, "Minimum", minBetUsd);
    if (canBetMin !== false || usdcBalanceUsd >= minBetUsd) return;

    console.log("Hunch funding guide", funding.docsUrl);
    // Offer a manual quote only for the requested source and native Base USDC.
    // The URL contains no wallet address or payment details.
    if (source === "--from-solana" && funding.network === "base" &&
        funding.usdcAddress.toLowerCase() === BASE_USDC) {
        console.log("Optional USDC quote", "https://www.bitpont.com/bridge/solana/usdc/base/usdc/");
        console.log("Review the destination and fees, then recheck readiness after funding.");
    }
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
