# Dev setup: CoinGecko MCP + skills for coding agents

## Codex CLI (`~/.codex/config.toml`)
```toml
[mcp_servers.coingecko_pro]
url = "https://mcp.pro-api.coingecko.com/mcp"
# Pro MCP authenticates with your key; keep it in the environment, not the file.
http_headers = { "x-cg-pro-api-key" = "..." }   # or: env_http_headers = { "x-cg-pro-api-key" = "COINGECKO_API_KEY" }

[mcp_servers.coingecko_docs]
url = "https://docs.coingecko.com/mcp"
```
Export `COINGECKO_API_KEY` before launching `codex`.

## Skills
```bash
npx skills add coingecko/skills -g -y
```

## Claude Code
```bash
claude mcp add --transport http coingecko-docs https://docs.coingecko.com/mcp
claude mcp add --transport http coingecko-pro https://mcp.pro-api.coingecko.com/mcp --header "x-cg-pro-api-key: $COINGECKO_API_KEY"
```
