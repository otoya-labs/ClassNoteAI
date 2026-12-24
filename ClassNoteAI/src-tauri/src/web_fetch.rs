//! Reads one public web page or calendar feed that the user pasted.
//!
//! The renderer cannot reach arbitrary sites: its `http:allow-fetch` scope in
//! `capabilities/default.json` lists the services the app itself talks to, and
//! it stays that way. A pasted course page or a Canvas site on the school's
//! own domain goes through here instead, where the limits are enforced
//! outside the reach of anything running in the webview:
//!
//!   * The user allows each new site in a native dialog ([`allow_site`]).
//!     [`fetch_public_page`] refuses every other site, so script in the
//!     webview cannot pick a destination on its own. Enter and Esc answer no,
//!     and a refused site is not asked about again for a while.
//!   * GET only, with fixed headers and no cookies. http(s) on the default
//!     port, no user info, no IP-literal hosts.
//!   * The host is resolved once, every address must be public and not on a
//!     network this computer is connected to, and the connection is pinned to those addresses (a second DNS answer cannot
//!     point it at the local network). Proxies are bypassed for the same
//!     reason: the proxy would do its own lookup.
//!   * Redirects are followed by hand, only to sites that are allowed too, with
//!     all of the above checked again on each hop.
//!   * Size, total time and content type are bounded.
//!
//! Feed URLs are credentials. Nothing here logs a URL or puts more than the
//! host name in an error.

use std::collections::{BTreeSet, HashMap};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use reqwest::Url;
use serde::{Deserialize, Serialize};

const MAX_REDIRECTS: usize = 5;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a refused site stays refused without asking again.
const ASK_AGAIN_AFTER: Duration = Duration::from_secs(30);
/// Vault entry with the feed sites the user allowed. Reserved for native
/// code: the renderer can neither read nor write it (see `secrets.rs`).
const ALLOWED_FEED_SITES: &str = "native.allowed-feed-sites";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FetchKind {
    /// A public course page. Allowed until the app closes.
    Page,
    /// A Canvas calendar or announcements feed. Refreshed in the background,
    /// so the answer is remembered.
    Feed,
}

impl FetchKind {
    fn max_bytes(self) -> usize {
        match self {
            FetchKind::Page => 2_000_000,
            FetchKind::Feed => 5_000_000,
        }
    }

    fn accepts(self, content_type: &str) -> bool {
        let mime = content_type
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let xml = mime.ends_with("/xml") || mime.ends_with("+xml");
        match self {
            FetchKind::Page => mime == "text/html" || xml,
            FetchKind::Feed => mime == "text/calendar" || mime == "text/plain" || xml,
        }
    }

    fn accept_header(self) -> &'static str {
        match self {
            FetchKind::Page => "text/html,application/xhtml+xml,application/xml;q=0.9",
            FetchKind::Feed => "text/calendar,application/atom+xml,application/xml;q=0.9",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum FetchErrorKind {
    InvalidUrl,
    NotAllowed,
    BlockedAddress,
    Redirected,
    WrongType,
    TooLarge,
    Timeout,
    Network,
}

#[derive(Debug, Clone, Serialize)]
pub struct FetchError {
    pub kind: FetchErrorKind,
    /// Shown to the user as is. Never contains more of a URL than its host.
    pub message: String,
}

fn fail(kind: FetchErrorKind, message: impl Into<String>) -> FetchError {
    FetchError {
        kind,
        message: message.into(),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchedPage {
    pub status: u16,
    pub final_url: String,
    pub content_type: String,
    /// Empty unless `status` is 2xx.
    pub body: String,
}

/* ─── addresses ─────────────────────────────────────────────────── */

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0 // "this network"
        || ip.is_private()
        || (a == 100 && (64..128).contains(&b)) // carrier NAT, also Tailscale
        || ip.is_loopback()
        || ip.is_link_local() // includes cloud metadata 169.254.169.254
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 88 && c == 99) // 6to4 relay
        || (a == 198 && (b == 18 || b == 19)) // benchmarking
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224) // multicast, reserved, broadcast
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_public_v4(v4);
    }
    let s = ip.segments();
    // NAT64 (64:ff9b::/96) is how an IPv6-only network reaches IPv4 sites.
    if s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
        let [a, b] = s[6].to_be_bytes();
        let [c, d] = s[7].to_be_bytes();
        return is_public_v4(Ipv4Addr::new(a, b, c, d));
    }
    // Only 2000::/3 is global unicast; the ranges below sit inside it.
    (s[0] & 0xe000) == 0x2000
        && !(s[0] == 0x2001 && s[1] < 0x0200) // Teredo, ORCHID, …
        && !(s[0] == 0x2001 && s[1] == 0x0db8) // documentation
        && s[0] != 0x2002 // 6to4 embeds an IPv4 address
        && !(s[0] == 0x3fff && s[1] < 0x1000) // documentation
}

