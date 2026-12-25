//! Headless Zcash testnet wallet driver for CipherRamp.
//!
//!   zwallet create        --dir D [--server U]             new wallet; prints address and birthday only
//!   zwallet export-ufvk   --dir D --out F                  writes the viewing key to F (0600), never to stdout
//!   zwallet import-ufvk   --dir D --ufvk-file F            watch-only wallet from that file
//!   zwallet once          --dir D [--server U]             sync to the tip, print one snapshot, exit
//!   zwallet run           --dir D [--server U]             long-running: JSON lines on stdin and stdout
//!
//! Options: --min-conf N (default 1): confirmations before a note may be spent.
//! Secrets never reach stdout or argv. RUST_LOG goes to stderr.
//!
//! One process per wallet directory: every command holds an exclusive lock on it. `run` ends by itself when its
//! parent is gone (stdin at end of file, or nobody reading stdout), so a dead parent cannot leave a second
//! process on the same wallet file.

use std::collections::{HashMap, HashSet};
use std::io::Write as _;
use std::num::NonZeroU32;
use std::os::fd::AsRawFd as _;
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::{Path, PathBuf};
use std::str::FromStr as _;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use nonempty::NonEmpty;
use pepper_sync::wallet::{OutgoingNoteInterface as _, TransactionRecord};
use pepper_sync::wallet::traits::SyncWallet as _;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt as _, BufReader};
use zcash_keys::keys::UnifiedFullViewingKey;
use zcash_primitives::transaction::{Transaction, TxId};
use zcash_protocol::memo::{Memo, MemoBytes};
use zcash_protocol::value::Zatoshis;
use zingolib::config::{ChainType, ClientConfig, WalletConfig};
use zingolib::data::PollReport;
use zingolib::data::receivers::{Receiver, transaction_request_from_receivers};
use zingolib::lightclient::error::{LightClientError, SendError};
use zingolib::lightclient::{DEFAULT_REQUEST_TIMEOUT, LightClient};
use zingolib::netutils::{GrpcIndexer, Indexer as _};
use zingolib::wallet::{LightWallet, WalletSettings};
use zl_common::status::ConfirmationStatus;
use zingolib::{PerformanceLevel, SyncConfig, TransparentAddressDiscovery};

const DEFAULT_SERVER: &str = "https://testnet.zec.rocks:443";
/// Start scanning a little below the tip so a short reorg cannot hide the first payment.
const BIRTHDAY_MARGIN: u32 = 20;
const POLL: Duration = Duration::from_millis(250);
const BACKOFF_MIN: Duration = Duration::from_secs(5);
// Longer waits delay recovery more than they spare the server: one failed attempt costs it one connection and a few
// small requests.
const BACKOFF_MAX: Duration = Duration::from_secs(15);
/// How long a running sync may stay incomplete before the connection it waits on is tested.
const QUIET: Duration = Duration::from_secs(20);

/// Longer than `close` can take, so that a restarted parent can take over from a process that is still saving.
const LOCK_WAIT: Duration = Duration::from_secs(45);
const STOP_SYNC_WAIT: Duration = Duration::from_secs(15);

/// Set once a write to stdout fails: nobody is listening any more.
static STDOUT_BROKEN: AtomicBool = AtomicBool::new(false);

type Res<T> = Result<T, String>;

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).expect("clock is after 1970").as_millis() as u64
}

/// The whole cause chain; the outer message of a zingolib error rarely says what the server answered.
fn chain(e: &dyn std::error::Error) -> String {
    let mut out = e.to_string();
    let mut next = e.source();
    while let Some(cause) = next {
        let text = cause.to_string();
        if !out.contains(&text) {
            out = format!("{out}: {text}");
        }
        next = cause.source();
    }
    out
}

fn emit(mut v: Value) {
    v["t"] = json!(now_ms());
    let mut out = std::io::stdout().lock();
    if writeln!(out, "{v}").and_then(|()| out.flush()).is_err() {
        STDOUT_BROKEN.store(true, Ordering::Relaxed);
    }
}

/// Whether the reader of our stdout is gone. Asks the kernel too, so it is noticed without writing anything.
fn stdout_broken() -> bool {
    let mut fd = libc::pollfd { fd: 1, events: 0, revents: 0 };
    let hung_up = unsafe { libc::poll(&mut fd, 1, 0) } > 0
        && fd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0;
    hung_up || STDOUT_BROKEN.load(Ordering::Relaxed)
}

/// Exclusive lock on a wallet directory, held until the returned file is dropped or the process ends.
fn lock(dir: &Path) -> Res<std::fs::File> {
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let path = dir.join("zwallet.lock");
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(&path)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let started = Instant::now();
    while unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        if started.elapsed() > LOCK_WAIT {
            return Err(format!("another zwallet process is using {}", dir.display()));
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Ok(file)
}

struct Args(HashMap<String, String>);

impl Args {
    fn parse(raw: &[String]) -> Res<Self> {
        let mut map = HashMap::new();
        let mut it = raw.iter();
        while let Some(k) = it.next() {
            let k = k.strip_prefix("--").ok_or_else(|| format!("unexpected argument {k}"))?;
            map.insert(k.to_string(), it.next().ok_or_else(|| format!("--{k} needs a value"))?.clone());
        }
        Ok(Self(map))
    }
    fn need(&self, k: &str) -> Res<&str> {
        self.0.get(k).map(String::as_str).ok_or_else(|| format!("--{k} is required"))
    }
    fn server(&self) -> Res<http::Uri> {
        self.0.get("server").map_or(DEFAULT_SERVER, String::as_str).parse().map_err(|e| format!("bad --server: {e}"))
    }
    fn min_conf(&self) -> Res<NonZeroU32> {
        self.0.get("min-conf").map_or("1", String::as_str).parse().map_err(|e| format!("bad --min-conf: {e}"))
    }
}

fn settings(min_confirmations: NonZeroU32) -> WalletSettings {
    WalletSettings {
        sync_config: SyncConfig {
            // Shielded only. Discovery asks the server about 21 transparent addresses one by one: about
            // 28 s per cold start on testnet.zec.rocks, and it links those addresses to each other.
            transparent_address_discovery: TransparentAddressDiscovery::disabled(),
            performance_level: PerformanceLevel::Low,
            shutdown_on_completion: false,
        },
        min_confirmations,
    }
}

async fn open(dir: &Path, wallet: WalletConfig, server: Option<http::Uri>) -> Res<LightClient> {
    let mut b = ClientConfig::builder()
        .set_chain_type(ChainType::Testnet)
        .set_wallet_dir(dir.to_path_buf())
        .set_wallet_config(wallet);
    if let Some(s) = server {
        b = b.set_indexer_uri(s);
    }
    LightClient::new(b.build().map_err(|e| chain(&e))?, false).await.map_err(|e| chain(&e))
}

async fn tip(server: http::Uri) -> Res<u32> {
    let mut last = String::new();
    for attempt in 0..5u32 {
        tokio::time::sleep(BACKOFF_MIN * attempt).await;
        let got = match GrpcIndexer::new(server.clone()).await {
            Ok(mut ix) => ix.get_latest_block(DEFAULT_REQUEST_TIMEOUT).await.map_err(|e| chain(&e)),
            Err(e) => Err(chain(&e)),
        };
        match got {
            Ok(b) => return u32::try_from(b.height).map_err(|e| e.to_string()),
            Err(e) => last = e,
        }
    }
    Err(format!("chain tip unavailable: {last}"))
}

fn write_private(path: &Path, text: &str) -> Res<()> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .and_then(|mut f| f.write_all(text.as_bytes()))
        .map_err(|e| format!("{}: {e}", path.display()))
}

