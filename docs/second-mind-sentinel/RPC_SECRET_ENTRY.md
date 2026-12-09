# SENTINEL devnet RPC key: how to create and enter it safely (Founder, from a phone)

Written by worker SENTINEL2, 2026-12-08 (decision D-07). Evidence tier of the code this page refers to: **LOCAL**
(tests with a scripted provider). Nothing here has been run against a real provider, a real Cloudflare account or a
deployed Worker. Provider and dashboard screens change: this page says **what to look for**, not where to tap.

No computer and no terminal are needed for any step.

## What this is for

SENTINEL's devnet staging Worker (`meku-sentinel-devnet-staging`) asks a Solana **Devnet** RPC gateway two things for
every assessment: "are you really Devnet?" and "would this transaction succeed?". Today it asks without a key, on the
same anonymous allowance that NEURA uses, so one can use up the other's.

A free key that belongs to SENTINEL alone gives it its own allowance. It costs $0 as long as the plan stays free.

## Status: what must happen before the key does anything

1. The code that reads the key is on branch `fable/second-mind-sentinel-rpc-auth-20261208`. It is **not merged and not
   deployed**.
2. Until the implementation engineer deploys it, a secret you enter is stored but unused. That is harmless.
3. Entering the secret early is fine. Entering it never changes code.

## Four rules

1. **A separate key for SENTINEL.** Not the NEURA key. Never one key in two Workers.
2. **The key is typed in exactly one place:** the *secret* field of the SENTINEL staging Worker. Never in a chat, a
   screenshot, a note, an email, a web address, a repository file or a plain "variable".
3. **Stop if anything asks for a card or payment.** A free key does not need one. Close the screen and tell the
   implementation engineer what it asked for.
4. **Do not change `SOLANA_DEVNET_RPC_URL` yourself.** The key is sent to whatever host that address names. If the
   provider shows you a different address for keyed access, tell the engineer the host name; do not edit the variable.

## Step 1: confirm the account is free and cannot bill you

On the provider's site, signed in, find the page that describes your **plan**, **billing** or **usage**. Confirm each
line and write down the numbers (never the key):

- the plan name says **Free** (or an equivalent word) and the price shown is **0**;
- **no payment method** is saved on the account;
- anything named like *auto-upgrade*, *overage*, *pay as you go*, *usage-based billing* or *automatic top-up* is
  **off**, or the page states that the free plan stops answering at the limit instead of charging;
- the two limits: **requests per second** and the **monthly allowance** (requests or credits).

If you cannot find a clear statement that the free plan cannot charge you, stop here and report that. Do not continue
on an assumption.

Figures noted for this provider in the NEURA engineering record on 2026-12-08 (3 requests per second and 1,000,000
credits per month with a free key) were read from documentation that day. They are **not verified for your account**.
Use what your own account page shows.

## Step 2: create the SENTINEL key

In the provider's key section, create **one new key** and name it so it cannot be confused with NEURA's, for example
`sentinel-devnet-staging`. If the provider lets you restrict a key, choose **Solana** and **Devnet** only.

Look at the provider's own example request for this key and note **how the key is sent**:

| What the example shows | What to do |
|---|---|
| A header named `x-api-key` | Nothing extra. This is SENTINEL's default. |
| A header with another name | Note the header name exactly. You will enter it in Step 4. |
| The key inside the web address, or after the word `Bearer` | **Stop.** This is not supported. Tell the engineer. |

## Step 3: store the key as an encrypted secret

In the Cloudflare dashboard open the Worker named **`meku-sentinel-devnet-staging`**. Check the name twice: the
production Worker is called `meku-sentinel` and must not be touched.

Find its settings area for **variables and secrets**. Add a new entry and make sure its **type is "Secret"** (the kind
whose value is hidden after saving), not "Text", "Plaintext" or "JSON".

| Field | Value |
|---|---|
| Name | `SOLANA_DEVNET_RPC_API_KEY` |
| Type | Secret (encrypted) |
| Value | the SENTINEL key, nothing before or after it |

Save. Afterwards the dashboard must show the name with the value **hidden**.