pub(crate) fn is_public_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

/// Is `ip` this computer or a device on a network it is connected to?
///
/// IPv6 gives every device in a home a public address, so being public does
/// not make an address remote. `networks` are the interface addresses with
/// their prefix lengths.
fn is_on_local_network(ip: IpAddr, networks: &[(IpAddr, u8)]) -> bool {
    // The IPv4 address behind an IPv6 spelling of it.
    let ip = match ip {
        IpAddr::V6(v6) => match (v6.to_ipv4_mapped(), v6.segments()) {
            (Some(v4), _) => IpAddr::V4(v4),
            (None, [0x64, 0xff9b, 0, 0, 0, 0, high, low]) => {
                IpAddr::V4(Ipv4Addr::from((u32::from(high) << 16) | u32::from(low)))
            }
            _ => ip,
        },
        v4 => v4,
    };
    networks.iter().any(|&(own, prefix)| {
        let shared = match (ip, own) {
            (IpAddr::V4(a), IpAddr::V4(b)) => (u32::from(a) ^ u32::from(b)).leading_zeros(),
            (IpAddr::V6(a), IpAddr::V6(b)) => (u128::from(a) ^ u128::from(b)).leading_zeros(),
            _ => return false,
        };
        // An address assigned on its own is reported as /128, but an IPv6
        // network is never smaller than /64. Prefix 0 would be the whole
        // internet (some tunnels report it): then only the address counts.
        let prefix = match own {
            IpAddr::V6(_) if prefix > 64 => 64,
            _ => prefix,
        };
        ip == own || (prefix > 0 && shared >= u32::from(prefix))
    })
}

/// [`is_public_address`], and somewhere else than this computer and its
/// networks. Looked up every time, since the computer can change networks.
fn is_remote_address(ip: IpAddr) -> bool {
    if !is_public_address(ip) {
        return false;
    }
    let networks: Vec<(IpAddr, u8)> = match if_addrs::get_if_addrs() {
        Ok(interfaces) => interfaces
            .into_iter()
            .map(|interface| match interface.addr {
                if_addrs::IfAddr::V4(v4) => (IpAddr::V4(v4.ip), v4.prefixlen),
                if_addrs::IfAddr::V6(v6) => (IpAddr::V6(v6.ip), v6.prefixlen),
            })
            .collect(),
        Err(e) => {
            eprintln!("[web_fetch] could not list network interfaces, refusing: {e}");
            return false;
        }
    };
    !is_on_local_network(ip, &networks)
}

/* ─── URL rules ─────────────────────────────────────────────────── */

/// What tests replace so they can talk to a server on this machine.
struct Rules {
    default_port_only: bool,
    address_ok: fn(IpAddr) -> bool,
    lookup: Option<Vec<IpAddr>>,
    max_bytes: Option<usize>,
    total_timeout: Duration,
}

impl Rules {
    fn public() -> Self {
        Self {
            default_port_only: true,
            address_ok: is_remote_address,
            lookup: None,
            max_bytes: None,
            total_timeout: TOTAL_TIMEOUT,
        }
    }
}

