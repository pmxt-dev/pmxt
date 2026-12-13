import pmxt from '../../src/index';

const client = new pmxt.Polymarket({
    privateKey: process.env.POLYMARKET_PRIVATE_KEY, // Must start with '0x'
    // Optional opt-in 0/0 bps remote builder signing + 30m Pro LP Shield:
    // remoteBuilderSigningUrl: process.env.POLY_BUILDER_SIGNING_URL,
});
