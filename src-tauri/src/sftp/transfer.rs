//! Same-panel transfer recovery. A transport retry never restarts publication.
use super::*;
use russh_sftp::{
    client::fs::File as RemoteFile,
    protocol::{FileAttributes, OpenFlags},
};
use sha2::{Digest, Sha256};
use std::{
    io::{self, SeekFrom},
    path::PathBuf,
    time::Instant,
};
use tokio::{fs, io::AsyncSeekExt};

const CHUNK: usize = 256 * 1024;
const MAX_RESUMES: usize = 3;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferError {
    code: &'static str,
    message: String,
}

impl From<SftpError> for TransferError {
    fn from(error: SftpError) -> Self {
        Self {
            code: match error {
                SftpError::Canceled => "canceled",
                SftpError::CanceledDisconnected => "canceledDisconnected",
                SftpError::Transport(_) => "disconnected",
                _ => "failed",
            },
            message: error.to_string(),
        }
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Transferring,
    Reconnecting,
    Resuming,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress<'a> {
    transfer_id: &'a str,
    transferred: u64,
    total: u64,
    phase: Phase,
}

struct TransferGuard<'a> {
    manager: &'a SftpManager,
    id: &'a str,
}

impl Drop for TransferGuard<'_> {
    fn drop(&mut self) {
        self.manager.transfers.lock().remove(self.id);
    }
}

impl SftpManager {
    pub async fn download(
        &self,
        id: &str,
        remote: &str,
        local: &str,
        transfer_id: &str,
        app: &AppHandle,
    ) -> Result<u64, TransferError> {
        self.transfer(id, remote, local, transfer_id, app, false)
            .await
            .map_err(Into::into)
    }

    pub async fn upload(
        &self,
        id: &str,
        local: &str,
        remote: &str,
        transfer_id: &str,
        app: &AppHandle,
    ) -> Result<u64, TransferError> {
        self.transfer(id, remote, local, transfer_id, app, true)
            .await
            .map_err(Into::into)
    }

