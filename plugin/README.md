# Install Otto Advance Tax as a Claude plugin

Otto Advance Tax helps you work through Indian advance tax using broker statements, other income and payments you have already made, and optionally your AIS. It gives a first estimate from your broker statements as soon as they are imported. It calculates an installment and produces a summary, challan worksheet and working figures. Review the inputs and outputs before paying tax. You remain responsible for your filing and payment decisions.

## What you receive

- `wb-advance-tax-plugin.zip`, a Claude plugin for Mac containing a bundled Node MCP server (the 44 advance-tax tools), the `advance-tax` skill and this guide. The server also gives Claude its workflow instructions when Claude connects.

The tools cover sign-in, local file discovery and import, tax profiles, other income, recorded payments, official-record review, installment calculation, report rendering, broker/portal guidance, and consent-based handling of unsupported documents. The release serves this tax tool set even if `WB_OTTO_POC=1` is present on the machine. Browser recipes guide an available browser integration. Automatic portal or broker downloads require that integration and its permissions.

## Requirements and installation

Use an up-to-date Claude Desktop on macOS with a Claude account that can upload plugins, internet access, **Node.js 20 or newer installed on your Mac** (the plugin runs `node` from your PATH), and a Wealth Beacon/Otto account with access to phone OTPs. Otto's online parsing and tax services must be available.

**Where it works.** Use the plugin in a **Cowork** session that runs on your computer, or in **Claude Code**. A plugin's local server does not load in normal Claude chat.

1. Download `wb-advance-tax-plugin.zip` from the release shared by Otto.
2. In Claude Desktop, open **Customize → Plugins → Upload a plugin** and select the `.zip`. Only upload plugins you trust. If an older copy is installed, remove it first.
3. The plugin has no settings: it uses `https://prod.wealthbeacon.ai` and can read statements in `~/Downloads` as well as `~/AdvanceTax`.
4. Put a supported Zerodha Tax P&L or Groww capital gains/F&O/commodities statement in `~/AdvanceTax`. Start a new Cowork session on your computer (or Claude Code) and ask **“Work out my advance tax.”**
5. Approve the tool calls. Choose **Always allow** to stop being asked for a tool again; the plugin has no switch that allows all its tools at once. Claude should call `get_status`, then `sign_in` if required. Finish phone OTP sign-in on the local browser page it opens. Tell Claude when you have finished.
6. Follow the workflow to confirm income, payments and imported records. Ask Claude to render the outputs after calculation. Open them under `~/AdvanceTax/Reports` and review them.

## What the plugin runs and connects to

- **One local process.** `.mcp.json` starts `node ${CLAUDE_PLUGIN_ROOT}/server/index.js`, the plugin's MCP server. It
  is a single file bundled with esbuild from TypeScript source that is published with the plugin (the
  `source/` folder of its GitHub repository rebuilds it byte for byte), with its npm dependencies inside; their licenses are in `THIRD_PARTY_NOTICES.md`. It installs
  nothing and downloads no code.
- **One online service.** Every network request goes to `https://prod.wealthbeacon.ai` (or the `--base-url=` argument,
  for testing). Nothing is sent anywhere else. The plugin reads no environment variables: its settings are its
  defaults, or command-line arguments in `.mcp.json`, which as shipped passes none.
- **A sign-in page on this Mac.** `sign_in` serves the OTP page on `127.0.0.1` (a random port and path, refusing
  other hosts and origins) and opens it in your default browser with macOS `open`. It runs no other program.
- **Files.** It reads statement-like files in `~/AdvanceTax` and `~/Downloads`, creates `~/AdvanceTax` if it
  is missing, and writes only under `~/.wealthbeacon/advance-tax` and `~/AdvanceTax/Reports`, as described below.
- It does not change Claude's settings or permissions, and has no hooks.

## Data storage, processing and transmission

Installing this plugin gives Claude tools that can read eligible files in `~/AdvanceTax` and `~/Downloads`. File paths and names returned by tools can appear in your Claude conversation.

