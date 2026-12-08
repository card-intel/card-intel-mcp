# card-intel

Sold comps for sports cards and trading card games, from your terminal and your AI tools.
Find the exact card the way collectors type it, then get the sales behind a price: date,
grade, printing and source, with raw and PSA 10 kept apart. Asking prices are listed
separately and labelled as listings.

Covers sports cards (baseball, basketball, football, hockey, soccer, F1) and Pokémon,
Magic: The Gathering, Yu-Gi-Oh!, Lorcana, One Piece, Digimon, Flesh and Blood and
Star Wars Unlimited. Many cards have no recent sale; the tool says so instead of guessing.

## Use it from your AI tool (MCP)

The hosted server is `https://app.card-intel.com/mcp` (Streamable HTTP). Add it and your tool
opens the Card Intel sign-in page (email link or Google, free, no card); nothing to paste.

Claude (claude.ai and the desktop app): Settings → Connectors → Add custom connector → paste the URL.

Claude Code:

```sh
claude mcp add --transport http card-intel https://app.card-intel.com/mcp
# then /mcp → card-intel → Authenticate
```

Codex:

```sh
codex mcp add card-intel --url https://app.card-intel.com/mcp
codex mcp login card-intel
```

With a key instead (scripts, CI): make one at https://app.card-intel.com/account#api-keys and
send `Authorization: Bearer <key>`. To try without an account: `https://app.card-intel.com/mcp/try`
(3 cards a day per address).

Claude Desktop, Cursor, Windsurf, Zed and any stdio client:

```json
{
  "mcpServers": {
    "card-intel": {
      "command": "npx",
      "args": ["-y", "https://app.card-intel.com/cli/card-intel.tgz", "mcp"],
      "env": { "CARD_INTEL_API_KEY": "ci_live_..." }
    }
  }
}
```

Then ask: "What did a PSA 10 2018 Prizm Luka Doncic #280 sell for recently? Show the sales."

Tools: `search_cards`, `get_card_prices`, `get_sold_comps`, `get_price_history`,
`get_my_collection`, `get_my_alerts`, `watch_card`, `get_account`.

## On Glama

[![card-intel/card-intel-mcp MCP server](https://glama.ai/mcp/servers/card-intel/card-intel-mcp/badges/score.svg)](https://glama.ai/mcp/servers/card-intel/card-intel-mcp)

The server's page on [Glama](https://glama.ai/mcp/servers/card-intel/card-intel-mcp) lists its tools and its quality score.

## Command line

```sh
npm install -g https://app.card-intel.com/cli/card-intel.tgz   # npm name `card-intel` once published
card-intel login                     # opens the browser; or: card-intel login --key
card-intel search charizard base set 4/102
card-intel price "2018 prizm luka doncic 280" --grade "PSA 10"
card-intel comps "lugia 25th anniversary" --limit 20
card-intel history "aj dybantsa bowman chrome" --days 365
card-intel value my-cards.txt          # one card per line, optional ", PSA 10" and ", 2" (quantity)
card-intel watch "black lotus alpha" --below 30000
card-intel me                          # plan and free cards left today
```

Add `--json` to any command for the API's JSON. Exit codes: 0 ok, 1 error, 2 usage,
3 sign in needed, 4 free allowance used (the message holds the upgrade link).

## Price

No account: unlimited search, prices for 3 cards a day. Free account: prices for 10
different cards a day, 24 hours delayed (the website's free plan, shared with it). Collector, $29/month with a 7-day free trial: live
prices and unlimited cards. Details: https://app.card-intel.com/developers

## Privacy and data

The CLI stores your key in `~/.config/card-intel/config.json` (mode 0600) or reads
`CARD_INTEL_API_KEY`. It sends only your requests and your key to
`https://app.card-intel.com`. Prices are evidence, not advice.

## Registry entry (maintainers)

`server.json` is the entry published to the official MCP Registry as `com.card-intel/card-intel`
(namespace proven by the `v=MCPv1` TXT record on card-intel.com). Bump `version`, then
`mcp-publisher validate`, `mcp-publisher login dns --domain card-intel.com --private-key-file <key>`,
`mcp-publisher publish`. The key lives in the team vault, never in this repository.
