use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use russh::client::Handle;
use russh_sftp::{
    client::{error::Error as ClientError, SftpSession},
    protocol::StatusCode,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use crate::ssh::session::{ConnectRequest, SharedConns};
use crate::ssh::{ClientHandler, KnownHosts};

mod transfer;
const CHUNK_SIZE: usize = 256 * 1024;
pub use transfer::TransferError;

/// 单个远端目录项。尺寸/时间统一成可空数字，避免前端处理 undefined。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub mtime: Option<u64>,
    pub permissions: Option<u32>,
}

#[derive(Debug, thiserror::Error, Clone)]
pub enum SftpError {
    /// 与 SessionError 同构：内容已是完整中文提示，Display 不再叠加前缀
    #[error("{0}")]
    Connect(String),
    #[error("{0}")]
    Auth(String),
    #[error("{}", crate::tr!("服务器未启用 SFTP 子系统: {}", "SFTP subsystem is not enabled on the server: {}", .0))]
    Subsystem(String),
    #[error("{}", crate::tr!("远端操作失败: {}", "Remote operation failed: {}", .0))]
    Remote(String),
    #[error("{}", crate::tr!("会话不存在: {}", "Session not found: {}", .0))]
    NotFound(String),
    #[error("{}", crate::tr!("SFTP 连接中断: {}", "SFTP connection interrupted: {}", .0))]
    Transport(String),
    /// 用户主动取消，不是真正的传输失败——调用方据此区分"已取消"与"出错"
    #[error("{}", crate::tr!("已取消", "Cancelled"))]
    Canceled,
    #[error("{}", crate::tr!("已取消；SFTP 已断开，请重连", "Canceled; SFTP is disconnected, reconnect to continue"))]
    CanceledDisconnected,
}

impl Serialize for SftpError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

/// SFTP 会话池。
///
/// 优先**复用同配置下已认证的终端连接**：在它上面开一条新通道请求 `sftp` 子系统即可。
/// 对要求 keyboard-interactive 的服务器（OTP / 堡垒机）这一点是决定性的 ——
/// 独立连接意味着每打开一次文件面板就要再输一次验证码。只有该配置没有活着的
/// 终端连接时才退回独立连接（要重新认证）。
pub struct SftpManager {
    inner: Mutex<HashMap<String, Arc<Connection>>>,
    panels: parking_lot::Mutex<HashMap<String, Arc<Panel>>>,
    known_hosts: Arc<KnownHosts>,
    auth_prompts: Arc<crate::ssh::prompt::AuthPrompts>,
    shared: SharedConns,
    transfers: parking_lot::Mutex<HashMap<String, CancellationToken>>,
}

struct Connection {
    sftp: SftpSession,
    // Keep the SSH handle alive as long as this generation is in use.
    handle: Arc<Handle<ClientHandler>>,
}

struct Panel {
    request: ConnectRequest,
    closed: CancellationToken,
    recovery: Mutex<Recovery>,
}

const BACKOFF_MS: [u64; 3] = [500, 1000, 2000];

#[derive(Default)]
struct Recovery {
    attempts: usize,
    failed: Option<SftpError>,
}

impl Recovery {
    fn next_delay(&self) -> Option<Duration> {
        BACKOFF_MS
            .get(self.attempts)
            .copied()
            .map(Duration::from_millis)
    }

    async fn dial<T, F: std::future::Future<Output = Result<T, SftpError>>>(
        &mut self,
        mut dial: impl FnMut() -> F,
    ) -> Result<T, SftpError> {
        if let Some(failed) = &self.failed {
            return Err(failed.clone());
        }
        let mut last =
            SftpError::Transport(crate::tr!("请手动重连 SFTP", "Reconnect SFTP manually"));
        while let Some(delay) = self.next_delay() {
            tokio::time::sleep(delay).await;
            self.attempts += 1;
            match tokio::time::timeout(Duration::from_secs(45), dial()).await {
                Ok(Ok(conn)) => return Ok(conn),
                Ok(Err(e @ SftpError::Transport(_))) => last = e,
                Ok(Err(e)) => {
                    last = e;
                    break;
                }
                // The overall deadline may have expired during OTP; don't re-prompt.
                Err(_) => {
                    last = SftpError::Transport(crate::tr!(
                        "自动重连超时，请手动重连 SFTP",
                        "Automatic reconnect timed out; reconnect SFTP manually"
                    ));
                    break;
                }
            }
        }
        self.failed = Some(last.clone());
        Err(last)
    }
}

/// Double-check the generation under the panel's recovery lock. Waiters see
/// the installed replacement (or cached failure) without dialing again. Neither
/// the wait nor the active dial survives cancellation of the owning transfer.
async fn recover_channel<T, Current, Dial, Install>(
    gate: &Mutex<Recovery>,
    old: &Arc<T>,
    cancel: &CancellationToken,
    current: impl FnOnce() -> Current,
    dial: impl FnMut() -> Dial,
    install: impl FnOnce(Arc<T>) -> Install,
) -> Result<Arc<T>, SftpError>
where
    Current: std::future::Future<Output = Result<Arc<T>, SftpError>>,
    Dial: std::future::Future<Output = Result<Arc<T>, SftpError>>,
    Install: std::future::Future<Output = Result<(), SftpError>>,
{
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(SftpError::Canceled),
        result = async {
            let mut recovery = gate.lock().await;
            let current = current().await?;
            if !Arc::ptr_eq(old, &current) {
                return Ok(current);
            }
            let next = recovery.dial(dial).await?;
            install(next.clone()).await?;
            *recovery = Recovery::default();
            Ok(next)
        } => result,
    }
}

