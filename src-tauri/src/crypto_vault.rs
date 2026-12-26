use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Key, Nonce,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use keyring::Entry;
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    fs,
    io::Cursor,
    net::{IpAddr, Ipv4Addr},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::Manager;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

const KEYRING_SERVICE: &str = "luna-music-vault";
const KEYRING_ACCOUNT: &str = "aes256-master-key";
const NONCE_LEN: usize = 12;
const MAX_AUDIO_BYTES: usize = 80 * 1024 * 1024; // 80 MB safety cap
const MAX_ARTWORK_BYTES: usize = 8 * 1024 * 1024; // 8 MB safety cap
const STREAM_REG_MAX_BYTES_ENTRIES: usize = 2;
const STREAM_REG_MAX_TOTAL_BYTES: usize = 36 * 1024 * 1024; // 36 MB cap across cached Bytes entries
const STREAM_REG_MAX_REMOTE_ENTRIES: usize = 8;
const REMOTE_CACHE_MAX_TRACKS: usize = 3;
const REMOTE_CACHE_MAX_TRACK_BYTES: usize = 10 * 1024 * 1024; // 10 MB window per track
const REMOTE_CACHE_MAX_GLOBAL_BYTES: usize = 20 * 1024 * 1024; // 20 MB global RAM cap

static MASTER_KEY_CACHE: OnceLock<Mutex<Option<[u8; 32]>>> = OnceLock::new();
static AUDIO_CONSOLIDATED: OnceLock<AtomicBool> = OnceLock::new();
static YTDLP_INSTALL_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static YTDLP_EXEC_SEMAPHORE: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
static VISITOR_DATA_CACHE: OnceLock<tokio::sync::RwLock<HashMap<&'static str, (String, u64)>>> =
    OnceLock::new();
static LAST_WORKING_INNERTUBE: OnceLock<tokio::sync::RwLock<Option<&'static str>>> =
    OnceLock::new();
static INNERTUBE_BOT_COOLDOWN_UNTIL: OnceLock<AtomicU64> = OnceLock::new();
static ACTIVE_RESOLVE_SEQ: AtomicU64 = AtomicU64::new(0);
static HAS_IPV4_ROUTE: OnceLock<bool> = OnceLock::new();
static INNERTUBE_API_KEY_CACHE: OnceLock<tokio::sync::RwLock<Option<(String, u64)>>> =
    OnceLock::new();

static ACTIVE_STAGING_DIRS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static ACTIVE_YTDLP_PID: AtomicU32 = AtomicU32::new(0);
static LAST_WORKING_YTDLP_COOKIE: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn active_staging_dirs() -> &'static Mutex<HashSet<String>> {
    ACTIVE_STAGING_DIRS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn ytdlp_exec_semaphore() -> Arc<tokio::sync::Semaphore> {
    YTDLP_EXEC_SEMAPHORE
        .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(1)))
        .clone()
}

fn last_working_ytdlp_cookie() -> &'static Mutex<Option<String>> {
    LAST_WORKING_YTDLP_COOKIE.get_or_init(|| Mutex::new(None))
}

fn get_cached_ytdlp_cookie() -> Option<String> {
    last_working_ytdlp_cookie().lock().ok().and_then(|g| g.clone())
}

fn set_cached_ytdlp_cookie(val: Option<String>) {
    if let Ok(mut g) = last_working_ytdlp_cookie().lock() {
        *g = val;
    }
}

fn is_resolve_superseded(expected_seq: Option<u64>) -> bool {
    match expected_seq {
        Some(seq) => ACTIVE_RESOLVE_SEQ.load(Ordering::Relaxed) != seq,
        None => false,
    }
}

fn has_ipv4_route() -> bool {
    *HAS_IPV4_ROUTE.get_or_init(|| {
        std::net::UdpSocket::bind("0.0.0.0:0")
            .and_then(|s| s.connect("1.1.1.1:80"))
            .is_ok()
    })
}

#[derive(Clone)]
struct LocalStreamSource {
    url: String,
    mime_type: String,
    user_agent: Option<String>,
    attach_web_origin: bool,
    content_length: Option<u64>,
    allow_local: bool,
    prefetched_prefix: Option<Arc<Vec<u8>>>,
}

#[derive(Clone)]
enum CachedStreamEntry {
    Bytes {
        data: Arc<Vec<u8>>,
        mime_type: String,
        provider: String,
        created_ms: u64,
    },
    Remote {
        sources: Vec<LocalStreamSource>,
        duration_seconds: u64,
        provider: String,
        created_ms: u64,
    },
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct NativeStreamInfoResult {
    pub playback_mode: String,
    pub stream_url: Option<String>,
    pub mime_type: String,
    pub duration_seconds: u64,
    pub provider: String,
}

static LOCAL_STREAM_SERVER: OnceLock<tokio::sync::OnceCell<(u16, String)>> = OnceLock::new();
static LOCAL_STREAM_REGISTRY: OnceLock<tokio::sync::RwLock<HashMap<String, CachedStreamEntry>>> =
    OnceLock::new();
static LOCAL_STREAM_QUALITY_MAP: OnceLock<tokio::sync::RwLock<HashMap<String, String>>> =
    OnceLock::new();

struct RemoteByteCacheEntry {
    total_opt: Option<u64>,
    segments: Vec<(u64, Vec<u8>)>,
    created_ms: u64,
    last_upstream_ms: u64,
    last_upstream_end: u64,
    burst_until_byte: u64,
}

static REMOTE_BYTE_CACHE: OnceLock<tokio::sync::Mutex<HashMap<String, RemoteByteCacheEntry>>> =
    OnceLock::new();

fn insert_remote_cache_segment(segments: &mut Vec<(u64, Vec<u8>)>, start: u64, data: &[u8]) {
    if data.is_empty() || data.len() > REMOTE_CACHE_MAX_TRACK_BYTES {
        return;
    }
    let mut total_existing: usize = segments.iter().map(|(_, v)| v.len()).sum();
    while !segments.is_empty() && total_existing.saturating_add(data.len()) > REMOTE_CACHE_MAX_TRACK_BYTES {
        // Evict the segment furthest from the active write offset
        if let Some((drop_idx, _)) = segments
            .iter()
            .enumerate()
            .max_by_key(|(_, (s, _))| s.abs_diff(start))
        {
            let removed = segments.remove(drop_idx);
            total_existing = total_existing.saturating_sub(removed.1.len());
        } else {
            break;
        }
    }
    segments.push((start, data.to_vec()));
    segments.sort_by_key(|(s, _)| *s);
    let mut merged: Vec<(u64, Vec<u8>)> = Vec::with_capacity(segments.len());
    for (s, d) in segments.drain(..) {
        let seg_end = s.saturating_add(d.len() as u64);
        if let Some((ps, pd)) = merged.last_mut() {
            let prev_end = ps.saturating_add(pd.len() as u64);
            if s <= prev_end {
                if seg_end > prev_end {
                    let skip = (prev_end - s) as usize;
                    pd.extend_from_slice(&d[skip..]);
                }
                continue;
            }
        }
        merged.push((s, d));
    }
    *segments = merged;
}

fn remote_entry_bytes(entry: &RemoteByteCacheEntry) -> usize {
    entry.segments.iter().map(|(_, v)| v.len()).sum()
}

fn prune_remote_byte_cache(guard: &mut HashMap<String, RemoteByteCacheEntry>, preserve_key: Option<&str>, now: u64) {
    // 1. Purge expired entries (> 12 min idle)
    guard.retain(|k, e| {
        if preserve_key == Some(k.as_str()) {
            return true;
        }
        now.saturating_sub(e.created_ms) <= 12 * 60 * 1000
    });

    // 2. Enforce max track count
    while guard.len() > REMOTE_CACHE_MAX_TRACKS {
        let oldest = guard
            .iter()
            .filter(|(k, _)| preserve_key != Some(k.as_str()))
            .min_by_key(|(_, e)| e.created_ms)
            .map(|(k, _)| k.clone());
        let Some(k) = oldest else { break };
        guard.remove(&k);
    }

    // 3. Enforce global RAM byte cap
    loop {
        let total: usize = guard.values().map(remote_entry_bytes).sum();
        if total <= REMOTE_CACHE_MAX_GLOBAL_BYTES {
            break;
        }
        let victim = guard
            .iter()
            .filter(|(k, _)| preserve_key != Some(k.as_str()))
            .min_by_key(|(_, e)| e.created_ms)
            .map(|(k, _)| k.clone());
        let Some(k) = victim else { break };
        guard.remove(&k);
    }
}

fn read_remote_cache_prefix(
    segments: &[(u64, Vec<u8>)],
    start: u64,
    max_len: u64,
) -> Option<Vec<u8>> {
    if max_len == 0 {
        return None;
    }
    for (s, d) in segments {
        let end_excl = s.saturating_add(d.len() as u64);
        if *s <= start && start < end_excl {
            let inner = (start - *s) as usize;
            let avail = (d.len() - inner) as u64;
            let take = avail.min(max_len) as usize;
            if take > 0 {
                return Some(d[inner..inner + take].to_vec());
            }
        }
    }
    None
}

async fn get_cached_remote_range(
    track_id: &str,
    start: u64,
    max_len: u64,
) -> (Option<u64>, Option<Vec<u8>>) {
    let cache = REMOTE_BYTE_CACHE.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()));
    let mut guard = cache.lock().await;
    let now = now_millis();
    if let Some(entry) = guard.get(track_id) {
        if now.saturating_sub(entry.created_ms) > 12 * 60 * 1000 {
            guard.remove(track_id);
            return (None, None);
        }
        return (
            entry.total_opt,
            read_remote_cache_prefix(&entry.segments, start, max_len),
        );
    }
    (None, None)
}

async fn cache_remote_chunk(
    track_id: &str,
    total_opt: Option<u64>,
    start: u64,
    data: &[u8],
) -> Option<Vec<u8>> {
    if data.is_empty() || data.len() > REMOTE_CACHE_MAX_TRACK_BYTES {
        return None;
    }
    let cache = REMOTE_BYTE_CACHE.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()));
    let mut guard = cache.lock().await;
    let now = now_millis();
    prune_remote_byte_cache(&mut guard, Some(track_id), now);
    if guard.len() >= REMOTE_CACHE_MAX_TRACKS && !guard.contains_key(track_id) {
        if let Some(oldest) = guard
            .iter()
            .min_by_key(|(_, e)| e.created_ms)
            .map(|(k, _)| k.clone())
        {
            guard.remove(&oldest);
        }
    }
    let entry = guard
        .entry(track_id.to_string())
        .or_insert_with(|| RemoteByteCacheEntry {
            total_opt,
            segments: Vec::new(),
            created_ms: now,
            last_upstream_ms: 0,
            last_upstream_end: 0,
            burst_until_byte: 262_144,
        });
    if entry.total_opt.is_none() {
        entry.total_opt = total_opt;
    }
    entry.created_ms = now;
    insert_remote_cache_segment(&mut entry.segments, start, data);
    let promotion = if let Some(tot) = entry.total_opt {
        if tot > 0
            && tot <= STREAM_REG_MAX_TOTAL_BYTES as u64
            && entry.segments.len() == 1
            && entry.segments[0].0 == 0
            && entry.segments[0].1.len() as u64 == tot
        {
            let full = entry.segments[0].1.clone();
            if is_valid_audio_payload(&full) {
                Some(full)
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };
    if promotion.is_some() {
        guard.remove(track_id);
        return promotion;
    }
    prune_remote_byte_cache(&mut guard, Some(track_id), now);
    None
}

async fn pace_remote_upstream_if_needed(
    track_id: &str,
    start: u64,
    total_opt: Option<u64>,
    window_bytes: u64,
) {
    const INITIAL_FAST_BUFFER_BYTES: u64 = 262_144;
    const SEEK_BURST_BYTES: u64 = 262_144;
    const BASE_WINDOW_BYTES: u64 = 131_072;
    const BASE_STEADY_INTERVAL_MS: u64 = 4_200;
    let steady_interval_ms = (window_bytes
        .saturating_mul(BASE_STEADY_INTERVAL_MS)
        / BASE_WINDOW_BYTES)
        .clamp(500, 4_800);

    let wait_ms = {
        let cache = REMOTE_BYTE_CACHE.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()));
        let mut guard = cache.lock().await;
        let now = now_millis();
        let entry = guard
            .entry(track_id.to_string())
            .or_insert_with(|| RemoteByteCacheEntry {
                total_opt,
                segments: Vec::new(),
                created_ms: now,
                last_upstream_ms: 0,
                last_upstream_end: 0,
                burst_until_byte: INITIAL_FAST_BUFFER_BYTES,
            });
        let effective_total = total_opt.or(entry.total_opt);
        let is_initial = start < INITIAL_FAST_BUFFER_BYTES;
        let is_tail_probe = effective_total
            .map_or(false, |tot| tot > 131_072 && start >= tot - 131_072);
        let is_seek_jump = entry.last_upstream_end > 0
            && (start < entry.last_upstream_end.saturating_sub(8_192)
                || start > entry.last_upstream_end.saturating_add(32_768));

        if is_seek_jump {
            entry.burst_until_byte = start.saturating_add(SEEK_BURST_BYTES);
            entry.last_upstream_ms = now;
        }

        let sleep_for = if is_initial
            || is_tail_probe
            || is_seek_jump
            || start < entry.burst_until_byte
            || entry.last_upstream_ms == 0
        {
            entry.last_upstream_ms = now;
            0
        } else {
            let next_allowed = entry.last_upstream_ms.saturating_add(steady_interval_ms);
            if next_allowed > now {
                let d = (next_allowed - now).min(steady_interval_ms);
                entry.last_upstream_ms = now.saturating_add(d);
                d
            } else {
                entry.last_upstream_ms = now;
                0
            }
        };
        entry.last_upstream_end = start.saturating_add(window_bytes);
        sleep_for
    };

    if wait_ms > 0 {
        tokio::time::sleep(Duration::from_millis(wait_ms)).await;
    }
}
static PREWARM_IN_FLIGHT: OnceLock<tokio::sync::Mutex<HashSet<String>>> = OnceLock::new();
static IN_FLIGHT_STREAM_RESOLVES: OnceLock<
    tokio::sync::RwLock<
        HashMap<
            String,
            tokio::sync::watch::Receiver<Option<Result<NativeStreamInfoResult, String>>>,
        >,
    >,
> = OnceLock::new();
static STANDARD_CLIENT_CACHE: OnceLock<tokio::sync::RwLock<HashMap<u64, (reqwest::Client, u64)>>> =
    OnceLock::new();
static HTTP1_IPV4_CLIENT_CACHE: OnceLock<tokio::sync::RwLock<HashMap<u64, (reqwest::Client, u64)>>> =
    OnceLock::new();
static HOME_FEED_CACHE: OnceLock<tokio::sync::RwLock<HashMap<String, (HomeFeedResult, u64)>>> =
    OnceLock::new();

fn strip_topic_suffix(raw: &str) -> String {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    for suffix in [" - topic", " – topic", " — topic", "- topic"] {
        if lower.ends_with(suffix) {
            return trimmed[..trimmed.len() - suffix.len()].trim().to_string();
        }
    }
    trimmed.to_string()
}

fn clean_artist_lookup_name(raw: &str) -> String {
    let stripped = strip_topic_suffix(raw);
    if stripped.is_empty() {
        return String::new();
    }
    let normalized_ws: String = stripped
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    let single_artist_exceptions = [
        "tyler, the creator",
        "tyler,the creator",
        "above & beyond",
        "simon & garfunkel",
        "hall & oates",
        "mumford & sons",
        "earth, wind & fire",
        "earth,wind & fire",
        "chase & status",
        "tegan & sara",
        "brooks & dunn",
        "angus & julia stone",
        "hootie & the blowfish",
        "peter, paul and mary",
        "peter,paul and mary",
        "florence + the machine",
    ];
    if single_artist_exceptions.contains(&normalized_ws.as_str()) {
        return stripped;
    }
    let first_part = stripped.split([',', '&']).next().unwrap_or(&stripped).trim();
    let lower = first_part.to_ascii_lowercase();
    let mut cut = first_part.len();
    for pat in [" feat. ", " ft. ", " featuring "] {
        if let Some(pos) = lower.find(pat) {
            cut = cut.min(pos);
        }
    }
    let s = first_part[..cut].trim();
    if s.is_empty() {
        stripped
    } else {
        s.to_string()
    }
}

fn pick_best_ytm_artist<'a>(
    artists: &'a [ArtistSummaryResult],
    target_name: &str,
) -> Option<&'a ArtistSummaryResult> {
    let target_lower = strip_topic_suffix(target_name).to_ascii_lowercase();
    let compact_target: String = target_lower
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    artists
        .iter()
        .enumerate()
        .filter_map(|(idx, a)| {
            let is_profile = a
                .subscriber_text
                .as_deref()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
                .starts_with("profile");
            let name_lower = strip_topic_suffix(&a.name).to_ascii_lowercase();
            let compact_name: String = name_lower
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .collect();
            let mut score: i32 = if !target_lower.is_empty() && name_lower == target_lower {
                1000
            } else if !compact_target.is_empty() && compact_name == compact_target {
                900
            } else if !target_lower.is_empty() && name_lower.starts_with(&format!("{target_lower} ")) {
                450
            } else if target_lower.len() >= 3 && name_lower.contains(&target_lower) {
                250
            } else if target_lower.is_empty() {
                100
            } else {
                return None;
            };
            if is_profile {
                score -= 400;
            }
            if !a.thumbnail.trim().is_empty() {
                score += 80;
            }
            if !target_lower.is_empty() && score < 200 {
                return None;
            }
            Some((score, idx, a))
        })
        .max_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)))
        .map(|(_, _, a)| a)
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct VaultStats {
    pub runtime: String,
    pub cipher: String,
    pub key_storage: String,
    pub vault_path: String,
    pub cached_tracks: usize,
    pub cached_artwork: usize,
    pub cached_lyrics: usize,
    #[serde(default)]
    pub audio_bytes: u64,
    #[serde(default)]
    pub cache_bytes: u64,
    pub total_encrypted_bytes: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ReadAudioResult {
    pub base64: String,
    pub mime_type: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DownloadAudioResult {
    pub encrypted_bytes: u64,
    pub mime_type: String,
    pub provider: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CachedTrackSummary {
    pub track_id: String,
    pub encrypted_bytes: u64,
    pub mime_type: String,
    #[serde(default)]
    pub track_json: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ReadArtworkResult {
    pub base64: String,
    pub mime_type: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct LoadedLyricsResult {
    pub provider: String,
    pub payload_json: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PlaylistTrackResult {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: Option<String>,
    pub duration_seconds: u64,
    pub duration_label: String,
    pub thumbnail: String,
    pub source: String,
    #[serde(default)]
    pub is_audio: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PlaylistFetchResult {
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub thumbnail: String,
    pub tracks: Vec<PlaylistTrackResult>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
struct LyricsDiskRecord {
    default_provider: String,
    providers: HashMap<String, serde_json::Value>,
    updated_at: u64,
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn validate_id(id: &str) -> Result<&str, String> {
    if id.is_empty() || id.len() > 100 {
        return Err("Invalid identifier length".into());
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("Identifier contains disallowed characters".into());
    }
    Ok(id)
}

fn app_root_dir() -> Result<PathBuf, String> {
    let base = dirs::data_local_dir().ok_or("Could not resolve local app data directory")?;
    let parent = base.join("Luna Music");

    // Completely destroy and delete any existing "LunaMusic" folder inside "Luna Music"
    // and legacy "%LOCALAPPDATA%\LunaMusic" so only "offlinecache" folder is present.
    let old_luna_music = parent.join("LunaMusic");
    if old_luna_music.exists() {
        let _ = fs::remove_dir_all(&old_luna_music);
    }
    let old_root_luna = base.join("LunaMusic");
    if old_root_luna.exists() {
        let _ = fs::remove_dir_all(&old_root_luna);
    }

    let dir = parent.join("offlinecache");
    fs::create_dir_all(&dir).map_err(|e| format!("Failed creating offlinecache dir: {e}"))?;
    Ok(dir)
}

fn cache_root_dir() -> Result<PathBuf, String> {
    let dir = app_root_dir()?.join("cache");
    fs::create_dir_all(&dir).map_err(|e| format!("Failed creating cache dir: {e}"))?;
    Ok(dir)
}

fn cache_sub_dir(sub: &str) -> Result<PathBuf, String> {
    let dir = cache_root_dir()?.join(sub);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed creating cache/{sub} dir: {e}"))?;
    Ok(dir)
}

fn legacy_vault_dir() -> Option<PathBuf> {
    None
}

fn confined_path(dir: &Path, filename: &str) -> Result<PathBuf, String> {
    if filename.contains('/') || filename.contains('\\') || filename.contains("..") {
        return Err("Path traversal denied".into());
    }
    Ok(dir.join(filename))
}

fn load_or_create_master_key() -> Result<[u8; 32], String> {
    let mutex = MASTER_KEY_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = mutex.lock() {
        if let Some(cached) = *guard {
            return Ok(cached);
        }
    }

    // Attempt 1: OS Keyring (Windows Credential Manager / SecretService / Keychain)
    if let Ok(entry) = Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT) {
        if let Ok(encoded) = entry.get_password() {
            if let Ok(bytes) = B64.decode(encoded.trim()) {
                if bytes.len() == 32 {
                    let mut key = [0u8; 32];
                    key.copy_from_slice(&bytes);
                    if let Ok(mut guard) = mutex.lock() {
                        *guard = Some(key);
                    }
                    return Ok(key);
                }
            }
        }
        let mut new_key = [0u8; 32];
        OsRng.fill_bytes(&mut new_key);
        let encoded = B64.encode(new_key);
        if entry.set_password(&encoded).is_ok() {
            if let Ok(mut guard) = mutex.lock() {
                *guard = Some(new_key);
            }
            return Ok(new_key);
        }
    }

    // Attempt 2: Persistent local key file fallback (if Windows Credential Manager is unavailable or restricted)
    if let Ok(meta_dir) = cache_sub_dir("meta") {
        let key_file = meta_dir.join(".vault_master.key");
        if key_file.is_file() {
            if let Ok(bytes) = fs::read(&key_file) {
                if bytes.len() == 32 {
                    let mut key = [0u8; 32];
                    key.copy_from_slice(&bytes);
                    if let Ok(mut guard) = mutex.lock() {
                        *guard = Some(key);
                    }
                    return Ok(key);
                }
            }
        }
        let mut new_key = [0u8; 32];
        OsRng.fill_bytes(&mut new_key);
        let _ = fs::write(&key_file, &new_key);
        if let Ok(mut guard) = mutex.lock() {
            *guard = Some(new_key);
        }
        return Ok(new_key);
    }

    // Attempt 3: In-memory fallback
    let mut new_key = [0u8; 32];
    OsRng.fill_bytes(&mut new_key);
    if let Ok(mut guard) = mutex.lock() {
        *guard = Some(new_key);
    }
    Ok(new_key)
}

fn encrypt_bytes(master_key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let key = Key::<Aes256Gcm>::from_slice(master_key);
    let cipher = Aes256Gcm::new(key);

    let mut nonce_bytes = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(nonce, Payload { msg: plaintext, aad })
        .map_err(|_| "AES-256-GCM encryption failed".to_string())?;

    let mut out = Vec::with_capacity(NONCE_LEN + ciphertext.len());
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

fn decrypt_bytes(master_key: &[u8; 32], aad: &[u8], blob: &[u8]) -> Result<Vec<u8>, String> {
    if blob.len() <= NONCE_LEN {
        return Err("Encrypted payload is truncated".into());
    }
    let key = Key::<Aes256Gcm>::from_slice(master_key);
    let cipher = Aes256Gcm::new(key);
    let (nonce_bytes, ciphertext) = blob.split_at(NONCE_LEN);
    let nonce = Nonce::from_slice(nonce_bytes);

    cipher
        .decrypt(
            nonce,
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| "AES-256-GCM authentication tag verification failed".to_string())
}

fn format_reqwest_error(err: &reqwest::Error) -> String {
    use std::error::Error;
    if let Some(src) = err.source() {
        format!("{err} ({src})")
    } else {
        err.to_string()
    }
}

fn build_http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(4))
        .pool_idle_timeout(Duration::from_secs(15))
        .pool_max_idle_per_host(4)
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36");
    if timeout_secs > 0 {
        builder = builder.timeout(Duration::from_secs(timeout_secs));
    }
    builder.build().map_err(|e| format!("HTTP client error: {e}"))
}

async fn get_cached_standard_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    let now = now_millis();
    let cache = STANDARD_CLIENT_CACHE.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
    {
        let guard = cache.read().await;
        if let Some((client, created_ms)) = guard.get(&timeout_secs) {
            if now.saturating_sub(*created_ms) < 120_000 {
                return Ok(client.clone());
            }
        }
    }

    let client = build_http_client(timeout_secs)?;
    let mut guard = cache.write().await;
    guard.retain(|_, (_, ts)| now.saturating_sub(*ts) < 180_000);
    while guard.len() >= 5 {
        let oldest_key = guard
            .iter()
            .min_by_key(|(_, (_, created_ms))| *created_ms)
            .map(|(k, _)| *k);
        if let Some(ok) = oldest_key {
            guard.remove(&ok);
        } else {
            break;
        }
    }
    guard.insert(timeout_secs, (client.clone(), now_millis()));
    Ok(client)
}

fn googlevideo_url_ip_family(parsed: &reqwest::Url) -> Option<bool> {
    for (k, v) in parsed.query_pairs() {
        if k == "ip" {
            if v.contains(':') {
                return Some(false);
            }
            if v.contains('.') {
                return Some(true);
            }
        }
    }
    None
}

fn should_prefer_ipv4_for_stream(parsed: &reqwest::Url) -> bool {
    is_googlevideo_url(parsed)
        && has_ipv4_route()
        && googlevideo_url_ip_family(parsed) != Some(false)
}

async fn select_stream_client(
    base_client: &reqwest::Client,
    parsed: &reqwest::Url,
    timeout_secs: u64,
) -> reqwest::Client {
    if should_prefer_ipv4_for_stream(parsed) {
        get_cached_http1_ipv4_client(timeout_secs)
            .await
            .unwrap_or_else(|_| base_client.clone())
    } else {
        base_client.clone()
    }
}

async fn alternate_stream_client(
    parsed: &reqwest::Url,
    timeout_secs: u64,
) -> Option<reqwest::Client> {
    if !is_googlevideo_url(parsed) {
        return None;
    }
    if should_prefer_ipv4_for_stream(parsed) {
        get_cached_standard_client(timeout_secs).await.ok()
    } else if has_ipv4_route() {
        get_cached_http1_ipv4_client(timeout_secs).await.ok()
    } else {
        None
    }
}

fn build_http1_ipv4_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(4))
        .http1_only()
        .local_address(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
        .pool_idle_timeout(Duration::from_secs(15))
        .pool_max_idle_per_host(4)
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36");
    if timeout_secs > 0 {
        builder = builder.timeout(Duration::from_secs(timeout_secs));
    }
    builder.build().map_err(|e| format!("HTTP client error: {e}"))
}

async fn get_cached_http1_ipv4_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    let now = now_millis();
    let cache = HTTP1_IPV4_CLIENT_CACHE.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
    {
        let guard = cache.read().await;
        if let Some((client, created_ms)) = guard.get(&timeout_secs) {
            if now.saturating_sub(*created_ms) < 120_000 {
                return Ok(client.clone());
            }
        }
    }

    let client = build_http1_ipv4_client(timeout_secs)?;
    let mut guard = cache.write().await;
    guard.retain(|_, (_, ts)| now.saturating_sub(*ts) < 180_000);
    while guard.len() >= 4 {
        let oldest_key = guard
            .iter()
            .min_by_key(|(_, (_, created_ms))| *created_ms)
            .map(|(k, _)| *k);
        if let Some(ok) = oldest_key {
            guard.remove(&ok);
        } else {
            break;
        }
    }
    guard.insert(timeout_secs, (client.clone(), now_millis()));
    Ok(client)
}

static BINARY_DOWNLOAD_CLIENT_CELL: OnceLock<reqwest::Client> = OnceLock::new();

fn build_binary_download_client() -> Result<reqwest::Client, String> {
    if let Some(cached) = BINARY_DOWNLOAD_CLIENT_CELL.get() {
        return Ok(cached.clone());
    }
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(180))
        .pool_idle_timeout(Duration::from_secs(20))
        .pool_max_idle_per_host(2)
        .user_agent("LunaMusic/1.0")
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;
    let _ = BINARY_DOWNLOAD_CLIENT_CELL.set(client.clone());
    Ok(client)
}

fn is_disallowed_ip(ip: IpAddr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return true;
    }
    match ip {
        IpAddr::V4(v4) => v4.is_private() || v4.is_link_local() || v4.is_broadcast(),
        IpAddr::V6(v6) => {
            let seg0 = v6.segments()[0];
            (seg0 & 0xfe00) == 0xfc00 || (seg0 & 0xffc0) == 0xfe80
        }
    }
}

fn validate_external_url(raw: &str, allow_local: bool) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(raw).map_err(|_| "Invalid URL".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "https" && !(allow_local && scheme == "http") {
        return Err("Unsupported URL scheme".into());
    }
    let host = parsed.host_str().ok_or("Missing URL host")?;
    let host_lower = host.to_ascii_lowercase();
    let is_local_host = host_lower == "localhost"
        || host_lower == "127.0.0.1"
        || host_lower == "::1"
        || host_lower == "[::1]";

    if !allow_local && is_local_host {
        return Err("Loopback host not allowed".into());
    }
    if host_lower.ends_with(".local") || host_lower.ends_with(".internal") {
        return Err("Internal hostname not allowed".into());
    }
    let trimmed_ip = host_lower.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = trimmed_ip.parse::<IpAddr>() {
        if !(allow_local && ip.is_loopback()) && is_disallowed_ip(ip) {
            return Err("Private/reserved IP target blocked".into());
        }
    }
    Ok(parsed)
}

fn unwrap_proxy_image_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(parsed) = reqwest::Url::parse(trimmed) {
        if let Some((_, proxied_host)) = parsed.query_pairs().find(|(k, _)| k == "host") {
            let host = proxied_host.trim();
            let valid_host = !host.is_empty()
                && host.contains('.')
                && host
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
            if valid_host {
                let mut out = format!("https://{host}{}", parsed.path());
                let remaining: Vec<(String, String)> = parsed
                    .query_pairs()
                    .filter(|(k, _)| k != "host")
                    .map(|(k, v)| (k.into_owned(), v.into_owned()))
                    .collect();
                if let Ok(mut rebuilt) = reqwest::Url::parse(&out) {
                    if !remaining.is_empty() {
                        rebuilt.query_pairs_mut().extend_pairs(remaining);
                    }
                    out = rebuilt.to_string();
                }
                return out;
            }
        }
    }
    trimmed.to_string()
}

fn is_google_size_path_segment(seg: &str) -> bool {
    let mut chars = seg.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if first == 's' {
        let rest: String = chars.collect();
        return rest
            .split('-')
            .next()
            .map(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
            .unwrap_or(false);
    }
    if first == 'w' && seg.contains("-h") {
        let parts: Vec<&str> = seg.split('-').collect();
        return parts.len() >= 2
            && parts[0].strip_prefix('w').map(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit())).unwrap_or(false)
            && parts[1].strip_prefix('h').map(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit())).unwrap_or(false);
    }
    false
}

fn upgrade_google_cdn_url(raw: &str, eq_token: &str) -> String {
    if let Ok(mut parsed) = reqwest::Url::parse(raw) {
        let path = parsed.path().to_string();
        let new_path = if let Some((prefix, last)) = path.rsplit_once('/') {
            if let Some(pos) = last.rfind('=') {
                let updated_last = format!("{}={eq_token}", &last[..pos]);
                format!("{prefix}/{updated_last}")
            } else if is_google_size_path_segment(last) {
                format!("{prefix}/{eq_token}")
            } else {
                format!("{path}={eq_token}")
            }
        } else {
            format!("{path}={eq_token}")
        };
        parsed.set_path(&new_path);
        parsed.set_query(None);
        parsed.set_fragment(None);
        return parsed.to_string();
    }
    let before_q = raw.split(['?', '#']).next().unwrap_or(raw);
    let base = if let Some(pos) = before_q.rfind('=') {
        let after = &before_q[pos..];
        if !after.contains('/') {
            &before_q[..pos]
        } else {
            before_q
        }
    } else {
        before_q
    };
    format!("{base}={eq_token}")
}

fn normalize_avatar_url(raw: &str) -> String {
    let unwrapped = unwrap_proxy_image_url(raw);
    if unwrapped.contains("googleusercontent.com") || unwrapped.contains("ggpht.com") {
        return upgrade_google_cdn_url(&unwrapped, "s512-c-k-c0x00ffffff-no-rj");
    }
    unwrapped
}

fn sniff_audio_mime(bytes: &[u8], header_mime: Option<&str>) -> String {
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        return "audio/mp4".to_string();
    }
    if bytes.len() >= 4 && bytes[0] == 0x1A && bytes[1] == 0x45 && bytes[2] == 0xDF && bytes[3] == 0xA3 {
        return "audio/webm".to_string();
    }
    if bytes.len() >= 4 && &bytes[0..4] == b"OggS" {
        return "audio/ogg".to_string();
    }
    if bytes.len() >= 4 && &bytes[0..4] == b"fLaC" {
        return "audio/flac".to_string();
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        return "audio/wav".to_string();
    }
    if bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xF6) == 0xF0 {
        return "audio/aac".to_string();
    }
    if (bytes.len() >= 3 && &bytes[0..3] == b"ID3")
        || (bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0)
    {
        return "audio/mpeg".to_string();
    }
    if let Some(h) = header_mime {
        let base = h.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if base.starts_with("audio/") {
            return base;
        }
    }
    "audio/mp4".to_string()
}

fn looks_like_html_or_json(bytes: &[u8]) -> bool {
    let sample_len = bytes.len().min(64);
    let prefix = String::from_utf8_lossy(&bytes[..sample_len])
        .trim_start()
        .to_ascii_lowercase();
    prefix.starts_with("<!doctype")
        || prefix.starts_with("<html")
        || prefix.starts_with("<?xml")
        || prefix.starts_with('{')
}

fn sniff_image_mime(bytes: &[u8], header_mime: Option<&str>) -> String {
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return "image/jpeg".to_string();
    }
    if bytes.len() >= 8 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        return "image/png".to_string();
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp".to_string();
    }
    if bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        return "image/gif".to_string();
    }
    if let Some(h) = header_mime {
        let base = h.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if base.starts_with("image/") {
            return base;
        }
    }
    "image/jpeg".to_string()
}

fn is_complete_audio_container(bytes: &[u8]) -> bool {
    if bytes.len() < 16384 || bytes.len() > MAX_AUDIO_BYTES || looks_like_html_or_json(bytes) {
        return false;
    }

    // Reject un-remuxed HLS MPEG-TS streams (0x47 sync byte every 188 bytes) that <audio> cannot decode
    if bytes.len() >= 377 && bytes[0] == 0x47 && bytes[188] == 0x47 && bytes[376] == 0x47 {
        return false;
    }

    // Validate ISO BMFF (MP4/M4A): walk top-level boxes cleanly to catch truncated mdat/moof/moov
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let mut pos = 0usize;
        let mut seen_moov = false;
        let mut seen_mdat = false;

        while pos + 8 <= bytes.len() {
            let size32 = u32::from_be_bytes([
                bytes[pos],
                bytes[pos + 1],
                bytes[pos + 2],
                bytes[pos + 3],
            ]) as u64;
            let box_type = &bytes[pos + 4..pos + 8];
            let box_len: usize = if size32 == 1 {
                if pos + 16 > bytes.len() {
                    return false;
                }
                let size64 = u64::from_be_bytes([
                    bytes[pos + 8],
                    bytes[pos + 9],
                    bytes[pos + 10],
                    bytes[pos + 11],
                    bytes[pos + 12],
                    bytes[pos + 13],
                    bytes[pos + 14],
                    bytes[pos + 15],
                ]);
                if size64 < 16 || size64 > (bytes.len() - pos) as u64 {
                    return false;
                }
                size64 as usize
            } else if size32 == 0 {
                bytes.len() - pos
            } else {
                if size32 < 8 {
                    return false;
                }
                size32 as usize
            };

            if pos.saturating_add(box_len) > bytes.len() {
                return false;
            }
            if box_type == b"moov" {
                seen_moov = true;
            } else if box_type == b"mdat" {
                seen_mdat = true;
            }
            pos += box_len;
            if size32 == 0 {
                break;
            }
        }

        if bytes.len().saturating_sub(pos) > 64 {
            return false;
        }
        return seen_moov && seen_mdat;
    }

    true
}

fn has_mp4_video_track(bytes: &[u8]) -> bool {
    if bytes.len() < 24 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let check_slice = |slice: &[u8]| -> bool {
        slice.windows(16).any(|w| {
            &w[0..4] == b"hdlr"
                && w[4] == 0
                && w[8..12] == [0, 0, 0, 0]
                && &w[12..16] == b"vide"
        })
    };
    let head_end = bytes.len().min(2 * 1024 * 1024);
    if check_slice(&bytes[..head_end]) {
        return true;
    }
    if bytes.len() > head_end {
        let tail_start = bytes.len().saturating_sub(2 * 1024 * 1024);
        if check_slice(&bytes[tail_start..]) {
            return true;
        }
    }
    false
}

fn is_valid_audio_payload(bytes: &[u8]) -> bool {
    if !is_complete_audio_container(bytes) {
        return false;
    }
    if has_mp4_video_track(bytes) {
        return false;
    }
    // WebM / Matroska EBML header: 0x1A 0x45 0xDF 0xA3 (Opus / Vorbis)
    let is_webm = bytes.len() >= 4 && bytes[0] == 0x1A && bytes[1] == 0x45 && bytes[2] == 0xDF && bytes[3] == 0xA3;
    if is_webm {
        return true;
    }
    // Ogg container: OggS
    if bytes.len() >= 4 && &bytes[0..4] == b"OggS" {
        return true;
    }
    // MP3 (ID3 or sync header)
    if (bytes.len() >= 3 && &bytes[0..3] == b"ID3")
        || (bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0)
    {
        return true;
    }
    // FLAC (fLaC)
    if bytes.len() >= 4 && &bytes[0..4] == b"fLaC" {
        return true;
    }
    // MP4 / M4A (ftyp)
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        return is_complete_audio_container(bytes);
    }

    true
}

fn is_complete_m4a_container(bytes: &[u8]) -> bool {
    is_valid_audio_payload(bytes)
}

fn is_dark_letterbox_row(rgb: &image::RgbImage, y: u32, w: u32) -> bool {
    let samples = 24u32.min(w.max(1));
    let mut non_black = 0u32;
    for i in 0..samples {
        let x = if samples == 1 {
            0
        } else {
            (i * (w - 1)) / (samples - 1)
        };
        let p = rgb.get_pixel(x, y);
        let max_ch = p[0].max(p[1]).max(p[2]);
        if max_ch > 24 {
            non_black += 1;
            if non_black > 1 {
                return false;
            }
        }
    }
    true
}

fn is_dark_pillarbox_col(rgb: &image::RgbImage, x: u32, top: u32, bottom_excl: u32) -> bool {
    let h = bottom_excl.saturating_sub(top);
    if h == 0 {
        return false;
    }
    let samples = 24u32.min(h);
    let mut non_black = 0u32;
    for i in 0..samples {
        let y = if samples == 1 {
            top
        } else {
            top + (i * (h - 1)) / (samples - 1)
        };
        let p = rgb.get_pixel(x, y);
        let max_ch = p[0].max(p[1]).max(p[2]);
        if max_ch > 24 {
            non_black += 1;
            if non_black > 1 {
                return false;
            }
        }
    }
    true
}

fn crop_artwork_to_square(bytes: &[u8]) -> Option<(Vec<u8>, String)> {
    let dyn_img = image::load_from_memory(bytes).ok()?;
    let w = dyn_img.width();
    let h = dyn_img.height();
    if w < 16 || h < 16 {
        return None;
    }

    let rgb = dyn_img.to_rgb8();
    let mut top = 0u32;
    let mut bottom = h;
    let mut left = 0u32;
    let mut right = w;

    let max_v_trim = h / 3;
    let mut scan_top = 0u32;
    while scan_top < max_v_trim && is_dark_letterbox_row(&rgb, scan_top, w) {
        scan_top += 1;
    }
    let mut scan_bottom = h;
    while scan_bottom > h.saturating_sub(max_v_trim)
        && scan_bottom > scan_top.saturating_add(h / 3)
        && is_dark_letterbox_row(&rgb, scan_bottom - 1, w)
    {
        scan_bottom -= 1;
    }

    if w != h {
        if scan_top >= 4 || (h - scan_bottom) >= 4 {
            top = scan_top;
            bottom = scan_bottom;
        }
        let max_h_trim = w / 3;
        let mut scan_left = 0u32;
        while scan_left < max_h_trim && is_dark_pillarbox_col(&rgb, scan_left, top, bottom) {
            scan_left += 1;
        }
        let mut scan_right = w;
        while scan_right > w.saturating_sub(max_h_trim)
            && scan_right > scan_left.saturating_add(w / 3)
            && is_dark_pillarbox_col(&rgb, scan_right - 1, top, bottom)
        {
            scan_right -= 1;
        }
        if scan_left >= 4 || (w - scan_right) >= 4 {
            left = scan_left;
            right = scan_right;
        }
    } else {
        // For square inputs, only strip symmetrical baked-in letterbox bars (e.g. padded 16:9 art)
        let bottom_bar = h - scan_bottom;
        let min_bar = (h / 14).max(8);
        if scan_top >= min_bar
            && bottom_bar >= min_bar
            && (scan_top as i32 - bottom_bar as i32).abs() <= (h / 10) as i32
        {
            top = scan_top;
            bottom = scan_bottom;
        }
    }

    let cw = right.saturating_sub(left);
    let ch = bottom.saturating_sub(top);
    if cw < 16 || ch < 16 {
        return None;
    }

    if cw == ch && left == 0 && top == 0 && cw == w && ch == h {
        return None;
    }

    let side = cw.min(ch);
    let crop_x = left + (cw - side) / 2;
    let crop_y = top + (ch - side) / 2;

    let cropped = image::imageops::crop_imm(&rgb, crop_x, crop_y, side, side).to_image();
    let mut cursor = Cursor::new(Vec::new());
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cursor, 92);
    <image::codecs::jpeg::JpegEncoder<_> as image::ImageEncoder>::write_image(
        encoder,
        cropped.as_raw(),
        cropped.width(),
        cropped.height(),
        image::ExtendedColorType::Rgb8,
    )
    .ok()?;
    let encoded = cursor.into_inner();
    if encoded.is_empty() {
        None
    } else {
        Some((encoded, "image/jpeg".to_string()))
    }
}

const AUDIO_EXTS: &[&str] = &["m4a", "opus", "webm", "mp4", "mp3", "ogg", "aac", "flac", "wav"];

fn cleanup_other_audio_files(audio_dir: &Path, id: &str) {
    for ext in AUDIO_EXTS {
        for prefix in ["", "track_"] {
            let raw_path = audio_dir.join(format!("{prefix}{id}.{ext}"));
            if raw_path.is_file() {
                let _ = fs::remove_file(raw_path);
            }
            let part_path = audio_dir.join(format!("{prefix}{id}.{ext}.part"));
            if part_path.is_file() {
                let _ = fs::remove_file(part_path);
            }
        }
    }
    let alt_enc = audio_dir.join(format!("{id}.enc"));
    if alt_enc.is_file() {
        let _ = fs::remove_file(alt_enc);
    }
    for prefix in ["", "track_"] {
        let meta_path = audio_dir.join(format!("{prefix}{id}.meta.json"));
        if meta_path.is_file() {
            let _ = fs::remove_file(meta_path);
        }
    }
}

fn load_offline_vault_audio(id: &str) -> Option<(Vec<u8>, String)> {
    let audio_dir = cache_sub_dir("audio").ok()?;
    consolidate_audio_cache(&audio_dir);

    if let Ok(master_key) = load_or_create_master_key() {
        for candidate in [
            audio_dir.join(format!("track_{id}.enc")),
            audio_dir.join(format!("{id}.enc")),
        ] {
            if candidate.is_file() {
                if let Ok(blob) = fs::read(&candidate) {
                    if let Ok(plaintext) = decrypt_bytes(&master_key, id.as_bytes(), &blob) {
                        if is_valid_audio_payload(&plaintext) {
                            let mime = sniff_audio_mime(&plaintext, None);
                            return Some((plaintext, mime));
                        }
                    }
                }
            }
        }
        if let Some(legacy_dir) = legacy_vault_dir() {
            for candidate in [
                legacy_dir.join(format!("track_{id}.enc")),
                legacy_dir.join(format!("{id}.enc")),
            ] {
                if candidate.is_file() {
                    if let Ok(blob) = fs::read(&candidate) {
                        if let Ok(plaintext) = decrypt_bytes(&master_key, id.as_bytes(), &blob) {
                            if is_valid_audio_payload(&plaintext) {
                                let mime = sniff_audio_mime(&plaintext, None);
                                return Some((plaintext, mime));
                            }
                        }
                    }
                }
            }
        }
    }

    for ext in AUDIO_EXTS {
        for prefix in ["track_", ""] {
            let raw_path = audio_dir.join(format!("{prefix}{id}.{ext}"));
            if raw_path.is_file() {
                if let Ok(raw_audio) = fs::read(&raw_path) {
                    if is_valid_audio_payload(&raw_audio) {
                        let mime = sniff_audio_mime(&raw_audio, None);
                        return Some((raw_audio, mime));
                    }
                }
            }
        }
    }

    None
}

fn save_encrypted_audio_files(
    id: &str,
    raw_audio: &[u8],
    _mime_type: &str,
) -> Result<u64, String> {
    if !is_complete_audio_container(raw_audio) {
        return Err("Refusing to save incomplete or truncated audio file".into());
    }
    let audio_dir = cache_sub_dir("audio")?;
    let master_key = load_or_create_master_key()?;
    let encrypted = encrypt_bytes(&master_key, id.as_bytes(), raw_audio)?;

    // Atomic temp-write -> rename so interrupted writes never leave partial track_{id}.enc files
    let enc_path = audio_dir.join(format!("track_{id}.enc"));
    let tmp_path = audio_dir.join(format!("track_{id}.enc.tmp"));
    fs::write(&tmp_path, &encrypted)
        .map_err(|e| format!("Failed writing temp encrypted audio cache: {e}"))?;
    if let Err(e) = fs::rename(&tmp_path, &enc_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed finalizing encrypted audio cache: {e}"));
    }

    cleanup_other_audio_files(&audio_dir, id);

    Ok(encrypted.len() as u64)
}

fn consolidate_audio_cache(audio_dir: &Path) {
    let flag = AUDIO_CONSOLIDATED.get_or_init(|| AtomicBool::new(false));
    if flag.swap(true, Ordering::SeqCst) {
        return;
    }
    let Ok(entries) = fs::read_dir(audio_dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(filename) = path.file_name().and_then(|n| n.to_str()) else { continue };

        if filename.starts_with('.') {
            continue;
        }

        if filename.ends_with(".meta.json") || filename.ends_with(".enc.tmp") {
            let _ = fs::remove_file(&path);
            continue;
        }

        // Consolidate legacy {id}.enc -> track_{id}.enc
        if filename.ends_with(".enc") && !filename.starts_with("track_") {
            if let Some(id) = filename.strip_suffix(".enc") {
                if validate_id(id).is_ok() {
                    let canonical = audio_dir.join(format!("track_{id}.enc"));
                    if canonical.is_file() {
                        let _ = fs::remove_file(&path);
                    } else {
                        let _ = fs::rename(&path, &canonical);
                    }
                }
            }
            continue;
        }

        // Verify canonical track_{id}.enc wasn't saved partially by earlier versions
        if let Some(id) = filename.strip_prefix("track_").and_then(|s| s.strip_suffix(".enc")) {
            if validate_id(id).is_ok() {
                if let Ok(blob) = fs::read(&path) {
                    if let Ok(master_key) = load_or_create_master_key() {
                        if let Ok(plaintext) = decrypt_bytes(&master_key, id.as_bytes(), &blob) {
                            if !is_complete_audio_container(&plaintext) {
                                let _ = fs::remove_file(&path);
                            }
                        }
                    }
                }
            }
            continue;
        }

        // Consolidate any leftover unencrypted audio files into single track_{id}.enc and delete raw file
        let is_audio = AUDIO_EXTS.iter().any(|ext| filename.ends_with(&format!(".{ext}")));
        if !is_audio {
            continue;
        }

        let base = filename.strip_prefix("track_").unwrap_or(filename);
        let Some((id, _ext)) = base.rsplit_once('.') else { continue };
        if validate_id(id).is_err() {
            continue;
        }

        let canonical = audio_dir.join(format!("track_{id}.enc"));
        if !canonical.is_file() {
            if let Ok(raw_audio) = fs::read(&path) {
                if is_complete_audio_container(&raw_audio) {
                    if let Ok(master_key) = load_or_create_master_key() {
                        if let Ok(encrypted) = encrypt_bytes(&master_key, id.as_bytes(), &raw_audio) {
                            let _ = fs::write(&canonical, &encrypted);
                        }
                    }
                }
            }
        }
        if canonical.is_file()
            && fs::metadata(&canonical)
                .map(|m| m.len() > NONCE_LEN as u64)
                .unwrap_or(false)
        {
            let _ = fs::remove_file(&path);
        }
    }

    // Sweep stale unencrypted yt-dlp temp staging dirs older than 5 minutes
    if let Ok(tmp_root) = cache_sub_dir("tmp") {
        if let Ok(tmp_entries) = fs::read_dir(&tmp_root) {
            for entry in tmp_entries.flatten() {
                let p = entry.path();
                let is_stale = entry
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .is_some_and(|age| age > Duration::from_secs(300));
                if is_stale {
                    if p.is_dir() {
                        let _ = fs::remove_dir_all(&p);
                    } else {
                        let _ = fs::remove_file(&p);
                    }
                }
            }
        }
    }
}

fn cleanup_track_tmp_dirs(track_id: &str) {
    let prefix = format!("{track_id}_");
    let active_snapshot: HashSet<String> = active_staging_dirs()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    if let Ok(tmp_root) = cache_sub_dir("tmp") {
        if let Ok(entries) = fs::read_dir(&tmp_root) {
            for entry in entries.flatten() {
                let p = entry.path();
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if name.starts_with(&prefix) && !active_snapshot.contains(name) {
                        if p.is_dir() {
                            let _ = fs::remove_dir_all(&p);
                        } else {
                            let _ = fs::remove_file(&p);
                        }
                    }
                }
            }
        }
    }
}

fn parse_content_range_total(header_val: Option<&str>) -> Option<(u64, u64, u64)> {
    let raw = header_val?.trim();
    let rest = raw.strip_prefix("bytes ")?.trim();
    let (range_part, total_part) = rest.split_once('/')?;
    if total_part.trim() == "*" {
        return None;
    }
    let total = total_part.trim().parse::<u64>().ok()?;
    let (start_s, end_s) = range_part.split_once('-')?;
    let start = start_s.trim().parse::<u64>().ok()?;
    let end = end_s.trim().parse::<u64>().ok()?;
    Some((start, end, total))
}

fn should_attach_web_origin(parsed: &reqwest::Url, attach_override: Option<bool>) -> bool {
    if let Some(force) = attach_override {
        return force;
    }
    let is_googlevideo = parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase().ends_with("googlevideo.com"))
        .unwrap_or(false);
    if !is_googlevideo {
        return false;
    }
    let lower = parsed.as_str().to_ascii_lowercase();
    if lower.contains("c=android") || lower.contains("c=ios") {
        return false;
    }
    lower.contains("c=web")
        || lower.contains("c=mweb")
        || lower.contains("c=tvhtml5")
}

async fn read_response_bytes_with_stall_timeout(
    mut resp: reqwest::Response,
    idle_secs: u64,
    max_total_secs: u64,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let cap = resp
        .content_length()
        .and_then(|n| usize::try_from(n).ok())
        .map(|n| n.min(max_bytes))
        .unwrap_or(65_536);
    let mut out = Vec::with_capacity(cap);
    let overall_deadline = tokio::time::Instant::now() + Duration::from_secs(max_total_secs);
    loop {
        let now = tokio::time::Instant::now();
        if now >= overall_deadline {
            return Err("Stream read timed out".to_string());
        }
        let wait_for = (overall_deadline - now).min(Duration::from_secs(idle_secs));
        match tokio::time::timeout(wait_for, resp.chunk()).await {
            Ok(Ok(Some(piece))) => {
                if out.len().saturating_add(piece.len()) > max_bytes {
                    return Err("Audio stream exceeds maximum size cap".into());
                }
                out.extend_from_slice(&piece);
            }
            Ok(Ok(None)) => return Ok(out),
            Ok(Err(e)) => {
                return Err(format!("Failed reading stream bytes: {}", format_reqwest_error(&e)));
            }
            Err(_) => return Err("Stream read timed out".to_string()),
        }
    }
}

async fn download_audio_single_get(
    client: &reqwest::Client,
    parsed: &reqwest::Url,
    attach_web_origin: bool,
    hint_mime: Option<&str>,
    ua_override: Option<&str>,
) -> Result<(Vec<u8>, String), String> {
    let mut req = client.get(parsed.clone()).header("Accept", "*/*");
    if let Some(ua) = ua_override {
        req = req.header("User-Agent", ua);
    }
    if attach_web_origin {
        req = req
            .header("Origin", "https://www.youtube.com")
            .header("Referer", "https://www.youtube.com/");
    }

    let resp = tokio::time::timeout(Duration::from_secs(10), req.send())
        .await
        .map_err(|_| "Direct stream request timed out".to_string())?
        .map_err(|e| format!("Direct stream request failed: {}", format_reqwest_error(&e)))?;

    let status = resp.status();
    if !status.is_success() {
        return Err(format!("Upstream returned HTTP {status}"));
    }

    let header_mime = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    if let Some(ref ct) = header_mime {
        let lower = ct.to_ascii_lowercase();
        if lower.contains("text/html") || lower.contains("application/json") {
            return Err(format!("Unexpected content-type: {ct}"));
        }
    }

    let content_length = resp.content_length();
    if let Some(cl) = content_length {
        if cl > MAX_AUDIO_BYTES as u64 {
            return Err("Audio stream exceeds maximum size cap".into());
        }
    }

    let vec = read_response_bytes_with_stall_timeout(resp, 12, 65, MAX_AUDIO_BYTES).await?;

    if let Some(cl) = content_length {
        if vec.len() as u64 != cl {
            return Err(format!(
                "Truncated direct audio stream ({} != {cl})",
                vec.len()
            ));
        }
    }

    if !is_complete_audio_container(&vec) {
        return Err("Direct downloaded audio stream was incomplete or corrupted".into());
    }

    let mime = sniff_audio_mime(&vec, header_mime.as_deref().or(hint_mime));
    Ok((vec, mime))
}

async fn download_audio_ranged(
    client: &reqwest::Client,
    parsed: &reqwest::Url,
    attach_web_origin: bool,
    hint_mime: Option<&str>,
    ua_override: Option<&str>,
) -> Result<(Vec<u8>, String), String> {
    const PROBE_END: usize = 524_287; // 512 KB initial probe + fast failure detection
    let mut probe_req = client
        .get(parsed.clone())
        .header("Accept", "*/*")
        .header("Range", format!("bytes=0-{PROBE_END}"));
    if let Some(ua) = ua_override {
        probe_req = probe_req.header("User-Agent", ua);
    }
    if attach_web_origin {
        probe_req = probe_req
            .header("Origin", "https://www.youtube.com")
            .header("Referer", "https://www.youtube.com/");
    }

    let resp = tokio::time::timeout(Duration::from_secs(8), probe_req.send())
        .await
        .map_err(|_| "Stream probe timed out".to_string())?
        .map_err(|e| format!("Stream request failed: {e}"))?;

    let status = resp.status();
    if !status.is_success() {
        return Err(format!("Upstream returned HTTP {status}"));
    }

    let header_mime = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    if let Some(ref ct) = header_mime {
        let lower = ct.to_ascii_lowercase();
        if lower.contains("text/html") || lower.contains("application/json") {
            return Err(format!("Unexpected content-type: {ct}"));
        }
    }

    let content_range_hdr = resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let content_length = resp.content_length();

    if let Some(cl) = content_length {
        if cl > MAX_AUDIO_BYTES as u64 {
            return Err("Audio stream exceeds maximum size cap".into());
        }
    }

    // Read probe response body (either whole file if 200 OK using stall timeout, or <=512KB chunk if 206)
    let first_chunk = if status == reqwest::StatusCode::PARTIAL_CONTENT {
        tokio::time::timeout(Duration::from_secs(14), resp.bytes())
            .await
            .map_err(|_| "Stream read timed out".to_string())?
            .map_err(|e| format!("Failed reading stream bytes: {e}"))?
            .to_vec()
    } else {
        read_response_bytes_with_stall_timeout(resp, 12, 65, MAX_AUDIO_BYTES).await?
    };

    let full_bytes: Vec<u8> = if status == reqwest::StatusCode::PARTIAL_CONTENT {
        if let Some((start, end, total_len)) = parse_content_range_total(content_range_hdr.as_deref()) {
            if start != 0 || end < start || total_len > MAX_AUDIO_BYTES as u64 || total_len < 16384 {
                return Err("Invalid ranged audio metadata".into());
            }
            let expected_first = (end - start + 1) as usize;
            if first_chunk.len() != expected_first {
                return Err("Truncated initial audio range chunk".into());
            }

            if end + 1 >= total_len {
                first_chunk
            } else {
                let total_usize = total_len as usize;
                let mut assembled = vec![0u8; total_usize];
                assembled[..first_chunk.len()].copy_from_slice(&first_chunk);

                let remaining_start = first_chunk.len();
                let remaining_bytes = total_usize - remaining_start;
                let chunk_size = ((remaining_bytes + 5) / 6).clamp(262_144, 524_288);
                let mut ranges = VecDeque::new();
                let mut offset = remaining_start;
                while offset < total_usize {
                    let chunk_end = (offset + chunk_size).min(total_usize) - 1;
                    ranges.push_back((offset, chunk_end));
                    offset = chunk_end + 1;
                }

                let queue = Arc::new(tokio::sync::Mutex::new(ranges));
                let ua_owned = ua_override.map(|s| s.to_string());
                let worker_count = 1usize;
                let mut handles = Vec::with_capacity(worker_count);

                for _ in 0..worker_count {
                    let c = client.clone();
                    let u = parsed.clone();
                    let q = queue.clone();
                    let ua_w = ua_owned.clone();
                    handles.push(tokio::spawn(async move {
                        let mut parts: Vec<(usize, Vec<u8>)> = Vec::new();
                        loop {
                            let next_range = {
                                let mut guard = q.lock().await;
                                guard.pop_front()
                            };
                            let Some((s, e_incl)) = next_range else {
                                break;
                            };
                            let expected_len = e_incl - s + 1;
                            let mut fetched: Option<Vec<u8>> = None;
                            let mut last_err = String::new();

                            for attempt in 0..2 {
                                let mut req = c
                                    .get(u.clone())
                                    .header("Accept", "*/*")
                                    .header("Range", format!("bytes={s}-{e_incl}"));
                                if let Some(ref ua) = ua_w {
                                    req = req.header("User-Agent", ua);
                                }
                                if attach_web_origin {
                                    req = req
                                        .header("Origin", "https://www.youtube.com")
                                        .header("Referer", "https://www.youtube.com/");
                                }

                                let res = tokio::time::timeout(Duration::from_secs(18), async {
                                    let r = req.send().await.map_err(|e| (false, e.to_string()))?;
                                    let st = r.status();
                                    if st == reqwest::StatusCode::FORBIDDEN
                                        || st == reqwest::StatusCode::NOT_FOUND
                                        || st == reqwest::StatusCode::GONE
                                    {
                                        return Err((true, format!("Upstream returned HTTP {st}")));
                                    }
                                    if !st.is_success() {
                                        return Err((false, format!("Upstream returned HTTP {st}")));
                                    }
                                    let b = r.bytes().await.map_err(|e| (false, e.to_string()))?;
                                    if b.len() != expected_len {
                                        return Err((
                                            false,
                                            format!(
                                                "Incomplete chunk ({} != {expected_len})",
                                                b.len()
                                            ),
                                        ));
                                    }
                                    Ok(b.to_vec())
                                })
                                .await;

                                match res {
                                    Ok(Ok(bytes)) => {
                                        fetched = Some(bytes);
                                        break;
                                    }
                                    Ok(Err((fatal, msg))) => {
                                        last_err = msg;
                                        if fatal {
                                            return Err(last_err);
                                        }
                                    }
                                    Err(_) => {
                                        last_err = "Audio chunk timed out".to_string();
                                    }
                                }
                                if attempt == 0 {
                                    tokio::time::sleep(Duration::from_millis(100)).await;
                                }
                            }

                            match fetched {
                                Some(b) => parts.push((s, b)),
                                None => return Err(last_err),
                            }
                        }
                        Ok::<Vec<(usize, Vec<u8>)>, String>(parts)
                    }));
                }

                let mut written = remaining_start;
                for h in handles {
                    let parts = h
                        .await
                        .map_err(|_| "Audio download worker panicked".to_string())??;
                    for (start_off, data) in parts {
                        let end_off = start_off + data.len();
                        if end_off > total_usize {
                            return Err("Audio chunk offset out of bounds".into());
                        }
                        assembled[start_off..end_off].copy_from_slice(&data);
                        written += data.len();
                    }
                }

                if written != total_usize {
                    return Err(format!(
                        "Incomplete parallel audio download ({written} != {total_usize})"
                    ));
                }
                assembled
            }
        } else {
            // 206 without known total size — validate against Content-Length if present
            if let Some(cl) = content_length {
                if first_chunk.len() as u64 != cl {
                    return Err("Truncated 206 audio stream".into());
                }
            }
            first_chunk.to_vec()
        }
    } else {
        // 200 OK full stream
        if let Some(cl) = content_length {
            if first_chunk.len() as u64 != cl {
                return Err(format!(
                    "Truncated audio stream ({} != {cl})",
                    first_chunk.len()
                ));
            }
        }
        first_chunk.to_vec()
    };

    if !is_complete_audio_container(&full_bytes) {
        return Err("Downloaded audio stream was incomplete or corrupted".into());
    }

    let mime = sniff_audio_mime(&full_bytes, header_mime.as_deref().or(hint_mime));
    Ok((full_bytes, mime))
}

fn is_googlevideo_url(parsed: &reqwest::Url) -> bool {
    parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase().ends_with(".googlevideo.com"))
        .unwrap_or(false)
}

async fn download_audio_googlevideo_chunked(
    client: &reqwest::Client,
    parsed: &reqwest::Url,
    total_len: u64,
    attach_web_origin: bool,
    hint_mime: Option<&str>,
    ua_override: Option<&str>,
) -> Result<(Vec<u8>, String), String> {
    if total_len < 16384 || total_len > MAX_AUDIO_BYTES as u64 {
        return Err("GoogleVideo content length outside allowed audio bounds".into());
    }

    const CHUNK_SIZE: usize = 524_288; // 512 KB chunks fetched sequentially to minimize burst data spikes
    const WORKER_COUNT: usize = 1;

    let total_usize = total_len as usize;
    let mut assembled = vec![0u8; total_usize];

    // Probe chunk 0 first before spawning parallel workers so stalled CDN edges fail fast
    let first_end = (CHUNK_SIZE.min(total_usize)) - 1;
    let first_expected = first_end + 1;
    let mut first_req = client
        .get(parsed.clone())
        .header("Accept", "*/*")
        .header("Range", format!("bytes=0-{first_end}"));
    if let Some(ua) = ua_override {
        first_req = first_req.header("User-Agent", ua);
    }
    if attach_web_origin {
        first_req = first_req
            .header("Origin", "https://www.youtube.com")
            .header("Referer", "https://www.youtube.com/");
    }

    let first_resp = tokio::time::timeout(Duration::from_secs(7), first_req.send())
        .await
        .map_err(|_| "Audio chunk timed out".to_string())?
        .map_err(|e| format!("Audio chunk request failed: {}", format_reqwest_error(&e)))?;

    let first_status = first_resp.status();
    if !first_status.is_success() {
        return Err(format!("Upstream returned HTTP {first_status}"));
    }
    let first_ct = first_resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    if let Some(ref ct) = first_ct {
        let lower = ct.to_ascii_lowercase();
        if lower.contains("text/html") || lower.contains("application/json") {
            return Err(format!("Unexpected content-type: {ct}"));
        }
    }

    let first_bytes = tokio::time::timeout(Duration::from_secs(12), first_resp.bytes())
        .await
        .map_err(|_| "Audio chunk timed out".to_string())?
        .map_err(|e| format!("Audio chunk read failed: {}", format_reqwest_error(&e)))?;

    if first_status == reqwest::StatusCode::OK && first_bytes.len() == total_usize {
        let vec = first_bytes.to_vec();
        if !is_complete_audio_container(&vec) {
            return Err("Incomplete un-ranged audio stream".into());
        }
        let mime = sniff_audio_mime(&vec, first_ct.as_deref().or(hint_mime));
        return Ok((vec, mime));
    }

    if first_bytes.len() != first_expected {
        return Err(format!(
            "chunk 0-{first_end} returned {} of {first_expected} bytes",
            first_bytes.len()
        ));
    }
    assembled[..first_expected].copy_from_slice(&first_bytes);

    if first_expected >= total_usize {
        if !is_complete_audio_container(&assembled) {
            return Err("Incomplete audio stream".into());
        }
        let mime = sniff_audio_mime(&assembled, first_ct.as_deref().or(hint_mime));
        return Ok((assembled, mime));
    }

    let mut ranges = VecDeque::new();
    let mut offset = first_expected;
    while offset < total_usize {
        let end_incl = (offset + CHUNK_SIZE).min(total_usize) - 1;
        ranges.push_back((offset, end_incl));
        offset = end_incl + 1;
    }

    let queue = Arc::new(tokio::sync::Mutex::new(ranges));
    let detected_ct: Arc<tokio::sync::Mutex<Option<String>>> =
        Arc::new(tokio::sync::Mutex::new(first_ct));
    let ua_owned = ua_override.map(|s| s.to_string());
    let mut handles = Vec::with_capacity(WORKER_COUNT);

    for _ in 0..WORKER_COUNT {
        let c = client.clone();
        let base_url = parsed.clone();
        let q = queue.clone();
        let ct_slot = detected_ct.clone();
        let ua_w = ua_owned.clone();
        handles.push(tokio::spawn(async move {
            let mut parts: Vec<(usize, Vec<u8>)> = Vec::new();
            loop {
                let next_range = {
                    let mut guard = q.lock().await;
                    guard.pop_front()
                };
                let Some((s, e_incl)) = next_range else {
                    break;
                };
                let expected_len = e_incl - s + 1;
                let mut fetched: Option<Vec<u8>> = None;
                let mut last_err = String::new();

                for attempt in 0..2 {
                    let mut req = c
                        .get(base_url.clone())
                        .header("Accept", "*/*")
                        .header("Range", format!("bytes={s}-{e_incl}"));
                    if let Some(ref ua) = ua_w {
                        req = req.header("User-Agent", ua);
                    }
                    if attach_web_origin {
                        req = req
                            .header("Origin", "https://www.youtube.com")
                            .header("Referer", "https://www.youtube.com/");
                    }

                    let res = tokio::time::timeout(Duration::from_secs(18), async {
                        let r = req
                            .send()
                            .await
                            .map_err(|e| (false, format_reqwest_error(&e)))?;
                        let st = r.status();
                        if st == reqwest::StatusCode::FORBIDDEN
                            || st == reqwest::StatusCode::NOT_FOUND
                            || st == reqwest::StatusCode::GONE
                        {
                            return Err((true, format!("Upstream returned HTTP {st}")));
                        }
                        if !st.is_success() {
                            return Err((false, format!("Upstream returned HTTP {st}")));
                        }
                        if let Some(ct) = r
                            .headers()
                            .get(reqwest::header::CONTENT_TYPE)
                            .and_then(|v| v.to_str().ok())
                        {
                            let mut ct_guard = ct_slot.lock().await;
                            if ct_guard.is_none() {
                                *ct_guard = Some(ct.to_string());
                            }
                        }
                        let b = r
                            .bytes()
                            .await
                            .map_err(|e| (false, format_reqwest_error(&e)))?;
                        if b.len() != expected_len {
                            return Err((
                                false,
                                format!("chunk {s}-{e_incl} returned {} of {expected_len} bytes", b.len()),
                            ));
                        }
                        Ok(b.to_vec())
                    })
                    .await;

                    match res {
                        Ok(Ok(bytes)) => {
                            fetched = Some(bytes);
                            break;
                        }
                        Ok(Err((fatal, msg))) => {
                            last_err = msg;
                            if fatal {
                                return Err(last_err);
                            }
                        }
                        Err(_) => {
                            last_err = "Audio chunk timed out".to_string();
                        }
                    }
                    if attempt == 0 {
                        tokio::time::sleep(Duration::from_millis(120)).await;
                    }
                }

                match fetched {
                    Some(b) => parts.push((s, b)),
                    None => return Err(last_err),
                }
            }
            Ok::<Vec<(usize, Vec<u8>)>, String>(parts)
        }));
    }

    let mut written = first_expected;
    for h in handles {
        let parts = h
            .await
            .map_err(|_| "Audio download worker panicked".to_string())??;
        for (start_off, data) in parts {
            let end_off = start_off + data.len();
            if end_off > total_usize {
                return Err("Audio chunk offset out of bounds".into());
            }
            assembled[start_off..end_off].copy_from_slice(&data);
            written += data.len();
        }
    }

    if written != total_usize || !is_complete_audio_container(&assembled) {
        return Err(format!(
            "Incomplete chunked audio download ({written} != {total_usize})"
        ));
    }

    let header_mime = detected_ct.lock().await.clone();
    let mime = sniff_audio_mime(&assembled, header_mime.as_deref().or(hint_mime));
    Ok((assembled, mime))
}

fn is_terminal_url_failure(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("403")
        || lower.contains("forbidden")
        || lower.contains("404")
        || lower.contains("410")
        || lower.contains("content-type")
        || lower.contains("maximum size cap")
}

async fn download_audio_fallback_modes(
    client: &reqwest::Client,
    parsed: &reqwest::Url,
    attach_web_origin: bool,
    hint_mime: Option<&str>,
    ua_override: Option<&str>,
) -> Result<(Vec<u8>, String), String> {
    match download_audio_ranged(client, parsed, attach_web_origin, hint_mime, ua_override).await {
        Ok(ok) => Ok(ok),
        Err(err) => {
            if is_terminal_url_failure(&err) {
                return Err(err);
            }
            download_audio_single_get(client, parsed, attach_web_origin, hint_mime, ua_override)
                .await
                .or(Err(err))
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn download_audio_url_full(
    client: &reqwest::Client,
    url_str: &str,
    allow_local: bool,
    hint_mime: Option<&str>,
    ua_override: Option<&str>,
    content_length_hint: Option<u64>,
    attach_web_origin_override: Option<bool>,
    require_valid_audio: bool,
) -> Result<(Vec<u8>, String), String> {
    let parsed = validate_external_url(url_str, allow_local)?;
    let attach_web_origin = should_attach_web_origin(&parsed, attach_web_origin_override);

    async fn attempt_download(
        active_client: &reqwest::Client,
        parsed: &reqwest::Url,
        content_length_hint: Option<u64>,
        attach_web_origin: bool,
        hint_mime: Option<&str>,
        ua_override: Option<&str>,
    ) -> Result<(Vec<u8>, String), String> {
        if is_googlevideo_url(parsed) {
            if let Some(total_len) = content_length_hint.filter(|&n| n > 0) {
                match download_audio_googlevideo_chunked(
                    active_client,
                    parsed,
                    total_len,
                    attach_web_origin,
                    hint_mime,
                    ua_override,
                )
                .await
                {
                    Ok(ok) => Ok(ok),
                    Err(err) => {
                        if is_terminal_url_failure(&err) || err.to_ascii_lowercase().contains("timed out") {
                            return Err(err);
                        }
                        download_audio_single_get(
                            active_client,
                            parsed,
                            attach_web_origin,
                            hint_mime,
                            ua_override,
                        )
                        .await
                        .or(Err(err))
                    }
                }
            } else {
                download_audio_fallback_modes(
                    active_client,
                    parsed,
                    attach_web_origin,
                    hint_mime,
                    ua_override,
                )
                .await
            }
        } else {
            download_audio_fallback_modes(
                active_client,
                parsed,
                attach_web_origin,
                hint_mime,
                ua_override,
            )
            .await
        }
    }

    let primary_client = select_stream_client(client, &parsed, 65).await;
    let (bytes, mime) = match attempt_download(
        &primary_client,
        &parsed,
        content_length_hint,
        attach_web_origin,
        hint_mime,
        ua_override,
    )
    .await
    {
        Ok(res) => res,
        Err(primary_err) => {
            if let Some(fallback_client) = alternate_stream_client(&parsed, 65).await {
                attempt_download(
                    &fallback_client,
                    &parsed,
                    content_length_hint,
                    attach_web_origin,
                    hint_mime,
                    ua_override,
                )
                .await
                .or(Err(primary_err))?
            } else {
                return Err(primary_err);
            }
        }
    };

    if require_valid_audio && !is_valid_audio_payload(&bytes) {
        return Err("Downloaded audio stream is not a valid audio container".into());
    }

    let detected_mime = sniff_audio_mime(&bytes, Some(&mime));
    Ok((bytes, detected_mime))
}

async fn download_audio_url(
    client: &reqwest::Client,
    url_str: &str,
    allow_local: bool,
    hint_mime: Option<&str>,
    ua_override: Option<&str>,
) -> Result<(Vec<u8>, String), String> {
    download_audio_url_full(
        client,
        url_str,
        allow_local,
        hint_mime,
        ua_override,
        None,
        None,
        false,
    )
    .await
}

fn piped_nodes_for_preset(preset: &str) -> Vec<&'static str> {
    match preset {
        "piped_kavin" => vec![
            "https://pipedapi.kavin.rocks",
            "https://api.piped.private.coffee",
            "https://pipedapi.ducks.party",
        ],
        _ => vec![
            "https://api.piped.private.coffee",
            "https://pipedapi.ducks.party",
        ],
    }
}

fn is_playable_audio_mime(mime_lower: &str) -> bool {
    if mime_lower.contains("video/") {
        return false;
    }
    if !mime_lower.starts_with("audio/") {
        return false;
    }
    let is_m4a = mime_lower.contains("mp4") || mime_lower.contains("m4a") || mime_lower.contains("mp4a");
    if !is_m4a {
        return false;
    }
    const UNSUPPORTED_CODECS: &[&str] = &[
        "ec-3", "eac3", "ac-3", "ac3", "dtse", "dts", "mlpa", "ac-4", "iamf", "opus", "vorbis", "flac",
    ];
    !UNSUPPORTED_CODECS.iter().any(|bad| mime_lower.contains(bad))
}

fn extract_url_itag(url: &str) -> Option<i64> {
    for part in url.split(['?', '&']) {
        if let Some(val) = part.strip_prefix("itag=") {
            let digits = val.split('&').next().unwrap_or(val);
            if let Ok(n) = digits.parse::<i64>() {
                return Some(n);
            }
        }
    }
    None
}

fn is_rejected_audio_itag(itag: Option<i64>, url: &str) -> bool {
    let resolved = itag.or_else(|| extract_url_itag(url));
    if let Some(n) = resolved {
        // Reject known video, muxed, WebM/Opus, high-bitrate (>165kbps), and surround formats
        if matches!(
            n,
            18 | 22 | 37 | 38 | 43..=46 | 59 | 78 | 82..=85 | 91..=96
            | 133..=138 | 141 | 160 | 171 | 242..=248 | 250 | 251
            | 256 | 258 | 271 | 278 | 298..=315 | 325 | 327 | 328
            | 330..=337 | 394..=402
        ) {
            return true;
        }
    }
    let lower = url.to_ascii_lowercase();
    lower.contains("sabr=1") || lower.contains("mime=video")
}

fn resolve_audio_bitrate(explicit: Option<i64>, itag: Option<i64>, url: &str) -> Option<i64> {
    if let Some(br) = explicit.filter(|&b| b > 0) {
        if br <= 200_000 {
            return Some(br);
        }
        return None;
    }
    match itag.or_else(|| extract_url_itag(url)) {
        Some(139) => Some(48_000),
        Some(140) => Some(128_000),
        _ => None,
    }
}

fn pick_piped_audio_candidates(json: &serde_json::Value, quality: &str) -> Vec<(String, String)> {
    let Some(streams) = json.get("audioStreams").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut candidates: Vec<(i64, String, String)> = Vec::new();

    for st in streams {
        if st.get("videoOnly").and_then(|v| v.as_bool()) == Some(true)
            || st.get("width").and_then(|v| v.as_i64()).unwrap_or(0) > 0
            || st.get("height").and_then(|v| v.as_i64()).unwrap_or(0) > 0
            || st.get("fps").and_then(|v| v.as_i64()).unwrap_or(0) > 0
        {
            continue;
        }
        let url = match st.get("url").and_then(|v| v.as_str()) {
            Some(u) if u.starts_with("https://") && !is_rejected_audio_itag(st.get("itag").and_then(|v| v.as_i64()), u) => u.to_string(),
            _ => continue,
        };
        let mime_full = st
            .get("mimeType")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let codec_str = st
            .get("codec")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let combined = format!("{mime_full} {codec_str}");
        if !is_playable_audio_mime(&combined) {
            continue;
        }
        let Some(bitrate) = resolve_audio_bitrate(
            st.get("bitrate").and_then(|v| v.as_i64()),
            st.get("itag").and_then(|v| v.as_i64()),
            &url,
        ) else {
            continue;
        };
        candidates.push((bitrate, url, "audio/mp4".to_string()));
    }

    let score_for_quality = |br: i64| -> i64 {
        match quality {
            "saver" => br,
            "balanced" => {
                let over_cap = if br > 136_000 { 10_000_000 } else { 0 };
                over_cap + (br - 80_000).abs()
            }
            _ => {
                let over_cap = if br > 165_000 { 10_000_000 } else { 0 };
                over_cap - br
            }
        }
    };
    candidates.sort_by(|a, b| score_for_quality(a.0).cmp(&score_for_quality(b.0)));

    candidates.into_iter().map(|c| (c.1, c.2)).collect()
}

async fn probe_piped_node(
    api_client: &reqwest::Client,
    node: &'static str,
    track_id: &str,
    quality: &str,
) -> Option<(&'static str, Vec<(String, String)>)> {
    let endpoint = format!("{node}/streams/{track_id}");
    let resp = api_client
        .get(&endpoint)
        .header("Accept", "application/json")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let json: serde_json::Value = resp.json().await.ok()?;
    let candidates = pick_piped_audio_candidates(&json, quality);
    if candidates.is_empty() {
        None
    } else {
        Some((node, candidates))
    }
}

async fn probe_invidious_node(
    api_client: &reqwest::Client,
    node: &'static str,
    track_id: &str,
    quality: &str,
) -> Option<(&'static str, Vec<(String, String)>)> {
    let mut list: Vec<(String, String)> = Vec::new();
    let endpoint = format!("{node}/api/v1/videos/{track_id}");
    if let Ok(resp) = api_client
        .get(&endpoint)
        .header("Accept", "application/json")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(json) = resp.json::<serde_json::Value>().await {
                if let Some(adaptive) = json.get("adaptiveFormats").and_then(|v| v.as_array()) {
                    let mut candidates: Vec<(i64, String, String)> = Vec::new();
                    for fmt in adaptive {
                        if fmt.get("width").and_then(|v| v.as_i64()).unwrap_or(0) > 0
                            || fmt.get("height").and_then(|v| v.as_i64()).unwrap_or(0) > 0
                            || fmt.get("fps").and_then(|v| v.as_i64()).unwrap_or(0) > 0
                            || fmt.get("qualityLabel").and_then(|v| v.as_str()).is_some()
                        {
                            continue;
                        }
                        let mime_full = fmt
                            .get("type")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        if !is_playable_audio_mime(&mime_full) {
                            continue;
                        }
                        let fmt_itag = fmt
                            .get("itag")
                            .and_then(|v| v.as_str().and_then(|s| s.parse::<i64>().ok()).or_else(|| v.as_i64()));
                        let url = match fmt.get("url").and_then(|v| v.as_str()) {
                            Some(u) if u.starts_with("https://") && !is_rejected_audio_itag(fmt_itag, u) => {
                                u.to_string()
                            }
                            _ => continue,
                        };
                        let explicit_br = fmt
                            .get("bitrate")
                            .and_then(|v| v.as_str())
                            .and_then(|s| s.parse::<i64>().ok())
                            .or_else(|| fmt.get("bitrate").and_then(|v| v.as_i64()));
                        let Some(bitrate) = resolve_audio_bitrate(explicit_br, fmt_itag, &url) else {
                            continue;
                        };
                        candidates.push((bitrate, url, "audio/mp4".to_string()));
                    }
                    let score_for_quality = |br: i64| -> i64 {
                        match quality {
                            "saver" => br,
                            "balanced" => {
                                let over_cap = if br > 132_000 { 10_000_000 } else { 0 };
                                over_cap + (br - 80_000).abs()
                            }
                            _ => {
                                let over_cap = if br > 165_000 { 10_000_000 } else { 0 };
                                over_cap - br
                            }
                        }
                    };
                    candidates.sort_by(|a, b| score_for_quality(a.0).cmp(&score_for_quality(b.0)));
                    list.extend(candidates.into_iter().take(2).map(|c| (c.1, c.2)));
                }
            }
        }
    }

    // Always append Invidious ?local=true server-proxied M4A/AAC audio-only endpoints matching the selected quality tier
    match quality {
        "saver" => {
            list.push((
                format!("{node}/latest_version?id={track_id}&itag=139&local=true"),
                "audio/mp4".to_string(),
            ));
        }
        "balanced" => {
            list.push((
                format!("{node}/latest_version?id={track_id}&itag=139&local=true"),
                "audio/mp4".to_string(),
            ));
            list.push((
                format!("{node}/latest_version?id={track_id}&itag=140&local=true"),
                "audio/mp4".to_string(),
            ));
        }
        _ => {
            list.push((
                format!("{node}/latest_version?id={track_id}&itag=140&local=true"),
                "audio/mp4".to_string(),
            ));
        }
    }
    Some((node, list))
}

async fn probe_all_piped_nodes(
    api_client: &reqwest::Client,
    track_id: &str,
    preset: &str,
    quality: &str,
) -> Vec<(&'static str, Vec<(String, String)>)> {
    let nodes = piped_nodes_for_preset(preset);
    let n0 = nodes.first().copied().unwrap_or("https://api.piped.private.coffee");
    let n1 = nodes.get(1).copied().unwrap_or("https://pipedapi.ducks.party");
    let n2 = nodes.get(2).copied().unwrap_or("https://pipedapi.kavin.rocks");

    let (p0, p1, p2) = tokio::join!(
        probe_piped_node(api_client, n0, track_id, quality),
        probe_piped_node(api_client, n1, track_id, quality),
        probe_piped_node(api_client, n2, track_id, quality),
    );
    [p0, p1, p2].into_iter().flatten().collect()
}

#[derive(Clone)]
struct InnertubeCandidate {
    url: String,
    mime_type: String,
    content_length: Option<u64>,
}

fn innertube_audio_track_rank(fmt: &serde_json::Value) -> i32 {
    let Some(at) = fmt.get("audioTrack") else {
        return 0;
    };
    let is_default = at
        .get("audioIsDefault")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let disp = at
        .get("displayName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_descriptive = disp.contains("descriptive") || disp.contains("description");
    let is_dubbed = disp.contains("dubbed") || disp.contains("auto-dubbed");
    let is_original = disp.contains("original");

    if is_default && !is_descriptive && !is_dubbed {
        0
    } else if is_original && !is_descriptive && !is_dubbed {
        1
    } else if !is_descriptive && !is_dubbed {
        2
    } else if is_dubbed && !is_descriptive {
        3
    } else {
        4
    }
}

fn pick_innertube_audio_candidates(
    json: &serde_json::Value,
    quality: &str,
) -> Vec<InnertubeCandidate> {
    let Some(adaptive) = json
        .get("streamingData")
        .and_then(|s| s.get("adaptiveFormats"))
        .and_then(|v| v.as_array())
    else {
        return Vec::new();
    };

    let mut mp4_list: Vec<(i32, i64, InnertubeCandidate)> = Vec::new();
    for fmt in adaptive {
        if fmt.get("width").and_then(|v| v.as_i64()).unwrap_or(0) > 0
            || fmt.get("height").and_then(|v| v.as_i64()).unwrap_or(0) > 0
            || fmt.get("fps").and_then(|v| v.as_i64()).unwrap_or(0) > 0
            || fmt.get("qualityLabel").and_then(|v| v.as_str()).is_some()
        {
            continue;
        }
        let mime_full = fmt
            .get("mimeType")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !is_playable_audio_mime(&mime_full) {
            continue;
        }
        let fmt_itag = fmt.get("itag").and_then(|v| v.as_i64());
        let url = match fmt.get("url").and_then(|v| v.as_str()) {
            Some(u) if u.starts_with("https://") && !is_rejected_audio_itag(fmt_itag, u) => u.to_string(),
            _ => continue,
        };
        let explicit_br = fmt
            .get("averageBitrate")
            .or_else(|| fmt.get("bitrate"))
            .and_then(|v| v.as_i64());
        let Some(bitrate) = resolve_audio_bitrate(explicit_br, fmt_itag, &url) else {
            continue;
        };
        let content_length = fmt
            .get("contentLength")
            .and_then(|v| {
                v.as_str()
                    .and_then(|s| s.parse::<u64>().ok())
                    .or_else(|| v.as_u64())
            })
            .filter(|&n| n > 0);
        let track_rank = innertube_audio_track_rank(fmt);

        mp4_list.push((
            track_rank,
            bitrate,
            InnertubeCandidate {
                url,
                mime_type: "audio/mp4".to_string(),
                content_length,
            },
        ));
    }

    mp4_list.sort_by(|a, b| {
        a.0.cmp(&b.0).then_with(|| match quality {
            "saver" => a.1.cmp(&b.1),
            "balanced" => {
                let sa = (if a.1 > 136_000 { 10_000_000 } else { 0 }) + (a.1 - 80_000).abs();
                let sb = (if b.1 > 136_000 { 10_000_000 } else { 0 }) + (b.1 - 80_000).abs();
                sa.cmp(&sb)
            }
            _ => {
                let sa = (if a.1 > 165_000 { 10_000_000 } else { 0 }) - a.1;
                let sb = (if b.1 > 165_000 { 10_000_000 } else { 0 }) - b.1;
                sa.cmp(&sb)
            }
        })
    });

    mp4_list.into_iter().map(|(_, _, c)| c).collect()
}

fn extract_innertube_key_from_html(html: &str) -> Option<String> {
    let marker = "\"INNERTUBE_API_KEY\"";
    let idx = html.find(marker)?;
    let rest = &html[idx + marker.len()..];
    let colon = rest.find(':')?;
    let after_colon = rest[colon + 1..].trim_start();
    let after_quote = after_colon.strip_prefix('"')?;
    let end_quote = after_quote.find('"')?;
    let candidate = after_quote[..end_quote].trim();
    if candidate.len() >= 20 && candidate.len() <= 128 && candidate.is_ascii() {
        Some(candidate.to_string())
    } else {
        None
    }
}

async fn fetch_innertube_api_key(client: &reqwest::Client, track_id: &str) -> String {
    if let Some(build_key) = option_env!("INNERTUBE_API_KEY") {
        let trimmed = build_key.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(env_key) = std::env::var("INNERTUBE_API_KEY") {
        let trimmed = env_key.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }

    let cache = INNERTUBE_API_KEY_CACHE.get_or_init(|| tokio::sync::RwLock::new(None));
    let now = now_millis();
    {
        let guard = cache.read().await;
        if let Some((ref key, expires_at)) = *guard {
            if expires_at > now && !key.is_empty() {
                return key.clone();
            }
        }
    }

    let mut urls: Vec<String> = Vec::new();
    if !track_id.is_empty() && validate_id(track_id).is_ok() {
        urls.push(format!("https://www.youtube.com/embed/{track_id}"));
    } else {
        urls.push("https://www.youtube.com/embed/M7lc1UVf-VE".to_string());
    }
    urls.push("https://music.youtube.com/".to_string());
    urls.push("https://www.youtube.com/".to_string());

    for url in urls {
        let Ok(resp) = client
            .get(&url)
            .header(
                "User-Agent",
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            )
            .header("Accept-Language", "en-US,en;q=0.9")
            .send()
            .await
        else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(html) = resp.text().await else {
            continue;
        };
        if let Some(key) = extract_innertube_key_from_html(&html) {
            let mut guard = cache.write().await;
            *guard = Some((key.clone(), now + 6 * 60 * 60 * 1000));
            return key;
        }
    }

    String::new()
}

#[derive(Clone, Copy)]
struct InnertubeClientProfile {
    id: &'static str,
    client_name: &'static str,
    client_version: &'static str,
    client_name_num: &'static str,
    user_agent: &'static str,
    device_make: &'static str,
    device_model: &'static str,
    os_name: &'static str,
    os_version: &'static str,
    android_sdk: Option<u32>,
    use_music_host: bool,
}

const INNERTUBE_PROFILES: &[InnertubeClientProfile] = &[
    InnertubeClientProfile {
        id: "android_vr_171",
        client_name: "ANDROID_VR",
        client_version: "1.71.26",
        client_name_num: "28",
        user_agent: "com.google.android.apps.youtube.vr.oculus/1.71.26 (Linux; U; Android 14; eureka-user Build/UP1A.231005.007)",
        device_make: "Oculus",
        device_model: "Quest 3",
        os_name: "Android",
        os_version: "14",
        android_sdk: Some(34),
        use_music_host: false,
    },
    InnertubeClientProfile {
        id: "android_vr_165",
        client_name: "ANDROID_VR",
        client_version: "1.65.10",
        client_name_num: "28",
        user_agent: "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1)",
        device_make: "Oculus",
        device_model: "Quest 3",
        os_name: "Android",
        os_version: "12L",
        android_sdk: Some(32),
        use_music_host: false,
    },
    InnertubeClientProfile {
        id: "android_vr_160",
        client_name: "ANDROID_VR",
        client_version: "1.60.19",
        client_name_num: "28",
        user_agent: "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1)",
        device_make: "Oculus",
        device_model: "Quest 3",
        os_name: "Android",
        os_version: "12L",
        android_sdk: Some(32),
        use_music_host: false,
    },
    InnertubeClientProfile {
        id: "visionos",
        client_name: "VISIONOS",
        client_version: "1.02",
        client_name_num: "101",
        user_agent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
        device_make: "Apple",
        device_model: "RealityDevice17,1",
        os_name: "visionOS",
        os_version: "26.5.23O471",
        android_sdk: None,
        use_music_host: false,
    },
    InnertubeClientProfile {
        id: "android_vr_143",
        client_name: "ANDROID_VR",
        client_version: "1.43.32",
        client_name_num: "28",
        user_agent: "com.google.android.apps.youtube.vr.oculus/1.43.32 (Linux; U; Android 12; eureka-user Build/SQ3A.220605.009.A1)",
        device_make: "Oculus",
        device_model: "Quest 3",
        os_name: "Android",
        os_version: "12",
        android_sdk: Some(32),
        use_music_host: false,
    },
    InnertubeClientProfile {
        id: "ios",
        client_name: "IOS",
        client_version: "20.11.6",
        client_name_num: "5",
        user_agent: "com.google.ios.youtube/20.11.6 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)",
        device_make: "Apple",
        device_model: "iPhone16,2",
        os_name: "iPhone",
        os_version: "18.3.2.22D82",
        android_sdk: None,
        use_music_host: false,
    },
    InnertubeClientProfile {
        id: "ytm_ios",
        client_name: "IOS",
        client_version: "20.11.6",
        client_name_num: "5",
        user_agent: "com.google.ios.youtube/20.11.6 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)",
        device_make: "Apple",
        device_model: "iPhone16,2",
        os_name: "iPhone",
        os_version: "18.3.2.22D82",
        android_sdk: None,
        use_music_host: true,
    },
    InnertubeClientProfile {
        id: "android",
        client_name: "ANDROID",
        client_version: "20.10.38",
        client_name_num: "3",
        user_agent: "com.google.android.youtube/20.10.38 (Linux; U; Android 14)",
        device_make: "Google",
        device_model: "Pixel 8",
        os_name: "Android",
        os_version: "14",
        android_sdk: Some(34),
        use_music_host: false,
    },
    InnertubeClientProfile {
        id: "ytm_android",
        client_name: "ANDROID",
        client_version: "20.10.38",
        client_name_num: "3",
        user_agent: "com.google.android.youtube/20.10.38 (Linux; U; Android 14)",
        device_make: "Google",
        device_model: "Pixel 8",
        os_name: "Android",
        os_version: "14",
        android_sdk: Some(34),
        use_music_host: true,
    },
];

fn build_innertube_client_obj(
    profile: &InnertubeClientProfile,
    visitor_data: Option<&str>,
) -> serde_json::Value {
    let mut obj = serde_json::json!({
        "clientName": profile.client_name,
        "clientVersion": profile.client_version,
        "deviceMake": profile.device_make,
        "deviceModel": profile.device_model,
        "osName": profile.os_name,
        "osVersion": profile.os_version,
        "hl": "en",
        "gl": "US"
    });
    if let Some(sdk) = profile.android_sdk {
        if let Some(m) = obj.as_object_mut() {
            m.insert("androidSdkVersion".into(), serde_json::json!(sdk));
        }
    }
    if let Some(vd) = visitor_data {
        if !vd.is_empty() {
            if let Some(m) = obj.as_object_mut() {
                m.insert("visitorData".into(), serde_json::json!(vd));
            }
        }
    }
    obj
}

fn apply_yt_auth_headers(
    mut req: reqwest::RequestBuilder,
    origin: &str,
    force_web_headers: bool,
) -> reqwest::RequestBuilder {
    if force_web_headers {
        req = req
            .header("Origin", origin)
            .header("Referer", format!("{origin}/"))
            .header("X-Origin", origin);
    }
    req
}

async fn fetch_youtube_visitor_data_for_profile(
    client: &reqwest::Client,
    profile: &InnertubeClientProfile,
    api_key: &str,
) -> Option<String> {
    const TTL_MS: u64 = 15 * 60 * 1000;
    let now = now_millis();
    let cache = VISITOR_DATA_CACHE.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
    {
        let guard = cache.read().await;
        if let Some((vd, ts)) = guard.get(profile.id) {
            if now.saturating_sub(*ts) < TTL_MS {
                return Some(vd.clone());
            }
        }
    }

    let endpoint = if profile.use_music_host {
        "https://music.youtube.com/youtubei/v1/visitor_id?prettyPrint=false".to_string()
    } else {
        format!("https://youtubei.googleapis.com/youtubei/v1/visitor_id?key={api_key}&prettyPrint=false")
    };
    let body = serde_json::json!({
        "context": {
            "client": build_innertube_client_obj(profile, None)
        }
    });

    let mut req = client
        .post(&endpoint)
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .header("User-Agent", profile.user_agent)
        .header("X-Goog-Api-Format-Version", "2");
    if profile.use_music_host {
        req = apply_yt_auth_headers(req, "https://music.youtube.com", true);
    }

    let resp = tokio::time::timeout(Duration::from_millis(1000), req.json(&body).send())
        .await
        .ok()?
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let text = tokio::time::timeout(Duration::from_millis(1000), resp.text())
        .await
        .ok()?
        .ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    let vd = json
        .get("responseContext")
        .and_then(|c| c.get("visitorData"))
        .and_then(|v| v.as_str())?
        .trim()
        .to_string();
    if vd.is_empty() {
        return None;
    }

    let mut guard = cache.write().await;
    guard.insert(profile.id, (vd.clone(), now));
    Some(vd)
}

async fn get_cached_visitor_data_for_profile(profile_id: &'static str) -> Option<String> {
    const TTL_MS: u64 = 15 * 60 * 1000;
    let now = now_millis();
    let cache = VISITOR_DATA_CACHE.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
    let guard = cache.read().await;
    guard
        .get(profile_id)
        .filter(|(_, ts)| now.saturating_sub(*ts) < TTL_MS)
        .map(|(vd, _)| vd.clone())
}

async fn store_cached_visitor_data_for_profile(profile_id: &'static str, vd: &str) {
    let trimmed = vd.trim();
    if trimmed.is_empty() {
        return;
    }
    let cache = VISITOR_DATA_CACHE.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
    let mut guard = cache.write().await;
    guard.insert(profile_id, (trimmed.to_string(), now_millis()));
}

fn is_bot_check_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("not a bot")
        || lower.contains("confirm you")
        || lower.contains("login_required")
        || lower.contains("sign in to")
}

fn is_innertube_bot_cooldown_active() -> bool {
    let until = INNERTUBE_BOT_COOLDOWN_UNTIL
        .get_or_init(|| AtomicU64::new(0))
        .load(Ordering::Relaxed);
    until > now_millis()
}

fn note_innertube_bot_block() {
    let until = now_millis().saturating_add(120_000);
    INNERTUBE_BOT_COOLDOWN_UNTIL
        .get_or_init(|| AtomicU64::new(0))
        .store(until, Ordering::Relaxed);
}

fn clear_innertube_bot_cooldown() {
    INNERTUBE_BOT_COOLDOWN_UNTIL
        .get_or_init(|| AtomicU64::new(0))
        .store(0, Ordering::Relaxed);
}

async fn fetch_innertube_player_candidates(
    client: &reqwest::Client,
    profile: &InnertubeClientProfile,
    api_key: &str,
    track_id: &str,
    quality: &str,
) -> Result<Vec<InnertubeCandidate>, String> {
    let mut visitor_data = get_cached_visitor_data_for_profile(profile.id).await;
    let endpoint = if profile.use_music_host {
        "https://music.youtube.com/youtubei/v1/player?prettyPrint=false".to_string()
    } else {
        format!("https://youtubei.googleapis.com/youtubei/v1/player?key={api_key}&prettyPrint=false")
    };

    let mut last_err = String::new();

    for attempt in 0..2 {
        if attempt == 1 && visitor_data.is_none() {
            visitor_data = fetch_youtube_visitor_data_for_profile(client, profile, api_key).await;
        }
        let body = serde_json::json!({
            "context": {
                "client": build_innertube_client_obj(profile, visitor_data.as_deref())
            },
            "videoId": track_id,
            "contentCheckOk": true,
            "racyCheckOk": true
        });
        let mut req = client
            .post(&endpoint)
            .header("Accept", "application/json")
            .header("Content-Type", "application/json")
            .header("User-Agent", profile.user_agent)
            .header("X-Goog-Api-Format-Version", "2")
            .header("X-YouTube-Client-Name", profile.client_name_num)
            .header("X-YouTube-Client-Version", profile.client_version);
        if profile.use_music_host {
            req = apply_yt_auth_headers(req, "https://music.youtube.com", true);
        }
        if let Some(ref vd) = visitor_data {
            req = req.header("X-Goog-Visitor-Id", vd);
        }

        let resp = match tokio::time::timeout(Duration::from_millis(2200), req.json(&body).send()).await {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => {
                last_err = format!("{}: player request failed: {}", profile.id, format_reqwest_error(&e));
                if attempt == 0 {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
                return Err(last_err);
            }
            Err(_) => {
                last_err = format!("{}: player request timed out", profile.id);
                return Err(last_err);
            }
        };

        if !resp.status().is_success() {
            return Err(format!("{}: player HTTP {}", profile.id, resp.status()));
        }

        let body_text = match tokio::time::timeout(Duration::from_millis(2000), resp.text()).await {
            Ok(Ok(txt)) => txt,
            Ok(Err(e)) => {
                last_err = format!("{}: player body read error: {}", profile.id, format_reqwest_error(&e));
                if attempt == 0 {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
                return Err(last_err);
            }
            Err(_) => {
                last_err = format!("{}: player body read timed out", profile.id);
                return Err(last_err);
            }
        };

        let json: serde_json::Value = serde_json::from_str(&body_text)
            .map_err(|e| format!("{}: invalid player JSON: {e}", profile.id))?;

        if let Some(vd) = json
            .get("responseContext")
            .and_then(|c| c.get("visitorData"))
            .and_then(|v| v.as_str())
        {
            store_cached_visitor_data_for_profile(profile.id, vd).await;
        }

        let status = json
            .get("playabilityStatus")
            .and_then(|p| p.get("status"))
            .and_then(|v| v.as_str())
            .unwrap_or("UNKNOWN");
        if status == "OK" {
            let candidates = pick_innertube_audio_candidates(&json, quality);
            if candidates.is_empty() {
                return Err(format!("{}: no direct audio stream", profile.id));
            }
            return Ok(candidates);
        }

        let reason = json
            .get("playabilityStatus")
            .and_then(|p| p.get("reason"))
            .and_then(|v| v.as_str())
            .unwrap_or(status);
        last_err = format!("{}: {reason}", profile.id);
        let had_visitor_data = visitor_data.is_some();
        let skip_retry = status == "ERROR"
            || status == "AGE_CHECK_REQUIRED"
            || (had_visitor_data
                && (status == "LOGIN_REQUIRED"
                    || status == "UNPLAYABLE"
                    || is_bot_check_error(reason)));
        if attempt == 0 && !skip_retry {
            if let Some(fresh_vd) = fetch_youtube_visitor_data_for_profile(client, profile, api_key).await {
                visitor_data = Some(fresh_vd);
                continue;
            }
        }
        return Err(last_err);
    }

    Err(if last_err.is_empty() {
        format!("{}: player body empty", profile.id)
    } else {
        last_err
    })
}

async fn ordered_innertube_profiles() -> Vec<InnertubeClientProfile> {
    let preferred = LAST_WORKING_INNERTUBE
        .get_or_init(|| tokio::sync::RwLock::new(None))
        .read()
        .await
        .to_owned();
    let mut out: Vec<InnertubeClientProfile> = INNERTUBE_PROFILES.to_vec();
    if let Some(pref_id) = preferred {
        if let Some(pos) = out.iter().position(|p| p.id == pref_id) {
            let item = out.remove(pos);
            out.insert(0, item);
        }
    }
    out
}

async fn set_last_working_innertube(id: &'static str) {
    clear_innertube_bot_cooldown();
    let slot = LAST_WORKING_INNERTUBE.get_or_init(|| tokio::sync::RwLock::new(None));
    let mut guard = slot.write().await;
    *guard = Some(id);
}

async fn resolve_innertube_wave(
    client: &reqwest::Client,
    profiles: &[InnertubeClientProfile],
    api_key: &str,
    track_id: &str,
    quality: &str,
) -> (Vec<(InnertubeClientProfile, Vec<InnertubeCandidate>)>, Vec<String>) {
    let total = profiles.len();
    if total == 0 {
        return (Vec::new(), Vec::new());
    }
    let (tx, mut rx) = tokio::sync::mpsc::channel(total);
    for &profile in profiles {
        let c = client.clone();
        let key = api_key.to_string();
        let tid = track_id.to_string();
        let q = quality.to_string();
        let tx_c = tx.clone();
        tokio::spawn(async move {
            let res = fetch_innertube_player_candidates(&c, &profile, &key, &tid, &q).await;
            let _ = tx_c.send((profile, res)).await;
        });
    }
    drop(tx);

    let mut successes = Vec::new();
    let mut errors = Vec::new();
    while let Some((profile, res)) = rx.recv().await {
        match res {
            Ok(candidates) => successes.push((profile, candidates)),
            Err(err) => errors.push(err),
        }
    }
    if !successes.is_empty() {
        clear_innertube_bot_cooldown();
    } else if !errors.is_empty() && errors.iter().all(|e| is_bot_check_error(e)) {
        note_innertube_bot_block();
    }
    (successes, errors)
}

#[cfg(target_os = "windows")]
fn new_silent_std_command(bin: &Path) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let mut cmd = std::process::Command::new(bin);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

#[cfg(not(target_os = "windows"))]
fn new_silent_std_command(bin: &Path) -> std::process::Command {
    std::process::Command::new(bin)
}

fn is_valid_exe_binary(path: &Path, min_bytes: u64) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() < min_bytes {
        return false;
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(mut f) = fs::File::open(path) {
            use std::io::Read;
            let mut magic = [0u8; 2];
            if f.read_exact(&mut magic).is_ok() {
                return &magic == b"MZ";
            }
        }
        return false;
    }
    #[cfg(not(target_os = "windows"))]
    {
        true
    }
}

fn find_binary_on_path(bin_name: &str, min_bytes: u64) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(bin_name);
        if is_valid_exe_binary(&candidate, min_bytes) {
            return Some(candidate);
        }
    }
    None
}

async fn ensure_ytdlp_binary(client: &reqwest::Client) -> Result<PathBuf, String> {
    let bin_name = if cfg!(target_os = "windows") {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    };
    let bin_dir = app_root_dir()?.join("bin");
    fs::create_dir_all(&bin_dir).map_err(|e| format!("Failed creating bin dir: {e}"))?;
    let local_bin = bin_dir.join(bin_name);

    if is_valid_exe_binary(&local_bin, 1_000_000) {
        return Ok(local_bin);
    }

    let lock = YTDLP_INSTALL_LOCK.get_or_init(|| tokio::sync::Mutex::new(()));
    let _guard = lock.lock().await;

    if is_valid_exe_binary(&local_bin, 1_000_000) {
        return Ok(local_bin);
    }

    let release_url = if cfg!(target_os = "windows") {
        "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"
    } else if cfg!(target_os = "macos") {
        "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos"
    } else {
        "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp"
    };

    if let Some(resp) = tokio::time::timeout(
        Duration::from_secs(18),
        client
            .get(release_url)
            .header("Accept", "application/octet-stream")
            .send(),
    )
    .await
    .ok()
    .and_then(|r| r.ok())
    {
        if resp.status().is_success() {
            if let Ok(Ok(bytes)) = tokio::time::timeout(Duration::from_secs(45), resp.bytes()).await {
                let valid_size = bytes.len() >= 1_000_000;
                #[cfg(target_os = "windows")]
                let valid_header = bytes.len() >= 2 && &bytes[..2] == b"MZ";
                #[cfg(not(target_os = "windows"))]
                let valid_header = true;

                if valid_size && valid_header {
                    let tmp_path = bin_dir.join(format!("{bin_name}.tmp"));
                    if fs::write(&tmp_path, &bytes).is_ok() {
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::PermissionsExt;
                            let _ = fs::set_permissions(
                                &tmp_path,
                                fs::Permissions::from_mode(0o755),
                            );
                        }
                        if fs::rename(&tmp_path, &local_bin).is_ok() {
                            return Ok(local_bin);
                        }
                        let _ = fs::remove_file(&tmp_path);
                    }
                }
            }
        }
    }

    if let Some(sys_bin) = find_binary_on_path(bin_name, 1_000_000) {
        return Ok(sys_bin);
    }

    Err("Could not download yt-dlp helper from GitHub releases".into())
}

fn find_existing_js_runtime() -> Option<(&'static str, PathBuf)> {
    let deno_name = if cfg!(target_os = "windows") {
        "deno.exe"
    } else {
        "deno"
    };
    let node_name = if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    };

    if let Ok(root) = app_root_dir() {
        let local_deno = root.join("bin").join(deno_name);
        if is_valid_exe_binary(&local_deno, 10_000_000) {
            return Some(("deno", local_deno));
        }
    }
    if let Some(sys_deno) = find_binary_on_path(deno_name, 10_000_000) {
        return Some(("deno", sys_deno));
    }
    if let Some(sys_node) = find_binary_on_path(node_name, 10_000_000) {
        return Some(("node", sys_node));
    }
    None
}

struct StagingDirGuard(PathBuf);

impl Drop for StagingDirGuard {
    fn drop(&mut self) {
        if let Some(name) = self.0.file_name().and_then(|n| n.to_str()) {
            if let Ok(mut g) = active_staging_dirs().lock() {
                g.remove(name);
            }
        }
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub async fn prewarm_streaming_engine() {
    let _ = ensure_local_stream_server().await;
    let _ = tokio::join!(
        get_cached_standard_client(0),
        get_cached_standard_client(8),
        async {
            if has_ipv4_route() {
                let _ = get_cached_http1_ipv4_client(0).await;
            }
        }
    );
    if let Ok(client) = get_cached_standard_client(8).await {
        let api_key = fetch_innertube_api_key(&client, "").await;
        if !api_key.is_empty() {
            let _ = fetch_youtube_visitor_data_for_profile(&client, &INNERTUBE_PROFILES[0], &api_key).await;
        }
    }
}

struct YtdlpAttemptOutcome {
    success: bool,
    timed_out: bool,
    exit_code: Option<i32>,
    logs: Vec<String>,
}

struct YtdlpProcessGuard(Option<u32>);

impl YtdlpProcessGuard {
    fn new(pid: Option<u32>) -> Self {
        if let Some(p) = pid {
            ACTIVE_YTDLP_PID.store(p, Ordering::Relaxed);
        }
        Self(pid)
    }

    fn disarm(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = ACTIVE_YTDLP_PID.compare_exchange(p, 0, Ordering::Relaxed, Ordering::Relaxed);
        }
    }
}

fn kill_pid_tree_sync(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = pid;
    }
}

fn kill_pid_tree_blocking(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        if let Ok(mut child) = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            let deadline = std::time::Instant::now() + Duration::from_millis(1800);
            while std::time::Instant::now() < deadline {
                if matches!(child.try_wait(), Ok(Some(_)) | Err(_)) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(60));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = pid;
    }
}

async fn ensure_no_stale_ytdlp_running() {
    let prev = ACTIVE_YTDLP_PID.swap(0, Ordering::Relaxed);
    if prev != 0 {
        let _ = tokio::task::spawn_blocking(move || kill_pid_tree_blocking(prev)).await;
    }
}

impl Drop for YtdlpProcessGuard {
    fn drop(&mut self) {
        if let Some(pid) = self.0.take() {
            let _ = ACTIVE_YTDLP_PID.compare_exchange(pid, 0, Ordering::Relaxed, Ordering::Relaxed);
            kill_pid_tree_sync(pid);
        }
    }
}

async fn run_ytdlp_streaming(
    bin_path: &Path,
    args: &[String],
    max_total_secs: u64,
    inactivity_secs: u64,
) -> Result<YtdlpAttemptOutcome, String> {
    let mut std_cmd = new_silent_std_command(bin_path);
    std_cmd
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut cmd = tokio::process::Command::from(std_cmd);
    cmd.kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed spawning yt-dlp: {e}"))?;
    let mut pid_guard = YtdlpProcessGuard::new(child.id());

    let logs = Arc::new(tokio::sync::Mutex::new(VecDeque::<String>::with_capacity(60)));
    let last_activity_ms = Arc::new(AtomicU64::new(now_millis()));

    let stdout_task = child.stdout.take().map(|out| {
        let buf = logs.clone();
        let act = last_activity_ms.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                act.store(now_millis(), Ordering::Relaxed);
                let t = line.trim().to_string();
                if !t.is_empty() {
                    let mut g = buf.lock().await;
                    if g.len() >= 60 {
                        g.pop_front();
                    }
                    g.push_back(t);
                }
            }
        })
    });

    let stderr_task = child.stderr.take().map(|err| {
        let buf = logs.clone();
        let act = last_activity_ms.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                act.store(now_millis(), Ordering::Relaxed);
                let t = line.trim().to_string();
                if !t.is_empty() {
                    let mut g = buf.lock().await;
                    if g.len() >= 60 {
                        g.pop_front();
                    }
                    g.push_back(t);
                }
            }
        })
    });

    let start_ms = now_millis();
    let max_total_ms = max_total_secs.saturating_mul(1000);
    let max_idle_ms = inactivity_secs.saturating_mul(1000);
    let mut success = false;
    let mut timed_out = false;
    let mut exit_code: Option<i32> = None;

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                pid_guard.disarm();
                success = status.success();
                exit_code = status.code();
                break;
            }
            Ok(None) => {
                let now = now_millis();
                let last_act = last_activity_ms.load(Ordering::Relaxed);
                if now.saturating_sub(start_ms) >= max_total_ms
                    || now.saturating_sub(last_act) >= max_idle_ms
                {
                    if let Some(pid) = pid_guard.0.take() {
                        kill_pid_tree_sync(pid);
                    }
                    let _ = child.kill().await;
                    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                    timed_out = true;
                    break;
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            Err(e) => {
                if let Some(pid) = pid_guard.0.take() {
                    kill_pid_tree_sync(pid);
                }
                let _ = child.kill().await;
                return Err(format!("yt-dlp wait failed: {e}"));
            }
        }
    }

    if let Some(t) = stdout_task {
        let _ = tokio::time::timeout(Duration::from_millis(500), t).await;
    }
    if let Some(t) = stderr_task {
        let _ = tokio::time::timeout(Duration::from_millis(500), t).await;
    }

    let captured: Vec<String> = logs.lock().await.iter().cloned().collect();
    Ok(YtdlpAttemptOutcome {
        success,
        timed_out,
        exit_code,
        logs: captured,
    })
}

fn format_ytdlp_failure(outcome: &YtdlpAttemptOutcome, label: &str) -> String {
    let err_lines: Vec<String> = outcome
        .logs
        .iter()
        .filter(|l| l.contains("ERROR:") || l.contains("WARNING:") || l.contains("403"))
        .rev()
        .take(2)
        .cloned()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();

    if !err_lines.is_empty() {
        return if outcome.timed_out {
            format!("yt-dlp ({label}) timed out: {}", err_lines.join(" | "))
        } else {
            format!("yt-dlp ({label}): {}", err_lines.join(" | "))
        };
    }

    let tail: Vec<String> = outcome
        .logs
        .iter()
        .rev()
        .take(2)
        .cloned()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();

    if !tail.is_empty() {
        return if outcome.timed_out {
            format!("yt-dlp ({label}) timed out at: {}", tail.join(" | "))
        } else {
            format!("yt-dlp ({label}): {}", tail.join(" | "))
        };
    }

    if outcome.timed_out {
        format!("yt-dlp ({label}) timed out downloading audio")
    } else if let Some(code) = outcome.exit_code {
        format!("yt-dlp ({label}) exited with code {code} without a complete audio file")
    } else {
        format!("yt-dlp ({label}) failed without a complete audio file")
    }
}

fn ytdlp_format_selector(quality: &str) -> &'static str {
    match quality {
        "saver" => "139/bestaudio[vcodec=none][ext=m4a][acodec^=mp4a][protocol^=http][abr<=?80]/worstaudio[vcodec=none][ext=m4a][protocol^=http]/249/250/bestaudio[vcodec=none][ext=webm][protocol^=http][abr<=?96]/bestaudio[vcodec=none][protocol^=http]",
        "balanced" => "139/140/bestaudio[vcodec=none][ext=m4a][acodec^=mp4a][protocol^=http][abr<=?145]/worstaudio[vcodec=none][ext=m4a][protocol^=http][abr<=?165]/bestaudio[vcodec=none][ext=m4a][protocol^=http]/250/251/bestaudio[vcodec=none][ext=webm][protocol^=http][abr<=?165]/bestaudio[vcodec=none][protocol^=http]",
        _ => "140/139/bestaudio[vcodec=none][ext=m4a][acodec^=mp4a][protocol^=http][abr<=?170]/bestaudio[vcodec=none][ext=m4a][protocol^=http]/251/250/bestaudio[vcodec=none][ext=webm][protocol^=http]/bestaudio[vcodec=none][protocol^=http]",
    }
}

fn find_user_cookies_txt() -> Option<PathBuf> {
    let root = app_root_dir().ok()?;
    for cand in [root.join("cookies.txt"), root.join("config").join("cookies.txt")] {
        if let Ok(meta) = fs::metadata(&cand) {
            if meta.is_file() && meta.len() >= 32 {
                return Some(cand);
            }
        }
    }
    None
}

fn build_ytdlp_cookie_candidates() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let push_unique = |list: &mut Vec<String>, val: String| {
        if !list.iter().any(|x| x == &val) {
            list.push(val);
        }
    };
    if let Some(cached) = get_cached_ytdlp_cookie() {
        if let Some(path) = cached.strip_prefix("file:") {
            if Path::new(path).is_file() {
                push_unique(&mut out, cached);
            } else {
                set_cached_ytdlp_cookie(None);
            }
        } else if cached.starts_with("browser:") {
            push_unique(&mut out, cached);
        }
    }
    if let Some(cookies_file) = find_user_cookies_txt() {
        push_unique(&mut out, format!("file:{}", cookies_file.to_string_lossy()));
    }
    for browser in detect_installed_cookie_browsers() {
        push_unique(&mut out, format!("browser:{browser}"));
    }
    out
}

fn apply_ytdlp_cookie_arg(args: &mut Vec<String>, spec: &str) {
    if let Some(path) = spec.strip_prefix("file:") {
        args.push("--cookies".into());
        args.push(path.to_string());
    } else if let Some(browser) = spec.strip_prefix("browser:") {
        args.push("--cookies-from-browser".into());
        args.push(browser.to_string());
    }
}

fn detect_installed_cookie_browsers() -> Vec<&'static str> {
    let mut found = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            if PathBuf::from(&appdata).join("Mozilla").join("Firefox").join("Profiles").is_dir() {
                found.push("firefox");
            }
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let lp = PathBuf::from(&local);
            if lp.join("Microsoft").join("Edge").join("User Data").is_dir() {
                found.push("edge");
            }
            if lp.join("Google").join("Chrome").join("User Data").is_dir() {
                found.push("chrome");
            }
            if lp.join("BraveSoftware").join("Brave-Browser").join("User Data").is_dir() {
                found.push("brave");
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            let app_sup = PathBuf::from(&home).join("Library").join("Application Support");
            if app_sup.join("Firefox").join("Profiles").is_dir() {
                found.push("firefox");
            }
            if app_sup.join("Google").join("Chrome").is_dir() {
                found.push("chrome");
            }
            if app_sup.join("Microsoft Edge").is_dir() {
                found.push("edge");
            }
            if app_sup.join("BraveSoftware").join("Brave-Browser").is_dir() {
                found.push("brave");
            }
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            let hp = PathBuf::from(&home);
            if hp.join(".mozilla").join("firefox").is_dir() {
                found.push("firefox");
            }
            if hp.join(".config").join("google-chrome").is_dir() {
                found.push("chrome");
            }
            if hp.join(".config").join("chromium").is_dir() {
                found.push("chromium");
            }
            if hp.join(".config").join("microsoft-edge").is_dir() {
                found.push("edge");
            }
            if hp.join(".config").join("BraveSoftware").join("Brave-Browser").is_dir() {
                found.push("brave");
            }
        }
    }
    found
}

fn has_local_ytdlp_binary() -> bool {
    let ytdlp_bin_name = if cfg!(target_os = "windows") {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    };
    app_root_dir()
        .ok()
        .map(|r| is_valid_exe_binary(&r.join("bin").join(ytdlp_bin_name), 1_000_000))
        .unwrap_or(false)
        || find_binary_on_path(ytdlp_bin_name, 1_000_000).is_some()
}

async fn try_ytdlp_stream_urls(
    setup_client: &reqwest::Client,
    probe_client: &reqwest::Client,
    track_id: &str,
    quality: &str,
    wait_for_binary_secs: u64,
) -> Result<Vec<LocalStreamSource>, String> {
    if wait_for_binary_secs == 0 && !has_local_ytdlp_binary() {
        return Err("yt-dlp binary not ready yet".to_string());
    }
    let wait_secs = wait_for_binary_secs.max(4);
    let bin_path = tokio::time::timeout(Duration::from_secs(wait_secs), ensure_ytdlp_binary(setup_client))
        .await
        .map_err(|_| "yt-dlp binary not ready yet".to_string())??;
    let js_runtime = find_existing_js_runtime();
    let format_selector = ytdlp_format_selector(quality);
    let watch_url = format!("https://www.youtube.com/watch?v={track_id}");

    let sem = ytdlp_exec_semaphore();
    let _ytdlp_permit = if wait_for_binary_secs == 0 {
        sem.try_acquire_owned()
            .map_err(|_| "yt-dlp is already running".to_string())?
    } else {
        tokio::time::timeout(Duration::from_secs(6), sem.acquire_owned())
            .await
            .map_err(|_| "yt-dlp is busy".to_string())?
            .map_err(|_| "yt-dlp semaphore closed".to_string())?
    };

    ensure_no_stale_ytdlp_running().await;

    let mut attempt_specs: Vec<(String, String, Option<String>)> = Vec::new();
    if let Some(cached_cookie) = get_cached_ytdlp_cookie() {
        let valid_cached = cached_cookie
            .strip_prefix("file:")
            .map(|p| Path::new(p).is_file())
            .unwrap_or(true);
        if valid_cached {
            attempt_specs.push((
                "cached-cookies".to_string(),
                "youtube:player_client=web_embedded,mweb,tv_simply,web".to_string(),
                Some(cached_cookie),
            ));
        }
    }
    attempt_specs.push((
        "default".to_string(),
        "youtube:player_client=tv_simply,web_embedded,mweb,ios".to_string(),
        None,
    ));
    attempt_specs.push((
        "alt-clients".to_string(),
        "youtube:player_client=android_vr,android_sdkless,tv,web_safari".to_string(),
        None,
    ));
    let mut cookie_specs_added = false;
    let mut saw_bot_check = false;
    let mut last_err = String::new();
    let mut json_opt: Option<serde_json::Value> = None;

    let mut idx = 0;
    while idx < attempt_specs.len() {
        let (label, client_arg, cookie_spec) = attempt_specs[idx].clone();
        idx += 1;

        ensure_no_stale_ytdlp_running().await;

        let mut std_cmd = new_silent_std_command(&bin_path);
        std_cmd.args([
            "--ignore-config",
            "--no-playlist",
            "--no-warnings",
            "--socket-timeout",
            "6",
        ]);
        if has_ipv4_route() {
            std_cmd.arg("-4");
        }
        if let Some((kind, ref rt_path)) = js_runtime {
            std_cmd.arg("--js-runtimes");
            std_cmd.arg(format!("{kind}:{}", rt_path.to_string_lossy()));
        }
        let mut extra_args: Vec<String> = vec!["--extractor-args".into(), client_arg];
        if let Some(ref cspec) = cookie_spec {
            apply_ytdlp_cookie_arg(&mut extra_args, cspec);
        }
        std_cmd.args(&extra_args);
        std_cmd
            .args(["-f", format_selector, "--dump-single-json", &watch_url])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut cmd = tokio::process::Command::from(std_cmd);
        cmd.kill_on_drop(true);
        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                last_err = format!("Failed spawning yt-dlp: {e}");
                continue;
            }
        };
        let mut pid_guard = YtdlpProcessGuard::new(child.id());
        let output = match tokio::time::timeout(Duration::from_secs(12), child.wait_with_output()).await {
            Ok(Ok(o)) => {
                pid_guard.disarm();
                o
            }
            Ok(Err(e)) => {
                last_err = format!("Failed waiting for yt-dlp: {e}");
                continue;
            }
            Err(_) => {
                drop(pid_guard);
                ensure_no_stale_ytdlp_running().await;
                last_err = format!("yt-dlp ({label}) metadata lookup timed out");
                continue;
            }
        };

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let msg = stderr
                .lines()
                .rev()
                .find(|l| l.contains("ERROR:"))
                .or_else(|| stderr.lines().last())
                .unwrap_or("yt-dlp URL lookup failed")
                .trim()
                .to_string();
            let is_bot = is_bot_check_error(&msg);
            if is_bot {
                saw_bot_check = true;
                note_innertube_bot_block();
                if cookie_spec.is_some() && get_cached_ytdlp_cookie() == cookie_spec {
                    set_cached_ytdlp_cookie(None);
                }
                if !cookie_specs_added {
                    cookie_specs_added = true;
                    for cspec in build_ytdlp_cookie_candidates() {
                        if attempt_specs.iter().any(|(_, _, existing)| existing.as_deref() == Some(cspec.as_str())) {
                            continue;
                        }
                        attempt_specs.push((
                            cspec.clone(),
                            "youtube:player_client=web_embedded,mweb,tv_simply,web".to_string(),
                            Some(cspec),
                        ));
                    }
                }
            } else if cookie_spec.is_some() && get_cached_ytdlp_cookie() == cookie_spec {
                set_cached_ytdlp_cookie(None);
            }
            last_err = format!("yt-dlp ({label}): {msg}");
            continue;
        }

        if let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&output.stdout) {
            if cookie_spec.is_some() {
                set_cached_ytdlp_cookie(cookie_spec);
            }
            json_opt = Some(parsed);
            break;
        } else {
            last_err = "Invalid yt-dlp JSON".to_string();
        }
    }

    let Some(json) = json_opt else {
        if saw_bot_check {
            note_innertube_bot_block();
        }
        return Err(if last_err.is_empty() {
            "yt-dlp URL lookup failed".to_string()
        } else {
            last_err
        });
    };

    let top_ua = json
        .get("http_headers")
        .and_then(|h| h.get("User-Agent"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let extract_audio_mime = |obj: &serde_json::Value| -> Option<&'static str> {
        let vcodec = obj.get("vcodec").and_then(|v| v.as_str()).unwrap_or("");
        if (!vcodec.is_empty() && vcodec != "none")
            || obj.get("width").and_then(|v| v.as_i64()).unwrap_or(0) > 0
            || obj.get("height").and_then(|v| v.as_i64()).unwrap_or(0) > 0
            || obj.get("fps").and_then(|v| v.as_f64()).unwrap_or(0.0) > 0.0
        {
            return None;
        }
        if obj.get("abr").and_then(|v| v.as_f64()).unwrap_or(0.0) > 260.0 {
            return None;
        }
        let protocol = obj.get("protocol").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
        if !protocol.is_empty() && !protocol.starts_with("http") {
            return None;
        }
        let acodec = obj.get("acodec").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
        let ext = obj.get("ext").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
        if acodec == "none" {
            return None;
        }
        if ext == "m4a" || acodec.starts_with("mp4a") {
            Some("audio/mp4")
        } else if ext == "webm" || acodec.contains("opus") {
            Some("audio/webm")
        } else {
            None
        }
    };

    let mut raw_cands: Vec<(u8, f64, String, String, Option<u64>, Option<String>)> = Vec::new();
    let mut seen_urls: HashSet<String> = HashSet::new();
    let mut push_fmt = |obj: &serde_json::Value, priority_boost: u8| {
        let Some(mime) = extract_audio_mime(obj) else {
            return;
        };
        let Some(u) = obj.get("url").and_then(|v| v.as_str()) else {
            return;
        };
        let u_lower = u.to_ascii_lowercase();
        if !u.starts_with("https://")
            || u.contains("sabr=1")
            || u_lower.contains("mime=video")
            || u_lower.contains(".m3u8")
            || !seen_urls.insert(u.to_string())
        {
            return;
        }
        let cl = obj
            .get("filesize")
            .and_then(|v| v.as_u64())
            .or_else(|| obj.get("filesize_approx").and_then(|v| v.as_u64()));
        let abr = obj.get("abr").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let fmt_ua = obj
            .get("http_headers")
            .and_then(|h| h.get("User-Agent"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or_else(|| top_ua.clone());
        let mime_rank = if mime == "audio/mp4" { 0 } else { 1 };
        raw_cands.push((mime_rank + priority_boost, abr, u.to_string(), mime.to_string(), cl, fmt_ua));
    };

    push_fmt(&json, 0);
    if let Some(req_fmts) = json.get("requested_formats").and_then(|v| v.as_array()) {
        for f in req_fmts {
            push_fmt(f, 0);
        }
    }
    if let Some(all_fmts) = json.get("formats").and_then(|v| v.as_array()) {
        for f in all_fmts {
            push_fmt(f, 2);
        }
    }

    let target_abr = match quality {
        "saver" => 64.0,
        "balanced" => 128.0,
        _ => 160.0,
    };
    raw_cands.sort_by(|a, b| {
        a.0.cmp(&b.0).then_with(|| {
            let da = (a.1 - target_abr).abs();
            let db = (b.1 - target_abr).abs();
            da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
        })
    });

    let group: Vec<LocalStreamSource> = raw_cands
        .into_iter()
        .take(4)
        .map(|(_, _, u, m, cl, fmt_ua)| {
            let attach = validate_external_url(&u, false)
                .map(|parsed| should_attach_web_origin(&parsed, None))
                .unwrap_or(false);
            LocalStreamSource {
                url: u,
                mime_type: m,
                user_agent: fmt_ua,
                attach_web_origin: attach,
                content_length: cl,
                allow_local: false,
                prefetched_prefix: None,
            }
        })
        .collect();
    if let Some(ordered) = probe_first_valid_group(probe_client, group).await {
        return Ok(ordered);
    }

    Err("yt-dlp returned no directly playable audio URL".into())
}

async fn try_ytdlp_download(
    setup_client: &reqwest::Client,
    track_id: &str,
    quality: &str,
) -> Result<(Vec<u8>, String, String), String> {
    let sem = ytdlp_exec_semaphore();
    let _ytdlp_permit = tokio::time::timeout(Duration::from_secs(45), sem.acquire_owned())
        .await
        .map_err(|_| "yt-dlp is busy with another track".to_string())?
        .map_err(|_| "yt-dlp semaphore closed".to_string())?;
    let bin_path = tokio::time::timeout(Duration::from_secs(45), ensure_ytdlp_binary(setup_client))
        .await
        .map_err(|_| "yt-dlp binary download timed out".to_string())??;
    let js_runtime = find_existing_js_runtime();

    // Download strictly audio-only AAC/M4A over direct progressive HTTPS (never video or HLS MPEG-TS)
    let format_selector = ytdlp_format_selector(quality);
    let watch_url = format!("https://www.youtube.com/watch?v={track_id}");

    let tmp_name = format!("{track_id}_{}_{}", now_millis(), OsRng.next_u32());
    let tmp_dir = cache_sub_dir("tmp")?.join(&tmp_name);
    fs::create_dir_all(&tmp_dir).map_err(|e| format!("Failed creating staging dir: {e}"))?;
    if let Ok(mut g) = active_staging_dirs().lock() {
        g.insert(tmp_name);
    }
    let _staging_guard = StagingDirGuard(tmp_dir.clone());
    let out_template = tmp_dir.join(format!("{track_id}.%(ext)s"));
    let out_str = out_template.to_string_lossy().to_string();

    let clear_staging = |dir: &Path| {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() {
                    let _ = fs::remove_file(p);
                }
            }
        }
    };

    let find_complete_staged_file = |dir: &Path| -> Option<PathBuf> {
        let Ok(entries) = fs::read_dir(dir) else {
            return None;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                let lower = name.to_ascii_lowercase();
                if lower.ends_with(".part")
                    || lower.ends_with(".ytdl")
                    || lower.ends_with(".temp")
                    || lower.ends_with(".txt")
                    || lower.ends_with(".json")
                    || lower.ends_with(".mkv")
                    || lower.ends_with(".ts")
                    || lower.ends_with(".avi")
                    || lower.ends_with(".mov")
                    || lower.ends_with(".flv")
                    || !name.starts_with(track_id)
                {
                    continue;
                }
                let is_audio_ext = lower.ends_with(".m4a") || lower.ends_with(".mp4") || lower.ends_with(".webm");
                if !is_audio_ext {
                    continue;
                }
                if let Ok(meta) = p.metadata() {
                    if meta.len() >= 16384 {
                        return Some(p);
                    }
                }
            }
        }
        None
    };

    let build_args = |extra: &[String],
                      rt: Option<&(&'static str, PathBuf)>,
                      force_ipv4: bool|
     -> Vec<String> {
        let mut args: Vec<String> = vec![
            "--ignore-config".into(),
            "--no-playlist".into(),
            "--no-warnings".into(),
            "--newline".into(),
            "--no-mtime".into(),
            "--no-part".into(),
        ];
        if force_ipv4 {
            args.push("-4".into());
        }
        args.extend([
            "--socket-timeout".into(),
            "10".into(),
            "--retries".into(),
            "1".into(),
            "--fragment-retries".into(),
            "1".into(),
            "--max-filesize".into(),
            "16M".into(),
        ]);
        if let Some((kind, ref rt_path)) = rt {
            args.push("--js-runtimes".into());
            args.push(format!("{kind}:{}", rt_path.to_string_lossy()));
        }
        for e in extra {
            args.push(e.clone());
        }
        args.push("-f".into());
        args.push(format_selector.into());
        args.push("-o".into());
        args.push(out_str.clone());
        args.push(watch_url.clone());
        args
    };

    let mut attempt_errors: Vec<String> = Vec::new();
    let mut saw_bot_check = false;

    let try_staged = |dir: &Path| -> Option<(Vec<u8>, String)> {
        let target_file = find_complete_staged_file(dir)?;
        let bytes = fs::read(&target_file).ok()?;
        if !is_valid_audio_payload(&bytes) {
            return None;
        }
        let mime = sniff_audio_mime(&bytes, Some("audio/mp4"));
        if mime == "audio/mp4" || mime == "audio/webm" {
            Some((bytes, mime))
        } else {
            None
        }
    };

    // Attempt 0: Reuse last working cookie source immediately with cookie-compatible clients
    if let Some(cached_cookie) = get_cached_ytdlp_cookie() {
        ensure_no_stale_ytdlp_running().await;
        clear_staging(&tmp_dir);
        let mut extra = vec![
            "--extractor-args".into(),
            "youtube:player_client=web_embedded,mweb,tv_simply,web".into(),
        ];
        apply_ytdlp_cookie_arg(&mut extra, &cached_cookie);
        let args0 = build_args(&extra, js_runtime.as_ref(), has_ipv4_route());
        if let Ok(att0) = run_ytdlp_streaming(&bin_path, &args0, 32, 12).await {
            if att0.success {
                if let Some((bytes, mime)) = try_staged(&tmp_dir) {
                    clear_staging(&tmp_dir);
                    return Ok((bytes, mime, "yt-dlp".to_string()));
                }
            }
            let err0 = format_ytdlp_failure(&att0, "cached-cookies");
            if is_bot_check_error(&err0) {
                saw_bot_check = true;
                note_innertube_bot_block();
            }
            set_cached_ytdlp_cookie(None);
            attempt_errors.push(err0);
        }
    }

    // Attempt 1: Modern non-bot-prone progressive clients first
    ensure_no_stale_ytdlp_running().await;
    clear_staging(&tmp_dir);
    let args1 = build_args(
        &[
            "--extractor-args".into(),
            "youtube:player_client=tv_simply,web_embedded,mweb,ios".into(),
        ],
        js_runtime.as_ref(),
        has_ipv4_route(),
    );
    let att1 = run_ytdlp_streaming(&bin_path, &args1, 35, 12).await?;
    if att1.success {
        if let Some((bytes, mime)) = try_staged(&tmp_dir) {
            clear_staging(&tmp_dir);
            return Ok((bytes, mime, "yt-dlp".to_string()));
        }
    }
    let err1 = format_ytdlp_failure(&att1, "fast");
    if is_bot_check_error(&err1) {
        saw_bot_check = true;
        note_innertube_bot_block();
    }
    attempt_errors.push(err1);

    // Attempt 2: Alternate VR / TV / Safari client set
    ensure_no_stale_ytdlp_running().await;
    clear_staging(&tmp_dir);
    let args2 = build_args(
        &[
            "--extractor-args".into(),
            "youtube:player_client=android_vr,android_sdkless,tv,web_safari".into(),
        ],
        js_runtime.as_ref(),
        false,
    );
    let att2 = run_ytdlp_streaming(&bin_path, &args2, 30, 12).await?;
    if att2.success {
        if let Some((bytes, mime)) = try_staged(&tmp_dir) {
            clear_staging(&tmp_dir);
            return Ok((bytes, mime, "yt-dlp".to_string()));
        }
    }
    let err2 = format_ytdlp_failure(&att2, "fallback");
    if is_bot_check_error(&err2) {
        saw_bot_check = true;
        note_innertube_bot_block();
    }
    attempt_errors.push(err2);

    // Attempt 3: If IP triggered YouTube bot check, try cookies.txt and every installed browser profile
    if saw_bot_check {
        for cspec in build_ytdlp_cookie_candidates() {
            ensure_no_stale_ytdlp_running().await;
            clear_staging(&tmp_dir);
            let mut extra = vec![
                "--extractor-args".into(),
                "youtube:player_client=web_embedded,mweb,tv_simply,web".into(),
            ];
            apply_ytdlp_cookie_arg(&mut extra, &cspec);
            let args3 = build_args(&extra, js_runtime.as_ref(), has_ipv4_route());
            if let Ok(att3) = run_ytdlp_streaming(&bin_path, &args3, 28, 10).await {
                if att3.success {
                    if let Some((bytes, mime)) = try_staged(&tmp_dir) {
                        set_cached_ytdlp_cookie(Some(cspec));
                        clear_staging(&tmp_dir);
                        return Ok((bytes, mime, "yt-dlp".to_string()));
                    }
                }
                attempt_errors.push(format_ytdlp_failure(&att3, &cspec));
            }
        }
    }

    clear_staging(&tmp_dir);
    Err(attempt_errors.join(" | "))
}

struct RaceCandidate {
    provider: String,
    ua_override: Option<String>,
    urls: Vec<(String, String, Option<u64>)>,
}

async fn race_download_candidates(
    dl_client: &reqwest::Client,
    racers: Vec<RaceCandidate>,
    max_wait_secs: u64,
) -> Result<(Vec<u8>, String), Vec<String>> {
    if racers.is_empty() {
        return Err(Vec::new());
    }
    let mut failures = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(max_wait_secs);

    for racer in racers {
        for (url, mime, content_len) in racer.urls.into_iter().take(2) {
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return Err(failures);
            }
            if validate_external_url(&url, false).is_err() {
                continue;
            }
            let remaining = (deadline - now).min(Duration::from_secs(24));
            match tokio::time::timeout(
                remaining,
                download_audio_url_full(
                    dl_client,
                    &url,
                    false,
                    Some(&mime),
                    racer.ua_override.as_deref(),
                    content_len,
                    None,
                    true,
                ),
            )
            .await
            {
                Ok(Ok((bytes, _resolved_mime))) => {
                    return Ok((bytes, racer.provider));
                }
                Ok(Err(e)) => {
                    failures.push(format!("{}: {e}", racer.provider));
                }
                Err(_) => {
                    failures.push(format!("{}: download timed out", racer.provider));
                }
            }
        }
    }

    Err(failures)
}

async fn try_invidious_fallback_download(
    api_client: &reqwest::Client,
    dl_client: &reqwest::Client,
    track_id: &str,
    quality: &str,
) -> Option<(Vec<u8>, String, String)> {
    let (i0, i1, i2) = tokio::time::timeout(
        Duration::from_millis(2800),
        async {
            tokio::join!(
                probe_invidious_node(api_client, "https://inv.nadeko.net", track_id, quality),
                probe_invidious_node(api_client, "https://invidious.nerdvpn.de", track_id, quality),
                probe_invidious_node(api_client, "https://yewtu.be", track_id, quality),
            )
        },
    )
    .await
    .ok()?;
    let racers: Vec<RaceCandidate> = [i0, i1, i2]
        .into_iter()
        .flatten()
        .map(|(node, candidates)| RaceCandidate {
            provider: node.to_string(),
            ua_override: None,
            urls: candidates
                .into_iter()
                .take(4)
                .map(|(u, m)| (u, m, None))
                .collect(),
        })
        .collect();

    match race_download_candidates(dl_client, racers, 8).await {
        Ok((bytes, provider)) => {
            let mime = sniff_audio_mime(&bytes, Some("audio/mp4"));
            if mime == "audio/mp4" {
                Some((bytes, mime, provider))
            } else {
                None
            }
        }
        Err(_) => None,
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct HttpProxyResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body_base64: String,
}

fn is_allowed_http_proxy_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "youtube.com"
        || h.ends_with(".youtube.com")
        || h.ends_with(".googlevideo.com")
        || h.ends_with(".googleapis.com")
        || h.ends_with(".gstatic.com")
        || h.ends_with(".ytimg.com")
        || h.ends_with(".ggpht.com")
        || h.ends_with(".googleusercontent.com")
        || h == "google.com"
        || h.ends_with(".google.com")
        || h == "api.piped.private.coffee"
        || h == "pipedapi.ducks.party"
        || h == "pipedapi.adminforge.de"
        || h == "pipedapi.kavin.rocks"
        || h == "inv.nadeko.net"
        || h == "invidious.nerdvpn.de"
        || h == "yewtu.be"
        || h == "lrclib.net"
}

#[tauri::command]
pub async fn vault_http_request(
    url: String,
    method: Option<String>,
    headers: Option<HashMap<String, String>>,
    body: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<HttpProxyResponse, String> {
    let parsed = validate_external_url(&url, false)?;
    let host = parsed.host_str().ok_or("Missing URL host")?;
    if !is_allowed_http_proxy_host(host) {
        return Err(format!("Blocked host for proxy fetch: {host}"));
    }

    let verb = method
        .unwrap_or_else(|| "GET".to_string())
        .to_ascii_uppercase();
    let req_method = match verb.as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "HEAD" => reqwest::Method::HEAD,
        _ => return Err(format!("Unsupported HTTP method: {verb}")),
    };

    let client = get_cached_standard_client(timeout_secs.unwrap_or(25).clamp(5, 90)).await?;
    let mut builder = client.request(req_method, parsed);

    if let Some(hdrs) = headers {
        for (k, v) in hdrs {
            let kl = k.to_ascii_lowercase();
            if matches!(
                kl.as_str(),
                "host" | "content-length" | "connection" | "accept-encoding"
            ) {
                continue;
            }
            builder = builder.header(&k, v);
        }
    }

    if let Some(body_str) = body {
        builder = builder.body(body_str);
    }

    let resp = builder
        .send()
        .await
        .map_err(|e| format!("Proxy HTTP request failed: {e}"))?;

    let status = resp.status().as_u16();
    let mut out_headers = HashMap::new();
    for (k, v) in resp.headers() {
        if let Ok(val_str) = v.to_str() {
            out_headers.insert(k.as_str().to_ascii_lowercase(), val_str.to_string());
        }
    }

    if let Some(cl) = resp.content_length() {
        if cl > MAX_AUDIO_BYTES as u64 {
            return Err("Proxy response exceeds maximum size cap".into());
        }
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed reading proxy response body: {e}"))?;
    if bytes.len() > MAX_AUDIO_BYTES {
        return Err("Proxy response body exceeds maximum size cap".into());
    }

    Ok(HttpProxyResponse {
        status,
        headers: out_headers,
        body_base64: B64.encode(&bytes),
    })
}

#[tauri::command]
pub async fn vault_store_audio(
    track_id: String,
    audio_base64: String,
    mime_type: Option<String>,
) -> Result<u64, String> {
    let id = validate_id(&track_id)?;
    let raw_audio = B64
        .decode(audio_base64)
        .map_err(|_| "Invalid base64 audio payload".to_string())?;
    let detected_mime = sniff_audio_mime(&raw_audio, mime_type.as_deref());
    save_encrypted_audio_files(id, &raw_audio, &detected_mime)
}

#[tauri::command]
pub async fn vault_download_and_store_audio(
    track_id: String,
    stream_url: String,
) -> Result<u64, String> {
    let id = validate_id(&track_id)?;
    let client = get_cached_standard_client(120).await?;
    let (bytes, mime) = download_audio_url(&client, &stream_url, true, None, None).await?;
    save_encrypted_audio_files(id, &bytes, &mime)
}

fn normalize_track_cmp(s: &str) -> String {
    s.to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == ' ' { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn strip_video_title_tags(raw: &str) -> String {
    let mut out = raw.to_string();
    let tags = [
        "(official music video)",
        "[official music video]",
        "(official video)",
        "[official video]",
        "(music video)",
        "[music video]",
        "(official lyric video)",
        "[official lyric video]",
        "(lyric video)",
        "[lyric video]",
        "(official visualizer)",
        "[official visualizer]",
        "(visualizer)",
        "[visualizer]",
        "(official audio)",
        "[official audio]",
        "(audio)",
        "[audio]",
        "(lyrics)",
        "[lyrics]",
        "(4k)",
        "[4k]",
        "(hd)",
        "[hd]",
        "| official music video",
        "| official video",
        "| music video",
    ];
    loop {
        let lower = out.to_ascii_lowercase();
        let mut removed = false;
        for tag in tags {
            if let Some(pos) = lower.find(tag) {
                let mut next = String::with_capacity(out.len());
                next.push_str(&out[..pos]);
                next.push(' ');
                next.push_str(&out[pos + tag.len()..]);
                out = next;
                removed = true;
                break;
            }
        }
        if !removed {
            break;
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn has_video_title_marker(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    [
        "official music video",
        "official video",
        "music video",
        "lyric video",
        "visualizer",
        "official mv",
        "[mv]",
        "(mv)",
        " m/v",
        "full video",
        "hd video",
        "4k video",
        "(video)",
        "[video]",
        "performance video",
        "dance video",
        "live video",
        "video clip",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
}

static OFFICIAL_AUDIO_ID_CACHE: OnceLock<tokio::sync::RwLock<HashMap<String, String>>> =
    OnceLock::new();

fn normalize_audio_match_tokens(raw: &str) -> Vec<String> {
    strip_video_title_tags(raw)
        .to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|tok| tok.len() >= 2 && !matches!(*tok, "the" | "and" | "feat" | "ft" | "with" | "from" | "official" | "audio" | "video" | "song"))
        .map(|s| s.to_string())
        .collect()
}

async fn resolve_official_audio_id_cached(
    client: &reqwest::Client,
    track_id: &str,
    title: Option<&str>,
    artist: Option<&str>,
    is_audio: Option<bool>,
) -> String {
    let raw_title = title.unwrap_or("").trim();
    let title_is_video = !raw_title.is_empty() && has_video_title_marker(raw_title);
    if is_audio == Some(true) && !title_is_video {
        return track_id.to_string();
    }
    if raw_title.is_empty() {
        return track_id.to_string();
    }

    let cache = OFFICIAL_AUDIO_ID_CACHE.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
    if let Some(cached_id) = cache.read().await.get(track_id).cloned() {
        return cached_id;
    }

    let clean_title = strip_video_title_tags(raw_title);
    let clean_artist = artist.map(clean_artist_lookup_name).unwrap_or_default();
    let query = if clean_artist.is_empty() {
        clean_title.clone()
    } else {
        format!("{clean_title} {clean_artist}")
    };
    if query.trim().is_empty() {
        return track_id.to_string();
    }

    let title_tokens = normalize_audio_match_tokens(&clean_title);
    let artist_tokens = normalize_audio_match_tokens(&clean_artist);
    if title_tokens.is_empty() {
        return track_id.to_string();
    }

    let search_res = tokio::time::timeout(
        Duration::from_secs(4),
        execute_ytm_search_json(client, &query, "songs"),
    )
    .await;

    let mut best_id: Option<String> = None;
    let mut best_score: i32 = 0;

    if let Ok((song_tracks, _, _)) = search_res {
        for cand in song_tracks {
            if cand.id.is_empty() || !is_valid_yt_video_id(&cand.id) {
                continue;
            }
            if cand.is_audio == Some(false) || has_video_title_marker(&cand.title) {
                continue;
            }
            let cand_title_tokens = normalize_audio_match_tokens(&cand.title);
            let title_hits = title_tokens
                .iter()
                .filter(|t| cand_title_tokens.contains(*t))
                .count();
            if title_hits == 0 || (title_hits * 2) < title_tokens.len() {
                continue;
            }
            let cand_artist_tokens = normalize_audio_match_tokens(&cand.artist);
            let artist_hits = artist_tokens
                .iter()
                .filter(|a| cand_artist_tokens.contains(*a))
                .count();
            if !artist_tokens.is_empty() && artist_hits == 0 {
                continue;
            }
            let mut score = (title_hits as i32) * 10 + (artist_hits as i32) * 6;
            if cand.is_audio == Some(true) {
                score += 20;
            }
            if cand_title_tokens.len() == title_tokens.len() && title_hits == title_tokens.len() {
                score += 12;
            }
            if score > best_score {
                best_score = score;
                best_id = Some(cand.id);
            }
        }
        if let Some(resolved) = best_id {
            let mut guard = cache.write().await;
            if guard.len() >= 400 {
                guard.clear();
            }
            guard.insert(track_id.to_string(), resolved.clone());
            return resolved;
        }
    }

    track_id.to_string()
}

async fn download_audio_bytes_for_yt_id(
    source_id: &str,
    preset_val: &str,
    quality_val: &str,
    skip_mirrors_flag: bool,
    dl_client: &reqwest::Client,
    api_client: &reqwest::Client,
) -> Result<(Vec<u8>, String, String), Vec<String>> {
    let mut failures: Vec<String> = Vec::new();

    // 1. Instant RAM reuse when active stream bytes or fresh resolved URLs are already in LOCAL_STREAM_REGISTRY
    let reg_entry = {
        let reg = LOCAL_STREAM_REGISTRY.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
        let guard = reg.read().await;
        guard.get(source_id).cloned()
    };
    if let Some(entry) = reg_entry {
        let now = now_millis();
        match entry {
            CachedStreamEntry::Bytes { data, mime_type, provider, created_ms }
                if now.saturating_sub(created_ms) < 60 * 60 * 1000
                    && is_valid_audio_payload(&data) =>
            {
                return Ok(((*data).clone(), mime_type, provider));
            }
            CachedStreamEntry::Remote { sources, provider, created_ms, .. }
                if !sources.is_empty() && now.saturating_sub(created_ms) < 5 * 60 * 1000 =>
            {
                let rotated: Vec<LocalStreamSource> = if sources.len() > 1 {
                    sources.iter().skip(1).chain(sources.iter().take(1)).cloned().collect()
                } else {
                    sources
                };
                let racers: Vec<RaceCandidate> = rotated
                    .into_iter()
                    .take(3)
                    .map(|s| RaceCandidate {
                        provider: provider.clone(),
                        ua_override: s.user_agent,
                        urls: vec![(s.url, s.mime_type, s.content_length)],
                    })
                    .collect();
                if !racers.is_empty() {
                    if let Ok((bytes, won_provider)) = race_download_candidates(
                        dl_client,
                        racers,
                        20,
                    )
                    .await
                    {
                        let detected_mime = sniff_audio_mime(&bytes, Some("audio/mp4"));
                        return Ok((bytes, detected_mime, won_provider));
                    }
                }
            }
            _ => {}
        }
    }

    // 2. Streaming Wave 1: spawn download immediately on the FIRST winning Innertube/Piped candidate (zero waiting for slowest nodes)
    let api_key = fetch_innertube_api_key(api_client, source_id).await;
    let profiles = ordered_innertube_profiles().await;
    let wave1_len = profiles.len().min(3);
    let (wave1, rest_profiles) = profiles.split_at(wave1_len);
    let in_it_cooldown = is_innertube_bot_cooldown_active();

    let (cand_tx, mut cand_rx) =
        tokio::sync::mpsc::channel::<Result<RaceCandidate, (bool, String)>>(8);
    let mut resolver_handles: Vec<tokio::task::JoinHandle<()>> = Vec::new();

    if !in_it_cooldown && !api_key.is_empty() {
        for &profile in wave1 {
            let ac = api_client.clone();
            let key = api_key.clone();
            let tid = source_id.to_string();
            let q = quality_val.to_string();
            let tx_c = cand_tx.clone();
            resolver_handles.push(tokio::spawn(async move {
                match fetch_innertube_player_candidates(&ac, &profile, &key, &tid, &q).await {
                    Ok(candidates) => {
                        let urls: Vec<(String, String, Option<u64>)> = candidates
                            .into_iter()
                            .take(2)
                            .map(|c| (c.url, c.mime_type, c.content_length))
                            .collect();
                        if urls.is_empty() {
                            let _ = tx_c
                                .send(Err((false, format!("{}: empty audio urls", profile.id))))
                                .await;
                        } else {
                            let _ = tx_c
                                .send(Ok(RaceCandidate {
                                    provider: format!("innertube_{}", profile.id),
                                    ua_override: Some(profile.user_agent.to_string()),
                                    urls,
                                }))
                                .await;
                        }
                    }
                    Err(err) => {
                        let is_bot = is_bot_check_error(&err);
                        let _ = tx_c.send(Err((is_bot, err))).await;
                    }
                }
            }));
        }
    }

    if !skip_mirrors_flag {
        if let Ok(mirror_client) = get_cached_standard_client(4).await {
            for node in piped_nodes_for_preset(preset_val).into_iter().take(2) {
                let mc = mirror_client.clone();
                let tid = source_id.to_string();
                let q = quality_val.to_string();
                let tx_c = cand_tx.clone();
                resolver_handles.push(tokio::spawn(async move {
                    if let Ok(Some((_, cands))) = tokio::time::timeout(
                        Duration::from_millis(2400),
                        probe_piped_node(&mc, node, &tid, &q),
                    )
                    .await
                    {
                        let urls: Vec<(String, String, Option<u64>)> = cands
                            .into_iter()
                            .take(2)
                            .map(|(u, m)| (u, m, None))
                            .collect();
                        if !urls.is_empty() {
                            let _ = tx_c
                                .send(Ok(RaceCandidate {
                                    provider: node.to_string(),
                                    ua_override: None,
                                    urls,
                                }))
                                .await;
                        }
                    }
                }));
            }
        }
    }
    drop(cand_tx);

    if !resolver_handles.is_empty() {
        let (dl_tx, mut dl_rx) =
            tokio::sync::mpsc::channel::<Result<(Vec<u8>, String, String), String>>(8);
        let mut dl_tx_opt = Some(dl_tx);
        let mut dl_handles: Vec<tokio::task::JoinHandle<()>> = Vec::new();
        let mut pending_racers: VecDeque<RaceCandidate> = VecDeque::new();
        let mut cand_open = true;
        let mut active_workers: usize = 0;
        let mut spawned_workers: usize = 0;
        let mut it_err_count: usize = 0;
        let mut it_bot_count: usize = 0;
        let it_total = if in_it_cooldown { 0 } else { wave1.len() };
        let wave1_start = tokio::time::Instant::now();
        let cand_deadline = wave1_start + Duration::from_millis(3800);
        let dl_deadline = wave1_start + Duration::from_millis(26_000);

        let spawn_next_racer = |pending: &mut VecDeque<RaceCandidate>,
                                tx_opt: &Option<tokio::sync::mpsc::Sender<Result<(Vec<u8>, String, String), String>>>,
                                active: &mut usize,
                                spawned: &mut usize,
                                handles: &mut Vec<tokio::task::JoinHandle<()>>| {
            if *active > 0 || *spawned >= 6 {
                return;
            }
            let Some(ref tx_active) = *tx_opt else {
                return;
            };
            let Some(racer) = pending.pop_front() else {
                return;
            };
            *spawned += 1;
            *active += 1;
            let client = dl_client.clone();
            let tx_d = tx_active.clone();
            let h = tokio::spawn(async move {
                let mut last_err = String::new();
                for (url, mime, content_len) in racer.urls.into_iter().take(2) {
                    if validate_external_url(&url, false).is_err() {
                        continue;
                    }
                    match tokio::time::timeout(
                        Duration::from_secs(20),
                        download_audio_url_full(
                            &client,
                            &url,
                            false,
                            Some(&mime),
                            racer.ua_override.as_deref(),
                            content_len,
                            None,
                            true,
                        ),
                    )
                    .await
                    {
                        Ok(Ok((bytes, _resolved_mime))) => {
                            let detected_mime = sniff_audio_mime(&bytes, Some(&mime));
                            let _ = tx_d
                                .send(Ok((bytes, detected_mime, racer.provider.clone())))
                                .await;
                            return;
                        }
                        Ok(Err(e)) => {
                            last_err = format!("{}: {e}", racer.provider);
                        }
                        Err(_) => {
                            last_err = format!("{}: download timed out", racer.provider);
                        }
                    }
                }
                let _ = tx_d.send(Err(last_err)).await;
            });
            handles.push(h);
        };

        loop {
            if !cand_open && active_workers == 0 && pending_racers.is_empty() {
                break;
            }
            let now = tokio::time::Instant::now();
            if cand_open && now >= cand_deadline {
                cand_open = false;
                for h in resolver_handles.drain(..) {
                    h.abort();
                }
                if pending_racers.is_empty() && active_workers == 0 {
                    dl_tx_opt.take();
                    break;
                }
            }
            let active_deadline = if active_workers > 0 || !pending_racers.is_empty() {
                dl_deadline
            } else {
                cand_deadline
            };
            if now >= active_deadline {
                break;
            }
            let next_cutoff = if cand_open {
                cand_deadline.min(active_deadline)
            } else {
                active_deadline
            };
            let remaining = next_cutoff.saturating_duration_since(now);
            tokio::select! {
                maybe_cand = cand_rx.recv(), if cand_open => {
                    match maybe_cand {
                        Some(Ok(racer)) => {
                            if spawned_workers + pending_racers.len() < 6 {
                                pending_racers.push_back(racer);
                                spawn_next_racer(
                                    &mut pending_racers,
                                    &dl_tx_opt,
                                    &mut active_workers,
                                    &mut spawned_workers,
                                    &mut dl_handles,
                                );
                            }
                        }
                        Some(Err((is_bot, msg))) => {
                            it_err_count += 1;
                            if is_bot {
                                it_bot_count += 1;
                            }
                            failures.push(msg);
                        }
                        None => {
                            cand_open = false;
                            if pending_racers.is_empty() && active_workers == 0 {
                                dl_tx_opt.take();
                                break;
                            }
                        }
                    }
                }
                maybe_dl = tokio::time::timeout(remaining, dl_rx.recv()) => {
                    match maybe_dl {
                        Ok(Some(Ok((bytes, mime, provider)))) => {
                            for h in resolver_handles {
                                h.abort();
                            }
                            for h in dl_handles {
                                h.abort();
                            }
                            if let Some(pid) = provider.strip_prefix("innertube_") {
                                if let Some(found) = INNERTUBE_PROFILES.iter().find(|p| p.id == pid) {
                                    set_last_working_innertube(found.id).await;
                                }
                            }
                            return Ok((bytes, mime, provider));
                        }
                        Ok(Some(Err(err_msg))) => {
                            active_workers = active_workers.saturating_sub(1);
                            if !err_msg.is_empty() {
                                failures.push(err_msg);
                            }
                            spawn_next_racer(
                                &mut pending_racers,
                                &dl_tx_opt,
                                &mut active_workers,
                                &mut spawned_workers,
                                &mut dl_handles,
                            );
                            if !cand_open && active_workers == 0 && pending_racers.is_empty() {
                                dl_tx_opt.take();
                                break;
                            }
                        }
                        Ok(None) => {
                            break;
                        }
                        Err(_) => {
                            // If cand_deadline elapsed while downloads are active, continue loop to let dl_deadline govern
                            if (active_workers > 0 || !pending_racers.is_empty()) && tokio::time::Instant::now() < dl_deadline {
                                continue;
                            }
                            break;
                        }
                    }
                }
            }
        }

        for h in resolver_handles {
            h.abort();
        }
        for h in dl_handles {
            h.abort();
        }
        if it_total > 0 && it_err_count == it_total && it_bot_count == it_total {
            note_innertube_bot_block();
        }
    }

    // 4. Sequential fallback stages (avoid racing yt-dlp + multiple Innertube + 3 Invidious downloads simultaneously)
    if !is_innertube_bot_cooldown_active() && !rest_profiles.is_empty() {
        let (winners, wave_errs) = resolve_innertube_wave(
            api_client,
            rest_profiles,
            &api_key,
            source_id,
            quality_val,
        )
        .await;
        failures.extend(wave_errs);
        let racers: Vec<RaceCandidate> = winners
            .into_iter()
            .filter_map(|(profile, candidates)| {
                let urls: Vec<(String, String, Option<u64>)> = candidates
                    .into_iter()
                    .take(2)
                    .map(|c| (c.url, c.mime_type, c.content_length))
                    .collect();
                if urls.is_empty() {
                    None
                } else {
                    Some(RaceCandidate {
                        provider: format!("innertube_{}", profile.id),
                        ua_override: Some(profile.user_agent.to_string()),
                        urls,
                    })
                }
            })
            .collect();
        if !racers.is_empty() {
            match race_download_candidates(dl_client, racers, 24).await {
                Ok((bytes, provider)) => {
                    if let Some(pid) = provider.strip_prefix("innertube_") {
                        if let Some(found) = INNERTUBE_PROFILES.iter().find(|p| p.id == pid) {
                            set_last_working_innertube(found.id).await;
                        }
                    }
                    let detected_mime = sniff_audio_mime(&bytes, Some("audio/mp4"));
                    return Ok((bytes, detected_mime, provider));
                }
                Err(race_errs) => failures.extend(race_errs),
            }
        }
    }

    if !skip_mirrors_flag {
        if let Ok(mirror_client) = get_cached_standard_client(6).await {
            if let Some((bytes, mime, provider)) = try_invidious_fallback_download(
                &mirror_client,
                dl_client,
                source_id,
                quality_val,
            )
            .await
            {
                return Ok((bytes, mime, provider));
            }
            failures.push("Invidious download unavailable".to_string());
        }
    }

    let yt_setup_client = build_binary_download_client().map_err(|e| vec![e])?;
    match try_ytdlp_download(&yt_setup_client, source_id, quality_val).await {
        Ok((bytes, mime, provider)) => {
            let cleanup_id = source_id.to_string();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(150)).await;
                cleanup_track_tmp_dirs(&cleanup_id);
            });
            return Ok((bytes, mime, provider));
        }
        Err(e) => failures.push(e),
    }

    Err(failures)
}

#[tauri::command]
pub async fn vault_download_liked_audio(
    track_id: String,
    preset: Option<String>,
    audio_quality: Option<String>,
    skip_mirrors: Option<bool>,
    title: Option<String>,
    artist: Option<String>,
    is_audio: Option<bool>,
) -> Result<DownloadAudioResult, String> {
    let id = validate_id(&track_id)?;
    let audio_dir = cache_sub_dir("audio")?;
    consolidate_audio_cache(&audio_dir);

    // Return immediately if canonical encrypted file exists AND contains a complete audio container
    let canonical_path = audio_dir.join(format!("track_{id}.enc"));
    if canonical_path.is_file() {
        if let Ok(blob) = fs::read(&canonical_path) {
            if let Ok(master_key) = load_or_create_master_key() {
                if let Ok(plaintext) = decrypt_bytes(&master_key, id.as_bytes(), &blob) {
                    if is_valid_audio_payload(&plaintext) {
                        cleanup_other_audio_files(&audio_dir, id);
                        let detected_mime = sniff_audio_mime(&plaintext, None);
                        return Ok(DownloadAudioResult {
                            encrypted_bytes: blob.len() as u64,
                            mime_type: detected_mime,
                            provider: "local_cache".to_string(),
                        });
                    }
                }
            }
        }
        // Self-heal any truncated/half-saved cache file from previous runs by removing it
        let _ = fs::remove_file(&canonical_path);
    }

    let preset_val = preset.unwrap_or_else(|| "auto".to_string());
    let quality_val = audio_quality.unwrap_or_else(|| "balanced".to_string());
    let skip_mirrors_flag = skip_mirrors.unwrap_or(false);
    let dl_client = get_cached_standard_client(65).await?;
    let api_client = get_cached_standard_client(10).await?;
    let source_id = resolve_official_audio_id_cached(
        &api_client,
        id,
        title.as_deref(),
        artist.as_deref(),
        is_audio,
    )
    .await;

    let mut failures: Vec<String> = Vec::new();

    // Check if primary id already has cached bytes in RAM when source_id switched from an MV ID
    if source_id != id {
        let reg_bytes = {
            let reg = LOCAL_STREAM_REGISTRY.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
            let guard = reg.read().await;
            match guard.get(id) {
                Some(CachedStreamEntry::Bytes { data, mime_type, provider, created_ms })
                    if now_millis().saturating_sub(*created_ms) < 60 * 60 * 1000
                        && is_valid_audio_payload(data) =>
                {
                    Some(((*data).clone(), mime_type.clone(), provider.clone()))
                }
                _ => None,
            }
        };
        if let Some((bytes, mime, provider)) = reg_bytes {
            let encrypted_bytes = save_encrypted_audio_files(id, &bytes, &mime)?;
            return Ok(DownloadAudioResult {
                encrypted_bytes,
                mime_type: mime,
                provider,
            });
        }
    }

    match download_audio_bytes_for_yt_id(
        &source_id,
        &preset_val,
        &quality_val,
        skip_mirrors_flag,
        &dl_client,
        &api_client,
    )
    .await
    {
        Ok((bytes, mime, provider)) => {
            let encrypted_bytes = save_encrypted_audio_files(id, &bytes, &mime)?;
            return Ok(DownloadAudioResult {
                encrypted_bytes,
                mime_type: mime,
                provider,
            });
        }
        Err(errs) => failures.extend(errs),
    }

    // Summarize distinct non-bot errors while preserving yt-dlp diagnostics over repeated Innertube timeouts
    let mut ytdlp_errs: Vec<String> = Vec::new();
    let mut non_timeout_errs: Vec<String> = Vec::new();
    let mut timeout_errs: Vec<String> = Vec::new();
    let mut first_bot: Option<String> = None;
    for err in failures {
        let trimmed = err.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        if is_bot_check_error(&trimmed) {
            if first_bot.is_none() {
                first_bot = Some(trimmed);
            }
        } else if trimmed.starts_with("yt-dlp") || trimmed.starts_with("[yt-dlp]") {
            if !ytdlp_errs.contains(&trimmed) {
                ytdlp_errs.push(trimmed);
            }
        } else if trimmed.contains("player request timed out") {
            if timeout_errs.len() < 2 && !timeout_errs.contains(&trimmed) {
                timeout_errs.push(trimmed);
            }
        } else if !non_timeout_errs.contains(&trimmed) {
            non_timeout_errs.push(trimmed);
        }
    }
    let mut summary: Vec<String> = Vec::new();
    if let Some(bot) = first_bot {
        summary.push(bot);
    }
    for e in non_timeout_errs.into_iter().chain(ytdlp_errs).chain(timeout_errs) {
        if summary.len() >= 5 {
            break;
        }
        if !summary.contains(&e) {
            summary.push(e);
        }
    }

    let detail = if summary.is_empty() {
        "Audio stream unavailable for offline download".to_string()
    } else {
        summary.join(" | ")
    };
    Err(detail)
}

async fn get_cached_stream_quality(track_id: &str) -> Option<String> {
    let qmap = LOCAL_STREAM_QUALITY_MAP.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
    let guard = qmap.read().await;
    guard.get(track_id).cloned()
}

async fn upsert_stream_registry_with_quality(
    track_id: &str,
    entry: CachedStreamEntry,
    quality: Option<&str>,
) {
    // Skip caching huge Bytes blobs > 36 MB so Rust never holds oversized buffers indefinitely
    let entry_to_store = match &entry {
        CachedStreamEntry::Bytes { data, .. } if data.len() > STREAM_REG_MAX_TOTAL_BYTES => return,
        _ => entry,
    };

    let reg = LOCAL_STREAM_REGISTRY.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
    let mut evicted_keys: Vec<String> = Vec::new();
    let now = now_millis();
    {
        let mut guard = reg.write().await;

        // 1. Purge expired entries
        let expired: Vec<String> = guard
            .iter()
            .filter_map(|(k, v)| {
                if k == track_id {
                    return None;
                }
                let expired = match v {
                    CachedStreamEntry::Bytes { created_ms, .. } => {
                        now.saturating_sub(*created_ms) > 15 * 60 * 1000
                    }
                    CachedStreamEntry::Remote { created_ms, .. } => {
                        now.saturating_sub(*created_ms) > 20 * 60 * 1000
                    }
                };
                if expired {
                    Some(k.clone())
                } else {
                    None
                }
            })
            .collect();
        for k in expired {
            guard.remove(&k);
            evicted_keys.push(k);
        }

        guard.insert(track_id.to_string(), entry_to_store);

        // 2. Enforce strict count & global byte budget on CachedStreamEntry::Bytes
        loop {
            let mut bytes_entries: Vec<(String, u64, usize)> = guard
                .iter()
                .filter_map(|(k, v)| match v {
                    CachedStreamEntry::Bytes { data, created_ms, .. } => {
                        Some((k.clone(), *created_ms, data.len()))
                    }
                    _ => None,
                })
                .collect();
            let total_bytes: usize = bytes_entries.iter().map(|(_, _, sz)| *sz).sum();
            if bytes_entries.len() <= STREAM_REG_MAX_BYTES_ENTRIES
                && total_bytes <= STREAM_REG_MAX_TOTAL_BYTES
            {
                break;
            }
            bytes_entries.sort_by_key(|(_, ts, _)| *ts);
            let victim = bytes_entries
                .into_iter()
                .find(|(k, _, _)| k != track_id)
                .map(|(k, _, _)| k);
            let Some(k) = victim else { break };
            guard.remove(&k);
            evicted_keys.push(k);
        }

        // 3. Enforce cap on CachedStreamEntry::Remote entries
        loop {
            let mut remote_entries: Vec<(String, u64)> = guard
                .iter()
                .filter_map(|(k, v)| match v {
                    CachedStreamEntry::Remote { created_ms, .. } => Some((k.clone(), *created_ms)),
                    _ => None,
                })
                .collect();
            if remote_entries.len() <= STREAM_REG_MAX_REMOTE_ENTRIES {
                break;
            }
            remote_entries.sort_by_key(|(_, ts)| *ts);
            let victim = remote_entries
                .into_iter()
                .find(|(k, _)| k != track_id)
                .map(|(k, _)| k);
            let Some(k) = victim else { break };
            guard.remove(&k);
            evicted_keys.push(k);
        }
    }
    let qmap = LOCAL_STREAM_QUALITY_MAP.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
    let mut qguard = qmap.write().await;
    for k in evicted_keys {
        qguard.remove(&k);
    }
    if let Some(q) = quality {
        qguard.insert(track_id.to_string(), q.to_string());
    }
}

async fn upsert_stream_registry(track_id: &str, entry: CachedStreamEntry) {
    upsert_stream_registry_with_quality(track_id, entry, None).await;
}

fn parse_http_range_header(raw: Option<&str>) -> Option<(u64, Option<u64>)> {
    let hdr = raw?.trim();
    let spec = hdr.strip_prefix("bytes=").or_else(|| hdr.strip_prefix("BYTES="))?;
    let first_part = spec.split(',').next()?.trim();
    let (start_s, end_s) = first_part.split_once('-')?;
    if start_s.trim().is_empty() {
        return None;
    }
    let start = start_s.trim().parse::<u64>().ok()?;
    let end = if end_s.trim().is_empty() {
        None
    } else {
        Some(end_s.trim().parse::<u64>().ok()?)
    };
    if let Some(e) = end {
        if e < start {
            return None;
        }
    }
    Some((start, end))
}

fn parse_suffix_http_range_header(raw: Option<&str>) -> Option<u64> {
    let hdr = raw?.trim();
    let spec = hdr.strip_prefix("bytes=").or_else(|| hdr.strip_prefix("BYTES="))?;
    let first_part = spec.split(',').next()?.trim();
    let (start_s, end_s) = first_part.split_once('-')?;
    if !start_s.trim().is_empty() || end_s.trim().is_empty() {
        return None;
    }
    let len = end_s.trim().parse::<u64>().ok()?;
    if len == 0 {
        None
    } else {
        Some(len)
    }
}

async fn write_http_status_response(
    writer: &mut tokio::net::tcp::OwnedWriteHalf,
    status_line: &str,
    cors_origin: &str,
    extra_headers: &str,
) {
    let vary_hdr = if cors_origin == "*" { "" } else { "Vary: Origin\r\n" };
    let payload = format!(
        "HTTP/1.1 {status_line}\r\nCross-Origin-Resource-Policy: cross-origin\r\nAccess-Control-Allow-Origin: {cors_origin}\r\n{vary_hdr}Access-Control-Allow-Private-Network: true\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n{extra_headers}\r\n"
    );
    let _ = writer.write_all(payload.as_bytes()).await;
    let _ = writer.flush().await;
    let _ = writer.shutdown().await;
}

fn is_likely_audio_header(chunk: &[u8]) -> bool {
    if chunk.len() < 128 || looks_like_html_or_json(chunk) {
        return false;
    }
    // Reject un-remuxed HLS MPEG-TS streams
    if chunk.len() >= 377 && chunk[0] == 0x47 && chunk[188] == 0x47 && chunk[376] == 0x47 {
        return false;
    }
    let has_known_magic = (chunk.len() >= 12 && &chunk[4..8] == b"ftyp")
        || (chunk.len() >= 4 && chunk[0] == 0x1A && chunk[1] == 0x45 && chunk[2] == 0xDF && chunk[3] == 0xA3)
        || (chunk.len() >= 4 && &chunk[0..4] == b"OggS")
        || (chunk.len() >= 3 && &chunk[0..3] == b"ID3")
        || (chunk.len() >= 2 && chunk[0] == 0xFF && (chunk[1] & 0xE0) == 0xE0)
        || (chunk.len() >= 4 && &chunk[0..4] == b"fLaC");
    has_known_magic
}

async fn probe_stream_source(
    client: &reqwest::Client,
    src: &LocalStreamSource,
) -> Option<LocalStreamSource> {
    let parsed = validate_external_url(&src.url, src.allow_local).ok()?;
    let probe_end: usize = if is_googlevideo_url(&parsed) { 16_383 } else { 8_191 };
    let probe_range_hdr = format!("bytes=0-{probe_end}");

    let send_probe = |req_client: &reqwest::Client| {
        let mut req = req_client
            .get(parsed.clone())
            .header("Accept", "*/*")
            .header("Range", &probe_range_hdr);
        if let Some(ref ua) = src.user_agent {
            req = req.header("User-Agent", ua);
        }
        if src.attach_web_origin {
            req = req
                .header("Origin", "https://www.youtube.com")
                .header("Referer", "https://www.youtube.com/");
        }
        tokio::time::timeout(Duration::from_millis(2000), req.send())
    };

    let primary_client = select_stream_client(client, &parsed, 0).await;
    let alt_client = alternate_stream_client(&parsed, 0).await;

    let mut resp_opt = match send_probe(&primary_client).await {
        Ok(Ok(r)) if r.status().is_success() => Some(r),
        _ => None,
    };
    if resp_opt.is_none() {
        if let Some(ref fb_client) = alt_client {
            if let Ok(Ok(r)) = send_probe(fb_client).await {
                if r.status().is_success() {
                    resp_opt = Some(r);
                }
            }
        }
    }
    let mut resp = resp_opt?;
    let status = resp.status();

    let header_mime = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    if let Some(ref ct) = header_mime {
        let lower = ct.to_ascii_lowercase();
        if lower.starts_with("video/")
            || lower.contains("text/html")
            || lower.contains("application/json")
            || lower.contains("text/plain")
            || lower.contains("application/xml")
            || lower.contains("mpegurl")
        {
            return None;
        }
    }

    let content_range_hdr = resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let resp_cl = resp.content_length();

    // Read fast so container header + initial frames are buffered in RAM before <audio> connects
    let mut chunk: Vec<u8> = Vec::with_capacity(probe_end + 1);
    let read_deadline = tokio::time::Instant::now() + Duration::from_millis(900);
    while chunk.len() < probe_end + 1 {
        let remaining = read_deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, resp.chunk()).await {
            Ok(Ok(Some(piece))) => {
                let need = (probe_end + 1) - chunk.len();
                let take = piece.len().min(need);
                chunk.extend_from_slice(&piece[..take]);
                let is_mp4_ftyp = chunk.len() >= 8 && &chunk[4..8] == b"ftyp";
                if !is_mp4_ftyp && chunk.len() >= 512 && is_likely_audio_header(&chunk) {
                    break;
                }
            }
            _ => break,
        }
    }
    drop(resp);

    if !is_likely_audio_header(&chunk) || has_mp4_video_track(&chunk) {
        return None;
    }

    let discovered_total = if status == reqwest::StatusCode::PARTIAL_CONTENT {
        parse_content_range_total(content_range_hdr.as_deref()).map(|(_, _, total)| total)
    } else {
        resp_cl
    };

    let detected_mime = sniff_audio_mime(&chunk, header_mime.as_deref().or(Some(&src.mime_type)));
    if detected_mime != "audio/mp4" {
        return None;
    }
    let mut out = src.clone();
    out.mime_type = detected_mime;
    if discovered_total.is_some() {
        out.content_length = discovered_total;
    }
    if status == reqwest::StatusCode::PARTIAL_CONTENT && chunk.len() >= 512 {
        out.prefetched_prefix = Some(Arc::new(chunk));
    }
    Some(out)
}

async fn probe_first_valid_group(
    client: &reqwest::Client,
    group: Vec<LocalStreamSource>,
) -> Option<Vec<LocalStreamSource>> {
    if group.is_empty() {
        return None;
    }
    // Fast path: probe primary candidate first with zero delay.
    if let Some(v0) = probe_stream_source(client, &group[0]).await {
        let mut ordered = vec![v0];
        for extra in group.into_iter().skip(1) {
            ordered.push(extra);
        }
        return Some(ordered);
    }
    // Fallback: only if primary failed, test subsequent candidates
    for (idx, candidate) in group.iter().enumerate().skip(1) {
        if let Some(verified) = probe_stream_source(client, candidate).await {
            let mut ordered = vec![verified];
            for (j, extra) in group.into_iter().enumerate() {
                if j != idx {
                    ordered.push(extra);
                }
            }
            return Some(ordered);
        }
    }
    None
}

struct UpstreamSliceResult {
    total_opt: Option<u64>,
    slice: Vec<u8>,
    mime_type: String,
    full_body_for_cache: Option<Vec<u8>>,
}

async fn fetch_upstream_slice(
    client: &reqwest::Client,
    src: &LocalStreamSource,
    start: u64,
    end_incl: u64,
) -> Result<UpstreamSliceResult, String> {
    let parsed = validate_external_url(&src.url, src.allow_local)?;
    let mut req = client
        .get(parsed)
        .header("Accept", "*/*")
        .header("Range", format!("bytes={start}-{end_incl}"));
    if let Some(ref ua) = src.user_agent {
        req = req.header("User-Agent", ua);
    }
    if src.attach_web_origin {
        req = req
            .header("Origin", "https://www.youtube.com")
            .header("Referer", "https://www.youtube.com/");
    }

    let resp = tokio::time::timeout(Duration::from_millis(4500), req.send())
        .await
        .map_err(|_| "Upstream stream slice timed out".to_string())?
        .map_err(|e| format!("Upstream stream request failed: {}", format_reqwest_error(&e)))?;

    let status = resp.status();
    if !status.is_success() {
        return Err(format!("Upstream returned HTTP {status}"));
    }

    let header_mime = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    if let Some(ref ct) = header_mime {
        let lower = ct.to_ascii_lowercase();
        if lower.starts_with("video/") || lower.contains("text/html") || lower.contains("application/json") {
            return Err(format!("Unexpected content-type: {ct}"));
        }
    }

    let content_range_hdr = resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let resp_cl = resp.content_length();
    if let Some(cl) = resp_cl {
        if cl > MAX_AUDIO_BYTES as u64 {
            return Err("Stream slice exceeds size cap".into());
        }
    }

    if status != reqwest::StatusCode::PARTIAL_CONTENT && start > 0 {
        return Err("Upstream ignored Range header with non-206 status".into());
    }

    let expected_slice_max = (end_incl.saturating_sub(start).saturating_add(1) as usize)
        .saturating_add(65_536)
        .min(MAX_AUDIO_BYTES);

    let full_vec = if status == reqwest::StatusCode::PARTIAL_CONTENT {
        read_response_bytes_with_stall_timeout(resp, 5, 10, expected_slice_max).await?
    } else {
        read_response_bytes_with_stall_timeout(resp, 8, 35, MAX_AUDIO_BYTES.min(16 * 1024 * 1024)).await?
    };

    let resolved_mime = header_mime
        .as_deref()
        .and_then(|ct| {
            let base = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
            if base.starts_with("audio/") {
                Some(base)
            } else {
                None
            }
        })
        .unwrap_or_else(|| src.mime_type.clone());

    if status == reqwest::StatusCode::PARTIAL_CONTENT {
        let total = parse_content_range_total(content_range_hdr.as_deref())
            .map(|(_, _, t)| t)
            .or(src.content_length);
        if let Some(tot) = total {
            let expected_len = tot
                .saturating_sub(start)
                .min(end_incl.saturating_sub(start).saturating_add(1)) as usize;
            if expected_len > 0 && full_vec.len() < expected_len {
                return Err(format!(
                    "Truncated 206 upstream slice ({} < {expected_len})",
                    full_vec.len()
                ));
            }
        }
        return Ok(UpstreamSliceResult {
            total_opt: total,
            slice: full_vec,
            mime_type: resolved_mime,
            full_body_for_cache: None,
        });
    }

    let full_total = resp_cl.unwrap_or(full_vec.len() as u64);
    let len_u64 = full_vec.len() as u64;
    if start >= len_u64 {
        return Err("Requested range past upstream EOF".into());
    }
    let slice_end = end_incl.min(len_u64.saturating_sub(1));
    let sliced = full_vec[start as usize..=slice_end as usize].to_vec();
    let cache_body = if !looks_like_html_or_json(&full_vec) && is_valid_audio_payload(&full_vec) {
        Some(full_vec)
    } else {
        None
    };
    Ok(UpstreamSliceResult {
        total_opt: Some(full_total),
        slice: sliced,
        mime_type: resolved_mime,
        full_body_for_cache: cache_body,
    })
}

async fn fetch_upstream_slice_with_retry(
    client: &reqwest::Client,
    primary: &LocalStreamSource,
    sources: &[LocalStreamSource],
    expected_total: Option<u64>,
    start: u64,
    end_incl: u64,
) -> Result<UpstreamSliceResult, String> {
    let mut last_err = String::new();
    for retry in 0..2 {
        match fetch_upstream_slice(client, primary, start, end_incl).await {
            Ok(res) if !res.slice.is_empty() => return Ok(res),
            Ok(_) => last_err = "Empty upstream slice".to_string(),
            Err(e) => last_err = e,
        }
        if retry == 0 {
            if let Ok(parsed) = validate_external_url(&primary.url, primary.allow_local) {
                if let Some(fb_client) = alternate_stream_client(&parsed, 0).await {
                    if let Ok(res) = fetch_upstream_slice(&fb_client, primary, start, end_incl).await {
                        if !res.slice.is_empty() {
                            return Ok(res);
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    }
    for alt in sources {
        if alt.url == primary.url {
            continue;
        }
        if let (Some(exp), Some(alt_len)) = (expected_total, alt.content_length) {
            if exp != alt_len {
                continue;
            }
        } else if expected_total.is_some() && alt.content_length.is_none() {
            continue;
        }
        if let Ok(res) = fetch_upstream_slice(client, alt, start, end_incl).await {
            if !res.slice.is_empty() {
                return Ok(res);
            }
        }
    }
    Err(if last_err.is_empty() {
        "Upstream slice failed".to_string()
    } else {
        last_err
    })
}


async fn stream_open_range_to_writer(
    client: &reqwest::Client,
    src: &LocalStreamSource,
    start: u64,
    end_incl_opt: Option<u64>,
    pace_track_id: Option<&str>,
    writer: &mut tokio::net::tcp::OwnedWriteHalf,
    ram_buf: &mut Option<Vec<u8>>,
    offset: &mut u64,
) -> Result<bool, String> {
    let parsed = validate_external_url(&src.url, src.allow_local)?;
    let range_val = match end_incl_opt {
        Some(end_incl) => format!("bytes={start}-{end_incl}"),
        None => format!("bytes={start}-"),
    };
    let build_req = |c: &reqwest::Client| {
        let mut req = c
            .get(parsed.clone())
            .header("Accept", "*/*")
            .header("Range", &range_val);
        if let Some(ref ua) = src.user_agent {
            req = req.header("User-Agent", ua);
        }
        if src.attach_web_origin {
            req = req
                .header("Origin", "https://www.youtube.com")
                .header("Referer", "https://www.youtube.com/");
        }
        tokio::time::timeout(Duration::from_millis(4500), req.send())
    };

    let mut resp = match build_req(client).await {
        Ok(Ok(r))
            if r.status().is_success() || r.status() == reqwest::StatusCode::RANGE_NOT_SATISFIABLE =>
        {
            r
        }
        first_outcome => {
            if let Some(fb_client) = alternate_stream_client(&parsed, 0).await {
                build_req(&fb_client)
                    .await
                    .map_err(|_| "Upstream stream timed out".to_string())?
                    .map_err(|e| format!("Upstream stream request failed: {}", format_reqwest_error(&e)))?
            } else {
                match first_outcome {
                    Ok(Ok(r)) => r,
                    Ok(Err(e)) => {
                        return Err(format!(
                            "Upstream stream request failed: {}",
                            format_reqwest_error(&e)
                        ))
                    }
                    Err(_) => return Err("Upstream stream timed out".to_string()),
                }
            }
        }
    };

    let status = resp.status();
    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        return Ok(true);
    }
    if status != reqwest::StatusCode::PARTIAL_CONTENT
        && !(start == 0 && status == reqwest::StatusCode::OK)
    {
        return Err(format!("Upstream returned non-206 HTTP {status}"));
    }
    if let Some(ct) = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
    {
        let lower = ct.to_ascii_lowercase();
        if lower.contains("text/html") || lower.contains("application/json") {
            return Err(format!("Unexpected content-type: {ct}"));
        }
    }

    let max_to_write = end_incl_opt.map(|e| e.saturating_sub(start).saturating_add(1));
    let mut written_this_call: u64 = 0;
    let mut unpaced_bytes: u64 = 0;

    loop {
        if end_incl_opt.is_none() && unpaced_bytes >= 65_536 {
            if let Some(tid) = pace_track_id {
                pace_remote_upstream_if_needed(tid, *offset, None, unpaced_bytes).await;
            }
            unpaced_bytes = 0;
        }
        match tokio::time::timeout(Duration::from_secs(5), resp.chunk()).await {
            Ok(Ok(Some(piece))) => {
                if piece.is_empty() {
                    continue;
                }
                let slice = if let Some(cap) = max_to_write {
                    let rem = cap.saturating_sub(written_this_call) as usize;
                    if rem == 0 {
                        return Ok(true);
                    }
                    &piece[..piece.len().min(rem)]
                } else {
                    &piece[..]
                };
                if writer.write_all(slice).await.is_err() {
                    return Err("client_closed".to_string());
                }
                let _ = writer.flush().await;
                if let Some(ref mut v) = ram_buf {
                    if v.len().saturating_add(slice.len()) <= MAX_AUDIO_BYTES {
                        v.extend_from_slice(slice);
                    } else {
                        *ram_buf = None;
                    }
                }
                *offset += slice.len() as u64;
                written_this_call += slice.len() as u64;
                unpaced_bytes += slice.len() as u64;
                if let Some(cap) = max_to_write {
                    if written_this_call >= cap {
                        return Ok(true);
                    }
                }
            }
            Ok(Ok(None)) => return Ok(end_incl_opt.is_none()),
            Ok(Err(e)) => return Err(format_reqwest_error(&e)),
            Err(_) => return Err("Upstream stream stalled".to_string()),
        }
    }
}

async fn handle_local_stream_connection(stream: tokio::net::TcpStream, expected_token: String) {
    let _ = stream.set_nodelay(true);
    let (reader, mut writer) = stream.into_split();
    let mut buf_reader = BufReader::new(reader);

    let mut request_line = String::new();
    let read_ok = tokio::time::timeout(Duration::from_secs(5), buf_reader.read_line(&mut request_line))
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or(0);
    if read_ok == 0 {
        return;
    }

    let mut req_parts = request_line.split_whitespace();
    let method = req_parts.next().unwrap_or("").to_ascii_uppercase();
    let raw_target = req_parts.next().unwrap_or("");

    let mut headers_map: HashMap<String, String> = HashMap::new();
    loop {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(5), buf_reader.read_line(&mut line))
            .await
            .ok()
            .and_then(|r| r.ok())
            .unwrap_or(0);
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers_map.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let cors_origin = "*";
    let vary_hdr = "";

    if method == "OPTIONS" {
        let req_headers = headers_map
            .get("access-control-request-headers")
            .map(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("Range, Content-Type, Access-Control-Request-Private-Network");
        let resp = format!(
            "HTTP/1.1 204 No Content\r\nCross-Origin-Resource-Policy: cross-origin\r\nAccess-Control-Allow-Origin: {cors_origin}\r\n{vary_hdr}Access-Control-Allow-Private-Network: true\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: {req_headers}\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n\r\n"
        );
        let _ = writer.write_all(resp.as_bytes()).await;
        let _ = writer.flush().await;
        let _ = writer.shutdown().await;
        return;
    }

    if method != "GET" && method != "HEAD" {
        write_http_status_response(&mut writer, "405 Method Not Allowed", cors_origin, "Content-Length: 0\r\n").await;
        return;
    }

    let (path_part, query_part) = raw_target.split_once('?').unwrap_or((raw_target, ""));
    let Some(track_id) = path_part.strip_prefix("/api/newpipe/stream-audio/") else {
        write_http_status_response(&mut writer, "404 Not Found", cors_origin, "Content-Length: 0\r\n").await;
        return;
    };
    if validate_id(track_id).is_err() {
        write_http_status_response(&mut writer, "400 Bad Request", cors_origin, "Content-Length: 0\r\n").await;
        return;
    }

    let token_ok = query_part
        .split('&')
        .filter_map(|kv| kv.split_once('='))
        .any(|(k, v)| k == "token" && v == expected_token);
    if !token_ok {
        write_http_status_response(&mut writer, "403 Forbidden", cors_origin, "Content-Length: 0\r\n").await;
        return;
    }

    let mut entry_opt = {
        let reg = LOCAL_STREAM_REGISTRY.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
        let guard = reg.read().await;
        guard.get(track_id).cloned()
    };

    if entry_opt.is_none() {
        let track_id_owned = track_id.to_string();
        if let Ok(Some((plaintext, mime))) =
            tokio::task::spawn_blocking(move || load_offline_vault_audio(&track_id_owned)).await
        {
            let recovered_entry = CachedStreamEntry::Bytes {
                data: Arc::new(plaintext),
                mime_type: mime,
                provider: "offline_vault".to_string(),
                created_ms: now_millis(),
            };
            upsert_stream_registry(track_id, recovered_entry.clone()).await;
            entry_opt = Some(recovered_entry);
        }
    }

    let Some(entry) = entry_opt else {
        write_http_status_response(&mut writer, "404 Not Found", cors_origin, "Content-Length: 0\r\n").await;
        return;
    };

    let raw_range_hdr = headers_map.get("range").map(|s| s.as_str());
    let req_range = parse_http_range_header(raw_range_hdr);
    let suffix_range = if req_range.is_none() {
        parse_suffix_http_range_header(raw_range_hdr)
    } else {
        None
    };

    match entry {
        CachedStreamEntry::Bytes { data, mime_type, .. } => {
            let total = data.len() as u64;
            if total == 0 {
                write_http_status_response(&mut writer, "404 Not Found", cors_origin, "Content-Length: 0\r\n").await;
                return;
            }
            let effective_range = req_range.or_else(|| {
                suffix_range.map(|suffix_len| {
                    let take = suffix_len.min(total);
                    (total - take, Some(total - 1))
                })
            });
            if let Some((start, end_opt)) = effective_range {
                if start >= total {
                    write_http_status_response(
                        &mut writer,
                        "416 Range Not Satisfiable",
                        cors_origin,
                        &format!("Content-Range: bytes */{total}\r\nContent-Length: 0\r\n"),
                    )
                    .await;
                    return;
                }
                let end_incl = end_opt.unwrap_or(total - 1).min(total - 1);
                let slice_len = end_incl - start + 1;
                let hdr = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Type: {mime_type}\r\nContent-Length: {slice_len}\r\nContent-Range: bytes {start}-{end_incl}/{total}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nCross-Origin-Resource-Policy: cross-origin\r\nAccess-Control-Allow-Origin: {cors_origin}\r\n{vary_hdr}Access-Control-Allow-Private-Network: true\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n\r\n"
                );
                if writer.write_all(hdr.as_bytes()).await.is_err() {
                    return;
                }
                if method != "HEAD" {
                    let slice = &data[start as usize..=end_incl as usize];
                    for chunk in slice.chunks(262_144) {
                        if writer.write_all(chunk).await.is_err() {
                            return;
                        }
                    }
                }
                let _ = writer.flush().await;
                let _ = writer.shutdown().await;
            } else {
                let hdr = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {mime_type}\r\nContent-Length: {total}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nCross-Origin-Resource-Policy: cross-origin\r\nAccess-Control-Allow-Origin: {cors_origin}\r\n{vary_hdr}Access-Control-Allow-Private-Network: true\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n\r\n"
                );
                if writer.write_all(hdr.as_bytes()).await.is_err() {
                    return;
                }
                if method != "HEAD" {
                    for chunk in data.chunks(262_144) {
                        if writer.write_all(chunk).await.is_err() {
                            return;
                        }
                    }
                }
                let _ = writer.flush().await;
                let _ = writer.shutdown().await;
            }
        }
        CachedStreamEntry::Remote { sources, provider, .. } => {
            if sources.is_empty() {
                write_http_status_response(&mut writer, "502 Bad Gateway", cors_origin, "Content-Length: 0\r\n").await;
                return;
            }

            if method == "HEAD" {
                let first = &sources[0];
                let cl_hdr = first
                    .content_length
                    .map(|n| format!("Content-Length: {n}\r\n"))
                    .unwrap_or_default();
                let hdr = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {}\r\n{cl_hdr}Accept-Ranges: bytes\r\nCache-Control: no-store\r\nCross-Origin-Resource-Policy: cross-origin\r\nAccess-Control-Allow-Origin: {cors_origin}\r\n{vary_hdr}Access-Control-Allow-Private-Network: true\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n\r\n",
                    first.mime_type
                );
                let _ = writer.write_all(hdr.as_bytes()).await;
                let _ = writer.flush().await;
                let _ = writer.shutdown().await;
                return;
            }

            let Ok(base_client) = get_cached_standard_client(0).await else {
                write_http_status_response(&mut writer, "502 Bad Gateway", cors_origin, "Content-Length: 0\r\n").await;
                return;
            };
            let proxy_client = if let Some(first_src) = sources.first() {
                if let Ok(parsed) = validate_external_url(&first_src.url, first_src.allow_local) {
                    select_stream_client(&base_client, &parsed, 0).await
                } else {
                    base_client
                }
            } else {
                base_client
            };

            const INITIAL_SLICE_SIZE: u64 = 65_536;
            const SLICE_SIZE: u64 = 131_072;
            const STREAM_WINDOW_BYTES: u64 = 131_072;
            let (start, req_end_opt) = req_range.unwrap_or((0, None));
            let first_slice_cap = if start == 0 && req_end_opt.is_none() {
                INITIAL_SLICE_SIZE
            } else if let Some(req_end) = req_end_opt {
                req_end
                    .saturating_sub(start)
                    .saturating_add(1)
                    .min(STREAM_WINDOW_BYTES)
                    .max(INITIAL_SLICE_SIZE)
            } else {
                STREAM_WINDOW_BYTES
            };

            let mut active_source: Option<LocalStreamSource> = None;
            let mut first_res: Option<UpstreamSliceResult> = None;

            // 1. Zero-network RAM range cache check (serves probes, seeks, and loops without re-downloading)
            let (cached_tot_opt, cached_hit_opt) =
                get_cached_remote_range(track_id, start, STREAM_WINDOW_BYTES).await;
            let primary_total_hint = sources[0].content_length.or(cached_tot_opt);
            if let Some(cached_slice) = cached_hit_opt {
                if !cached_slice.is_empty() {
                    active_source = Some(sources[0].clone());
                    first_res = Some(UpstreamSliceResult {
                        total_opt: cached_tot_opt.or(sources[0].content_length),
                        slice: cached_slice,
                        mime_type: sources[0].mime_type.clone(),
                        full_body_for_cache: None,
                    });
                }
            }

            // 2. Fast-path: serve already-probed 0..8KB prefix immediately with zero upstream wait!
            if first_res.is_none() && start == 0 && !sources.is_empty() {
                if let Some(ref prefix_arc) = sources[0].prefetched_prefix {
                    if !prefix_arc.is_empty() {
                        let _ = cache_remote_chunk(
                            track_id,
                            sources[0].content_length,
                            0,
                            prefix_arc.as_ref(),
                        )
                        .await;
                        active_source = Some(sources[0].clone());
                        let slice_data = match req_end_opt {
                            Some(e) => {
                                let take = ((e + 1) as usize).min(prefix_arc.len());
                                prefix_arc[..take].to_vec()
                            }
                            None => prefix_arc.as_ref().clone(),
                        };
                        first_res = Some(UpstreamSliceResult {
                            total_opt: sources[0].content_length,
                            slice: slice_data,
                            mime_type: sources[0].mime_type.clone(),
                            full_body_for_cache: None,
                        });
                    }
                }
            }

            if first_res.is_none() {
                pace_remote_upstream_if_needed(track_id, start, primary_total_hint, first_slice_cap)
                    .await;
                for (idx, src) in sources.iter().enumerate() {
                    if start > 0 && idx > 0 {
                        if let (Some(len0), Some(len_i)) = (primary_total_hint, src.content_length) {
                            if len_i != len0 {
                                continue;
                            }
                        }
                    }
                    let mut src_fetch_end = match req_end_opt {
                        Some(e) => e.min(start + first_slice_cap - 1),
                        None => start + first_slice_cap - 1,
                    };
                    if let Some(known_total) = src.content_length {
                        if start >= known_total {
                            continue;
                        }
                        src_fetch_end = src_fetch_end.min(known_total.saturating_sub(1));
                    }
                    if let Ok(slice_res) = fetch_upstream_slice_with_retry(
                        &proxy_client,
                        src,
                        &[],
                        src.content_length,
                        start,
                        src_fetch_end,
                    )
                    .await
                    {
                        if !slice_res.slice.is_empty() {
                            if let Some(full) = cache_remote_chunk(
                                track_id,
                                slice_res.total_opt.or(src.content_length),
                                start,
                                &slice_res.slice,
                            )
                            .await
                            {
                                upsert_stream_registry(
                                    track_id,
                                    CachedStreamEntry::Bytes {
                                        data: Arc::new(full),
                                        mime_type: slice_res.mime_type.clone(),
                                        provider: provider.clone(),
                                        created_ms: now_millis(),
                                    },
                                )
                                .await;
                            }
                            active_source = Some(src.clone());
                            first_res = Some(slice_res);
                            break;
                        }
                    }
                }
            }

            let (Some(src), Some(slice_res)) = (active_source, first_res) else {
                write_http_status_response(&mut writer, "502 Bad Gateway", cors_origin, "Content-Length: 0\r\n").await;
                return;
            };

            let resolved_mime = slice_res.mime_type;
            if resolved_mime.to_ascii_lowercase().starts_with("video/") {
                write_http_status_response(&mut writer, "502 Bad Gateway", cors_origin, "Content-Length: 0\r\n").await;
                return;
            }
            let mut total_opt = slice_res.total_opt.or(src.content_length);
            if total_opt.is_none() && src.prefetched_prefix.is_none() {
                let mut probe_req = proxy_client
                    .get(&src.url)
                    .header("Accept", "*/*")
                    .header(reqwest::header::RANGE, "bytes=0-0")
                    .timeout(Duration::from_millis(800));
                if let Some(ref ua) = src.user_agent {
                    probe_req = probe_req.header("User-Agent", ua);
                }
                if src.attach_web_origin {
                    probe_req = probe_req
                        .header("Origin", "https://www.youtube.com")
                        .header("Referer", "https://www.youtube.com/");
                }
                if let Ok(probe_resp) = probe_req.send().await {
                    if let Some(cr) = probe_resp
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|v| v.to_str().ok())
                    {
                        if let Some(slash_idx) = cr.rfind('/') {
                            if let Ok(t) = cr[slash_idx + 1..].trim().parse::<u64>() {
                                if t > 0 {
                                    total_opt = Some(t);
                                }
                            }
                        }
                    }
                }
            }
            let first_bytes = slice_res.slice;

            if let Some(full_bytes) = slice_res.full_body_for_cache {
                upsert_stream_registry(
                    track_id,
                    CachedStreamEntry::Bytes {
                        data: Arc::new(full_bytes),
                        mime_type: resolved_mime.clone(),
                        provider: provider.clone(),
                        created_ms: now_millis(),
                    },
                )
                .await;
            }

            if req_range.is_some() {
                if let Some(req_end) = req_end_opt {
                    let total = total_opt.unwrap_or(start + first_bytes.len() as u64);
                    if start >= total {
                        write_http_status_response(
                            &mut writer,
                            "416 Range Not Satisfiable",
                            cors_origin,
                            &format!("Content-Range: bytes */{total}\r\nContent-Length: 0\r\n"),
                        )
                        .await;
                        return;
                    }
                    let clamped_end = req_end
                        .min(total.saturating_sub(1))
                        .min(start.saturating_add(STREAM_WINDOW_BYTES).saturating_sub(1))
                        .max(start);
                    let resp_len = clamped_end.saturating_sub(start) + 1;
                    let hdr = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: {resolved_mime}\r\nContent-Length: {resp_len}\r\nContent-Range: bytes {start}-{clamped_end}/{total}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nCross-Origin-Resource-Policy: cross-origin\r\nAccess-Control-Allow-Origin: {cors_origin}\r\n{vary_hdr}Access-Control-Allow-Private-Network: true\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n\r\n"
                    );
                    if writer.write_all(hdr.as_bytes()).await.is_err() {
                        return;
                    }
                    let first_write_len = first_bytes.len().min(resp_len as usize);
                    if writer.write_all(&first_bytes[..first_write_len]).await.is_err() {
                        return;
                    }
                    let _ = writer.flush().await;
                    let mut offset = start + first_write_len as u64;
                    let tail_start = offset;
                    let mut tail_buf: Option<Vec<u8>> = if offset <= clamped_end {
                        Some(Vec::with_capacity((clamped_end - offset + 1) as usize))
                    } else {
                        None
                    };
                    if offset <= clamped_end {
                        if let Err(e) = stream_open_range_to_writer(
                            &proxy_client,
                            &src,
                            offset,
                            Some(clamped_end),
                            None,
                            &mut writer,
                            &mut tail_buf,
                            &mut offset,
                        )
                        .await
                        {
                            if e == "client_closed" {
                                return;
                            }
                        }
                    }
                    while offset <= clamped_end {
                        let next_end = (offset + SLICE_SIZE - 1).min(clamped_end);
                        match fetch_upstream_slice_with_retry(
                            &proxy_client,
                            &src,
                            &sources,
                            total_opt,
                            offset,
                            next_end,
                        )
                        .await
                        {
                            Ok(next_res) if !next_res.slice.is_empty() => {
                                let take_len = next_res.slice.len().min((clamped_end - offset + 1) as usize);
                                if writer.write_all(&next_res.slice[..take_len]).await.is_err() {
                                    return;
                                }
                                if let Some(ref mut v) = tail_buf {
                                    v.extend_from_slice(&next_res.slice[..take_len]);
                                }
                                offset += take_len as u64;
                            }
                            _ => break,
                        }
                    }
                    if let Some(tail) = tail_buf {
                        if let Some(full) = cache_remote_chunk(track_id, total_opt, tail_start, &tail).await {
                            upsert_stream_registry(
                                track_id,
                                CachedStreamEntry::Bytes {
                                    data: Arc::new(full),
                                    mime_type: resolved_mime,
                                    provider,
                                    created_ms: now_millis(),
                                },
                            )
                            .await;
                        }
                    }
                    let _ = writer.flush().await;
                    let _ = writer.shutdown().await;
                } else if let Some(total) = total_opt {
                    if start >= total {
                        write_http_status_response(
                            &mut writer,
                            "416 Range Not Satisfiable",
                            cors_origin,
                            &format!("Content-Range: bytes */{total}\r\nContent-Length: 0\r\n"),
                        )
                        .await;
                        return;
                    }
                    let end_incl = start
                        .saturating_add(STREAM_WINDOW_BYTES)
                        .saturating_sub(1)
                        .min(total - 1);
                    let resp_len = end_incl.saturating_sub(start) + 1;
                    let hdr = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: {resolved_mime}\r\nContent-Length: {resp_len}\r\nContent-Range: bytes {start}-{end_incl}/{total}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nCross-Origin-Resource-Policy: cross-origin\r\nAccess-Control-Allow-Origin: {cors_origin}\r\n{vary_hdr}Access-Control-Allow-Private-Network: true\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n\r\n"
                    );
                    if writer.write_all(hdr.as_bytes()).await.is_err() {
                        return;
                    }
                    let first_write_len = first_bytes.len().min(resp_len as usize);
                    if writer.write_all(&first_bytes[..first_write_len]).await.is_err() {
                        return;
                    }
                    let _ = writer.flush().await;

                    let mut offset = start + first_write_len as u64;
                    let tail_start = offset;
                    let mut tail_buf: Option<Vec<u8>> = None;
                    if offset <= end_incl {
                        let ram_hit = {
                            let reg = LOCAL_STREAM_REGISTRY
                                .get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
                            let guard = reg.read().await;
                            match guard.get(track_id) {
                                Some(CachedStreamEntry::Bytes { data, .. })
                                    if data.len() as u64 == total =>
                                {
                                    Some(data.clone())
                                }
                                _ => None,
                            }
                        };
                        if let Some(full_arc) = ram_hit {
                            let rem_slice = &full_arc[offset as usize..=end_incl as usize];
                            for chunk in rem_slice.chunks(131_072) {
                                if writer.write_all(chunk).await.is_err() {
                                    return;
                                }
                            }
                            let _ = writer.flush().await;
                            let _ = writer.shutdown().await;
                            return;
                        }
                        tail_buf = Some(Vec::with_capacity((end_incl - offset + 1) as usize));
                        if offset <= end_incl {
                            if let Err(e) = stream_open_range_to_writer(
                                &proxy_client,
                                &src,
                                offset,
                                Some(end_incl),
                                None,
                                &mut writer,
                                &mut tail_buf,
                                &mut offset,
                            )
                            .await
                            {
                                if e == "client_closed" {
                                    return;
                                }
                            }
                        }
                    }

                    while offset <= end_incl {
                        let next_end = (offset + SLICE_SIZE - 1).min(end_incl);
                        match fetch_upstream_slice_with_retry(
                            &proxy_client,
                            &src,
                            &sources,
                            Some(total),
                            offset,
                            next_end,
                        )
                        .await
                        {
                            Ok(next_res) if !next_res.slice.is_empty() => {
                                let take_len = next_res.slice.len().min((end_incl - offset + 1) as usize);
                                if writer.write_all(&next_res.slice[..take_len]).await.is_err() {
                                    return;
                                }
                                let _ = writer.flush().await;
                                if let Some(ref mut v) = tail_buf {
                                    v.extend_from_slice(&next_res.slice[..take_len]);
                                }
                                offset += take_len as u64;
                            }
                            _ => break,
                        }
                    }

                    if let Some(tail) = tail_buf {
                        if let Some(full) = cache_remote_chunk(track_id, Some(total), tail_start, &tail).await {
                            upsert_stream_registry(
                                track_id,
                                CachedStreamEntry::Bytes {
                                    data: Arc::new(full),
                                    mime_type: resolved_mime,
                                    provider,
                                    created_ms: now_millis(),
                                },
                            )
                            .await;
                        }
                    }

                    let _ = writer.flush().await;
                    let _ = writer.shutdown().await;
                } else if start > 0 {
                    // Open-ended range past byte 0 without known total: stream slices until EOF
                    let hdr = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: {resolved_mime}\r\nContent-Range: bytes {start}-*/*\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nCross-Origin-Resource-Policy: cross-origin\r\nAccess-Control-Allow-Origin: {cors_origin}\r\n{vary_hdr}Access-Control-Allow-Private-Network: true\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n\r\n"
                    );
                    if writer.write_all(hdr.as_bytes()).await.is_err() {
                        return;
                    }
                    if writer.write_all(&first_bytes).await.is_err() {
                        return;
                    }
                    let _ = writer.flush().await;
                    let mut offset = start + first_bytes.len() as u64;
                    loop {
                        pace_remote_upstream_if_needed(track_id, offset, None, SLICE_SIZE).await;
                        let next_end = offset + SLICE_SIZE - 1;
                        match fetch_upstream_slice_with_retry(
                            &proxy_client,
                            &src,
                            &sources,
                            None,
                            offset,
                            next_end,
                        )
                        .await
                        {
                            Ok(next_res) if !next_res.slice.is_empty() => {
                                if writer.write_all(&next_res.slice).await.is_err() {
                                    return;
                                }
                                let _ = writer.flush().await;
                                let _ = cache_remote_chunk(track_id, None, offset, &next_res.slice).await;
                                offset += next_res.slice.len() as u64;
                            }
                            _ => break,
                        }
                    }
                    let _ = writer.shutdown().await;
                } else {
                    // Range bytes=0- without known upstream Content-Length: stream 200 OK slices from byte 0
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {resolved_mime}\r\nAccept-Ranges: none\r\nCache-Control: no-store\r\nCross-Origin-Resource-Policy: cross-origin\r\nAccess-Control-Allow-Origin: {cors_origin}\r\n{vary_hdr}Access-Control-Allow-Private-Network: true\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n\r\n"
                    );
                    if writer.write_all(hdr.as_bytes()).await.is_err() {
                        return;
                    }
                    if writer.write_all(&first_bytes).await.is_err() {
                        return;
                    }
                    let _ = writer.flush().await;
                    let mut ram_buf: Option<Vec<u8>> = if first_bytes.len() <= MAX_AUDIO_BYTES {
                        Some(first_bytes.clone())
                    } else {
                        None
                    };
                    let mut clean_eof = false;
                    let mut offset = first_bytes.len() as u64;
                    match stream_open_range_to_writer(
                        &proxy_client,
                        &src,
                        offset,
                        None,
                        Some(track_id),
                        &mut writer,
                        &mut ram_buf,
                        &mut offset,
                    )
                    .await
                    {
                        Ok(true) => clean_eof = true,
                        Err(e) if e == "client_closed" => return,
                        _ => {}
                    }
                    if !clean_eof {
                        loop {
                            pace_remote_upstream_if_needed(track_id, offset, None, SLICE_SIZE).await;
                            let next_end = offset + SLICE_SIZE - 1;
                            match fetch_upstream_slice_with_retry(
                                &proxy_client,
                                &src,
                                &sources,
                                None,
                                offset,
                                next_end,
                            )
                            .await
                            {
                                Ok(next_res) if !next_res.slice.is_empty() => {
                                    if writer.write_all(&next_res.slice).await.is_err() {
                                        return;
                                    }
                                    let _ = writer.flush().await;
                                    if let Some(ref mut v) = ram_buf {
                                        if v.len().saturating_add(next_res.slice.len()) <= MAX_AUDIO_BYTES {
                                            v.extend_from_slice(&next_res.slice);
                                        } else {
                                            ram_buf = None;
                                        }
                                    }
                                    offset += next_res.slice.len() as u64;
                                }
                                Ok(_) => {
                                    clean_eof = true;
                                    break;
                                }
                                Err(err_msg) if err_msg.contains("416") || err_msg.contains("EOF") => {
                                    clean_eof = true;
                                    break;
                                }
                                Err(_) => break,
                            }
                        }
                    }
                    if clean_eof {
                        if let Some(full_bytes) = ram_buf {
                            if is_complete_audio_container(&full_bytes) {
                                upsert_stream_registry(
                                    track_id,
                                    CachedStreamEntry::Bytes {
                                        data: Arc::new(full_bytes),
                                        mime_type: resolved_mime,
                                        provider,
                                        created_ms: now_millis(),
                                    },
                                )
                                .await;
                            }
                        }
                    }
                    let _ = writer.shutdown().await;
                }
            } else {
                let total = total_opt.unwrap_or(first_bytes.len() as u64);
                let use_partial = total > STREAM_WINDOW_BYTES;
                let window_end = if use_partial {
                    STREAM_WINDOW_BYTES.saturating_sub(1).min(total.saturating_sub(1))
                } else {
                    total.saturating_sub(1)
                };
                let resp_len = if total == 0 { 0 } else { window_end + 1 };
                let hdr = if use_partial {
                    format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: {resolved_mime}\r\nContent-Length: {resp_len}\r\nContent-Range: bytes 0-{window_end}/{total}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nCross-Origin-Resource-Policy: cross-origin\r\nAccess-Control-Allow-Origin: {cors_origin}\r\n{vary_hdr}Access-Control-Allow-Private-Network: true\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n\r\n"
                    )
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {resolved_mime}\r\nContent-Length: {total}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nCross-Origin-Resource-Policy: cross-origin\r\nAccess-Control-Allow-Origin: {cors_origin}\r\n{vary_hdr}Access-Control-Allow-Private-Network: true\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n\r\n"
                    )
                };
                if writer.write_all(hdr.as_bytes()).await.is_err() {
                    return;
                }
                let first_write_len = first_bytes.len().min(resp_len as usize);
                if writer.write_all(&first_bytes[..first_write_len]).await.is_err() {
                    return;
                }
                let _ = writer.flush().await;
                let mut offset = first_write_len as u64;
                let tail_start = offset;
                let mut ram_buf: Option<Vec<u8>> = if total <= MAX_AUDIO_BYTES as u64 && offset <= window_end {
                    Some(Vec::new())
                } else {
                    None
                };
                if total > 0 && offset <= window_end {
                    if let Err(e) = stream_open_range_to_writer(
                        &proxy_client,
                        &src,
                        offset,
                        Some(window_end),
                        None,
                        &mut writer,
                        &mut ram_buf,
                        &mut offset,
                    )
                    .await
                    {
                        if e == "client_closed" {
                            return;
                        }
                    }
                }
                while total > 0 && offset <= window_end {
                    let next_end = (offset + SLICE_SIZE - 1).min(window_end);
                    match fetch_upstream_slice_with_retry(
                        &proxy_client,
                        &src,
                        &sources,
                        Some(total),
                        offset,
                        next_end,
                    )
                    .await
                    {
                        Ok(next_res) if !next_res.slice.is_empty() => {
                            let take_len = next_res.slice.len().min((window_end - offset + 1) as usize);
                            if writer.write_all(&next_res.slice[..take_len]).await.is_err() {
                                return;
                            }
                            let _ = writer.flush().await;
                            if let Some(ref mut v) = ram_buf {
                                v.extend_from_slice(&next_res.slice[..take_len]);
                            }
                            offset += take_len as u64;
                        }
                        _ => break,
                    }
                }
                if let Some(tail) = ram_buf {
                    if let Some(full_bytes) = cache_remote_chunk(track_id, Some(total), tail_start, &tail).await {
                        upsert_stream_registry(
                            track_id,
                            CachedStreamEntry::Bytes {
                                data: Arc::new(full_bytes),
                                mime_type: resolved_mime,
                                provider,
                                created_ms: now_millis(),
                            },
                        )
                        .await;
                    }
                }
                let _ = writer.flush().await;
                let _ = writer.shutdown().await;
            }
        }
    }
}

pub async fn ensure_local_stream_server() -> Result<(u16, String), String> {
    let cell = LOCAL_STREAM_SERVER.get_or_init(tokio::sync::OnceCell::new);
    cell.get_or_try_init(|| async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed starting local audio stream server: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed reading local stream server address: {e}"))?
            .port();

        let mut token_bytes = [0u8; 16];
        OsRng.fill_bytes(&mut token_bytes);
        let token: String = token_bytes.iter().map(|b| format!("{b:02x}")).collect();
        let token_for_loop = token.clone();

        tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((stream, _)) => {
                        let tok = token_for_loop.clone();
                        tokio::spawn(async move {
                            handle_local_stream_connection(stream, tok).await;
                        });
                    }
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        });

        Ok::<(u16, String), String>((port, token))
    })
    .await
    .map(|(p, t)| (*p, t.clone()))
}

#[tauri::command]
pub async fn vault_open_offline_stream(
    track_id: String,
) -> Result<Option<NativeStreamInfoResult>, String> {
    let id = validate_id(&track_id)?;

    // 1. Check in-memory bytes cache first (0ms)
    let existing_bytes = {
        let reg = LOCAL_STREAM_REGISTRY.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
        let guard = reg.read().await;
        match guard.get(id) {
            Some(CachedStreamEntry::Bytes { data, mime_type, provider, created_ms })
                if !data.is_empty() && now_millis().saturating_sub(*created_ms) < 60 * 60 * 1000 =>
            {
                Some((mime_type.clone(), provider.clone()))
            }
            _ => None,
        }
    };
    if let Some((mime_type, provider)) = existing_bytes {
        let (port, token) = ensure_local_stream_server().await?;
        let local_url = format!("http://127.0.0.1:{port}/api/newpipe/stream-audio/{id}?token={token}");
        return Ok(Some(NativeStreamInfoResult {
            playback_mode: "direct".to_string(),
            stream_url: Some(local_url),
            mime_type,
            duration_seconds: 0,
            provider,
        }));
    }

    // 2. Check encrypted offline vault files (canonical, legacy, or raw unconsolidated) without base64 IPC overhead
    let id_owned = id.to_string();
    if let Ok(Some((plaintext, mime))) =
        tokio::task::spawn_blocking(move || load_offline_vault_audio(&id_owned)).await
    {
        let (port, token) = ensure_local_stream_server().await?;
        let local_url = format!(
            "http://127.0.0.1:{port}/api/newpipe/stream-audio/{id}?token={token}"
        );
        upsert_stream_registry_with_quality(
            id,
            CachedStreamEntry::Bytes {
                data: Arc::new(plaintext),
                mime_type: mime.clone(),
                provider: "offline_vault".to_string(),
                created_ms: now_millis(),
            },
            Some("offline_vault"),
        )
        .await;
        return Ok(Some(NativeStreamInfoResult {
            playback_mode: "direct".to_string(),
            stream_url: Some(local_url),
            mime_type: mime,
            duration_seconds: 0,
            provider: "offline_vault".to_string(),
        }));
    }

    Ok(None)
}

#[tauri::command]
pub async fn vault_prewarm_stream(
    track_id: String,
    preset: Option<String>,
    audio_quality: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    is_audio: Option<bool>,
) -> Result<(), String> {
    let id = validate_id(&track_id)?;

    if let Ok(audio_dir) = cache_sub_dir("audio") {
        if audio_dir.join(format!("track_{id}.enc")).is_file() {
            return Ok(());
        }
    }

    let requested_q = audio_quality
        .as_deref()
        .unwrap_or("balanced")
        .to_string();
    let cached_q = get_cached_stream_quality(id).await;
    let quality_matches = cached_q
        .as_deref()
        .map(|cq| cq == "offline_vault" || cq == requested_q.as_str())
        .unwrap_or(false);
    let is_fresh = if quality_matches {
        let reg = LOCAL_STREAM_REGISTRY.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
        let guard = reg.read().await;
        match guard.get(id) {
            Some(CachedStreamEntry::Bytes { created_ms, .. }) => {
                now_millis().saturating_sub(*created_ms) < 50 * 60 * 1000
            }
            Some(CachedStreamEntry::Remote { sources, created_ms, .. }) => {
                !sources.is_empty() && now_millis().saturating_sub(*created_ms) < 15 * 60 * 1000
            }
            None => false,
        }
    } else {
        false
    };
    if is_fresh {
        return Ok(());
    }

    let (tx, rx) = tokio::sync::watch::channel(None);
    {
        let inflight = PREWARM_IN_FLIGHT.get_or_init(|| tokio::sync::Mutex::new(HashSet::new()));
        let mut guard = inflight.lock().await;
        if !guard.insert(id.to_string()) {
            return Ok(());
        }
    }
    {
        let resolvers = IN_FLIGHT_STREAM_RESOLVES.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
        let mut guard = resolvers.write().await;
        guard.insert(id.to_string(), rx);
    }

    let id_owned = id.to_string();
    tokio::spawn(async move {
        let res = resolve_stream_info_internal(
            id_owned.clone(),
            preset,
            audio_quality,
            None,
            Some(false),
            false,
            None,
            title,
            artist,
            is_audio,
        )
        .await;
        let _ = tx.send(Some(res));
        {
            let resolvers = IN_FLIGHT_STREAM_RESOLVES.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
            let mut guard = resolvers.write().await;
            guard.remove(&id_owned);
        }
        let inflight = PREWARM_IN_FLIGHT.get_or_init(|| tokio::sync::Mutex::new(HashSet::new()));
        let mut guard = inflight.lock().await;
        guard.remove(&id_owned);
    });

    Ok(())
}

#[tauri::command]
pub async fn vault_resolve_stream_info(
    track_id: String,
    preset: Option<String>,
    audio_quality: Option<String>,
    custom_proxy_url: Option<String>,
    force_fallback: Option<bool>,
    title: Option<String>,
    artist: Option<String>,
    is_audio: Option<bool>,
) -> Result<NativeStreamInfoResult, String> {
    let seq = ACTIVE_RESOLVE_SEQ
        .fetch_add(1, Ordering::SeqCst)
        .wrapping_add(1);
    let id_clean = validate_id(&track_id)?;

    // Join an already-running hover/pointerdown prewarm instead of launching duplicate requests
    if !force_fallback.unwrap_or(false) {
        let existing_rx = {
            let resolvers = IN_FLIGHT_STREAM_RESOLVES.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
            let guard = resolvers.read().await;
            guard.get(id_clean).cloned()
        };
        if let Some(mut rx) = existing_rx {
            let wait_deadline = tokio::time::Instant::now() + Duration::from_millis(6500);
            loop {
                if is_resolve_superseded(Some(seq)) {
                    return Err("Stream request superseded by newer track".into());
                }
                if let Some(res) = rx.borrow().clone() {
                    match res {
                        Ok(ok_res) => return Ok(ok_res),
                        Err(_) => break,
                    }
                }
                let now = tokio::time::Instant::now();
                if now >= wait_deadline {
                    break;
                }
                let step = (now + Duration::from_millis(80)).min(wait_deadline);
                match tokio::time::timeout_at(step, rx.changed()).await {
                    Ok(Ok(())) | Err(_) => continue,
                    Ok(Err(_)) => break,
                }
            }
        }
    }

    resolve_stream_info_internal(
        track_id,
        preset,
        audio_quality,
        custom_proxy_url,
        force_fallback,
        true,
        Some(seq),
        title,
        artist,
        is_audio,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn resolve_stream_info_internal(
    track_id: String,
    preset: Option<String>,
    audio_quality: Option<String>,
    _custom_proxy_url: Option<String>,
    force_fallback: Option<bool>,
    allow_download_rescue: bool,
    active_seq: Option<u64>,
    title: Option<String>,
    artist: Option<String>,
    is_audio: Option<bool>,
) -> Result<NativeStreamInfoResult, String> {
    let id = validate_id(&track_id)?;
    if is_resolve_superseded(active_seq) {
        return Err("Stream request superseded by newer track".into());
    }
    let force_fb = force_fallback.unwrap_or(false);
    let (port, token) = ensure_local_stream_server().await?;
    let local_url = format!("http://127.0.0.1:{port}/api/newpipe/stream-audio/{id}?token={token}");

    // 1. Check encrypted offline cache first (instant, zero network, VPN-proof)
    let id_owned = id.to_string();
    if let Ok(Some((plaintext, mime))) =
        tokio::task::spawn_blocking(move || load_offline_vault_audio(&id_owned)).await
    {
        upsert_stream_registry_with_quality(
            id,
            CachedStreamEntry::Bytes {
                data: Arc::new(plaintext),
                mime_type: mime.clone(),
                provider: "offline_vault".to_string(),
                created_ms: now_millis(),
            },
            Some("offline_vault"),
        )
        .await;
        return Ok(NativeStreamInfoResult {
            playback_mode: "direct".to_string(),
            stream_url: Some(local_url),
            mime_type: mime,
            duration_seconds: 0,
            provider: "offline_vault".to_string(),
        });
    }

    let preset_val = preset.unwrap_or_else(|| "auto".to_string());
    let quality_val = audio_quality.unwrap_or_else(|| "balanced".to_string());

    // 2. Reuse fresh cached stream entry only if it matches the requested quality (or is offline_vault)
    if !force_fb {
        let cached_q = get_cached_stream_quality(id).await;
        let q_ok = cached_q
            .as_deref()
            .map(|cq| cq == "offline_vault" || cq == quality_val.as_str())
            .unwrap_or(false);
        if q_ok {
            let reg = LOCAL_STREAM_REGISTRY.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
            let cached_opt = {
                let guard = reg.read().await;
                guard.get(id).cloned()
            };
            if let Some(cached) = cached_opt {
                let now = now_millis();
                match cached {
                    CachedStreamEntry::Bytes { mime_type, provider, created_ms, .. }
                        if now.saturating_sub(created_ms) < 60 * 60 * 1000 =>
                    {
                        return Ok(NativeStreamInfoResult {
                            playback_mode: "direct".to_string(),
                            stream_url: Some(local_url),
                            mime_type,
                            duration_seconds: 0,
                            provider,
                        });
                    }
                    CachedStreamEntry::Remote { sources, duration_seconds, provider, created_ms }
                        if !sources.is_empty() && now.saturating_sub(created_ms) < 20 * 60 * 1000 =>
                    {
                        return Ok(NativeStreamInfoResult {
                            playback_mode: "direct".to_string(),
                            stream_url: Some(local_url),
                            mime_type: sources[0].mime_type.clone(),
                            duration_seconds,
                            provider,
                        });
                    }
                    _ => {}
                }
            }
        }
    }
    let probe_client = get_cached_standard_client(8).await?;
    let api_client = get_cached_standard_client(8).await?;
    let mirror_client = get_cached_standard_client(4).await?;

    let source_id = resolve_official_audio_id_cached(
        &api_client,
        id,
        title.as_deref(),
        artist.as_deref(),
        is_audio,
    )
    .await;
    if is_resolve_superseded(active_seq) {
        return Err("Stream request superseded by newer track".into());
    }
    let sid_owned = source_id;

    if !force_fb && sid_owned != id {
        let cached_q = get_cached_stream_quality(sid_owned.as_str()).await;
        let q_ok = cached_q
            .as_deref()
            .map(|cq| cq == "offline_vault" || cq == quality_val.as_str())
            .unwrap_or(false);
        if q_ok {
            let reg = LOCAL_STREAM_REGISTRY.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
            let cached_opt = {
                let guard = reg.read().await;
                guard.get(sid_owned.as_str()).cloned()
            };
            if let Some(cached) = cached_opt {
                let now = now_millis();
                match &cached {
                    CachedStreamEntry::Bytes { mime_type, provider, created_ms, .. }
                        if now.saturating_sub(*created_ms) < 60 * 60 * 1000 =>
                    {
                        let mime = mime_type.clone();
                        let prov = provider.clone();
                        upsert_stream_registry_with_quality(id, cached, cached_q.as_deref()).await;
                        return Ok(NativeStreamInfoResult {
                            playback_mode: "direct".to_string(),
                            stream_url: Some(local_url),
                            mime_type: mime,
                            duration_seconds: 0,
                            provider: prov,
                        });
                    }
                    CachedStreamEntry::Remote { sources, duration_seconds, provider, created_ms }
                        if !sources.is_empty() && now.saturating_sub(*created_ms) < 20 * 60 * 1000 =>
                    {
                        let mime = sources[0].mime_type.clone();
                        let dur = *duration_seconds;
                        let prov = provider.clone();
                        upsert_stream_registry_with_quality(id, cached, cached_q.as_deref()).await;
                        return Ok(NativeStreamInfoResult {
                            playback_mode: "direct".to_string(),
                            stream_url: Some(local_url),
                            mime_type: mime,
                            duration_seconds: dur,
                            provider: prov,
                        });
                    }
                    _ => {}
                }
            }
        }
    }

    let api_key = fetch_innertube_api_key(&api_client, sid_owned.as_str()).await;
    let profiles = ordered_innertube_profiles().await;
    let in_it_cooldown = is_innertube_bot_cooldown_active();
    let (it_profiles, wave1_len): (Vec<InnertubeClientProfile>, usize) = if !in_it_cooldown && !api_key.is_empty() {
        let mut selected: Vec<InnertubeClientProfile> = profiles.into_iter().take(4).collect();
        let target_w1 = if force_fb { 2 } else { 1 };
        let mut wave1: Vec<InnertubeClientProfile> = Vec::with_capacity(target_w1);
        let mut wave2: Vec<InnertubeClientProfile> = Vec::with_capacity(selected.len());
        let mut seen_clients: HashSet<&'static str> = HashSet::with_capacity(target_w1);
        for p in selected.drain(..) {
            if wave1.len() < target_w1 && seen_clients.insert(p.client_name) {
                wave1.push(p);
            } else {
                wave2.push(p);
            }
        }
        let w1_len = wave1.len();
        wave1.extend(wave2);
        (wave1, w1_len)
    } else {
        (Vec::new(), 0)
    };
    let explicit_piped = preset_val == "piped_kavin" || preset_val == "piped_adminforge";
    let piped_limit = if explicit_piped || force_fb { 2 } else { 1 };
    let piped_nodes: Vec<&'static str> = piped_nodes_for_preset(&preset_val)
        .into_iter()
        .take(piped_limit)
        .collect();
    let inv_nodes: &[&'static str] = if allow_download_rescue && force_fb {
        &["https://inv.nadeko.net"]
    } else {
        &[]
    };

    // 4. Staged race: run top primary Innertube profile first (1 task); only spawn fallback wave/mirrors/yt-dlp if primary misses or fails
    let mut errs: Vec<String> = Vec::new();
    let mut it_bot_errs: usize = 0;
    let mut winner: Option<(CachedStreamEntry, String, String)> = None;
    let mut superseded = false;
    let mut it_count: usize = 0;

    let mut remaining_it = it_profiles;
    if !force_fb && !in_it_cooldown && wave1_len > 0 && remaining_it.len() >= wave1_len {
        let wave1_profiles: Vec<InnertubeClientProfile> = remaining_it.drain(..wave1_len).collect();
        it_count += wave1_profiles.len();
        let (w1_tx, mut w1_rx) = tokio::sync::mpsc::channel::<
            Result<(CachedStreamEntry, String, String), (bool, String)>,
        >(wave1_profiles.len().max(1));
        let mut w1_handles: Vec<tokio::task::JoinHandle<()>> = Vec::with_capacity(wave1_profiles.len());
        for profile in wave1_profiles {
            let ac = api_client.clone();
            let pc = probe_client.clone();
            let key = api_key.clone();
            let tid = sid_owned.clone();
            let q = quality_val.clone();
            let tx_c = w1_tx.clone();
            w1_handles.push(tokio::spawn(async move {
                match fetch_innertube_player_candidates(&ac, &profile, &key, &tid, &q).await {
                    Ok(cands) => {
                        let group: Vec<LocalStreamSource> = cands
                            .into_iter()
                            .take(2)
                            .map(|c| {
                                let attach = validate_external_url(&c.url, false)
                                    .map(|u| should_attach_web_origin(&u, None))
                                    .unwrap_or(false);
                                LocalStreamSource {
                                    url: c.url,
                                    mime_type: c.mime_type,
                                    user_agent: Some(profile.user_agent.to_string()),
                                    attach_web_origin: attach,
                                    content_length: c.content_length,
                                    allow_local: false,
                                    prefetched_prefix: None,
                                }
                            })
                            .collect();
                        if let Some(ordered) = probe_first_valid_group(&pc, group).await {
                            let mime = ordered[0].mime_type.clone();
                            let provider = format!("innertube_{}", profile.id);
                            let entry = CachedStreamEntry::Remote {
                                sources: ordered,
                                duration_seconds: 0,
                                provider: provider.clone(),
                                created_ms: now_millis(),
                            };
                            let _ = tx_c.send(Ok((entry, mime, provider))).await;
                            return;
                        }
                        let _ = tx_c
                            .send(Err((false, format!("{}: probe failed", profile.id))))
                            .await;
                    }
                    Err(e) => {
                        let is_bot = is_bot_check_error(&e);
                        let _ = tx_c.send(Err((is_bot, e))).await;
                    }
                }
            }));
        }
        drop(w1_tx);

        let w1_deadline = tokio::time::Instant::now() + Duration::from_millis(1600);
        loop {
            if is_resolve_superseded(active_seq) {
                superseded = true;
                break;
            }
            let now = tokio::time::Instant::now();
            if now >= w1_deadline {
                break;
            }
            let step = (now + Duration::from_millis(150)).min(w1_deadline);
            match tokio::time::timeout_at(step, w1_rx.recv()).await {
                Ok(Some(Ok((entry, mime, provider)))) => {
                    winner = Some((entry, mime, provider));
                    break;
                }
                Ok(Some(Err((is_it_bot, msg)))) => {
                    if is_it_bot {
                        it_bot_errs += 1;
                    }
                    errs.push(msg);
                }
                Ok(None) => break,
                Err(_) => {}
            }
        }
        for h in w1_handles {
            h.abort();
        }
    }

    let yt_setup_client = if allow_download_rescue && winner.is_none() && !superseded {
        Some(build_binary_download_client()?)
    } else {
        None
    };
    let yt_ready = allow_download_rescue && winner.is_none() && !superseded && has_local_ytdlp_binary();

    if winner.is_none() && !superseded {
        let wave2_profiles: Vec<InnertubeClientProfile> = remaining_it.into_iter().take(2).collect();
        it_count += wave2_profiles.len();
        let total_tasks = wave2_profiles.len() + piped_nodes.len() + inv_nodes.len() + usize::from(yt_ready);
        let (race_tx, mut race_rx) = tokio::sync::mpsc::channel::<
            Result<(CachedStreamEntry, String, String), (bool, String)>,
        >(total_tasks.max(2));
        let mut race_handles: Vec<tokio::task::JoinHandle<()>> = Vec::with_capacity(total_tasks);
        let mirror_stagger_ms: u64 = if force_fb || in_it_cooldown || wave2_profiles.is_empty() {
            0
        } else {
            650
        };

        for profile in wave2_profiles {
            let ac = api_client.clone();
            let pc = probe_client.clone();
            let key = api_key.clone();
            let tid = sid_owned.clone();
            let q = quality_val.clone();
            let tx_c = race_tx.clone();
            race_handles.push(tokio::spawn(async move {
                match fetch_innertube_player_candidates(&ac, &profile, &key, &tid, &q).await {
                    Ok(cands) => {
                        let group: Vec<LocalStreamSource> = cands
                            .into_iter()
                            .take(2)
                            .map(|c| {
                                let attach = validate_external_url(&c.url, false)
                                    .map(|u| should_attach_web_origin(&u, None))
                                    .unwrap_or(false);
                                LocalStreamSource {
                                    url: c.url,
                                    mime_type: c.mime_type,
                                    user_agent: Some(profile.user_agent.to_string()),
                                    attach_web_origin: attach,
                                    content_length: c.content_length,
                                    allow_local: false,
                                    prefetched_prefix: None,
                                }
                            })
                            .collect();
                        if let Some(ordered) = probe_first_valid_group(&pc, group).await {
                            let mime = ordered[0].mime_type.clone();
                            let provider = format!("innertube_{}", profile.id);
                            let entry = CachedStreamEntry::Remote {
                                sources: ordered,
                                duration_seconds: 0,
                                provider: provider.clone(),
                                created_ms: now_millis(),
                            };
                            let _ = tx_c.send(Ok((entry, mime, provider))).await;
                            return;
                        }
                        let _ = tx_c
                            .send(Err((false, format!("{}: probe failed", profile.id))))
                            .await;
                    }
                    Err(e) => {
                        let is_bot = is_bot_check_error(&e);
                        let _ = tx_c.send(Err((is_bot, e))).await;
                    }
                }
            }));
        }

        for node in piped_nodes.iter().copied() {
            let mc = mirror_client.clone();
            let pc = probe_client.clone();
            let tid = sid_owned.clone();
            let q = quality_val.clone();
            let tx_c = race_tx.clone();
            race_handles.push(tokio::spawn(async move {
                if mirror_stagger_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(mirror_stagger_ms)).await;
                }
                if let Ok(Some((_, cands))) = tokio::time::timeout(
                    Duration::from_millis(2200),
                    probe_piped_node(&mc, node, &tid, &q),
                )
                .await
                {
                    let group: Vec<LocalStreamSource> = cands
                        .into_iter()
                        .take(2)
                        .map(|(u, m)| LocalStreamSource {
                            url: u,
                            mime_type: m,
                            user_agent: None,
                            attach_web_origin: false,
                            content_length: None,
                            allow_local: false,
                            prefetched_prefix: None,
                        })
                        .collect();
                    if let Some(ordered) = probe_first_valid_group(&pc, group).await {
                        let mime = ordered[0].mime_type.clone();
                        let provider = node.to_string();
                        let entry = CachedStreamEntry::Remote {
                            sources: ordered,
                            duration_seconds: 0,
                            provider: provider.clone(),
                            created_ms: now_millis(),
                        };
                        let _ = tx_c.send(Ok((entry, mime, provider))).await;
                    }
                }
            }));
        }

        for &inv_node in inv_nodes {
            let mc = mirror_client.clone();
            let pc = probe_client.clone();
            let tid = sid_owned.clone();
            let q = quality_val.clone();
            let tx_c = race_tx.clone();
            race_handles.push(tokio::spawn(async move {
                if mirror_stagger_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(mirror_stagger_ms)).await;
                }
                let candidates = match tokio::time::timeout(
                    Duration::from_millis(2200),
                    probe_invidious_node(&mc, inv_node, &tid, &q),
                )
                .await
                {
                    Ok(Some((_, list))) => list,
                    _ => {
                        let inv_itag = if q == "saver" { "139" } else { "140" };
                        vec![(
                            format!("{inv_node}/latest_version?id={tid}&itag={inv_itag}&local=true"),
                            "audio/mp4".to_string(),
                        )]
                    }
                };
                let group: Vec<LocalStreamSource> = candidates
                    .into_iter()
                    .take(2)
                    .map(|(u, m)| LocalStreamSource {
                        url: u,
                        mime_type: m,
                        user_agent: None,
                        attach_web_origin: false,
                        content_length: None,
                        allow_local: false,
                        prefetched_prefix: None,
                    })
                    .collect();
                if let Some(ordered) = probe_first_valid_group(&pc, group).await {
                    let mime = ordered[0].mime_type.clone();
                    let provider = inv_node.to_string();
                    let entry = CachedStreamEntry::Remote {
                        sources: ordered,
                        duration_seconds: 0,
                        provider: provider.clone(),
                        created_ms: now_millis(),
                    };
                    let _ = tx_c.send(Ok((entry, mime, provider))).await;
                }
            }));
        }

        let yt_delay_ms = if force_fb || in_it_cooldown { 0 } else { 3500 };
        let yt_handle = if yt_ready {
            if let Some(ref setup_client_ref) = yt_setup_client {
                let setup_c = setup_client_ref.clone();
                let pc = probe_client.clone();
                let tid = sid_owned.clone();
                let q = quality_val.clone();
                let tx_c = race_tx.clone();
                Some(tokio::spawn(async move {
                    if yt_delay_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(yt_delay_ms)).await;
                    }
                    match try_ytdlp_stream_urls(&setup_c, &pc, &tid, &q, 0).await {
                        Ok(sources) => {
                            let mime = sources[0].mime_type.clone();
                            let entry = CachedStreamEntry::Remote {
                                sources,
                                duration_seconds: 0,
                                provider: "yt-dlp_url".to_string(),
                                created_ms: now_millis(),
                            };
                            let _ = tx_c.send(Ok((entry, mime, "yt-dlp_url".to_string()))).await;
                        }
                        Err(e) => {
                            let _ = tx_c.send(Err((false, e))).await;
                        }
                    }
                }))
            } else {
                None
            }
        } else {
            None
        };

        drop(race_tx);

        let mut fast_aborted = false;
        let race_start = tokio::time::Instant::now();
        let fast_deadline = race_start + Duration::from_secs(if allow_download_rescue { 5 } else { 3 });
        let yt_total_deadline = race_start
            + Duration::from_secs(if yt_ready {
                13
            } else if allow_download_rescue {
                5
            } else {
                3
            });

        loop {
            if is_resolve_superseded(active_seq) {
                superseded = true;
                break;
            }
            let now = tokio::time::Instant::now();
            if !fast_aborted && now >= fast_deadline {
                fast_aborted = true;
                for h in race_handles.drain(..) {
                    h.abort();
                }
            }
            if now >= yt_total_deadline {
                break;
            }
            let next_tick = (now + Duration::from_millis(200)).min(yt_total_deadline);
            let step_deadline = if !fast_aborted {
                next_tick.min(fast_deadline)
            } else {
                next_tick
            };
            match tokio::time::timeout_at(step_deadline, race_rx.recv()).await {
                Ok(Some(Ok((entry, mime, provider)))) => {
                    winner = Some((entry, mime, provider));
                    break;
                }
                Ok(Some(Err((is_it_bot, msg)))) => {
                    if is_it_bot {
                        it_bot_errs += 1;
                    }
                    errs.push(msg);
                }
                Ok(None) => break,
                Err(_) => {}
            }
        }

        for h in race_handles {
            h.abort();
        }
        if let Some(yh) = yt_handle {
            yh.abort();
        }
    }

    if superseded || is_resolve_superseded(active_seq) {
        return Err("Stream request superseded by newer track".into());
    }

    if it_count > 0 && it_bot_errs == it_count && winner.as_ref().map_or(true, |(_, _, p)| !p.starts_with("innertube_")) {
        note_innertube_bot_block();
    }

    let sid = sid_owned.as_str();

    if let Some((entry, mime, provider)) = winner {
        if let Some(pid) = provider.strip_prefix("innertube_") {
            if let Some(found) = INNERTUBE_PROFILES.iter().find(|p| p.id == pid) {
                set_last_working_innertube(found.id).await;
            }
        }
        upsert_stream_registry_with_quality(id, entry.clone(), Some(&quality_val)).await;
        if sid != id {
            upsert_stream_registry_with_quality(sid, entry, Some(&quality_val)).await;
        }
        return Ok(NativeStreamInfoResult {
            playback_mode: "direct".to_string(),
            stream_url: Some(local_url),
            mime_type: mime,
            duration_seconds: 0,
            provider,
        });
    }

    if !allow_download_rescue || is_resolve_superseded(active_seq) {
        return Err(if errs.is_empty() {
            "Fast audio stream extractors unavailable".to_string()
        } else {
            errs.into_iter().take(4).collect::<Vec<_>>().join(" | ")
        });
    }

    // 5. Try fast yt-dlp URL extraction first if binary wasn't ready yet during the race; full download rescue only on forced fallback
    if let Some(ref setup_client_ref) = yt_setup_client {
        if !yt_ready {
            match try_ytdlp_stream_urls(setup_client_ref, &probe_client, sid, &quality_val, 12).await {
                Ok(sources) => {
                    let mime = sources[0].mime_type.clone();
                    let entry = CachedStreamEntry::Remote {
                        sources,
                        duration_seconds: 0,
                        provider: "yt-dlp_url".to_string(),
                        created_ms: now_millis(),
                    };
                    upsert_stream_registry_with_quality(id, entry.clone(), Some(&quality_val)).await;
                    if sid != id {
                        upsert_stream_registry_with_quality(sid, entry, Some(&quality_val)).await;
                    }
                    return Ok(NativeStreamInfoResult {
                        playback_mode: "direct".to_string(),
                        stream_url: Some(local_url),
                        mime_type: mime,
                        duration_seconds: 0,
                        provider: "yt-dlp_url".to_string(),
                    });
                }
                Err(e) => errs.push(e),
            }
        }
        if force_fb {
            if is_resolve_superseded(active_seq) {
                return Err("Stream request superseded by newer track".into());
            }
            match try_ytdlp_download(setup_client_ref, sid, &quality_val).await {
                Ok((bytes, mime, provider)) => {
                    let cleanup_id = sid.to_string();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(150)).await;
                        cleanup_track_tmp_dirs(&cleanup_id);
                    });
                    let entry = CachedStreamEntry::Bytes {
                        data: Arc::new(bytes),
                        mime_type: mime.clone(),
                        provider: provider.clone(),
                        created_ms: now_millis(),
                    };
                    upsert_stream_registry_with_quality(id, entry, Some(&quality_val)).await;
                    return Ok(NativeStreamInfoResult {
                        playback_mode: "direct".to_string(),
                        stream_url: Some(local_url),
                        mime_type: mime,
                        duration_seconds: 0,
                        provider,
                    });
                }
                Err(e) => errs.push(e),
            }
        }
    }

    Err(if errs.is_empty() {
        "Unable to resolve direct audio stream".to_string()
    } else {
        errs.into_iter().take(4).collect::<Vec<_>>().join(" | ")
    })
}

#[tauri::command]
pub async fn vault_fetch_stream_blob(
    track_id: String,
    preset: Option<String>,
    audio_quality: Option<String>,
    _custom_proxy_url: Option<String>,
    force_fallback: Option<bool>,
    title: Option<String>,
    artist: Option<String>,
    is_audio: Option<bool>,
) -> Result<ReadAudioResult, String> {
    let id = validate_id(&track_id)?;
    let force_fb = force_fallback.unwrap_or(false);

    // 1. Check encrypted offline cache first
    if let Ok(audio_dir) = cache_sub_dir("audio") {
        let enc_path = audio_dir.join(format!("track_{id}.enc"));
        if enc_path.is_file() {
            if let Ok(blob) = fs::read(&enc_path) {
                if let Ok(master_key) = load_or_create_master_key() {
                    if let Ok(plaintext) = decrypt_bytes(&master_key, id.as_bytes(), &blob) {
                        if is_valid_audio_payload(&plaintext) {
                            let mime_type = sniff_audio_mime(&plaintext, None);
                            return Ok(ReadAudioResult {
                                base64: B64.encode(plaintext),
                                mime_type,
                            });
                        }
                    }
                }
            }
        }
    }

    // 2. Fast-path reuse any verified in-memory bytes or freshly resolved Remote sources already in registry
    let mut errors: Vec<String> = Vec::new();
    let existing_entry = {
        let reg = LOCAL_STREAM_REGISTRY.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
        let guard = reg.read().await;
        guard.get(id).cloned()
    };

    if let Some(entry) = existing_entry {
        match entry {
            CachedStreamEntry::Bytes { data, mime_type, created_ms, .. }
                if now_millis().saturating_sub(created_ms) < 60 * 60 * 1000
                    && is_valid_audio_payload(&data) =>
            {
                return Ok(ReadAudioResult {
                    base64: B64.encode(&*data),
                    mime_type,
                });
            }
            CachedStreamEntry::Remote { sources, provider, created_ms, .. }
                if !force_fb && now_millis().saturating_sub(created_ms) < 2 * 60 * 1000 =>
            {
                let dl_client = get_cached_standard_client(45).await?;
                for src in &sources {
                    match download_audio_url_full(
                        &dl_client,
                        &src.url,
                        src.allow_local,
                        Some(&src.mime_type),
                        src.user_agent.as_deref(),
                        src.content_length,
                        Some(src.attach_web_origin),
                        true,
                    )
                    .await
                    {
                        Ok((bytes, mime)) => {
                            upsert_stream_registry(
                                id,
                                CachedStreamEntry::Bytes {
                                    data: Arc::new(bytes.clone()),
                                    mime_type: mime.clone(),
                                    provider,
                                    created_ms: now_millis(),
                                },
                            )
                            .await;
                            return Ok(ReadAudioResult {
                                base64: B64.encode(bytes),
                                mime_type: mime,
                            });
                        }
                        Err(e) => errors.push(e),
                    }
                }
            }
            _ => {}
        }
    }

    // 3. Re-resolve stream endpoints (force_fallback runs Wave 2 + yt-dlp + Invidious) and download into RAM
    let resolve_res = vault_resolve_stream_info(
        id.to_string(),
        preset.clone(),
        audio_quality.clone(),
        None,
        Some(force_fb),
        title,
        artist,
        is_audio,
    )
    .await;
    if let Err(ref e) = resolve_res {
        errors.push(e.clone());
    }

    let entry_opt = {
        let reg = LOCAL_STREAM_REGISTRY.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));
        let guard = reg.read().await;
        guard.get(id).cloned()
    };

    if let Some(entry) = entry_opt {
        match entry {
            CachedStreamEntry::Bytes { data, mime_type, .. } => {
                if is_valid_audio_payload(&data) {
                    return Ok(ReadAudioResult {
                        base64: B64.encode(&*data),
                        mime_type,
                    });
                }
            }
            CachedStreamEntry::Remote { sources, provider, .. } => {
                let dl_client = get_cached_standard_client(45).await?;
                for src in &sources {
                    match download_audio_url_full(
                        &dl_client,
                        &src.url,
                        src.allow_local,
                        Some(&src.mime_type),
                        src.user_agent.as_deref(),
                        src.content_length,
                        Some(src.attach_web_origin),
                        true,
                    )
                    .await
                    {
                        Ok((bytes, mime)) => {
                            upsert_stream_registry(
                                id,
                                CachedStreamEntry::Bytes {
                                    data: Arc::new(bytes.clone()),
                                    mime_type: mime.clone(),
                                    provider,
                                    created_ms: now_millis(),
                                },
                            )
                            .await;
                            return Ok(ReadAudioResult {
                                base64: B64.encode(bytes),
                                mime_type: mime,
                            });
                        }
                        Err(e) => errors.push(e),
                    }
                }
            }
        }
    }

    // 4. Final fallback if Remote sources failed full download (skip redundant retry if resolve already exhausted Wave 2 + yt-dlp)
    if resolve_res.is_ok() {
        let quality_val = audio_quality.unwrap_or_else(|| "balanced".to_string());
        let yt_setup_client = build_binary_download_client()?;
        match try_ytdlp_download(&yt_setup_client, id, &quality_val).await {
            Ok((bytes, mime, provider)) => {
                cleanup_track_tmp_dirs(id);
                upsert_stream_registry(
                    id,
                    CachedStreamEntry::Bytes {
                        data: Arc::new(bytes.clone()),
                        mime_type: mime.clone(),
                        provider,
                        created_ms: now_millis(),
                    },
                )
                .await;
                return Ok(ReadAudioResult {
                    base64: B64.encode(bytes),
                    mime_type: mime,
                });
            }
            Err(e) => errors.push(e),
        }
    }

    Err(if errors.is_empty() {
        "Unable to resolve or download playable audio stream".to_string()
    } else {
        errors.into_iter().take(4).collect::<Vec<_>>().join(" | ")
    })
}

#[tauri::command]
pub async fn vault_read_audio(track_id: String) -> Result<ReadAudioResult, String> {
    let id = validate_id(&track_id)?;
    let audio_dir = cache_sub_dir("audio")?;

    // Consolidate any legacy multi-file cache entries into strictly one track_{id}.enc file
    consolidate_audio_cache(&audio_dir);

    // 1. Canonical encrypted file: track_{id}.enc
    let enc_path = audio_dir.join(format!("track_{id}.enc"));
    if enc_path.is_file() {
        if let Ok(blob) = fs::read(&enc_path) {
            if let Ok(master_key) = load_or_create_master_key() {
                if let Ok(plaintext) = decrypt_bytes(&master_key, id.as_bytes(), &blob) {
                    let mime_type = sniff_audio_mime(&plaintext, None);
                    return Ok(ReadAudioResult {
                        base64: B64.encode(plaintext),
                        mime_type,
                    });
                }
            }
        }
    }

    // 2. Legacy vault directory check
    if let Some(legacy_dir) = legacy_vault_dir() {
        let legacy_path = legacy_dir.join(format!("track_{id}.enc"));
        if legacy_path.is_file() {
            if let Ok(blob) = fs::read(&legacy_path) {
                if let Ok(master_key) = load_or_create_master_key() {
                    if let Ok(plaintext) = decrypt_bytes(&master_key, id.as_bytes(), &blob) {
                        let mime_type = sniff_audio_mime(&plaintext, Some("audio/mp4"));
                        return Ok(ReadAudioResult {
                            base64: B64.encode(plaintext),
                            mime_type,
                        });
                    }
                }
            }
        }
    }

    Err("Audio track not found in cache".into())
}

fn read_track_meta_json(meta_dir: &Path, id: &str) -> Option<String> {
    let meta_path = meta_dir.join(format!("track_{id}.json"));
    if meta_path.is_file() {
        fs::read_to_string(meta_path).ok()
    } else {
        None
    }
}

#[tauri::command]
pub async fn vault_list_cached_tracks() -> Result<Vec<CachedTrackSummary>, String> {
    let mut map: HashMap<String, CachedTrackSummary> = HashMap::new();
    let audio_dir = cache_sub_dir("audio")?;
    let meta_dir = cache_sub_dir("meta").ok();

    consolidate_audio_cache(&audio_dir);

    if let Ok(entries) = fs::read_dir(&audio_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if let Some(rest) = name.strip_prefix("track_") {
                    if let Some(id) = rest.strip_suffix(".enc") {
                        if validate_id(id).is_ok() {
                            let bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
                            if bytes > NONCE_LEN as u64 {
                                map.insert(
                                    id.to_string(),
                                    CachedTrackSummary {
                                        track_id: id.to_string(),
                                        encrypted_bytes: bytes,
                                        mime_type: "audio/mp4".to_string(),
                                        track_json: meta_dir
                                            .as_ref()
                                            .and_then(|dir| read_track_meta_json(dir, id)),
                                    },
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    if let Some(legacy_dir) = legacy_vault_dir() {
        if let Ok(entries) = fs::read_dir(&legacy_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    let clean = name.strip_prefix("track_").unwrap_or(name);
                    if let Some(id) = clean.strip_suffix(".enc") {
                        if !map.contains_key(id) && validate_id(id).is_ok() {
                            let bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
                            map.insert(
                                id.to_string(),
                                CachedTrackSummary {
                                    track_id: id.to_string(),
                                    encrypted_bytes: bytes,
                                    mime_type: "audio/mp4".to_string(),
                                    track_json: meta_dir
                                        .as_ref()
                                        .and_then(|dir| read_track_meta_json(dir, id)),
                                },
                            );
                        }
                    }
                }
            }
        }
    }

    Ok(map.into_values().collect())
}

#[derive(Debug, Serialize)]
pub struct CachedAssetInventory {
    pub audio_ids: Vec<String>,
    pub art_keys: Vec<String>,
    pub artist_keys: Vec<String>,
    pub lyrics_ids: Vec<String>,
}

#[tauri::command]
pub async fn vault_get_cached_asset_inventory() -> Result<CachedAssetInventory, String> {
    let mut audio_ids: HashSet<String> = HashSet::new();
    let mut art_keys: HashSet<String> = HashSet::new();
    let mut artist_keys: HashSet<String> = HashSet::new();
    let mut lyrics_ids: HashSet<String> = HashSet::new();

    if let Ok(audio_dir) = cache_sub_dir("audio") {
        if let Ok(entries) = fs::read_dir(audio_dir) {
            for entry in entries.flatten() {
                if !entry.path().is_file() {
                    continue;
                }
                if let Some(name) = entry.file_name().to_str() {
                    if let Some(id) = name.strip_prefix("track_").and_then(|s| s.strip_suffix(".enc")) {
                        if validate_id(id).is_ok()
                            && entry.metadata().map(|m| m.len()).unwrap_or(0) > NONCE_LEN as u64
                        {
                            audio_ids.insert(id.to_string());
                        }
                    }
                }
            }
        }
    }
    if let Some(legacy_dir) = legacy_vault_dir() {
        if let Ok(entries) = fs::read_dir(legacy_dir) {
            for entry in entries.flatten() {
                if !entry.path().is_file() {
                    continue;
                }
                if let Some(name) = entry.file_name().to_str() {
                    let clean = name.strip_prefix("track_").unwrap_or(name);
                    if let Some(id) = clean.strip_suffix(".enc") {
                        if validate_id(id).is_ok() {
                            audio_ids.insert(id.to_string());
                        }
                    }
                }
            }
        }
    }

    if let Ok(art_dir) = cache_sub_dir("artwork") {
        if let Ok(entries) = fs::read_dir(art_dir) {
            for entry in entries.flatten() {
                if !entry.path().is_file() {
                    continue;
                }
                if let Some(name) = entry.file_name().to_str() {
                    if let Some(key) = name.strip_prefix("art_").and_then(|s| s.strip_suffix(".bin")) {
                        if validate_id(key).is_ok()
                            && entry.metadata().map(|m| m.len()).unwrap_or(0) > 0
                        {
                            art_keys.insert(key.to_string());
                        }
                    }
                }
            }
        }
    }

    if let Ok(artists_dir) = cache_sub_dir("artists") {
        if let Ok(entries) = fs::read_dir(artists_dir) {
            for entry in entries.flatten() {
                if !entry.path().is_file() {
                    continue;
                }
                if let Some(name) = entry.file_name().to_str() {
                    if let Some(key) = name.strip_prefix("artist_").and_then(|s| s.strip_suffix(".bin")) {
                        if validate_id(key).is_ok()
                            && entry.metadata().map(|m| m.len()).unwrap_or(0) > 0
                        {
                            artist_keys.insert(key.to_string());
                        }
                    }
                }
            }
        }
    }

    if let Ok(lyrics_dir) = cache_sub_dir("lyrics") {
        if let Ok(entries) = fs::read_dir(lyrics_dir) {
            for entry in entries.flatten() {
                if !entry.path().is_file() {
                    continue;
                }
                if let Some(name) = entry.file_name().to_str() {
                    if let Some(id) = name.strip_prefix("lyrics_").and_then(|s| s.strip_suffix(".json")) {
                        if validate_id(id).is_ok()
                            && entry.metadata().map(|m| m.len()).unwrap_or(0) > 2
                        {
                            lyrics_ids.insert(id.to_string());
                        }
                    }
                }
            }
        }
    }
    if let Ok(state_dir) = cache_sub_dir("state") {
        if let Ok(entries) = fs::read_dir(state_dir) {
            for entry in entries.flatten() {
                if !entry.path().is_file() {
                    continue;
                }
                if let Some(name) = entry.file_name().to_str() {
                    if let Some(rest) = name.strip_prefix("state_lyrics_v4_") {
                        if let Some(no_ext) = rest.strip_suffix(".enc") {
                            if let Some((_, id)) = no_ext.split_once('_') {
                                if validate_id(id).is_ok() {
                                    lyrics_ids.insert(id.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(CachedAssetInventory {
        audio_ids: audio_ids.into_iter().collect(),
        art_keys: art_keys.into_iter().collect(),
        artist_keys: artist_keys.into_iter().collect(),
        lyrics_ids: lyrics_ids.into_iter().collect(),
    })
}

#[tauri::command]
pub async fn vault_remove_audio(track_id: String) -> Result<(), String> {
    let id = validate_id(&track_id)?;
    let audio_dir = cache_sub_dir("audio")?;
    let enc_path = audio_dir.join(format!("track_{id}.enc"));
    if enc_path.exists() {
        let _ = fs::remove_file(enc_path);
    }
    cleanup_other_audio_files(&audio_dir, id);
    if let Ok(meta_dir) = cache_sub_dir("meta") {
        let meta_path = meta_dir.join(format!("track_{id}.json"));
        if meta_path.is_file() {
            let _ = fs::remove_file(meta_path);
        }
    }
    if let Some(legacy_dir) = legacy_vault_dir() {
        let lp = legacy_dir.join(format!("track_{id}.enc"));
        if lp.exists() {
            let _ = fs::remove_file(lp);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn vault_remove_track_audio(track_id: String) -> Result<(), String> {
    let id = validate_id(&track_id)?.to_string();
    if let Ok(audio_dir) = cache_sub_dir("audio") {
        let enc_path = audio_dir.join(format!("track_{id}.enc"));
        if enc_path.exists() {
            let _ = fs::remove_file(enc_path);
        }
        cleanup_other_audio_files(&audio_dir, &id);
    }
    Ok(())
}

#[tauri::command]
pub async fn vault_remove_track_artwork(
    _track_id: String,
    art_keys: Vec<String>,
) -> Result<(), String> {
    if let Ok(art_dir) = cache_sub_dir("artwork") {
        for raw_key in art_keys {
            if let Ok(clean_key) = validate_id(&raw_key) {
                if let Ok(bin_path) = confined_path(&art_dir, &format!("art_{clean_key}.bin")) {
                    if bin_path.is_file() {
                        let _ = fs::remove_file(bin_path);
                    }
                }
                if let Ok(mime_path) = confined_path(&art_dir, &format!("art_{clean_key}.mime")) {
                    if mime_path.is_file() {
                        let _ = fs::remove_file(mime_path);
                    }
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn vault_remove_artist_image(cache_key: String) -> Result<(), String> {
    let clean_key = validate_id(&cache_key)?;
    if let Ok(artists_dir) = cache_sub_dir("artists") {
        if let Ok(bin_path) = confined_path(&artists_dir, &format!("artist_{clean_key}.bin")) {
            if bin_path.is_file() {
                let _ = fs::remove_file(bin_path);
            }
        }
        if let Ok(mime_path) = confined_path(&artists_dir, &format!("artist_{clean_key}.mime")) {
            if mime_path.is_file() {
                let _ = fs::remove_file(mime_path);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn vault_remove_track_lyrics(track_id: String) -> Result<(), String> {
    let id = validate_id(&track_id)?.to_string();
    if let Ok(lyrics_dir) = cache_sub_dir("lyrics") {
        if let Ok(lyrics_path) = confined_path(&lyrics_dir, &format!("lyrics_{id}.json")) {
            if lyrics_path.is_file() {
                let _ = fs::remove_file(lyrics_path);
            }
        }
    }
    if let Ok(state_dir) = cache_sub_dir("state") {
        for prov in ["lrclib", "simpmusic", "kugou", "musixmatch", "paxsenicx"] {
            if let Ok(slot_path) = confined_path(&state_dir, &format!("state_lyrics_v4_{prov}_{id}.enc")) {
                if slot_path.is_file() {
                    let _ = fs::remove_file(slot_path);
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn vault_remove_track_assets(
    track_id: String,
    art_keys: Vec<String>,
) -> Result<(), String> {
    let id = validate_id(&track_id)?.to_string();

    if let Ok(audio_dir) = cache_sub_dir("audio") {
        let enc_path = audio_dir.join(format!("track_{id}.enc"));
        if enc_path.exists() {
            let _ = fs::remove_file(enc_path);
        }
        cleanup_other_audio_files(&audio_dir, &id);
    }

    if let Some(legacy_dir) = legacy_vault_dir() {
        let lp = legacy_dir.join(format!("track_{id}.enc"));
        if lp.exists() {
            let _ = fs::remove_file(lp);
        }
    }

    if let Ok(meta_dir) = cache_sub_dir("meta") {
        if let Ok(meta_path) = confined_path(&meta_dir, &format!("track_{id}.json")) {
            if meta_path.is_file() {
                let _ = fs::remove_file(meta_path);
            }
        }
    }

    if let Ok(lyrics_dir) = cache_sub_dir("lyrics") {
        if let Ok(lyrics_path) = confined_path(&lyrics_dir, &format!("lyrics_{id}.json")) {
            if lyrics_path.is_file() {
                let _ = fs::remove_file(lyrics_path);
            }
        }
    }

    if let Ok(state_dir) = cache_sub_dir("state") {
        for prov in ["lrclib", "simpmusic", "kugou", "musixmatch", "paxsenicx"] {
            if let Ok(slot_path) = confined_path(&state_dir, &format!("state_lyrics_v4_{prov}_{id}.enc")) {
                if slot_path.is_file() {
                    let _ = fs::remove_file(slot_path);
                }
            }
        }
    }

    if let Ok(art_dir) = cache_sub_dir("artwork") {
        for raw_key in art_keys {
            if let Ok(clean_key) = validate_id(&raw_key) {
                if let Ok(bin_path) = confined_path(&art_dir, &format!("art_{clean_key}.bin")) {
                    if bin_path.is_file() {
                        let _ = fs::remove_file(bin_path);
                    }
                }
                if let Ok(mime_path) = confined_path(&art_dir, &format!("art_{clean_key}.mime")) {
                    if mime_path.is_file() {
                        let _ = fs::remove_file(mime_path);
                    }
                }
            }
        }
    }

    Ok(())
}

async fn download_and_save_artwork(
    client: &reqwest::Client,
    url: &str,
    bin_path: &Path,
    mime_path: &Path,
) -> Result<ReadArtworkResult, String> {
    let unwrapped = unwrap_proxy_image_url(url);
    let parsed = validate_external_url(&unwrapped, false)?;
    let resp = client
        .get(parsed)
        .header("Accept", "image/*")
        .send()
        .await
        .map_err(|e| format!("Artwork download failed: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("Artwork HTTP {}", resp.status()));
    }

    let header_mime = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed reading artwork bytes: {e}"))?;

    if bytes.is_empty() || bytes.len() > MAX_ARTWORK_BYTES {
        return Err("Invalid artwork payload size".into());
    }
    if looks_like_html_or_json(&bytes) {
        return Err("Artwork URL returned HTML or JSON".into());
    }

    if unwrapped.contains("ytimg.com/") {
        if let Ok(decoded) = image::load_from_memory(&bytes) {
            if decoded.width() == 120 && decoded.height() == 90 {
                return Err("YouTube returned 120x90 placeholder thumbnail".into());
            }
        }
    }

    let (final_bytes, final_mime) = match crop_artwork_to_square(&bytes) {
        Some((cropped, cropped_mime)) => (cropped, cropped_mime),
        None => (bytes.to_vec(), sniff_image_mime(&bytes, header_mime.as_deref())),
    };

    let tmp_bin = bin_path.with_extension("bin.tmp");
    fs::write(&tmp_bin, &final_bytes).map_err(|e| format!("Failed caching artwork: {e}"))?;
    if let Err(e) = fs::rename(&tmp_bin, bin_path) {
        let _ = fs::remove_file(&tmp_bin);
        return Err(format!("Failed finalizing cached artwork: {e}"));
    }
    let _ = fs::write(mime_path, &final_mime);

    Ok(ReadArtworkResult {
        base64: B64.encode(final_bytes),
        mime_type: final_mime,
    })
}

#[tauri::command]
pub async fn vault_cache_artwork(cache_key: String, url: String) -> Result<ReadArtworkResult, String> {
    let key = validate_id(&cache_key)?;
    let is_artist = key.starts_with("artist_");
    let target_dir = if is_artist {
        cache_sub_dir("artists")?
    } else {
        cache_sub_dir("artwork")?
    };
    let file_prefix = if is_artist { "artist_" } else { "art_" };
    let bin_path = confined_path(&target_dir, &format!("{file_prefix}{key}.bin"))?;
    let mime_path = confined_path(&target_dir, &format!("{file_prefix}{key}.mime"))?;

    let mut fallback_existing: Option<ReadArtworkResult> = None;
    if !is_artist && bin_path.exists() {
        if let Ok(existing) = fs::read(&bin_path) {
            if !existing.is_empty() {
                let is_hd_enough = image::load_from_memory(&existing)
                    .map(|img| img.width() >= 320 && img.height() >= 320)
                    .unwrap_or(false);
                if is_hd_enough {
                    if let Some((cropped, cropped_mime)) = crop_artwork_to_square(&existing) {
                        let tmp_bin = bin_path.with_extension("bin.tmp");
                        if fs::write(&tmp_bin, &cropped).is_ok() {
                            let _ = fs::rename(&tmp_bin, &bin_path);
                            let _ = fs::write(&mime_path, &cropped_mime);
                        }
                        return Ok(ReadArtworkResult {
                            base64: B64.encode(cropped),
                            mime_type: cropped_mime,
                        });
                    }
                    let stored_mime = fs::read_to_string(&mime_path).ok();
                    let mime = sniff_image_mime(&existing, stored_mime.as_deref());
                    return Ok(ReadArtworkResult {
                        base64: B64.encode(existing),
                        mime_type: mime,
                    });
                }
                let stored_mime = fs::read_to_string(&mime_path).ok();
                let mime = sniff_image_mime(&existing, stored_mime.as_deref());
                fallback_existing = Some(ReadArtworkResult {
                    base64: B64.encode(existing),
                    mime_type: mime,
                });
            }
        }
    }

    let client = get_cached_standard_client(15).await?;
    match download_and_save_artwork(&client, &url, &bin_path, &mime_path).await {
        Ok(res) => Ok(res),
        Err(e) => {
            if let Some(fb) = fallback_existing {
                Ok(fb)
            } else {
                Err(e)
            }
        }
    }
}

#[tauri::command]
pub async fn vault_fetch_artist_image(
    artist: String,
    cache_key: String,
) -> Result<Option<ReadArtworkResult>, String> {
    let key = validate_id(&cache_key)?;
    let clean_artist = clean_artist_lookup_name(&artist);
    if clean_artist.is_empty() {
        return Ok(None);
    }

    // Artist images are kept in separate "artists" cache folder from song artwork
    let artists_dir = cache_sub_dir("artists")?;
    let bin_path = confined_path(&artists_dir, &format!("artist_{key}.bin"))?;
    let mime_path = confined_path(&artists_dir, &format!("artist_{key}.mime"))?;

    let client = get_cached_standard_client(12).await?;
    let mut candidate_urls: Vec<String> = Vec::new();

    // 1. YouTube Music Innertube Artist Search (canonical verified artist portrait)
    let (_, _, ytm_artists) = execute_ytm_search_json(&client, &clean_artist, "artists").await;
    if let Some(a) = pick_best_ytm_artist(&ytm_artists, &clean_artist) {
        if !a.thumbnail.is_empty() {
            candidate_urls.push(normalize_avatar_url(&a.thumbnail));
        }
    }

    // 2. Fallback: Public Piped channel search with scored matching and ?host= unwrapping
    if candidate_urls.is_empty() {
        let target_lower = clean_artist.to_ascii_lowercase();
        let compact_target: String = target_lower
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .collect();
        for node in [
            "https://api.piped.private.coffee",
            "https://pipedapi.adminforge.de",
            "https://pipedapi.kavin.rocks",
        ] {
            if let Ok(search_url) = reqwest::Url::parse_with_params(
                &format!("{node}/search"),
                &[("q", clean_artist.as_str()), ("filter", "channels")],
            ) {
                if let Ok(resp) = client
                    .get(search_url)
                    .header("Accept", "application/json")
                    .send()
                    .await
                {
                    if resp.status().is_success() {
                        if let Ok(json) = resp.json::<serde_json::Value>().await {
                            if let Some(items) = json.get("items").and_then(|v| v.as_array()) {
                                let best_item = items
                                    .iter()
                                    .filter_map(|it| {
                                        let raw_url = it
                                            .get("avatarUrl")
                                            .or_else(|| it.get("thumbnail"))
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("");
                                        if !raw_url.starts_with("http") {
                                            return None;
                                        }
                                        let raw_name = it
                                            .get("name")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("")
                                            .trim();
                                        let is_topic = raw_name.ends_with("- Topic")
                                            || raw_name.ends_with("– Topic")
                                            || raw_name.ends_with("— Topic");
                                        let name_lower = strip_topic_suffix(raw_name).to_ascii_lowercase();
                                        let is_vevo = name_lower.ends_with("vevo");
                                        let compact_name: String = name_lower
                                            .chars()
                                            .filter(|c| c.is_ascii_alphanumeric())
                                            .collect();
                                        let mut score: f64 = if !target_lower.is_empty() && name_lower == target_lower {
                                            1000.0
                                        } else if !compact_target.is_empty() && compact_name == compact_target {
                                            880.0
                                        } else if !compact_target.is_empty() && compact_name == format!("{compact_target}vevo") {
                                            700.0
                                        } else if !compact_target.is_empty() && compact_name == format!("{compact_target}official") {
                                            650.0
                                        } else {
                                            return None;
                                        };
                                        if it.get("verified").and_then(|v| v.as_bool()).unwrap_or(false) {
                                            score += 260.0;
                                        }
                                        if is_topic {
                                            score -= 220.0;
                                        }
                                        if is_vevo {
                                            score -= 120.0;
                                        }
                                        if let Some(subs) = it.get("subscribers").and_then(|v| v.as_f64()) {
                                            if subs > 0.0 {
                                                score += (subs.log10() * 45.0).min(350.0);
                                            }
                                        }
                                        if score < 500.0 {
                                            return None;
                                        }
                                        Some((score, raw_url))
                                    })
                                    .max_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
                                if let Some((_, raw)) = best_item {
                                    candidate_urls.push(normalize_avatar_url(raw));
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Fresh download to always keep artist images up to date
    for url in candidate_urls {
        if let Ok(res) = download_and_save_artwork(&client, &url, &bin_path, &mime_path).await {
            return Ok(Some(res));
        }
    }

    // Fall back to existing cached file in artists/ if network fetch was unreachable
    if bin_path.exists() {
        if let Ok(existing) = fs::read(&bin_path) {
            if !existing.is_empty() {
                let stored_mime = fs::read_to_string(&mime_path).ok();
                let mime = sniff_image_mime(&existing, stored_mime.as_deref());
                return Ok(Some(ReadArtworkResult {
                    base64: B64.encode(existing),
                    mime_type: mime,
                }));
            }
        }
    }

    Ok(None)
}

#[tauri::command]
pub async fn vault_read_artwork(cache_key: String) -> Result<Option<ReadArtworkResult>, String> {
    let key = validate_id(&cache_key)?;
    let is_artist = key.starts_with("artist_");
    let target_dir = if is_artist {
        cache_sub_dir("artists")?
    } else {
        cache_sub_dir("artwork")?
    };
    let file_prefix = if is_artist { "artist_" } else { "art_" };
    let bin_path = confined_path(&target_dir, &format!("{file_prefix}{key}.bin"))?;
    if !bin_path.exists() {
        return Ok(None);
    }
    let bytes = fs::read(&bin_path).map_err(|e| format!("Artwork read error: {e}"))?;
    if bytes.is_empty() {
        return Ok(None);
    }
    let mime_path = confined_path(&target_dir, &format!("{file_prefix}{key}.mime"))?;
    if !is_artist {
        if let Some((cropped, cropped_mime)) = crop_artwork_to_square(&bytes) {
            let tmp_bin = bin_path.with_extension("bin.tmp");
            if fs::write(&tmp_bin, &cropped).is_ok() {
                let _ = fs::rename(&tmp_bin, &bin_path);
                let _ = fs::write(&mime_path, &cropped_mime);
            }
            return Ok(Some(ReadArtworkResult {
                base64: B64.encode(cropped),
                mime_type: cropped_mime,
            }));
        }
    }
    let stored_mime = fs::read_to_string(&mime_path).ok();
    let mime_type = sniff_image_mime(&bytes, stored_mime.as_deref());
    Ok(Some(ReadArtworkResult {
        base64: B64.encode(bytes),
        mime_type,
    }))
}

#[tauri::command]
pub async fn vault_save_lyrics(
    track_id: String,
    provider: String,
    payload_json: String,
) -> Result<(), String> {
    let id = validate_id(&track_id)?;
    let clean_provider = validate_id(&provider)?;
    let parsed: serde_json::Value =
        serde_json::from_str(&payload_json).map_err(|_| "Invalid lyrics JSON".to_string())?;

    let lyrics_dir = cache_sub_dir("lyrics")?;
    let file_path = confined_path(&lyrics_dir, &format!("lyrics_{id}.json"))?;

    let mut record = if file_path.exists() {
        fs::read_to_string(&file_path)
            .ok()
            .and_then(|s| serde_json::from_str::<LyricsDiskRecord>(&s).ok())
            .unwrap_or_default()
    } else {
        LyricsDiskRecord::default()
    };

    record.default_provider = clean_provider.to_string();
    record.providers.insert(clean_provider.to_string(), parsed);
    record.updated_at = now_millis();

    let out = serde_json::to_string_pretty(&record)
        .map_err(|e| format!("Failed serializing lyrics: {e}"))?;
    fs::write(file_path, out).map_err(|e| format!("Failed saving lyrics to cache: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn vault_load_lyrics(
    track_id: String,
    preferred_provider: Option<String>,
) -> Result<Option<LoadedLyricsResult>, String> {
    let id = validate_id(&track_id)?;
    let lyrics_dir = cache_sub_dir("lyrics")?;
    let file_path = confined_path(&lyrics_dir, &format!("lyrics_{id}.json"))?;
    if !file_path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&file_path).map_err(|e| format!("Failed reading lyrics: {e}"))?;
    let record: LyricsDiskRecord =
        serde_json::from_str(&raw).map_err(|_| "Corrupted cached lyrics JSON".to_string())?;

    if let Some(pref) = preferred_provider {
        if let Some(hit) = record.providers.get(&pref) {
            let payload_json = serde_json::to_string(hit).map_err(|e| e.to_string())?;
            return Ok(Some(LoadedLyricsResult {
                provider: pref,
                payload_json,
            }));
        }
    }
    if !record.default_provider.is_empty() {
        if let Some(hit) = record.providers.get(&record.default_provider) {
            let payload_json = serde_json::to_string(hit).map_err(|e| e.to_string())?;
            return Ok(Some(LoadedLyricsResult {
                provider: record.default_provider.clone(),
                payload_json,
            }));
        }
    }
    if let Some((prov, any_val)) = record.providers.iter().next() {
        let payload_json = serde_json::to_string(any_val).map_err(|e| e.to_string())?;
        return Ok(Some(LoadedLyricsResult {
            provider: prov.clone(),
            payload_json,
        }));
    }
    Ok(None)
}

#[tauri::command]
pub async fn vault_save_track_meta(track_id: String, track_json: String) -> Result<(), String> {
    let id = validate_id(&track_id)?;
    let meta_dir = cache_sub_dir("meta")?;
    let file_path = confined_path(&meta_dir, &format!("track_{id}.json"))?;
    fs::write(file_path, track_json).map_err(|e| format!("Failed saving track metadata: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn vault_save_state(slot: String, json_payload: String) -> Result<(), String> {
    let clean_slot = validate_id(&slot)?;
    let master_key = load_or_create_master_key()?;
    let encrypted = encrypt_bytes(&master_key, clean_slot.as_bytes(), json_payload.as_bytes())?;
    let state_dir = cache_sub_dir("state")?;
    let file_path = confined_path(&state_dir, &format!("state_{clean_slot}.enc"))?;
    fs::write(file_path, encrypted).map_err(|e| format!("Failed writing encrypted state: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn vault_load_state(slot: String) -> Result<Option<String>, String> {
    let clean_slot = validate_id(&slot)?;
    let state_dir = cache_sub_dir("state")?;
    let primary_path = confined_path(&state_dir, &format!("state_{clean_slot}.enc"))?;

    let blob = if primary_path.exists() {
        fs::read(&primary_path).map_err(|e| format!("Failed reading encrypted state: {e}"))?
    } else if let Some(legacy_dir) = legacy_vault_dir() {
        let legacy_path = legacy_dir.join(format!("state_{clean_slot}.enc"));
        if !legacy_path.exists() {
            return Ok(None);
        }
        fs::read(&legacy_path).map_err(|e| format!("Failed reading encrypted state: {e}"))?
    } else {
        return Ok(None);
    };

    let master_key = load_or_create_master_key()?;
    let plaintext = decrypt_bytes(&master_key, clean_slot.as_bytes(), &blob)?;
    let decoded = String::from_utf8(plaintext).map_err(|_| "Invalid UTF-8 in cache".to_string())?;
    Ok(Some(decoded))
}

#[tauri::command]
pub async fn vault_get_stats() -> Result<VaultStats, String> {
    let root = cache_root_dir()?;
    let audio_dir = cache_sub_dir("audio")?;
    let art_dir = cache_sub_dir("artwork")?;
    let artists_dir = cache_sub_dir("artists")?;
    let lyrics_dir = cache_sub_dir("lyrics")?;
    let state_dir = cache_sub_dir("state")?;
    let meta_dir = cache_sub_dir("meta")?;

    let mut cached_tracks = 0usize;
    let mut cached_artwork = 0usize;
    let mut cached_lyrics = 0usize;
    let mut audio_bytes = 0u64;
    let mut cache_bytes = 0u64;
    let mut total_bytes = 0u64;

    consolidate_audio_cache(&audio_dir);

    if let Ok(entries) = fs::read_dir(&audio_dir) {
        let mut counted_tracks = HashSet::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if let Some(rest) = name.strip_prefix("track_") {
                    if let Some(id) = rest.strip_suffix(".enc") {
                        if validate_id(id).is_ok() && counted_tracks.insert(id.to_string()) {
                            cached_tracks += 1;
                        }
                    }
                }
                if let Ok(meta) = entry.metadata() {
                    let len = meta.len();
                    audio_bytes += len;
                    total_bytes += len;
                }
            }
        }
    }

    for dir in [&art_dir, &artists_dir] {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    if name.ends_with(".bin") {
                        cached_artwork += 1;
                    }
                    if let Ok(meta) = entry.metadata() {
                        let len = meta.len();
                        cache_bytes += len;
                        total_bytes += len;
                    }
                }
            }
        }
    }

    if let Ok(entries) = fs::read_dir(&lyrics_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if name.ends_with(".json") {
                    cached_lyrics += 1;
                }
                if let Ok(meta) = entry.metadata() {
                    let len = meta.len();
                    cache_bytes += len;
                    total_bytes += len;
                }
            }
        }
    }

    for extra_dir in [&state_dir, &meta_dir] {
        if let Ok(entries) = fs::read_dir(extra_dir) {
            for entry in entries.flatten() {
                if let Ok(meta) = entry.metadata() {
                    let len = meta.len();
                    cache_bytes += len;
                    total_bytes += len;
                }
            }
        }
    }

    Ok(VaultStats {
        runtime: "Tauri Windows Desktop".into(),
        cipher: "AES-256-GCM (96-bit CSPRNG nonce + track AAD)".into(),
        key_storage: "Windows Credential Manager".into(),
        vault_path: root.display().to_string(),
        cached_tracks,
        cached_artwork,
        cached_lyrics,
        audio_bytes,
        cache_bytes,
        total_encrypted_bytes: total_bytes,
    })
}

#[tauri::command]
pub async fn vault_purge_all() -> Result<(), String> {
    for sub in ["audio", "artwork", "artists", "lyrics", "meta", "state", "tmp"] {
        let dir = cache_sub_dir(sub)?;
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file() {
                    let _ = fs::remove_file(path);
                } else if path.is_dir() {
                    let _ = fs::remove_dir_all(path);
                }
            }
        }
    }
    if let Some(legacy_dir) = legacy_vault_dir() {
        if let Ok(entries) = fs::read_dir(&legacy_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) == Some("enc") {
                    let _ = fs::remove_file(path);
                }
            }
        }
    }
    Ok(())
}

fn is_valid_yt_video_id(id: &str) -> bool {
    id.len() == 11
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn validate_playlist_id(id: &str) -> Result<&str, String> {
    if id.len() < 2 || id.len() > 128 {
        return Err("Invalid playlist ID length".into());
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("Playlist ID contains disallowed characters".into());
    }
    Ok(id)
}

fn parse_duration_str(text: &str) -> u64 {
    let parts: Vec<&str> = text.trim().split(':').collect();
    if parts.len() == 2 {
        let m = parts[0].trim().parse::<u64>().unwrap_or(0);
        let s = parts[1].trim().parse::<u64>().unwrap_or(0);
        return m.saturating_mul(60).saturating_add(s);
    }
    if parts.len() == 3 {
        let h = parts[0].trim().parse::<u64>().unwrap_or(0);
        let m = parts[1].trim().parse::<u64>().unwrap_or(0);
        let s = parts[2].trim().parse::<u64>().unwrap_or(0);
        return h
            .saturating_mul(3600)
            .saturating_add(m.saturating_mul(60))
            .saturating_add(s);
    }
    0
}

fn format_seconds_label(sec: u64) -> String {
    if sec == 0 {
        return "0:00".to_string();
    }
    let hrs = sec / 3600;
    let mins = (sec % 3600) / 60;
    let secs = sec % 60;
    if hrs > 0 {
        format!("{hrs}:{mins:02}:{secs:02}")
    } else {
        format!("{mins}:{secs:02}")
    }
}

fn extract_yt_id_from_thumb_url(url: &str) -> Option<String> {
    let after = url
        .split("/vi/")
        .nth(1)
        .or_else(|| url.split("/vi_webp/").nth(1))?;
    let candidate = after.split('/').next()?;
    if is_valid_yt_video_id(candidate) {
        Some(candidate.to_string())
    } else {
        None
    }
}

fn upgrade_playlist_thumb(raw: &str, fallback_video_id: Option<&str>) -> String {
    let unwrapped = unwrap_proxy_image_url(raw);
    if unwrapped.is_empty() || !unwrapped.starts_with("https://") {
        if let Some(vid) = fallback_video_id.filter(|v| is_valid_yt_video_id(v)) {
            return format!("https://i.ytimg.com/vi/{vid}/hqdefault.jpg");
        }
        return String::new();
    }
    if unwrapped.contains("googleusercontent.com") || unwrapped.contains("ggpht.com") {
        return upgrade_google_cdn_url(&unwrapped, "w720-h720-l90-rj");
    }
    let extracted_id = extract_yt_id_from_thumb_url(&unwrapped)
        .or_else(|| fallback_video_id.filter(|v| is_valid_yt_video_id(v)).map(|v| v.to_string()));
    if let Some(vid) = extracted_id {
        if unwrapped.contains("ytimg.com/vi/") || unwrapped.contains("ytimg.com/vi_webp/") {
            if unwrapped.contains("/maxresdefault")
                || unwrapped.contains("/sddefault")
                || unwrapped.contains("/hq720")
            {
                return unwrapped;
            }
            return format!("https://i.ytimg.com/vi/{vid}/hqdefault.jpg");
        }
    }
    unwrapped
}

fn extract_yt_text(val: Option<&serde_json::Value>) -> String {
    let Some(v) = val else {
        return String::new();
    };
    if let Some(s) = v.as_str() {
        return s.to_string();
    }
    if let Some(obj) = v.as_object() {
        if let Some(s) = obj.get("content").and_then(|x| x.as_str()) {
            return s.to_string();
        }
        if let Some(s) = obj.get("simpleText").and_then(|x| x.as_str()) {
            return s.to_string();
        }
        if let Some(runs) = obj.get("runs").and_then(|x| x.as_array()) {
            let mut out = String::new();
            for r in runs {
                if let Some(t) = r.get("text").and_then(|x| x.as_str()) {
                    out.push_str(t);
                }
            }
            return out;
        }
    }
    String::new()
}

fn collect_objects_by_key<'a>(
    val: &'a serde_json::Value,
    target_key: &str,
    out: &mut Vec<&'a serde_json::Value>,
) {
    match val {
        serde_json::Value::Object(map) => {
            if let Some(hit) = map.get(target_key) {
                if hit.is_object() {
                    out.push(hit);
                }
            }
            for (k, child) in map {
                if k.as_str() != target_key {
                    collect_objects_by_key(child, target_key, out);
                }
            }
        }
        serde_json::Value::Array(arr) => {
            for item in arr {
                collect_objects_by_key(item, target_key, out);
            }
        }
        _ => {}
    }
}

fn pick_largest_thumb_from_node(
    node: Option<&serde_json::Value>,
    fallback_video_id: Option<&str>,
) -> String {
    let mut best_url = "";
    let mut best_w = -1i64;

    if let Some(v) = node {
        let list_opt = v
            .get("musicThumbnailRenderer")
            .and_then(|m| m.get("thumbnail"))
            .and_then(|t| t.get("thumbnails"))
            .and_then(|a| a.as_array())
            .or_else(|| {
                v.get("thumbnail")
                    .and_then(|t| t.get("thumbnails"))
                    .and_then(|a| a.as_array())
            })
            .or_else(|| v.get("thumbnails").and_then(|a| a.as_array()))
            .or_else(|| v.get("sources").and_then(|a| a.as_array()));

        if let Some(list) = list_opt {
            for item in list {
                if let Some(u) = item.get("url").and_then(|x| x.as_str()) {
                    if u.starts_with("https://") {
                        let w = item.get("width").and_then(|x| x.as_i64()).unwrap_or(0);
                        if w >= best_w {
                            best_w = w;
                            best_url = u;
                        }
                    }
                }
            }
        }
    }

    upgrade_playlist_thumb(best_url, fallback_video_id)
}

fn is_duration_token(s: &str) -> bool {
    let t = s.trim();
    let parts: Vec<&str> = t.split(':').collect();
    if parts.len() != 2 && parts.len() != 3 {
        return false;
    }
    !parts.iter().any(|p| p.is_empty() || !p.chars().all(|c| c.is_ascii_digit()))
}

fn parse_ytm_responsive_item(item: &serde_json::Value) -> Option<PlaylistTrackResult> {
    let flex_cols = item.get("flexColumns").and_then(|v| v.as_array())?;
    let title_text_node = flex_cols
        .first()
        .and_then(|c| c.get("musicResponsiveListItemFlexColumnRenderer"))
        .and_then(|r| r.get("text"));

    let mut title_watch: Option<&serde_json::Value> = None;
    let mut video_id = String::new();
    if let Some(runs) = title_text_node
        .and_then(|t| t.get("runs"))
        .and_then(|r| r.as_array())
    {
        for run in runs {
            if let Some(we) = run
                .get("navigationEndpoint")
                .and_then(|n| n.get("watchEndpoint"))
            {
                if let Some(vid) = we.get("videoId").and_then(|v| v.as_str()) {
                    if is_valid_yt_video_id(vid) {
                        title_watch = Some(we);
                        video_id = vid.to_string();
                        break;
                    }
                }
            }
        }
    }

    let play_btn = item
        .get("overlay")
        .and_then(|o| o.get("musicItemThumbnailOverlayRenderer"))
        .and_then(|r| r.get("content"))
        .and_then(|c| c.get("musicPlayButtonRenderer"));

    let play_watch = play_btn
        .and_then(|p| p.get("playNavigationEndpoint"))
        .and_then(|n| n.get("watchEndpoint"));
    let item_watch = item
        .get("navigationEndpoint")
        .and_then(|n| n.get("watchEndpoint"));
    let playlist_item_vid = item
        .get("playlistItemData")
        .and_then(|p| p.get("videoId"))
        .and_then(|v| v.as_str());

    if video_id.is_empty() {
        if let Some(vid) = play_watch
            .and_then(|w| w.get("videoId"))
            .and_then(|v| v.as_str())
            .filter(|s| is_valid_yt_video_id(s))
        {
            video_id = vid.to_string();
        } else if let Some(vid) = playlist_item_vid.filter(|s| is_valid_yt_video_id(s)) {
            video_id = vid.to_string();
        } else if let Some(vid) = item_watch
            .and_then(|w| w.get("videoId"))
            .and_then(|v| v.as_str())
            .filter(|s| is_valid_yt_video_id(s))
        {
            video_id = vid.to_string();
        }
    }

    if !is_valid_yt_video_id(&video_id) {
        return None;
    }

    let title = extract_yt_text(title_text_node).trim().to_string();
    if title.is_empty() {
        return None;
    }

    let sub_text = extract_yt_text(
        flex_cols
            .get(1)
            .and_then(|c| c.get("musicResponsiveListItemFlexColumnRenderer"))
            .and_then(|r| r.get("text")),
    );

    let watch_for_config = title_watch.or(play_watch).or(item_watch);
    let mut is_audio: Option<bool> = match watch_for_config
        .and_then(|w| w.get("watchEndpointMusicSupportedConfigs"))
        .and_then(|s| s.get("watchEndpointMusicConfig"))
        .and_then(|c| c.get("musicVideoType"))
        .and_then(|t| t.as_str())
    {
        Some("MUSIC_VIDEO_TYPE_ATV") => Some(true),
        Some("MUSIC_VIDEO_TYPE_OMV")
        | Some("MUSIC_VIDEO_TYPE_UGC")
        | Some("MUSIC_VIDEO_TYPE_PRIVATELY_OWNED_TRACK") => Some(false),
        _ => None,
    };

    let mut artist = String::new();
    let mut album: Option<String> = None;
    let mut duration_label = String::new();
    let mut duration_seconds = 0u64;

    for raw_part in sub_text.split('•') {
        let part = raw_part.trim();
        if part.is_empty() {
            continue;
        }
        if is_duration_token(part) {
            duration_label = part.to_string();
            duration_seconds = parse_duration_str(part);
        } else {
            let lower_part = part.to_ascii_lowercase();
            if lower_part == "song" {
                if is_audio.is_none() {
                    is_audio = Some(true);
                }
                continue;
            } else if lower_part == "video" {
                if is_audio.is_none() {
                    is_audio = Some(false);
                }
                continue;
            } else if matches!(lower_part.as_str(), "single" | "ep") {
                continue;
            } else if artist.is_empty() {
                artist = part.to_string();
            } else if album.is_none() {
                album = Some(part.to_string());
            }
        }
    }

    if duration_label.is_empty() {
        if let Some(fixed_cols) = item.get("fixedColumns").and_then(|v| v.as_array()) {
            let fixed_dur = extract_yt_text(
                fixed_cols
                    .first()
                    .and_then(|c| c.get("musicResponsiveListItemFixedColumnRenderer"))
                    .and_then(|r| r.get("text")),
            );
            if is_duration_token(&fixed_dur) {
                duration_label = fixed_dur.trim().to_string();
                duration_seconds = parse_duration_str(&duration_label);
            }
        }
    }

    if artist.is_empty() {
        if let Some(label) = play_btn
            .and_then(|p| p.get("accessibilityPlayData"))
            .and_then(|a| a.get("accessibilityData"))
            .and_then(|d| d.get("label"))
            .and_then(|l| l.as_str())
        {
            if let Some(rest) = label.strip_prefix("Play ") {
                if let Some(pos) = rest.rfind(" - ") {
                    let extracted = rest[pos + 3..].trim();
                    if !extracted.is_empty() {
                        artist = extracted.to_string();
                    }
                }
            }
        }
    }
    if artist.is_empty() {
        artist = "Unknown Artist".to_string();
    } else {
        artist = strip_topic_suffix(&artist);
    }

    let thumbnail = pick_largest_thumb_from_node(item.get("thumbnail"), Some(&video_id));

    Some(PlaylistTrackResult {
        id: video_id,
        title,
        artist,
        album,
        duration_seconds,
        duration_label: if duration_label.is_empty() {
            format_seconds_label(duration_seconds)
        } else {
            duration_label
        },
        thumbnail,
        source: "ytmusic".to_string(),
        is_audio,
    })
}

fn parse_yt_video_renderer(item: &serde_json::Value) -> Option<PlaylistTrackResult> {
    let video_id = item.get("videoId").and_then(|v| v.as_str())?.trim();
    if !is_valid_yt_video_id(video_id) {
        return None;
    }
    let title = extract_yt_text(item.get("title")).trim().to_string();
    if title.is_empty() {
        return None;
    }
    let is_audio: Option<bool> = match item
        .get("navigationEndpoint")
        .and_then(|n| n.get("watchEndpoint"))
        .and_then(|w| w.get("watchEndpointMusicSupportedConfigs"))
        .and_then(|s| s.get("watchEndpointMusicConfig"))
        .and_then(|c| c.get("musicVideoType"))
        .and_then(|t| t.as_str())
    {
        Some("MUSIC_VIDEO_TYPE_ATV") => Some(true),
        Some("MUSIC_VIDEO_TYPE_OMV")
        | Some("MUSIC_VIDEO_TYPE_UGC")
        | Some("MUSIC_VIDEO_TYPE_PRIVATELY_OWNED_TRACK") => Some(false),
        _ => None,
    };
    let artist = {
        let s = extract_yt_text(item.get("shortBylineText")).trim().to_string();
        if !s.is_empty() {
            s
        } else {
            let l = extract_yt_text(item.get("longBylineText"))
                .split('•')
                .next()
                .unwrap_or("")
                .trim()
                .to_string();
            if l.is_empty() {
                "Unknown Artist".to_string()
            } else {
                l
            }
        }
    };
    let artist = strip_topic_suffix(&artist);
    let dur_text = extract_yt_text(item.get("lengthText")).trim().to_string();
    let dur_sec = item
        .get("lengthSeconds")
        .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
        .unwrap_or_else(|| {
            if dur_text.is_empty() {
                0
            } else {
                parse_duration_str(&dur_text)
            }
        });
    let thumbnail = pick_largest_thumb_from_node(item.get("thumbnail"), Some(video_id));
    Some(PlaylistTrackResult {
        id: video_id.to_string(),
        title,
        artist,
        album: None,
        duration_seconds: dur_sec,
        duration_label: if dur_text.is_empty() {
            format_seconds_label(dur_sec)
        } else {
            dur_text
        },
        thumbnail,
        source: "ytmusic".to_string(),
        is_audio,
    })
}

fn parse_yt_lockup_item(lvm: &serde_json::Value) -> Option<PlaylistTrackResult> {
    if let Some(ctype) = lvm.get("contentType").and_then(|v| v.as_str()) {
        if ctype != "LOCKUP_CONTENT_TYPE_VIDEO" && ctype != "LOCKUP_CONTENT_TYPE_GENERIC_VIDEO" {
            return None;
        }
    }

    let video_id = lvm
        .get("contentId")
        .and_then(|v| v.as_str())
        .filter(|s| is_valid_yt_video_id(s))
        .or_else(|| {
            lvm.get("rendererContext")
                .and_then(|r| r.get("commandContext"))
                .and_then(|c| c.get("onTap"))
                .and_then(|o| o.get("innertubeCommand"))
                .and_then(|i| i.get("watchEndpoint"))
                .and_then(|w| w.get("videoId"))
                .and_then(|v| v.as_str())
                .filter(|s| is_valid_yt_video_id(s))
        })?
        .to_string();

    let lockup_meta = lvm
        .get("metadata")
        .and_then(|m| m.get("lockupMetadataViewModel"));
    let title = extract_yt_text(lockup_meta.and_then(|m| m.get("title")))
        .trim()
        .to_string();
    if title.is_empty() {
        return None;
    }

    let mut artist = String::new();
    if let Some(rows) = lockup_meta
        .and_then(|m| m.get("metadata"))
        .and_then(|m| m.get("contentMetadataViewModel"))
        .and_then(|c| c.get("metadataRows"))
        .and_then(|r| r.as_array())
    {
        for row in rows {
            if let Some(parts) = row.get("metadataParts").and_then(|p| p.as_array()) {
                for part in parts {
                    let cand = extract_yt_text(part.get("text")).trim().to_string();
                    let lower = cand.to_ascii_lowercase();
                    if !cand.is_empty()
                        && !lower.contains("view")
                        && !lower.contains("ago")
                        && !is_duration_token(&cand)
                    {
                        artist = cand;
                        break;
                    }
                }
            }
            if !artist.is_empty() {
                break;
            }
        }
    }
    if artist.is_empty() {
        artist = "Unknown Artist".to_string();
    } else {
        artist = strip_topic_suffix(&artist);
    }

    let tvm = lvm
        .get("contentImage")
        .and_then(|c| c.get("thumbnailViewModel"));
    let mut dur_text = String::new();
    if let Some(overlays) = tvm.and_then(|t| t.get("overlays")).and_then(|o| o.as_array()) {
        for ov in overlays {
            if let Some(badges) = ov
                .get("thumbnailBottomOverlayViewModel")
                .and_then(|b| b.get("badges"))
                .and_then(|a| a.as_array())
            {
                for badge in badges {
                    if let Some(txt) = badge
                        .get("thumbnailBadgeViewModel")
                        .and_then(|b| b.get("text"))
                        .and_then(|t| t.as_str())
                    {
                        if is_duration_token(txt) {
                            dur_text = txt.trim().to_string();
                            break;
                        }
                    }
                }
            }
            if !dur_text.is_empty() {
                break;
            }
        }
    }

    let dur_sec = if dur_text.is_empty() {
        0
    } else {
        parse_duration_str(&dur_text)
    };
    let thumbnail = pick_largest_thumb_from_node(tvm.and_then(|t| t.get("image")), Some(&video_id));

    Some(PlaylistTrackResult {
        id: video_id,
        title,
        artist,
        album: None,
        duration_seconds: dur_sec,
        duration_label: if dur_text.is_empty() {
            format_seconds_label(dur_sec)
        } else {
            dur_text
        },
        thumbnail,
        source: "ytmusic".to_string(),
        is_audio: Some(false),
    })
}

fn find_continuation_token(val: &serde_json::Value) -> Option<String> {
    match val {
        serde_json::Value::Object(map) => {
            if let Some(cmd) = map.get("continuationCommand") {
                if let Some(tok) = cmd.get("token").and_then(|t| t.as_str()) {
                    if !tok.is_empty() {
                        return Some(tok.to_string());
                    }
                }
            }
            if let Some(tok) = map.get("continuation").and_then(|t| t.as_str()) {
                if !tok.is_empty() {
                    return Some(tok.to_string());
                }
            }
            for child in map.values() {
                if let Some(found) = find_continuation_token(child) {
                    return Some(found);
                }
            }
            None
        }
        serde_json::Value::Array(arr) => {
            for item in arr {
                if let Some(found) = find_continuation_token(item) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

fn collect_web_playlist_page(
    yt_data: &serde_json::Value,
    title: &mut String,
    subtitle: &mut String,
    thumbnail: &mut String,
    seen: &mut HashSet<String>,
    tracks: &mut Vec<PlaylistTrackResult>,
) {
    let mut pl_headers = Vec::new();
    collect_objects_by_key(yt_data, "playlistHeaderRenderer", &mut pl_headers);
    for h in pl_headers {
        if title.is_empty() {
            *title = extract_yt_text(h.get("title")).trim().to_string();
        }
        if subtitle.is_empty() {
            let own = extract_yt_text(h.get("ownerText")).trim().to_string();
            let desc = extract_yt_text(h.get("descriptionText")).trim().to_string();
            *subtitle = if !own.is_empty() { own } else { desc };
        }
        if thumbnail.is_empty() {
            let banner = h
                .get("playlistHeaderBanner")
                .and_then(|b| b.get("heroPlaylistThumbnailRenderer"))
                .or_else(|| h.get("thumbnail"));
            *thumbnail = pick_largest_thumb_from_node(banner, None);
        }
    }

    let mut page_headers = Vec::new();
    collect_objects_by_key(yt_data, "pageHeaderRenderer", &mut page_headers);
    for h in page_headers {
        if title.is_empty() {
            if let Some(pt) = h.get("pageTitle").and_then(|v| v.as_str()) {
                *title = pt.trim().to_string();
            }
        }
        if let Some(vm) = h.get("content").and_then(|c| c.get("pageHeaderViewModel")) {
            if title.is_empty() {
                *title = extract_yt_text(
                    vm.get("title")
                        .and_then(|t| t.get("dynamicTextViewModel"))
                        .and_then(|d| d.get("text")),
                )
                .trim()
                .to_string();
            }
            if subtitle.is_empty() {
                if let Some(rows) = vm
                    .get("metadata")
                    .and_then(|m| m.get("contentMetadataViewModel"))
                    .and_then(|c| c.get("metadataRows"))
                    .and_then(|r| r.as_array())
                {
                    for row in rows {
                        if let Some(parts) = row.get("metadataParts").and_then(|p| p.as_array()) {
                            for part in parts {
                                let av = extract_yt_text(
                                    part.get("avatarStack")
                                        .and_then(|a| a.get("avatarStackViewModel"))
                                        .and_then(|s| s.get("text")),
                                );
                                let txt = extract_yt_text(part.get("text"));
                                let picked = if !av.trim().is_empty() { av } else { txt };
                                let trimmed = picked.trim();
                                if !trimmed.is_empty() {
                                    *subtitle = trimmed
                                        .strip_prefix("by ")
                                        .or_else(|| trimmed.strip_prefix("By "))
                                        .unwrap_or(trimmed)
                                        .trim()
                                        .to_string();
                                    break;
                                }
                            }
                        }
                        if !subtitle.is_empty() {
                            break;
                        }
                    }
                }
            }
            if thumbnail.is_empty() {
                let hero = vm
                    .get("heroImage")
                    .and_then(|h| h.get("contentPreviewImageViewModel"))
                    .and_then(|c| c.get("image"));
                *thumbnail = pick_largest_thumb_from_node(hero, None);
            }
        }
    }

    let mut pv_items = Vec::new();
    collect_objects_by_key(yt_data, "playlistVideoRenderer", &mut pv_items);
    for item in pv_items {
        if let Some(parsed) = parse_yt_video_renderer(item) {
            if seen.insert(parsed.id.clone()) {
                tracks.push(parsed);
            }
        }
    }

    let mut lockups = Vec::new();
    collect_objects_by_key(yt_data, "lockupViewModel", &mut lockups);
    for lvm in lockups {
        if let Some(parsed) = parse_yt_lockup_item(lvm) {
            if seen.insert(parsed.id.clone()) {
                tracks.push(parsed);
            }
        }
    }
}

#[tauri::command]
pub async fn vault_fetch_youtube_playlist(
    playlist_id: String,
    _custom_proxy_url: Option<String>,
) -> Result<PlaylistFetchResult, String> {
    let raw_id = validate_playlist_id(playlist_id.trim())?.to_string();
    let clean_id = raw_id
        .strip_prefix("VL")
        .unwrap_or(&raw_id)
        .to_string();
    let browse_id = if raw_id.starts_with("VL") || raw_id.starts_with("MPREb_") {
        raw_id.clone()
    } else {
        format!("VL{clean_id}")
    };

    let client = get_cached_standard_client(18).await?;

    let mut title = String::new();
    let mut subtitle = String::new();
    let mut thumbnail = String::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut tracks: Vec<PlaylistTrackResult> = Vec::new();

    // 1. Direct YouTube Music browse (WEB_REMIX) + continuations
    let ytm_body = serde_json::json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20241120.01.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "browseId": browse_id
    });
    if let Ok(resp) = apply_yt_auth_headers(
        client
            .post("https://music.youtube.com/youtubei/v1/browse?prettyPrint=false")
            .header("Content-Type", "application/json")
            .header("Accept-Language", "en-US,en;q=0.9"),
        "https://music.youtube.com",
        true,
    )
    .json(&ytm_body)
    .send()
    .await
    {
        if resp.status().is_success() {
            if let Ok(mut page_json) = resp.json::<serde_json::Value>().await {
                for key in [
                    "musicResponsiveHeaderRenderer",
                    "musicDetailHeaderRenderer",
                    "musicEditablePlaylistDetailHeaderRenderer",
                ] {
                    let mut hdrs = Vec::new();
                    collect_objects_by_key(&page_json, key, &mut hdrs);
                    for h in hdrs {
                        if title.is_empty() {
                            title = extract_yt_text(h.get("title")).trim().to_string();
                        }
                        if subtitle.is_empty() {
                            let s1 = extract_yt_text(h.get("subtitle")).trim().to_string();
                            let s2 = extract_yt_text(h.get("description")).trim().to_string();
                            let s3 = extract_yt_text(h.get("straplineTextOne")).trim().to_string();
                            subtitle = if !s1.is_empty() {
                                s1
                            } else if !s2.is_empty() {
                                s2
                            } else {
                                s3
                            };
                        }
                        if thumbnail.is_empty() {
                            let th = h.get("thumbnail").or_else(|| h.get("foregroundThumbnail"));
                            thumbnail = pick_largest_thumb_from_node(th, None);
                        }
                    }
                }

                for page_idx in 0..4 {
                    let before = tracks.len();
                    let mut items = Vec::new();
                    collect_objects_by_key(&page_json, "musicResponsiveListItemRenderer", &mut items);
                    for item in items {
                        if let Some(parsed) = parse_ytm_responsive_item(item) {
                            if seen.insert(parsed.id.clone()) {
                                tracks.push(parsed);
                            }
                        }
                    }
                    if tracks.len() == before && page_idx > 0 {
                        break;
                    }
                    if tracks.is_empty() || tracks.len() >= 400 {
                        break;
                    }
                    let Some(cont_tok) = find_continuation_token(&page_json) else {
                        break;
                    };
                    let cont_url = reqwest::Url::parse_with_params(
                        "https://music.youtube.com/youtubei/v1/browse",
                        &[
                            ("prettyPrint", "false"),
                            ("continuation", cont_tok.as_str()),
                            ("ctoken", cont_tok.as_str()),
                            ("type", "next"),
                        ],
                    );
                    let Ok(url) = cont_url else {
                        break;
                    };
                    let cont_body = serde_json::json!({
                        "context": {
                            "client": {
                                "clientName": "WEB_REMIX",
                                "clientVersion": "1.20241120.01.00",
                                "hl": "en",
                                "gl": "US"
                            }
                        }
                    });
                    let Ok(cresp) = apply_yt_auth_headers(
                        client
                            .post(url)
                            .header("Content-Type", "application/json"),
                        "https://music.youtube.com",
                        true,
                    )
                    .json(&cont_body)
                    .send()
                    .await
                    else {
                        break;
                    };
                    if !cresp.status().is_success() {
                        break;
                    }
                    let Ok(next_json) = cresp.json::<serde_json::Value>().await else {
                        break;
                    };
                    page_json = next_json;
                }
            }
        }
    }

    // 2. Standard YouTube WEB browse (handles non-music playlists + modern lockupViewModel)
    if tracks.is_empty() {
        let web_browse_id = if browse_id.starts_with("VL") {
            browse_id.clone()
        } else {
            format!("VL{clean_id}")
        };
        let web_body = serde_json::json!({
            "context": {
                "client": {
                    "clientName": "WEB",
                    "clientVersion": "2.20241120.01.00",
                    "hl": "en",
                    "gl": "US"
                }
            },
            "browseId": web_browse_id
        });
        if let Ok(resp) = apply_yt_auth_headers(
            client
                .post("https://www.youtube.com/youtubei/v1/browse?prettyPrint=false")
                .header("Content-Type", "application/json")
                .header("Accept-Language", "en-US,en;q=0.9"),
            "https://www.youtube.com",
            true,
        )
        .json(&web_body)
        .send()
        .await
        {
            if resp.status().is_success() {
                if let Ok(mut page_json) = resp.json::<serde_json::Value>().await {
                    for page_idx in 0..4 {
                        let before = tracks.len();
                        collect_web_playlist_page(
                            &page_json,
                            &mut title,
                            &mut subtitle,
                            &mut thumbnail,
                            &mut seen,
                            &mut tracks,
                        );
                        if tracks.len() == before && page_idx > 0 {
                            break;
                        }
                        if tracks.is_empty() || tracks.len() >= 400 {
                            break;
                        }
                        let Some(cont_tok) = find_continuation_token(&page_json) else {
                            break;
                        };
                        let cont_body = serde_json::json!({
                            "context": {
                                "client": {
                                    "clientName": "WEB",
                                    "clientVersion": "2.20241120.01.00",
                                    "hl": "en",
                                    "gl": "US"
                                }
                            },
                            "continuation": cont_tok
                        });
                        let Ok(cresp) = apply_yt_auth_headers(
                            client
                                .post("https://www.youtube.com/youtubei/v1/browse?prettyPrint=false")
                                .header("Content-Type", "application/json"),
                            "https://www.youtube.com",
                            true,
                        )
                        .json(&cont_body)
                        .send()
                        .await
                        else {
                            break;
                        };
                        if !cresp.status().is_success() {
                            break;
                        }
                        let Ok(next_json) = cresp.json::<serde_json::Value>().await else {
                            break;
                        };
                        page_json = next_json;
                    }
                }
            }
        }
    }

    // 3. YouTube WEB /youtubei/v1/next (handles RD... Mixes & Radio URLs)
    if tracks.is_empty() {
        let next_body = serde_json::json!({
            "context": {
                "client": {
                    "clientName": "WEB",
                    "clientVersion": "2.20241120.01.00",
                    "hl": "en",
                    "gl": "US"
                }
            },
            "playlistId": clean_id
        });
        if let Ok(resp) = apply_yt_auth_headers(
            client
                .post("https://www.youtube.com/youtubei/v1/next?prettyPrint=false")
                .header("Content-Type", "application/json")
                .header("Accept-Language", "en-US,en;q=0.9"),
            "https://www.youtube.com",
            true,
        )
        .json(&next_body)
        .send()
        .await
        {
            if resp.status().is_success() {
                if let Ok(next_json) = resp.json::<serde_json::Value>().await {
                    let mut panels = Vec::new();
                    collect_objects_by_key(&next_json, "playlistPanelRenderer", &mut panels);
                    for pl in panels {
                        if title.is_empty() {
                            let t = extract_yt_text(pl.get("titleText").or_else(|| pl.get("title")));
                            if !t.trim().is_empty() {
                                title = t.trim().to_string();
                            }
                        }
                        if subtitle.is_empty() {
                            let o = extract_yt_text(pl.get("ownerName"));
                            if !o.trim().is_empty() {
                                subtitle = o.trim().to_string();
                            }
                        }
                    }
                    let mut items = Vec::new();
                    collect_objects_by_key(&next_json, "playlistPanelVideoRenderer", &mut items);
                    for item in items {
                        if let Some(parsed) = parse_yt_video_renderer(item) {
                            if seen.insert(parsed.id.clone()) {
                                tracks.push(parsed);
                            }
                        }
                    }
                }
            }
        }
    }

    // 4. Invidious public API fallback
    if tracks.is_empty() {
        for inv_base in ["https://inv.nadeko.net", "https://yewtu.be"] {
            let endpoint = format!("{inv_base}/api/v1/playlists/{clean_id}");
            let Ok(resp) = client
                .get(&endpoint)
                .header("Accept", "application/json")
                .send()
                .await
            else {
                continue;
            };
            if !resp.status().is_success() {
                continue;
            }
            let Ok(json) = resp.json::<serde_json::Value>().await else {
                continue;
            };
            if title.is_empty() {
                if let Some(t) = json.get("title").and_then(|v| v.as_str()) {
                    title = t.trim().to_string();
                }
            }
            if subtitle.is_empty() {
                if let Some(a) = json.get("author").and_then(|v| v.as_str()) {
                    subtitle = a.trim().to_string();
                }
            }
            if thumbnail.is_empty() {
                if let Some(pt) = json.get("playlistThumbnail").and_then(|v| v.as_str()) {
                    thumbnail = upgrade_playlist_thumb(pt, None);
                }
            }
            if let Some(videos) = json.get("videos").and_then(|v| v.as_array()) {
                for v in videos {
                    let Some(vid) = v.get("videoId").and_then(|x| x.as_str()) else {
                        continue;
                    };
                    if !is_valid_yt_video_id(vid) || !seen.insert(vid.to_string()) {
                        continue;
                    }
                    let dur_sec = v.get("lengthSeconds").and_then(|x| x.as_u64()).unwrap_or(0);
                    let raw_thumb = v
                        .get("videoThumbnails")
                        .and_then(|a| a.as_array())
                        .and_then(|arr| {
                            arr.iter()
                                .filter_map(|t| t.get("url").and_then(|u| u.as_str()))
                                .find(|u| u.starts_with("https://"))
                        })
                        .unwrap_or("");
                    tracks.push(PlaylistTrackResult {
                        id: vid.to_string(),
                        title: v
                            .get("title")
                            .and_then(|x| x.as_str())
                            .unwrap_or("Untitled Track")
                            .trim()
                            .to_string(),
                        artist: v
                            .get("author")
                            .and_then(|x| x.as_str())
                            .unwrap_or("Unknown Artist")
                            .trim()
                            .to_string(),
                        album: None,
                        duration_seconds: dur_sec,
                        duration_label: format_seconds_label(dur_sec),
                        thumbnail: upgrade_playlist_thumb(raw_thumb, Some(vid)),
                        source: "ytmusic".to_string(),
                        is_audio: None,
                    });
                }
            }
            if !tracks.is_empty() {
                break;
            }
        }
    }

    if tracks.is_empty() {
        return Err("No playable tracks found in that YouTube playlist. Make sure it is public or unlisted.".into());
    }

    if thumbnail.is_empty() {
        if let Some(first) = tracks.first() {
            thumbnail = first.thumbnail.clone();
        }
    }

    Ok(PlaylistFetchResult {
        id: clean_id,
        title: if title.is_empty() {
            "YouTube Playlist".to_string()
        } else {
            title
        },
        subtitle: if subtitle.is_empty() {
            "Imported from YouTube".to_string()
        } else {
            subtitle
        },
        thumbnail,
        tracks,
    })
}

fn extract_video_id_from_url(url_str: &str) -> Option<String> {
    if let Some(pos) = url_str.find("v=") {
        let rest = &url_str[pos + 2..];
        let cand: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        if is_valid_yt_video_id(&cand) {
            return Some(cand);
        }
    }
    None
}

#[tauri::command]
pub async fn vault_fetch_queue_suggestions(
    video_id: String,
    title: Option<String>,
    artist: Option<String>,
    _custom_proxy_url: Option<String>,
) -> Result<Vec<PlaylistTrackResult>, String> {
    let clean_id = video_id.trim();
    if !is_valid_yt_video_id(clean_id) {
        return Err("Invalid video ID".into());
    }

    let client = get_cached_standard_client(12).await?;
    let mut seen: HashSet<String> = HashSet::new();
    seen.insert(clean_id.to_string());
    let mut tracks: Vec<PlaylistTrackResult> = Vec::new();

    // 1. YouTube Music WEB_REMIX /youtubei/v1/next (Up Next / Radio queue: RDAMVM + videoId)
    let ytm_body = serde_json::json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20241120.01.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "videoId": clean_id,
        "playlistId": format!("RDAMVM{clean_id}"),
        "isAudioOnly": true
    });
    if let Ok(resp) = apply_yt_auth_headers(
        client
            .post("https://music.youtube.com/youtubei/v1/next?prettyPrint=false")
            .header("Content-Type", "application/json")
            .header("Accept-Language", "en-US,en;q=0.9"),
        "https://music.youtube.com",
        true,
    )
    .json(&ytm_body)
    .send()
    .await
    {
        if resp.status().is_success() {
            if let Ok(next_json) = resp.json::<serde_json::Value>().await {
                let mut items = Vec::new();
                collect_objects_by_key(&next_json, "playlistPanelVideoRenderer", &mut items);
                for item in items {
                    if let Some(parsed) = parse_yt_video_renderer(item) {
                        if seen.insert(parsed.id.clone()) {
                            tracks.push(parsed);
                        }
                    }
                }
            }
        }
    }

    // 2. Standard YouTube WEB /youtubei/v1/next (handles non-music videos & RD + videoId mixes)
    if tracks.is_empty() {
        let web_body = serde_json::json!({
            "context": {
                "client": {
                    "clientName": "WEB",
                    "clientVersion": "2.20241120.01.00",
                    "hl": "en",
                    "gl": "US"
                }
            },
            "videoId": clean_id,
            "playlistId": format!("RD{clean_id}")
        });
        if let Ok(resp) = apply_yt_auth_headers(
            client
                .post("https://www.youtube.com/youtubei/v1/next?prettyPrint=false")
                .header("Content-Type", "application/json")
                .header("Accept-Language", "en-US,en;q=0.9"),
            "https://www.youtube.com",
            true,
        )
        .json(&web_body)
        .send()
        .await
        {
            if resp.status().is_success() {
                if let Ok(next_json) = resp.json::<serde_json::Value>().await {
                    for key in ["playlistPanelVideoRenderer", "compactVideoRenderer"] {
                        let mut items = Vec::new();
                        collect_objects_by_key(&next_json, key, &mut items);
                        for item in items {
                            if let Some(parsed) = parse_yt_video_renderer(item) {
                                if seen.insert(parsed.id.clone()) {
                                    tracks.push(parsed);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Piped public mirrors /streams/{id} relatedStreams fallback
    if tracks.is_empty() {
        for mirror in [
            "https://api.piped.private.coffee",
            "https://pipedapi.adminforge.de",
            "https://pipedapi.kavin.rocks",
        ] {
            let endpoint = format!("{mirror}/streams/{clean_id}");
            let Ok(resp) = client
                .get(&endpoint)
                .header("Accept", "application/json")
                .send()
                .await
            else {
                continue;
            };
            if !resp.status().is_success() {
                continue;
            }
            let Ok(json) = resp.json::<serde_json::Value>().await else {
                continue;
            };
            if let Some(related) = json.get("relatedStreams").and_then(|v| v.as_array()) {
                for item in related {
                    let stype = item.get("type").and_then(|v| v.as_str()).unwrap_or("stream");
                    if stype != "stream" {
                        continue;
                    }
                    let Some(url_str) = item.get("url").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let Some(vid) = extract_video_id_from_url(url_str) else {
                        continue;
                    };
                    if !is_valid_yt_video_id(&vid) || !seen.insert(vid.clone()) {
                        continue;
                    }
                    let dur_sec = item.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
                    let raw_thumb = item.get("thumbnail").and_then(|v| v.as_str()).unwrap_or("");
                    tracks.push(PlaylistTrackResult {
                        id: vid.clone(),
                        title: item
                            .get("title")
                            .and_then(|v| v.as_str())
                            .unwrap_or("Untitled Track")
                            .trim()
                            .to_string(),
                        artist: item
                            .get("uploaderName")
                            .and_then(|v| v.as_str())
                            .unwrap_or("Unknown Artist")
                            .trim()
                            .to_string(),
                        album: None,
                        duration_seconds: dur_sec,
                        duration_label: format_seconds_label(dur_sec),
                        thumbnail: upgrade_playlist_thumb(raw_thumb, Some(&vid)),
                        source: "newpipe".to_string(),
                        is_audio: None,
                    });
                }
            }
            if !tracks.is_empty() {
                break;
            }
        }
    }

    if tracks.len() < 15 {
        let clean_artist_str = artist
            .as_deref()
            .map(clean_artist_lookup_name)
            .unwrap_or_default();
        let query_str = if !clean_artist_str.is_empty() {
            clean_artist_str
        } else {
            title
                .as_deref()
                .map(strip_video_title_tags)
                .unwrap_or_default()
        };
        if !query_str.is_empty() {
            let (song_tracks, _, _) = execute_ytm_search_json(&client, &query_str, "songs").await;
            for mut t in song_tracks {
                if t.is_audio.is_none() {
                    t.is_audio = Some(true);
                }
                if seen.insert(t.id.clone()) {
                    tracks.push(t);
                }
            }
        }
    }

    tracks.truncate(25);
    Ok(tracks)
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct HomePlaylistSummary {
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub thumbnail: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct HomePlaylistRow {
    pub id: String,
    pub title: String,
    pub items: Vec<HomePlaylistSummary>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct HomeFeedResult {
    pub tracks: Vec<PlaylistTrackResult>,
    pub playlists: Vec<HomePlaylistSummary>,
    pub playlist_rows: Vec<HomePlaylistRow>,
    pub has_more: bool,
    pub source: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ArtistSummaryResult {
    pub id: String,
    pub name: String,
    pub thumbnail: String,
    pub subscriber_text: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SearchResult {
    pub tracks: Vec<PlaylistTrackResult>,
    pub playlists: Vec<HomePlaylistSummary>,
    pub artists: Vec<ArtistSummaryResult>,
    pub source: String,
}

async fn fetch_ytm_browse_json(
    client: &reqwest::Client,
    browse_id: &str,
    params: Option<&str>,
) -> Option<serde_json::Value> {
    let mut body = serde_json::json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20241120.01.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "browseId": browse_id
    });
    if let Some(p) = params {
        if let Some(map) = body.as_object_mut() {
            map.insert("params".into(), serde_json::json!(p));
        }
    }
    let resp = apply_yt_auth_headers(
        client
            .post("https://music.youtube.com/youtubei/v1/browse?prettyPrint=false")
            .header("Content-Type", "application/json")
            .header("Accept-Language", "en-US,en;q=0.9"),
        "https://music.youtube.com",
        true,
    )
    .json(&body)
    .send()
    .await
    .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.json::<serde_json::Value>().await.ok()
}

fn parse_two_row_playlist(item: &serde_json::Value) -> Option<HomePlaylistSummary> {
    let nav = item.get("navigationEndpoint")?;
    let watch_pl_id = nav
        .get("watchPlaylistEndpoint")
        .and_then(|w| w.get("playlistId"))
        .and_then(|v| v.as_str());
    let browse_id = nav
        .get("browseEndpoint")
        .and_then(|b| b.get("browseId"))
        .and_then(|v| v.as_str());

    let raw_id = if let Some(wp) = watch_pl_id {
        wp
    } else if let Some(bid) = browse_id {
        if bid.starts_with("VL")
            || bid.starts_with("PL")
            || bid.starts_with("RD")
            || bid.starts_with("OLAK5uy_")
            || bid.starts_with("MPREb_")
        {
            bid
        } else {
            return None;
        }
    } else {
        return None;
    };

    if validate_playlist_id(raw_id).is_err() {
        return None;
    }

    let title = extract_yt_text(item.get("title")).trim().to_string();
    let subtitle = extract_yt_text(item.get("subtitle")).trim().to_string();
    let thumbnail = pick_largest_thumb_from_node(item.get("thumbnailRenderer"), None);
    if title.is_empty() || thumbnail.is_empty() {
        return None;
    }

    Some(HomePlaylistSummary {
        id: raw_id.to_string(),
        title,
        subtitle: if subtitle.is_empty() {
            "YouTube Music Collection".to_string()
        } else {
            subtitle
        },
        thumbnail,
    })
}

fn extract_named_playlist_rows(pages: &[&serde_json::Value]) -> Vec<HomePlaylistRow> {
    let mut order: Vec<String> = Vec::new();
    let mut row_map: HashMap<String, (String, HashSet<String>, Vec<HomePlaylistSummary>)> =
        HashMap::new();

    for page in pages {
        let mut shelves = Vec::new();
        collect_objects_by_key(page, "musicCarouselShelfRenderer", &mut shelves);
        for shelf in shelves {
            let shelf_title = extract_yt_text(
                shelf
                    .get("header")
                    .and_then(|h| h.get("musicCarouselShelfBasicHeaderRenderer"))
                    .and_then(|r| r.get("title")),
            )
            .trim()
            .to_string();
            if shelf_title.is_empty() {
                continue;
            }
            let normalized_shelf_title = shelf_title
                .to_ascii_lowercase()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            if normalized_shelf_title.contains("curated playlist")
                || normalized_shelf_title.contains("community playlist")
            {
                continue;
            }
            let Some(contents) = shelf.get("contents").and_then(|c| c.as_array()) else {
                continue;
            };
            if contents.is_empty()
                || contents
                    .iter()
                    .all(|c| c.get("musicNavigationButtonRenderer").is_some())
            {
                continue;
            }

            let mut parsed_items: Vec<HomePlaylistSummary> = Vec::new();
            for c in contents {
                if let Some(two_row) = c.get("musicTwoRowItemRenderer") {
                    if let Some(pl) = parse_two_row_playlist(two_row) {
                        parsed_items.push(pl);
                    }
                }
            }
            if parsed_items.is_empty() {
                continue;
            }

            let key = shelf_title.to_ascii_lowercase();
            if !row_map.contains_key(&key) {
                order.push(key.clone());
                row_map.insert(
                    key.clone(),
                    (shelf_title.clone(), HashSet::new(), Vec::new()),
                );
            }
            if let Some((_, seen_ids, items)) = row_map.get_mut(&key) {
                for pl in parsed_items {
                    if seen_ids.insert(pl.id.clone()) {
                        items.push(pl);
                    }
                }
            }
        }
    }

    order
        .into_iter()
        .filter_map(|key| {
            row_map.remove(&key).map(|(title, _, items)| {
                let slug: String = key
                    .chars()
                    .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                    .collect();
                HomePlaylistRow {
                    id: format!("row-{slug}"),
                    title,
                    items,
                }
            })
        })
        .collect()
}

#[tauri::command]
pub async fn vault_fetch_home_feed(
    batch: Option<u32>,
    preset: Option<String>,
    _custom_proxy_url: Option<String>,
    force_refresh: Option<bool>,
) -> Result<HomeFeedResult, String> {
    let batch_num = batch.unwrap_or(1);
    let preset_val = preset.unwrap_or_else(|| "auto".to_string());
    let bypass_cache = force_refresh.unwrap_or(false);
    let cache_key = format!("{batch_num}:{preset_val}");
    let home_cache = HOME_FEED_CACHE.get_or_init(|| tokio::sync::RwLock::new(HashMap::new()));

    if !bypass_cache {
        let now = now_millis();
        let guard = home_cache.read().await;
        if let Some((cached, created_ms)) = guard.get(&cache_key) {
            if now.saturating_sub(*created_ms) < 180_000 {
                let mut cloned = cached.clone();
                if cloned.tracks.len() > 1 {
                    for i in (1..cloned.tracks.len()).rev() {
                        let j = (OsRng.next_u64() as usize) % (i + 1);
                        cloned.tracks.swap(i, j);
                    }
                }
                return Ok(cloned);
            }
        }
    }

    let client = get_cached_standard_client(6).await?;

    let mut tracks: Vec<PlaylistTrackResult> = Vec::new();
    let mut seen_tracks: HashSet<String> = HashSet::new();
    let mut playlist_rows: Vec<HomePlaylistRow> = Vec::new();
    let mut any_ytm_ok = false;

    if batch_num <= 1 {
        let (top_opt, moods_opt, charts_opt, fallback_pl_opt) = tokio::join!(
            fetch_ytm_browse_json(&client, "VLPL4fGSI1pDJn61unMfmrUSz68RT8IFFnks", None),
            fetch_ytm_browse_json(&client, "FEmusic_moods_and_genres", None),
            fetch_ytm_browse_json(&client, "FEmusic_charts", None),
            fetch_ytm_browse_json(&client, "VLOLAK5uy_kNWGJvgWVqlt5LsFDL9Sdluly4M8TvGkM", None),
        );

        any_ytm_ok = top_opt.is_some()
            || moods_opt.is_some()
            || charts_opt.is_some()
            || fallback_pl_opt.is_some();

        let charts_extra_page = charts_opt.unwrap_or(serde_json::Value::Null);
        let viral_extra_page = fallback_pl_opt.unwrap_or(serde_json::Value::Null);

        let mut us_top_page = top_opt.unwrap_or(serde_json::Value::Null);
        let mut chart_nodes = Vec::new();
        collect_objects_by_key(
            &us_top_page,
            "musicResponsiveListItemRenderer",
            &mut chart_nodes,
        );
        if chart_nodes.is_empty() {
            let mut cn = Vec::new();
            collect_objects_by_key(&charts_extra_page, "musicResponsiveListItemRenderer", &mut cn);
            if !cn.is_empty() {
                us_top_page = charts_extra_page.clone();
            } else if !viral_extra_page.is_null() {
                us_top_page = viral_extra_page.clone();
            }
        }

        let moods_page = moods_opt.unwrap_or(serde_json::Value::Null);
        let mut nav_buttons = Vec::new();
        collect_objects_by_key(&moods_page, "musicNavigationButtonRenderer", &mut nav_buttons);

        let normalize_cat = |s: &str| -> String {
            s.to_ascii_lowercase()
                .replace('&', " and ")
                .replace('-', " ")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        };

        let find_category_params = |targets: &[&str]| -> Option<String> {
            let norm_targets: Vec<String> = targets.iter().map(|t| normalize_cat(t)).collect();
            for target in &norm_targets {
                if let Some(p) = nav_buttons.iter().find_map(|b| {
                    let txt = normalize_cat(&extract_yt_text(b.get("buttonText")));
                    if txt == *target {
                        b.get("clickCommand")
                            .and_then(|c| c.get("browseEndpoint"))
                            .and_then(|e| e.get("params"))
                            .and_then(|p| p.as_str())
                            .map(|s| s.to_string())
                    } else {
                        None
                    }
                }) {
                    return Some(p);
                }
            }
            for target in &norm_targets {
                if let Some(p) = nav_buttons.iter().find_map(|b| {
                    let txt = normalize_cat(&extract_yt_text(b.get("buttonText")));
                    if txt.contains(target.as_str()) || target.contains(txt.as_str()) {
                        b.get("clickCommand")
                            .and_then(|c| c.get("browseEndpoint"))
                            .and_then(|e| e.get("params"))
                            .and_then(|p| p.as_str())
                            .map(|s| s.to_string())
                    } else {
                        None
                    }
                }) {
                    return Some(p);
                }
            }
            None
        };

        let pop_params = find_category_params(&["Pop", "Top Pop"]);
        let chill_params = find_category_params(&["Chill", "R&B & soul", "R&B"]);

        let (pop_opt, chill_opt) = if any_ytm_ok {
            tokio::join!(
                async {
                    match pop_params.as_deref() {
                        Some(p) => {
                            fetch_ytm_browse_json(&client, "FEmusic_moods_and_genres_category", Some(p))
                                .await
                        }
                        None => None,
                    }
                },
                async {
                    match chill_params.as_deref() {
                        Some(p) => {
                            fetch_ytm_browse_json(&client, "FEmusic_moods_and_genres_category", Some(p))
                                .await
                        }
                        None => None,
                    }
                }
            )
        } else {
            (None, None)
        };

        let pop_page = pop_opt.unwrap_or(serde_json::Value::Null);
        let chill_page = chill_opt.unwrap_or(serde_json::Value::Null);

        let mut used_titles: HashSet<String> = HashSet::new();

        let pop_rows = extract_named_playlist_rows(&[&pop_page]);
        if let Some(pop_feat) = pop_rows
            .iter()
            .find(|r| r.title.to_ascii_lowercase().contains("featured"))
            .or_else(|| pop_rows.first())
        {
            if !pop_feat.items.is_empty() {
                used_titles.insert(pop_feat.title.to_ascii_lowercase());
                playlist_rows.push(HomePlaylistRow {
                    id: "row-pop-hits".to_string(),
                    title: "Pop Hits".to_string(),
                    items: pop_feat.items.clone(),
                });
            }
        }

        let chill_rows = extract_named_playlist_rows(&[&chill_page]);
        if let Some(rnb_row) = chill_rows
            .iter()
            .find(|r| r.title.to_ascii_lowercase().contains("r&b"))
            .or_else(|| {
                chill_rows
                    .iter()
                    .find(|r| r.title.to_ascii_lowercase().contains("soul"))
            })
            .or_else(|| chill_rows.first())
        {
            if !rnb_row.items.is_empty() {
                used_titles.insert(rnb_row.title.to_ascii_lowercase());
                playlist_rows.push(HomePlaylistRow {
                    id: "row-feel-good-rnb".to_string(),
                    title: "Feel-Good R&B".to_string(),
                    items: rnb_row.items.clone(),
                });
            }
        }

        if any_ytm_ok && playlist_rows.len() < 2 {
            let top_rows = extract_named_playlist_rows(&[&us_top_page]);
            for cand in pop_rows
                .into_iter()
                .chain(chill_rows)
                .chain(top_rows)
            {
                if playlist_rows.len() >= 2 {
                    break;
                }
                let norm = cand.title.to_ascii_lowercase();
                if !used_titles.contains(&norm) && !cand.items.is_empty() {
                    used_titles.insert(norm);
                    playlist_rows.push(cand);
                }
            }
        }

        // Backfill missing curated playlist rows directly via YouTube Music playlist search
        if any_ytm_ok && playlist_rows.len() < 2 {
            let existing_ids: HashSet<String> = playlist_rows.iter().map(|r| r.id.clone()).collect();
            let queries: Vec<(&str, &str, &str)> = [
                ("row-pop-hits", "Pop Hits", "top pop hits playlist"),
                ("row-feel-good-rnb", "Feel-Good R&B", "feel good r&b chill playlist"),
            ]
            .into_iter()
            .filter(|(rid, _, _)| !existing_ids.contains(*rid))
            .take(2 - playlist_rows.len())
            .collect();

            if !queries.is_empty() {
                let mut futs = Vec::with_capacity(queries.len());
                for (rid, rtitle, rquery) in queries {
                    let c = client.clone();
                    futs.push(async move {
                        let (_, pls, _) = execute_ytm_search_json(&c, rquery, "playlists").await;
                        (rid, rtitle, pls)
                    });
                }
                let results = futures_util_or_join_search(futs).await;
                for (rid, rtitle, mut pls) in results {
                    if !pls.is_empty() && playlist_rows.len() < 2 {
                        pls.truncate(16);
                        playlist_rows.push(HomePlaylistRow {
                            id: rid.to_string(),
                            title: rtitle.to_string(),
                            items: pls,
                        });
                    }
                }
            }
        }

        let home_pages = [
            &us_top_page,
            &charts_extra_page,
            &viral_extra_page,
            &pop_page,
            &chill_page,
        ];
        for page in &home_pages {
            let mut nodes = Vec::new();
            collect_objects_by_key(page, "musicResponsiveListItemRenderer", &mut nodes);
            for node in nodes {
                if let Some(parsed) = parse_ytm_responsive_item(node) {
                    if parsed.duration_seconds > 0
                        && parsed.is_audio == Some(true)
                        && !has_video_title_marker(&parsed.title)
                        && seen_tracks.insert(parsed.id.clone())
                    {
                        tracks.push(parsed);
                    }
                }
            }
        }
        // Extract untagged (non-video) tracks from already-fetched pages before triggering extra playlist round trips
        if tracks.len() < 20 {
            for page in &home_pages {
                let mut nodes = Vec::new();
                collect_objects_by_key(page, "musicResponsiveListItemRenderer", &mut nodes);
                for node in nodes {
                    if let Some(mut parsed) = parse_ytm_responsive_item(node) {
                        if parsed.duration_seconds > 0
                            && parsed.is_audio != Some(false)
                            && !has_video_title_marker(&parsed.title)
                            && seen_tracks.insert(parsed.id.clone())
                        {
                            if parsed.is_audio.is_none() {
                                parsed.is_audio = Some(true);
                            }
                            tracks.push(parsed);
                        }
                    }
                }
            }
        }
        if any_ytm_ok && tracks.len() < 15 {
            let mut extra_pls: Vec<String> = Vec::new();
            for row in &playlist_rows {
                for pl in row.items.iter().take(2) {
                    if pl.id.starts_with("VL") && !extra_pls.contains(&pl.id) {
                        extra_pls.push(pl.id.clone());
                        if extra_pls.len() >= 2 {
                            break;
                        }
                    }
                }
                if extra_pls.len() >= 2 {
                    break;
                }
            }
            if !extra_pls.is_empty() {
                let pl0 = extra_pls.first().cloned();
                let pl1 = extra_pls.get(1).cloned();
                let (p0, p1) = tokio::join!(
                    async {
                        match pl0.as_deref() {
                            Some(id) => fetch_ytm_browse_json(&client, id, None).await,
                            None => None,
                        }
                    },
                    async {
                        match pl1.as_deref() {
                            Some(id) => fetch_ytm_browse_json(&client, id, None).await,
                            None => None,
                        }
                    }
                );
                for pl_page in [p0, p1].into_iter().flatten() {
                    let mut nodes = Vec::new();
                    collect_objects_by_key(&pl_page, "musicResponsiveListItemRenderer", &mut nodes);
                    for node in nodes {
                        if let Some(mut parsed) = parse_ytm_responsive_item(node) {
                            if parsed.duration_seconds > 0
                                && parsed.is_audio != Some(false)
                                && !has_video_title_marker(&parsed.title)
                                && seen_tracks.insert(parsed.id.clone())
                            {
                                if parsed.is_audio.is_none() {
                                    parsed.is_audio = Some(true);
                                }
                                tracks.push(parsed);
                            }
                        }
                    }
                }
            }
        }
    } else if let Some(page) =
        fetch_ytm_browse_json(&client, "VLOLAK5uy_kNWGJvgWVqlt5LsFDL9Sdluly4M8TvGkM", None).await
    {
        any_ytm_ok = true;
        let mut nodes = Vec::new();
        collect_objects_by_key(&page, "musicResponsiveListItemRenderer", &mut nodes);
        for node in nodes {
            if let Some(parsed) = parse_ytm_responsive_item(node) {
                if parsed.duration_seconds > 0
                    && parsed.is_audio == Some(true)
                    && !has_video_title_marker(&parsed.title)
                    && seen_tracks.insert(parsed.id.clone())
                {
                    tracks.push(parsed);
                }
            }
        }
    }

    // Fast concurrent music-only Piped fallback for tracks & playlists when primary source came back thin
    let need_piped_tracks = tracks.len() < 15;
    let need_piped_playlists = batch_num <= 1 && playlist_rows.is_empty();
    if need_piped_tracks || need_piped_playlists {
        let piped_client = get_cached_standard_client(4)
            .await
            .unwrap_or_else(|_| client.clone());
        let queries = [
            "Top+Hits+Music",
            "Trending+Music+Hits",
            "Global+Top+Songs",
            "Popular+Music+Hits",
        ];
        let picked_query = queries[(OsRng.next_u32() as usize) % queries.len()];
        for node in piped_nodes_for_preset(&preset_val) {
            let need_songs_now = tracks.len() < 15;
            let need_pls_now = batch_num <= 1 && playlist_rows.is_empty();
            if !need_songs_now && !need_pls_now {
                break;
            }
            let songs_url = format!("{node}/search?q={picked_query}&filter=music_songs");
            let pls_url = format!("{node}/search?q=top+music+hits&filter=music_playlists");
            let (songs_resp_opt, pls_resp_opt) = tokio::join!(
                async {
                    if !need_songs_now {
                        return None;
                    }
                    let resp = piped_client
                        .get(&songs_url)
                        .header("Accept", "application/json")
                        .send()
                        .await
                        .ok()?;
                    if !resp.status().is_success() {
                        return None;
                    }
                    resp.json::<serde_json::Value>().await.ok()
                },
                async {
                    if !need_pls_now {
                        return None;
                    }
                    let resp = piped_client
                        .get(&pls_url)
                        .header("Accept", "application/json")
                        .send()
                        .await
                        .ok()?;
                    if !resp.status().is_success() {
                        return None;
                    }
                    resp.json::<serde_json::Value>().await.ok()
                }
            );

            if let Some(json) = songs_resp_opt {
                if let Some(items) = json.get("items").and_then(|v| v.as_array()) {
                    for item in items {
                        if let Some(item_type) = item.get("type").and_then(|v| v.as_str()) {
                            if item_type != "stream" {
                                continue;
                            }
                        }
                        let Some(url_str) = item.get("url").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        let Some(vid) = extract_video_id_from_url(url_str) else {
                            continue;
                        };
                        let dur_sec = item.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
                        if dur_sec == 0 || !seen_tracks.insert(vid.clone()) {
                            continue;
                        }
                        let raw_thumb = item
                            .get("thumbnail")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        tracks.push(PlaylistTrackResult {
                            id: vid.clone(),
                            title: item
                                .get("title")
                                .and_then(|v| v.as_str())
                                .unwrap_or("Untitled")
                                .trim()
                                .to_string(),
                            artist: item
                                .get("uploaderName")
                                .and_then(|v| v.as_str())
                                .unwrap_or("Unknown Artist")
                                .trim()
                                .to_string(),
                            album: None,
                            duration_seconds: dur_sec,
                            duration_label: format_seconds_label(dur_sec),
                            thumbnail: upgrade_playlist_thumb(raw_thumb, Some(&vid)),
                            source: "newpipe".to_string(),
                            is_audio: Some(true),
                        });
                    }
                }
            }

            if need_pls_now {
                if let Some(json) = pls_resp_opt {
                    if let Some(items) = json.get("items").and_then(|v| v.as_array()) {
                        let mut row_items: Vec<HomePlaylistSummary> = Vec::new();
                        let mut seen_piped_pl: HashSet<String> = HashSet::new();
                        for item in items {
                            let raw_url = item.get("url").and_then(|v| v.as_str()).unwrap_or("");
                            let pid = if let Some(idx) = raw_url.find("list=") {
                                raw_url[idx + 5..]
                                    .split('&')
                                    .next()
                                    .unwrap_or("")
                                    .trim()
                            } else {
                                raw_url
                                    .trim_start_matches("/playlist/")
                                    .trim()
                            };
                            if pid.is_empty()
                                || validate_playlist_id(pid).is_err()
                                || !seen_piped_pl.insert(pid.to_string())
                            {
                                continue;
                            }
                            let title = item
                                .get("name")
                                .or_else(|| item.get("title"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            if title.is_empty() {
                                continue;
                            }
                            let subtitle = item
                                .get("uploaderName")
                                .and_then(|v| v.as_str())
                                .unwrap_or("Curated Playlist")
                                .trim()
                                .to_string();
                            let raw_thumb =
                                item.get("thumbnail").and_then(|v| v.as_str()).unwrap_or("");
                            row_items.push(HomePlaylistSummary {
                                id: pid.to_string(),
                                title,
                                subtitle,
                                thumbnail: upgrade_playlist_thumb(raw_thumb, None),
                            });
                            if row_items.len() >= 16 {
                                break;
                            }
                        }
                        if !row_items.is_empty() {
                            playlist_rows.push(HomePlaylistRow {
                                id: "row-pop-hits".to_string(),
                                title: "Pop Hits".to_string(),
                                items: row_items,
                            });
                        }
                    }
                }
            }
        }
    }

    if any_ytm_ok && tracks.len() < 15 {
        let (song_hits, _, _) = execute_ytm_search_json(&client, "Top Hits Songs", "songs").await;
        for mut t in song_hits {
            if t.duration_seconds > 0
                && t.is_audio != Some(false)
                && !has_video_title_marker(&t.title)
                && seen_tracks.insert(t.id.clone())
            {
                if t.is_audio.is_none() {
                    t.is_audio = Some(true);
                }
                tracks.push(t);
            }
        }
    }

    if tracks.len() > 1 {
        for i in (1..tracks.len()).rev() {
            let j = (OsRng.next_u64() as usize) % (i + 1);
            tracks.swap(i, j);
        }
    }
    tracks.truncate(48);
    playlist_rows.truncate(4);

    let mut playlists: Vec<HomePlaylistSummary> = Vec::new();
    let mut seen_pl: HashSet<String> = HashSet::new();
    for row in &playlist_rows {
        for pl in &row.items {
            if seen_pl.insert(pl.id.clone()) {
                playlists.push(pl.clone());
            }
        }
    }
    playlists.truncate(96);

    if tracks.is_empty() && playlist_rows.is_empty() {
        return Err("Unable to fetch live music feed".into());
    }

    let result = HomeFeedResult {
        tracks,
        playlists,
        playlist_rows,
        has_more: false,
        source: "ytmusic_native".to_string(),
    };

    {
        let mut guard = home_cache.write().await;
        if guard.len() >= 4 {
            if let Some(oldest) = guard
                .iter()
                .min_by_key(|(_, (_, ts))| *ts)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest);
            }
        }
        guard.insert(cache_key, (result.clone(), now_millis()));
    }

    Ok(result)
}

async fn futures_util_or_join_search<F>(
    futs: Vec<F>,
) -> Vec<(&'static str, &'static str, Vec<HomePlaylistSummary>)>
where
    F: std::future::Future<Output = (&'static str, &'static str, Vec<HomePlaylistSummary>)> + Send + 'static,
{
    let mut handles = Vec::with_capacity(futs.len());
    for fut in futs {
        handles.push(tokio::spawn(fut));
    }
    let mut out = Vec::with_capacity(handles.len());
    for h in handles {
        if let Ok(res) = h.await {
            out.push(res);
        }
    }
    out
}

async fn execute_ytm_search_json(
    client: &reqwest::Client,
    query: &str,
    filter: &str,
) -> (
    Vec<PlaylistTrackResult>,
    Vec<HomePlaylistSummary>,
    Vec<ArtistSummaryResult>,
) {
    let params_val: Option<&str> = match filter {
        "songs" => Some("EgWKAQIIAWoKEAMQBBAJEAoQBQ=="),
        "albums" => Some("EgWKAQIYAWoKEAMQBBAJEAoQBQ=="),
        "playlists" => Some("EgWKAQIoAWoKEAMQBBAJEAoQBQ=="),
        "artists" => Some("EgWKAQIgAWoKEAMQBBAJEAoQBQ=="),
        _ => None,
    };

    let mut body = serde_json::json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20241120.01.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "query": query
    });
    if let Some(p) = params_val {
        if let Some(map) = body.as_object_mut() {
            map.insert("params".into(), serde_json::json!(p));
        }
    }

    let mut tracks = Vec::new();
    let mut playlists = Vec::new();
    let mut artists = Vec::new();

    let Ok(resp) = apply_yt_auth_headers(
        client
            .post("https://music.youtube.com/youtubei/v1/search?prettyPrint=false")
            .header("Content-Type", "application/json")
            .header("Accept-Language", "en-US,en;q=0.9"),
        "https://music.youtube.com",
        true,
    )
    .json(&body)
    .send()
    .await
    else {
        return (tracks, playlists, artists);
    };
    if !resp.status().is_success() {
        return (tracks, playlists, artists);
    }
    let Ok(data) = resp.json::<serde_json::Value>().await else {
        return (tracks, playlists, artists);
    };

    let mut raw_items = Vec::new();
    collect_objects_by_key(&data, "musicResponsiveListItemRenderer", &mut raw_items);

    let mut seen_tracks = HashSet::new();
    let mut seen_playlists = HashSet::new();
    let mut seen_artists = HashSet::new();

    for item in raw_items {
        let browse_ep = item
            .get("navigationEndpoint")
            .and_then(|n| n.get("browseEndpoint"));
        let browse_id = browse_ep
            .and_then(|b| b.get("browseId"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let page_type = browse_ep
            .and_then(|b| b.get("browseEndpointContextSupportedConfigs"))
            .and_then(|c| c.get("browseEndpointContextMusicConfig"))
            .and_then(|m| m.get("pageType"))
            .and_then(|v| v.as_str())
            .unwrap_or("");

        if !browse_id.is_empty()
            && ((browse_id.starts_with("UC") && browse_id.len() >= 12)
                || page_type == "MUSIC_PAGE_TYPE_ARTIST")
        {
            let flex_cols = item.get("flexColumns").and_then(|v| v.as_array());
            let name = strip_topic_suffix(&flex_cols
                .and_then(|c| c.first())
                .and_then(|c| c.get("musicResponsiveListItemFlexColumnRenderer"))
                .and_then(|r| r.get("text"))
                .map(|t| extract_yt_text(Some(t)))
                .unwrap_or_default());
            let raw_sub = flex_cols
                .and_then(|c| c.get(1))
                .and_then(|c| c.get("musicResponsiveListItemFlexColumnRenderer"))
                .and_then(|r| r.get("text"))
                .map(|t| extract_yt_text(Some(t)))
                .unwrap_or_default()
                .trim()
                .to_string();
            let sub_clean = raw_sub
                .trim_start_matches("Artist • ")
                .trim_start_matches("Artist · ")
                .trim_start_matches("Artist - ")
                .trim();
            let subscriber_text = if sub_clean.eq_ignore_ascii_case("artist") || sub_clean.is_empty()
            {
                None
            } else {
                Some(sub_clean.to_string())
            };
            let thumb = pick_largest_thumb_from_node(item.get("thumbnail"), None);
            if !name.is_empty() && seen_artists.insert(browse_id.to_string()) {
                artists.push(ArtistSummaryResult {
                    id: browse_id.to_string(),
                    name,
                    thumbnail: normalize_avatar_url(&thumb),
                    subscriber_text,
                });
            }
            continue;
        }

        if browse_id.starts_with("VL")
            || browse_id.starts_with("PL")
            || browse_id.starts_with("MPREb_")
        {
            if validate_playlist_id(browse_id).is_ok()
                && seen_playlists.insert(browse_id.to_string())
            {
                let flex_cols = item.get("flexColumns").and_then(|v| v.as_array());
                let title = flex_cols
                    .and_then(|c| c.first())
                    .and_then(|c| c.get("musicResponsiveListItemFlexColumnRenderer"))
                    .and_then(|r| r.get("text"))
                    .map(|t| extract_yt_text(Some(t)))
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let subtitle = flex_cols
                    .and_then(|c| c.get(1))
                    .and_then(|c| c.get("musicResponsiveListItemFlexColumnRenderer"))
                    .and_then(|r| r.get("text"))
                    .map(|t| extract_yt_text(Some(t)))
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let thumb = pick_largest_thumb_from_node(item.get("thumbnail"), None);
                if !title.is_empty() {
                    playlists.push(HomePlaylistSummary {
                        id: browse_id.to_string(),
                        title,
                        subtitle: if subtitle.is_empty() {
                            "Playlist".to_string()
                        } else {
                            subtitle
                        },
                        thumbnail: thumb,
                    });
                }
            }
            continue;
        }

        if let Some(mut track) = parse_ytm_responsive_item(item) {
            if filter == "songs" && track.is_audio.is_none() {
                track.is_audio = Some(true);
            }
            if seen_tracks.insert(track.id.clone()) {
                tracks.push(track);
            }
        }
    }

    (tracks, playlists, artists)
}

#[tauri::command]
pub async fn vault_fetch_search(
    query: String,
    filter: Option<String>,
    _custom_proxy_url: Option<String>,
) -> Result<SearchResult, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() || trimmed.len() > 160 {
        return Err("Search query must be between 1 and 160 characters".into());
    }
    let filter_val = filter.unwrap_or_else(|| "all".to_string());
    let client = get_cached_standard_client(12).await?;

    let mut tracks: Vec<PlaylistTrackResult> = Vec::new();
    let playlists: Vec<HomePlaylistSummary>;
    let mut artists: Vec<ArtistSummaryResult> = Vec::new();
    let mut seen_tracks: HashSet<String> = HashSet::new();
    let mut seen_artists: HashSet<String> = HashSet::new();

    if filter_val == "all" {
        let ((s_tracks, _, _), (_, _, a_artists), (g_tracks, g_playlists, g_artists)) = tokio::join!(
            execute_ytm_search_json(&client, trimmed, "songs"),
            execute_ytm_search_json(&client, trimmed, "artists"),
            execute_ytm_search_json(&client, trimmed, "all")
        );
        for t in s_tracks.into_iter().chain(g_tracks) {
            if seen_tracks.insert(t.id.clone()) {
                tracks.push(t);
            }
        }
        playlists = g_playlists;
        for a in a_artists.into_iter().chain(g_artists) {
            if seen_artists.insert(a.id.clone()) {
                artists.push(a);
            }
        }
        let q_lower = trimmed.to_ascii_lowercase();
        artists.sort_by_key(|a| {
            let is_profile = a
                .subscriber_text
                .as_deref()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
                .starts_with("profile");
            let name_lower = strip_topic_suffix(&a.name).to_ascii_lowercase();
            let not_exact = name_lower != q_lower;
            let not_starts = !name_lower.starts_with(&q_lower);
            (is_profile, not_exact, not_starts)
        });
    } else {
        let (t, p, a) = execute_ytm_search_json(&client, trimmed, &filter_val).await;
        tracks = t;
        playlists = p;
        artists = a;
    }

    artists.truncate(8);

    Ok(SearchResult {
        tracks,
        playlists,
        artists,
        source: "ytmusic_native".to_string(),
    })
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ArtistDetailsResult {
    pub id: String,
    pub name: String,
    pub thumbnail: String,
    pub banner_url: String,
    pub description: String,
    pub subscriber_text: String,
    pub top_tracks: Vec<PlaylistTrackResult>,
    pub albums: Vec<HomePlaylistSummary>,
    pub playlists: Vec<HomePlaylistSummary>,
    pub related_artists: Vec<ArtistSummaryResult>,
    pub source: String,
}

#[tauri::command]
pub async fn vault_fetch_artist_details(
    id: Option<String>,
    name: Option<String>,
    _custom_proxy_url: Option<String>,
) -> Result<ArtistDetailsResult, String> {
    let raw_id = id.unwrap_or_default().trim().to_string();
    let raw_name = name.unwrap_or_default().trim().to_string();
    if raw_id.is_empty() && raw_name.is_empty() {
        return Err("Artist id or name is required".into());
    }

    let clean_name = clean_artist_lookup_name(&raw_name);

    let client = get_cached_standard_client(12).await?;

    let mut channel_id = if raw_id.starts_with("UC") && raw_id.len() >= 12 {
        raw_id.clone()
    } else {
        String::new()
    };
    let mut resolved_name = if !clean_name.is_empty() {
        clean_name.clone()
    } else {
        raw_id.clone()
    };
    let mut thumbnail = String::new();
    let mut banner_url = String::new();
    let mut description = String::new();
    let mut subscriber_text = String::new();

    if channel_id.is_empty() && !clean_name.is_empty() {
        let (_, _, ytm_artists) = execute_ytm_search_json(&client, &clean_name, "artists").await;
        if let Some(a) = pick_best_ytm_artist(&ytm_artists, &clean_name) {
            channel_id = a.id.clone();
            if !a.name.is_empty() {
                resolved_name = strip_topic_suffix(&a.name);
            }
            if !a.thumbnail.is_empty() {
                thumbnail = normalize_avatar_url(&a.thumbnail);
            }
            if let Some(ref st) = a.subscriber_text {
                subscriber_text = st.clone();
            }
        }
    }

    let mut top_tracks: Vec<PlaylistTrackResult> = Vec::new();
    let mut track_idx_by_id: HashMap<String, usize> = HashMap::new();
    let mut albums: Vec<HomePlaylistSummary> = Vec::new();
    let mut playlists: Vec<HomePlaylistSummary> = Vec::new();
    let mut seen_playlist_ids: HashSet<String> = HashSet::new();
    let mut related_artists: Vec<ArtistSummaryResult> = Vec::new();
    let mut seen_related_ids: HashSet<String> = HashSet::new();

    let push_track = |t: PlaylistTrackResult,
                      list: &mut Vec<PlaylistTrackResult>,
                      idx_map: &mut HashMap<String, usize>| {
        if !is_valid_yt_video_id(&t.id) {
            return;
        }
        if let Some(&idx) = idx_map.get(&t.id) {
            if list[idx].duration_seconds == 0 && t.duration_seconds > 0 {
                list[idx].duration_seconds = t.duration_seconds;
                list[idx].duration_label = t.duration_label;
            }
            if list[idx].album.is_none() && t.album.is_some() {
                list[idx].album = t.album;
            }
            return;
        }
        idx_map.insert(t.id.clone(), list.len());
        list.push(t);
    };

    let parse_ytm_artist_page =
        |ytm_page: &serde_json::Value,
         current_channel_id: &str,
         resolved_name: &mut String,
         thumbnail: &mut String,
         banner_url: &mut String,
         description: &mut String,
         subscriber_text: &mut String,
         top_tracks: &mut Vec<PlaylistTrackResult>,
         track_idx_by_id: &mut HashMap<String, usize>,
         albums: &mut Vec<HomePlaylistSummary>,
         playlists: &mut Vec<HomePlaylistSummary>,
         seen_playlist_ids: &mut HashSet<String>,
         related_artists: &mut Vec<ArtistSummaryResult>,
         seen_related_ids: &mut HashSet<String>|
         -> Option<String> {
            let mut headers = Vec::new();
            collect_objects_by_key(ytm_page, "musicImmersiveHeaderRenderer", &mut headers);
            collect_objects_by_key(ytm_page, "musicVisualHeaderRenderer", &mut headers);
            collect_objects_by_key(ytm_page, "c4TabbedHeaderRenderer", &mut headers);
            for h in headers {
                let raw_title = strip_topic_suffix(&extract_yt_text(h.get("title")));
                if !raw_title.is_empty() {
                    *resolved_name = raw_title;
                }
                let desc = extract_yt_text(h.get("description")).trim().to_string();
                if !desc.is_empty() && description.is_empty() {
                    *description = desc;
                }
                let banner_node = h
                    .get("thumbnail")
                    .or_else(|| h.get("banner"))
                    .or_else(|| h.get("foregroundThumbnail"))
                    .or_else(|| h.get("avatar"));
                let banner_art = pick_largest_thumb_from_node(banner_node, None);
                if !banner_art.is_empty() && banner_url.is_empty() {
                    *banner_url = banner_art;
                }
                let explicit_avatar_node = h
                    .get("avatar")
                    .or_else(|| h.get("foregroundThumbnail"));
                let explicit_avatar_art = pick_largest_thumb_from_node(explicit_avatar_node, None);
                if !explicit_avatar_art.is_empty() {
                    *thumbnail = normalize_avatar_url(&explicit_avatar_art);
                } else if thumbnail.is_empty() {
                    let fallback_avatar_node = h.get("thumbnail").or_else(|| h.get("banner"));
                    let avatar_art = pick_largest_thumb_from_node(fallback_avatar_node, None);
                    if !avatar_art.is_empty() {
                        *thumbnail = normalize_avatar_url(&avatar_art);
                    }
                }
                let sub_btn = h
                    .get("subscriptionButton")
                    .and_then(|s| s.get("subscribeButtonRenderer"));
                let sub_txt = sub_btn
                    .and_then(|s| {
                        let long = extract_yt_text(s.get("longSubscriberCountText")).trim().to_string();
                        if !long.is_empty() {
                            Some(long)
                        } else {
                            let short = extract_yt_text(s.get("subscriberCountText")).trim().to_string();
                            if !short.is_empty() { Some(short) } else { None }
                        }
                    })
                    .unwrap_or_else(|| extract_yt_text(h.get("subscriberCountText")).trim().to_string());
                if !sub_txt.is_empty() && subscriber_text.is_empty() {
                    *subscriber_text = sub_txt;
                }
            }

            let mut shelves = Vec::new();
            collect_objects_by_key(ytm_page, "musicShelfRenderer", &mut shelves);
            let mut songs_browse_id: Option<String> = None;
            for shelf in shelves {
                let shelf_title = extract_yt_text(shelf.get("title")).trim().to_ascii_lowercase();
                let is_video_shelf = shelf_title.contains("video");
                if !is_video_shelf {
                    if let Some(contents) = shelf.get("contents").and_then(|v| v.as_array()) {
                        for item in contents {
                            if let Some(lr) = item.get("musicResponsiveListItemRenderer") {
                                if let Some(mut parsed) = parse_ytm_responsive_item(lr) {
                                    if parsed.artist == "Unknown Artist" && !resolved_name.is_empty() {
                                        parsed.artist = resolved_name.clone();
                                    }
                                    push_track(parsed, top_tracks, track_idx_by_id);
                                }
                            }
                        }
                    }
                }
                if songs_browse_id.is_none()
                    && (shelf_title.contains("song") || shelf_title == "top songs" || shelf_title.is_empty())
                {
                    if let Some(bid) = shelf
                        .get("bottomEndpoint")
                        .and_then(|b| b.get("browseEndpoint"))
                        .and_then(|e| e.get("browseId"))
                        .and_then(|v| v.as_str())
                    {
                        songs_browse_id = Some(bid.to_string());
                    }
                }
            }

            let mut carousels = Vec::new();
            collect_objects_by_key(ytm_page, "musicCarouselShelfRenderer", &mut carousels);
            for shelf in carousels {
                let shelf_title = extract_yt_text(
                    shelf
                        .get("header")
                        .and_then(|h| h.get("musicCarouselShelfBasicHeaderRenderer"))
                        .and_then(|r| r.get("title")),
                )
                .trim()
                .to_ascii_lowercase();
                let Some(contents) = shelf.get("contents").and_then(|v| v.as_array()) else {
                    continue;
                };
                for c in contents {
                    let Some(two_row) = c.get("musicTwoRowItemRenderer") else {
                        continue;
                    };
                    let browse_id = two_row
                        .get("navigationEndpoint")
                        .and_then(|n| n.get("browseEndpoint"))
                        .and_then(|b| b.get("browseId"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");

                    if browse_id.starts_with("UC") && browse_id.len() >= 12 {
                        if browse_id != current_channel_id && seen_related_ids.insert(browse_id.to_string()) {
                            let ra_name = strip_topic_suffix(&extract_yt_text(two_row.get("title")));
                            let ra_thumb = normalize_avatar_url(&pick_largest_thumb_from_node(
                                two_row.get("thumbnailRenderer"),
                                None,
                            ));
                            let ra_sub = extract_yt_text(two_row.get("subtitle")).trim().to_string();
                            if !ra_name.is_empty() {
                                related_artists.push(ArtistSummaryResult {
                                    id: browse_id.to_string(),
                                    name: ra_name,
                                    thumbnail: ra_thumb,
                                    subscriber_text: if ra_sub.is_empty() { None } else { Some(ra_sub) },
                                });
                            }
                        }
                        continue;
                    }

                    if let Some(pl) = parse_two_row_playlist(two_row) {
                        if seen_playlist_ids.insert(pl.id.clone()) {
                            let is_album = pl.id.starts_with("MPREb_")
                                || pl.id.starts_with("OLAK5uy_")
                                || shelf_title.contains("album")
                                || shelf_title.contains("single");
                            if is_album {
                                albums.push(pl);
                            } else {
                                playlists.push(pl);
                            }
                        }
                    }
                }
            }

            songs_browse_id
        };

    let mut songs_browse_id: Option<String> = None;
    if !channel_id.is_empty() {
        if let Some(ytm_page) = fetch_ytm_browse_json(&client, &channel_id, None).await {
            songs_browse_id = parse_ytm_artist_page(
                &ytm_page,
                &channel_id,
                &mut resolved_name,
                &mut thumbnail,
                &mut banner_url,
                &mut description,
                &mut subscriber_text,
                &mut top_tracks,
                &mut track_idx_by_id,
                &mut albums,
                &mut playlists,
                &mut seen_playlist_ids,
                &mut related_artists,
                &mut seen_related_ids,
            );
        }
    }

    // If caller passed a non-YTMusic UC channel ID (such as a Topic channel) that lacks Albums/Playlists/Related Artists,
    // resolve the official YouTube Music artist channel by name and browse it too.
    if albums.is_empty() && playlists.is_empty() && related_artists.is_empty() && !resolved_name.is_empty() {
        let (_, _, ytm_artists) = execute_ytm_search_json(&client, &resolved_name, "artists").await;
        if let Some(a) = pick_best_ytm_artist(&ytm_artists, &resolved_name) {
            if a.id != channel_id {
                channel_id = a.id.clone();
                if !a.name.is_empty() {
                    resolved_name = strip_topic_suffix(&a.name);
                }
                if !a.thumbnail.is_empty() {
                    thumbnail = normalize_avatar_url(&a.thumbnail);
                }
                if subscriber_text.is_empty() {
                    if let Some(ref st) = a.subscriber_text {
                        subscriber_text = st.clone();
                    }
                }
                if let Some(ytm_page) = fetch_ytm_browse_json(&client, &channel_id, None).await {
                    let sbid = parse_ytm_artist_page(
                        &ytm_page,
                        &channel_id,
                        &mut resolved_name,
                        &mut thumbnail,
                        &mut banner_url,
                        &mut description,
                        &mut subscriber_text,
                        &mut top_tracks,
                        &mut track_idx_by_id,
                        &mut albums,
                        &mut playlists,
                        &mut seen_playlist_ids,
                        &mut related_artists,
                        &mut seen_related_ids,
                    );
                    if songs_browse_id.is_none() {
                        songs_browse_id = sbid;
                    }
                }
            }
        }
    }

    let has_missing_durations = top_tracks.iter().any(|t| t.duration_seconds == 0);
    if let Some(sbid) = songs_browse_id {
        if top_tracks.len() < 20 || has_missing_durations {
            if let Some(songs_page) = fetch_ytm_browse_json(&client, &sbid, None).await {
                let mut nodes = Vec::new();
                collect_objects_by_key(&songs_page, "musicResponsiveListItemRenderer", &mut nodes);
                for lr in nodes {
                    if let Some(mut parsed) = parse_ytm_responsive_item(lr) {
                        if parsed.artist == "Unknown Artist" && !resolved_name.is_empty() {
                            parsed.artist = resolved_name.clone();
                        }
                        push_track(parsed, &mut top_tracks, &mut track_idx_by_id);
                    }
                }
            }
        }
    }

    if top_tracks.len() < 10 && !resolved_name.is_empty() {
        let (song_tracks, song_playlists, _) =
            execute_ytm_search_json(&client, &resolved_name, "songs").await;
        for t in song_tracks {
            push_track(t, &mut top_tracks, &mut track_idx_by_id);
        }
        if albums.is_empty() && playlists.is_empty() {
            for pl in song_playlists {
                if seen_playlist_ids.insert(pl.id.clone()) {
                    playlists.push(pl);
                }
            }
        }
    }

    let final_name = strip_topic_suffix(if !resolved_name.is_empty() {
        &resolved_name
    } else if !clean_name.is_empty() {
        &clean_name
    } else {
        "Artist"
    });

    if thumbnail.is_empty() {
        if let Some(first) = top_tracks.first() {
            thumbnail = first.thumbnail.clone();
        }
    }
    if banner_url.is_empty() {
        banner_url = thumbnail.clone();
    }

    top_tracks.truncate(30);
    albums.truncate(20);
    playlists.truncate(20);
    related_artists.truncate(12);

    Ok(ArtistDetailsResult {
        id: if channel_id.is_empty() { final_name.clone() } else { channel_id },
        name: final_name,
        thumbnail,
        banner_url,
        description,
        subscriber_text,
        top_tracks,
        albums,
        playlists,
        related_artists,
        source: "ytmusic_native".to_string(),
    })
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct GoogleOAuthStartResult {
    pub session_id: String,
    pub auth_url: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct GoogleOAuthTokensResult {
    pub id_token: Option<String>,
    pub access_token: Option<String>,
}

struct GoogleOAuthSessionHandle {
    nonce: String,
    auth_url: String,
    tx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Sender<Result<GoogleOAuthTokensResult, String>>>>,
    rx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<Result<GoogleOAuthTokensResult, String>>>>,
    shutdown_tx: tokio::sync::watch::Sender<bool>,
    window_label: tokio::sync::Mutex<Option<String>>,
}

static GOOGLE_OAUTH_SESSIONS: OnceLock<tokio::sync::Mutex<HashMap<String, Arc<GoogleOAuthSessionHandle>>>> =
    OnceLock::new();
static GOOGLE_OAUTH_WINDOW_SEQ: OnceLock<AtomicU64> = OnceLock::new();

fn random_hex_string(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    OsRng.fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn build_google_oauth_bridge_html(firebase_config_json: &str, nonce: &str) -> String {
    let safe_config = firebase_config_json.replace('<', "\\u003c");
    let safe_nonce = serde_json::to_string(nonce).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r####"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in with Google — Luna Music</title>
  <style>
    :root {{ color-scheme: dark; }}
    * {{ box-sizing: border-box; }}
    body {{
      margin: 0;
      min-height: 100vh;
      background: #080808;
      color: #f4f4f5;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }}
    .card {{
      width: 100%;
      max-width: 420px;
      background: #141414;
      border: 1px solid rgba(255,255,255,0.1);
      border-radius: 18px;
      padding: 28px 24px;
      box-shadow: 0 24px 64px rgba(0,0,0,0.65);
      text-align: center;
    }}
    .badge {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 48px;
      height: 48px;
      border-radius: 14px;
      background: #1f1f22;
      border: 1px solid rgba(255,255,255,0.1);
      margin-bottom: 16px;
      font-weight: 700;
      font-size: 20px;
    }}
    h1 {{
      margin: 0 0 8px;
      font-size: 19px;
      font-weight: 600;
      letter-spacing: -0.02em;
    }}
    p {{
      margin: 0 0 20px;
      font-size: 13px;
      line-height: 1.5;
      color: #a1a1aa;
    }}
    .btn {{
      width: 100%;
      height: 44px;
      border: 0;
      border-radius: 12px;
      background: #ffffff;
      color: #09090b;
      font-size: 14px;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      cursor: pointer;
      transition: background 0.15s ease, opacity 0.15s ease;
    }}
    .btn:hover:not(:disabled) {{ background: #e4e4e7; }}
    .btn:disabled {{ opacity: 0.6; cursor: wait; }}
    .link-btn {{
      margin-top: 14px;
      background: transparent;
      border: 0;
      color: #a1a1aa;
      font-size: 12px;
      cursor: pointer;
      text-decoration: underline;
      text-underline-offset: 3px;
    }}
    .link-btn:hover:not(:disabled) {{ color: #ffffff; }}
    .status {{
      margin-top: 16px;
      padding: 10px 12px;
      border-radius: 10px;
      font-size: 12px;
      line-height: 1.45;
      display: none;
      text-align: left;
    }}
    .status.show {{ display: block; }}
    .status.info {{ background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.12); color: #e4e4e7; }}
    .status.err {{ background: rgba(239,68,68,0.12); border: 1px solid rgba(239,68,68,0.3); color: #fecaca; }}
    .status.ok {{ background: rgba(16,185,129,0.14); border: 1px solid rgba(16,185,129,0.35); color: #a7f3d0; }}
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">L</div>
    <h1>Sign in to Luna Music</h1>
    <p id="subtitle">Continue with your Google account to create your Luna Music profile or sync your library.</p>
    <button id="google-btn" class="btn" type="button">
      <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
        <path fill="#4285F4" d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"/>
        <path fill="#34A853" d="M12 24c3.3 0 6.08-1.09 8.11-2.96l-3.88-3.05c-1.08.72-2.46 1.15-4.23 1.15-3.25 0-6-2.19-6.98-5.14H1.02v3.14C3.04 21.15 7.21 24 12 24Z"/>
        <path fill="#FBBC05" d="M5.02 14c-.25-.72-.39-1.49-.39-2.29s.14-1.57.39-2.29V6.28H1.02C.37 7.57 0 9.04 0 11.71s.37 4.14 1.02 5.43L5.02 14Z"/>
        <path fill="#EA4335" d="M12 4.75c1.79 0 3.4.62 4.67 1.83l3.5-3.5C18.07 1.19 15.29 0 12 0 7.21 0 3.04 2.85 1.02 6.28l4 3.14C6 6.94 8.75 4.75 12 4.75Z"/>
      </svg>
      <span>Continue with Google</span>
    </button>
    <div>
      <button id="redirect-btn" class="link-btn" type="button">Having trouble with pop-ups? Use full-page redirect</button>
    </div>
    <div id="status" class="status"></div>
  </main>
  <script type="module">
    import {{ initializeApp }} from 'https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js';
    import {{
      getAuth,
      GoogleAuthProvider,
      getRedirectResult,
      signInWithPopup,
      signInWithRedirect,
    }} from 'https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js';

    const FIREBASE_CONFIG = {safe_config};
    const SESSION_NONCE = {safe_nonce};

    const googleBtn = document.getElementById('google-btn');
    const redirectBtn = document.getElementById('redirect-btn');
    const statusEl = document.getElementById('status');
    const subtitleEl = document.getElementById('subtitle');

    function setStatus(kind, msg) {{
      if (!msg) {{
        statusEl.className = 'status';
        statusEl.textContent = '';
        return;
      }}
      statusEl.className = 'status show ' + kind;
      statusEl.textContent = msg;
    }}

    function setBusy(busy) {{
      googleBtn.disabled = busy;
      redirectBtn.disabled = busy;
    }}

    const app = initializeApp(FIREBASE_CONFIG);
    const auth = getAuth(app);
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({{ prompt: 'select_account' }});

    async function postCompletion(payload) {{
      const resp = await fetch('/complete', {{
        method: 'POST',
        headers: {{ 'Content-Type': 'application/json' }},
        body: JSON.stringify({{ nonce: SESSION_NONCE, ...payload }}),
      }});
      if (!resp.ok) {{
        const txt = await resp.text().catch(() => '');
        throw new Error(txt || 'Failed sending sign-in result back to Luna Music.');
      }}
    }}

    async function completeWithResult(result) {{
      const cred = GoogleAuthProvider.credentialFromResult(result);
      const idToken = cred?.idToken || null;
      const accessToken = cred?.accessToken || null;
      if (!idToken && !accessToken) {{
        setBusy(false);
        setStatus('err', 'Google did not return a sign-in token. Please click Continue with Google to try again.');
        return;
      }}
      setStatus('info', 'Finishing sign-in with Luna Music...');
      await postCompletion({{ idToken, accessToken }});
      subtitleEl.textContent = 'You are signed in. Returning you to Luna Music...';
      setStatus('ok', 'Google Sign-In completed! You can close this window if it does not close automatically.');
      googleBtn.style.display = 'none';
      redirectBtn.style.display = 'none';
      setTimeout(() => {{
        try {{ window.close(); }} catch {{}}
      }}, 800);
    }}

    setBusy(true);
    setStatus('info', 'Checking Google sign-in session...');
    try {{
      const redirectResult = await getRedirectResult(auth);
      if (redirectResult && redirectResult.user) {{
        await completeWithResult(redirectResult);
      }} else {{
        setStatus('', '');
        setBusy(false);
      }}
    }} catch (err) {{
      setBusy(false);
      setStatus('err', err?.message || 'Unable to finish Google redirect sign-in. Click Continue with Google to retry.');
    }}

    googleBtn.addEventListener('click', async () => {{
      setBusy(true);
      setStatus('info', 'Opening Google account chooser...');
      try {{
        const result = await signInWithPopup(auth, provider);
        await completeWithResult(result);
      }} catch (err) {{
        const code = err?.code || '';
        if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') {{
          setStatus('info', 'Pop-up was blocked — redirecting in this window...');
          try {{
            await signInWithRedirect(auth, provider);
            return;
          }} catch (redirectErr) {{
            setBusy(false);
            setStatus('err', redirectErr?.message || 'Unable to open Google Sign-In.');
            return;
          }}
        }}
        setBusy(false);
        if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {{
          setStatus('info', 'Google sign-in window was closed. Click Continue with Google to try again.');
        }} else {{
          setStatus('err', err?.message || 'Google sign-in failed.');
        }}
      }}
    }});

    redirectBtn.addEventListener('click', async () => {{
      setBusy(true);
      setStatus('info', 'Redirecting to Google Sign-In...');
      try {{
        await signInWithRedirect(auth, provider);
      }} catch (err) {{
        setBusy(false);
        setStatus('err', err?.message || 'Failed redirecting to Google Sign-In.');
      }}
    }});
  </script>
</body>
</html>"####
    )
}

async fn write_oauth_http_response(
    stream: &mut tokio::net::TcpStream,
    status_line: &str,
    content_type: &str,
    body: &[u8],
) {
    let header = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store, max-age=0\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.flush().await;
}

async fn handle_google_oauth_connection(
    stream: tokio::net::TcpStream,
    session: Arc<GoogleOAuthSessionHandle>,
    html_page: Arc<String>,
) {
    let mut reader = BufReader::new(stream);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
        return;
    }
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("/");
    let path = raw_target.split('?').next().unwrap_or("/");

    let mut content_length: usize = 0;
    let mut total_header_bytes: usize = req_line.len();
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await.unwrap_or(0);
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        total_header_bytes += n;
        if total_header_bytes > 32 * 1024 {
            let mut inner = reader.into_inner();
            write_oauth_http_response(
                &mut inner,
                "431 Request Header Fields Too Large",
                "text/plain; charset=utf-8",
                b"Headers too large",
            )
            .await;
            return;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                if let Ok(len) = value.trim().parse::<usize>() {
                    content_length = len;
                }
            }
        }
    }

    if method.eq_ignore_ascii_case("GET") && (path == "/" || path == "/index.html") {
        let mut inner = reader.into_inner();
        write_oauth_http_response(
            &mut inner,
            "200 OK",
            "text/html; charset=utf-8",
            html_page.as_bytes(),
        )
        .await;
        return;
    }

    if method.eq_ignore_ascii_case("POST") && path == "/complete" {
        if content_length == 0 || content_length > 64 * 1024 {
            let mut inner = reader.into_inner();
            write_oauth_http_response(
                &mut inner,
                "400 Bad Request",
                "application/json",
                br#"{"ok":false,"error":"Invalid payload length"}"#,
            )
            .await;
            return;
        }

        let mut body = vec![0u8; content_length];
        if reader.read_exact(&mut body).await.is_err() {
            let mut inner = reader.into_inner();
            write_oauth_http_response(
                &mut inner,
                "400 Bad Request",
                "application/json",
                br#"{"ok":false,"error":"Incomplete request body"}"#,
            )
            .await;
            return;
        }

        let mut inner = reader.into_inner();
        let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&body) else {
            write_oauth_http_response(
                &mut inner,
                "400 Bad Request",
                "application/json",
                br#"{"ok":false,"error":"Malformed JSON"}"#,
            )
            .await;
            return;
        };

        let incoming_nonce = parsed.get("nonce").and_then(|v| v.as_str()).unwrap_or("");
        if incoming_nonce != session.nonce {
            write_oauth_http_response(
                &mut inner,
                "403 Forbidden",
                "application/json",
                br#"{"ok":false,"error":"Invalid OAuth session nonce"}"#,
            )
            .await;
            return;
        }

        if let Some(err_msg) = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(tx) = session.tx.lock().await.take() {
                let _ = tx.send(Err(err_msg.to_string()));
            }
            let _ = session.shutdown_tx.send(true);
            write_oauth_http_response(&mut inner, "200 OK", "application/json", br#"{"ok":false}"#)
                .await;
            return;
        }

        let id_token = parsed
            .get("idToken")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let access_token = parsed
            .get("accessToken")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());

        if id_token.is_none() && access_token.is_none() {
            write_oauth_http_response(
                &mut inner,
                "400 Bad Request",
                "application/json",
                br#"{"ok":false,"error":"Missing OAuth credential tokens"}"#,
            )
            .await;
            return;
        }

        if let Some(tx) = session.tx.lock().await.take() {
            let _ = tx.send(Ok(GoogleOAuthTokensResult {
                id_token,
                access_token,
            }));
        }
        let _ = session.shutdown_tx.send(true);
        write_oauth_http_response(&mut inner, "200 OK", "application/json", br#"{"ok":true}"#)
            .await;
        return;
    }

    let mut inner = reader.into_inner();
    write_oauth_http_response(
        &mut inner,
        "404 Not Found",
        "text/plain; charset=utf-8",
        b"Not Found",
    )
    .await;
}

fn spawn_system_browser(url: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut cmd = std::process::Command::new("rundll32");
        cmd.args(["url.dll,FileProtocolHandler", url]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        if cmd.spawn().is_ok() {
            return Ok(());
        }
        let mut fallback = std::process::Command::new("cmd");
        fallback.args(["/C", "start", "", url]);
        fallback.creation_flags(CREATE_NO_WINDOW);
        if fallback.spawn().is_ok() {
            return Ok(());
        }
        return Err("Unable to open default browser on Windows".to_string());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Unable to open browser on macOS: {e}"))
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Unable to open browser on Linux: {e}"))
    }
}

fn open_oauth_webview_window(
    app: &tauri::AppHandle,
    url: &str,
    label: &str,
) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("Invalid OAuth URL: {e}"))?;
    if let Some(existing) = app.get_webview_window(label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }
    let win = tauri::WebviewWindowBuilder::new(
        app,
        label,
        tauri::WebviewUrl::External(parsed),
    )
    .title("Sign in with Google — Luna Music")
    .inner_size(500.0, 680.0)
    .min_inner_size(400.0, 560.0)
    .center()
    .resizable(true)
    .build()
    .map_err(|e| format!("Failed opening Google sign-in window: {e}"))?;
    let _ = win.show();
    let _ = win.set_focus();
    Ok(())
}

async fn cleanup_google_oauth_session(app: &tauri::AppHandle, session: &Arc<GoogleOAuthSessionHandle>) {
    let _ = session.shutdown_tx.send(true);
    if let Some(label) = session.window_label.lock().await.take() {
        if let Some(auth_win) = app.get_webview_window(&label) {
            let _ = auth_win.close();
        }
    }
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.unminimize();
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
}

#[tauri::command]
pub async fn vault_start_google_oauth(
    app: tauri::AppHandle,
    firebase_config_json: String,
) -> Result<GoogleOAuthStartResult, String> {
    let parsed_cfg: serde_json::Value = serde_json::from_str(&firebase_config_json)
        .map_err(|e| format!("Invalid Firebase configuration: {e}"))?;
    let canonical_cfg = serde_json::to_string(&parsed_cfg)
        .map_err(|e| format!("Failed encoding Firebase configuration: {e}"))?;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed starting local Google sign-in callback server: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed reading local sign-in callback port: {e}"))?
        .port();

    let session_id = random_hex_string(16);
    let nonce = random_hex_string(16);
    let auth_url = format!("http://localhost:{port}/?s={nonce}");
    let html_page = Arc::new(build_google_oauth_bridge_html(&canonical_cfg, &nonce));

    let (tx, rx) = tokio::sync::oneshot::channel();
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);

    let session = Arc::new(GoogleOAuthSessionHandle {
        nonce: nonce.clone(),
        auth_url: auth_url.clone(),
        tx: tokio::sync::Mutex::new(Some(tx)),
        rx: tokio::sync::Mutex::new(Some(rx)),
        shutdown_tx: shutdown_tx.clone(),
        window_label: tokio::sync::Mutex::new(None),
    });

    let drained_sessions: Vec<Arc<GoogleOAuthSessionHandle>> = {
        let sessions = GOOGLE_OAUTH_SESSIONS.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()));
        let mut guard = sessions.lock().await;
        let prevs: Vec<_> = guard.drain().map(|(_, v)| v).collect();
        guard.insert(session_id.clone(), Arc::clone(&session));
        prevs
    };
    for prev in drained_sessions {
        let _ = prev.shutdown_tx.send(true);
        if let Some(prev_tx) = prev.tx.lock().await.take() {
            let _ = prev_tx.send(Err("Replaced by a newer Google sign-in attempt.".to_string()));
        }
        if let Some(label) = prev.window_label.lock().await.take() {
            if let Some(win) = app.get_webview_window(&label) {
                let _ = win.close();
            }
        }
    }

    let loop_session = Arc::clone(&session);
    tokio::spawn(async move {
        let deadline = tokio::time::sleep(Duration::from_secs(240));
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                _ = &mut deadline => {
                    if let Some(tx) = loop_session.tx.lock().await.take() {
                        let _ = tx.send(Err("Google sign-in timed out. Please try again.".to_string()));
                    }
                    break;
                }
                res = shutdown_rx.changed() => {
                    let stopped = res.is_err() || *shutdown_rx.borrow();
                    if stopped {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    if let Ok((stream, _)) = accept_res {
                        let conn_session = Arc::clone(&loop_session);
                        let page = Arc::clone(&html_page);
                        tokio::spawn(async move {
                            handle_google_oauth_connection(stream, conn_session, page).await;
                        });
                    }
                }
            }
        }
    });

    if spawn_system_browser(&auth_url).is_err() {
        let seq = GOOGLE_OAUTH_WINDOW_SEQ
            .get_or_init(|| AtomicU64::new(1))
            .fetch_add(1, Ordering::Relaxed);
        let label = format!("luna-google-auth-{seq}");
        open_oauth_webview_window(&app, &auth_url, &label)?;
        *session.window_label.lock().await = Some(label);
    }

    Ok(GoogleOAuthStartResult {
        session_id,
        auth_url,
    })
}

#[tauri::command]
pub async fn vault_await_google_oauth(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<GoogleOAuthTokensResult, String> {
    let session = {
        let sessions = GOOGLE_OAUTH_SESSIONS.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()));
        let guard = sessions.lock().await;
        guard.get(&session_id).cloned()
    }
    .ok_or_else(|| "Google sign-in session not found or already closed.".to_string())?;

    let rx = session
        .rx
        .lock()
        .await
        .take()
        .ok_or_else(|| "Google sign-in session is already being awaited.".to_string())?;

    let outcome = match tokio::time::timeout(Duration::from_secs(210), rx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => Err("Google sign-in was cancelled.".to_string()),
        Err(_) => Err("Google sign-in timed out. Please try again.".to_string()),
    };

    cleanup_google_oauth_session(&app, &session).await;
    if let Some(sessions) = GOOGLE_OAUTH_SESSIONS.get() {
        sessions.lock().await.remove(&session_id);
    }

    outcome
}

#[tauri::command]
pub async fn vault_cancel_google_oauth(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<(), String> {
    let session = if let Some(sessions) = GOOGLE_OAUTH_SESSIONS.get() {
        sessions.lock().await.remove(&session_id)
    } else {
        None
    };

    if let Some(session) = session {
        if let Some(tx) = session.tx.lock().await.take() {
            let _ = tx.send(Err("Google sign-in cancelled.".to_string()));
        }
        cleanup_google_oauth_session(&app, &session).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn vault_open_external_url(
    app: tauri::AppHandle,
    url: String,
    session_id: Option<String>,
    prefer_in_app: Option<bool>,
) -> Result<(), String> {
    let trimmed_url = url.trim().to_string();
    {
        let parsed = reqwest::Url::parse(&trimmed_url).map_err(|_| "Invalid URL".to_string())?;
        let host = parsed.host_str().unwrap_or("");
        let is_safe_oauth_url = (parsed.scheme() == "http" && (host == "localhost" || host == "127.0.0.1"))
            || parsed.scheme() == "https";
        if !is_safe_oauth_url {
            return Err("Unsupported URL scheme".to_string());
        }
    }

    let session = if let (Some(sid), Some(sessions)) = (session_id.as_ref(), GOOGLE_OAUTH_SESSIONS.get()) {
        sessions.lock().await.get(sid).cloned()
    } else {
        None
    };

    let target_url: String = if let Some(ref sess) = session {
        sess.auth_url.clone()
    } else {
        trimmed_url
    };

    if prefer_in_app.unwrap_or(false) {
        if let Some(ref sess) = session {
            if let Some(existing_label) = sess.window_label.lock().await.clone() {
                return open_oauth_webview_window(&app, &target_url, &existing_label);
            }
        }
        let seq = GOOGLE_OAUTH_WINDOW_SEQ
            .get_or_init(|| AtomicU64::new(1))
            .fetch_add(1, Ordering::Relaxed);
        let label = format!("luna-google-auth-{seq}");
        open_oauth_webview_window(&app, &target_url, &label)?;
        if let Some(ref sess) = session {
            *sess.window_label.lock().await = Some(label);
        }
        return Ok(());
    }

    if spawn_system_browser(&target_url).is_err() {
        let seq = GOOGLE_OAUTH_WINDOW_SEQ
            .get_or_init(|| AtomicU64::new(1))
            .fetch_add(1, Ordering::Relaxed);
        let label = format!("luna-google-auth-{seq}");
        open_oauth_webview_window(&app, &target_url, &label)?;
        if let Some(ref sess) = session {
            *sess.window_label.lock().await = Some(label);
        }
    }
    Ok(())
}


