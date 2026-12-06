# Aave V3 Liquidation Bot — Arbitrum One and Base

## How it works

```
1. SEED    → query Aave subgraph for all addresses with active borrows
2. WATCH   → listen to Borrow/Supply/Repay/Withdraw events for new/changed positions  
3. REFRESH → call getUserAccountData() on-chain for highest-risk positions each cycle
4. EVALUATE→ when HF < 1.0, compute best collateral/debt pair to liquidate
5. EXECUTE → flash-borrow debt token → liquidate → Uniswap V3 swap collateral→debt → repay flash loan
6. PROFIT  → liquidation bonus stays in contract; owner withdraws
```

## Why liquidations work

When a borrower's health factor falls below 1.0, the position becomes eligible
for liquidation. Aave lets a liquidator repay eligible debt and seize collateral
at a discount. The reserve and e-mode category determine the bonus.

| Collateral | Bonus  |
|-----------|--------|
| USDC       | 5%     |
| WETH       | 5%     |
| WBTC       | 7.5%   |
| ARB        | 10%    |
| LINK       | 10%    |
| AAVE       | 10%    |

For a $4,250 repayment at a 5% bonus, the $212.50 headline bonus is the
starting point. The protocol share, flashloan premium, swap execution and gas
reduce it. Over a run, subtract gas for reverts, SVR bids and gas where applicable,
and RPC and hosting costs. Compare that result with actual on-chain proceeds.
[Aave V3 liquidation rules](https://aave.com/docs/aave-v3/smart-contracts/pool#liquidationcall)

## Setup

### 1. Run in dry-run mode

```bash
npm install
cp .env.example .env
```

Set these values in `.env` for one chain.
```
CHAIN=arbitrum
RPC_URL=https://arb-mainnet.g.alchemy.com/v2/YOUR_KEY
RPC_WS=wss://arb-mainnet.g.alchemy.com/v2/YOUR_KEY
DRY_RUN=true
```

For a fresh borrower cache, use `BLOCKSCOUT_API_KEY`, `THEGRAPH_API_KEY`, or an
RPC with historical log access. Blockscout's hosted API uses the selected chain
ID and requires an API key. [Blockscout API migration](https://www.blog.blockscout.com/news-july-1-is-pro-api-day/)

```bash
npm run dev
npm run deploy-liquidator -- --compile
npm run simulate-liquidation
```

Dry-run logs public candidates and estimated returns with no wallet key or
deployed contract. With `SVR_ENABLED=true` on Arbitrum it also logs potential SVR
bids. The simulator exercises the contract via read-only RPC calls with state
overrides. It uses a simulated oracle move, so a pass verifies the call path.

Wait for the model coverage in the heartbeat to build, then compare detected
borrowers against actual Aave `LiquidationCall` events. Use the events and
receipts to measure detection latency, missed opportunities and gas paid by
winners before choosing an RPC plan or deciding which pairs to prioritize.
[Aavescan liquidation events](https://aavescan.com/liquidations)

### 2. Enable live execution

Set `PRIVATE_KEY` for the funded owner wallet. Use `npm run deploy-liquidator`
to check the deployment cost for the configured chain and add `-- --yes` to
deploy. Set the resulting `CONTRACT_ADDRESS` and explicitly set `DRY_RUN=false`.
Startup checks the contract owner, Aave pool and router. `PRIORITY_FEE_GWEI`
sets the public transaction tip and `MAX_GAS_GWEI` rejects fee caps above the
configured limit. `MIN_PROFIT_USD` applies to estimated net per opportunity.
[Arbitrum priority ordering](https://blog.arbitrum.io/competing-for-transaction-priority-on-arbitrum/)

## Architecture

```
src/
  index.ts        <- wiring, WS/HTTP providers, background timers
  trigger.ts      <- Chainlink AnswerUpdated -> local HF -> confirm -> fire
  positions.ts    <- watchlist + in-memory model (scaled balances, local HF)
  reserveState.ts <- reserve indices/thresholds/bonuses/e-mode, Aave-exact math
  oracle.ts       <- Aave oracle prices (block-aware cache, estimates vs reads)
  evaluator.ts    <- best collateral/debt pair, profit + swap floor
  uniswap.ts      <- route cache, QuoterV2 batching, startup warm-up
  executor.ts     <- sign once, broadcast to sequencer + RPCs, nonce mgmt
  rpcLimiter.ts   <- eth_call rate limiter with bounded backlog
  modelError.ts   <- measured model-vs-chain error for the fire decision
  sequencerFeed.ts<- optional pre-block Chainlink transmit() detection
  diagnose.ts     <- show current liquidatable positions, no trades
  config.ts       <- addresses, ABIs, env-driven settings
LiquidatorContract.sol <- deploy this
```

## SVR (Chainlink Smart Value Recapture)

Aave prices most Arbitrum reserves off Chainlink **SVR** feeds. Those feeds are not
updated by a public transaction: the oracle network sells the right to be bundled
with the update, through an Atlas auction, and the price update and the winner's
liquidation land as **one transaction**. Until then a position is not liquidatable
on-chain, so a bot that fires on an off-chain or estimated price - however early -
reverts with `HealthFactorNotBelowThreshold`. Being first never wins; the auction does.

What the bot does about it (`SVR_ENABLED=true`):

- **`svrFeed.ts`** subscribes to the auction feed. Each announcement carries the exact new
  price (`hints.medianPrice`) before anyone has bid.
- **`trigger.ts` `svrPreview`** pushes that price through the in-memory model *without*
  touching the shared price cache (it is not on-chain yet) and lists who it would liquidate.
- **`svrBidder.ts`** sizes a bid from the profit (`SVR_BID_FRACTION`), signs an EIP-712
  SolverOperation and submits it. Dry-run by default: it only logs, and writes
  `logs/svr-auctions.jsonl`.
- **`SvrSolver.sol`** (`AaveSvrSolver`) is the contract Atlas calls right after the update:
  flashloan, `liquidationCall`, swap, profit to ETH, pay the bid. It reverts if the profit
  does not cover the bid, so the bid and the debt are funded by the liquidation itself.
- The trigger engine also listens for the log an auction transmit emits (it is not
  `AnswerUpdated`), so positions the winner did not clear can still be raced publicly.

The one standing balance is a **gas bond** with Atlas: winning or failing is charged
against it. Roughly (oracle update gas + hook gas + your op's gas) x the auction gas price
x 1.1, about 0.0002 ETH today. `npm run svr -- status` shows the live figure.

Free checks, none of which touch mainnet funds:

```
npm run svr-selftest               # signing/encoding verified against a real winning bid on-chain
npx tsx src/svrSimulate.ts         # whole solver flow on live Aave/Uniswap state (eth_call overrides)
npm run svr -- listen 60           # watch live auctions
```

Going live, in order, each step explicit and irreversible only by your own command:

```
npm run svr -- deploy --yes        # deploy AaveSvrSolver (prints the cost first)
npm run svr -- bond 0.0003 --yes   # bond ETH with Atlas
# set SVR_SOLVER_ADDRESS, DRY_RUN=false and SVR_DRY_RUN=false
```

Expect competition: the two bids in the auction that prompted this work were within 3%
of each other and near break-even. Winning comes from a better profit estimate and a
cheaper route, not from speed. Tune `SVR_BID_FRACTION` from the dry-run log.

## Running on Base

The same bot serves Aave V3 on Base. A process serves one chain, chosen with `CHAIN`
(`arbitrum` by default, or `base`); everything chain-specific lives in
[src/chains.ts](src/chains.ts). Run both with two processes and two env files:

```
DOTENV_CONFIG_PATH=.env.base CHAIN=base npm start
```

Caches (`*.base.json`), logs (`*.base.log`) and the log-control port (3100) are kept
per chain automatically.

Setup for Base:

1. Set Base `RPC_URL` and `RPC_WS`. For the first seed, configure `BLOCKSCOUT_API_KEY`,
   `THEGRAPH_API_KEY`, or historical log access.
2. Deploy the contract for Base: `CHAIN=base npm run deploy-liquidator` is a dry run that
   prints the cost; add `-- --yes` to broadcast. It passes Base's Aave Pool and Uniswap
   SwapRouter02, and verifies the deployment. Put the address in `CONTRACT_ADDRESS`.
3. Before going live, fund the wallet with ETH for Base transaction fees.
4. Before going live, `CHAIN=base npm run simulate-liquidation` runs the real flow
   (flashloan, liquidationCall, swap, repay) against live Base state with nothing
   deployed or sent, and `CHAIN=base npx tsx src/checkModel.ts <rpc> <borrower>` should
   report `EXACT`.

How Base differs, and what the bot does about it:

| | Arbitrum | Base |
|---|---|---|
| Ordering | first come, first served | by priority tip, so `TIMEBOOST_PRIORITY_GWEI` matters |
| L1 data fee | ArbGasInfo | OP-stack GasPriceOracle (tiny since blobs) |
| Block time | 250 ms | 200 ms |
| Chainlink SVR / sequencer feed | supported | not available, so ignored with a warning |
| Price feeds | Chainlink + CAPO | Chainlink + CAPO (6 aggregators), resolved the same way |

Seeding on Base: the first run looks for borrowers in the Aave subgraph (needs
`THEGRAPH_API_KEY` and a correct `AAVE_SUBGRAPH_ID`), then in the holders of Aave's
variable-debt tokens on Blockscout (API key, no archive RPC; `EXPLORER_MIN_DEBT_USD` sets how
deep it reads), then by scanning logs. The result is cached in `borrowers-cache.base.json`;
an empty list is never saved.

Measured on Base: the in-memory health-factor model matched Aave to 0.0001 bps, and every
liquidation pair that matters (WETH, cbBTC, USDC, cbETH, wstETH, weETH, EURC, GHO, AAVE)
has a Uniswap V3 route within 3% of oracle value at $5k. Base-specific limits: the liquid
staking tokens are thin above roughly $50k and LBTC has no usable pool, so those large or
exotic positions can be skipped; Aerodrome is not routed through.

## Withdrawing profits

Profits accumulate as tokens in the contract. Call periodically:

```
// In executor (or from Arbiscan directly):
await executor.withdraw("0xaf88d065e77c8cC2239327C5EDb3A432268e5831"); // USDC
await executor.withdraw("0x82aF49447D8a07e3bd95BD0d56f35241523fBab1"); // WETH
```

## Honest limitations

- **Still competitive** — other liquidation bots exist. But the window is minutes, not milliseconds, so TypeScript/Node is viable.
- **Subgraph latency** — The Graph may lag 1–2 blocks. We compensate by also watching live events.
- **Flash loan cost** — Aave charges 0.05% premium. On a $5,000 liquidation that's $2.50, well below the 5–10% bonus.
- **Route freshness** — Routes come from a background QuoterV2 cache. The contract enforces a break-even minimum output on-chain, so a stale route reverts instead of losing money.
- **Liquidation sizing** — Aave normally caps the repay amount at 50% of total debt when HF is above 0.95 and the selected collateral and debt each reach $2,000. A partial liquidation generally must leave at least $1,000 on each side unless it clears the debt or collateral. [Aave V3 liquidation rules](https://aave.com/docs/aave-v3/smart-contracts/pool#liquidationcall)
