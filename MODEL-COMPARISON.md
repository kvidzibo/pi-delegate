# Model intelligence and cost comparison

**Last updated:** 2026-12-13 (UTC). All 11 models verified against [Artificial Analysis Intelligence Index v5.0.2](https://artificialanalysis.ai/evaluations/artificial-analysis-intelligence-index).

A reference snapshot for choosing delegate models, not measured Pi-delegate performance or an automatic role configuration. Model availability and supported reasoning levels depend on your provider; select them in `/pi-delegate roles`.

Each cell: **score / USD per benchmark task**, rounded to the nearest point and $0.001. Costs are weighted averages, not prices per chat request. — = no result listed.

| Thinking | Terra 6.1 | Sol 6.2 | Luna 6 | Astra 6.3 | Gemini 4 Neon | Grok 4.7 | Haiku 5.5 | Sonnet 5.5 | Opus 5.5 | Fable 5.2 | Kimi K3.1 Pro |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| None | 30 / $0.226 | — | 9 / $0.098 | — | — | — | — | — | — | — | — |
| Low | 29 / $0.071 | 41 / $0.184 | 10 / $0.006 | 43 / $0.385 | 44 / $0.882 | 31 / $3.719 | 19 / $0.125 | 26 / $0.511 | 35 / $0.976 | 54 / $3.097 | — |
| Medium | 38 / $0.169 | 52 / $0.406 | 18 / $0.046 | 57 / $1.014 | 55 / $1.905 | — | 25 / $0.344 | 31 / $0.781 | 48 / $2.451 | 56 / $3.803 | — |
| High | 43 / $0.259 | 55 / $0.564 | 21 / $0.084 | 61 / $1.951 | 60 / $3.743 | 35 / $9.391 | 30 / $0.661 | 41 / $1.636 | 52 / $3.465 | 62 / $9.078 | — |
| Xhigh | 45 / $0.401 | 56 / $0.648 | 23 / $0.135 | 62 / $2.737 | 62 / $6.445 | 35 / $12.425 | 35 / $1.092 | 50 / $4.092 | 58 / $6.047 | 62 / $14.829 | — |
| Max | 51 / $0.961 | 57 / $1.014 | 28 / $0.204 | 64 / $6.131 | — | — | 37 / $1.865 | 55 / $10.021 | 59 / $10.036 | 65 / $26.539 | 47 / $3.681 |
| Persistent | — | — | — | 63 / $18.534 | — | — | — | — | — | — | — |

Effort labels aren’t equivalent across providers. None means non-reasoning. Artificial Analysis lists Persistent only for Astra 6.3 and reports Kimi K3.1 Pro at Max. It labels Sonnet, Opus, and Fable results “Default Fallback” and Haiku results by effort alone.

Haiku 5.5 has [5× higher token rates for prompts over 100k tokens](https://artificialanalysis.ai/articles/claude-haiku-5-5).

## Updating this snapshot

Recheck every listed model and thinking level against the source pages below, using the same Intelligence Index version throughout. Record the verification date and index version, round scores to integers and USD costs to three decimal places, and keep missing results as — (not zero). Use the weighted **cost per Intelligence Index task**, not the blended token price. Preserve the evaluated model versions and Claude configuration labels; mark any rows not reverified rather than implying a full refresh. This is a manual snapshot; scores, pricing and available models can change.

## Sources

[Terra 6.1](https://artificialanalysis.ai/models/gpt-6-1-terra) · [Sol 6.2](https://artificialanalysis.ai/models/gpt-6-2-sol) · [Luna 6](https://artificialanalysis.ai/models/gpt-6-luna) · [Astra 6.3](https://artificialanalysis.ai/models/gpt-6-3-astra) · [Gemini 4 Neon](https://artificialanalysis.ai/models/gemini-4-neon) · [Grok 4.7](https://artificialanalysis.ai/models/grok-4-7) · [Haiku 5.5](https://artificialanalysis.ai/models/claude-haiku-5-5) · [Sonnet 5.5](https://artificialanalysis.ai/models/claude-sonnet-5-5) · [Opus 5.5](https://artificialanalysis.ai/models/claude-opus-5-5) · [Fable 5.2](https://artificialanalysis.ai/models/claude-fable-5-2) · [Kimi K3.1 Pro](https://artificialanalysis.ai/models/kimi-k3-1-pro)
