/**
 * Auto-generated from core/specs/predictasiax/predictasiax.yaml
 * Generated at: 2026-12-28T04:47:01.044Z
 * Do not edit manually -- run "npm run fetch:openapi" to regenerate.
 */
export const predictasiaxApiSpec = {
    "openapi": "3.1.0",
    "info": {
        "title": "PredictAsiaX API (pmxt subset)",
        "version": "v1"
    },
    "servers": [
        {
            "url": "https://api.predictasiax.com"
        }
    ],
    "components": {
        "securitySchemes": {
            "bearerAuth": {
                "type": "http",
                "scheme": "bearer",
                "description": "Send `Authorization: Bearer sk_live_*` or an OAuth 2.1 access token. `sk_live_` and OAuth tokens go through the same authenticator; capability is differentiated by tier (`sandbox` / `self_serve` / `read_live` / `trade_capped` / `trade_full` / `genesis` / `partner`). Sandbox and production share the same host and key prefix — the tier flag caps sandbox at $10/order + $100/day."
            }
        }
    },
    "security": [
        {
            "bearerAuth": []
        }
    ],
    "paths": {
        "/v1/balance": {
            "get": {
                "tags": [
                    "Portfolio"
                ],
                "summary": "Available USDT balance",
                "operationId": "getBalance"
            }
        },
        "/v1/events": {
            "get": {
                "security": [],
                "tags": [
                    "Discovery"
                ],
                "summary": "List events (markets grouped under one question)",
                "parameters": [
                    {
                        "name": "category",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "status",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "locale",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "string"
                        }
                    }
                ],
                "operationId": "getEvents"
            }
        },
        "/v1/events/{id}": {
            "get": {
                "security": [],
                "tags": [
                    "Discovery"
                ],
                "summary": "Get one event with all of its markets",
                "parameters": [
                    {
                        "name": "id",
                        "in": "path",
                        "required": true,
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "locale",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "string"
                        }
                    }
                ],
                "operationId": "getEventsById"
            }
        },
        "/v1/fees/estimate": {
            "get": {
                "security": [],
                "tags": [
                    "Revenue"
                ],
                "summary": "Pre-trade 7-actor PAF fee split preview",
                "parameters": [
                    {
                        "name": "size",
                        "in": "query",
                        "required": true,
                        "schema": {
                            "type": "number",
                            "minimum": 0
                        }
                    },
                    {
                        "name": "price",
                        "in": "query",
                        "required": true,
                        "schema": {
                            "type": "number",
                            "minimum": 0,
                            "maximum": 1
                        }
                    },
                    {
                        "name": "market_id",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "side",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "string",
                            "enum": [
                                "yes",
                                "no",
                                "buy",
                                "sell"
                            ]
                        }
                    },
                    {
                        "name": "vip_discount",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "number",
                            "minimum": 0,
                            "maximum": 0.55
                        }
                    },
                    {
                        "name": "sharp_multiplier",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "number"
                        }
                    },
                    {
                        "name": "acquisition_builder_id",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "execution_builder_id",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "operator_id",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "market_creator_id",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "builder_id",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "role",
                        "in": "query",
                        "required": false,
                        "schema": {
                            "type": "string",
                            "enum": [
                                "taker",
                                "maker"
                            ],
                            "default": "taker"
                        }
                    }
                ],
                "operationId": "getFeesEstimate"
            }
        },
        "/v1/fills": {
            "get": {
                "tags": [
                    "Orders"
                ],
                "summary": "Your fills, newest first",
                "parameters": [
                    {
                        "name": "market_id",
                        "in": "query",
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "order_id",
                        "in": "query",
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "from_ms",
                        "in": "query",
                        "schema": {
                            "type": "integer"
                        }
                    },
                    {
                        "name": "to_ms",
                        "in": "query",
                        "schema": {
                            "type": "integer"
                        }
                    },
                    {
                        "name": "limit",
                        "in": "query",
                        "schema": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 200,
                            "default": 50
                        }
                    },
                    {
                        "name": "cursor",
                        "in": "query",
                        "schema": {
                            "type": "string"
                        }
                    }
                ],
                "security": [
                    {
                        "bearerAuth": [
                            "orders:read"
                        ]
                    }
                ],
                "operationId": "getFills"
            }
        },
        "/v1/health": {
            "get": {
                "tags": [
                    "Discovery"
                ],
                "security": [],
                "summary": "Health check",
                "operationId": "getHealth"
            }
        },
        "/v1/markets": {
            "get": {
                "tags": [
                    "Discovery"
                ],
                "security": [],
                "summary": "List markets",
                "operationId": "getMarkets",
                "parameters": [
                    {
                        "name": "limit",
                        "in": "query",
                        "schema": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 100,
                            "default": 25
                        }
                    },
                    {
                        "name": "q",
                        "in": "query",
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "category",
                        "in": "query",
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "cursor",
                        "in": "query",
                        "schema": {
                            "type": "string"
                        }
                    }
                ]
            }
        },
        "/v1/markets/{id}": {
            "get": {
                "tags": [
                    "Discovery"
                ],
                "security": [],
                "summary": "Retrieve a market by ID",
                "operationId": "getMarketsById",
                "parameters": [
                    {
                        "name": "id",
                        "in": "path",
                        "required": true,
                        "schema": {
                            "type": "string"
                        }
                    }
                ]
            }
        },
        "/v1/markets/{id}/book": {
            "get": {
                "security": [],
                "tags": [
                    "Data"
                ],
                "summary": "Both outcome books of a market",
                "parameters": [
                    {
                        "name": "id",
                        "in": "path",
                        "required": true,
                        "schema": {
                            "type": "string",
                            "pattern": "^[A-Za-z0-9_\\-]{2,80}$"
                        }
                    }
                ],
                "operationId": "getMarketsBook"
            }
        },
        "/v1/markets/{id}/candles": {
            "get": {
                "tags": [
                    "Markets"
                ],
                "summary": "OHLCV candles from a market's trades",
                "operationId": "getMarketsCandles",
                "security": [],
                "parameters": [
                    {
                        "name": "id",
                        "in": "path",
                        "required": true,
                        "schema": {
                            "type": "string",
                            "pattern": "^[A-Za-z0-9_\\-]{2,128}$"
                        }
                    },
                    {
                        "name": "interval",
                        "in": "query",
                        "schema": {
                            "type": "string",
                            "enum": [
                                "1m",
                                "5m",
                                "15m",
                                "30m",
                                "1h",
                                "4h",
                                "1d"
                            ],
                            "default": "1h"
                        }
                    },
                    {
                        "name": "start_ms",
                        "in": "query",
                        "schema": {
                            "type": "integer"
                        }
                    },
                    {
                        "name": "end_ms",
                        "in": "query",
                        "schema": {
                            "type": "integer"
                        }
                    },
                    {
                        "name": "limit",
                        "in": "query",
                        "schema": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 1000,
                            "default": 300
                        }
                    },
                    {
                        "name": "side",
                        "in": "query",
                        "schema": {
                            "type": "string",
                            "enum": [
                                "yes",
                                "no"
                            ],
                            "default": "yes"
                        }
                    }
                ]
            }
        },
        "/v1/markets/{id}/trades": {
            "get": {
                "tags": [
                    "Markets"
                ],
                "summary": "A market's trades, newest first",
                "operationId": "getMarketsTrades",
                "security": [],
                "parameters": [
                    {
                        "name": "id",
                        "in": "path",
                        "required": true,
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "limit",
                        "in": "query",
                        "schema": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 200,
                            "default": 50
                        }
                    },
                    {
                        "name": "cursor",
                        "in": "query",
                        "schema": {
                            "type": "string"
                        }
                    }
                ]
            }
        },
        "/v1/orders": {
            "get": {
                "tags": [
                    "Orders"
                ],
                "summary": "List caller orders (filterable by status)",
                "security": [
                    {
                        "bearerAuth": [
                            "orders:read"
                        ]
                    }
                ],
                "operationId": "getOrders"
            },
            "post": {
                "tags": [
                    "Liquidity"
                ],
                "summary": "Submit order (subaccount_slot; on_behalf_of for trading agents)",
                "parameters": [
                    {
                        "name": "Idempotency-Key",
                        "in": "header",
                        "required": true,
                        "schema": {
                            "type": "string"
                        }
                    },
                    {
                        "name": "X-PAX-Order-Sig",
                        "in": "header",
                        "required": false,
                        "schema": {
                            "type": "string"
                        }
                    }
                ],
                "operationId": "postOrders"
            }
        },
        "/v1/orders/batch": {
            "post": {
                "tags": [
                    "Liquidity"
                ],
                "summary": "Place up to 20 orders in one request",
                "parameters": [
                    {
                        "name": "Idempotency-Key",
                        "in": "header",
                        "required": true,
                        "schema": {
                            "type": "string"
                        }
                    }
                ],
                "operationId": "postOrdersBatch"
            }
        },
        "/v1/orders/cancel-all": {
            "post": {
                "tags": [
                    "Portfolio"
                ],
                "summary": "Cancel every resting order for the caller",
                "parameters": [
                    {
                        "name": "Idempotency-Key",
                        "in": "header",
                        "required": true,
                        "schema": {
                            "type": "string",
                            "pattern": "^[A-Za-z0-9_-]{8,128}$"
                        }
                    }
                ],
                "operationId": "postOrdersCancelAll"
            }
        },
        "/v1/orders/{id}": {
            "get": {
                "tags": [
                    "Orders"
                ],
                "summary": "One of your orders by id",
                "security": [
                    {
                        "bearerAuth": [
                            "orders:read"
                        ]
                    }
                ],
                "operationId": "getOrdersById"
            },
            "delete": {
                "tags": [
                    "Orders"
                ],
                "summary": "Cancel an open order by ID",
                "parameters": [
                    {
                        "name": "id",
                        "in": "path",
                        "required": true,
                        "schema": {
                            "type": "string"
                        }
                    }
                ],
                "security": [
                    {
                        "bearerAuth": [
                            "orders:cancel"
                        ]
                    }
                ],
                "operationId": "deleteOrdersById"
            }
        },
        "/v1/positions": {
            "get": {
                "tags": [
                    "Portfolio"
                ],
                "summary": "Alias for /v1/portfolio",
                "operationId": "getPositions"
            }
        }
    }
};