async fn describe(c: &LightClient) -> Value {
    let w = c.wallet().read().await;
    let address = serde_json::from_str::<Value>(&w.unified_addresses_json().dump())
        .ok()
        .and_then(|v| v[0]["encoded_address"].as_str().map(str::to_string));
    json!({"address": address, "birthday": u32::from(w.birthday()), "has_spend_key": can_spend(&w)})
}
fn can_spend(w: &LightWallet) -> bool {
    w.mnemonic_phrase().is_some()
        || !w.unified_key_store.values().all(|k| matches!(k, zingolib::wallet::keys::unified::UnifiedKeyStore::View(_)))
}

/// Every transaction the wallet knows, reduced to what a payment watcher needs.
async fn transactions(c: &LightClient) -> Res<Vec<Value>> {
    let list = c.transaction_summaries(false).await.map_err(|e| chain(&e))?;
    let w = c.wallet().read().await;
    Ok(list
        .0
        .iter()
        .map(|t| {
            let mut notes = vec![];
            for (pool, set) in
                [("ironwood", &t.ironwood_notes), ("orchard", &t.orchard_notes), ("sapling", &t.sapling_notes)]
            {
                for n in set {
                    notes.push(json!({
                        "pool": pool, "index": n.output_index, "zat": n.value,
                        "memo": n.memo, "spend": n.spend_status.to_string(), "scope": n.key_id_scope(),
                    }));
                }
            }
            let mut sent = vec![];
            for (pool, set) in [
                ("ironwood", &t.outgoing_ironwood_notes),
                ("orchard", &t.outgoing_orchard_notes),
                ("sapling", &t.outgoing_sapling_notes),
            ] {
                for n in set {
                    let to = n.recipient_unified_address.as_ref().unwrap_or(&n.recipient);
                    sent.push(json!({"pool": pool, "index": n.output_index, "zat": n.value, "memo": n.memo, "to": to}));
                }
            }
            json!({
                "txid": t.txid.to_string(), "status": t.status.to_string(), "height": u32::from(t.blockheight),
                // Last height at which it can still be mined; 0 means never expires, null means unknown.
                "expiry_height": w.wallet_transactions.get(&t.txid)
                    .map(|r| u32::from(r.transaction().expiry_height())),
                // Null until mined, and again once the wallet has pruned that block's header.
                "block_hash": t.status.is_confirmed().then(|| w.wallet_blocks.get(&t.blockheight)).flatten()
                    .map(|b| b.block_hash().to_string()),
                "kind": t.kind.to_string(), "fee": t.fee, "received": notes, "sent": sent,
            })
        })
        .collect())
}

/// The received note's key scope tells a real payment (external) from change (internal).
trait Scope {
    fn key_id_scope(&self) -> String;
}
impl Scope for zingolib::wallet::summary::data::BasicNoteSummary {
    fn key_id_scope(&self) -> String {
        format!("{:?}", self.key_id.scope).to_lowercase()
    }
}

async fn balance(c: &LightClient) -> Value {
    match c.account_balance(zip32::AccountId::ZERO).await {
        Ok(b) => {
            let z = |v: Option<Zatoshis>| v.map(u64::from);
            json!({
                "ironwood": {"confirmed": z(b.confirmed_ironwood_balance), "unconfirmed": z(b.unconfirmed_ironwood_balance)},
                "orchard": {"confirmed": z(b.confirmed_orchard_balance), "unconfirmed": z(b.unconfirmed_orchard_balance)},
                "transparent": {"confirmed": z(b.confirmed_transparent_balance), "unconfirmed": z(b.unconfirmed_transparent_balance)},
            })
        }
        Err(e) => json!({"error": chain(&e)}),
    }
}

/// The chain tip the wallet knows about (`None` before the first sync), and whether everything up to it has been
/// scanned. While the flag is false the height says nothing about what has been scanned: blocks below it may still
/// hold unseen payments.
async fn synced(c: &LightClient) -> (Option<u32>, bool) {
    match c.sync_status().await {
        Ok(s) => (s.scan_ranges.last().map(|r| u32::from(r.block_range().end) - 1), s.is_complete()),
        Err(_) => (None, false),
    }
}

/// A failed payment. `never` means no transaction left this process, so paying again is safe at once.
/// `unknown` means it may have reached the network although we saw an error.
struct SendFailure {
    error: String,
    broadcast: &'static str,
}
impl From<String> for SendFailure {
    fn from(error: String) -> Self {
        Self { error, broadcast: "never" }
    }
}
impl From<LightClientError> for SendFailure {
    fn from(e: LightClientError) -> Self {
        let before = matches!(
            e,
            LightClientError::Offline
                | LightClientError::SendError(SendError::ProposeSendError(_) | SendError::CalculateSendError(_))
        );
        Self { error: chain(&e), broadcast: if before { "never" } else { "unknown" } }
    }
}