    async fn transfer(
        &self,
        id: &str,
        remote: &str,
        local: &str,
        transfer_id: &str,
        app: &AppHandle,
        upload: bool,
    ) -> Result<u64, SftpError> {
        let panel = self
            .panels
            .lock()
            .get(id)
            .cloned()
            .ok_or_else(|| SftpError::NotFound(id.into()))?;
        let cancel = panel.closed.child_token();
        {
            use std::collections::hash_map::Entry;
            match self.transfers.lock().entry(transfer_id.into()) {
                Entry::Vacant(entry) => {
                    entry.insert(cancel.clone());
                }
                Entry::Occupied(_) => return Err(problem("Duplicate SFTP transfer ID")),
            }
        }
        let _guard = TransferGuard {
            manager: self,
            id: transfer_id,
        };
        let mut conn = self.connection(id).await?;
        let local = PathBuf::from(local);
        let mut job = if upload {
            Job::new(Location::Local(local), Location::Remote(remote.into()))
        } else {
            Job::new(Location::Remote(remote.into()), Location::Local(local))
        };
        let report = |phase, transferred, total| {
            let _ = app.emit(
                "nx://sftp/progress",
                Progress {
                    transfer_id,
                    transferred,
                    total,
                    phase,
                },
            );
        };
        let mut resumes = 0;
        let mut recovering = false;
        let result = loop {
            // Dropping an attempt closes its file handles. Pending writes are never
            // retried on user cancellation, and publication is not in this select.
            let attempt = tokio::select! {
                biased;
                _ = cancel.cancelled() => Err(SftpError::Canceled),
                result = job.attempt(&conn.sftp, resumes != 0, &report) => result,
            };
            match attempt {
                Ok(()) => {
                    if cancel.is_cancelled() {
                        break Err(SftpError::Canceled);
                    }
                    break job.publish(&conn.sftp).await;
                }
                Err(e @ SftpError::Transport(_)) => {
                    if upload && !job.checkpoint.pending.is_empty() && !conn.sftp.is_closed() {
                        // The former channel could still execute the in-flight write.
                        // Don't publish its inode via another channel in that case.
                        break Err(SftpError::Transport(crate::tr!(
                            "无法确认上一次写入已停止，请先重连再从头重试：{}",
                            "Cannot confirm the previous write has stopped; reconnect and retry from the start: {}", e
                        )));
                    }
                    if resumes == MAX_RESUMES {
                        break Err(e);
                    }
                    recovering = true;
                    report(Phase::Reconnecting, job.checkpoint.offset, job.total());
                    match self.recover(app, id, &panel, &conn, &cancel).await {
                        Ok(next) => {
                            conn = next;
                            recovering = false;
                        }
                        // Authentication/host-key/subsystem errors are terminal for recovery,
                        // but the panel still needs to show that its channel is disconnected.
                        Err(SftpError::Canceled) => break Err(SftpError::Canceled),
                        Err(e) => break Err(SftpError::Transport(e.to_string())),
                    }
                    resumes += 1;
                }
                Err(e) => break Err(e),
            }
        };
        let still_current = self
            .connection(id)
            .await
            .is_ok_and(|current| Arc::ptr_eq(&current, &conn));
        result.map_err(|error| match (&job.stage, error) {
            (_, SftpError::Canceled) if (recovering || conn.sftp.is_closed()) && still_current => {
                SftpError::CanceledDisconnected
            }
            (stage, SftpError::Transport(e)) if !still_current => problem(
                stage
                    .as_ref()
                    .map_or(e.clone(), |stage| stage.with_orphan(&e)),
            ),
            (_, SftpError::Canceled) => SftpError::Canceled,
            (Some(stage), SftpError::Transport(e)) => SftpError::Transport(stage.with_orphan(&e)),
            (Some(stage), e) => problem(stage.with_orphan(&e.to_string())),
            (None, e) => e,
        })
    }
}

fn problem(message: impl Into<String>) -> SftpError {
    SftpError::Remote(message.into())
}
fn source_changed() -> SftpError {
    problem(crate::tr!(
        "源文件已改变或无法验证，请从头重试",
        "Source changed or could not be verified; retry from the start"
    ))
}
fn partial_changed() -> SftpError {
    problem(crate::tr!(
        "临时文件已改变或无法验证，未写入目标文件",
        "Partial file changed or could not be verified; destination was not published"
    ))
}
fn exists() -> SftpError {
    problem(crate::tr!("目标已存在。请先移走目标文件再重试；传输不会覆盖现有文件。", "Destination already exists. Move it aside before retrying; transfers do not overwrite existing files."))
}
fn local_io(e: io::Error) -> SftpError {
    problem(e.to_string())
}

#[derive(Clone, Debug)]
enum Location {
    Local(PathBuf),
    Remote(String),
}

impl Location {
    fn display(&self) -> String {
        match self {
            Self::Local(p) => p.display().to_string(),
            Self::Remote(p) => p.clone(),
        }
    }

    fn child(&self, name: &str) -> Self {
        match self {
            Self::Local(p) => Self::Local(p.join(name)),
            Self::Remote(p) => Self::Remote(format!("{}/{name}", p.trim_end_matches('/'))),
        }
    }

    async fn parent_and_name(&self, s: &SftpSession) -> Result<(Self, String), SftpError> {
        match self {
            Self::Local(p) => {
                let parent = p
                    .parent()
                    .filter(|p| p.is_absolute())
                    .ok_or_else(|| problem("Expected an absolute local path"))?;
                let name = p
                    .file_name()
                    .and_then(|s| s.to_str())
                    .ok_or_else(|| problem("Missing local file name"))?;
                Ok((
                    Self::Local(fs::canonicalize(parent).await.map_err(local_io)?),
                    name.into(),
                ))
            }
            Self::Remote(p) => {
                let (parent, name) = p
                    .rsplit_once('/')
                    .filter(|_| p.starts_with('/'))
                    .ok_or_else(|| problem("Expected an absolute remote path"))?;
                if matches!(name, "" | "." | "..") {
                    return Err(problem("Missing remote file name"));
                }
                Ok((
                    Self::Remote(
                        s.canonicalize(if parent.is_empty() { "/" } else { parent })
                            .await?,
                    ),
                    name.into(),
                ))
            }
        }
    }