impl From<ClientError> for SftpError {
    fn from(err: ClientError) -> Self {
        match &err {
            ClientError::Disconnected | ClientError::Timeout => Self::Transport(err.to_string()),
            ClientError::Status(s)
                if matches!(
                    s.status_code,
                    StatusCode::NoConnection | StatusCode::ConnectionLost
                ) =>
            {
                Self::Transport(err.to_string())
            }
            _ => Self::Remote(err.to_string()),
        }
    }
}

fn remote_io(err: std::io::Error) -> SftpError {
    if let Some(typed) = err.get_ref().and_then(|e| e.downcast_ref::<ClientError>()) {
        return typed.clone().into();
    }
    SftpError::Remote(err.to_string())
}

fn ssh_network_error(err: &russh::Error) -> bool {
    use russh::Error::*;
    matches!(
        err,
        Disconnect
            | HUP
            | ConnectionTimeout
            | KeepaliveTimeout
            | InactivityTimeout
            | SendError
            | IO(_)
    )
}

struct DismissAuth<'a> {
    manager: &'a SftpManager,
    app: &'a AppHandle,
    id: &'a str,
}

impl Drop for DismissAuth<'_> {
    fn drop(&mut self) {
        self.manager.auth_prompts.cancel(self.id);
        let _ = self.app.emit("nx://sftp/auth-finished", self.id);
    }
}

/// 复用已认证连接时的两种失败，处理方式完全不同。
enum ReuseError {
    /// 那条连接其实已经断了（或刚好断在中间）—— 退回独立连接即可
    Connection(String),
    /// 连接好好活着，但开不出 sftp 子系统（服务器禁用了）——
    /// 独立再连一次也是同样结果，没必要多花一次认证
    Subsystem(SftpError),
}