fn payment_request(cmd: &Value) -> Res<zcash_client_backend::zip321::TransactionRequest> {
    // `outputs` pays several recipients in one transaction; the short form pays one.
    let outputs = match cmd["outputs"].as_array() {
        Some(a) => a.clone(),
        None => vec![cmd.clone()],
    };
    let mut receivers = vec![];
    for o in &outputs {
        let memo = match o["memo"].as_str() {
            Some(m) => Some(MemoBytes::from(Memo::from_str(m).map_err(|e| e.to_string())?)),
            None => None,
        };
        receivers.push(Receiver {
            recipient_address: zcash_address::ZcashAddress::try_from_encoded(o["to"].as_str().ok_or("missing `to`")?)
                .map_err(|e| e.to_string())?,
            amount: Zatoshis::from_u64(o["zat"].as_u64().ok_or("missing `zat`")?).map_err(|e| e.to_string())?,
            memo,
        });
    }
    transaction_request_from_receivers(receivers).map_err(|e| e.to_string())
}

/// First half of a payment: sign it and write it to the wallet file. Nothing is sent. The caller can record the
/// txid before any other machine learns about it.
async fn build(c: &mut LightClient, cmd: &Value) -> Result<Value, SendFailure> {
    let request = payment_request(cmd)?;
    let started = Instant::now();
    c.propose_send(request, zip32::AccountId::ZERO)
        .await
        .map_err(|e| LightClientError::from(SendError::ProposeSendError(e)))?;
    let txids = c.calculate_stored_proposal().await?;
    c.flush().await.map_err(|e| format!("transaction built but not saved: {e}"))?;
    let txid = *txids.first();
    let w = c.wallet().read().await;
    let expiry = w.wallet_transactions.get(&txid).map(|r| u32::from(r.transaction().expiry_height()));
    Ok(json!({"txid": txid.to_string(), "expiry_height": expiry, "build_ms": started.elapsed().as_millis() as u64}))
}

/// Second half: send a transaction made by `build`. After a try that failed it can be sent again, the same
/// transaction, until it expires.
async fn broadcast(c: &mut LightClient, cmd: &Value) -> Result<Value, SendFailure> {
    let wanted = cmd["txid"].as_str().ok_or_else(|| "missing `txid`".to_string())?;
    let (tip, _) = synced(c).await;
    let txid = {
        let mut w = c.wallet().write().await;
        let found = w.wallet_transactions.iter().find(|(id, _)| id.to_string() == wanted);
        let (id, record) = found.ok_or_else(|| "this wallet has no such transaction".to_string())?;
        let (id, status) = (*id, record.status());
        let expiry = u32::from(record.transaction().expiry_height());
        let refuse = |why: &str| SendFailure { error: format!("already {status}, {why}"), broadcast: "unknown" };
        match status {
            ConfirmationStatus::Calculated(_) => {}
            // By an older zwallet, a reorganisation, or a kill between zingolib's `failed` and `reopen` below.
            ConfirmationStatus::Failed(_) if expiry == 0 || tip.is_some_and(|t| t < expiry) => {
                reopen(&mut w, &id).map_err(|e| refuse(&format!("and cannot be sent again: {e}")))?;
            }
            ConfirmationStatus::Failed(_) => return Err(refuse("and too old to be sent")),
            _ => return Err(refuse("not sending it again")),
        }
        id
    };
    let started = Instant::now();
    if let Err(e) = c.transmit_calculated(NonEmpty::new(txid)).await {
        let mut failure = SendFailure::from(e);
        let reopened = reopen(&mut *c.wallet().write().await, &txid);
        for problem in [reopened.err(), c.flush().await.err().map(|e| e.to_string())].into_iter().flatten() {
            failure.error = format!("{}; {problem}", failure.error);
        }
        return Err(failure);
    }
    // Without this a kill in the next second would leave the wallet file saying "never sent".
    let saved = c.flush().await.map_err(|e| e.to_string());
    Ok(json!({"txid": wanted, "broadcast_ms": started.elapsed().as_millis() as u64, "save_error": saved.err()}))
}

/// Turns a `failed` transaction back into a `calculated` one. zingolib says `failed` as soon as one try to send did
/// not succeed, and gives its notes free: the next payment would spend them too, and only one of the two could ever be
/// mined. While it is `calculated` its notes stay taken, until it is mined or zingolib finds it expired. Scanning it
/// again is also what zingolib does with a `failed` transaction that it meets in the mempool.
fn reopen(w: &mut LightWallet, txid: &TxId) -> Res<()> {
    let record = w.wallet_transactions.get(txid).ok_or("this wallet has no such transaction")?;
    let ConfirmationStatus::Failed(height) = record.status() else { return Ok(()) };
    let (datetime, transaction) = (record.datetime(), record.transaction());
    let mut bytes = vec![]; // it cannot be cloned
    transaction.write(&mut bytes).map_err(|e| e.to_string())?;
    let copy = Transaction::read(&bytes[..], transaction.consensus_branch_id()).map_err(|e| e.to_string())?;
    let (chain_type, keys) = (w.chain_type(), w.get_unified_full_viewing_keys().map_err(|e| chain(&e))?);
    pepper_sync::scan_pending_transaction(&chain_type, &keys, w, copy, ConfirmationStatus::Calculated(height), datetime)
        .map_err(|e| chain(&e))?;
    w.set_save_flag().map_err(|e| chain(&e))
}

/// At the start, before any payment can be built: a process killed between zingolib's `failed` and `reopen` left a
/// payment `failed` and its notes free, and the next payment would take them.
///
/// Only what somebody will send again: made by `build` with a memo, by which the payer finds it. (A split has none; its
/// caller makes a new one.) Not one that shares a note with a transaction that is not `failed`: that note is taken.
///
/// The height is the one of the last session. If the payment has expired since, or was mined after all, the sync finds
/// out: a scanned block replaces the record by a `confirmed` one, and once every block up to the expiry height is
/// scanned zingolib makes it `failed` again and frees the notes. One that never expires would keep them for ever.
fn reopen_payments(w: &mut LightWallet) -> Vec<String> {
    let Some(tip) = w.sync_state.last_known_chain_height() else { return vec![] };
    let mut failed: Vec<_> = w
        .wallet_transactions
        .values()
        .filter(|r| matches!(r.status(), ConfirmationStatus::Failed(_)) && r.transaction().expiry_height() > tip)
        .filter(|r| r.outgoing_ironwood_notes().iter().any(|n| matches!(n.memo(), Memo::Text(_))))
        .map(|r| (r.datetime(), r.txid()))
        .collect();
    failed.sort();
    let mut problems = vec![];
    for (_, txid) in failed {
        let spent = nullifiers(&w.wallet_transactions[&txid]);
        let live = w.wallet_transactions.values().filter(|r| !matches!(r.status(), ConfirmationStatus::Failed(_)));
        if live.flat_map(nullifiers).any(|n| spent.contains(&n)) {
            continue;
        }
        if let Err(e) = reopen(w, &txid) {
            problems.push(format!("{txid} stays failed: {e}"));
        }
    }
    problems
}
/// Of the notes that a transaction spends.
fn nullifiers(r: &TransactionRecord) -> Vec<[u8; 32]> {
    let orchard = r.orchard_nullifiers().into_iter().chain(r.ironwood_nullifiers()).map(|n| n.to_bytes());
    orchard.chain(r.sapling_nullifiers().into_iter().map(|n| n.0)).collect()
}

