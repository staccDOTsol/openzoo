import { receiptLedger } from './receipt-ledger.js';
import { billingObserver, finalBilling } from './billing.js';
import { liveBalance } from './funding-status.js';
import { walletReloader } from './wallet-reload.js';
import { loadOrCreateWallet } from './wallet.js';
import { paymentError } from './payment-error.js';
import { readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import {
  config, FUNDING_ASSETS, EVM_FUNDING_ASSETS, evmRpcFor, fundingLine, liveRails, railFundingHint, railFundingAddresses, unfundableRails, RAIL_FUNDING,
} from './config.js';
import { execSync } from 'node:child_process';
import { PayClient, QuoteTooHighError, UnderfundedError, BalanceUnavailableError, resetBalanceCache, resetRailMemory } from './pay.js';
import { withOnrampLink, settleFailCopy, whopFundBlurb } from './stripeOnramp.js';
import { tokenBalance } from './x402.js';
import { evmTokenBalance } from './evm.js';
import { autoContext } from './autobind.js';
import { modelsListForRequest, isHarnessAliasId, resolveModel, quoteableRows, unopenrouter } from './models.js';
import { detectModelCommand, applyModelCommand, serveModelCommand, readOverrideFor, chatKeyFrom } from './modelcommand.js';
import {
  bashLoops, extractLastBashCommand, extractLastBashStdout, hasCompileArtifact, bashStopText,
} from './bashloop.js';

/**
 * Quoteable catalog ids, cached 5 minutes, for the fuzzy /v1/models/<id> probe.
 * Free read, but harnesses probe on every /model keystroke confirmation —
 * without a cache each probe is an upstream round trip.
 */
let catalogIdsMemo = { at: 0, ids: [], house: new Set() };
async function catalogIdsCached(modelsUrl, headers) {
  if (Date.now() - catalogIdsMemo.at < 5 * 60_000 && catalogIdsMemo.ids.length) return catalogIdsMemo.ids;
  const r = await fetch(modelsUrl, { headers, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`catalog ${r.status}`);
  const payload = await r.json();
  const rows = quoteableRows(payload?.data);
  const ids = rows.map((m) => m.id);
  // House doors (`owned_by: "openzoo"` — abliterated-model*, openzoo/auto)
  // take plain `function` tools only; see responsestools.js.
  const house = new Set(rows.filter((m) => m.owned_by === 'openzoo').map((m) => m.id));
  if (ids.length) catalogIdsMemo = { at: Date.now(), ids, house };
  return ids;
}
/** Models we have SEEN reject Responses tool groups with `invalid_tools`,
 *  so the next request flattens before paying instead of after. */
const flattenLearned = new Set();
function wantsFlatTools(model) {
  const id = String(model || '');
  return flattenLearned.has(id) || catalogIdsMemo.house.has(id) || /^abliterated-model/.test(id);
}
import { withNamespace } from './namespace.js';
import { loadSessionSpend, saveSessionSpend, sessionSpendFile } from './session.js';
import { creditBalance, quotedPrices } from './info.js';
import { priceHoldings } from './livestatus.js';
import { receiptUsedCogs, receiptDirectUsd, pairActualBilled } from './racesettle.js';
import { fetchHeaders } from './fetch.js';
import { attachX402Proof } from './spendProof.js';
import { flattenResponsesTools, restoreResponsesPayload, sseNamespaceRestorer, isInvalidToolsError } from './responsestools.js';

/** Kill whatever is LISTEN on this port except this process.
 *  lsof first (macOS), then fuser, then /proc (Omarchy/Arch with neither).
 *  Windows: netstat -ano + taskkill — lsof/kill do not exist (measured 2026-09-03).
 *  Every openzoo subcommand that binds :8402 goes through this. Hopping to
 *  8403 was the second-burner bug. */
export function killListen(port, run = execSync, platform = process.platform) {
  const n = Number(port);
  const seen = new Set();
  const addFrom = (out) => {
    for (const tok of String(out || '').split(/[^\d]+/)) {
      const pid = Number(tok);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) seen.add(pid);
    }
  };
  const tryRun = (cmd, opts = {}) => {
    try {
      return run(cmd, { encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], ...opts });
    } catch { return ''; }
  };
  if (platform === 'win32') {
    const ns = tryRun('netstat -ano -p tcp');
    for (const line of String(ns).split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue;
      const m = line.match(new RegExp(`[:\\]]${n}\\s+\\S+\\s+LISTENING\\s+(\\d+)\\s*$`, 'i'));
      if (!m) continue;
      const pid = Number(m[1]);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) seen.add(pid);
    }
    for (const pid of seen) {
      try { run(`taskkill /PID ${pid} /F`, { stdio: 'ignore', timeout: 2000, windowsHide: true }); } catch { /* already gone */ }
    }
    return [...seen];
  }
  addFrom(tryRun(`lsof -nP -iTCP:${n} -sTCP:LISTEN -t`));
  addFrom(tryRun(`fuser -n tcp ${n}`));
  if (platform === 'linux' && seen.size === 0) {
    addFrom(tryRun(`python3 - ${n}`, {
      timeout: 2500,
      input: `import os, glob, sys
port=int(sys.argv[1]); hx=f'{port:04X}'
inodes=set(); pids=set()
for path in ('/proc/net/tcp','/proc/net/tcp6'):
    try:
        for line in open(path):
            p=line.split()
            if len(p)<10: continue
            if p[1].split(':')[-1].upper()==hx: inodes.add(p[9])
    except FileNotFoundError:
        pass
for fd in glob.glob('/proc/[0-9]*/fd/[0-9]*'):
    try: t=os.readlink(fd)
    except OSError: continue
    if any(ino and ino!='0' and ino in t for ino in inodes):
        try: pids.add(int(fd.split('/')[2]))
        except (OSError, ValueError): pass
print('\\n'.join(str(p) for p in pids if p != os.getpid()))
`,
    }));
  }
  for (const pid of seen) {
    try { run(`kill ${pid}`, { stdio: 'ignore', timeout: 2000 }); } catch { /* already gone */ }
    try { run(`kill -9 ${pid}`, { stdio: 'ignore', timeout: 2000 }); } catch { /* already gone */ }
  }
  return [...seen];
}

// Capture the loaded code version once. An npm update must not make an old
// running proxy advertise the newly installed version and evade restart.
const loadedVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export function packageVersion() { return loadedVersion; }

/** True when the listener on this port is THIS openzoo version or newer.
 *  Missing / unparseable version is stale (0.49.x answered with no version).
 *  Older than us is stale. Newer we leave alone so we never downgrade. */
export async function oursOn(port = config.port) {
  const mine = packageVersion();
  const parse = (v) => {
    const m = String(v || '').trim().match(/^(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const attachable = (theirs) => {
    const a = parse(theirs), b = parse(mine);
    if (!a || !b) return false;
    for (let i = 0; i < 3; i++) {
      if (a[i] > b[i]) return true;
      if (a[i] < b[i]) return false;
    }
    return true;
  };
  for (const path of ['/v1/info', '/v1/session']) {
    try {
      const r = await fetch(`http://127.0.0.1:${Number(port)}${path}`, { signal: AbortSignal.timeout(1500) });
      if (!r.ok) continue;
      const j = await r.json().catch(() => ({}));
      if (attachable(j.runtimeVersion)) return true;
    } catch { /* try next */ }
  }
  return false;
}

// THE SHIM IS A FACILITATOR, NOT A MIDDLEBOX.
//
// Everything that used to rewrite the request on the way through — model-id
// rewriting, the tiny-classify pin, the reasoning max_tokens floor, transcript
// spilling / corpus binding, brief injection, system-message hoisting,
// Anthropic /v1/messages and Responses translation, AUTO routing — now lives
// on the backend. This proxy does exactly three jobs:
//   1. x402: answer the gateway's 402 with a signed payment (PayClient),
//   2. tunnel: publish + gate the public URL,
//   3. meter: read receipts so the operator can see spend vs direct.
// The request body is forwarded byte-for-byte. If a body looks wrong upstream,
// the fix belongs on the backend, never here.

const HOP_BY_HOP = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'content-length',
  // `Expect: 100-continue` is sent by curl and most HTTP libraries once a body
  // passes ~1KB. undici REFUSES it outright ("expect header not supported"),
  // so forwarding it made every LARGE-body request fail while small ones
  // worked — i.e. it broke exactly the corpus calls this proxy exists for.
  'expect',
  // The harness's api key (sk-openzoo or anything) is accepted and dropped:
  // the zoo takes payment, not keys.
  'authorization',
]);

/**
 * Be forgiving about the path, the same way we are about model ids.
 * Harnesses are configured with a base_url that ALREADY ends in /v1, so an
 * agent building "{base}/v1/hrr/bind" sends /v1/v1/hrr/bind and gets a 404 it
 * cannot diagnose. Collapse repeated /v1 and add a missing one.
 */
function normalizePath(url) {
  const [path, query] = (url || '/').split(/(?=\?)/);
  let p = path.replace(/^(?:\/v1)+(?=\/v1\/)/, '');       // /v1/v1/x -> /v1/x
  if (!/^\/v1(\/|$)/.test(p) && /^\/(hrr|chat|models|completions|embeddings|usage|responses|messages)/.test(p)) p = `/v1${p}`;
  return p === path ? url : `${p}${query || ''}`;
}

function upstreamHeaders(req) {
  const out = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(k.toLowerCase())) out[k] = v;
  }
  // ATTACH THE AUTO-BOUND CWD, if there is one and the caller did not name a
  // context itself. Claude Code has no idea x402 or leCore exist and will never
  // send this header, so without an injection here a background bind is dead
  // weight — bound, paid for, never referenced. That is the state that produced
  // `spilled 0/12 calls` and a sub-1.0 savings multiple.
  //
  // An explicit x-hrr-context ALWAYS wins: a caller naming a corpus is stating
  // intent, and silently retargeting it at the cwd would answer from the wrong
  // corpus — the exact failure REPLAY_KEY_HEADERS exists to keep apart.
  if (!Object.keys(out).some((k) => k.toLowerCase() === 'x-hrr-context')) {
    const ctx = autoContext();
    if (ctx) out['x-hrr-context'] = ctx;
  }
  // EVERY forwarded request carries this wallet's context namespace — binds
  // and the chats that reference them must land in the same tenant.
  return withNamespace(out);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

