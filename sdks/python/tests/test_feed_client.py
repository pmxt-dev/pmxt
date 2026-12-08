import json
import urllib.request

import pytest

from pmxt.errors import PmxtError
from pmxt.feed_client import FeedClient


class _FakeResponse:
    def __init__(self, payload):
        self._payload = payload

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def read(self):
        return json.dumps(self._payload).encode("utf-8")


def test_list_feeds_hits_the_root_endpoint(monkeypatch):
    captured = {}

    def fake_urlopen(req, timeout=15):
        captured["url"] = req.full_url
        captured["headers"] = dict(req.header_items())
        captured["timeout"] = timeout
        return _FakeResponse({"success": True, "data": ["binance", "chainlink"]})

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)

    client = FeedClient("binance", base_url="http://localhost:3847")

    assert client.list_feeds() == ["binance", "chainlink"]
    assert captured["url"] == "http://localhost:3847/api/feeds/"
    assert captured["timeout"] == 30
    assert captured["headers"] == {}


def test_successful_response_without_data_raises_pmxt_error(monkeypatch):
    def fake_urlopen(req, timeout=15):
        return _FakeResponse({"success": True})

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)

    client = FeedClient("binance", base_url="http://localhost:3847")

    with pytest.raises(PmxtError, match="missing 'data'"):
        client.list_feeds()