impl SftpManager {
    pub fn new(
        known_hosts: Arc<KnownHosts>,
        auth_prompts: Arc<crate::ssh::prompt::AuthPrompts>,
        shared: SharedConns,
    ) -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
            known_hosts,
            auth_prompts,
            shared,
            panels: parking_lot::Mutex::new(HashMap::new()),
            transfers: parking_lot::Mutex::new(HashMap::new()),
        }
    }

    /// 在同一条已认证连接上开 sftp 子系统。
    async fn open_shared(
        &self,
        handle: Arc<Handle<ClientHandler>>,
    ) -> Result<Arc<Connection>, ReuseError> {
        // Explicit channel/subsystem refusal is not a retryable transport failure.
        let mut channel = handle.channel_open_session().await.map_err(|e| {
            if ssh_network_error(&e) || handle.is_closed() {
                ReuseError::Connection(e.to_string())
            } else {
                ReuseError::Subsystem(SftpError::Subsystem(e.to_string()))
            }
        })?;

        if let Err(e) = channel.request_subsystem(true, "sftp").await {
            // 通道已经开了，用不上就还回去，别在服务端留个半开通道
            let _ = channel.close().await;
            return Err(if ssh_network_error(&e) || handle.is_closed() {
                ReuseError::Connection(e.to_string())
            } else {
                ReuseError::Subsystem(SftpError::Subsystem(e.to_string()))
            });
        }

        // russh's request_subsystem only queues the request. Wait for the reply
        // so a disabled subsystem doesn't look like a retryable SFTP timeout.
        use russh::ChannelMsg;
        let response = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match channel.wait().await {
                    Some(ChannelMsg::Success) => return Ok(()),
                    Some(ChannelMsg::Failure) => {
                        return Err(ReuseError::Subsystem(SftpError::Subsystem(crate::tr!(
                            "服务器拒绝了 SFTP 子系统请求",
                            "The server rejected the SFTP subsystem request"
                        ))))
                    }
                    None | Some(ChannelMsg::Eof | ChannelMsg::Close) => {
                        return Err(ReuseError::Connection(crate::tr!(
                            "SFTP 通道已关闭",
                            "SFTP channel closed"
                        )))
                    }
                    _ => (),
                }
            }
        })
        .await;
        match response {
            Ok(Ok(())) => (),
            Ok(Err(e)) => {
                let _ = channel.close().await;
                return Err(e);
            }
            Err(_) => {
                let _ = channel.close().await;
                return Err(ReuseError::Connection(crate::tr!(
                    "等待 SFTP 子系统超时",
                    "Timed out waiting for SFTP subsystem"
                )));
            }
        }

        let sftp =
            SftpSession::new(channel.into_stream()).await.map_err(|e| {
                match SftpError::from(e) {
                    SftpError::Transport(e) => ReuseError::Connection(e),
                    e => ReuseError::Subsystem(SftpError::Subsystem(e.to_string())),
                }
            })?;
        Ok(Arc::new(Connection { sftp, handle }))
    }

    /// 建立连接并请求 `sftp` 子系统。
    ///
    /// 先尝试复用同配置下已认证的终端连接；只有那条连接不存在或已断开时，
    /// 才自己拨一条新连接走完整认证。
    pub async fn connect(
        &self,
        app: &tauri::AppHandle,
        id: String,
        req: ConnectRequest,
    ) -> Result<(), SftpError> {
        let panel = Arc::new(Panel {
            request: req,
            closed: CancellationToken::new(),
            recovery: Mutex::new(Recovery::default()),
        });
        {
            let mut panels = self.panels.lock();
            if panels.contains_key(&id) {
                return Err(SftpError::Connect(
                    "SFTP panel is already open; close it before reconnecting".into(),
                ));
            }
            panels.insert(id.clone(), panel.clone());
        }
        let result = async {
            let conn = tokio::select! {
                biased;
                _ = panel.closed.cancelled() => return Err(SftpError::Canceled),
                conn = self.dial(app, &id, &panel.request, None) => conn?,
            };
            self.install(&id, &panel, conn).await
        }
        .await;
        if result.is_err() {
            let mut panels = self.panels.lock();
            if panels.get(&id).is_some_and(|p| Arc::ptr_eq(p, &panel)) {
                panels.remove(&id);
            }
        }
        result
    }

    async fn install(
        &self,
        id: &str,
        panel: &Panel,
        conn: Arc<Connection>,
    ) -> Result<(), SftpError> {
        let mut inner = self.inner.lock().await;
        if panel.closed.is_cancelled() {
            return Err(SftpError::Canceled);
        }
        inner.insert(id.to_string(), conn);
        Ok(())
    }

    async fn connection(&self, id: &str) -> Result<Arc<Connection>, SftpError> {
        self.inner
            .lock()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| SftpError::NotFound(id.to_string()))
    }

    async fn dial(
        &self,
        app: &AppHandle,
        id: &str,
        req: &ConnectRequest,
        previous: Option<&Connection>,
    ) -> Result<Arc<Connection>, SftpError> {
        let auth_id = format!("{id}:{}", uuid::Uuid::new_v4());
        let _dismiss = DismissAuth {
            manager: self,
            app,
            id: &auth_id,
        };
        // Reopen only the subsystem if the SSH transport survived. This also reuses an
        // independently authenticated connection without asking for OTP again.
        if let Some(old) = previous.filter(|c| !c.handle.is_closed()) {
            match self.open_shared(old.handle.clone()).await {
                Ok(conn) => return Ok(conn),
                Err(ReuseError::Subsystem(e)) => return Err(e),
                Err(ReuseError::Connection(_)) => (),
            }
        }
        let port = req.port.unwrap_or(22);

        // 复用路径：省掉整个握手 + 认证过程，对 OTP 服务器尤其重要。
        // 四个条件缺一不可：同一配置、同一主机端口、同一用户、连接还活着——
        // 少掉主机校验，配置从 A 改成 B 后旧标签仍连着 A，文件面板会悄悄列出 A 的目录。
        if let Some(config_id) = req.config_id.as_deref() {
            let alive = self
                .shared
                .lock()
                .values()
                .find(|c| {
                    c.config_id == config_id
                        && c.host == req.host
                        && c.port == port
                        && c.username == req.username
                        && !c.handle.is_closed()
                        && !previous.is_some_and(|old| Arc::ptr_eq(&old.handle, &c.handle))
                })
                .map(|c| c.handle.clone());

            if let Some(handle) = alive {
                match self.open_shared(handle).await {
                    Ok(conn) => {
                        tracing::info!(session = %id, config = config_id, "SFTP 复用已认证连接");
                        return Ok(conn);
                    }
                    // 连接正好断了：当成没复用，老老实实自己连
                    Err(ReuseError::Connection(e)) => {
                        tracing::info!(
                            session = %id,
                            config = config_id,
                            "复用连接不可用，回退独立连接：{e}"
                        );
                    }
                    // 服务器不给 sftp 子系统，独立连接也一样，别白跑一次认证
                    Err(ReuseError::Subsystem(e)) => return Err(e),
                }
            }
        }

        // 与终端通道共用同一套超时、算法协商（含老服务器自动降级）与二次验证策略。
        // keepalive 走 None：SFTP 是短交互，探活包反而可能干扰老服务器。
        let timeout = crate::errors::resolve_timeout(req.connect_timeout_secs);

        // 走到这里说明没得复用，必须自己认证一次
        let auth = req.auth.as_ref().ok_or_else(|| {
            SftpError::Auth(crate::tr!(
                "没有可复用的已登录连接，且本地没有保存登录凭据。请先打开该主机的终端标签，或编辑会话保存密码。",
                "No logged-in connection to reuse and no saved credentials. Open a terminal tab for this host first, or edit the session to save a password."
            ))
        })?;

        // 文件面板独立拨号时同样要能过二次验证 —— 否则对着要 OTP 的服务器，
        // 终端能自动连上、打开文件面板却还要手输一次码。
        let totp = crate::totp::autofill_for(app, req.config_id.as_deref());

        let opened = crate::ssh::open_authenticated(
            &req.host,
            port,
            self.known_hosts.clone(),
            timeout,
            crate::ssh::LegacyPolicy::from_flag(req.legacy_crypto),
            None,
            &req.username,
            auth,
            &auth_id,
            crate::ssh::session::AuthContext {
                app,
                prompts: &self.auth_prompts,
                totp: totp.as_ref(),
            },
        )
        .await
        .map_err(|e| match e {
            crate::ssh::OpenError::Timeout => SftpError::Transport(crate::errors::compose(
                &crate::errors::timeout_message(&req.host, port, timeout),
                &crate::tr!(
                    "等待握手超过 {} 秒",
                    "Handshake took longer than {} s",
                    timeout.as_secs()
                ),
            )),
            // 指纹冲突：russh 会直接断开，靠旁路标记还原准确原因
            crate::ssh::OpenError::HostKeyMismatch => SftpError::Auth(crate::tr!(
                "主机公钥指纹不匹配，疑似中间人攻击",
                "Host key fingerprint mismatch: possible man-in-the-middle attack"
            )),
            crate::ssh::OpenError::Handshake { err, legacy_tried } => {
                let message = crate::errors::handshake_error(&req.host, port, &err, legacy_tried);
                if ssh_network_error(&err) {
                    SftpError::Transport(message)
                } else {
                    SftpError::Connect(message)
                }
            }
            crate::ssh::OpenError::Auth(msg) => SftpError::Auth(msg),
        })?;

        match self.open_shared(Arc::new(opened.session)).await {
            Ok(conn) => Ok(conn),
            Err(ReuseError::Connection(e)) => Err(SftpError::Transport(e)),
            Err(ReuseError::Subsystem(e)) => Err(e),
        }
    }

    async fn recover(
        &self,
        app: &AppHandle,
        id: &str,
        panel: &Panel,
        old: &Arc<Connection>,
        cancel: &CancellationToken,
    ) -> Result<Arc<Connection>, SftpError> {
        recover_channel(
            &panel.recovery,
            old,
            cancel,
            || self.connection(id),
            || self.dial(app, id, &panel.request, Some(old)),
            |conn| self.install(id, panel, conn),
        )
        .await
    }

    pub async fn close(&self, id: &str) {
        let conn = {
            let mut inner = self.inner.lock().await;
            if let Some(panel) = self.panels.lock().remove(id) {
                panel.closed.cancel();
            }
            inner.remove(id)
        };
        if let Some(conn) = conn {
            let _ = conn.sftp.close().await;
        }
    }

    /// 列出远端目录。目录在前、名称升序，符合文件管理器习惯。
    pub async fn list(&self, id: &str, path: &str) -> Result<Vec<RemoteEntry>, SftpError> {
        // 先收干再排序，避免在持锁期间 await
        let mut entries = {
            let conn = self.connection(id).await?;
            let s = &conn.sftp;
            let dir = s
                .read_dir(path.to_string())
                .await
                .map_err(|e| SftpError::Remote(e.to_string()))?;

            dir.map(|e| {
                let meta = e.metadata();
                RemoteEntry {
                    name: e.file_name(),
                    path: e.path(),
                    is_dir: meta.is_dir(),
                    size: meta.size.unwrap_or(0),
                    mtime: meta.mtime.map(|t| t as u64),
                    permissions: meta.permissions,
                }
            })
            .collect::<Vec<_>>()
        };

        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(entries)
    }

    pub fn cancel_transfer(&self, transfer_id: &str) {
        if let Some(token) = self.transfers.lock().get(transfer_id) {
            token.cancel();
        }
    }

    /// 把远端文件整个读进内存（浏览窗口用），超过 `max` 字节直接拒绝。
    pub async fn read(&self, id: &str, path: &str, max: usize) -> Result<Vec<u8>, SftpError> {
        let mut file = {
            let conn = self.connection(id).await?;
            let s = &conn.sftp;
            let meta = s
                .metadata(path.to_string())
                .await
                .map_err(|e| SftpError::Remote(e.to_string()))?;
            if meta.is_dir() {
                return Err(SftpError::Remote(crate::tr!(
                    "「{path}」是目录",
                    "\"{path}\" is a folder"
                )));
            }
            if meta.size.unwrap_or(0) as usize > max {
                return Err(SftpError::Remote(crate::tr!(
                    "文件超过 {} MB，不适合浏览",
                    "File is larger than {} MB, too big to view",
                    max / 1024 / 1024
                )));
            }
            s.open(path.to_string())
                .await
                .map_err(|e| SftpError::Remote(e.to_string()))?
        };
        let mut buf = Vec::new();
        (&mut file)
            .take(max as u64 + 1)
            .read_to_end(&mut buf)
            .await
            .map_err(|e| SftpError::Remote(e.to_string()))?;
        let _ = file.close().await;
        if buf.len() > max {
            return Err(SftpError::Remote(crate::tr!(
                "文件过大，不适合浏览",
                "File is too big to view"
            )));
        }
        Ok(buf)
    }

    pub async fn mkdir(&self, id: &str, path: &str) -> Result<(), SftpError> {
        let conn = self.connection(id).await?;
        let s = &conn.sftp;
        s.create_dir(path.to_string())
            .await
            .map_err(|e| SftpError::Remote(e.to_string()))
    }

    /// 删除远端条目。目录走 remove_dir，其余走 remove_file。
    pub async fn remove(&self, id: &str, path: &str, is_dir: bool) -> Result<(), SftpError> {
        let conn = self.connection(id).await?;
        let s = &conn.sftp;
        if is_dir {
            s.remove_dir(path.to_string()).await
        } else {
            s.remove_file(path.to_string()).await
        }
        .map_err(|e| SftpError::Remote(e.to_string()))
    }

    pub async fn rename(&self, id: &str, from: &str, to: &str) -> Result<(), SftpError> {
        let conn = self.connection(id).await?;
        let s = &conn.sftp;
        s.rename(from.to_string(), to.to_string())
            .await
            .map_err(|e| SftpError::Remote(e.to_string()))
    }

    /// 解析远端家目录，用作文件管理器的起始路径。
    pub async fn home(&self, id: &str) -> Result<String, SftpError> {
        let conn = self.connection(id).await?;
        let s = &conn.sftp;
        s.canonicalize(".".to_string())
            .await
            .map_err(|e| SftpError::Remote(e.to_string()))
    }
}