/// Both halves at once.
async fn send(c: &mut LightClient, cmd: &Value) -> Result<Value, SendFailure> {
    let request = payment_request(cmd)?;
    let started = Instant::now();
    let reports = c.quick_send_reported(request, zip32::AccountId::ZERO, true).await?;
    let r = reports.first();
    Ok(json!({
        "txid": r.txid.to_string(),
        "total_ms": started.elapsed().as_millis() as u64,
        "broadcast_ms": r.round_trip.as_millis() as u64,
    }))
}

async fn close(c: &mut LightClient) -> Res<()> {
    if c.stop_sync().is_ok() {
        let _ = tokio::time::timeout(STOP_SYNC_WAIT, c.await_sync()).await;
    }
    c.shutdown_save_task().await.map_err(|e| e.to_string())?;
    c.flush().await.map_err(|e| e.to_string())
}

fn emit_failure(id: &Value, e: &SendFailure) {
    emit(json!({"ev": "send_failed", "id": id, "error": e.error, "broadcast": e.broadcast}));
}

/// Keeps a sync running, over a connection that answers. zingolib holds one connection for the life of the client and
/// uses it for every sync; when a router or the server forgets it without a word, only the time limit of each request
/// notices, and the next sync goes into the same hole.
struct KeepSyncing {
    backoff: Duration,
    retry_at: Option<Instant>,
    /// A sync has failed before, so the next one gets a new connection.
    failed: bool,
    quiet: Duration,
    /// Since when the running sync is incomplete, or since the last answer after that.
    waiting: Option<Instant>,
    /// Why the running sync was told to stop.
    stopped: Option<String>,
    /// Why the last sync had to go over the old connection again.
    no_connection: Option<String>,
}
impl KeepSyncing {
    fn new(quiet: Duration) -> Self {
        Self { backoff: BACKOFF_MIN, retry_at: Some(Instant::now()), failed: false, quiet, waiting: None, stopped: None, no_connection: None }
    }

    async fn tick(&mut self, c: &mut LightClient, complete: bool) {
        let ended = if let Some(at) = self.retry_at {
            if Instant::now() < at {
                return;
            }
            self.retry_at = None;
            if self.failed && let Some(server) = c.indexer_uri() {
                // If this fails, the client keeps the old connection.
                self.no_connection = c.set_indexer_uri(server).await.err().map(|e| chain(&e));
            }
            match c.sync().await {
                Ok(()) => {
                    emit(json!({"ev": "sync_started"}));
                    None
                }
                Err(e) => Some(chain(&e)),
            }
        } else {
            match c.poll_sync() {
                PollReport::NotReady => None,
                PollReport::Ready(Ok(_)) => Some("sync ended".to_string()),
                PollReport::Ready(Err(e)) => Some(chain(&e)),
                PollReport::Panicked(p) => Some(format!("panic: {p}")),
                PollReport::NoHandle => Some("sync not running".to_string()),
            }
        };
        if let Some(error) = ended {
            let error = self.reason(error);
            emit(json!({"ev": "sync_error", "error": error, "retry_in_s": self.backoff.as_secs()}));
            self.retry_at = Some(Instant::now() + self.backoff);
            self.backoff = (self.backoff * 2).min(BACKOFF_MAX);
            self.failed = true;
            self.waiting = None;
        } else if complete {
            self.waiting = None;
        } else if self.stopped.is_none() {
            self.test_connection(c).await;
        }
    }

    fn reason(&mut self, error: String) -> String {
        let error = self.stopped.take().unwrap_or(error);
        match self.no_connection.take() {
            Some(why) => format!("{error}; and no new connection could be made before it: {why}"),
            None => error,
        }
    }

    /// A sync that has everything asks for the tip every 10 s and fails by itself when nothing comes back. One that is
    /// fetching blocks waits 120 s for each answer, several times over. So ask something small beside it.
    async fn test_connection(&mut self, c: &mut LightClient) {
        if self.waiting.get_or_insert_with(Instant::now).elapsed() < self.quiet {
            return;
        }
        let answer = c.info().await;
        // A refusal that the server sent is an answer too; one that has a source was made up here.
        let refused = matches!(&answer, Err(LightClientError::IndexerError(s)) if std::error::Error::source(s).is_none());
        if let Err(e) = answer && !refused {
            self.stopped = Some(format!("the connection does not answer: {}", chain(&e)));
            let _ = c.stop_sync();
        }
        self.waiting = Some(Instant::now());
    }
}