fn check_url(url: &Url, kind: FetchKind, rules: &Rules) -> Result<String, FetchError> {
    let bad = |message: &str| Err(fail(FetchErrorKind::InvalidUrl, message));
    match (url.scheme(), kind) {
        ("https", _) | ("http", FetchKind::Page) => {}
        ("http", FetchKind::Feed) => return bad("訂閱網址必須是 https 開頭。"),
        _ => return bad("只支援 http / https 網址。"),
    }
    if !url.username().is_empty() || url.password().is_some() {
        return bad("網址裡不能帶帳號或密碼。");
    }
    if rules.default_port_only && url.port().is_some() {
        return bad("不支援指定連接埠的網址。");
    }
    // The url crate turns every spelling of an IPv4 address (0x7f.1,
    // 2130706433, …) into an IP host, so this catches those too.
    match url.domain() {
        Some(host) if !host.is_empty() => Ok(host.to_ascii_lowercase()),
        _ => Err(fail(
            FetchErrorKind::BlockedAddress,
            "請使用網站的網域名稱，不能直接用 IP 位址。",
        )),
    }
}

fn parse_url(raw: &str) -> Result<Url, FetchError> {
    Url::parse(raw.trim()).map_err(|_| fail(FetchErrorKind::InvalidUrl, "網址格式不正確。"))
}

/// `www.example.edu` and `example.edu` count as one site.
fn site_of(host: &str) -> String {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host.strip_prefix("www.").unwrap_or(&host).to_string()
}

/* ─── fetching ──────────────────────────────────────────────────── */

async fn resolve(host: &str, port: u16, rules: &Rules) -> Result<Vec<SocketAddr>, FetchError> {
    let addrs: Vec<SocketAddr> = match &rules.lookup {
        Some(ips) => ips.iter().map(|ip| SocketAddr::new(*ip, port)).collect(),
        None => tokio::net::lookup_host((host, port))
            .await
            .map_err(|_| fail(FetchErrorKind::Network, format!("找不到 {host}，請確認網址和網路。")))?
            .collect(),
    };
    if addrs.is_empty() {
        return Err(fail(FetchErrorKind::Network, format!("找不到 {host}，請確認網址和網路。")));
    }
    // One internal address is enough to refuse: which one gets used is not
    // ours to choose.
    if addrs.iter().any(|a| !(rules.address_ok)(a.ip())) {
        return Err(fail(
            FetchErrorKind::BlockedAddress,
            format!("{host} 指向這台電腦或內部網路，為了安全不會連線。"),
        ));
    }
    Ok(addrs)
}