impl SftpManager {
    // ——— 给 Agent 文件工具（agent/files.rs）用的几个最小原语 ———

    /// Agent 文件工具为某个终端标签开的 SFTP 会话 id。
    /// 加前缀与文件面板的 id 隔开 —— 面板关掉时不该把 Agent 正在用的会话一起关了。
    pub fn agent_sftp_id(tab_id: &str) -> String {
        format!("agent-fs:{tab_id}")
    }

    /// 让 Agent 在「某个 SSH 终端标签」上拿到一个可用的 SFTP 会话，返回其 id。
    ///
    /// 只走复用路径：在该标签**自己那条**已认证连接上开 sftp 子系统，绝不独立拨号 ——
    /// Agent 不该替用户再走一次认证（OTP 服务器上那等于要用户再输一次码）。
    /// 标签没登记连接（会话没保存配置）或连接已断，直接报错，由调用方退回 shell 方案。
    ///
    /// 已开过且仍是同一条连接则直接复用；标签重连过（句柄换了）就关掉旧的重开，
    /// 免得拿着旧连接操作一台可能已经换了的机器。
    pub async fn attach_terminal(&self, tab_id: &str) -> Result<String, SftpError> {
        let id = Self::agent_sftp_id(tab_id);
        let handle = self
            .shared
            .lock()
            .get(tab_id)
            .filter(|c| !c.handle.is_closed())
            .map(|c| c.handle.clone());
        let Some(handle) = handle else {
            // 标签没了：顺手把以前开的会话收掉，别让 `held` 替一条该关的连接续命
            self.close(&id).await;
            return Err(SftpError::NotFound(crate::tr!(
                "终端 {tab_id} 没有可复用的已认证 SSH 连接（未保存会话配置或已断开）", "Terminal {tab_id} has no authenticated SSH connection to reuse (no saved session config, or disconnected)"
            )));
        };

        if self
            .connection(&id)
            .await
            .is_ok_and(|conn| Arc::ptr_eq(&conn.handle, &handle) && !conn.sftp.is_closed())
        {
            return Ok(id);
        }
        self.close(&id).await;
        match self.open_shared(handle).await {
            Ok(conn) => {
                self.inner.lock().await.insert(id.clone(), conn);
                Ok(id)
            }
            Err(ReuseError::Connection(e)) => Err(SftpError::Connect(e)),
            Err(ReuseError::Subsystem(e)) => Err(e),
        }
    }