/// Long-running mode. One task owns the client; sync and disk saves run in zingolib's own tasks.
async fn run(mut c: LightClient) -> Res<()> {
    // A wallet that only watches builds nothing, and to it `failed` means that a payment is gone.
    if can_spend(&*c.wallet().read().await) {
        // First of all: no command is read before this.
        for problem in reopen_payments(&mut *c.wallet().write().await) {
            emit(json!({"ev": "save_error", "error": problem}));
        }
    }
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut poll = tokio::time::interval(POLL);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut seen: HashMap<String, String> = HashMap::new();
    let mut last_sync = (None, false);
    let mut sync = KeepSyncing::new(QUIET);
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).map_err(|e| e.to_string())?;
    c.save_task().await;
    emit(json!({"ev": "open", "wallet": describe(&c).await}));

    loop {
        tokio::select! {
            _ = term.recv() => break,
            line = lines.next_line() => {
                // End of file: whoever started us closed the pipe or died.
                let Ok(Some(line)) = line else { break };
                let Ok(cmd) = serde_json::from_str::<Value>(&line) else {
                    emit(json!({"ev": "error", "error": "not JSON"}));
                    continue;
                };
                let id = cmd["id"].clone();
                match cmd["cmd"].as_str() {
                    Some("send") => {
                        emit(json!({"ev": "send_start", "id": id}));
                        match send(&mut c, &cmd).await {
                            Ok(v) => emit(json!({"ev": "sent", "id": id, "result": v})),
                            Err(e) => emit_failure(&id, &e),
                        }
                    }
                    Some("build") => match build(&mut c, &cmd).await {
                        Ok(v) => emit(json!({"ev": "built", "id": id, "result": v})),
                        Err(e) => emit_failure(&id, &e),
                    },
                    Some("broadcast") => {
                        emit(json!({"ev": "send_start", "id": id}));
                        match broadcast(&mut c, &cmd).await {
                            Ok(v) => emit(json!({"ev": "sent", "id": id, "result": v})),
                            Err(e) => emit_failure(&id, &e),
                        }
                    }
                    Some("balance") => emit(json!({"ev": "balance", "id": id, "balance": balance(&c).await})),
                    Some("list") => emit(json!({"ev": "list", "id": id, "transactions": transactions(&c).await?})),
                    Some("quit") => break,
                    _ => emit(json!({"ev": "error", "id": id, "error": "unknown command"})),
                }
            }
            _ = poll.tick() => {
                if stdout_broken() { break; }
                sync.tick(&mut c, last_sync.1).await;
                if let Err(e) = c.check_save_error().await {
                    emit(json!({"ev": "save_error", "error": e.to_string()}));
                }
                // Read the height before the transactions and emit it after them. So when a `height` event says
                // `complete: true`, every payment up to that height has already been reported. Without `complete`
                // the height is only the known tip and promises nothing.
                let s = synced(&c).await;
                let txs = transactions(&c).await?;
                let known: HashSet<&str> = txs.iter().filter_map(|t| t["txid"].as_str()).collect();
                seen.retain(|txid, _| {
                    let keep = known.contains(txid.as_str());
                    if !keep { emit(json!({"ev": "tx_gone", "txid": txid})); }
                    keep
                });
                for t in &txs {
                    // Any change is reported, except the block hash going null when its header is pruned.
                    let mut key = t.clone();
                    key["block_hash"] = Value::Null;
                    let (txid, key) = (t["txid"].as_str().unwrap_or_default().to_string(), key.to_string());
                    if seen.get(&txid) != Some(&key) {
                        seen.insert(txid, key);
                        emit(json!({"ev": "tx", "tx": t}));
                    }
                }
                if s != last_sync {
                    last_sync = s;
                    if s.1 { sync.backoff = BACKOFF_MIN; }
                    emit(json!({"ev": "height", "height": s.0, "complete": s.1}));
                }
            }
        }
    }
    close(&mut c).await?;
    emit(json!({"ev": "closed"}));
    Ok(())
}

async fn dispatch(argv: Vec<String>) -> Res<()> {
    let cmd = argv.first().ok_or("missing command")?.clone();
    let a = Args::parse(&argv[1..])?;
    let dir = PathBuf::from(a.need("dir")?);
    let conf = settings(a.min_conf()?);
    let _lock = lock(&dir)?;
    match cmd.as_str() {
        "create" => {
            let height = tip(a.server()?).await?.saturating_sub(BIRTHDAY_MARGIN);
            let wallet =
                WalletConfig::NewSeed { no_of_accounts: NonZeroU32::MIN, chain_height: height, wallet_settings: conf };
            let mut c = open(&dir, wallet, None).await?;
            c.flush().await.map_err(|e| e.to_string())?;
            emit(json!({"ev": "created", "wallet": describe(&c).await}));
        }
        "export-ufvk" => {
            let c = open(&dir, WalletConfig::Read, None).await?;
            let w = c.wallet().read().await;
            let key = w.unified_key_store.get(&zip32::AccountId::ZERO).ok_or("no account 0")?;
            let ufvk: UnifiedFullViewingKey = key.try_into().map_err(|_| "no viewing key in this wallet")?;
            let text = json!({
                "ufvk": zingolib::wallet::keys::unified::encode_ufvk(&ufvk, &w.chain_type()),
                "birthday": u32::from(w.birthday()),
            });
            write_private(Path::new(a.need("out")?), &text.to_string())?;
            emit(json!({"ev": "exported"}));
        }
        "import-ufvk" => {
            let text = std::fs::read_to_string(a.need("ufvk-file")?).map_err(|e| e.to_string())?;
            let v: Value = serde_json::from_str(&text).map_err(|_| "viewing key file is not JSON")?;
            let wallet = WalletConfig::Ufvk {
                ufvk: v["ufvk"].as_str().ok_or("no ufvk in file")?.to_string(),
                birthday: v["birthday"].as_u64().and_then(|b| u32::try_from(b).ok()).ok_or("no birthday in file")?,
                wallet_settings: conf,
            };
            let mut c = open(&dir, wallet, None).await?;
            c.flush().await.map_err(|e| e.to_string())?;
            emit(json!({"ev": "imported", "wallet": describe(&c).await}));
        }
        "once" => {
            let mut c = open(&dir, WalletConfig::Read, Some(a.server()?)).await?;
            c.wallet().write().await.wallet_settings = conf;
            let started = Instant::now();
            c.sync_to_tip_and_await().await.map_err(|e| chain(&e))?;
            c.flush().await.map_err(|e| e.to_string())?;
            emit(json!({
                "ev": "snapshot", "sync_ms": started.elapsed().as_millis() as u64, "wallet": describe(&c).await,
                "height": synced(&c).await.0, "balance": balance(&c).await, "transactions": transactions(&c).await?,
            }));
        }
        "run" => {
            let c = open(&dir, WalletConfig::Read, Some(a.server()?)).await?;
            // The confirmation setting is stored in the wallet file; the command line wins.
            c.wallet().write().await.wallet_settings = conf;
            run(c).await?;
        }
        other => return Err(format!("unknown command {other}")),
    }
    Ok(())
}

#[tokio::main]
async fn main() {
    // Wallet files hold the seed: nothing this process writes is readable by others.
    unsafe { libc::umask(0o077) };
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();
    let code = match dispatch(std::env::args().skip(1).collect()).await {
        Ok(()) => 0,
        Err(e) => {
            emit(json!({"ev": "fatal", "error": e}));
            1
        }
    };
    // Everything is saved by now. Returning instead would wait for tokio's stdin thread, which stays blocked in a
    // read for as long as the parent keeps our stdin open: the process would outlive a SIGTERM or a lost reader.
    std::process::exit(code);
}

/// Against zingolib's own made-up chain, which refuses a second spend of a note as a real node does.
#[cfg(test)]
mod tests {
    use super::*;
    use zingolib::testutils::mock_indexer::{Fault, LostSendDestination, MockNet, Rpc};
    use zingolib::testutils::test_vectors::seeds::HOSPITAL_MUSEUM_SEED;