If you can still read the value after saving, it was stored as plain text. Then: delete the entry, **revoke that key
at the provider** (treat it as exposed), create a new key, and repeat this step.

## Step 4: only if the header name is not `x-api-key`

Add a second entry on the same Worker. This one is **not** secret.

| Field | Value |
|---|---|
| Name | `SOLANA_DEVNET_RPC_API_KEY_HEADER` |
| Type | Text |
| Value | the header name exactly as the provider shows it |

Tell the engineer you added it: a plain variable entered in the dashboard can be overwritten by the next deploy unless
it is also written into the Worker's configuration file.

## Step 5: check it works, without revealing anything

Only after the engineer confirms the new code is deployed:

1. Ask the engineer to run one devnet assessment (or run the usual NEURA devnet check that calls SENTINEL).
2. On the provider's usage page, the **SENTINEL** key's request counter should rise by a small number (two requests
   per assessment). The NEURA key's counter should not move because of it.
3. In the Cloudflare dashboard, the secret entry is still listed with its value hidden.

If an assessment is refused because of the RPC, the Worker's answer carries a line named `x-sentinel-rpc-failure`.
The engineer can read it to you. It contains only a status number, the gateway's host name and the method. What the
parts mean:

| In the line | Meaning | What to do |
|---|---|---|
| `key=none` | The key was not attached | The secret is missing, not deployed yet, or malformed (a space or line break inside it, or shorter than 8 characters). Re-enter it. |
| `status=401` or `status=403` | The provider refused the key | Wrong key, wrong header name, or the key is not allowed for Solana Devnet. |
| `status=402` | The provider asks for payment | **Do not pay.** Report it. |
| `status=429` | Rate limit reached | Report the number of requests per second your plan allows. |
| `status=none` | No answer (timeout or network) | Usually temporary. Report it if it repeats. |

Never paste the key to prove it is set. The hidden entry in the dashboard is the proof.

## Step 6: keep it free

Once a month, or whenever the provider emails you about usage, open the plan page again and re-check the four lines
of Step 1. In particular look for any new setting that would upgrade the plan or charge for extra requests, and keep
it off.

How much SENTINEL can ask the provider, by design:

- at most 2 requests per assessment, and at most 2 more if the provider answers "too many requests" (one repeat each);
- anonymous visitors together: at most 120 assessments per hour (setting `SENTINEL_DEVNET_TX_GUEST_PER_HOUR`);
- each partner API key (the kind NEURA sends): its own hourly cap, set when the key was created.

If your plan's monthly allowance is small, tell the engineer the number so the hourly ceiling can be lowered. Setting
the ceiling to `0` turns anonymous assessments off; partner keys keep working.

## If a key is ever exposed

1. Revoke it at the provider first.
2. Create a new one.
3. Replace the secret value in the Worker.

A key that appeared in a chat, a screenshot or a plain variable counts as exposed.

## If the RPC provider is ever changed

Remove the `SOLANA_DEVNET_RPC_API_KEY` secret **before** the address is changed. Otherwise the old provider's key
would be sent to the new provider's host.

## What the code guarantees (LOCAL tests) and what is not verified

Tested with a scripted provider (`RPC-AUTH-01` to `RPC-AUTH-12`, `RPC-ROUTE-01` to `RPC-ROUTE-05`):

- the key is sent as one header, only over https, only to the exact host named in `SOLANA_DEVNET_RPC_URL`; not to a
  look-alike host, not to another port, not on a redirect;
- a malformed key attaches nothing;
- the key does not appear in any answer of the Worker, in a signed receipt, in an error or in a log line, even when
  the provider repeats it in its own error text;
- "too many requests" with a short or missing wait is repeated once, identically; payment-required, forbidden, server
  errors and timeouts are never repeated;
- every RPC failure still ends in a signed refusal (DENY), never in an approval.

Not verified: the real provider's header name and limits for your account, the Cloudflare dashboard wording, whether
this project's deploy keeps a secret entered in the dashboard (check that the entry is still listed after the next
deploy), and any behaviour on a deployed Worker.