| Data | On your Mac | Sent to Otto/Wealth Beacon |
|---|---|---|
| Phone sign-in and session | OTP is entered on a loopback browser page. A desktop token valid for 24 hours is saved in `~/.wealthbeacon/advance-tax/token.json` with owner-only file permissions. | Phone number, OTP verification and session requests go to the configured API. Authenticated calls include the desktop token. |
| Source statements and tax PDFs | Original files stay where you placed or downloaded them. The extension reads selected files for import. | The full selected file is uploaded over HTTPS for parsing. Its contents can include PAN, names, holdings, transactions and tax information. A supplied PDF password is transmitted to unlock the document. |
| Mutual fund and ETF data from Otto | Fetched on request for one tax year. Your fund and ETF sale lots, the PAN and the import dates are passed to the tax tools and saved in the vault like statements. Nothing is written outside the vault. | The request carries only your sign-in and the tax year. Otto sends back your fund and ETF sale lots for that tax year (from the data you imported in the Otto app) and your PAN. The extension then sends that data with the vault files the tool needs to the tax tools, as it does for statements. |
| Tax state and saved answers | The account-bound vault lives in `~/.wealthbeacon/advance-tax/vault`. It contains structured tax inputs, imported records, payments, consent, workflow state and reports. It stores a masked PAN and PAN hash for person identification. Raw source statements are kept outside the vault. | Tax tools receive their arguments and the vault files needed by that tool. Otto’s servers process the request and return results and vault changes for the Mac to save. |
| Request history | Each request's time, route, reference number, HTTP status and duration is appended to `~/.wealthbeacon/advance-tax/logs/requests.log` (owner-only; rolls over at 1 MB). No arguments, files or answers. | Every request carries the extension's version and that reference number, which the service logs with the customer ID. |
| Tool history | Each tool call's time, tool name, duration, whether it worked, a short outcome code and the reference numbers of the requests it made are appended to `~/.wealthbeacon/advance-tax/logs/tools.log` (owner-only; rolls over at 1 MB). No arguments, files, amounts, names or answers. | Nothing is sent; it stays on this Mac unless you attach it to a support request. |
| Usage statistics | None. | For each call to Otto the extension makes, Otto records the time, which tool ran, whether it succeeded, how long it took, the extension version, your customer ID and a sign-in session ID. It never records your documents, figures, PAN, file names or device name. It is kept until you delete your account, when it is deleted with it, and used to count how many people use the extension and where they get stuck. |
| Outputs | PDF, HTML and CSV reports are written under `~/AdvanceTax/Reports`. | Report rendering processes tax inputs on Otto's servers and sends the generated outputs back to the extension. |
| Unsupported-document fallback | Consent and extracted records are saved in the vault. | With consent, the fallback can send a document through the tool service and expose its readable contents to Claude for model-assisted extraction. Review the consent prompt before proceeding. |

**Local vault storage still involves cloud processing.** Tax calculations and document parsing use Otto's servers. The desktop parsing and tax routes are implemented to process document/vault contents transiently without saving those contents server-side. Operational logs include metadata such as customer ID, tool/parser name, outcome, size and duration. Phone authentication uses Otto's account infrastructure. These route-level handling rules do not constitute a promise that all account or operational metadata is deleted.

**Claude receives your chat and tool results.** These may include financial details, extracted document text and any password you type into chat. Anthropic's account settings and policies govern that information. To keep a document password out of chat, unlock the document locally and import the unlocked copy. The local vault and token are filesystem files, so local device access and backups also affect their privacy. The extension does not add vault encryption at rest.

The plugin does not provide an OpenAI/ChatGPT connection. Its MCP server runs locally on your Mac, and online requests use the configured Wealth Beacon API. See the [Otto privacy policy](https://www.otto.money/privacy-policy) and [Claude extension guide](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop).

## Sign-out, deletion and updates

Ask Claude to call `sign_out` to clear the local sign-in and revoke the session. The vault and exported reports survive sign-out. To remove the vault, explicitly ask to wipe it and confirm the `wipe_vault` call. Exported reports and original statements are separate files that you can delete in Finder. Uninstalling the extension or wiping its vault does not delete your Claude chats or Otto account.

When Otto shares an update, remove the plugin and upload the newer `.zip` (uploaded plugins have no documented in-place update). Keep the existing vault directory to resume saved work. Sign-in expires 24 hours after issuance and has no automatic refresh. Sign in again using the same Otto account to resume. Existing tokens retain their original expiry until you sign in again. If a service is unavailable, retry when online. When reporting an issue, share the extension and Claude Desktop versions and the error message, including its reference number if it shows one, keeping OTPs, tokens and financial documents private. Asking Claude to run **diagnostics** shows the extension's version and its recent requests with their reference numbers. The same request history is in `~/.wealthbeacon/advance-tax/logs/requests.log`, which you can attach: it holds only the time, route, reference number, status and duration of each request, never your documents or answers. `tools.log` in the same folder lists each tool call (name, duration, outcome code, reference numbers) and is just as safe to attach; support will ask for both.