    /// A wallet with two notes that can be spent.
    async fn funded() -> (MockNet, LightClient, String) {
        let mut net = MockNet::launch().await;
        let mut c = net.client(HOSPITAL_MUSEUM_SEED, None).await;
        c.set_transmit_retry_interval(Duration::ZERO);
        let own = describe(&c).await["address"].as_str().unwrap().to_string();
        for _ in 0..2 {
            let funds = net.funding_transaction(vec![(&own, 100_000, None)]).await;
            net.chain.write().await.mine_block(vec![funds]);
        }
        net.chain.write().await.mine_empty_blocks(3);
        c.sync_and_await().await.unwrap();
        (net, c, own)
    }
    async fn signed(c: &mut LightClient, to: &str, memo: &str) -> String {
        let built = build(c, &json!({"to": to, "zat": 20_000, "memo": memo})).await.map_err(|e| e.error).unwrap();
        built["txid"].as_str().unwrap().to_string()
    }
    async fn sent(c: &mut LightClient, txid: &str) -> Result<(), SendFailure> {
        broadcast(c, &json!({"txid": txid})).await.map(|_| ())
    }
    async fn outage(net: &MockNet) {
        let faults = &mut net.chain.write().await.faults;
        for _ in 0..40 {
            faults.inject(Rpc::SendTransaction, Fault::Fail(tonic::Code::Unavailable, "connection refused".into()));
        }
    }
    async fn status(c: &LightClient, txid: &str) -> String {
        let all = transactions(c).await.unwrap();
        all.iter().find(|t| t["txid"] == txid).unwrap()["status"].as_str().unwrap().to_string()
    }
    /// The transactions that the wallet's notes are taken by.
    async fn taken(c: &LightClient) -> HashSet<String> {
        let all = transactions(c).await.unwrap();
        let notes = all.iter().flat_map(|t| t["received"].as_array().unwrap());
        notes.filter_map(|n| n["spend"].as_str().unwrap().split_once(" in ").map(|(_, id)| id.to_string())).collect()
    }

    #[tokio::test]
    async fn a_payment_that_an_outage_stopped_keeps_its_note_and_is_sent_again() {
        let (net, mut c, own) = funded().await;
        outage(&net).await;
        let mut both = vec![];
        for memo in ["one", "two"] {
            let txid = signed(&mut c, &own, memo).await;
            assert_eq!(sent(&mut c, &txid).await.unwrap_err().broadcast, "unknown");
            assert_eq!(status(&c, &txid).await, "calculated");
            both.push(txid);
        }
        assert_eq!(taken(&c).await, both.iter().cloned().collect());
        assert_eq!(net.chain.read().await.mempool_len(), 0);

        net.chain.write().await.faults.clear(Rpc::SendTransaction);
        for txid in &both {
            sent(&mut c, txid).await.map_err(|e| e.error).unwrap();
            assert_eq!(status(&c, txid).await, "transmitted");
            assert!(sent(&mut c, txid).await.unwrap_err().error.contains("not sending it again"));
        }
        assert_eq!(net.chain.read().await.mempool_len(), 2);
        net.chain.write().await.mine_mempool();
        c.sync_and_await().await.unwrap();
        for txid in &both {
            assert_eq!(status(&c, txid).await, "confirmed");
        }
        let sent_notes = transactions(&c).await.unwrap();
        let memos: HashSet<_> = sent_notes.iter().flat_map(|t| t["sent"].as_array().unwrap()).filter_map(|n| n["memo"].as_str()).collect();
        assert!(memos.is_superset(&HashSet::from(["one", "two"])), "{memos:?}");
    }

    /// One try in an outage, as zingolib leaves it and a process that is killed at once: `failed`, the note free.
    async fn left_failed(net: &MockNet, c: &mut LightClient, own: &str, memo: &str) -> String {
        let txid = signed(c, own, memo).await;
        outage(net).await;
        let id = *c.wallet().read().await.wallet_transactions.keys().find(|id| id.to_string() == txid).unwrap();
        c.transmit_calculated(NonEmpty::new(id)).await.unwrap_err();
        assert_eq!(status(c, &txid).await, "failed");
        assert!(!taken(c).await.contains(&txid));
        net.chain.write().await.faults.clear(Rpc::SendTransaction);
        txid
    }
    /// The next process on the same wallet file, up to where it would read its first command.
    async fn restarted(net: &mut MockNet, mut c: LightClient) -> LightClient {
        c.flush().await.unwrap();
        drop(c);
        let mut c = net.client_from_file(0).await;
        c.set_transmit_retry_interval(Duration::ZERO);
        assert_eq!(reopen_payments(&mut *c.wallet().write().await), Vec::<String>::new());
        c
    }

    #[tokio::test]
    async fn after_a_restart_the_next_payment_does_not_take_the_note_of_one_left_failed() {
        let (mut net, mut c, own) = funded().await;
        let first = left_failed(&net, &mut c, &own, "one").await;
        let mut c = restarted(&mut net, c).await;
        assert_eq!(status(&c, &first).await, "calculated");
        let second = signed(&mut c, &own, "two").await;
        assert_eq!(taken(&c).await, HashSet::from([first.clone(), second.clone()]));
        for txid in [&second, &first] {
            sent(&mut c, txid).await.map_err(|e| e.error).unwrap();
        }
        net.chain.write().await.mine_mempool();
        c.sync_and_await().await.unwrap();
        assert_eq!((status(&c, &first).await, status(&c, &second).await), ("confirmed".into(), "confirmed".into()));
    }

    #[tokio::test]
    async fn one_that_expired_while_nobody_looked_gives_its_note_back_after_the_sync() {
        let (mut net, mut c, own) = funded().await;
        let txid = left_failed(&net, &mut c, &own, "x").await;
        net.chain.write().await.mine_empty_blocks(130);
        let mut c = restarted(&mut net, c).await;
        assert_eq!(taken(&c).await, HashSet::from([txid.clone()])); // the wallet knows only the old height
        c.sync_and_await().await.unwrap();
        assert_eq!((status(&c, &txid).await.as_str(), taken(&c).await.len()), ("failed", 0));
        let c = restarted(&mut net, c).await; // and now it is known to be too old
        assert_eq!((status(&c, &txid).await.as_str(), taken(&c).await.len()), ("failed", 0));
    }