async fn fetch_unbounded(url: Url, kind: FetchKind, rules: &Rules) -> Result<FetchedPage, FetchError> {
    let mut url = url;
    let site = site_of(&check_url(&url, kind, rules)?);
    let max_bytes = rules.max_bytes.unwrap_or_else(|| kind.max_bytes());

    for _ in 0..=MAX_REDIRECTS {
        let host = check_url(&url, kind, rules)?;
        let addrs = resolve(&host, url.port_or_known_default().unwrap_or(443), rules).await?;
        let network = || fail(FetchErrorKind::Network, format!("連不上 {host}，請稍後再試。"));
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .resolve_to_addrs(&host, &addrs)
            .connect_timeout(CONNECT_TIMEOUT)
            .user_agent("Mozilla/5.0 ClassNote-Agent/0.7")
            .build()
            .map_err(|_| network())?;
        let mut response = client
            .get(url.clone())
            .header(reqwest::header::ACCEPT, kind.accept_header())
            .send()
            .await
            .map_err(|_| network())?;
        // The pin already guarantees this; refuse if it ever stops doing so.
        if !response.remote_addr().is_some_and(|a| (rules.address_ok)(a.ip())) {
            return Err(network());
        }

        let status = response.status();
        if status.is_redirection() {
            let next = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| url.join(v).ok())
                .ok_or_else(network)?;
            let next_host = check_url(&next, kind, rules)?;
            let next_site = site_of(&next_host);
            if next_site != site && !is_allowed(kind, &next_site).await {
                return Err(fail(
                    FetchErrorKind::Redirected,
                    format!("這個網址會轉到另一個網站 {next_host}。如果是你要的網站，請直接貼上那個網站的網址。"),
                ));
            }
            if url.scheme() == "https" && next.scheme() != "https" {
                return Err(fail(
                    FetchErrorKind::Redirected,
                    format!("{host} 轉到沒有加密的網址，為了安全不會繼續。"),
                ));
            }
            url = next;
            continue;
        }

        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_string();
        let mut body = Vec::new();
        if status.is_success() {
            if !kind.accepts(&content_type) {
                let what = match kind {
                    FetchKind::Page => "網頁",
                    FetchKind::Feed => "Canvas 訂閱內容",
                };
                return Err(fail(FetchErrorKind::WrongType, format!("這個網址的內容不是{what}。")));
            }
            let too_large = || {
                fail(
                    FetchErrorKind::TooLarge,
                    format!("內容太大，上限是 {} MB。", max_bytes / 1_000_000),
                )
            };
            if response.content_length().is_some_and(|n| n > max_bytes as u64) {
                return Err(too_large());
            }
            while let Some(chunk) = response.chunk().await.map_err(|_| network())? {
                if body.len() + chunk.len() > max_bytes {
                    return Err(too_large());
                }
                body.extend_from_slice(&chunk);
            }
        }
        return Ok(FetchedPage {
            status: status.as_u16(),
            final_url: url.to_string(),
            content_type,
            body: String::from_utf8_lossy(&body).into_owned(),
        });
    }
    Err(fail(FetchErrorKind::Redirected, "這個網址轉址太多次。"))
}

async fn fetch(url: Url, kind: FetchKind, rules: &Rules) -> Result<FetchedPage, FetchError> {
    tokio::time::timeout(rules.total_timeout, fetch_unbounded(url, kind, rules))
        .await
        .unwrap_or_else(|_| {
            Err(fail(
                FetchErrorKind::Timeout,
                format!("對方超過 {} 秒沒有回完，已停止。", rules.total_timeout.as_secs()),
            ))
        })
}

/* ─── which sites the user allowed ──────────────────────────────── */

/// Sites allowed since the app started, per kind.
static ALLOWED: LazyLock<Mutex<BTreeSet<(bool, String)>>> = LazyLock::new(Default::default);

fn remember(kind: FetchKind, site: &str) {
    ALLOWED
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert((kind == FetchKind::Feed, site.to_string()));
}

/// Canvas's own hosting has always been reachable; no need to ask.
fn is_hosted_canvas(site: &str) -> bool {
    site.ends_with(".instructure.com")
}

async fn stored_feed_sites() -> Result<BTreeSet<String>, String> {
    let raw = crate::secrets::native_get(ALLOWED_FEED_SITES).await?;
    Ok(raw
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default())
}

async fn is_allowed(kind: FetchKind, site: &str) -> bool {
    if kind == FetchKind::Feed && is_hosted_canvas(site) {
        return true;
    }
    let known = ALLOWED
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .contains(&(kind == FetchKind::Feed, site.to_string()));
    if known || kind == FetchKind::Page {
        return known;
    }
    let stored = stored_feed_sites().await.is_ok_and(|s| s.contains(site));
    if stored {
        remember(kind, site);
    }
    stored
}