    /// 把一段内存字节写成远端文件（不存在则创建，存在则截断）。
    /// 不做原子性保证 —— 「写临时文件再改名」由 agent/files.rs 在上层拼出来。
    pub async fn write(&self, id: &str, path: &str, bytes: &[u8]) -> Result<(), SftpError> {
        let mut file = {
            let conn = self.connection(id).await?;
            let s = &conn.sftp;
            s.create(path.to_string())
                .await
                .map_err(|e| SftpError::Remote(e.to_string()))?
        };
        // 与 download/upload 一样：File 不借用 map，锁已释放，大文件写入不挡别的操作
        file.write_all(bytes)
            .await
            .map_err(|e| SftpError::Remote(e.to_string()))?;
        file.shutdown()
            .await
            .map_err(|e| SftpError::Remote(e.to_string()))?;
        Ok(())
    }

    /// 新建远端文件（已存在则失败，`EXCLUDE`）并写入。`mode` 在 OPEN 请求里随属性一起下发，
    /// 文件从诞生那一刻起就是这个权限 —— agent/files.rs 的原子写用它建临时文件，
    /// 替换 0600 的秘密文件时不会出现一个按服务器 umask 建出来、全世界可读的临时文件。
    pub async fn create_new_with_mode(
        &self,
        id: &str,
        path: &str,
        bytes: &[u8],
        mode: Option<u32>,
    ) -> Result<(), SftpError> {
        use russh_sftp::protocol::{FileAttributes, OpenFlags};
        let mut file = {
            let conn = self.connection(id).await?;
            let s = &conn.sftp;
            let attrs = FileAttributes {
                permissions: mode,
                ..FileAttributes::empty()
            };
            s.open_with_flags_and_attributes(
                path.to_string(),
                OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                attrs,
            )
            .await
            .map_err(|e| SftpError::Remote(e.to_string()))?
        };
        file.write_all(bytes)
            .await
            .map_err(|e| SftpError::Remote(e.to_string()))?;
        file.shutdown()
            .await
            .map_err(|e| SftpError::Remote(e.to_string()))?;
        Ok(())
    }