    #[tokio::test]
    async fn one_that_was_mined_while_nobody_looked_is_found() {
        let (mut net, mut c, own) = funded().await;
        let txid = signed(&mut c, &own, "x").await;
        {
            let mut chain = net.chain.write().await;
            chain.lose_next_send_response = Some(LostSendDestination::Mempool);
            chain.faults.inject(Rpc::SendTransaction, Fault::Delay(Duration::ZERO));
        }
        outage(&net).await;
        let id = *c.wallet().read().await.wallet_transactions.keys().find(|id| id.to_string() == txid).unwrap();
        c.transmit_calculated(NonEmpty::new(id)).await.unwrap_err();
        assert_eq!(status(&c, &txid).await, "failed");
        net.chain.write().await.mine_mempool();
        let mut c = restarted(&mut net, c).await;
        assert_eq!(status(&c, &txid).await, "calculated");
        c.sync_and_await().await.unwrap();
        assert_eq!(status(&c, &txid).await, "confirmed");
        assert_eq!(taken(&c).await, HashSet::from([txid]));
    }

    #[tokio::test]
    async fn what_must_stay_failed_at_the_start() {
        let (mut net, mut c, own) = funded().await;
        // Two of an older zwallet that spend one note: the first keeps it.
        let first = left_failed(&net, &mut c, &own, "one").await;
        let second = left_failed(&net, &mut c, &own, "two").await;
        // A split, which nobody sends again.
        outage(&net).await;
        send(&mut c, &json!({"outputs": [{"to": own, "zat": 10_000}, {"to": own, "zat": 10_000}]})).await.unwrap_err();
        net.chain.write().await.faults.clear(Rpc::SendTransaction);
        let failed = |all: Vec<Value>| all.iter().filter(|t| t["status"] == "failed").count();
        assert_eq!(failed(transactions(&c).await.unwrap()), 3);
        let mut c = restarted(&mut net, c).await;
        assert_eq!(failed(transactions(&c).await.unwrap()), 2);
        let held = taken(&c).await;
        assert!(held == HashSet::from([first.clone()]) || held == HashSet::from([second.clone()]), "{held:?}");
        // The other one's note is mined away; at the next start it stays failed.
        let (one, other) = if held.contains(&first) { (first, second) } else { (second, first) };
        sent(&mut c, &one).await.map_err(|e| e.error).unwrap();
        net.chain.write().await.mine_mempool();
        c.sync_and_await().await.unwrap();
        let c = restarted(&mut net, c).await;
        assert_eq!((status(&c, &one).await.as_str(), status(&c, &other).await.as_str()), ("confirmed", "failed"));
    }

    #[tokio::test]
    async fn a_failed_split_gives_its_notes_back_and_a_start_leaves_them_free() {
        let (mut net, mut c, own) = funded().await;
        outage(&net).await;
        send(&mut c, &json!({"outputs": [{"to": own, "zat": 10_000}, {"to": own, "zat": 10_000}]})).await.unwrap_err();
        let c = restarted(&mut net, c).await;
        let all = transactions(&c).await.unwrap();
        assert_eq!(all.iter().filter(|t| t["status"] == "failed").count(), 1);
        assert_eq!(taken(&c).await.len(), 0);
    }

    #[tokio::test]
    async fn one_that_was_left_as_failed_is_sent_until_it_expires() {
        let (net, mut c, own) = funded().await;
        for expired in [false, true] {
            let txid = left_failed(&net, &mut c, &own, "x").await;
            if expired {
                net.chain.write().await.mine_empty_blocks(130);
                c.sync_and_await().await.unwrap();
                assert!(sent(&mut c, &txid).await.unwrap_err().error.contains("too old"));
                assert_eq!(status(&c, &txid).await, "failed");
                assert_eq!(net.chain.read().await.mempool_len(), 0);
            } else {
                sent(&mut c, &txid).await.map_err(|e| e.error).unwrap();
                assert_eq!(net.chain.read().await.mempool_len(), 1);
                net.chain.write().await.mine_mempool();
                c.sync_and_await().await.unwrap();
                assert_eq!(status(&c, &txid).await, "confirmed");
            }
        }
    }

    #[tokio::test]
    async fn one_that_never_left_gives_its_note_back_when_it_expires() {
        let (net, mut c, own) = funded().await;
        outage(&net).await;
        let txid = signed(&mut c, &own, "x").await;
        sent(&mut c, &txid).await.unwrap_err();
        assert!(taken(&c).await.contains(&txid));
        net.chain.write().await.mine_empty_blocks(130);
        c.sync_and_await().await.unwrap();
        assert_eq!((status(&c, &txid).await.as_str(), taken(&c).await.len()), ("failed", 0));
    }

    #[tokio::test]
    async fn sending_again_what_the_server_took_although_it_said_no_is_a_success() {
        let (net, mut c, own) = funded().await;
        let txid = signed(&mut c, &own, "x").await;
        {
            let mut chain = net.chain.write().await;
            chain.lose_next_send_response = Some(LostSendDestination::Mempool);
            chain.faults.inject(Rpc::SendTransaction, Fault::Delay(Duration::ZERO));
        }
        outage(&net).await;
        assert_eq!(sent(&mut c, &txid).await.unwrap_err().broadcast, "unknown");
        assert_eq!((status(&c, &txid).await.as_str(), net.chain.read().await.mempool_len()), ("calculated", 1));
        net.chain.write().await.faults.clear(Rpc::SendTransaction);
        sent(&mut c, &txid).await.map_err(|e| e.error).unwrap();
        assert_eq!((status(&c, &txid).await.as_str(), net.chain.read().await.mempool_len()), ("transmitted", 1));
    }