async fn ask_user(window: &tauri::WebviewWindow, kind: FetchKind, host: &str) -> bool {
    // Automated runs of a development build have nobody to click. Release
    // builds do not contain this.
    #[cfg(debug_assertions)]
    if std::env::var("CLASSNOTEAI_AUTO_ALLOW_SITES").as_deref() == Ok("1") {
        return true;
    }
    let message = match kind {
        FetchKind::Page => format!("要讓 ClassNote AI 讀取 {host} 的公開網頁嗎？\n\n只會讀取你貼上的課程頁面和它底下的相關頁面，不會帶上任何登入資料。關閉 App 後會重新詢問。"),
        FetchKind::Feed => format!("要讓 ClassNote AI 連到 {host} 讀取 Canvas 訂閱內容嗎？\n\n請確認這是你學校的 Canvas 網站。允許後，App 會定期到這個網站更新。"),
    };
    crate::site_prompt::ask(window, "允許連到這個網站？", &message).await
}

/// Sites the user refused, and when.
static REFUSED: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);

/// Make sure `host` is allowed, with `ask` as the way to find out.
async fn allow<F, A>(kind: FetchKind, host: &str, ask: F) -> Result<(), FetchError>
where
    F: FnOnce() -> A,
    A: std::future::Future<Output = bool>,
{
    // One question at a time, so dialogs cannot be stacked up.
    static ASKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    let site = site_of(host);
    let _asking = ASKING.lock().await;
    if is_allowed(kind, &site).await {
        return Ok(());
    }
    let refused = || REFUSED.lock().unwrap_or_else(|p| p.into_inner());
    if refused().get(&site).is_some_and(|at| at.elapsed() < ASK_AGAIN_AFTER) {
        return Err(fail(
            FetchErrorKind::NotAllowed,
            format!(
                "剛才沒有允許連到 {host}，所以沒有讀取。要改變決定，請等 {} 秒再試。",
                ASK_AGAIN_AFTER.as_secs()
            ),
        ));
    }
    if !ask().await {
        refused().insert(site, Instant::now());
        return Err(fail(
            FetchErrorKind::NotAllowed,
            format!("沒有允許連到 {host}，所以沒有讀取。"),
        ));
    }
    refused().remove(&site);
    remember(kind, &site);
    if kind == FetchKind::Feed {
        // Without a credential store the answer lasts until the app closes,
        // just like the feed URL itself.
        let saved = match stored_feed_sites().await {
            Ok(mut sites) => {
                sites.insert(site);
                let text = serde_json::to_string(&sites).unwrap_or_default();
                crate::secrets::native_put(ALLOWED_FEED_SITES, text).await
            }
            Err(e) => Err(e),
        };
        if let Err(e) = saved {
            eprintln!("[web_fetch] could not remember the allowed site: {e}");
        }
    }
    Ok(())
}

/// Ask the user whether the app may read from the site in `url`, unless they
/// already said yes. Call this from something the user just did, never from a
/// background refresh.
#[tauri::command]
pub async fn allow_site(
    window: tauri::WebviewWindow,
    url: String,
    kind: FetchKind,
) -> Result<(), FetchError> {
    let host = check_url(&parse_url(&url)?, kind, &Rules::public())?;
    allow(kind, &host, || ask_user(&window, kind, &host)).await
}