    /// 流式计算远端文件的 SHA-256（十六进制），不受浏览读上限约束。
    /// agent/files.rs 给过大、不生成差异的文件算 before_hash，落盘前据此复核「审批期间没被改过」。
    pub async fn sha256(&self, id: &str, path: &str) -> Result<String, SftpError> {
        use sha2::{Digest, Sha256};
        let mut file = {
            let conn = self.connection(id).await?;
            let s = &conn.sftp;
            s.open(path.to_string())
                .await
                .map_err(|e| SftpError::Remote(e.to_string()))?
        };
        let mut h = Sha256::new();
        let mut buf = vec![0u8; CHUNK_SIZE];
        loop {
            let n = file
                .read(&mut buf)
                .await
                .map_err(|e| SftpError::Remote(e.to_string()))?;
            if n == 0 {
                break;
            }
            h.update(&buf[..n]);
        }
        let _ = file.close().await;
        Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
    }

    /// 查询单个路径（跟随符号链接）。不存在返回 `Ok(None)`，其余错误照常上抛 ——
    /// 「没有这个文件」与「没权限看」对调用方是两回事。
    pub async fn stat(&self, id: &str, path: &str) -> Result<Option<RemoteEntry>, SftpError> {
        use russh_sftp::client::error::Error as E;
        use russh_sftp::protocol::StatusCode;
        let conn = self.connection(id).await?;
        let s = &conn.sftp;
        match s.metadata(path.to_string()).await {
            Ok(meta) => Ok(Some(RemoteEntry {
                name: path.rsplit('/').next().unwrap_or(path).to_string(),
                path: path.to_string(),
                is_dir: meta.is_dir(),
                size: meta.size.unwrap_or(0),
                mtime: meta.mtime.map(|t| t as u64),
                permissions: meta.permissions,
            })),
            Err(E::Status(st)) if st.status_code == StatusCode::NoSuchFile => Ok(None),
            Err(e) => Err(SftpError::Remote(e.to_string())),
        }
    }

    /// 原子改名覆盖（`posix-rename@openssh.com`）。服务器不支持该扩展时返回 `Ok(false)`
    /// 且什么都不做 —— 普通 `rename` 在 OpenSSH 上遇到已存在的目标会失败，调用方需自备退路。
    pub async fn posix_rename(&self, id: &str, from: &str, to: &str) -> Result<bool, SftpError> {
        let conn = self.connection(id).await?;
        let s = &conn.sftp;
        s.posix_rename(from.to_string(), to.to_string())
            .await
            .map_err(|e| SftpError::Remote(e.to_string()))
    }

    /// 服务端解析出的规范路径（消掉 `..` 与符号链接）。路径不存在时服务器会报错。
    pub async fn canonicalize(&self, id: &str, path: &str) -> Result<String, SftpError> {
        let conn = self.connection(id).await?;
        let s = &conn.sftp;
        s.canonicalize(path.to_string())
            .await
            .map_err(|e| SftpError::Remote(e.to_string()))
    }

    /// 只改权限位。原子写换掉文件后用它把原文件的权限还回去（否则脚本会丢掉 +x）。
    pub async fn set_permissions(&self, id: &str, path: &str, mode: u32) -> Result<(), SftpError> {
        let conn = self.connection(id).await?;
        let s = &conn.sftp;
        let attrs = russh_sftp::protocol::FileAttributes {
            permissions: Some(mode),
            ..Default::default()
        };
        s.set_metadata(path.to_string(), attrs)
            .await
            .map_err(|e| SftpError::Remote(e.to_string()))
    }
}