/** Pipe an upstream fetch Response to the client, unbuffered (SSE-safe).
 *
 *  `onReceipt` is called with the gateway's x402 block when it arrives. On a
 *  STREAMED call there is no JSON body to carry that block, so the gateway
 *  emits it as an SSE COMMENT (`: x402 {...}`) after the last frame — comments
 *  are discarded by every compliant client, so nothing downstream sees it, but
 *  without reading it here every spend and savings figure on the status line
 *  would silently read zero the moment real streaming was switched on.
 *
 *  Sniffing NEVER delays a byte: each chunk is written to the client first and
 *  only then scanned. */
function relay(res, upstream, onReceipt, rewriter = null) {
  const headers = {};
  upstream.headers.forEach((v, k) => {
    if (!['transfer-encoding', 'connection', 'content-encoding', 'content-length'].includes(k)) headers[k] = v;
  });
  res.writeHead(upstream.status, headers);
  if (!upstream.body) { res.end(); return Promise.resolve(); }
  const sse = (upstream.headers.get('content-type') || '').includes('text/event-stream');
  return new Promise((resolve) => {
    const body = Readable.fromWeb(upstream.body);
    body.on('error', () => res.destroy());
    res.on('close', () => body.destroy());
    body.on('end', resolve);
    if (!sse || (typeof onReceipt !== 'function' && !rewriter)) { body.pipe(res); return; }
    const observe = typeof onReceipt === 'function' ? billingObserver(onReceipt) : () => {};
    // A rewriter (Responses tool un-flattening) needs whole `data:` lines, so
    // it re-chunks on newlines; the billing sniff reads the rewritten text,
    // which leaves the trailing receipt comment untouched.
    body.on('data', (c) => {
      const text = rewriter ? rewriter.push(c.toString('utf8')) : c;
      if (text.length) res.write(text);
      observe(text.toString('utf8'));
    });
    body.on('end', () => {
      if (rewriter) { const rest = rewriter.flush(); if (rest) { res.write(rest); observe(rest); } }
      res.end();
    });
  });
}

function jsonErr(res, status, message, extraFields = {}) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message }, ...extraFields }));
}

/**
 * Every fundable balance across all three chains, for the startup line and
 * the live refresh. Each read is independent and advisory — one lagging RPC
 * drops its entry rather than blanking the whole line.
 */
async function snapshotBalances(client) {
  const out = [];
  const bals = await Promise.allSettled(
    FUNDING_ASSETS.map((a) => tokenBalance(client.connection, client.keypair.publicKey, a.mint)),
  );
  FUNDING_ASSETS.forEach((a, i) => {
    if (bals[i].status === 'fulfilled') {
      out.push({ symbol: a.symbol, ui: Number(bals[i].value.ui ?? 0), chain: 'solana' });
    }
  });
  const owner = client.evmAddress;
  if (owner) {
    await Promise.all(Object.entries(EVM_FUNDING_ASSETS).flatMap(([rail, assets]) => assets.map(async (a) => {
      try {
        const raw = await evmTokenBalance({ rpcUrl: evmRpcFor(rail), token: a.address, owner });
        out.push({ symbol: a.symbol, ui: Number(raw) / 10 ** a.decimals, chain: rail });
      } catch { /* advisory */ }
    })));
  }
  // Parallel reads land in racy order; sort so the printed line is stable
  // and diffs against the previous snapshot read cleanly.
  const rank = { solana: 0, base: 1, robinhood: 2 };
  return out.sort((a, b) => (rank[a.chain] ?? 9) - (rank[b.chain] ?? 9) || a.symbol.localeCompare(b.symbol));
}

/** Solana entries always show; EVM entries only once they hold something. */
function balanceLine(snap) {
  return snap
    .filter((b) => b.chain === 'solana' || b.ui > 0)
    .map((b) => `${b.ui} ${b.symbol}${b.chain !== 'solana' ? ` (${b.chain})` : ''}`)
    .join('  ·  ');
}

/**
 * When the zoo answers a chat completion as ONE JSON object but the harness
 * sent `stream: true`, honour the streaming contract ourselves — a JSON body
 * on an expected SSE socket reads as a dead connection (Cursor shows
 * "Reconnecting…", RETRIES, and every retry is a fresh payment). An upstream
 * that truly streams passes straight through relay(), untouched.
 */
