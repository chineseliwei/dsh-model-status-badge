# dsh-model-status-badge — Model status badges

Adds two small badges after every model name in the composer's model selector: **connectivity** and **vision capability**.

**Connectivity**

| Badge | Meaning |
|---|---|
| 🟢 connected | A minimal chat round-trip completed (hover for first/total latency) |
| 🟡 unstable | Transient failure survived retries; may recover shortly |
| 🔴 failed | Configuration-level failure (`AUTH`, `NO_ADAPTER`, …) |
| ⚪ checking | **Only while that one row is actively being probed** |

**Tap the badge** (phone-friendly) to force an immediate re-check of that row, even inside the 5-minute cache. The tap never bubbles to the row button, so it cannot select the model by accident; Enter and Space work too.

Rows with no verdict yet show **no badge at all** — opening the menu does not paint a grey "checking" pill on forty rows at once. A transport failure (offline, plugin missing) stays silent too, because it says nothing about the model.

**Vision**

| Badge | Meaning |
|---|---|
| 👁 vision | The model catalog explicitly lists `image` in `inputModalities` |

No `image`, or no modality data at all, means **no badge** — silence is "unknown", never "unsupported".

See [README.zh.md](README.zh.md) for the authoritative Chinese explanation, including source-verified rationale and constraints.

## At a glance

- This is a **UI extension**, not a new capability seam. It contributes to the `conversation.input.model.label` inline slot and only draws badges for `placement === 'option'` (the dropdown rows).
- Connectivity verdicts come from `dsh-model-connection-test`'s Host route `POST /model-connection-test/api/test`. Vision data comes from this plugin's own Host route `GET /model-status-badge/api/models?provider=<id>`, which reads `llm.listModels(...).inputModalities` locally and never leaves the machine.
- The plugin declares its own probe budget (`timeoutMs: 10000`, `retries: 1`) with a 30s client ceiling. Without that the sibling route defaults to 60s per attempt across three attempts (~182s), so the client would give up first and no verdict could ever be stored.
- Rows rendered by `dsh-amd-model-load` are forwarded to it untouched — its load chip keeps its exact appearance and behaviour.
- Registers no `ctx` service, persists nothing, and never touches credentials.
- Requires DSH ≥ 0.2.1 and `dsh-model-connection-test` installed first.

```sh
dsh plugin --profile <profile> add <this repo or local dir>
```

No restart needed in most cases; refresh the page if the client bundle does not appear.

## Cost

Probes are real model calls: `ping` capped at 16 output tokens, at most once per model per 5 minutes, three at a time. Vision lookups are local catalog reads cached for 10 minutes.

## Files

```
index.js           Host half: /model-status-badge/api/models (catalog modalities)
client.js          Client half: slot component + probe/modality caches
cordis.patch.yml   Bundle patch (one insert line)
locale/zh.json     Chinese strings + marketplace metadata
locale/en.json     English strings
docs/preview.svg   Detail-page image
docs/DETAIL*.md    Detail-page copy
```