    /// A way to the server whose connections can fall silent: they stay open and nothing comes through any more, as
    /// after a router forgot them. New ones work, unless the server is `down`.
    struct Line {
        uri: http::Uri,
        made: std::sync::Arc<std::sync::atomic::AtomicUsize>,
        silent: tokio::sync::watch::Sender<usize>,
        down: std::sync::Arc<AtomicBool>,
        open: tokio::task::JoinHandle<()>,
    }
    impl Line {
        async fn to(server: http::Uri) -> Self {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let uri = format!("http://{}", listener.local_addr().unwrap()).parse().unwrap();
            let (made, down): (std::sync::Arc<std::sync::atomic::AtomicUsize>, std::sync::Arc<AtomicBool>) = Default::default();
            let (hush, silent) = tokio::sync::watch::channel(0);
            let (counted, is_down) = (made.clone(), down.clone());
            let server = server.authority().unwrap().to_string();
            let open = tokio::spawn(async move {
                while let Ok((mut near, _)) = listener.accept().await {
                    if is_down.load(Ordering::Relaxed) {
                        continue;
                    }
                    let number = counted.fetch_add(1, Ordering::Relaxed) + 1;
                    let (mut silent, server) = (silent.clone(), server.clone());
                    tokio::spawn(async move {
                        let mut far = tokio::net::TcpStream::connect(server).await.unwrap();
                        tokio::select! {
                            _ = tokio::io::copy_bidirectional(&mut near, &mut far) => return,
                            _ = silent.wait_for(|up_to| number <= *up_to) => {}
                        }
                        std::future::pending::<()>().await;
                    });
                }
            });
            Self { uri, made, silent: hush, down, open }
        }
        fn made(&self) -> usize {
            self.made.load(Ordering::Relaxed)
        }
        fn hush(&self) {
            self.silent.send_replace(self.made());
        }
    }
    /// What `run` does on its ticks, until the wallet has everything up to `height`.
    async fn follows(c: &mut LightClient, sync: &mut KeepSyncing, height: u32, within: Duration) -> bool {
        let started = Instant::now();
        while started.elapsed() < within {
            let now = synced(c).await;
            if now == (Some(height), true) {
                return true;
            }
            sync.tick(c, now.1).await;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    }
    async fn on_a_line(net: &MockNet, c: &mut LightClient) -> (Line, KeepSyncing) {
        let line = Line::to(c.indexer_uri().unwrap()).await;
        c.set_indexer_uri(line.uri.clone()).await.unwrap();
        c.wallet().write().await.wallet_settings.sync_config.shutdown_on_completion = false;
        let mut sync = KeepSyncing::new(Duration::from_secs(1));
        net.chain.write().await.mine_empty_blocks(1);
        let tip = net.chain.read().await.tip();
        assert!(follows(c, &mut sync, tip, Duration::from_secs(20)).await);
        assert_eq!(line.made(), 1);
        (line, sync)
    }

    #[tokio::test]
    async fn a_connection_that_falls_silent_is_replaced_and_a_payment_sent_into_it_goes_out_once() {
        let (net, mut c, own) = funded().await;
        let (line, mut sync) = on_a_line(&net, &mut c).await;
        let txid = signed(&mut c, &own, "x").await;
        line.hush();
        assert_eq!(sent(&mut c, &txid).await.unwrap_err().broadcast, "unknown");
        assert_eq!((status(&c, &txid).await.as_str(), net.chain.read().await.mempool_len()), ("calculated", 0));
        net.chain.write().await.mine_empty_blocks(1);
        let tip = net.chain.read().await.tip();
        assert!(follows(&mut c, &mut sync, tip, Duration::from_secs(45)).await);
        assert_eq!(line.made(), 2);
        sent(&mut c, &txid).await.map_err(|e| e.error).unwrap();
        // The sync that runs may have met it in the mempool already.
        assert!(["transmitted", "mempool"].contains(&status(&c, &txid).await.as_str()));
        assert!(sent(&mut c, &txid).await.unwrap_err().error.contains("not sending it again"));
        assert_eq!(net.chain.read().await.mempool_len(), 1);
    }

    #[tokio::test]
    async fn one_that_falls_silent_in_the_middle_of_a_block_is_noticed_long_before_the_sync_gives_up() {
        let (net, mut c, _) = funded().await;
        let (line, mut sync) = on_a_line(&net, &mut c).await;
        {
            // The three lists of subtree roots are asked for one after the other, with 120 s each.
            let mut chain = net.chain.write().await;
            chain.faults.inject(Rpc::SubtreeRoots, Fault::Delay(Duration::from_secs(3)));
            chain.mine_empty_blocks(1);
        }
        while net.chain.read().await.faults.pending(Rpc::SubtreeRoots) > 0 {
            sync.tick(&mut c, true).await;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        line.hush();
        let tip = net.chain.read().await.tip();
        assert!(follows(&mut c, &mut sync, tip, Duration::from_secs(45)).await);
        assert_eq!(line.made(), 2);
    }

    #[tokio::test]
    async fn a_refusal_is_an_answer_and_does_not_stop_a_slow_sync() {
        let (net, mut c, _) = funded().await;
        let (line, mut sync) = on_a_line(&net, &mut c).await;
        {
            let mut chain = net.chain.write().await;
            chain.faults.inject(Rpc::SubtreeRoots, Fault::Delay(Duration::from_secs(5)));
            chain.faults.inject(Rpc::LightdInfo, Fault::Fail(tonic::Code::ResourceExhausted, "slow down".into()));
            chain.mine_empty_blocks(1);
        }
        let tip = net.chain.read().await.tip();
        // The new block is not known at first, so `follows` alone would not wait for the slow request.
        while net.chain.read().await.faults.pending(Rpc::SubtreeRoots) > 0 {
            sync.tick(&mut c, true).await;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(follows(&mut c, &mut sync, tip, Duration::from_secs(30)).await);
        assert_eq!(net.chain.read().await.faults.pending(Rpc::LightdInfo), 0);
        assert_eq!((sync.failed, line.made()), (false, 1));
    }

    #[tokio::test]
    async fn why_no_new_connection_could_be_made_is_told() {
        let (net, mut c, _) = funded().await;
        let (line, mut sync) = on_a_line(&net, &mut c).await;
        line.open.abort(); // nobody listens any more
        line.hush();
        let started = Instant::now();
        while sync.no_connection.is_none() && started.elapsed() < Duration::from_secs(45) {
            sync.tick(&mut c, true).await;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let told = sync.reason("x".into());
        assert!(told.starts_with("x; and no new connection") && told.contains("refused"), "{told}");
        assert_eq!(sync.reason("x".into()), "x");
    }

    #[tokio::test]
    async fn a_server_that_is_down_is_asked_again_until_it_is_back() {
        let (net, mut c, _) = funded().await;
        let (line, mut sync) = on_a_line(&net, &mut c).await;
        line.down.store(true, Ordering::Relaxed);
        line.hush();
        net.chain.write().await.mine_empty_blocks(1);
        let tip = net.chain.read().await.tip();
        assert!(!follows(&mut c, &mut sync, tip, Duration::from_secs(40)).await);
        assert_eq!((sync.failed, line.made()), (true, 1));
        line.down.store(false, Ordering::Relaxed);
        assert!(follows(&mut c, &mut sync, tip, Duration::from_secs(45)).await);
    }
}