/// Read a page or feed from a site the user allowed.
#[tauri::command]
pub async fn fetch_public_page(url: String, kind: FetchKind) -> Result<FetchedPage, FetchError> {
    let url = parse_url(&url)?;
    let rules = Rules::public();
    let host = check_url(&url, kind, &rules)?;
    if !is_allowed(kind, &site_of(&host)).await {
        return Err(fail(
            FetchErrorKind::NotAllowed,
            match kind {
                FetchKind::Page => format!("還沒有允許連到 {host}，請重新解析一次這個網址。"),
                FetchKind::Feed => format!("還沒有允許連到 {host}。行事曆請到「個人頁 → 整合」按「配對課程」，公告請到課程編輯頁重新儲存。"),
            },
        ));
    }
    fetch(url, kind, &rules).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// Serves `respond(path)` to every connection and counts them.
    async fn server(respond: impl Fn(&str) -> String + Send + Sync + 'static) -> (u16, Arc<AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        let respond = Arc::new(respond);
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                counter.fetch_add(1, Ordering::SeqCst);
                let respond = respond.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let path = request.split_whitespace().nth(1).unwrap_or("/").to_string();
                    let _ = socket.write_all(respond(&path).as_bytes()).await;
                    if path.starts_with("/slow") {
                        tokio::time::sleep(Duration::from_secs(30)).await;
                    }
                });
            }
        });
        (port, hits)
    }

    fn html(body: &str) -> String {
        format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n{body}")
    }

    fn redirect(to: &str) -> String {
        format!("HTTP/1.1 302 Found\r\nLocation: {to}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    }

    /// Any host name resolves to this machine, and that is acceptable.
    fn local_rules() -> Rules {
        Rules {
            default_port_only: false,
            address_ok: |_| true,
            lookup: Some(vec!["127.0.0.1".parse().unwrap()]),
            max_bytes: None,
            total_timeout: Duration::from_secs(5),
        }
    }

    async fn get(url: &str, rules: &Rules) -> Result<FetchedPage, FetchError> {
        fetch(Url::parse(url).unwrap(), FetchKind::Page, rules).await
    }

    #[test]
    fn only_public_addresses_are_accepted() {
        for ip in [
            "0.0.0.0", "10.0.0.1", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.8.8.8",
            "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.1",
            "192.168.1.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1",
            "240.0.0.1", "255.255.255.255", "::", "::1", "::ffff:127.0.0.1",
            "::ffff:192.168.1.1", "::7f00:1", "64:ff9b::7f00:1", "64:ff9b::a00:1",
            "64:ff9b:1::1", "fe80::1", "fc00::1", "fd00::1", "ff02::1", "2001::1",
            "2001:db8::1", "2002:7f00:1::", "3fff::1",
        ] {
            assert!(!is_public_address(ip.parse().unwrap()), "{ip} must be refused");
        }
        for ip in ["1.1.1.1", "100.63.0.1", "172.32.0.1", "192.0.43.8", "2606:4700::1111", "64:ff9b::101:101"] {
            assert!(is_public_address(ip.parse().unwrap()), "{ip} must be accepted");
        }
    }

    #[test]
    fn urls_that_are_not_plain_public_sites_are_refused() {
        let rules = Rules::public();
        for raw in [
            "file:///etc/passwd", "ftp://example.edu/", "https://user:pw@example.edu/",
            "https://example.edu:8443/", "http://127.0.0.1/", "http://2130706433/",
            "http://0x7f.1/", "http://0177.0.0.1/", "http://[::1]/", "http://[::ffff:10.0.0.1]/",
        ] {
            let url = Url::parse(raw).unwrap();
            assert!(check_url(&url, FetchKind::Page, &rules).is_err(), "{raw} must be refused");
        }
        let plain = Url::parse("http://example.edu/feed").unwrap();
        assert!(check_url(&plain, FetchKind::Page, &rules).is_ok());
        // A feed URL is a credential, so it never travels unencrypted.
        assert!(check_url(&plain, FetchKind::Feed, &rules).is_err());
    }

    #[tokio::test]
    async fn a_name_that_resolves_to_this_machine_is_never_connected_to() {
        let (port, hits) = server(|_| html("secret")).await;
        let mut rules = local_rules();
        rules.address_ok = is_public_address;
        let error = get(&format!("http://course.example.edu:{port}/"), &rules).await.unwrap_err();
        assert_eq!(error.kind, FetchErrorKind::BlockedAddress);
        // One public answer does not make up for an internal one.
        rules.lookup = Some(vec!["1.1.1.1".parse().unwrap(), "127.0.0.1".parse().unwrap()]);
        let error = get(&format!("http://course.example.edu:{port}/"), &rules).await.unwrap_err();
        assert_eq!(error.kind, FetchErrorKind::BlockedAddress);
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn localhost_is_refused_with_the_real_resolver() {
        let error = get("http://localhost/", &Rules::public()).await.unwrap_err();
        assert_eq!(error.kind, FetchErrorKind::BlockedAddress);
    }

    #[tokio::test]
    async fn reads_a_page_and_follows_redirects_on_the_same_site() {
        let (port, _) = server(|path| match path {
            "/old" => redirect("/new"),
            _ => html("<h1>課綱</h1>"),
        })
        .await;
        let page = get(&format!("http://www.example.edu:{port}/old"), &local_rules()).await.unwrap();
        assert_eq!((page.status, page.body.as_str()), (200, "<h1>課綱</h1>"));
        assert!(page.final_url.ends_with("/new"));
    }

    #[tokio::test]
    async fn redirects_to_another_site_or_an_ip_are_not_followed() {
        let (other, other_hits) = server(|_| html("other")).await;
        let (port, _) = server(move |path| match path {
            "/site" => redirect(&format!("http://elsewhere.example.org:{other}/")),
            "/ip" => redirect(&format!("http://127.0.0.1:{other}/")),
            "/allowed" => redirect(&format!("http://allowed.example.org:{other}/")),
            _ => redirect("/loop"),
        })
        .await;
        for (path, kind) in [
            ("/site", FetchErrorKind::Redirected),
            ("/ip", FetchErrorKind::BlockedAddress),
            ("/loop", FetchErrorKind::Redirected),
        ] {
            let error = get(&format!("http://example.edu:{port}{path}"), &local_rules()).await.unwrap_err();
            assert_eq!(error.kind, kind, "{path}");
        }
        assert_eq!(other_hits.load(Ordering::SeqCst), 0);

        remember(FetchKind::Page, "allowed.example.org");
        let page = get(&format!("http://example.edu:{port}/allowed"), &local_rules()).await.unwrap();
        assert_eq!(page.body, "other");
    }

    #[tokio::test]
    async fn size_time_and_type_are_limited() {
        let (port, _) = server(|path| match path {
            "/declared" => "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 999999999\r\n\r\n".into(),
            "/streamed" => html(&"x".repeat(5_000)),
            "/slow" => "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 100\r\n\r\nabc".into(),
            _ => "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}".into(),
        })
        .await;
        let mut rules = local_rules();
        rules.max_bytes = Some(1_000);
        rules.total_timeout = Duration::from_millis(500);
        for (path, kind) in [
            ("/declared", FetchErrorKind::TooLarge),
            ("/streamed", FetchErrorKind::TooLarge),
            ("/slow", FetchErrorKind::Timeout),
            ("/json", FetchErrorKind::WrongType),
        ] {
            let error = get(&format!("http://example.edu:{port}{path}"), &rules).await.unwrap_err();
            assert_eq!(error.kind, kind, "{path}");
        }
    }

    #[tokio::test]
    async fn a_site_the_user_did_not_allow_is_refused() {
        let error = fetch_public_page("https://never-allowed.example.edu/".into(), FetchKind::Page)
            .await
            .unwrap_err();
        assert_eq!(error.kind, FetchErrorKind::NotAllowed);
        // Allowing a page does not allow a feed on the same site.
        remember(FetchKind::Page, "pages-only.example.edu");
        assert!(is_allowed(FetchKind::Page, "pages-only.example.edu").await);
        assert!(!ALLOWED.lock().unwrap().contains(&(true, "pages-only.example.edu".into())));
        assert!(is_allowed(FetchKind::Feed, "school.instructure.com").await);
        assert!(!is_hosted_canvas("instructure.com.example.org"));
    }

    #[test]
    fn errors_name_the_host_and_nothing_else_of_the_url() {
        let url = Url::parse("https://canvas.example.edu:444/feeds/calendars/user_private.ics").unwrap();
        let error = check_url(&url, FetchKind::Feed, &Rules::public()).unwrap_err();
        assert!(!error.message.contains("user_private"));
    }

    #[test]
    fn addresses_on_the_same_network_are_local_even_when_public() {
        let networks: Vec<(IpAddr, u8)> = [
            ("2600:1f18:1:2:aaaa::1", 64),
            ("2a00:1450:4001:80b::9", 128), // assigned on its own
            ("93.184.216.10", 24),
            ("1.2.3.4", 0),
        ]
        .map(|(ip, prefix)| (ip.parse().unwrap(), prefix))
        .to_vec();
        for ip in [
            "2600:1f18:1:2:aaaa::1",    // this computer
            "2600:1f18:1:2::1",         // the router next to it
            "2a00:1450:4001:80b::1234", // same /64 as the single address
            "93.184.216.200",
            "::ffff:93.184.216.200",
            "64:ff9b::5db8:d8c8", // 93.184.216.200 through NAT64
            "1.2.3.4",
        ] {
            assert!(is_on_local_network(ip.parse().unwrap(), &networks), "{ip} must be local");
        }
        for ip in ["2600:1f18:1:3::1", "2606:4700::1111", "93.184.217.1", "1.2.3.5", "8.8.8.8"] {
            assert!(!is_on_local_network(ip.parse().unwrap(), &networks), "{ip} must be remote");
        }
    }

    #[tokio::test]
    async fn no_address_of_this_computer_is_ever_contacted() {
        let own: Vec<IpAddr> = if_addrs::get_if_addrs().unwrap().iter().map(|i| i.ip()).collect();
        assert!(!own.is_empty());
        let (port, hits) = server(|_| html("this computer")).await;
        for ip in own {
            let rules = Rules { default_port_only: false, lookup: Some(vec![ip]), ..Rules::public() };
            let error = get(&format!("http://example.edu:{port}/"), &rules).await.unwrap_err();
            assert_eq!(error.kind, FetchErrorKind::BlockedAddress, "{ip}");
        }
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }

    /// The name can answer differently after the first request.
    #[tokio::test]
    async fn the_address_is_checked_again_after_a_redirect() {
        use std::sync::atomic::AtomicBool;
        static TURNED_LOCAL: AtomicBool = AtomicBool::new(false);
        let (port, hits) = server(|path| match path {
            "/first" => {
                TURNED_LOCAL.store(true, Ordering::SeqCst);
                redirect("/second")
            }
            _ => html("must not be read"),
        })
        .await;
        let mut rules = local_rules();
        // Checked before connecting and once more on the open connection. Only
        // the lookup for the second hop may see the change.
        rules.address_ok = |_| {
            static CHECKS: AtomicUsize = AtomicUsize::new(0);
            CHECKS.fetch_add(1, Ordering::SeqCst) < 2 || !TURNED_LOCAL.load(Ordering::SeqCst)
        };
        let error = get(&format!("http://example.edu:{port}/first"), &rules).await.unwrap_err();
        assert_eq!(error.kind, FetchErrorKind::BlockedAddress);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_refused_site_is_not_asked_about_again_right_away() {
        let asked = AtomicUsize::new(0);
        let answer = |yes: bool| {
            let asked = &asked;
            move || async move {
                asked.fetch_add(1, Ordering::SeqCst);
                yes
            }
        };
        let page = FetchKind::Page;
        assert!(allow(page, "refused.example.edu", answer(false)).await.is_err());
        // Not even for another spelling or another purpose.
        for (kind, host) in [
            (page, "refused.example.edu"),
            (page, "WWW.refused.example.edu."),
            (FetchKind::Feed, "refused.example.edu"),
        ] {
            let error = allow(kind, host, answer(true)).await.unwrap_err();
            assert_eq!(error.kind, FetchErrorKind::NotAllowed);
        }
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        assert!(!is_allowed(page, "refused.example.edu").await);

        // Other sites are not affected, and later the user can say yes.
        allow(page, "other.example.edu", answer(true)).await.unwrap();
        let earlier = Instant::now().checked_sub(ASK_AGAIN_AFTER).unwrap();
        REFUSED.lock().unwrap().insert("refused.example.edu".into(), earlier);
        allow(page, "refused.example.edu", answer(true)).await.unwrap();
        assert_eq!(asked.load(Ordering::SeqCst), 3);
        assert!(is_allowed(page, "refused.example.edu").await);
    }
}
