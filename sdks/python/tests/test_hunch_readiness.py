from unittest.mock import patch

import pytest

from pmxt import Hunch


@pytest.mark.parametrize("eligible,balance", [(True, 10), (False, 0), (None, None)])
def test_check_wallet_preserves_readiness(eligible, balance):
    address = "0x" + "1" * 40
    readiness = {
        "wallet": address,
        "usdcBalanceUsd": balance,
        "canBetMin": eligible,
        "minBetUsd": 1,
        "funding": {"network": "base", "usdcAddress": "usdc", "docsUrl": "https://hunch.test/fund"},
    }
    client = Hunch(base_url="http://sidecar.test", auto_start_server=False)
    with patch.object(client, "call_api", return_value={"meta": {}, "readiness": readiness}) as call:
        assert client.check_wallet(address) == readiness
        call.assert_called_once_with("checkWallet", {"address": address})