    async fn attrs(&self, s: &SftpSession) -> Result<Option<Stamp>, SftpError> {
        match self {
            Self::Local(p) => match fs::symlink_metadata(p).await {
                Ok(meta) => Ok(Some(Stamp::local(meta))),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(local_io(e)),
            },
            Self::Remote(p) => match s.symlink_metadata(p).await {
                Ok(meta) => Ok(Some(Stamp::remote(meta))),
                Err(ClientError::Status(st)) if st.status_code == StatusCode::NoSuchFile => {
                    Ok(None)
                }
                Err(e) => Err(e.into()),
            },
        }
    }

    async fn open(&self, s: &SftpSession, mode: Access) -> Result<Endpoint, SftpError> {
        match self {
            Self::Local(p) => {
                let mut options = fs::OpenOptions::new();
                options.read(true).write(!matches!(mode, Access::Read));
                if matches!(mode, Access::Exclusive) {
                    options.create_new(true);
                    #[cfg(unix)]
                    options.mode(0o600);
                }
                Ok(Endpoint::Local(options.open(p).await.map_err(local_io)?))
            }
            Self::Remote(p) => {
                let flags = match mode {
                    Access::Read => OpenFlags::READ,
                    Access::Update => OpenFlags::READ | OpenFlags::WRITE,
                    Access::Exclusive => {
                        OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::READ | OpenFlags::WRITE
                    }
                };
                let attrs = FileAttributes {
                    permissions: matches!(mode, Access::Exclusive).then_some(0o600),
                    ..FileAttributes::empty()
                };
                Ok(Endpoint::Remote(
                    s.open_with_flags_and_attributes(p, flags, attrs).await?,
                ))
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Stamp {
    size: Option<u64>,
    regular: bool,
    permissions: Option<u32>,
    modified: Option<std::time::Duration>,
    #[cfg(unix)]
    identity: Option<(u64, u64, i64, i64)>,
}

impl Stamp {
    fn local(meta: std::fs::Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Self {
            size: Some(meta.len()),
            regular: meta.is_file(),
            #[cfg(unix)]
            permissions: Some(meta.mode()),
            #[cfg(not(unix))]
            permissions: None,
            modified: meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()),
            #[cfg(unix)]
            identity: Some((meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec())),
        }
    }
    fn remote(meta: FileAttributes) -> Self {
        Self {
            size: meta.size,
            regular: meta.file_type().is_file(),
            permissions: meta.permissions,
            modified: meta.mtime.map(|m| Duration::from_secs(m.into())),
            #[cfg(unix)]
            identity: None,
        }
    }

    fn required_len(&self) -> Option<u64> {
        self.size.filter(|_| self.regular)
    }
}

#[derive(Clone, Copy)]
enum Access {
    Read,
    Update,
    Exclusive,
}
enum Endpoint {
    Local(fs::File),
    Remote(RemoteFile),
}

impl Endpoint {
    async fn read(&mut self, buf: &mut [u8]) -> Result<usize, SftpError> {
        match self {
            Self::Local(f) => f.read(buf).await.map_err(local_io),
            Self::Remote(f) => f.read(buf).await.map_err(remote_io),
        }
    }
    async fn write(&mut self, buf: &[u8]) -> Result<usize, SftpError> {
        match self {
            Self::Local(f) => {
                let n = f.write(buf).await.map_err(local_io)?;
                f.flush().await.map_err(local_io)?;
                Ok(n)
            }
            Self::Remote(f) => Ok(f.write_confirmed(buf).await?),
        }
    }
    async fn seek(&mut self, offset: u64) -> Result<(), SftpError> {
        match self {
            Self::Local(f) => f.seek(SeekFrom::Start(offset)).await.map_err(local_io)?,
            Self::Remote(f) => f.seek(SeekFrom::Start(offset)).await.map_err(remote_io)?,
        };
        Ok(())
    }
    async fn stamp(&self) -> Result<Stamp, SftpError> {
        match self {
            Self::Local(f) => Ok(Stamp::local(f.metadata().await.map_err(local_io)?)),
            Self::Remote(f) => Ok(Stamp::remote(f.metadata().await?)),
        }
    }
    async fn finish(self, dest: bool) -> Result<(), SftpError> {
        match self {
            Self::Local(f) if dest => f.sync_all().await.map_err(local_io),
            Self::Local(_) => Ok(()),
            Self::Remote(f) => {
                if dest {
                    f.sync_all().await?;
                }
                f.close().await.map_err(remote_io)
            }
        }
    }
}

struct Stage {
    dir: Location,
    part: Location,
    ready: bool,
    parent: Location,
    #[cfg(unix)]
    identity: Option<(u64, u64, i64, i64)>,
}

impl Stage {
    async fn create(s: &SftpSession, parent: &Location) -> Result<Self, SftpError> {
        let dir = parent.child(&format!(".nexusterm-sftp-{}.partial", uuid::Uuid::new_v4()));
        match &dir {
            Location::Local(p) => {
                let mut builder = fs::DirBuilder::new();
                #[cfg(unix)]
                builder.mode(0o700);
                builder.create(p).await.map_err(local_io)?;
            }
            Location::Remote(p) => {
                let attrs = FileAttributes {
                    permissions: Some(0o700),
                    ..FileAttributes::empty()
                };
                s.create_dir_with_attributes(p, attrs).await?;
            }
        }
        // The second random name is an ownership capability within the exclusively
        // created directory. A resume never searches for or adopts named partials.
        let part = dir.child(&format!("data-{}", uuid::Uuid::new_v4()));
        Ok(Self {
            dir,
            part,
            ready: false,
            parent: parent.clone(),
            #[cfg(unix)]
            identity: None,
        })
    }

    // Reject a staging directory that now resolves through a different path,
    // for example after a parent was replaced with a symlink. SFTP v3 has no
    // directory handle-relative open/link/unlink; callers must still keep the
    // enclosing directories stable while a task is active.
    async fn verify_path(&self, s: &SftpSession) -> Result<(), SftpError> {
        match (&self.dir, &self.parent) {
            (Location::Local(dir), Location::Local(parent)) => {
                let actual = fs::canonicalize(dir).await.map_err(local_io)?;
                if &actual != dir || actual.parent() != Some(parent.as_path()) {
                    return Err(partial_changed());
                }
            }
            (Location::Remote(dir), Location::Remote(parent)) => {
                let actual = s.canonicalize(dir).await?;
                if &actual != dir
                    || !actual.starts_with(&format!("{}/", parent.trim_end_matches('/')))
                {
                    return Err(partial_changed());
                }
            }
            _ => unreachable!(),
        }
        Ok(())
    }

    fn with_orphan(&self, message: &str) -> String {
        crate::tr!(
            "{}；可能留下临时目录 {}",
            "{}; temporary directory may remain at {}",
            message,
            self.dir.display()
        )
    }

    async fn cleanup(&self, s: &SftpSession) {
        if self.verify_path(s).await.is_err() {
            return;
        }
        match (&self.dir, &self.part) {
            (Location::Local(dir), Location::Local(part)) => {
                if fs::remove_file(part).await.is_ok() {
                    let _ = fs::remove_dir(dir).await;
                }
            }
            (Location::Remote(dir), Location::Remote(part)) => {
                if s.remove_file(part).await.is_ok() {
                    let _ = s.remove_dir(dir).await;
                }
            }
            _ => unreachable!(),
        }
    }
}

#[derive(Default)]
struct Checkpoint {
    offset: u64,
    hash: Sha256,
    // The one unacknowledged write might have succeeded wholly or in part.
    pending: Vec<u8>,
}

impl Checkpoint {
    fn validate(&mut self, mut hash: Sha256, tail: &[u8]) -> Result<(), SftpError> {
        if self.hash.clone().finalize() != hash.clone().finalize()
            || !self.pending.starts_with(tail)
        {
            return Err(partial_changed());
        }
        hash.update(tail);
        self.offset += tail.len() as u64;
        self.hash = hash;
        self.pending.clear();
        Ok(())
    }
}

struct Job {
    source: Location,
    target: Location,
    canonical_target: Option<(Location, Location)>,
    source_stamp: Option<Stamp>,
    source_hash: Option<[u8; 32]>,
    stage: Option<Stage>,
    checkpoint: Checkpoint,
}

impl Job {
    fn new(source: Location, target: Location) -> Self {
        Self {
            source,
            target,
            canonical_target: None,
            source_stamp: None,
            source_hash: None,
            stage: None,
            checkpoint: Checkpoint::default(),
        }
    }

    fn total(&self) -> u64 {
        self.source_stamp.as_ref().and_then(|s| s.size).unwrap_or(0)
    }

    async fn attempt(
        &mut self,
        s: &SftpSession,
        resumed: bool,
        report: &impl Fn(Phase, u64, u64),
    ) -> Result<(), SftpError> {
        if resumed {
            report(Phase::Resuming, self.checkpoint.offset, self.total());
        }
        if self.canonical_target.is_none() {
            let (parent, name) = self.target.parent_and_name(s).await?;
            self.canonical_target = Some((parent.child(&name), parent));
        }
        let (target, parent) = self.canonical_target.as_ref().unwrap();
        if target.attrs(s).await?.is_some() {
            return Err(exists());
        }
        if matches!(target, Location::Remote(_)) && !s.supports_hardlink() {
            return Err(problem(crate::tr!("服务器不支持 hardlink@openssh.com，无法安全发布上传文件。", "Server lacks hardlink@openssh.com; enable it or use another destination to publish uploads safely.")));
        }
        // Canonical target parent is resolved once. Source is checked both by path
        // and by handle and must be a regular file (not a symlink).
        let stamp = self
            .source
            .attrs(s)
            .await?
            .filter(|m| m.required_len().is_some())
            .ok_or_else(source_changed)?;
        if self.source_stamp.as_ref().is_some_and(|old| old != &stamp) {
            return Err(source_changed());
        }
        if self.source_stamp.is_none() {
            self.source_stamp = Some(stamp.clone());
        }
        let mut src = self.source.open(s, Access::Read).await?;
        if src.stamp().await? != stamp {
            return Err(source_changed());
        }
        let total = self.total();
        let mut buf = vec![0; CHUNK];
        if self.source_hash.is_none() || resumed {
            // A closed local stream does not prove that the server finished its
            // in-flight write. Bind the entire uncertain write (not just the tail
            // already visible on disk) to the same source snapshot we hash here.
            // Any late application at that offset must then be idempotent.
            let cp = &self.checkpoint;
            let hash = if cp.pending.is_empty() {
                hash_exact(&mut src, total, &mut buf, source_changed).await?
            } else {
                let tail_at = cp.offset;
                let pending_len = cp.pending.len();
                let remaining = total
                    .checked_sub(tail_at)
                    .and_then(|n| n.checked_sub(pending_len as u64))
                    .ok_or_else(partial_changed)?;
                let mut hash = hash_exact(&mut src, tail_at, &mut buf, source_changed).await?;
                let pending = &mut buf[..pending_len];
                read_exact(&mut src, pending, source_changed).await?;
                if pending != cp.pending.as_slice() {
                    return Err(source_changed());
                }
                hash.update(pending);
                hash_remaining(&mut src, remaining, &mut buf, source_changed, hash).await?
            };
            if src.read(&mut buf[..1]).await? != 0
                || src.stamp().await? != stamp
                || self.source.attrs(s).await?.as_ref() != Some(&stamp)
            {
                return Err(source_changed());
            }
            let digest = hash.finalize().into();
            if self.source_hash.is_some_and(|old| old != digest) {
                return Err(source_changed());
            }
            self.source_hash = Some(digest);
        }
        // If creation's reply was lost, never adopt the resulting path. Start with
        // a fresh capability while the checkpoint is still zero.
        if !self.stage.as_ref().is_some_and(|stage| stage.ready)
            || (resumed && self.checkpoint.offset == 0 && self.checkpoint.pending.is_empty())
        {
            self.stage = Some(Stage::create(s, parent).await?);
        }
        let stage = self.stage.as_mut().unwrap();
        stage.verify_path(s).await?;
        let mut dest = if stage.ready {
            let path_stamp = stage.part.attrs(s).await?.ok_or_else(partial_changed)?;
            let len = path_stamp.required_len().ok_or_else(partial_changed)?;
            #[cfg(unix)]
            if let Some((dev, ino, ..)) = stage.identity {
                if !path_stamp
                    .identity
                    .is_some_and(|(d, i, ..)| (d, i) == (dev, ino))
                {
                    return Err(partial_changed());
                }
            }
            let cp = &mut self.checkpoint;
            let tail_len = len
                .checked_sub(cp.offset)
                .filter(|len| *len <= cp.pending.len() as u64)
                .ok_or_else(partial_changed)?;
            let mut file = stage.part.open(s, Access::Update).await?;
            if file.stamp().await? != path_stamp {
                return Err(partial_changed());
            }
            let hash = hash_exact(&mut file, cp.offset, &mut buf, partial_changed).await?;
            let mut tail = vec![0; tail_len as usize];
            read_exact(&mut file, &mut tail, partial_changed).await?;
            if file.read(&mut buf[..1]).await? != 0
                || file.stamp().await? != path_stamp
                || stage.part.attrs(s).await?.as_ref() != Some(&path_stamp)
            {
                return Err(partial_changed());
            }
            cp.validate(hash, &tail)?;
            file
        } else {
            let file = stage.part.open(s, Access::Exclusive).await?;
            let made = file.stamp().await?;
            if made.required_len() != Some(0)
                || made.permissions.is_some_and(|mode| mode & 0o077 != 0)
            {
                return Err(partial_changed());
            }
            #[cfg(unix)]
            {
                stage.identity = made.identity;
            }
            stage.ready = true;
            file
        };
        let cp = &mut self.checkpoint;
        src.seek(cp.offset).await?;
        dest.seek(cp.offset).await?;
        report(Phase::Transferring, cp.offset, total);
        let mut last = Instant::now();
        while cp.offset < total {
            let want = (total - cp.offset).min(CHUNK as u64) as usize;
            let n = src.read(&mut buf[..want]).await?;
            if n == 0 {
                return Err(source_changed());
            }
            let mut next = &buf[..n];
            while !next.is_empty() {
                cp.pending.clear();
                cp.pending.extend_from_slice(next);
                let written = dest.write(next).await?;
                if written == 0 {
                    return Err(problem("Transfer write made no progress"));
                }
                cp.offset += written as u64;
                cp.hash.update(&next[..written]);
                cp.pending.clear();
                next = &next[written..];
            }
            if last.elapsed().as_millis() >= 120 {
                report(Phase::Transferring, cp.offset, total);
                last = Instant::now();
            }
        }
        let expected: [u8; 32] = cp.hash.clone().finalize().into();
        if Some(expected) != self.source_hash
            || src.read(&mut buf[..1]).await? != 0
            || src.stamp().await? != stamp
            || self.source.attrs(s).await?.as_ref() != Some(&stamp)
        {
            return Err(source_changed());
        }
        src.finish(false).await?;
        dest.finish(true).await?;
        stage.verify_path(s).await?;
        // Reopen by name before publication: verify the actual staging file, not
        // just the handle that used to refer to something at that name.
        let staged_stamp = stage
            .part
            .attrs(s)
            .await?
            .filter(|m| m.required_len() == Some(total))
            .ok_or_else(partial_changed)?;
        let mut staged = stage.part.open(s, Access::Read).await?;
        let actual: [u8; 32] = hash_exact(&mut staged, total, &mut buf, partial_changed)
            .await?
            .finalize()
            .into();
        #[cfg(unix)]
        if let Some((dev, ino, ..)) = stage.identity {
            if !staged_stamp
                .identity
                .is_some_and(|(d, i, ..)| (d, i) == (dev, ino))
            {
                return Err(partial_changed());
            }
        }
        if actual != expected
            || staged.stamp().await? != staged_stamp
            || stage.part.attrs(s).await?.as_ref() != Some(&staged_stamp)
        {
            return Err(partial_changed());
        }
        staged.finish(false).await?;
        Ok(())
    }

    async fn publish(&self, s: &SftpSession) -> Result<u64, SftpError> {
        let stage = self.stage.as_ref().unwrap();
        let (target, _) = self.canonical_target.as_ref().unwrap();
        // Single publication attempt. A link creates a new name or fails, even
        // if a different file/symlink appears after the earlier existence check.
        match (&stage.part, target) {
            (Location::Local(part), Location::Local(dest)) => match fs::hard_link(part, dest).await {
                Ok(()) => (),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Err(exists()),
                Err(e) => return Err(problem(crate::tr!("无法安全发布本地文件（需要支持硬链接的目标文件系统）：{}", "Can't publish safely (destination filesystem must support hard links): {}", e))),
            },
            (Location::Remote(part), Location::Remote(dest)) => match s.hardlink(part, dest).await {
                Ok(true) => (),
                Ok(false) => return Err(problem("Server does not support safe no-overwrite publication (hardlink@openssh.com)")),
                Err(e) => match SftpError::from(e) {
                    SftpError::Transport(e) => return Err(SftpError::Transport(crate::tr!("发布结果未知，请检查目标文件；未重试：{}", "Publication outcome unknown; inspect the destination. Not retried: {}", e))),
                    e => return Err(problem(crate::tr!("无法安全发布；请检查是否有同名目标及服务器的硬链接权限：{}", "Couldn't publish safely; check whether the destination exists and whether the server permits hard links: {}", e))),
                },
            },
            _ => unreachable!(),
        }
        stage.cleanup(s).await;
        Ok(self.total())
    }
}

async fn hash_exact(
    file: &mut Endpoint,
    remaining: u64,
    buf: &mut [u8],
    err: fn() -> SftpError,
) -> Result<Sha256, SftpError> {
    hash_remaining(file, remaining, buf, err, Sha256::new()).await
}

async fn hash_remaining(
    file: &mut Endpoint,
    mut remaining: u64,
    buf: &mut [u8],
    err: fn() -> SftpError,
    mut hash: Sha256,
) -> Result<Sha256, SftpError> {
    while remaining != 0 {
        let cap = remaining.min(buf.len() as u64) as usize;
        let n = file.read(&mut buf[..cap]).await?;
        if n == 0 {
            return Err(err());
        }
        hash.update(&buf[..n]);
        remaining -= n as u64;
    }
    Ok(hash)
}

async fn read_exact(
    file: &mut Endpoint,
    mut buf: &mut [u8],
    err: fn() -> SftpError,
) -> Result<(), SftpError> {
    while !buf.is_empty() {
        let n = file.read(buf).await?;
        if n == 0 {
            return Err(err());
        }
        buf = &mut buf[n..];
    }
    Ok(())
}

#[cfg(test)]
mod tests;
