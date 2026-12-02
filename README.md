# Wealth Beacon Advance Tax plugin

A Claude plugin that works out Indian advance tax from your broker statements (Zerodha, Groww, INDmoney), your other
income, the tax you have already paid and, optionally, your AIS and Form 26AS. It runs in a Cowork session on your
computer or in Claude Code, on macOS, and needs a Wealth Beacon / Otto account.

## What is in this repository

| Folder | What it is |
|---|---|
| `plugin/` | The plugin exactly as it is installed: `.claude-plugin/plugin.json`, `.mcp.json`, the skill, the bundled MCP server `server/index.js`, its README (what the plugin runs, sends and stores), `LICENSE` and `THIRD_PARTY_NOTICES.md`. |
| `source/` | The TypeScript source of `plugin/server/index.js` and the build that produces it. |

The plugin is a local client. The tax rules, the statement parsers and the broker recipes run on Wealth Beacon's
server, which the plugin calls at `https://prod.wealthbeacon.ai`; that server's code is not part of this repository.
`plugin/README.md` describes everything the plugin runs, reads, writes and sends.

## Rebuilding the bundle

`source/` rebuilds `plugin/server/index.js` byte for byte (Node 20 or newer; Node 24 is what releases use):

```
cd source
npm ci
npm run build
cmp server/index.js ../plugin/server/index.js
cmp server/THIRD_PARTY_NOTICES.md ../plugin/THIRD_PARTY_NOTICES.md
```

`build-commit.txt` holds the commit of Wealth Beacon's repository the release was built from; the plugin sends it in
its `WB-Client` header and shows it in the `diagnostics` tool.

Each release is one commit here, tagged `vX.Y.Z`. This repository is published from Wealth Beacon's own repository;
changes are not merged here.

## License

Proprietary: see `LICENSE`. The open-source packages in the bundle are under their own licenses, listed in
`THIRD_PARTY_NOTICES.md`. Privacy policy: https://www.otto.money/privacy-policy
