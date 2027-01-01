# Security notes

Public app without accounts. What is worth protecting: the Anthropic and Gaffa budget, the two API keys, our domain's
good name (pages under `/p/`), and the shops' content.

## Who can do what

| From | Trusted? | What holds |
|---|---|---|
| Visitor's browser | no | Schema and size on every body (`lib/guard.ts`); step results only with the server's signature (`lib/sign.ts`) |
| The visited website (HTML, CSS, images, text) | no | Public addresses only, checked at the socket (`lib/net.ts`); byte, pixel, depth and time limits; its text is marked as data in prompts |
| The model's answer | no | Schema, or the element, attribute, link and image lists in `lib/page.ts`; shown in frames without scripts |
| Gaffa, Anthropic, Upstash | with their job | Fixed addresses; visitors are counted by a daily keyed hash, not by address |

## Abuse we planned for (each has a test in `tests/`)

- Spending our budget: per visitor, per site, per day for everybody. Counted before the work. No store, no paid work.
- Publishing your own page on our domain: refused, only the server's pages, only by the browser that made them.
- Reaching internal addresses, hanging the audit, filling the vote, hostile markup from a visited page.

## Accepted

- `script-src 'unsafe-inline'` on our static pages: nonces would make every page dynamic, and the app never puts HTML into its own page.
- A person with many addresses can still vote more than once.
- The CHF 9 checkout is a demo. Before real money: the server must check the payment before it publishes.

## When a key leaks

1. Create a new key at the provider (Anthropic Console, Gaffa, Upstash), set it in Vercel, deploy, then revoke the old one.
2. A new Gaffa key also invalidates open runs and publish keys: visitors start again.
3. Look at the provider's usage for the time in between.

When the project ends: remove the DNS record of the app first, then the Vercel project, so nobody can take over the name.
