//! Headless Zcash testnet wallet driver for the CipherRamp G0 spike.
//!
//!   zwallet create        --dir D [--server U]             new wallet; prints address and birthday only
//!   zwallet export-ufvk   --dir D --out F                  writes the viewing key to F (0600), never to stdout
//!   zwallet import-ufvk   --dir D --ufvk-file F            watch-only wallet from that file
//!   zwallet once          --dir D [--server U]             sync to the tip, print one snapshot, exit
//!   zwallet run           --dir D [--server U]             long-running: JSON lines on stdin and stdout
//!
//! Options: --min-conf N (default 1): confirmations before a note may be spent.
//! Secrets never reach stdout or argv. RUST_LOG goes to stderr.

use std::collections::{HashMap, HashSet};
use std::io::Write as _;
use std::num::NonZeroU32;
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::{Path, PathBuf};
use std::str::FromStr as _;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt as _, BufReader};
use zcash_keys::keys::UnifiedFullViewingKey;
use zcash_protocol::memo::{Memo, MemoBytes};
use zcash_protocol::value::Zatoshis;
use zingolib::config::{ChainType, ClientConfig, WalletConfig};
use zingolib::data::PollReport;
use zingolib::data::receivers::{Receiver, transaction_request_from_receivers};
use zingolib::lightclient::{DEFAULT_REQUEST_TIMEOUT, LightClient};
use zingolib::netutils::{GrpcIndexer, Indexer as _};
use zingolib::wallet::WalletSettings;
use zingolib::{PerformanceLevel, SyncConfig, TransparentAddressDiscovery};

const DEFAULT_SERVER: &str = "https://testnet.zec.rocks:443";
/// Start scanning a little below the tip so a short reorg cannot hide the first payment.
const BIRTHDAY_MARGIN: u32 = 20;
const POLL: Duration = Duration::from_millis(250);
const BACKOFF_MIN: Duration = Duration::from_secs(5);
// Longer waits delay recovery more than they spare the server: one failed attempt costs it one request.
const BACKOFF_MAX: Duration = Duration::from_secs(15);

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
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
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
    let can_spend = w.mnemonic_phrase().is_some()
        || !w.unified_key_store.values().all(|k| matches!(k, zingolib::wallet::keys::unified::UnifiedKeyStore::View(_)));
    let address = serde_json::from_str::<Value>(&w.unified_addresses_json().dump())
        .ok()
        .and_then(|v| v[0]["encoded_address"].as_str().map(str::to_string));
    json!({"address": address, "birthday": u32::from(w.birthday()), "has_spend_key": can_spend})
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
            json!({
                "txid": t.txid.to_string(), "status": t.status.to_string(), "height": u32::from(t.blockheight),
                // Null until mined, and again once the wallet has pruned that block's header.
                "block_hash": t.status.is_confirmed().then(|| w.wallet_blocks.get(&t.blockheight)).flatten()
                    .map(|b| b.block_hash().to_string()),
                "kind": t.kind.to_string(), "fee": t.fee, "received": notes,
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

/// The known chain tip, or `None` before the first sync, and whether everything up to it has been scanned.
async fn synced(c: &LightClient) -> (Option<u32>, bool) {
    match c.sync_status().await {
        Ok(s) => (s.scan_ranges.last().map(|r| u32::from(r.block_range().end) - 1), s.is_complete()),
        Err(_) => (None, false),
    }
}

async fn send(c: &mut LightClient, cmd: &Value) -> Res<Value> {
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
    let request = transaction_request_from_receivers(receivers).map_err(|e| e.to_string())?;
    let started = Instant::now();
    let reports = c.quick_send_reported(request, zip32::AccountId::ZERO, true).await.map_err(|e| chain(&e))?;
    let r = reports.first();
    Ok(json!({
        "txid": r.txid.to_string(),
        "total_ms": started.elapsed().as_millis() as u64,
        "broadcast_ms": r.round_trip.as_millis() as u64,
    }))
}

async fn close(c: &mut LightClient) -> Res<()> {
    if c.stop_sync().is_ok() {
        let _ = tokio::time::timeout(Duration::from_secs(30), c.await_sync()).await;
    }
    c.shutdown_save_task().await.map_err(|e| e.to_string())?;
    c.flush().await.map_err(|e| e.to_string())
}

/// Long-running mode. One task owns the client; sync and disk saves run in zingolib's own tasks.
async fn run(mut c: LightClient) -> Res<()> {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdin_open = true;
    let mut poll = tokio::time::interval(POLL);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut seen: HashMap<String, String> = HashMap::new();
    let mut last_sync = (None, false);
    let mut backoff = BACKOFF_MIN;
    let mut retry_at: Option<Instant> = Some(Instant::now());
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).map_err(|e| e.to_string())?;
    c.save_task().await;
    emit(json!({"ev": "open", "wallet": describe(&c).await}));

    loop {
        tokio::select! {
            _ = term.recv() => break,
            line = lines.next_line(), if stdin_open => {
                let Ok(Some(line)) = line else { stdin_open = false; continue };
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
                            Err(e) => emit(json!({"ev": "send_failed", "id": id, "error": e})),
                        }
                    }
                    Some("balance") => emit(json!({"ev": "balance", "id": id, "balance": balance(&c).await})),
                    Some("list") => emit(json!({"ev": "list", "id": id, "transactions": transactions(&c).await?})),
                    Some("quit") => break,
                    _ => emit(json!({"ev": "error", "id": id, "error": "unknown command"})),
                }
            }
            _ = poll.tick() => {
                if let Some(at) = retry_at {
                    if Instant::now() >= at {
                        retry_at = None;
                        match c.sync().await {
                            Ok(()) => emit(json!({"ev": "sync_started"})),
                            Err(e) => {
                                emit(json!({"ev": "sync_error", "error": chain(&e), "retry_in_s": backoff.as_secs()}));
                                retry_at = Some(Instant::now() + backoff);
                                backoff = (backoff * 2).min(BACKOFF_MAX);
                            }
                        }
                    }
                } else {
                    let ended = match c.poll_sync() {
                        PollReport::NotReady => None,
                        PollReport::Ready(Ok(_)) => Some("sync ended".to_string()),
                        PollReport::Ready(Err(e)) => Some(chain(&e)),
                        PollReport::Panicked(p) => Some(format!("panic: {p}")),
                        PollReport::NoHandle => Some("sync not running".to_string()),
                    };
                    if let Some(error) = ended {
                        emit(json!({"ev": "sync_error", "error": error, "retry_in_s": backoff.as_secs()}));
                        retry_at = Some(Instant::now() + backoff);
                        backoff = (backoff * 2).min(BACKOFF_MAX);
                    }
                }
                if let Err(e) = c.check_save_error().await {
                    emit(json!({"ev": "save_error", "error": e.to_string()}));
                }
                // Read the height before the transactions and emit it after them, so that when a `height` event says
                // `complete: true`, every payment up to that height has been reported. Without it, nothing is promised.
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
                    if s.1 { backoff = BACKOFF_MIN; }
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
async fn main() -> std::process::ExitCode {
    // Wallet files hold the seed: nothing this process writes is readable by others.
    unsafe { libc::umask(0o077) };
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();
    match dispatch(std::env::args().skip(1).collect()).await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(e) => {
            emit(json!({"ev": "fatal", "error": e}));
            std::process::ExitCode::FAILURE
        }
    }
}