impl From<crate::ssh::session::SessionError> for SftpError {
    fn from(e: crate::ssh::session::SessionError) -> Self {
        SftpError::Auth(e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // No actual SSH connection is needed for the manager bookkeeping tests.
    fn make_manager() -> SftpManager {
        SftpManager::new(
            Arc::new(KnownHosts::new()),
            Arc::new(crate::ssh::prompt::AuthPrompts::new()),
            Arc::new(parking_lot::Mutex::new(HashMap::new())),
        )
    }

    #[tokio::test]
    async fn attach_terminal_without_shared_conn_is_not_found() {
        let mgr = make_manager();
        // 没有登记过的标签：只能报「不存在」，绝不能退回独立拨号
        let err = mgr.attach_terminal("tab-x").await.unwrap_err();
        assert!(matches!(err, SftpError::NotFound(_)), "{err}");
        assert!(mgr.inner.lock().await.is_empty());
        assert_eq!(SftpManager::agent_sftp_id("tab-x"), "agent-fs:tab-x");
    }

    #[tokio::test]
    async fn new_primitives_on_unknown_session_report_not_found() {
        let mgr = make_manager();
        assert!(matches!(
            mgr.write("nope", "/tmp/x", b"hi").await,
            Err(SftpError::NotFound(_))
        ));
        assert!(matches!(
            mgr.stat("nope", "/tmp/x").await,
            Err(SftpError::NotFound(_))
        ));
        assert!(matches!(
            mgr.canonicalize("nope", "/").await,
            Err(SftpError::NotFound(_))
        ));
        assert!(matches!(
            mgr.posix_rename("nope", "/a", "/b").await,
            Err(SftpError::NotFound(_))
        ));
        assert!(matches!(
            mgr.set_permissions("nope", "/tmp/x", 0o644).await,
            Err(SftpError::NotFound(_))
        ));
    }

    /// Real OpenSSH end-to-end smoke test for `connect` → `download` → `upload`
    /// through `SftpManager`, including progress events. Needs a local sshd that
    /// accepts the key and shares this filesystem, plus a display (Xvfb works):
    ///
    /// ```text
    /// NEXUS_TEST_SSH_KEY=/path/key NEXUS_TEST_SSH_PORT=2222 NEXUS_TEST_SSH_USER=root \
    ///   xvfb-run -a cargo test --lib real_openssh_panel_round_trip -- --ignored
    /// ```
    #[cfg(target_os = "linux")]
    #[tokio::test]
    #[ignore = "needs a local OpenSSH server: NEXUS_TEST_SSH_KEY / NEXUS_TEST_SSH_PORT"]
    async fn real_openssh_panel_round_trip() {
        use tauri::Listener;
        let key = std::env::var("NEXUS_TEST_SSH_KEY").expect("set NEXUS_TEST_SSH_KEY");
        let port = std::env::var("NEXUS_TEST_SSH_PORT")
            .expect("set NEXUS_TEST_SSH_PORT")
            .parse()
            .expect("NEXUS_TEST_SSH_PORT must be a port number");
        let username = std::env::var("NEXUS_TEST_SSH_USER").unwrap_or_else(|_| "root".into());
        let app = tauri::Builder::<tauri::Wry>::default()
            .any_thread()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let manager = make_manager();
        let dir = std::env::temp_dir().join(format!("nexus-sftp-real-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let path = |name: &str| dir.join(name).to_str().unwrap().to_owned();
        let req = ConnectRequest {
            host: "127.0.0.1".into(),
            port: Some(port),
            username,
            auth: Some(crate::ssh::session::AuthMethod::PrivateKey {
                path: key,
                passphrase: None,
            }),
            cols: 80,
            rows: 24,
            connect_timeout_secs: Some(5),
            legacy_crypto: None,
            config_id: None,
            sidecar: None,
        };
        let progress = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let events = progress.clone();
        app.listen("nx://sftp/progress", move |ev| {
            events
                .lock()
                .push(serde_json::from_str::<serde_json::Value>(ev.payload()).unwrap());
        });
        let bytes: Vec<u8> = (0..25 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
        let result = tokio::time::timeout(Duration::from_secs(60), async {
            manager
                .connect(app.handle(), "test".into(), req)
                .await
                .unwrap();
            let (source, remote, downloaded) = (path("source"), path("remote"), path("downloaded"));
            tokio::fs::write(&source, &bytes).await.unwrap();
            let n = manager
                .download("test", &source, &downloaded, "dl", app.handle())
                .await
                .unwrap();
            assert_eq!(n, bytes.len() as u64);
            assert_eq!(tokio::fs::read(&downloaded).await.unwrap(), bytes);
            let n = manager
                .upload("test", &source, &remote, "ul", app.handle())
                .await
                .unwrap();
            assert_eq!(n, bytes.len() as u64);
            assert_eq!(tokio::fs::read(&remote).await.unwrap(), bytes);
            manager.close("test").await;
        })
        .await;
        let _ = std::fs::remove_dir_all(&dir);
        result.unwrap();
        let progress = progress.lock();
        for id in ["dl", "ul"] {
            assert!(progress.iter().any(|p| p["transferId"] == id
                && p["phase"] == "transferring"
                && p["transferred"].as_u64().is_some_and(|n| n > 0)));
        }
    }

    /// Real OpenSSH upload through `SftpManager` against a server that does NOT
    /// offer `hardlink@openssh.com`, so publication must use plain SSH_FXP_RENAME.
    /// Start sshd with `Subsystem sftp /usr/lib/openssh/sftp-server -P hardlink`
    /// (optionally also `posix-rename`). The SSH user must be able to write the
    /// test's temp directory, which this test makes world-writable. Optionally set
    /// `NEXUS_TEST_SFTP_KILL_CMD` to a shell command that kills the server's
    /// sftp-server mid-upload to exercise reconnect + mid-file resume.
    ///
    /// ```text
    /// NEXUS_TEST_SSH_KEY=/path/key NEXUS_TEST_SSH_PORT=2222 NEXUS_TEST_SSH_USER=me \
    ///   xvfb-run -a cargo test --lib real_openssh_upload_without_hardlink -- --ignored
    /// ```
    #[cfg(target_os = "linux")]
    #[tokio::test]
    #[ignore = "needs a local OpenSSH server with `sftp-server -P hardlink`"]
    async fn real_openssh_upload_without_hardlink() {
        use std::os::unix::fs::PermissionsExt;
        use tauri::Listener;
        let key = std::env::var("NEXUS_TEST_SSH_KEY").expect("set NEXUS_TEST_SSH_KEY");
        let port = std::env::var("NEXUS_TEST_SSH_PORT")
            .expect("set NEXUS_TEST_SSH_PORT")
            .parse()
            .expect("NEXUS_TEST_SSH_PORT must be a port number");
        let username = std::env::var("NEXUS_TEST_SSH_USER").unwrap_or_else(|_| "root".into());
        let kill = std::env::var("NEXUS_TEST_SFTP_KILL_CMD").ok();
        let app = tauri::Builder::<tauri::Wry>::default()
            .any_thread()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let manager = make_manager();
        let dir = std::env::temp_dir().join(format!("nexus-sftp-nolink-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o777)).unwrap();
        let path = |name: &str| dir.join(name).to_str().unwrap().to_owned();
        let req = ConnectRequest {
            host: "127.0.0.1".into(),
            port: Some(port),
            username,
            auth: Some(crate::ssh::session::AuthMethod::PrivateKey {
                path: key,
                passphrase: None,
            }),
            cols: 80,
            rows: 24,
            connect_timeout_secs: Some(5),
            legacy_crypto: None,
            config_id: None,
            sidecar: None,
        };
        let progress = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let events = progress.clone();
        let killed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let kill_once = killed.clone();
        app.listen("nx://sftp/progress", move |ev| {
            let p = serde_json::from_str::<serde_json::Value>(ev.payload()).unwrap();
            if let Some(cmd) = &kill {
                if p["transferId"] == "ul"
                    && p["transferred"].as_u64().is_some_and(|n| n > 8 << 20)
                    && !kill_once.swap(true, std::sync::atomic::Ordering::SeqCst)
                {
                    std::process::Command::new("sh")
                        .arg("-c")
                        .arg(cmd)
                        .status()
                        .unwrap();
                }
            }
            events.lock().push(p);
        });
        // ~23.4 MiB, deliberately not a multiple of the write chunk size.
        let bytes: Vec<u8> = (0..23 * 1024 * 1024 + 417_123)
            .map(|i: usize| (i.wrapping_mul(2_654_435_761) >> 13) as u8)
            .collect();
        let staging = |dir: &std::path::Path| {
            std::fs::read_dir(dir)
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| {
                    e.file_name()
                        .to_string_lossy()
                        .starts_with(".nexusterm-sftp-")
                })
                .count()
        };
        let result = tokio::time::timeout(Duration::from_secs(120), async {
            manager
                .connect(app.handle(), "test".into(), req)
                .await
                .unwrap();
            assert!(
                !manager
                    .connection("test")
                    .await
                    .unwrap()
                    .sftp
                    .supports_hardlink(),
                "server still advertises hardlink@openssh.com"
            );
            let (source, remote) = (path("source.bin"), path("remote.bin"));
            tokio::fs::write(&source, &bytes).await.unwrap();
            let n = manager
                .upload("test", &source, &remote, "ul", app.handle())
                .await
                .unwrap();
            assert_eq!(n, bytes.len() as u64);
            assert!(
                tokio::fs::read(&remote).await.unwrap() == bytes,
                "uploaded bytes differ"
            );
            assert_eq!(staging(&dir), 0, "staging directory left behind");

            // Same name again: refused, existing destination untouched.
            let other = path("other.bin");
            tokio::fs::write(&other, b"must not replace").await.unwrap();
            let err = manager
                .upload("test", &other, &remote, "ul2", app.handle())
                .await
                .unwrap_err();
            eprintln!("same-name upload error: {err:?}");
            assert!(
                tokio::fs::read(&remote).await.unwrap() == bytes,
                "destination was overwritten"
            );
            manager.close("test").await;
        })
        .await;
        let leftovers = staging(&dir);
        let _ = std::fs::remove_dir_all(&dir);
        result.unwrap();
        assert!(
            leftovers <= 1,
            "unexpected staging directories: {leftovers}"
        );
        let progress = progress.lock();
        assert!(progress.iter().any(|p| p["transferId"] == "ul"
            && p["phase"] == "transferring"
            && p["transferred"].as_u64().is_some_and(|n| n > 0)));
        if killed.load(std::sync::atomic::Ordering::SeqCst) {
            let phases: Vec<_> = progress
                .iter()
                .filter(|p| p["transferId"] == "ul" && p["phase"] != "transferring")
                .map(|p| format!("{}@{}", p["phase"], p["transferred"]))
                .collect();
            eprintln!("recovery phases: {phases:?}");
            assert!(progress.iter().any(|p| p["transferId"] == "ul"
                && p["phase"] == "resuming"
                && p["transferred"].as_u64().is_some_and(|n| n > 0)));
        }
    }

    #[test]
    fn cancel_unknown_transfer_is_noop() {
        let mgr = make_manager();
        // 不存在的 id：不能 panic，也不能凭空插入一条新记录
        mgr.cancel_transfer("ghost");
        assert!(mgr.transfers.lock().is_empty());
    }
}