function serveAsSse(res, data, upstream) {
  const headers = {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    // Tell any proxy in front of us (cloudflare quick tunnel, nginx) NOT to
    // buffer the stream — buffering reorders/merges tool_call frames an agent
    // parses incrementally.
    'x-accel-buffering': 'no',
    connection: 'keep-alive',
  };
  const settle = upstream?.headers?.get?.('x-payment-response');
  if (settle) headers['x-payment-response'] = settle;
  res.writeHead(200, headers);
  const base = {
    id: data.id, object: 'chat.completion.chunk', created: data.created, model: data.model,
  };
  const ev = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  for (const c of data.choices || []) {
    ev({ ...base, choices: [{ index: c.index ?? 0, delta: { role: 'assistant' }, finish_reason: null }] });
    if (c.message?.content) {
      ev({ ...base, choices: [{ index: c.index ?? 0, delta: { content: c.message.content }, finish_reason: null }] });
    }
    // Agent mode lives or dies here: a finish_reason of "tool_calls" with the
    // calls themselves dropped strands the harness mid-turn. Streaming spec:
    // tool_calls ride the delta with an index, arguments as a string chunk.
    if (Array.isArray(c.message?.tool_calls) && c.message.tool_calls.length) {
      ev({
        ...base,
        choices: [{
          index: c.index ?? 0,
          delta: {
            tool_calls: c.message.tool_calls.map((t, i) => ({
              index: i,
              id: t.id,
              type: t.type || 'function',
              function: { name: t.function?.name, arguments: t.function?.arguments ?? '' },
            })),
          },
          finish_reason: null,
        }],
      });
    }
    ev({ ...base, choices: [{ index: c.index ?? 0, delta: {}, finish_reason: c.finish_reason ?? 'stop' }], ...(data.usage ? { usage: data.usage } : {}) });
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

/**
 * Replay guard — a harness that cannot consume a response retries the SAME
 * body within seconds, and each retry used to be a fresh payment (observed:
 * six identical $0.06 settles for one Cursor message). An identical POST body
 * arriving within the window is served the cached completion, not re-paid.
 * Window is deliberately short: a genuinely new turn always differs.
 */
const REPLAY_TTL_MS = 30_000;
const replayCache = new Map(); // sha256(body+headers) -> { at, data, settle }
/**
 * The key MUST include the routing headers, not just the body: N shards asking
 * the SAME question of N DIFFERENT bound corpora send byte-identical bodies and
 * differ only in X-HRR-Context. Wrong answers attributed to the wrong corpus is
 * a far worse failure than the double-billing this cache exists to prevent.
 */
const REPLAY_KEY_HEADERS = ['x-hrr-context', 'x-hrr-top-k', 'x-hrr-gate', 'x-openzoo-namespace'];

function replayKey(bodyBuf, headers = {}) {
  const h = crypto.createHash('sha256').update(bodyBuf);
  for (const name of REPLAY_KEY_HEADERS) {
    const v = headers[name];
    if (v) h.update(`\n${name}:${v}`);
  }
  return h.digest('hex');
}
function replayGet(key) {
  const hit = replayCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > REPLAY_TTL_MS) { replayCache.delete(key); return null; }
  return hit;
}
function replayPut(key, data, settle) {
  replayCache.set(key, { at: Date.now(), data, settle });
  if (replayCache.size > 50) {
    const oldest = [...replayCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) replayCache.delete(oldest[0]);
  }
}

/**
 * `requireToken` / `sessionMaxUsd` are TUNNEL MODE (see lib/tunnel.js): once the
 * proxy is reachable from the internet, the api key stops being decorative and
 * becomes the only thing between a stranger and your wallet. Both are off by
 * default, so localhost behaviour is unchanged.
 */
export async function startProxy({ silent = false, requireToken = null, sessionMaxUsd = null, autoTunnel = false } = {}) {
  let client = new PayClient();
  const currentWallet = walletReloader(client, { file: client.walletPath, load: () => new PayClient(loadOrCreateWallet({ create: false })) });
  // HOUSE OUTAGE GATE. Measured 2026-09-01: KISS payments settled on chain
  // (tx 3rwy5z…) and the gateway still answered 402 because ITS upstream
  // (OpenRouter) was out of credits. Paying again buys nothing, and the
  // "wallet underfunded" copy blamed the user's burner. When the paid 402 says
  // upstream credits, stop paying for a minute and say what is actually wrong.
  // Keyed by model: an OpenRouter outage must not gate a door-only id like
  // bare grok-4.6 that never touches OpenRouter.
  const upstreamOutage_ = new Map(); // model -> { until, msg }
  const outageKey = (init) => { try { return String(JSON.parse(String(init?.body || '{}')).model || ''); } catch { return ''; } };
  const upstreamOutage = (body) => {
    const m = String(body?.error?.message || body?.message || '');
    const src = String(body?.error?.metadata?.limit_source || '');
    return /openrouter_credits/i.test(src) || /insufficient credits/i.test(m);
  };
  const log = silent ? () => {} : (...a) => console.log(...a);
  // ALWAYS-ON, BUT NEVER INTO A HARNESS'S TERMINAL. `silent` means another
  // process (openzoo claude, the editor launcher) owns stdio — printing request
  // lines / payment receipts there corrupts that program's output. When silent,
  // route this channel to a log file instead; only print when we own the console.
  const restored = loadSessionSpend();
  let paidCalls = restored.paidCalls;
  let sayFile = null;
  if (silent) {
    try {
      sayFile = path.join(os.homedir(), '.openzoo', 'proxy.log');
      mkdirSync(path.dirname(sayFile), { recursive: true });
    } catch { sayFile = null; }
  }
  const say = (...a) => {
    const line = a.join(' ');
    if (sayFile) { try { appendFileSync(sayFile, line + '\n'); return; } catch { /* fall through */ } }
    console.log(line);
  };
  let sessionSpent = restored.spentUsd;
  let lastQuoteUsd = null;
  let sessionCogs = restored.cogsUsd;
  let sessionDirect = restored.directUsd;
  let comparedSpent = restored.comparison?.spentUsd ?? 0, comparedDirect = restored.comparison?.directUsd ?? 0, comparedCalls = restored.comparison?.calls ?? 0;
  let verifiedCharged = restored.billing?.chargedUsd ?? 0, verifiedCalls = restored.billing?.calls ?? 0;
  const ledger = receiptLedger(sessionSpendFile() + '.receipts.json', { billing: restored.billing, comparison: restored.comparison });
  const applyLedger = ({billing, comparison}) => {
    verifiedCharged = billing.chargedUsd; verifiedCalls = billing.calls;
    comparedSpent = comparison.spentUsd; comparedDirect = comparison.directUsd; comparedCalls = comparison.calls;
  };
  applyLedger(ledger.totals());
  const rememberSpend = () => {
    saveSessionSpend({ spentUsd: sessionSpent, cogsUsd: sessionCogs, directUsd: sessionDirect, paidCalls, billing: { chargedUsd: verifiedCharged, calls: verifiedCalls }, comparison: { spentUsd: comparedSpent, directUsd: comparedDirect, calls: comparedCalls } });
  };
  if (restored.ok && (sessionSpent > 0 || paidCalls > 0)) {
    say(`session restored: $${sessionSpent.toFixed(6)} · ${paidCalls} paid call${paidCalls === 1 ? '' : 's'}`);
  }
  process.on('exit', rememberSpend);
  const noteQuote = (x) => {
    const billed = Number(x?.billedUsd);
    if (!Number.isFinite(billed) || billed < 0) return;
    const n = Number(x?.race || x?.race_n || 1);
    lastQuoteUsd = n > 1 ? billed / n : billed;
  };
  let tunnelSpent = 0;
  // Last `from -> to` model rewrite we announced. The override applies to EVERY
  // paid request, and saying so on every one buries the payment lines it sits
  // next to; the user needs to know once, when it changes.
  let saidOverride = null;
  // Live balance refresh state — the real implementation is assigned in the
  // banner section below; the handler only ever calls scheduleRefresh().
  let lastSnap = null;
  let refreshBalances = async () => {};
  let refreshPending = false;
  const scheduleRefresh = (ms) => {
    if (refreshPending) return;
    refreshPending = true;
    const t = setTimeout(async () => { refreshPending = false; await refreshBalances(); }, ms);
    t.unref?.();
  };
  // Set once cloudflared is up (see below). Gating keys off the REQUEST's
  // origin, not off whether the URL exists yet, so there is no startup window
  // where public traffic slips through ungated.
  let tunnelGate = null;
  // How many chat requests actually ARRIVED. The single number that answers
  // "is the editor really routing through us?"
  let servedRequests = 0;
  // ACTUAL UPSTREAM SPEND, FROM THE PROVIDER — not our estimate of it.
  // OpenRouter returns `usage.cost` on every completion; per-call cost is the
  // only figure attributable to THIS proxy.
  let sessionActual = 0;
  let actualCalls = 0;
  // billed for ONLY those calls whose real cost we learned — the honest
  // numerator for markupX.
  let billedWithActual = 0;
  // CREDIT, CACHED. Refreshed every few seconds and served stale in between —
  // a status line must never add latency to the thing it is describing.
  let creditUsd = null;
  let creditAt = 0;
  let lastPrices = {};
  let pricesAt = 0;
  // WALLET BALANCE, CACHED LIKE CREDIT.
  //
  // The HUD showed one number — cumulative spend — and a user read it as their
  // balance: "$13.86" beside a wallet holding $0.18, then every call 402'd
  // "underfunded" and nothing on screen explained why. Spend is a total to
  // date; the wallet is what is left. Both, labelled, or neither is legible.
  //
  // Never awaited on the /v1/info path: this quotes the gateway and reads
  // chain balances, and the statusline gives it 1s. Serve last-known, refresh
  // behind it — the same contract refreshCredit() keeps.
  let walletUsd = null;
  let walletAt = 0;
  const walletStatus = liveBalance(async () => {
    const readingClient = client;
    const snap = await snapshotBalances(readingClient);
    if (readingClient !== client) throw new Error("Wallet changed during balance read");
    if (!snap.length) throw new Error('Balances unavailable');
    const previous = new Map((lastSnap || []).map(b => [`${b.chain}:${b.symbol}`, b]));
    for (const b of snap) {
      const old = previous.get(`${b.chain}:${b.symbol}`);
      if (b.ui > (old?.ui ?? 0)) { resetBalanceCache(); resetRailMemory(); }
      previous.set(`${b.chain}:${b.symbol}`, b);
    }
    lastSnap = [...previous.values()];
    return priceHoldings(lastSnap, lastPrices).chainUsd;
  });
  const creditStatus = liveBalance(() => creditBalance(client));
  const refreshWallet = async (force = false) => {
    const readingClient = client;
    const value = await walletStatus.refresh(force);
    if (readingClient !== client) return walletUsd;
    walletUsd = value;
    walletAt = walletStatus.checkedAt;
    return walletUsd;
  };
  const refreshCredit = async (force = false) => {
    const readingClient = client;
    const value = await creditStatus.refresh(force);
    if (readingClient !== client) return creditUsd;
    creditUsd = value;
    creditAt = creditStatus.checkedAt;
    return creditUsd;
  };
  let pricesInflight = null;
  const refreshPrices = async () => {
    if (Date.now() - pricesAt < 60000) return lastPrices;
    if (!pricesInflight) {
      pricesAt = Date.now();
      pricesInflight = quotedPrices().then(prices => { lastPrices = prices; })
        .catch(() => {}).finally(() => { pricesInflight = null; });
    }
    await pricesInflight;
    return lastPrices;
  };
  const walletMoney = () => priceHoldings(lastSnap || [], lastPrices);
  let tunnelError = null;

  const reloadWallet = () => {
    const next = currentWallet();
    if (next !== client) {
      client = next;
      resetBalanceCache(); resetRailMemory();
      walletStatus.reset(); creditStatus.reset();
      lastSnap = null; walletUsd = creditUsd = null; walletAt = creditAt = 0;
      say(`wallet replaced · now using Solana ${client.address} · Base ${client.evmAddress}`);
      refreshWallet(true); refreshCredit(true);
    }
    return client;
  };
  const server = http.createServer(async (req, res) => {
    // Every request keeps one client even if the file changes mid-response.
    let client;
    try { client = reloadWallet(); } catch (error) { jsonErr(res, 503, error.message); return; }
    // MCP on the SAME port as the proxy. One `npx openzoo` gives a harness
    // both surfaces: point base_url at /v1, or add /mcp for tools.
    if (req.method === 'GET' && (req.url || '').split('?')[0] === '/v1/session') {
      // NEVER await fly.dev. Serve last-known; refreshCredit() is
      // fire-and-forget so HUD "continue" cannot sit on HTTP 000.
      refreshCredit().catch(() => {});
      refreshPrices();
      const money = walletMoney();
      res.writeHead(200, { 'content-type': 'application/json' });
      const version = packageVersion();
      res.end(JSON.stringify({
        version, runtimeVersion: version,
        spentUsd: sessionSpent, cogsUsd: sessionCogs, directUsd: sessionDirect, paidCalls,
        creditUsd, chainUsd: money.chainUsd, lastQuoteUsd,
      }));
      return;
    }

    // Public addresses only — never the private key. Exists so a caller can
    // print REAL funding instructions inline.
    if (req.method === 'GET' && (req.url || '').split('?')[0] === '/v1/wallet') {
      refreshCredit().catch(() => {});
      refreshPrices();
      const money = walletMoney();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        solana: client.address,
        evm: client.evmAddress,
        funding: fundingLine(client.address),
        balances: balanceLine(lastSnap || []) || null,
        funded: (lastSnap || []).some((b) => b.ui > 0),
        creditUsd,
        chainUsd: money.chainUsd,
        holdings: money.holdings,
      }));
      return;
    }

    if (req.method === 'GET' && (req.url || '').split('?')[0] === '/v1/funding') {
      await Promise.all([refreshCredit(true), refreshWallet(true), refreshBalances()]);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ creditUsd, walletUsd, creditCheckedAt: creditAt || null, walletCheckedAt: walletAt || null }));
      return;
    }

    if ((req.url || '').split('?')[0] === '/mcp') {
      try {
        const { handleMcpRequest } = await import('./mcphttp.js');
        await handleMcpRequest(req, res);
      } catch (err) {
        jsonErr(res, 500, `openzoo mcp error: ${err.message}`);
      }
      return;
    }

    // THE CUTESY GUI. Local browsers hitting GET / get a little chat app.
    // Tunnel traffic (cf headers) keeps the JSON discovery below.
    {
      const p0 = (req.url || '').split('?')[0];
      const local = !(req.headers['cf-connecting-ip'] || req.headers['cf-ray']);
      if (local && req.method === 'GET' && (p0 === '/' || p0 === '/gui')) {
        try {
          const html = readFileSync(new URL('./gui.html', import.meta.url), 'utf8');
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(html);
          return;
        } catch { /* fall through to proxy behavior if the file is missing */ }
      }
    }

    const normalized = normalizePath(req.url);
    if (normalized !== req.url) {
      log(`path ${req.url} -> ${normalized} (base_url already ends in /v1)`);
      req.url = normalized;
    }
    const url = `${config.apiBase}${req.url}`;
    // Requests that arrived over the public quick-tunnel URL carry cloudflared's
    // headers; nothing dialing 127.0.0.1 directly does. That distinction is what
    // lets localhost stay keyless while the SAME port is safely public.
    const viaTunnel = !requireToken
      && Boolean(req.headers['cf-connecting-ip'] || req.headers['cf-ray']);
    // Auth first: refuse before reading a body, forwarding, quoting or paying.
    if (requireToken) {
      const got = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      if (got !== requireToken) {
        log(`tunnel: 401 ${req.method} ${req.url} from ${req.socket.remoteAddress}`);
        jsonErr(res, 401, 'unauthorized: this openzoo tunnel requires the api key printed at startup');
        return;
      }
      if (sessionMaxUsd != null && sessionSpent >= sessionMaxUsd) {
        jsonErr(res, 402, `openzoo tunnel session cap reached ($${sessionMaxUsd}) — restart the tunnel or raise OPENZOO_TUNNEL_MAX_USD`);
        return;
      }
    }
    // ROUTING TRUTH, SERVED FROM WHATEVER URL YOU REACHED US ON. Free and
    // unauthenticated: discovery must never be the thing that is gated.
    {
      const p0 = (req.url || '').split('?')[0];
      if (req.method === 'GET' && (p0 === '/v1/info' || p0 === '/info')) {
        refreshCredit();
        refreshWallet();
        const self = viaTunnel && tunnelGate?.publicUrl
          ? `${tunnelGate.publicUrl}/v1`
          : `http://localhost:${config.port}/v1`;
        res.writeHead(200, {
          'content-type': 'application/json',
          'access-control-allow-origin': '*',
        });
        const ozVersion = packageVersion();
        res.end(JSON.stringify({
          youAreTalkingTo: 'openzoo proxy',
          version: ozVersion,
          runtimeVersion: ozVersion,
          solana: client.address,
          evm: client.evmAddress,
          yourEndpoint: self,
          reachedVia: viaTunnel ? 'public tunnel' : 'localhost',
          publicTunnel: tunnelGate?.publicUrl ? `${tunnelGate.publicUrl}/v1` : null,
          servedRequests,
          // SPENT-TO-DATE, not a balance: restored from ~/.openzoo/session.json at
          // startup, so it spans every session on this machine.
          spendUsd: sessionSpent,
          spendScope: 'all-time on this machine',
          // WHAT IS LEFT to pay with. null while the first read is in flight.
          walletUsd,
          creditUsd,
          // WHAT THE SAME CALLS WOULD HAVE COST DIRECT. Spend on its own is a
          // bill; spend beside the counterfactual is the product.
          billing: { chargedUsd: verifiedCharged, calls: verifiedCalls, scope: "saved verified receipts" },
          comparison: { spentUsd: comparedSpent, directUsd: comparedDirect, calls: comparedCalls },
          directUsd: sessionDirect,
          savedUsd: Math.max(0, sessionDirect - sessionSpent),
          savingX: sessionSpent > 0 ? Number((sessionDirect / sessionSpent).toFixed(4)) : null,
          paidCalls,
          // WHAT THE INFERENCE ACTUALLY COST, as reported by the provider on
          // each completion (`usage.cost`). `margin` is the honest gross.
          actual: {
            calls: actualCalls,
            upstreamUsd: Number(sessionActual.toFixed(6)),
            billedUsd: Number(billedWithActual.toFixed(6)),
            marginUsd: Number((billedWithActual - sessionActual).toFixed(6)),
            markupX: sessionActual > 0 ? Number((billedWithActual / sessionActual).toFixed(2)) : null,
          },
          mcp: `${self.replace(/\/v1$/, '')}/mcp`,
          upstream: config.apiBase,
          payment: 'x402 per request from the operator\'s local burner wallet - no API key, no account',
          auth: viaTunnel
            ? 'this public URL requires the configured oz_… bearer for memory and inference; /v1/models is public'
            : 'localhost is keyless',
          shim: 'pure passthrough — request bodies are forwarded byte-for-byte; all message/model handling is on the backend',
          tools: ['zoo_bind', 'zoo_ask', 'zoo_status', 'zoo_models', 'zoo_wallet', 'zoo_contexts'],
          docs: 'https://openzoo.fun',
        }, null, 2));
        return;
      }
    }

    if (viaTunnel) {
      const got = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      // Only the configured token authorizes signing with the operator's wallet.
      const authed = Boolean(tunnelGate?.token) && got === tunnelGate.token;
      const p = (req.url || '').split('?')[0];
      // DISCOVERY IS FREE. Reads that cost nothing and leak nothing go through
      // without the key; money paths stay gated.
      if (!authed) {
        if (req.method === 'GET' && (p === '/' || p === '/v1' || p === '/v1/info')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            name: 'openzoo proxy (public tunnel)',
            what: 'OpenAI-compatible pay-per-call proxy — the operator\'s wallet pays per request via x402; no account, no signup.',
            authentication: 'All POST endpoints require `Authorization: Bearer <api key>`. The key is printed in the operator\'s terminal at proxy startup — ask them for it. It is NOT guessable.',
            endpoints: {
              'GET /v1/models': 'model catalog with pricing + context_length — no key needed',
              'GET /v1/models/{id}': 'single-model probe — no key needed',
              'POST /v1/chat/completions': 'chat (streaming supported) — key required',
            },
            docs: 'https://openzoo.fun · https://www.npmjs.com/package/openzoo',
          }, null, 2));
          return;
        }
        // Binding COSTS NOTHING — no 402, no wallet, no settlement. The money
        // paths below stay gated; the worst a stranger can do here is spend
        // the sidecar's disk.
        const freeRead = req.method === 'GET' && (p === '/v1/models' || p.startsWith('/v1/models/'));
        if (!freeRead) {
          log(`public url: 401 ${req.method} ${req.url}`);
          jsonErr(res, 401, 'unauthorized: this openzoo public URL requires the api key printed at the operator\'s proxy startup — GET / for discovery, GET /v1/models is open');
          return;
        }
      }
      if (authed && tunnelSpent >= tunnelGate.sessionMaxUsd) {
        jsonErr(res, 402, `openzoo public-URL session cap reached ($${tunnelGate.sessionMaxUsd}) — restart the proxy or raise OPENZOO_TUNNEL_MAX_USD`);
        return;
      }
    }
    let bodyBuf;
    try {
      bodyBuf = await readBody(req);
    } catch {
      jsonErr(res, 400, 'bad request body');
      return;
    }

    const rawPath = (req.url || '').split('?')[0];
    // Paid inference paths: chat completions, Anthropic messages, Responses.
    // The BODY IS NOT TOUCHED — the parse below is read-only, to learn the
    // client's streaming intent for the JSON→SSE compatibility path.
    const isChat = req.method === 'POST' && rawPath.includes('/chat/completions');
    const isResponses = req.method === 'POST' && /\/responses$/.test(rawPath);
    const isPaidPost = req.method === 'POST'
      && /\/(chat\/completions|completions|messages|responses)$/.test(rawPath);
    let wantsStream = false;
    // Flat-name → {namespace, name} for this request's Responses tools; set
    // only when the body was flattened, so the reply can be un-flattened.
    let nsMap = null;
    // RECEIPTS ARE OPT-OUT. `disableStats: true` in the body (or the
    // x-openzoo-disable-stats header) means this caller does not want the x402
    // block, so we neither attach our settle proof nor pass the gateway's
    // receipt through. The field is deliberately FORWARDED, not stripped: the
    // gateway reads it too and drops its own half. Absent/false keeps today's
    // behaviour, because our own spend line reads that block.
    let statsOff = false;
    if (isPaidPost) {
      try {
        const b = JSON.parse(bodyBuf.toString('utf8'));
        const h = req.headers['x-openzoo-disable-stats'];
        const truthy = (v) => v === true || v === 'true' || v === '1' || v === 1;
        statsOff = truthy(b?.disableStats) || truthy(Array.isArray(h) ? h[0] : h);
      } catch { /* not JSON */ }
    }
    if (isPaidPost) {
      servedRequests += 1;
      say(`\n<- request #${servedRequests} from ${(req.headers['user-agent'] || 'unknown').slice(0, 40)}`);
      try { wantsStream = JSON.parse(bodyBuf.toString('utf8'))?.stream === true; } catch { /* not JSON */ }
      // `/model <name>` IS A COMMAND, NOT A QUESTION.
      //
      // A user typed `/model fable-5` into ChatGPT desktop (Codex side, pointed
      // here). The app has no such command, so it sent the line to the model as
      // an ordinary turn — which then spent six minutes and real money shelling
      // around the gateway trying to work out what was being asked, and the
      // model never changed. Answer it here instead: no upstream call, no 402,
      // no payment, and the choice is remembered in ~/.openzoo/model so it
      // outlives the proxy. Must sit AHEAD of the replay key and the pay path.
      try {
        const parsed = JSON.parse(bodyBuf.toString('utf8'));
        const cmd = parsed ? detectModelCommand(parsed) : null;
        if (cmd) {
          let ids = [];
          try { ids = await catalogIdsCached(`${config.apiBase}/v1/models`, upstreamHeaders(req)); } catch { /* offline: applyModelCommand takes the id as typed */ }
          const chatKey = chatKeyFrom(req.headers, parsed);
          const out = applyModelCommand(cmd.arg, ids, undefined, chatKey);
          say(`   /model ${cmd.arg || '(status)'} — answered locally, nothing paid${chatKey ? ` (chat ${chatKey.slice(0, 8)})` : ''}`);
          if (out.changed) saidOverride = null;
          serveModelCommand(res, {
            rawPath, stream: wantsStream, text: out.text, model: out.model, serveAsSse,
          });
          return;
        }
        // THE OVERRIDE ITSELF. Applied before the replay key so a switched
        // model is a different cache entry, and before pay so the 402 is quoted
        // for the model that will actually answer.
        // Per-chat first, machine default second — two ChatGPT windows hold
        // two different models because Codex keys each by thread-id.
        const override = readOverrideFor(chatKeyFrom(req.headers, parsed));
        if (override && parsed && typeof parsed.model === 'string' && parsed.model !== override) {
          const pair = `${parsed.model} -> ${override}`;
          if (saidOverride !== pair) { say(`   model override: ${pair}`); saidOverride = pair; }
          parsed.model = override;
          bodyBuf = Buffer.from(JSON.stringify(parsed));
        }
      } catch { /* not JSON */ }
      // UNOPENROUTER THE MODEL ID before anything downstream sees the body —
      // the replay key, the outage gate, the wire. A vendor-prefixed
      // OpenRouter spelling becomes the bare id the doors serve when the
      // catalog lists it (OPENZOO_UNOPENROUTER=1 forces it, =0 disables).
      // This is the one place the body is rewritten; see models.js.
      try {
        const parsed = JSON.parse(bodyBuf.toString('utf8'));
        if (parsed && typeof parsed.model === 'string') {
          let ids = [];
          try { ids = await catalogIdsCached(`${config.apiBase}/v1/models`, upstreamHeaders(req)); } catch { /* catalog unreachable: only the forced mode rewrites */ }
          const bare = unopenrouter(parsed.model, ids);
          if (bare) {
            say(`   model ${parsed.model} -> ${bare} (bare id: doors, not OpenRouter)`);
            parsed.model = bare;
            bodyBuf = Buffer.from(JSON.stringify(parsed));
          }
        }
      } catch { /* not JSON */ }
      // RESPONSES TOOL GROUPS vs HOUSE DOORS. Codex sends `namespace` tool
      // groups + `web_search`; abliterated-model* rejects both with a PAID
      // 400 `invalid_tools`. Flatten before the wire for models known to
      // need it (catalog house doors, or learned from a prior 400 below).
      if (isResponses) {
        try {
          const parsed = JSON.parse(bodyBuf.toString('utf8'));
          if (parsed && wantsFlatTools(parsed.model)) {
            const flat = flattenResponsesTools(parsed);
            if (flat.map) {
              nsMap = flat.map;
              bodyBuf = Buffer.from(JSON.stringify(flat.body));
              say(`   tools flattened for ${parsed.model}: ${flat.map.size} namespaced → function${flat.dropped.length ? `, dropped ${flat.dropped.join(', ')}` : ''}`);
            }
          }
        } catch { /* not JSON */ }
      }
    }

    // Identical/near-identical Bash/grep: do not pay or execute more than twice.
    // After a compile artifact (.so), further declare_id greps stop.
    if (isChat) {
      try {
        const loopBody = JSON.parse(bodyBuf.toString('utf8'));
        const sid = req.headers['x-claude-code-session-id']
          || req.headers['x-session-id']
          || req.headers['x-claude-session-id']
          || req.headers['x-openzoo-namespace']
          || '__default__';
        const cmd = extractLastBashCommand(loopBody.messages);
        const out = extractLastBashStdout(loopBody.messages);
        if (cmd && out) bashLoops.rememberStdout(sid, cmd, out);
        if (hasCompileArtifact(loopBody.messages)) bashLoops.markArtifact(sid);
        if (cmd) {
          const tiny = Number(loopBody.max_tokens) > 0 && Number(loopBody.max_tokens) <= 32;
          const verdict = bashLoops.decide(sid, cmd, { messages: loopBody.messages, stdout: out });
          if (verdict.stop) {
            const text = tiny ? 'no' : (verdict.text || bashStopText(verdict.stdout, verdict.reason));
            say(`bash-loop stop (${verdict.reason || 'repeat'}) — not re-paid: ${String(cmd).slice(0, 80)}`);
            const data = {
              id: `chatcmpl-loopstop-${Date.now()}`,
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: loopBody.model || 'openzoo',
              choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
            };
            if (wantsStream) { serveAsSse(res, data, null); return; }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(data));
            return;
          }
          if (tiny) bashLoops.note(sid, cmd);
        }
      } catch { /* loop guard must never break a call */ }
    }
    // Retry of a body we answered seconds ago? Serve the cached completion —
    // never pay twice for a harness's reconnect loop. Chat-completions JSON
    // only: it is the one shape we know how to re-emit (including as SSE).
    const rKey = isChat ? replayKey(bodyBuf, req.headers) : null;
    if (rKey) {
      const hit = replayGet(rKey);
      if (hit) {
        log('identical request within 30s — served the cached completion, NOT re-paid');
        if (wantsStream) { serveAsSse(res, hit.data, null); return; }
        const h = { 'content-type': 'application/json' };
        if (hit.settle) h['x-payment-response'] = hit.settle;
        res.writeHead(200, h);
        res.end(JSON.stringify(hit.data));
        return;
      }
    }
    let init = { method: req.method, headers: upstreamHeaders(req) };
    if (req.method !== 'GET' && req.method !== 'HEAD') init.body = bodyBuf;

    // Harnesses validate their configured model BEFORE ever POSTing — some
    // list /v1/models, some probe /v1/models/<id>. Both must succeed for the
    // alias ids the launchers write into configs.
    const path = (req.url || '').split('?')[0];
    if (req.method === 'GET' && path === '/v1/models') {
      // Catalog is chrome, not a paid call. Paying the list would put a 402
      // round trip and a balance read in front of first paint.
      try {
        const response = await fetchHeaders(url, init);
        if (response.ok) {
          const payload = await response.json();
          // Quoteable catalog only: no :batch twins, no $0 rows, no clones.
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(modelsListForRequest(payload, req.headers)));
          return;
        }
        await response.text().catch(() => {});
      } catch { /* gateway 402/down — serve aliases so chrome still paints */ }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(modelsListForRequest({ object: 'list', data: [] }, req.headers)));
      return;
    }
    const probe = req.method === 'GET' && /^\/v1\/models\/(.+)$/.exec(path);
    if (probe) {
      const wanted = decodeURIComponent(probe[1]);
      if (isHarnessAliasId(wanted)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: wanted, object: 'model', owned_by: 'openzoo-alias' }));
        return;
      }
      // FUZZY, LIKE THE REST OF THE PIPELINE. The gateway already
      // similarity-rewrites whatever model id lands in a POST body — but a
      // harness never gets that far, because it validates the id CLIENT-SIDE
      // with this exact probe first. Answering 200 only for a hand-typed
      // alias list meant `/model deepseek pro` and `/model
      // deepseek-ai/deepseek-v4-pro` were both refused at the door while the
      // backend would have served either happily. The door must be exactly as
      // forgiving as the room behind it.
      try {
        const ids = await catalogIdsCached(url.replace(/\/v1\/models\/.*$/, '/v1/models'), init.headers);
        if (ids.includes(wanted)) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: wanted, object: 'model' }));
          return;
        }
        const resolved = resolveModel(wanted, ids);
        if (resolved) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: wanted, object: 'model', owned_by: 'openzoo-alias', served_by: resolved }));
          return;
        }
      } catch { /* catalog unreachable — fall through to the paid path below */ }
    }

    try {
      // OUTAGE FALLBACK. OpenRouter dry does not have to mean dead bots: the
      // x402 door for bare grok-4.6 settles cogs on chain and never touches
      // OpenRouter. When a model is gated (or comes back "Insufficient
      // credits" below), the same request goes out once more on the fallback.
      // NEVER SWAP THE CALLER'S MODEL. This defaulted to `grok-4.6`, so an
      // outage on the model you picked silently bought a DIFFERENT model —
      // `/model abliterated` and `/model fable-5.1` both reported `x402 door
      // for grok-4.6 failed`, an error naming a model the caller never chose,
      // while billing them for an answer from that other model. Empty by
      // default: every swap below is guarded by `if (FALLBACK_MODEL && …)`, so
      // this one line turns them all off and the real error surfaces against
      // the model that was actually requested. Set OPENZOO_OUTAGE_FALLBACK
      // explicitly to opt back in.
      const FALLBACK_MODEL = String(process.env.OPENZOO_OUTAGE_FALLBACK || '');
      const withModel = (i, model) => {
        try { const b = JSON.parse(String(i.body || '{}')); b.model = model; return { ...i, body: JSON.stringify(b) }; } catch { return i; }
      };
      let usedFallback = false;
      {
        const gate = upstreamOutage_.get(outageKey(init));
        if (gate && Date.now() < gate.until) {
          if (FALLBACK_MODEL && outageKey(init) !== FALLBACK_MODEL) {
            log(`upstream outage: ${outageKey(init)} gated -> ${FALLBACK_MODEL}`);
            init = withModel(init, FALLBACK_MODEL);
            usedFallback = true;
          } else {
            log(`upstream outage: not paying (gate) model=${outageKey(init)}`);
            jsonErr(res, 503, gate.msg);
            return;
          }
        }
      }
      let result = await client.fetch(url, init);
      // Paid, then the gateway said its upstream is out of credits: gate this
      // model for 60s and buy the same completion from the door instead.
      if (result.paid && result.response?.status === 402 && !usedFallback && FALLBACK_MODEL && outageKey(init) !== FALLBACK_MODEL) {
        let q402 = null;
        try { q402 = await result.response.clone().json(); } catch { q402 = null; }
        if (upstreamOutage(q402)) {
          const tx = q402?.x402?.settle?.transaction || result.receipt?.tx || '';
          const msg = `openzoo gateway upstream is out of credits (OpenRouter: "Insufficient credits") for ${outageKey(init)}; that payment${tx ? ` (tx ${tx})` : ''} is credited back by the gateway. Routing to ${FALLBACK_MODEL} (x402 door) for 60s.`;
          upstreamOutage_.set(outageKey(init), { until: Date.now() + 60_000, msg });
          log(`upstream outage: ${outageKey(init)} -> ${FALLBACK_MODEL}`);
          init = withModel(init, FALLBACK_MODEL);
          usedFallback = true;
          result = await client.fetch(url, init);
        }
      }
      // A 5xx IS NOT A REASON TO CHANGE THE MODEL. An earlier build routed any
      // gateway 5xx to OPENZOO_OUTAGE_FALLBACK and gated the model 60s. That
      // was wrong twice over: `/model fable-5.1` then reported `x402 door for
      // grok-4.6 failed`, so the caller read an error for a model they never
      // picked, and a silent substitution bills them for a DIFFERENT model's
      // answer than the one they chose and are reading. When the requested
      // model's door is down, say so about THAT model and let the caller
      // decide. Only the 402 "insufficient credits" branch above still
      // reroutes, because there the gateway itself refunds and the request
      // was never served at all.
      const RETRYABLE_5XX = new Set([500, 502, 503, 504]);
      if (RETRYABLE_5XX.has(result.response?.status)) {
        let detail = '';
        try { const j = await result.response.clone().json(); detail = String(j?.error?.message || j?.error || '').slice(0, 300); } catch { /* opaque 5xx */ }
        log(`upstream ${result.response.status} for ${outageKey(init)}${detail ? `: ${detail}` : ''} — surfacing as-is, model NOT swapped`);
        // "no door quoted <model>: … wrong asset/rail (base)" is a DOOR-SIDE
        // quote failure, and measurement says it is TRANSIENT — not an empty
        // wallet and not a dead model. 2026-09-13, five minutes apart on the
        // same funded wallet: grok-4.6, deepseek-v4-flash and claude-fable-5-1
        // all 502'd at 264.68 USDC, then all returned 200 at 259.00 USDC. The
        // balance went DOWN across the recovery, so funding was never the
        // variable. Do NOT print fund-me copy here — that sends a caller with
        // $260 to a top-up page. Just name the model they asked for and say
        // the door failed to quote, so a retry is the obvious next move.
        if (/no door quoted|wrong asset\/rail/i.test(detail)) {
          const msg = `${outageKey(init)}: the x402 door failed to quote this model, so the request never reached it and nothing was charged. This is usually transient — retry in a minute. Gateway said: ${detail}`;
          jsonErr(res, 503, msg);
          return;
        }
      }
      // A PAID 400 `invalid_tools` on a Responses body we did not flatten:
      // this model is a function-tools-only door we had not learned yet.
      // Flatten, remember it, and buy the turn once more — one billed miss
      // instead of every turn for the rest of the session.
      if (isResponses && !nsMap && result.response?.status === 400) {
        let e400 = null;
        try { e400 = await result.response.clone().json(); } catch { e400 = null; }
        if (isInvalidToolsError(e400)) {
          let flat = null;
          try { flat = flattenResponsesTools(JSON.parse(String(init.body || '{}'))); } catch { flat = null; }
          if (flat?.map) {
            flattenLearned.add(outageKey(init));
            nsMap = flat.map;
            init = { ...init, body: JSON.stringify(flat.body) };
            say(`   invalid_tools from ${outageKey(init)} — flattened ${flat.map.size} namespaced tools${flat.dropped.length ? `, dropped ${flat.dropped.join(', ')}` : ''}; retrying`);
            result = await client.fetch(url, init);
          }
        }
      }
      const { response, paid, receipt, accept } = result;
      if (paid && receipt) {
        if (receipt.ok && typeof receipt.billedUsd === 'number') {
          sessionSpent += receipt.billedUsd;
          sessionCogs += receiptUsedCogs(receipt);
          noteQuote(receipt);
          sessionDirect += receiptDirectUsd(receipt);
          // The public-URL ceiling meters only public-origin spend — your own
          // local calls never eat into it.
          if (viaTunnel) tunnelSpent += receipt.billedUsd;
        }
        const line = receipt.ok ? receipt.line : `paid retry -> HTTP ${receipt.status}`;
        if (requireToken) say(`${line}  ·  session $${sessionSpent.toFixed(6)}`);
        else if (viaTunnel) say(`${line}  ·  public-url session $${tunnelSpent.toFixed(6)}`);
        else say(line);
        // ALWAYS-ON SPEND, TUI-SAFE: running total in the terminal TITLE via
        // an OSC escape, never in a TUI's content.
        if (receipt.ok && typeof receipt.billedUsd === 'number') { paidCalls += 1; }
        if (receipt.ok && typeof receipt.billedUsd === 'number') rememberSpend();
        if (sayFile) {
          try { process.stderr.write(`]0;openzoo ◝ $${sessionSpent.toFixed(4)} · ${paidCalls} call${paidCalls === 1 ? '' : 's'}`); } catch { /* no tty */ }
        }
        scheduleRefresh(4000); // settlement lands on-chain in a few seconds
      }
      const requestReceiptId = crypto.randomUUID();
      let accounted = paid && receipt?.ok && typeof receipt.billedUsd === 'number' ? receipt.billedUsd : 0;
      let counted = paid && receipt?.ok && typeof receipt.billedUsd === 'number';
      let finalX = {}, finalUsage = {}, comparison = null, actualPair = null, verified = null;
      const meterFinal = (x = {}) => {
        const { usage, ...fields } = x;
        finalX = { ...finalX, ...fields };
        finalUsage = { ...finalUsage, ...usage };
        const final = finalBilling(finalX, finalUsage);
        if (final.charged === null) return;
        if (verified === null) verifiedCalls++;
        verifiedCharged += final.charged - (verified ?? 0);
        verified = final.charged;
        const delta = final.charged - accounted;
        sessionSpent += delta;
        if (viaTunnel) tunnelSpent += delta;
        if (!counted) { paidCalls++; counted = true; }
        accounted = final.charged;
        if (comparison) { comparedSpent -= comparison.charged; comparedDirect -= comparison.direct; comparedCalls--; comparison = null; }
        if (final.direct !== null) {
          comparison = final;
          comparedSpent += final.charged; comparedDirect += final.direct; comparedCalls++;
        }
        if (actualPair) { sessionActual -= actualPair.upstream; billedWithActual -= actualPair.charged; actualCalls--; }
        actualPair = final.upstream === null ? null : final;
        if (actualPair) { sessionActual += final.upstream; billedWithActual += final.charged; actualCalls++; }
        applyLedger(ledger.record(finalX.settle?.transaction || finalX._responseId || receipt?.tx || requestReceiptId, final));
        rememberSpend();
        log(`final billing: charged $${final.charged.toFixed(6)} · upstream ${final.upstream === null ? 'unreported' : '$' + final.upstream.toFixed(6)} · direct ${final.direct === null ? 'unreported' : '$' + final.direct.toFixed(6)}`);
      };
      const upCt = response.headers.get('content-type') || '';
      if (isPaidPost && response.ok && upCt.includes('application/json')) {
        let data = null;
        try { data = await response.clone().json(); } catch { /* not JSON after all */ }
        meterFinal({ ...data?.x402, usage: data?.usage, _responseId: data?.id, _completedResponse: response.ok });
        if (data?.object === 'chat.completion') {
          if (statsOff) {
            // The gateway already dropped its half; drop ours, and any block an
            // older gateway in front of us still attached.
            delete data.x402;
          } else if (paid && receipt) {
            attachX402Proof(data, {
              tx: receipt.tx,
              memo: receipt.memo || accept?.extra?.memo,
              rail: receipt.rail,
            });
          }
          if (rKey) replayPut(rKey, data, response.headers.get('x-payment-response'));
          if (wantsStream) { serveAsSse(res, data, response); return; }
          const h = { 'content-type': 'application/json' };
          const settleHdr = response.headers.get('x-payment-response');
          if (settleHdr) h['x-payment-response'] = settleHdr;
          res.writeHead(200, h);
          res.end(JSON.stringify(data));
          return;
        }
        // Un-flatten a JSON Responses reply so Codex can route the calls.
        if (nsMap && data?.object === 'response') {
          restoreResponsesPayload(data, nsMap);
          const h = { 'content-type': 'application/json' };
          const settleHdr = response.headers.get('x-payment-response');
          if (settleHdr) h['x-payment-response'] = settleHdr;
          res.writeHead(200, h);
          res.end(JSON.stringify(data));
          return;
        }
      }
      // A STREAMED call is metered from the gateway's trailing SSE comment —
      // same figures the JSON path reads out of `data.x402`, same counters, so
      // the status line does not care which transport served the answer.
      const meterStreamed = meterFinal;
      // A 402 AFTER we attempted payment is a SETTLEMENT failure, not a quote.
      // The client-side balance check is advisory, so a funded wallet can still
      // fail on-chain / at the facilitator, and the gateway answers the paid
      // retry with a fresh 402. Relaying that as "wallet underfunded" + Whop
      // copy-paste blamed burners that already paid. Surface the gateway's
      // real reason; only prepend fund-me copy on genuine insufficient_funds.
      if (response.status === 402) {
        let usd;
        let q402 = null;
        try { q402 = await response.clone().json(); } catch { q402 = null; }
        if (paid && upstreamOutage(q402)) {
          const settle = q402?.x402?.settle;
          const tx = settle?.transaction || result.receipt?.tx || '';
          const msg = 'openzoo gateway upstream is out of credits (OpenRouter: "Insufficient credits"). '
            + `Your payment settled${tx ? ` (tx ${tx})` : ''} — this is NOT your wallet. `
            + 'The gateway operator must top up OpenRouter or route this model to another upstream. '
            + `Pausing paid retries for ${outageKey(init) || 'this model'} for 60s.`;
          upstreamOutage_.set(outageKey(init), { until: Date.now() + 60_000, msg });
          log(`upstream outage: model=${outageKey(init)} ${msg.slice(0, 100)}`);
          jsonErr(res, 503, msg);
          return;
        }
        try {
          usd = Number(q402?.accepts?.[0]?.extra?.billedUsd);
          if (!Number.isFinite(usd)) usd = undefined;
        } catch { usd = undefined; }
        const copy = settleFailCopy(q402);
        // paid:true → never "wallet underfunded", never Whop unless the
        // gateway itself named insufficient_funds. UnderfundedError (empty
        // wallet preflight) is handled in the catch below.
        let msg = copy.message;
        // EVERY PAYMENT FAILURE ENDS WITH HOW TO PAY. A caller staring at a
        // facilitator's wording ("execution reverted", "authorization value
        // mismatch") has exactly three moves — card via Whop, USDC on Solana,
        // USDC on Base — so every 402 after a payment carries all three, not
        // only the ones the gateway managed to classify as insufficient funds.
        msg = await withOnrampLink(msg, { solana: client.address, evm: client.evmAddress, usd, code: copy.code, force: true });
        log(/At checkout/i.test(msg) ? 'onramp: whop + copy-paste solana' : `402: ${msg.slice(0, 140)}`);
        log(`payment diagnostic: ${copy.reason}`);
        paymentError(res, req, init, paid ? copy.status : 402, msg);
        return;
      }
      await relay(res, response, meterStreamed, nsMap ? sseNamespaceRestorer(nsMap) : null);
    } catch (err) {
      if (err instanceof QuoteTooHighError) {
        log(err.message);
        paymentError(res, req, init, 400, 'This request exceeds your spending limit. Try a shorter request or change your limit.');
      } else if (err instanceof UnderfundedError) {
        const msg = await withOnrampLink(err.message, {
          solana: client.address, evm: client.evmAddress, usd: Number(err.accept?.extra?.billedUsd),
        });
        log(msg);
        paymentError(res, req, init, 402, `Your available balance does not cover this request yet.\n\n${whopFundBlurb(client.address, client.evmAddress)}`);
      } else if (err instanceof BalanceUnavailableError) {
        paymentError(res, req, init, 503, `${err.message}\n\n${whopFundBlurb(client.address, client.evmAddress)}`);
      } else {
        // "fetch failed" alone is undiagnosable — undici hides the real
        // network error in `cause`. Surface it or every transport hiccup looks
        // identical to a payment bug.
        const cause = err.cause?.message || err.cause?.code || err.cause;
        const raw = cause ? `${err.message} (${cause})` : err.message;
        const detail = raw;
        log(`proxy error: ${detail}`);
        if (process.env.OPENZOO_DEBUG) console.error(err.stack);
        paymentError(res, req, init, 502, 'OpenZoo couldn’t connect right now. Please try again.');
      }
    }
  });

  // BIND HOST. Default 127.0.0.1 — the keyless localhost path must never be
  // world-reachable on an ordinary machine. A RunPod box sets
  // OPENZOO_BIND=0.0.0.0 AND a tunnel token, so that port stays gated exactly
  // like the public tunnel path.
  const bindHost = process.env.OPENZOO_BIND || '127.0.0.1';
  // SELF-HEAL :8402. Kill whoever is on THIS port, then bind it. Never hop to
  // 8403 — that was the second-burner. Every subcommand that calls startProxy
  // (openzoo, claude, bot, web, cursor, aoe, grok, tunnel) goes through here.
  // Reusing a leftover listener left a stale PayClient serving $0 after a
  // KISS top-up, and an old npx cache answering /v1 with no version.
  {
    const pids = killListen(config.port);
    if (pids.length) {
      say(`openzoo: killed proxy on :${config.port} (pids ${pids.join(',')})`);
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await new Promise((resolve, reject) => {
        const onErr = (e) => { server.removeListener('error', onErr); reject(e); };
        server.on('error', onErr);
        server.listen(config.port, bindHost, () => { server.removeListener('error', onErr); resolve(); });
      });
      break;
    } catch (e) {
      if (e?.code !== 'EADDRINUSE' || attempt >= 8) throw e;
      const pids = killListen(config.port);
      if (pids.length) say(`openzoo: killed proxy on :${config.port} (pids ${pids.join(',')})`);
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  // Funding checks run for desktop/background launches as well as terminal sessions.
  refreshBalances = () => refreshWallet(true);
  refreshWallet(); refreshCredit(); refreshPrices();
  const fundingTimer = setInterval(() => { try { reloadWallet(); refreshCredit(); refreshWallet(); refreshPrices(); } catch { /* request path reports an incomplete wallet replacement */ } }, 3000);
  fundingTimer.unref?.();
  server.on('close', () => clearInterval(fundingTimer));

  // AUTO-PREPAY. Paying on-chain per call is where the latency lives: credit
  // is applied automatically server-side whenever a balance covers the quote,
  // so buying it once makes every later call skip verify+settle entirely.
  // Runs in the background and only when this wallet actually has funds.
  // Opt out with OPENZOO_NO_AUTOTOPUP=1; size it with OPENZOO_AUTOTOPUP_USD.
  if (!process.env.OPENZOO_NO_AUTOTOPUP) {
    const FLOOR = Number(process.env.OPENZOO_AUTOTOPUP_FLOOR || 2);
    const EVERY = Number(process.env.OPENZOO_AUTOTOPUP_EVERY_MS || 60_000);
    let topping = false;
    const tick = async () => {
      if (topping) return;
      topping = true;
      try {
        const { creditBalance, topUp, affordableUsd } = await import('./info.js');
        const have = await creditBalance();
        if (have >= FLOOR) return;
        const can = await affordableUsd();
        if (can < 1) return;             // nothing to convert; stay quiet
        say(`credit $${have.toFixed(4)} below $${FLOOR} — wallet covers ~$${can.toFixed(2)}, topping up`);
        await topUp('all');
      } catch (e) {
        say(`auto top-up skipped: ${String(e.message || e).slice(0, 120)}`);
      } finally {
        topping = false;
      }
    };
    tick();
    const timer = setInterval(tick, EVERY);
    timer.unref?.();   // never hold the process open just for this
  }

  if (!silent) {
    // VERSION IN THE BANNER, deliberately. `npx openzoo` can serve a STALE
    // cached copy; printing the version makes that one glance.
    const { version } = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    console.log(`openzoo v${version}  ->  ${config.apiBase}`);
    console.log(`listening on   http://localhost:${config.port}/v1`);
    // The chat GUI still lives at GET / — but it is never auto-opened.
    console.log('');
    if (client.walletCreated) console.log(`new burner wallet created at ${client.walletPath} (chmod 600)`);
    console.log(`wallet (fund me) · solana: ${client.address}`);
    if (client.evmAddress) console.log(`wallet (fund me) · evm (base / robinhood): ${client.evmAddress}`);
    try {
      lastSnap = await snapshotBalances(client);
      console.log(`balance: ${balanceLine(lastSnap) || '(no RPC reachable — advisory only)'}`);
      if (!lastSnap.some((b) => b.ui > 0)) {
        console.log(`fund it: ${fundingLine('the address above')} — a few cents goes a long way.`);
      }
    } catch { /* RPC hiccup: balance is advisory */ }
    refreshCredit();
    refreshPrices();
    // Which rails the zoo will actually settle right now, straight off a live
    // 402 — so nobody funds a lane the resource is not currently offering.
    try {
      const rails = await liveRails();
      if (rails) {
        console.log(`rails live now: ${rails.live.join(' · ')}`);
        const hint = railFundingHint(rails.live);
        if (hint) console.log(`fund with:      ${hint}`);
        for (const row of railFundingAddresses(rails.live)) {
          row.assets.forEach((a, i) => {
            const label = i === 0 ? row.label : '';
            console.log(`  ${label.padEnd(16)} ${a.symbol.padEnd(11)} ${a.address}${a.note ? `  (${a.note})` : ''}`);
          });
        }
        const unfundable = unfundableRails(rails.live);
        if (unfundable.length) {
          const fundable = rails.live.filter((r) => RAIL_FUNDING[r]?.assets.length).map((r) => RAIL_FUNDING[r].label);
          const instead = fundable.length ? `pay from ${fundable.join(' or ')} instead` : 'no fundable rail is offered right now';
          console.log(`note:           ${unfundable.join(' / ')} is offered by the zoo but not fundable from a plain balance here — ${instead}.`);
        }
        if (rails.dark.length) {
          const rh = rails.dark.includes('robinhood') ? ' — robinhood also needs OPENZOO_ENABLE_RH=1' : '';
          console.log(`rails implemented but not offered by the zoo right now: ${rails.dark.join(' · ')}${rh}`);
        }
      }
    } catch { /* quote probe is advisory */ }
    console.log('');
    console.log('point any OpenAI-compatible harness at:');
    console.log(`  base_url = http://localhost:${config.port}/v1`);
    console.log('  api_key  = sk-openzoo   (any value works; the zoo takes payment, not keys)');
  }

  // AUTO-TUNNEL: `npx openzoo` must be end-to-end for cloud IDEs too — their
  // servers cannot dial localhost, so the default command also publishes a
  // quick-tunnel URL. It comes up in the background (never delays localhost),
  // failure degrades to local-only, and public traffic is gated above by
  // token + its own spend ceiling. OPENZOO_NO_TUNNEL=1 opts out.
  if (autoTunnel && process.env.OPENZOO_NO_TUNNEL !== '1') {
    (async () => {
      try {
        const { ensureCloudflared, startCloudflared, mintToken } = await import('./tunnel.js');
        const token = mintToken();
        const cap = process.env.OPENZOO_TUNNEL_MAX_USD ? Number(process.env.OPENZOO_TUNNEL_MAX_USD) : Infinity;
        const bin = await ensureCloudflared((m) => log(m));
        const { url, proc } = await startCloudflared(bin, config.port, log);
        tunnelGate = { token, sessionMaxUsd: cap, publicUrl: url };
        const bye = () => { try { proc.kill('SIGTERM'); } catch { /* already gone */ } };
        process.once('SIGINT', () => { bye(); process.exit(0); });
        process.once('SIGTERM', () => { bye(); process.exit(0); });
        process.once('exit', bye);
        log('');
        log('cloud IDE / remote harness? use the public URL (they cannot reach localhost):');
        log(`  base_url = ${url}/v1`);
        log(`  api_key  = ${token}`);
        log(`  (key REQUIRED on the public URL — it spends this wallet; ${Number.isFinite(cap) ? `capped at $${cap.toFixed(2)}/session` : 'NO session cap — OPENZOO_TUNNEL_MAX_USD adds one'},`);
        log('   OPENZOO_NO_TUNNEL=1 for localhost-only)');
      } catch (err) {
        // Record it: a caller polling for publicUrl (openzoo cursor) would
        // otherwise spin the full timeout on a tunnel that already died.
        tunnelError = err.message;
        log(`public URL unavailable (${err.message}) — localhost still works; OPENZOO_NO_TUNNEL=1 hides this line`);
      }
    })();
  }
  // Expose live tunnel details so a caller that starts the proxy in-process
  // (openzoo cursor/vscode) can surface the public URL + key. Getters, because
  // the tunnel resolves ASYNC after this returns.
  return {
    server,
    client,
    spent: () => sessionSpent,
    get publicUrl() { return tunnelGate?.publicUrl ?? null; },
    get tunnelToken() { return tunnelGate?.token ?? null; },
    get tunnelError() { return tunnelError; },
  };
}
