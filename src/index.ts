import "dotenv/config";
import { ethers } from "ethers";
import { logger } from "./logger";
import { CONFIG, AAVE_POOL, AAVE_POOL_ABI, LIQUIDATOR_ABI, PROFILE, UNISWAP_ROUTER } from "./config";
import { publicTxFees } from "./fees";
import { PositionTracker } from "./positions";
import { AaveOracle } from "./oracle";
import { Evaluator } from "./evaluator";
import { Executor } from "./executor";
import { TriggerEngine } from "./trigger";
import { SvrBidder } from "./svrBidder";
import { metrics, startMetricsReporter } from "./metrics";
import { attachCallLimiter, type CallLimiterHandle } from "./rpcLimiter";
import { ReserveRegistry, TOPIC_RESERVE_DATA_UPDATED } from "./reserveState";
import { warmRouteCache } from "./uniswap";

// ─── Constants ──────────────────────────────────────────────────────────────
const HF_ONE = 10n ** 18n;

// ─── Graceful shutdown ──────────────────────────────────────────────────────
let shuttingDown = false;
process.on("SIGINT",  () => { shuttingDown = true; logger.info("Shutting down…"); process.exit(0); });
process.on("SIGTERM", () => { shuttingDown = true; process.exit(0); });
// An uncaught exception leaves nonce, reconnect and cache state in an unknown
// condition; carrying on would trade with it. Log, flush, exit non-zero and let
// the supervisor (pm2/systemd/docker restart policy) bring up a clean process.
process.on("uncaughtException", e => {
  logger.error(`Uncaught exception — exiting for a clean restart: ${e.message}`, e);
  setTimeout(() => process.exit(1), 500);
});
process.on("unhandledRejection", r => logger.error(`Rejection: ${r}`));

