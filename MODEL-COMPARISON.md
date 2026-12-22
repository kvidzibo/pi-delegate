# Model intelligence and cost comparison

**Last updated:** 2026-12-22 (UTC). All 11 models verified against [Artificial Analysis Intelligence Index v5.1](https://artificialanalysis.ai/evaluations/artificial-analysis-intelligence-index).

A reference snapshot for choosing delegate models, not measured Pi-delegate performance or an automatic role configuration. Model availability and supported reasoning levels depend on your provider; select them in `/pi-delegate roles`.

Each cell: **score / USD per benchmark task**, rounded to the nearest point and $0.001. Costs are weighted averages, not prices per chat request. — = no result listed.

| Thinking | Terra 6.1 | Sol 6.2 | Luna 6 | Astra 6.3 | Gemini 4 Neon | Grok 4.7 | Muse Ember 1.1 | Haiku 5.5 | Sonnet 5.6 | Opus 5.6 | Fable 5.2 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| None | 28 / $0.269 | — | 9 / $0.160 | — | — | — | — | — | — | — | — |
| Low | 25 / $0.078 | 36 / $0.220 | 9 / $0.005 | 39 / $0.408 | 39 / $1.016 | 28 / $4.276 | — | 17 / $0.184 | 46 / $0.556 | 59 / $1.443 | 51 / $3.740 |
| Medium | 34 / $0.204 | 48 / $0.474 | 16 / $0.052 | 54 / $1.205 | 51 / $2.179 | — | — | 22 / $0.463 | 49 / $0.741 | 59 / $1.622 | 54 / $4.612 |
| High | 38 / $0.312 | 51 / $0.648 | 19 / $0.106 | 58 / $2.392 | 57 / $4.389 | 33 / $11.312 | 34 / $0.063 | 26 / $0.836 | 54 / $1.425 | 61 / $2.198 | 58 / $11.003 |
| Xhigh | 41 / $0.459 | 52 / $0.733 | 21 / $0.160 | 59 / $3.367 | 59 / $7.521 | 34 / $14.886 | 35 / $0.073 | 31 / $1.329 | 57 / $2.829 | 62 / $3.477 | 59 / $18.260 |
| Max | 47 / $1.082 | 54 / $1.142 | 24 / $0.270 | 61 / $8.065 | — | — | 37 / $0.088 | 34 / $2.281 | 59 / $7.886 | 65 / $11.558 | 62 / $32.630 |
| Persistent | — | — | — | — | — | — | — | — | — | — | — |

Effort labels aren’t equivalent across providers. None means non-reasoning. Artificial Analysis lists Persistent only for Astra 6.3, but reports no v5.1 score or task cost for it. It labels Sonnet, Opus, and Fable results “Default Fallback” and Haiku results by effort alone.

Haiku 5.5 has [5× higher token rates for prompts over 100k tokens](https://artificialanalysis.ai/articles/claude-haiku-5-5).

## Updating this snapshot

Recheck every listed model and thinking level against the source pages below, using the same Intelligence Index version throughout. Record the verification date and index version, round scores to integers and USD costs to three decimal places, and keep missing results as — (not zero). Use the weighted **cost per Intelligence Index task**, not the blended token price. Preserve the evaluated model versions and Claude configuration labels; mark any rows not reverified rather than implying a full refresh. This is a manual snapshot; scores, pricing and available models can change.

## Sources

[Terra 6.1](https://artificialanalysis.ai/models/gpt-6-1-terra) · [Sol 6.2](https://artificialanalysis.ai/models/gpt-6-2-sol) · [Luna 6](https://artificialanalysis.ai/models/gpt-6-luna) · [Astra 6.3](https://artificialanalysis.ai/models/gpt-6-3-astra) · [Gemini 4 Neon](https://artificialanalysis.ai/models/gemini-4-neon) · [Grok 4.7](https://artificialanalysis.ai/models/grok-4-7) · [Muse Ember 1.1](https://artificialanalysis.ai/models/muse-ember-1-1) · [Haiku 5.5](https://artificialanalysis.ai/models/claude-haiku-5-5) · [Sonnet 5.6](https://artificialanalysis.ai/models/claude-sonnet-5-6) · [Opus 5.6](https://artificialanalysis.ai/models/claude-opus-5-6) · [Fable 5.2](https://artificialanalysis.ai/models/claude-fable-5-2)
