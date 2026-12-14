# dsh-model-status-badge

Adds two small badges after every model name in the composer's model selector: **connectivity** and **vision capability**.

| Badge | Meaning |
|---|---|
| 🟢 connected | A minimal chat round-trip completed (hover for first/total latency) |
| 🟡 unstable | Transient failure survived retries; may recover shortly |
| 🔴 failed | Configuration-level failure (`AUTH`, `NO_ADAPTER`, …) |
| ⚪ checking | Only while that one row is actively being probed |
| 👁 vision | The model catalog explicitly lists `image` in `inputModalities` |

**Tap the badge** (phone-friendly) to force an immediate re-check of that row, even inside the 5-minute cache. The tap never bubbles to the row button, so it cannot select the model by accident; Enter and Space work too.

Rows with no verdict show **no badge at all** — opening the menu does not paint a grey "checking" pill on forty rows at once.

## Install

Requires DSH ≥ 0.2.1. Since v2.0 the probe is built in — no external plugin dependency.

```sh
# GitHub (primary)
dsh plugin --profile <profile> add github:chineseliwei/dsh-model-status-badge
# or Gitee mirror
dsh plugin --profile <profile> add https://gitee.com/chineseliwei/dsh
```

## How it works

- Connectivity verdicts come from this plugin's own Host route `POST /model-status-badge/api/test`, which streams a real `ping` (capped at 16 output tokens) through `llm.stream`. No other plugin is required.
- Vision data comes from this plugin's own Host route `GET /model-status-badge/api/models?provider=<id>`, which reads `llm.listModels(...).inputModalities` locally and never leaves the machine.
- Verdicts cache for 5 minutes; probes run three at a time with an explicit budget (10s × 2 attempts, 30s client ceiling).
- Rows rendered by `dsh-amd-model-load` are forwarded untouched — the AMD load chip keeps its exact appearance and behaviour.
- Registers no `ctx` service, persists nothing, and never touches credentials.

中文完整文档见 [README.md](README.md)。

## License

[MIT](LICENSE)