async function main(): Promise<void> {
  const priorityWei = Math.round(CONFIG.priorityFeeGwei * 1e9);
  const maxFeeWei = Math.round(CONFIG.maxGasGwei * 1e9);
  if (!Number.isSafeInteger(priorityWei) || priorityWei < 0 ||
      !Number.isSafeInteger(maxFeeWei) || maxFeeWei <= priorityWei) {
    throw new Error("Require 0 <= PRIORITY_FEE_GWEI < MAX_GAS_GWEI");
  }
  if (!CONFIG.dryRun && (!CONFIG.privateKey || !ethers.isAddress(CONFIG.contractAddress))) {
    throw new Error("DRY_RUN=false requires PRIVATE_KEY and a valid CONTRACT_ADDRESS");
  }

  logger.info("═══════════════════════════════════════════════════════════");
  logger.info(` Aave V3 Liquidation Bot — ${PROFILE.name} `);
  logger.info("═══════════════════════════════════════════════════════════");
  logger.info(CONFIG.dryRun ? "Execution  : DRY RUN (estimates only)" : `Contract   : ${CONFIG.contractAddress}`);
  logger.info(`Min profit : $${CONFIG.minProfitUsd}`);
  logger.info(CONFIG.sweepEnabled
    ? `Batch size : ${CONFIG.positionsPerCycle} positions/cycle`
    : `Mode       : TRIGGER-ONLY (polling sweep disabled)`);
  logger.info("═══════════════════════════════════════════════════════════");
  if (!CONFIG.sweepEnabled) {
    logger.warn(
      "Polling sweep disabled — detection is entirely event-driven. Dormant " +
      "re-parking, breakdown prewarm and dust eviction are off with it; the " +
      "model is verified instead by MODEL_AUDIT_POSITIONS " +
      `(${CONFIG.modelAuditPositions} every ${CONFIG.modelAuditIntervalMs}ms).`
    );
    if (CONFIG.modelAuditPositions <= 0) {
      logger.error(
        "MODEL_AUDIT_POSITIONS=0 with the sweep off: NOTHING will read an " +
        "authoritative health factor, so model drift cannot be detected. " +
        "Strongly consider setting it above zero."
      );
    }
  }

  // ── Shared state ──────────────────────────────────────────────────────────
  let lastSeenBlock      = 0n;
  let latestPendingBlock = 0n;
  let refreshing         = false;
  let cycleSeq           = 0;   // incremented on every runCycle; only owner can release lock
  let pruning            = false;  // true while startup pruneStale() runs
  let ready              = false;
  let reconnecting       = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let providerGeneration = 0;   // incremented on every reconnect; stale cycles self-abort

  let cycles = 0, liquidatable = 0;
  let lastCycleBlockMs = Date.now();  // Opt #25: watchdog timestamp
  let lastCycleStartMs = 0;           // throttle reference — see requestCycle
  let cycleTimer: ReturnType<typeof setTimeout> | null = null;

  // PERF: lastEvaluatedHF is pruned every 500 cycles to prevent unbounded growth.
  // Positions that haven't been seen in 500 cycles are no longer in the danger tier
  // so their cached HF is stale anyway.
  const lastEvaluatedHF          = new Map<string, { hf: bigint; block: bigint; cooldown: bigint }>();
  const EVAL_HF_CHANGE_THRESHOLD = 5n * 10n ** 15n; // 0.005 HF — re-evaluate regardless of cooldown
  const EVAL_MAP_PRUNE_INTERVAL  = 500;              // cycles between map prune passes
  // Cooldown applied after a candidate evaluates as unprofitable. It used to be
  // no cooldown at all: the entry was DELETED on `!opp`, which is what the
  // rate-limit check reads, so an unprofitable position was re-fetched and
  // re-evaluated on every single cycle for as long as it stayed below HF 1.0 —
  // a full breakdown fetch plus evaluation, forever, for an answer that had
  // already been computed. Positions like that are exactly the ones that sit
  // underwater for days.
  //
  // The cooldown is safe because it is not the only gate: a health factor that
  // moves by more than EVAL_HF_CHANGE_THRESHOLD re-evaluates immediately
  // regardless, so the case that actually matters — a price move making it
  // profitable — is not delayed.
  // Cooldowns are defined in time and converted with the chain's block time:
  // ~0.5s (2 blocks on Arbitrum, 1 on Base) and ~7.5s (30 blocks on Arbitrum).
  const EVAL_COOLDOWN_DEFAULT      = BigInt(Math.max(1, Math.round(500 / PROFILE.blockTimeMs)));   // blocks — plain rate limit
  const EVAL_COOLDOWN_UNPROFITABLE = BigInt(Math.max(2, Math.round(7_500 / PROFILE.blockTimeMs))); // blocks

  // Opt #26: Background price pre-fetch cache, populated by the interval set up
  // during startup. Declared here rather than beside that interval because
  // runCycle() reads it — a `let` declared after the reader is a temporal-dead-zone
  // hazard that only stays benign as long as nothing calls runCycle early.
  let bgPriceCache: { prices: Map<string, bigint>; droppedAssets: Set<string>; ts: number } | null = null;

  // PERF: feeData cached for 3 seconds — gas price on Arbitrum barely moves
  // block-to-block, no need to fetch it fresh every cycle.
  let cachedFeeData:   ethers.FeeData | null = null;
  let cachedFeeDataTs = 0;
  const FEE_CACHE_MS = 3_000;
  const FEE_MAX_AGE_MS = 15_000;

  // Hot-path HTTP endpoint (own rate limiter). Assigned at startup; fee reads
  // prefer it over the WebSocket, which is torn down on every reconnect.
  let hotProviderRef: ethers.JsonRpcProvider | null = null;

  function getPublicFees() {
    if (!cachedFeeData || Date.now() - cachedFeeDataTs >= FEE_MAX_AGE_MS) return null;
    return publicTxFees(cachedFeeData, BigInt(priorityWei), BigInt(maxFeeWei));
  }

  async function refreshFeeData(force = false): Promise<void> {
    if (!force && cachedFeeData && Date.now() - cachedFeeDataTs < FEE_CACHE_MS) return;
    try {
      cachedFeeData   = await (hotProviderRef ?? provider).getFeeData();
      cachedFeeDataTs = Date.now();
    } catch (e: any) {
      logger.debug(`Fee data refresh failed: ${e?.shortMessage ?? e?.message ?? e}`);
    }
  }

  // Backpressure handle for the shared read provider's rate limiter. Assigned
  // during startup, read by the cycle loop and the heartbeat.
  let callLimiter: CallLimiterHandle | null = null;

  // ── Services (initialised once, survive reconnects) ───────────────────────
  let tracker:   PositionTracker;
  let reserveRegistry: ReserveRegistry;
  let oracle:    AaveOracle;
  let evaluator: Evaluator;
  let executor:  Executor;
  let trigger:   TriggerEngine;
  let svr:       SvrBidder | null = null;

  // Stage-timing reporter — logs p50/p95/max per stage every 3 minutes.
  startMetricsReporter();

  // ── Provider slot — getProvider() always returns the live one ─────────────
  let provider: ethers.WebSocketProvider;
  const getProvider = (): ethers.WebSocketProvider => provider;

  // Opt #25: Watchdog timer — warns if no cycle has been processed for > 60 seconds.
  // This catches scenarios where the bot appears healthy (WS connected) but
  // the cycle loop is stuck (e.g. unhandled promise rejection, RPC hang).
  setInterval(() => {
    // The block loop is deliberately paused for the duration of the startup
    // prune, so warning about it there is pure noise.
    // lastCycleBlockMs is only written by runCycle, so with the sweep disabled it
    // never advances and this would warn every 30s for the life of the process.
    // There is no cycle loop to be stuck in trigger-only mode.
    if (!CONFIG.sweepEnabled) return;
    if (ready && !shuttingDown && !pruning && Date.now() - lastCycleBlockMs > 60_000) {
      const silentSec = ((Date.now() - lastCycleBlockMs) / 1000).toFixed(0);
      logger.warn(`\u26A0\uFE0F  Watchdog: no cycle processed for ${silentSec}s — check for stuck operations`);
    }
  }, 30_000);

  // Stats heartbeat
  const startMs = Date.now();
  setInterval(() => {
    const upMin = ((Date.now() - startMs) / 60_000).toFixed(1);
    const dangerInfo = tracker?.getDangerTierSummary();
    const cov = tracker?.modelCoverage();
    const dangerStr  = dangerInfo && dangerInfo.count > 0
      ? ` danger=${dangerInfo.count}[${dangerInfo.top3.map(p => `${p.addr}:${p.hf.toFixed(3)}`).join(" ")}]`
      : ` danger=${dangerInfo?.count ?? 0}`;
    // RPC backpressure belongs in the heartbeat: a growing shed count is the
    // single clearest signal that the bot is asking for more call budget than
    // it has, which is what silently wrecked detection before.
    const rpcStr = callLimiter
      ? ` rpc=q${Math.round(callLimiter.queueDelayMs())}ms/shed${callLimiter.shedCount()}`
      : "";
    // Skip-bound hit rate. Without this the bound's effect is unobservable at
    // info level, so a slow trig.dispatch cannot be told apart from a bound that
    // never engages.
    const bs = tracker?.boundStats();
    const boundStr = bs && bs.evaluated + bs.skipped > 0
      ? ` bound=${bs.pct.toFixed(1)}%(${bs.skipped}/${bs.skipped + bs.evaluated})`
      : "";
    // What the trigger has actually seen. `liquidatable` above is the polling
    // cycle's counter and reads zero forever in trigger-only mode, so on its own
    // it cannot distinguish a working engine from a dead one.
    const ts = trigger?.triggerStats();
    const trigStr = ts
      ? ` trig=cand${ts.candidates}/rej${ts.rejected}/fired${ts.fired}`
      : "";
    logger.info(
      `📊 uptime=${upMin}m | cycles=${cycles} | liquidatable=${liquidatable} | ` +
      `landed=${executor?.results.confirmed ?? 0} reverted=${executor?.results.reverted ?? 0} ` +
      `timeout=${executor?.results.timedOut ?? 0} | grossProfit=$${(executor?.results.realizedProfitUsd ?? 0).toFixed(2)} ` +
      (CONFIG.dryRun ? `paper=${executor?.results.paperCandidates ?? 0} ` : "") +
      `gas=${(executor?.results.gasSpentEth ?? 0).toFixed(5)}${PROFILE.nativeSymbol} | ` +
      `watching=${tracker?.size ?? 0} dormant=${tracker?.dormantSize ?? 0}` +
      (cov ? ` model=${cov.modelled}/${cov.total}` : "") +
      dangerStr + rpcStr + boundStr + trigStr +
      (CONFIG.sweepEnabled ? "" : " | trigger-only")
    );
    // Two distinct measurements, deliberately reported separately.
    // model-err is the trigger's own price-path error and is what the
    // fire/confirm decision reads. arith-err is the sweep's arithmetic check
    // against fresh prices; it should sit near zero and drifting off zero means
    // the model has diverged from GenericLogic, not that the trigger is risky.
    if (trigger) {
      trigger.modelError.logSummary();
      const a = trigger.arithmeticError;
      if (a.count > 0) logger.info(`📐 arith-${a.summary().replace(/^model-err /, "")}`);
    }
    if (svr) logger.info(`🎯 ${svr.summary()}`);
  }, 300_000);

  // ════════════════════════════════════════════════════════════════════════════
  // WS PROVIDER
  // ════════════════════════════════════════════════════════════════════════════

  function createProvider(): ethers.WebSocketProvider {
    const wsUrl = CONFIG.RPC_WS;
    // Provider keys usually sit in the URL path, so log the host only.
    let wsHost = "(unparseable url)";
    try { wsHost = new URL(wsUrl).host; } catch { /* keep placeholder */ }
    logger.info(`WS connecting: ${wsHost}`);

    const p = new ethers.WebSocketProvider(wsUrl, undefined, { staticNetwork: true });

    let lastBlockMs  = Date.now();
    let healthTimerId:     ReturnType<typeof setInterval>  | null = null;
    let proactiveTimerId:  ReturnType<typeof setTimeout>   | null = null;

    const HEALTH_TIMEOUT_MS   = 45_000;
    // PERF: Proactive reconnect at 55 minutes — Tenderly drops connections at ~90 min.
    // Reconnecting proactively keeps the gap-fill window tiny (<1 block) vs the
    // 5-second blind spot from a surprise 1006 close.
    const PROACTIVE_RECONNECT_MS = 55 * 60_000;

    // Both timers below belong to THIS provider and must do nothing once it has
    // been replaced. Two proactive reconnects fired five seconds apart in
    // production — a self-perpetuating pair of providers, each spawning a
    // replacement every 55 minutes and each triggering a full gap recovery
    // (679 model refreshes) for nothing. The origin is any path that drops a
    // provider without running its clearTimers(); rather than hunt every such
    // path, an orphaned timer now cancels itself the first time it fires, which
    // closes the whole class.
    const isCurrent = () => provider === p;

    healthTimerId = setInterval(() => {
      if (shuttingDown) { clearTimers(); return; }
      if (!isCurrent()) { clearTimers(); return; }   // orphan — self-cancel
      const silentMs = Date.now() - lastBlockMs;
      if (silentMs > HEALTH_TIMEOUT_MS) {
        logger.warn(`No block for ${(silentMs/1000).toFixed(0)}s — reconnecting`);
        clearTimers();
        scheduleReconnect(0);
      }
    }, 15_000);

    proactiveTimerId = setTimeout(() => {
      if (shuttingDown || reconnecting) return;
      if (!isCurrent()) { clearTimers(); return; }   // orphan — self-cancel
      logger.info("Proactive WS reconnect (55 min) — pre-empting server timeout");
      clearTimers();
      scheduleReconnect(0);
    }, PROACTIVE_RECONNECT_MS);

    function clearTimers() {
      if (healthTimerId    !== null) { clearInterval(healthTimerId);    healthTimerId    = null; }
      if (proactiveTimerId !== null) { clearTimeout(proactiveTimerId);  proactiveTimerId = null; }
    }

    function scheduleReconnect(delayMs = 5_000): void {
      if (reconnecting || shuttingDown) return;
      reconnecting = true;
      refreshing = false;   // abort any in-progress cycle — provider is going away
      cycleSeq++;            // invalidate any in-flight cycle's lock ownership
      providerGeneration++;  // invalidate all in-flight cycles from the old provider
      clearTimers();
      try { p.destroy(); } catch { /* ignore */ }
      logger.info(`Reconnecting in ${delayMs}ms…`);
      reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        if (shuttingDown) return;
        try {
          const spawned = createProvider();
          provider = spawned;
          if (executor) executor.attachProvider(provider);
          // FIX: if the WS is created but never fires 'open' (e.g. DNS failure, firewall),
          // reconnecting stays true forever and the block loop is frozen. Guard with a
          // 30s timeout: if we're still reconnecting by then, force a fresh retry.
          //
          // The retry must tear down the socket WE just spawned. Calling this
          // provider's own scheduleReconnect would destroy the already-dead old
          // socket instead and leave `spawned` running forever with its own
          // health timer and block handler — one orphan accumulating per failed
          // reconnect, each still mutating lastSeenBlock.
          setTimeout(() => {
            if (!reconnecting || shuttingDown) return;
            if (provider !== spawned) return;  // something newer already took over
            logger.warn("WS open timed out after 30s — forcing reconnect retry");
            try { spawned.destroy(); } catch { /* ignore */ }
            reconnecting = false;
            scheduleReconnect(5_000);
          }, 30_000);
        } catch (e: any) {
          logger.error(`Reconnect failed: ${e.message} — retrying in 10s`);
          reconnecting = false;
          scheduleReconnect(10_000);
        }
      }, delayMs);
    }

    p.on("block", (bn: number) => {
      lastBlockMs = Date.now();
      const bnBig = BigInt(bn);
      if (bnBig > lastSeenBlock) {
        lastSeenBlock = bnBig;
        onNewBlock(bnBig);
      }
    });

    const ws = p.websocket as any;

    ws.on("open", async () => {
      logger.info("WS open");
      lastBlockMs  = Date.now();
      reconnecting = false;
      if (ready && tracker) {
        logger.info("Reconnected — gap-filling…");
        // isReconnect=true: a gap that cannot be replayed from logs leaves the
        // model stale for anyone who transacted while the socket was down, so
        // the tracker re-reads the active set instead of trusting it.
        try { await tracker.startEventMonitoring(p, () => {}, true); }
        catch (e: any) { logger.warn(`Gap-fill failed: ${e.message}`); }
        // Re-subscribe the trigger engine's feed listeners on the fresh socket
        try { trigger?.attach(p); } catch { /* non-fatal */ }
      }
    });

    ws.on("close", (code: number, reason: Buffer) => {
      const why = reason?.toString() || "no reason";
      logger.warn(`WS closed (${code}: ${why}) — reconnecting`);
      clearTimers();
      scheduleReconnect(5_000);
    });

    ws.on("error", (err: Error) => {
      logger.error(`WS error: ${err.message}`);
      // FIX: auth errors (401/403) need a long backoff — retrying immediately
      // just burns reconnects against a Tenderly rate limit or expired key.
      if (/401|403|Unauthorized|Forbidden/i.test(err.message)) {
        logger.error("WS auth error — check RPC_WS key. Backing off 60s before retry.");
        clearTimers();
        scheduleReconnect(60_000);
      }
    });

    return p;
  }

  // ── Block dispatch ─────────────────────────────────────────────────────────
  function onNewBlock(bn: bigint): void {
    latestPendingBlock = bn;
    tracker?.setCurrentBlock(bn);
    const tEvent = performance.now();  // for cyc.detectLag instrumentation

    // PERF: Pre-warm breakdown cache for danger-tier positions every N blocks.
    // Runs as a background fire-and-forget task — never blocks the cycle.
    // When a position crosses HF=1.0 its breakdown is already cached, saving
    // the breakdown round-trip on the hot path when it matters most. The
    // trigger engine also needs these cached breakdowns to compute local HF.
    // Skipped entirely in trigger-only mode: findLocalCandidates reads the model
    // directly and has not depended on the breakdown cache since it was rewritten,
    // so this would be pure RPC spend for a cache nothing consults.
    if (CONFIG.sweepEnabled && ready && !pruning && !reconnecting && bn % 30n === 0n) {
      tracker.prewarmDangerBreakdowns().catch(() => { /* silent */ });
    }

    if (!ready || refreshing || pruning || shuttingDown) {
      if (ready && pruning) logger.debug(`Block ${bn} skipped — prune in progress`);
      else if (ready)       logger.debug(`Block ${bn} queued (cycle in progress)`);
      return;
    }
    requestCycle(bn, tEvent);
  }

  // Rate-limits how often the polling sweep starts. Without this the cycle ran
  // back-to-back at block rate (~250ms) and monopolised the eth_call budget.
  // When a request arrives too soon, one timer is armed for the remainder and
  // it picks up the newest block at that point — requests in between collapse
  // into that single pending run rather than queueing.
  function requestCycle(bn: bigint, tEvent?: number): void {
    if (!CONFIG.sweepEnabled) return;   // trigger-only mode
    if (!ready || refreshing || pruning || shuttingDown || reconnecting) return;

    // Backpressure: the sweep is the safety net, the trigger engine is the
    // detection path that actually wins races. When the call budget is already
    // spent, adding a 2-chunk sweep on top only pushes the trigger's price
    // confirmations further back. Skip this one and let the queue drain.
    const queued = callLimiter?.queueDelayMs() ?? 0;
    if (queued > CONFIG.cycleSkipQueueMs) {
      logger.debug(`Cycle skipped — RPC backlog ${Math.round(queued)}ms > ${CONFIG.cycleSkipQueueMs}ms`);
      return;
    }

    const waitMs = CONFIG.cycleMinIntervalMs - (Date.now() - lastCycleStartMs);
    if (waitMs <= 0) {
      runCycle(bn, tEvent).catch(e => logger.error(`Cycle error: ${e?.message ?? e}`));
      return;
    }
    if (cycleTimer !== null) return;  // a run is already pending
    cycleTimer = setTimeout(() => {
      cycleTimer = null;
      if (!ready || refreshing || pruning || shuttingDown || reconnecting) return;
      const target = latestPendingBlock > 0n ? latestPendingBlock : bn;
      runCycle(target).catch(e => logger.error(`Cycle error: ${e?.message ?? e}`));
    }, waitMs);
  }

  // ── Core cycle ─────────────────────────────────────────────────────────────
  async function runCycle(bn: bigint, tBlockEvent?: number): Promise<void> {
    if (!ready || refreshing || shuttingDown) return;
    if (reconnecting) return;   // provider is being replaced — skip cycle entirely
    refreshing = true;
    cycles++;
    lastCycleBlockMs = Date.now();  // Opt #25: update watchdog timestamp
    lastCycleStartMs = Date.now();  // throttle reference for requestCycle
    const mySeq   = ++cycleSeq;           // this cycle owns the lock; seq is our ticket
    const cycleGen = providerGeneration;  // snapshot — if this changes, provider was replaced

    if (tBlockEvent !== undefined) metrics.record("cyc.detectLag", performance.now() - tBlockEvent);
    const stopTotal = metrics.startTimer("cyc.total");

    // PERF: Prune lastEvaluatedHF map periodically to prevent unbounded growth.
    // Keep only addresses still in the active watchlist.
    if (cycles % EVAL_MAP_PRUNE_INTERVAL === 0 && lastEvaluatedHF.size > 0) {
      const activeAddrs = tracker.addressSet();
      for (const addr of lastEvaluatedHF.keys()) {
        if (!activeAddrs.has(addr)) lastEvaluatedHF.delete(addr);
      }
      logger.debug(`lastEvaluatedHF pruned to ${lastEvaluatedHF.size} entries`);
    }

    // Bug #9 fix: add AbortController so in-flight operations can be cancelled
    // when the safety timeout fires, preventing concurrent cycles from running.
    const abortController = new AbortController();

    const safety = setTimeout(() => {
      // Only release the lock if this cycle still owns it (seq unchanged).
      // If a newer cycle already started (e.g. from a block event), don't interfere.
      if (refreshing && cycleSeq === mySeq) {
        logger.warn(`Cycle ${bn} safety timeout — releasing lock and aborting in-flight ops`);
        abortController.abort();  // signal in-flight operations to stop
        refreshing = false;
        // Don't trigger a new cycle if we're reconnecting — the new provider's
        // block event will do it once the socket is healthy again.
        if (latestPendingBlock > bn && !reconnecting) onNewBlock(latestPendingBlock);
      }
    }, 45_000);

    try {
      logger.debug(`Cycle block=${bn} watching=${tracker.size}`);

      const stopScan = metrics.startTimer("cyc.scan");
      const candidates = await tracker.refreshBatch(CONFIG.positionsPerCycle, abortController.signal);
      stopScan();

      // Provider was replaced while we were awaiting — discard results and exit cleanly
      if (providerGeneration !== cycleGen) return;
      // The safety timeout fired while the scan was outstanding. Everything from
      // here on would be priced off data older than the timeout itself.
      if (abortController.signal.aborted) return;

      // Arithmetic regression check, NOT an input to the fire decision.
      //
      // The intent was to feed the fire decision cheaply, and mechanically it
      // worked — 500 samples within five minutes against one in thirteen hours.
      // But it measures the wrong quantity. The background prefetch keeps the
      // oracle cache authoritative, so by the time the cycle samples, the
      // snapshot is fresh on both sides and the comparison reduces to arithmetic
      // agreement: it reported 0.0 bps p50 where the trigger's live errors were
      // 11.5 and 4.1 bps. Feeding that into shouldFireBlind would license firing
      // a hair under 1.0 on evidence that does not cover the price staleness the
      // trigger actually faces.
      //
      // It stays because near-zero here is a genuine, continuous confirmation
      // that the bit-exact GenericLogic replication holds against live chain
      // data. The fire decision is fed from the trigger's own dispatch path
      // instead — see TriggerEngine.auditSample.
      if (trigger && oracle) {
        for (const [local, chain] of tracker.sampleModelError(oracle.snapshotAllPrices(), 5)) {
          trigger.arithmeticError.record(local, chain);
        }
      }

      if (candidates.length === 0) {
        logger.debug(`Block ${bn}: 0 liquidatable of ${tracker.size}`);
        return;
      }

      liquidatable += candidates.length;
      logger.info(`🔍 Block ${bn}: ${candidates.length} liquidatable`);

      // PERF: feeData + oracle prices + ETH price all in parallel, feeData cached 3s
      // OPT 2: Use drop-detection variant — wakes dormant positions if a price fell ≥2%
      // Opt #26: Use background price cache if fresh (<5s old) to skip the RPC call
      // in the cycle's critical path, saving ~100-300ms.
      const BG_PRICE_FRESHNESS_MS = 5_000;
      const bgPrices = bgPriceCache && (Date.now() - bgPriceCache.ts < BG_PRICE_FRESHNESS_MS)
        ? bgPriceCache : null;

      let allPrices: Map<string, bigint>;
      let ethPriceUsd: number;
      let priceResult: { prices: Map<string, bigint>; droppedAssets: Set<string> };

      if (bgPrices) {
        // Fast path: use background-cached prices, only fetch feeData + ETH price
        [ethPriceUsd] = await Promise.all([
          evaluator.getEthPrice(),
          refreshFeeData(),
        ]);
        allPrices = bgPrices.prices;
        // Wake dormant on price drops found by background prefetch
        if (bgPrices.droppedAssets.size > 0) {
          tracker.wakeByCollateralAssets(bgPrices.droppedAssets);
        }
      } else {
        // Slow path: no fresh background cache, fetch everything in cycle
        [priceResult, ethPriceUsd] = await Promise.all([
          oracle.prefetchAllPricesWithDropDetection(),
          evaluator.getEthPrice(),
          refreshFeeData(),
        ]);
        allPrices = priceResult.prices;
        if (priceResult.droppedAssets.size > 0) {
          tracker.wakeByCollateralAssets(priceResult.droppedAssets);
        }
      }
      const fees = getPublicFees();
      if (!fees) {
        logger.debug("Sweep: fee data is stale, unavailable, or above MAX_GAS_GWEI");
        return;
      }

      const MIN_DEBT_USD = 10;
      let skippedTooSmall = 0, skippedNoBreakdown = 0,
          skippedNotProfitable = 0, skippedUnchanged = 0;

      // ── Filter candidates to actionable set ──────────────────────────────
      // Apply all cheap filters (debt size, rate-limit) before any RPC calls so we
      // only pay for breakdown+evaluate on real candidates.
      // NOTE: all candidates from refreshBatch() have healthFactor < HF_ONE — the
      // >= HF_ONE guard below is purely defensive and should never fire.
      const actionable: typeof candidates = [];
      for (const pos of candidates) {
        if (shuttingDown) break;
        if (pos.healthFactor >= HF_ONE) continue; // defensive: refreshBatch already filters this

        const debtUsd = Number(pos.totalDebtBase) / 1e8;
        if (debtUsd < MIN_DEBT_USD) {
          skippedTooSmall++;
          logger.debug(`  ${pos.address.slice(0,10)}… dust (debt=$${debtUsd.toFixed(2)}) — evicting`);
          tracker.evictDust(pos.address);  // FIX: dust ≠ bad debt — don't denylist
          continue;
        }

        // Rate limit, with a per-entry cooldown and a health-factor escape hatch.
        // EVAL_HF_CHANGE_THRESHOLD was declared and never used; it is what makes
        // the longer unprofitable cooldown safe, so it is wired up now.
        const lastEval = lastEvaluatedHF.get(pos.address);
        if (lastEval && bn - lastEval.block < lastEval.cooldown) {
          const moved = pos.healthFactor > lastEval.hf
            ? pos.healthFactor - lastEval.hf
            : lastEval.hf - pos.healthFactor;
          if (moved < EVAL_HF_CHANGE_THRESHOLD) {
            skippedUnchanged++;
            continue;
          }
        }

        actionable.push(pos);
      }

      if (actionable.length === 0) {
        if (candidates.length > 0) {
          logger.info(
            `  Candidates: ${candidates.length} | tooSmall=${skippedTooSmall} ` +
            `unchanged=${skippedUnchanged} actionable=0`
          );
        }
        return;
      }

      // ── PERF: Parallel breakdown fetch for all actionable candidates ──────
      // Previously serial: candidate[0] breakdown → evaluate → candidate[1] breakdown …
      // Now: all breakdowns fire simultaneously, then all evaluations fire simultaneously.
      // For N actionable candidates this saves (N-1) × ~150ms in breakdown latency
      // and (N-1) × ~100ms in Uniswap quote latency.
      // Batched across ADDRESSES, not just across assets within one address:
      // 2 eth_calls total instead of 2 per candidate.
      logger.debug(`  Batched breakdown for ${actionable.length} candidates`);
      const stopBreakdown = metrics.startTimer("cyc.breakdown");
      const breakdowns = await tracker.getAssetBreakdownBatch(
        actionable.map(p => p.address), undefined, abortController.signal,
      );
      stopBreakdown();
      if (providerGeneration !== cycleGen) return;
      if (abortController.signal.aborted) return;

      // ── PERF: Parallel evaluate (includes Uniswap quote per candidate) ───
      const evalInputs: Array<{ pos: typeof actionable[0]; collaterals: any[]; debts: any[] }> = [];
      for (let i = 0; i < actionable.length; i++) {
        const br = breakdowns.get(actionable[i]!.address.toLowerCase());
        if (!br || !br.collaterals.length || !br.debts.length) {
          skippedNoBreakdown++;
          logger.debug(`  ${actionable[i]!.address.slice(0,10)}… no breakdown`);
          continue;
        }
        const { collaterals, debts } = br;
        logger.info(
          `  breakdown ${actionable[i]!.address.slice(0,10)}: ` +
          `col=[${collaterals.map((c: any) => c.symbol).join(",")}] ` +
          `debt=[${debts.map((d: any) => d.symbol).join(",")}] ` +
          `HF=${actionable[i]!.healthFactorNum.toFixed(4)} ` +
          `totalDebt=$${(Number(actionable[i]!.totalDebtBase) / 1e8).toFixed(2)}`
        );
        evalInputs.push({ pos: actionable[i]!, collaterals, debts });
      }

      // Evaluate candidates — evaluation is now pure CPU (no Uniswap quotes),
      // so the old serial-loop rationale no longer applies. Parallel is free.
      const stopEval = metrics.startTimer("cyc.evaluate");
      const evalResults: PromiseSettledResult<any>[] = await Promise.allSettled(
        evalInputs.map(({ pos, collaterals, debts }) =>
          evaluator.evaluate(pos, collaterals, debts, fees.gasPrice, allPrices, ethPriceUsd)
        )
      );
      stopEval();
      if (providerGeneration !== cycleGen) return;

      // ── Process results — execute the best opportunity found ──────────────
      if (providerGeneration !== cycleGen) return;
      // Collect EVERY profitable opportunity, not just the single best. During a
      // crash — the only time large profit is on the table — many positions are
      // liquidatable at once, and the old code submitted one per sweep while the
      // executor sat idle with spare concurrency.
      const opportunities: Array<{ opp: any; pos: any }> = [];

      for (let i = 0; i < evalInputs.length; i++) {
        const pos = evalInputs[i]!.pos;
        lastEvaluatedHF.set(pos.address, {
          hf: pos.healthFactor, block: bn, cooldown: EVAL_COOLDOWN_DEFAULT,
        });

        const er = evalResults[i]!;
        if (er.status !== "fulfilled") {
          logger.error(`  Eval error ${pos.address.slice(0,10)}: ${(er as any).reason}`);
          continue;
        }

        const opp = er.value;

        if (opp === "EVICT") {
          logger.info(`  Evicting bad-debt ${pos.address.slice(0,10)} per evaluator`);
          tracker.evict(pos.address);
          lastEvaluatedHF.delete(pos.address);
          continue;
        }

        if (!opp) {
          skippedNotProfitable++;
          // Hold the entry with a longer cooldown instead of deleting it. Deleting
          // removed the very record the rate limiter consults, so the next cycle
          // paid for the same breakdown and the same evaluation to reach the same
          // conclusion.
          lastEvaluatedHF.set(pos.address, {
            hf: pos.healthFactor, block: bn, cooldown: EVAL_COOLDOWN_UNPROFITABLE,
          });
          continue;
        }

        opportunities.push({ opp, pos });
      }

      // Most profitable first, so limited executor slots go to the best ones.
      opportunities.sort((a, b) => b.opp.netProfitUsd - a.opp.netProfitUsd);

      for (const { opp, pos } of opportunities) {
        // OPT 3: the Executor's parallel queue allows up to
        // CONFIG.maxConcurrentExecutions simultaneous liquidations, each with its
        // own nonce slot. Stop offering work once it is full rather than
        // spamming skip warnings for every remaining candidate.
        if (executor.isExecuting) {
          logger.warn(
            `  → executor at capacity (${executor.inFlightCount}/${CONFIG.maxConcurrentExecutions}) — ` +
            `${opportunities.length} opportunities this cycle, dropping the rest`
          );
          break;
        }

        logger.info(
          `🚨 Opp: ${pos.address.slice(0,10)}… | HF=${pos.healthFactorNum.toFixed(4)} | ` +
          `debt=$${(Number(pos.totalDebtBase)/1e8).toFixed(2)} | ` +
          `${opp.collateralSymbol}→${opp.debtSymbol} | ` +
          `bonus=$${opp.expectedBonusUsd.toFixed(2)} net=$${opp.netProfitUsd.toFixed(2)}`
        );

        // Fire-and-forget — don't await, so the cycle loop continues watching
        // for more opportunities while this tx is in-flight.
        executor.execute(opp, fees).then(receipt => {
          if (receipt?.status === 1) {
            logger.info(`  ✅ ${receipt.hash}`);
            lastEvaluatedHF.delete(pos.address);
          } else if (receipt) {
            logger.warn(`  ❌ tx reverted`);
          }
        }).catch(e => {
          logger.error(`  Execute error: ${e?.shortMessage ?? e?.message ?? e}`);
        });
      }

      if (candidates.length > 0) {
        logger.info(
          `  Candidates: ${candidates.length} | ` +
          `tooSmall=${skippedTooSmall} unchanged=${skippedUnchanged} ` +
          `noBreakdown=${skippedNoBreakdown} notProfitable=${skippedNotProfitable} ` +
          `actionable=${actionable.length}`
        );
      }

    } catch (err: any) {
      logger.error(`Cycle ${bn}: ${err.message || err}`);
    } finally {
      stopTotal();
      clearTimeout(safety);
      // Only release the lock if we still own it — safety timer may have already
      // released it and spawned a new cycle that now owns the lock.
      if (cycleSeq === mySeq) {
        refreshing = false;
        // Spawn catch-up only if provider is still the same and we still own the
        // lock. Goes through requestCycle so the catch-up respects the sweep
        // throttle — this path was the one that made cycles run back-to-back.
        if (latestPendingBlock > bn && !shuttingDown && !reconnecting && providerGeneration === cycleGen) {
          setImmediate(() => requestCycle(latestPendingBlock));
        }
      }
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // STARTUP
  // ════════════════════════════════════════════════════════════════════════════

  provider = createProvider();
  const httpProvider = new ethers.JsonRpcProvider(CONFIG.rpcUrl, undefined, { staticNetwork: true });
  // Reads (multicall, price fetches, breakdown fetches — everything that isn't a
  // block/log subscription) go over this dedicated HTTP connection, not the shared
  // WebSocket. Root cause this fixes: the WS provider was carrying BOTH live
  // subscription traffic (block headers, Aave events, Chainlink AnswerUpdated) AND
  // every burst of concurrent eth_call multicall requests, multiplexed over one
  // socket. The one code path that stayed clean under load — pruneStale — paces
  // itself (waves of 8 with a 20ms sleep between them); refreshBatch and the
  // breakdown fan-out don't, and fire straight onto the same socket the
  // subscriptions depend on. HTTP requests are independent per-call (no shared
  // stream to correlate responses on), which is the standard split for this
  // reason: WS for subscriptions, HTTP for bulk/concurrent reads. Stateless, so
  // no reconnect handling needed — created once, used for the process lifetime.
  callLimiter = attachCallLimiter(httpProvider, CONFIG.rpcCallsPerSecond, CONFIG.rpcMaxQueueMs);
  const getReadProvider = (): ethers.JsonRpcProvider => httpProvider;

  // Dedicated hot-path connection with its OWN, much larger call budget. Price
  // and health-factor confirmations gate every fire; on the shared limiter they
  // queued behind model fill, prefetch and audits, and were shed outright when
  // that backlog passed the cap ("dropping them unfired"). Same endpoint by
  // default — set HOT_RPC_URL to use a different one.
  const hotProvider = new ethers.JsonRpcProvider(CONFIG.hotRpcUrl || CONFIG.rpcUrl, undefined, { staticNetwork: true });
  attachCallLimiter(hotProvider, CONFIG.hotRpcCallsPerSecond, 1_500);
  hotProviderRef = hotProvider;
  const getHotProvider = (): ethers.JsonRpcProvider => hotProvider;

  try {
    const [net, bn] = await Promise.all([
      httpProvider.getNetwork(),
      httpProvider.getBlockNumber(),
    ]);
    if (net.chainId !== BigInt(PROFILE.chainId)) {
      throw new Error(`Wrong chain: RPC reports ${net.chainId}, CHAIN=${PROFILE.key} expects ${PROFILE.chainId}`);
    }
    lastSeenBlock = BigInt(bn);
    logger.info(`Connected to ${PROFILE.name} | block ${bn}`);
  } catch (err: any) {
    logger.error(`Init failed: ${err.message}`);
    process.exit(1);
  }

  const wallet = CONFIG.dryRun
    ? new ethers.VoidSigner(ethers.ZeroAddress, provider)
    : new ethers.Wallet(CONFIG.privateKey, provider);
  if (!CONFIG.dryRun) {
    const liquidator = new ethers.Contract(CONFIG.contractAddress, LIQUIDATOR_ABI, httpProvider);
    const [owner, pool, router, ethBal] = await Promise.all([
      liquidator.owner(), liquidator.AAVE_POOL(), liquidator.SWAP_ROUTER(), httpProvider.getBalance(wallet.address),
    ]);
    if (owner !== wallet.address || pool.toLowerCase() !== AAVE_POOL.toLowerCase() ||
        router.toLowerCase() !== UNISWAP_ROUTER.toLowerCase()) {
      throw new Error("CONTRACT_ADDRESS owner, Aave pool, or swap router does not match the live configuration");
    }
    logger.info(`Wallet: ${wallet.address} | ${PROFILE.nativeSymbol}: ${ethers.formatEther(ethBal)}`);
    if (ethBal === 0n) logger.warn(`Wallet holds no ${PROFILE.nativeSymbol} for gas`);
  }

  // PositionTracker/AaveOracle/Evaluator do only reads (multicall, price fetches) —
  // route them through the HTTP provider. TriggerEngine below keeps the WS
  // provider: it genuinely needs it to subscribe to Chainlink log events.
  // Reserve-side mirror: indices, thresholds, bonuses, decimals, ids, e-mode.
  // Must be loaded before the tracker can compute any health factor locally.
  reserveRegistry = new ReserveRegistry(getReadProvider);
  try {
    await reserveRegistry.refreshAll();
  } catch (e: any) {
    logger.error(`Reserve registry load failed: ${e?.message ?? e}`);
    process.exit(1);
  }

  tracker   = new PositionTracker(getReadProvider, reserveRegistry, getHotProvider);
  oracle    = new AaveOracle(getReadProvider, getHotProvider);
  evaluator = new Evaluator(oracle, getReadProvider, reserveRegistry);
  // httpProvider doubles as a broadcast + receipt-polling endpoint so a WS
  // reconnect can't strand an in-flight liquidation.
  executor  = new Executor(wallet, CONFIG.dryRun ? ethers.ZeroAddress : CONFIG.contractAddress, httpProvider);
  executor.setPriceSource(a => oracle.peekPrice(a));
  // Raise the profit floor as the recent revert rate climbs.
  evaluator.setMinProfitSource(() => executor.effectiveMinProfitUsd());

  // The flashloan premium is governance-set; read it instead of trusting the
  // default. A read failure keeps the configured value.
  try {
    const pool = new ethers.Contract(AAVE_POOL, AAVE_POOL_ABI, httpProvider);
    const premium = Number(await pool.FLASHLOAN_PREMIUM_TOTAL());
    if (Number.isFinite(premium) && premium >= 0 && premium !== CONFIG.flashloanPremiumBps) {
      logger.warn(`Flashloan premium on-chain is ${premium} bps (configured ${CONFIG.flashloanPremiumBps}) — using on-chain value`);
      CONFIG.flashloanPremiumBps = premium;
    }
  } catch (e: any) {
    logger.warn(`Could not read FLASHLOAN_PREMIUM_TOTAL, keeping ${CONFIG.flashloanPremiumBps} bps: ${e?.message ?? e}`);
  }

  // Competitor-liquidation awareness: when someone else's LiquidationCall is
  // seen for a tracked borrower, mark it so the executor skips accurately.
  tracker.onExternalLiquidation = (borrower: string) => executor.noteExternalLiquidation(borrower);
  tracker.ownLiquidator = CONFIG.dryRun ? ethers.ZeroAddress : CONFIG.contractAddress.toLowerCase();
  // Refresh automatically even when the polling sweep is disabled.
  const FEE_REFRESH_MS = 5_000;
  void refreshFeeData(true);
  setInterval(() => {
    if (!shuttingDown) void refreshFeeData(true);
  }, FEE_REFRESH_MS);

  // Event-driven trigger engine — fires liquidations directly on Chainlink feed
  // updates using local HF recomputation, bypassing the polling cycle entirely.
  // Gas price comes from the cycle-level cache; canFire mirrors the block-loop
  // guards but deliberately does NOT check `refreshing` — firing during an
  // in-flight scan is exactly the point.
  trigger = new TriggerEngine(
    tracker,
    oracle,
    evaluator,
    executor,
    getPublicFees,
    () => ready && !pruning && !reconnecting && !shuttingDown,
    getProvider,      // WS — log subscriptions only
    getReadProvider,  // HTTP — feed resolution and price reads
  );

  const seedProvider = provider;
  if (CONFIG.subgraphSeedOnly) await tracker.startEventMonitoring(seedProvider, () => {});
  const { skipPrune } = await tracker.seed();
  if (CONFIG.subgraphSeedOnly && (provider !== seedProvider || reconnecting)) {
    throw new Error("Aave WebSocket disconnected during the Graph seed");
  }
  logger.info(`Seed complete — watching ${tracker.size} positions`);
  if (tracker.size === 0) {
    logger.warn("Borrower seed is empty. Existing positions may be missed. Set BLOCKSCOUT_API_KEY or THEGRAPH_API_KEY, or use an RPC with historical logs.");
  }

  // Startup prune — runs in background, block loop paused until complete.
  // Skipped when seed came from the positions query (balance_gt: 0 guarantees live debt).
  if (skipPrune) {
    logger.info("Prune skipped — subgraph positions query guarantees active borrowers only");
  } else {
    pruning = true;
    logger.info("Prune starting — block loop paused until complete");
    tracker.pruneStale()
      .catch(e => logger.warn(`Prune failed: ${e?.message ?? e}`))
      .finally(() => {
        pruning = false;
        logger.info("Prune complete — block loop resumed");
        // Drop the ~60k long-repaid addresses from the persisted borrower list,
        // otherwise every restart re-sweeps them all (~110s and ~150 heavy calls).
        // Only debt-free addresses go; a new Borrow event re-admits any of them.
        try { tracker.pruneFullCache(); } catch { /* non-fatal */ }
        if (!shuttingDown && latestPendingBlock > 0n) {
          onNewBlock(latestPendingBlock);
        }
      });
  }

  if (!CONFIG.subgraphSeedOnly) await tracker.startEventMonitoring(provider, () => {});

  // Bug #12 fix: periodically prune the full borrower cache to prevent unbounded growth
  setInterval(() => {
    if (!shuttingDown) tracker.pruneFullCache();
  }, 6 * 60 * 60_000);

  // Reconcile the model against the tracked set. Cheap (one pass over a map that
  // is the size of the watchlist) so it runs often enough that the heartbeat's
  // model=modelled/total never drifts visibly above 100%.
  setInterval(() => {
    if (!shuttingDown && ready) tracker.pruneModel();
  }, 10 * 60_000);  // every 10 minutes

  // Reserve thresholds and bonuses no longer need their own refresh job — the
  // ReserveRegistry owns them and is refreshed below, e-mode included.

  // L1 data fee — read from the chain's fee precompile on an interval so the
  // estimate in evaluator.ts tracks real Ethereum L1 congestion instead of a flat
  // guess. Cheap (one or two staticcalls), off the hot path.
  setInterval(() => {
    if (!shuttingDown) evaluator.refreshL1BaseFee().catch(() => { /* silent */ });
  }, 20_000);
  evaluator.refreshL1BaseFee().catch(() => { /* silent */ });

  // Opt #26: Background price pre-fetch with drop detection.
  // Pre-fetch prices every 5 seconds and cache them so the cycle just reads
  // the cache instead of waiting for the RPC call. This removes ~100-300ms of
  // latency from the cycle's critical path (between "candidates found" and
  // "evaluate + execute"), which matters when competing for liquidations.
  const BG_PRICE_INTERVAL_MS = 5_000;
  setInterval(async () => {
    if (shuttingDown || !ready) return;
    try {
      // force: a TTL-gated read here refreshed only every ~15-20s, not every 5s.
      const result = await oracle.prefetchAllPricesWithDropDetection(true);
      bgPriceCache = { prices: result.prices, droppedAssets: result.droppedAssets, ts: Date.now() };
      // If price dropped, wake dormant positions immediately (don't wait for cycle)
      if (result.droppedAssets.size > 0) {
        tracker.wakeByCollateralAssets(result.droppedAssets);
      }
    } catch { /* silent — cycle will fetch its own prices if cache is stale */ }
  }, BG_PRICE_INTERVAL_MS);

  // Idle liquidity per reserve: what a liquidation can actually withdraw. One
  // multicall; the evaluator sizes seizures against it.
  const LIQUIDITY_REFRESH_MS = 10_000;
  reserveRegistry.refreshLiquidity().catch(e => logger.debug(`Liquidity refresh: ${e?.message ?? e}`));
  setInterval(() => {
    if (!shuttingDown) reserveRegistry.refreshLiquidity().catch(e => logger.debug(`Liquidity refresh: ${e?.message ?? e}`));
  }, LIQUIDITY_REFRESH_MS);

  // Reserve registry refresh — indices are kept current for free by the
  // ReserveDataUpdated subscription below; this periodic full refresh picks up
  // governance changes to thresholds/bonuses and resyncs any missed index.
  setInterval(() => {
    if (!shuttingDown) reserveRegistry.refreshAll().catch(e => logger.debug(`Reserve refresh: ${e?.message ?? e}`));
  }, 5 * 60_000);

  // Background model fill. Model entries hold SCALED balances, which change only
  // when the borrower transacts — so this is a one-time cost per position, after
  // which health factors for the whole watchlist are computable in memory with
  // no RPC at all. Bounded per tick so it never competes with the hot path.
  const MODEL_FILL_INTERVAL_MS = 2_000;
  const MODEL_FILL_BATCH       = 60;   // 3 multicalls per tick at 20 users each
  setInterval(() => {
    if (shuttingDown || !ready || pruning || reconnecting) return;
    tracker.fillModel(MODEL_FILL_BATCH).catch(() => { /* silent — retried next tick */ });
  }, MODEL_FILL_INTERVAL_MS);

  // Dormant recheck — wake positions that were parked as healthy.
  // Interval shortened to 5 min (from 15 min) to match the reduced 1-hour
  // dormant window — ensures positions are never stale for longer than ~65 min.
  const DORMANT_WAKE_INTERVAL_MS = 5 * 60 * 1000;
  setInterval(() => {
    if (shuttingDown) return;
    // Only the sweep parks a woken position back into the dormant tier. With the
    // sweep off, waking would drain all ~16k dormant entries into the active set
    // over an hour and nothing would ever return them, so the tier is left
    // alone — the model evaluates dormant positions in place regardless.
    if (!CONFIG.sweepEnabled) return;
    // The interval is passed in so the wake budget can be sized against the
    // recheck window instead of a fixed 500 that silently stopped honouring it
    // once the dormant tier passed ~6 000 entries.
    tracker.wakeExpiredDormant(DORMANT_WAKE_INTERVAL_MS);
  }, DORMANT_WAKE_INTERVAL_MS);

  // Trigger-only mode: nothing else returns a healthy position to the dormant
  // tier, and live Aave events keep promoting them out of it. Pure computation
  // over the active set — no RPC — so it can run often and cheaply.
  if (!CONFIG.sweepEnabled) {
    setInterval(() => {
      if (shuttingDown || !ready || pruning) return;
      try { tracker.reparkHealthy(oracle.snapshotAllPrices()); }
      catch (e: any) { logger.debug(`repark failed: ${e?.message ?? e}`); }
    }, 60_000);
  }

  // Trigger-only mode: the sweep is no longer providing authoritative health
  // factors, so this walks the watchlist in a rotation at one multicall per tick
  // purely so model drift still shows up in arith-err.
  if (!CONFIG.sweepEnabled && CONFIG.modelAuditPositions > 0) {
    setInterval(async () => {
      if (shuttingDown || !ready || pruning || reconnecting) return;
      try {
        const pairs = await tracker.auditModel(
          oracle.snapshotAllPrices(), CONFIG.modelAuditPositions,
        );
        for (const [local, chain] of pairs) trigger.arithmeticError.record(local, chain);
      } catch { /* best-effort */ }
    }, CONFIG.modelAuditIntervalMs);
  }

  // Verified routes + real quotes for the common pairs, before the first fire
  // needs them. Background and paced; never blocks startup.
  oracle.prefetchAllPrices(true)
    .then(prices => warmRouteCache(getReadProvider(), prices))
    .catch(e => logger.debug(`route warm-up failed: ${e?.message ?? e}`));

  await trigger.start().catch(e => logger.warn(`Trigger engine start failed: ${e?.message ?? e}`));

  // Chainlink SVR bidding. The trigger engine above reacts to price updates that
  // land publicly; Aave's SVR feeds update inside the auction winner's own
  // transaction, so those positions can only be reached by winning the auction.
  // Off by default, and dry-run (log only) until SVR_DRY_RUN=false.
  if (CONFIG.svrEnabled && !PROFILE.svrSupported) {
    logger.warn(`SVR_ENABLED=true ignored: Chainlink SVR / Atlas auctions are only wired up for Arbitrum, not ${PROFILE.name}.`);
  } else if (CONFIG.svrEnabled) {
    svr = new SvrBidder({
      trigger,
      wallet,
      getReadProvider,
      canBid: () => ready && !pruning && !reconnecting && !shuttingDown,
      // Keep the public executor off borrowers an SVR bid is already covering.
      onBid: (borrower: string) => executor.noteSvrBid(borrower),
    });
    await svr.start().catch(e => {
      logger.error(`SVR bidder start failed: ${e?.message ?? e}`);
      svr = null;
    });
  }

  ready = true;
  logger.info("Bot ready — watching for blocks");
  onNewBlock(lastSeenBlock);
}

main().catch(err => {
  logger.error("Fatal:", err);
  process.exit(1);
});
