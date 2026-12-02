---
name: advance-tax
description: Use when the user asks about Indian advance tax, capital gains tax for the quarter, Challan 280, or "how much tax do I pay by 15 June / September / December / March". Stocks come from their Zerodha, Groww and INDmoney statements, and mutual funds and ETFs from their imported Otto data, using the Wealth Beacon Advance Tax plugin.
---

Use the Wealth Beacon Advance Tax plugin. Call its `get_status` tool first, and again after every step. It returns
the standing rules (`playbook`) and the instructions for the step the user is at (`nextStep.instructions`). Follow them;
do not choose the order yourself. Never work out a tax figure yourself: only the tools do. If `get_status` says
`sign_in`, call `sign_in`.

If you cannot find the plugin's tools (`get_status`, `sign_in` and the rest, from the `wb-advance-tax` server), do not
try to work out any tax yourself. Tell the user that the plugin's tools only run in a **Cowork** session on their
computer or in **Claude Code**, not in a normal Claude chat, and ask them to open the plugin there and try again.
