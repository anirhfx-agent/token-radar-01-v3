[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/anirhfx-agent/token-radar-01-v3/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/anirhfx-agent/token-radar-01-v3/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

# Token Radar — which pre-token protocol is worth farming next?

A radar for token launches that do not exist yet. It reads a sealed snapshot
of the protocol universe, finds the protocols that record no token and are not
a wrapped, bridged or exchange product of a token that already trades, ranks
them by what a launch would be worth if their record stayed as it is, and
gives every row a concrete farm plan.

Built for the make.fun **token-radar-01** bounty — *Build the best token
launch radar* ($1,325, 10 paid places).

## The model

Implied launch value is learned from the snapshot itself; no protocol name is
ever special-cased:

```
implied = TVL × category multiple × category token odds
        × scale × momentum × maturity × breadth
```

- **Category multiple** — the geometric mean market-cap/TVL of the category's
  live-token peers (ratios clamped), shrunk toward the global geometric mean
  by peer count, so a category with two peers cannot shout.
- **Category token odds** — categories where protocols in the snapshot
  commonly do launch tokens score higher than categories where they rarely do.
- **Scale** — mildly sub-linear: a $5B protocol rarely launches at the same
  multiple as a $50M one.
- **Momentum** — a tanh of the 7-day TVL change, so one wild week cannot
  dominate the ranking.
- **Maturity** — saturates with age since listing; **breadth** credits
  multi-chain reach with diminishing returns.

Every row also carries a 0–100 signal score and a FARM / WATCH / SKIP
verdict, a one-line thesis naming the drivers, and a 5-step farm plan with
amounts, costs and times. The board covers all 40 watchlist protocols plus
the strongest eligible pre-token protocols below them. Exchanges, bridges,
liquid-staking wrappers and versioned deployments are set aside and shown
apart, with the reason.

## Run it

```sh
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input /path/to/snapshot.json
```

Without `--input` it reads the sealed snapshot at `/input/snapshot.json`.
Output lands in `MAKEFUN_OUTPUT_DIR` (default `out/`):

- `board.json` — the ranked board (rows with rank, slug, name, implied value
  in whole dollars, signal, verdict, thesis, model factors, farm steps)
- `dashboard/` — `index.html`, `app.css`, `app.js`, `data.js`: a searchable,
  filterable board whose detail view recomputes each implied value from the
  row's own figures and agrees with `board.json` to the dollar
- `screenshots/` — three captures of the dashboard
- `dossier.json` — written by the kit's `buildDossier` from `dashboard/` and
  `screenshots/`

Node 22 standard library only, no build step, no installs. The program is
deterministic: the same snapshot bytes always write the same output bytes.
