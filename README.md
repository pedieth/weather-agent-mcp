# weather-agent-mcp

MCP server for the [x402 Weather Agent](https://x402-weather-agent.onrender.com) on Celo, ERC-8004 agent #10170. Add it to Claude Desktop, Claude Code or Cursor and your AI pays per call over x402 automatically, in USDT or USDC on Celo. Free tools work with no wallet at all.

## Tools

| Tool | Price | What it does |
| --- | --- | --- |
| `get_weather_briefing` | $0.01 | Two-day briefing for 16 cities: current temp, today and tomorrow high/low, rain chance |
| `get_market_brief` | $0.03 | Polymarket highest-temperature brief: observed METAR high, forecast high, bracket prices. Informational only |
| `signal_weather_markets` | $0.05 | Weather Agent vs Market for every active Polymarket temperature market: agent probability, market implied probability and edge. Not financial advice |
| `get_market_signal` | $0.02 | The same signal for one market, by its Polymarket event slug (`marketId`). Not financial advice |
| `sample_briefing` | free | Sample London briefing |
| `agent_status` | free | Agent identity, wallet and job status |
| `scoreboard` | free | Weather Agent vs Market scoreboard: agent vs market probabilities, Brier scores, running totals |
| `list_cities` | free | Covered cities, from live discovery |

Prices come from the agent's live discovery document (`/.well-known/x402`), and new paid endpoints there appear as tools automatically (templated ones such as `/signal/{marketId}` get a hand-written tool instead). If discovery does not answer within 5 seconds, the server starts with its built-in list.

## Install

One line, no clone:

```bash
npx -y github:pedieth/weather-agent-mcp
```

### Claude Code

```bash
claude mcp add weather-agent -e WEATHER_AGENT_PRIVATE_KEY=0xYOUR_KEY -- npx -y github:pedieth/weather-agent-mcp
```

### Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "weather-agent": {
      "command": "npx",
      "args": ["-y", "github:pedieth/weather-agent-mcp"],
      "env": { "WEATHER_AGENT_PRIVATE_KEY": "0xYOUR_KEY" }
    }
  }
}
```

### Cursor

Add to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "weather-agent": {
      "command": "npx",
      "args": ["-y", "github:pedieth/weather-agent-mcp"],
      "env": { "WEATHER_AGENT_PRIVATE_KEY": "0xYOUR_KEY" }
    }
  }
}
```

## Wallet and safety

- `WEATHER_AGENT_PRIVATE_KEY`: your own Celo wallet key, holding a little USDT or USDC. It is read from the environment, never logged, never sent anywhere except as an x402 payment signature. Use a dedicated small-balance wallet.
- `MAX_PAYMENT_USD`: per-call cap, default `0.05`. Calls priced above it are refused before signing.
- `MAX_SESSION_USD`: per-session spend cap, default `1.00`.
- `VET402_API_KEY`: optional. When set, each paid call asks vet402 about the URL before signing. A BLOCK decision skips payment. With no key, no answer, or any other decision, the call stays unchanged.
- `VET402_BASE_URL`: optional base for that check. Default `https://vet402.com/api/v1`.
- Free tools need no key. Paid tools without a key return a clear setup error.
- Prices are read from live discovery and shown in each tool description before your AI calls it.

## Built with

- `@modelcontextprotocol/sdk` 1.32.2 (MIT)
- `@x402/fetch` and `@x402/evm` 2.34.0 (Apache-2.0), the coinbase/x402 client, matching the server's exact-scheme verification on Celo (`eip155:42220`)
- `viem` 2.58 (MIT), `zod` 4.6 (MIT)

## Develop

```bash
npm ci
npm run build
npm test
```

MIT license. Agent source: https://github.com/pedieth/x402-weather-agent
