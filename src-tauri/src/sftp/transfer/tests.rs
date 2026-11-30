use super::*;
use russh_sftp::{
    extensions::HARDLINK,
    protocol::{self as p, Attrs, Data, Handle, Name, Packet, Status, Version},
    server,
};
use std::{
    fs as disk,
    io::{Read, Seek, Write},
};

struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("nexus-sftp-test-{}", uuid::Uuid::new_v4()));
        disk::create_dir(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = disk::remove_dir_all(&self.0);
    }
}

#[derive(Clone, Copy)]
enum Fault {
    None,
    FirstPath,
    SourceRead(u64),
    WritePartial(u64),
    WriteNone,
    Deny,
    PublishLost,
    // Another writer creates the target between the client's final existence
    // check and the server executing SSH_FXP_RENAME.
    RaceRename,
}

struct Server {
    root: PathBuf,
    files: HashMap<String, disk::File>,
    fault: Fault,
    drop_stream: CancellationToken,
    source_read: Arc<std::sync::atomic::AtomicU64>,
    // Whether hardlink@openssh.com is advertised and served.
    hardlink: bool,
}
fn status(id: u32) -> Status {
    Status {
        id,
        status_code: StatusCode::Ok,
        error_message: String::new(),
        language_tag: String::new(),
    }
}
fn io_status(e: io::Error) -> StatusCode {
    match e.kind() {
        io::ErrorKind::NotFound => StatusCode::NoSuchFile,
        io::ErrorKind::PermissionDenied => StatusCode::PermissionDenied,
        _ => StatusCode::Failure,
    }
}
impl Server {
    fn path(&self, path: &str) -> PathBuf {
        self.root.join(path.trim_start_matches('/'))
    }
}
impl server::Handler for Server {
    type Error = StatusCode;
    fn unimplemented(&self) -> StatusCode {
        StatusCode::OpUnsupported
    }
    async fn init(&mut self, _: u32, _: HashMap<String, String>) -> Result<Version, StatusCode> {
        let mut v = Version::new();
        if self.hardlink {
            v.extensions.insert(HARDLINK.into(), "1".into());
        }
        Ok(v)
    }
    async fn realpath(&mut self, id: u32, path: String) -> Result<Name, StatusCode> {
        Ok(Name {
            id,
            files: vec![p::File::dummy(path)],
        })
    }
    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
        if matches!(self.fault, Fault::FirstPath) {
            self.drop_stream.cancel();
            return Err(StatusCode::ConnectionLost);
        }
        if matches!(self.fault, Fault::Deny) {
            return Err(StatusCode::PermissionDenied);
        }
        let attrs = disk::symlink_metadata(self.path(&path)).map_err(io_status)?;
        Ok(Attrs {
            id,
            attrs: test_attrs(&attrs),
        })
    }
    async fn fstat(&mut self, id: u32, handle: String) -> Result<Attrs, StatusCode> {
        let attrs = self.files[&handle].metadata().map_err(io_status)?;
        Ok(Attrs {
            id,
            attrs: test_attrs(&attrs),
        })
    }
    async fn mkdir(
        &mut self,
        id: u32,
        path: String,
        _: FileAttributes,
    ) -> Result<Status, StatusCode> {
        disk::create_dir(self.path(&path)).map_err(io_status)?;
        Ok(status(id))
    }
    async fn rmdir(&mut self, id: u32, path: String) -> Result<Status, StatusCode> {
        disk::remove_dir(self.path(&path)).map_err(io_status)?;
        Ok(status(id))
    }
    async fn remove(&mut self, id: u32, path: String) -> Result<Status, StatusCode> {
        disk::remove_file(self.path(&path)).map_err(io_status)?;
        Ok(status(id))
    }
    // No-clobber SSH_FXP_RENAME as OpenSSH's sftp-server does it: link + unlink.
    async fn rename(
        &mut self,
        id: u32,
        oldpath: String,
        newpath: String,
    ) -> Result<Status, StatusCode> {
        let (from, to) = (self.path(&oldpath), self.path(&newpath));
        if matches!(self.fault, Fault::RaceRename) {
            disk::write(&to, b"raced").unwrap();
        }
        disk::hard_link(&from, &to).map_err(io_status)?;
        disk::remove_file(&from).map_err(io_status)?;
        if matches!(self.fault, Fault::PublishLost) {
            self.drop_stream.cancel();
            return Err(StatusCode::ConnectionLost);
        }
        Ok(status(id))
    }
    async fn open(
        &mut self,
        id: u32,
        path: String,
        flags: OpenFlags,
        _: FileAttributes,
    ) -> Result<Handle, StatusCode> {
        let file = disk::OpenOptions::new()
            .read(flags.contains(OpenFlags::READ))
            .write(flags.contains(OpenFlags::WRITE))
            .create_new(flags.contains(OpenFlags::EXCLUDE))
            .open(self.path(&path))
            .map_err(io_status)?;
        let handle = format!("{path}:{}", uuid::Uuid::new_v4());
        self.files.insert(handle.clone(), file);
        Ok(Handle { id, handle })
    }
    async fn close(&mut self, id: u32, handle: String) -> Result<Status, StatusCode> {
        self.files.remove(&handle);
        Ok(status(id))
    }
    async fn read(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        len: u32,
    ) -> Result<Data, StatusCode> {
        // Fault before the copy pass reaches `at` (the source is read once, in order).
        if handle.starts_with("/source:")
            && matches!(self.fault, Fault::SourceRead(at) if offset >= at)
        {
            self.drop_stream.cancel();
            return Err(StatusCode::ConnectionLost);
        }
        let file = self.files.get_mut(&handle).unwrap();
        file.seek(SeekFrom::Start(offset)).map_err(io_status)?;
        let mut data = vec![0; (len as usize).min(64 * 1024)];
        let n = file.read(&mut data).map_err(io_status)?;
        data.truncate(n);
        if data.is_empty() {
            return Err(StatusCode::Eof);
        }
        if handle.starts_with("/source:") {
            self.source_read
                .fetch_add(n as u64, std::sync::atomic::Ordering::Relaxed);
        }
        Ok(Data { id, data })
    }
    async fn write(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        data: Vec<u8>,
    ) -> Result<Status, StatusCode> {
        let file = self.files.get_mut(&handle).unwrap();
        file.seek(SeekFrom::Start(offset)).map_err(io_status)?;
        if matches!(self.fault, Fault::WriteNone) {
            self.drop_stream.cancel();
            return Err(StatusCode::ConnectionLost);
        }
        if matches!(self.fault, Fault::WritePartial(at) if offset >= at) {
            file.write_all(&data[..data.len().min(27)])
                .map_err(io_status)?;
            self.drop_stream.cancel();
            return Err(StatusCode::ConnectionLost);
        }
        file.write_all(&data).map_err(io_status)?;
        Ok(status(id))
    }
    async fn extended(
        &mut self,
        id: u32,
        request: String,
        data: Vec<u8>,
    ) -> Result<Packet, StatusCode> {
        if request != HARDLINK || !self.hardlink {
            return Err(StatusCode::OpUnsupported);
        }
        fn path(data: &mut &[u8]) -> String {
            let len = u32::from_be_bytes(data[..4].try_into().unwrap()) as usize;
            let name = String::from_utf8(data[4..4 + len].to_vec()).unwrap();
            *data = &data[4 + len..];
            name
        }
        let mut data = data.as_slice();
        let from = self.path(&path(&mut data));
        let to = self.path(&path(&mut data));
        disk::hard_link(from, to).map_err(io_status)?;
        if matches!(self.fault, Fault::PublishLost) {
            self.drop_stream.cancel();
            return Err(StatusCode::ConnectionLost);
        }
        Ok(Packet::Status(status(id)))
    }
}

// Keep metadata precision analogous to real SFTP v3, including on Windows.
fn test_attrs(meta: &disk::Metadata) -> FileAttributes {
    FileAttributes {
        size: Some(meta.len()),
        permissions: Some(if meta.is_file() { 0o100600 } else { 0o040700 }),
        mtime: Some(
            meta.modified()
                .unwrap()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs() as u32,
        ),
        ..FileAttributes::empty()
    }
}

async fn link(root: &Sandbox, fault: Fault) -> SftpSession {
    link_with(root, fault, true, Arc::default()).await
}

/// A server without hardlink@openssh.com (nor fsync/limits/posix-rename).
async fn link_plain(root: &Sandbox, fault: Fault) -> SftpSession {
    link_with(root, fault, false, Arc::default()).await
}

async fn link_counting(
    root: &Sandbox,
    fault: Fault,
    source_read: Arc<std::sync::atomic::AtomicU64>,
) -> SftpSession {
    link_with(root, fault, true, source_read).await
}

async fn link_with(
    root: &Sandbox,
    fault: Fault,
    hardlink: bool,
    source_read: Arc<std::sync::atomic::AtomicU64>,
) -> SftpSession {
    let (client, mut relay_a) = tokio::io::duplex(32 * 1024);
    let (server, mut relay_b) = tokio::io::duplex(32 * 1024);
    let drop_stream = CancellationToken::new();
    server::run(
        server,
        Server {
            root: root.0.clone(),
            files: HashMap::new(),
            fault,
            drop_stream: drop_stream.clone(),
            source_read,
            hardlink,
        },
    )
    .await;
    tokio::spawn(async move {
        tokio::select! {
            biased;
            _ = drop_stream.cancelled() => (),
            _ = tokio::io::copy_bidirectional(&mut relay_a, &mut relay_b) => (),
        }
    });
    SftpSession::new(client).await.unwrap()
}

struct Fixture {
    local: Sandbox,
    remote: Sandbox,
    bytes: Vec<u8>,
    upload: bool,
}
impl Fixture {
    fn new(upload: bool) -> Self {
        let f = Self {
            local: Sandbox::new(),
            remote: Sandbox::new(),
            bytes: (0..CHUNK * 2 + 159)
                .map(|i| ((i / 17 + i) % 251) as u8)
                .collect(),
            upload,
        };
        disk::write(f.source(), &f.bytes).unwrap();
        f
    }
    fn source(&self) -> PathBuf {
        (if self.upload {
            &self.local
        } else {
            &self.remote
        })
        .0
        .join("source")
    }
    fn target(&self) -> PathBuf {
        (if self.upload {
            &self.remote
        } else {
            &self.local
        })
        .0
        .join("target")
    }
    fn job(&self) -> Job {
        if self.upload {
            Job::new(
                Location::Local(self.source()),
                Location::Remote("/target".into()),
            )
        } else {
            Job::new(
                Location::Remote("/source".into()),
                Location::Local(self.target()),
            )
        }
    }
    fn part(&self, job: &Job) -> PathBuf {
        match &job.stage.as_ref().unwrap().part {
            Location::Local(p) => p.clone(),
            Location::Remote(p) => self.remote.0.join(p.trim_start_matches('/')),
        }
    }
}

async fn interrupted(upload: bool, initial: bool) {
    interrupted_on(upload, initial, true).await;
}

async fn interrupted_on(upload: bool, initial: bool, hardlink: bool) {
    let f = Fixture::new(upload);
    let mut job = f.job();
    let connect = |fault| link_with(&f.remote, fault, hardlink, Arc::default());
    let first = connect(match (upload, initial) {
        (true, true) => Fault::WriteNone,
        (true, false) => Fault::WritePartial(1),
        (false, true) => Fault::SourceRead(0),
        (false, false) => Fault::SourceRead(1),
    })
    .await;
    assert_eq!(first.supports_hardlink(), hardlink);
    assert!(matches!(
        job.attempt(&first, false, &|_, _, _| ()).await,
        Err(SftpError::Transport(_))
    ));
    let before = job.checkpoint.offset;
    assert_eq!(before == 0, initial);
    assert!(!f.target().exists());
    let expected = if initial {
        0
    } else {
        disk::metadata(f.part(&job)).unwrap().len()
    };
    if upload && !initial {
        assert_eq!(expected, before + 27);
    }
    let second = connect(Fault::None).await;
    let start = parking_lot::Mutex::new(None);
    job.attempt(&second, true, &|phase, bytes, _| {
        if matches!(phase, Phase::Transferring) {
            start.lock().get_or_insert(bytes);
        }
    })
    .await
    .unwrap();
    assert_eq!(*start.lock(), Some(expected));
    assert!(!f.target().exists());
    assert_eq!(job.publish(&second).await.unwrap(), f.bytes.len() as u64);
    assert_eq!(disk::read(f.target()).unwrap(), f.bytes);
    assert!(!f.part(&job).exists());
    assert!(!f.part(&job).parent().unwrap().exists());
}

#[tokio::test]
async fn download_recovers_at_zero() {
    interrupted(false, true).await;
}
#[tokio::test]
async fn download_recovers_mid_file() {
    interrupted(false, false).await;
}
#[tokio::test]
async fn upload_recovers_at_zero() {
    interrupted(true, true).await;
}
#[tokio::test]
async fn upload_recovers_mid_file_with_unacknowledged_tail() {
    interrupted(true, false).await;
}

#[tokio::test]
async fn source_and_partial_mutations_fail_closed() {
    for change_source in [false, true] {
        let f = Fixture::new(true);
        let mut job = f.job();
        let first = link(&f.remote, Fault::WritePartial(1)).await;
        assert!(matches!(
            job.attempt(&first, false, &|_, _, _| ()).await,
            Err(SftpError::Transport(_))
        ));
        let path = if change_source {
            f.source()
        } else {
            f.part(&job)
        };
        let mut file = disk::OpenOptions::new().write(true).open(path).unwrap();
        file.write_all(&[123]).unwrap(); // Same size.
        let second = link(&f.remote, Fault::None).await;
        assert!(matches!(
            job.attempt(&second, true, &|_, _, _| ()).await,
            Err(SftpError::Remote(_))
        ));
        assert!(!f.target().exists());
    }
}

#[tokio::test]
async fn upload_rejects_mismatched_pending_bytes_beyond_visible_tail() {
    let f = Fixture::new(true);
    let mut job = f.job();
    let first = link(&f.remote, Fault::WritePartial(1)).await;
    assert!(matches!(
        job.attempt(&first, false, &|_, _, _| ()).await,
        Err(SftpError::Transport(_))
    ));
    let visible_tail = disk::metadata(f.part(&job)).unwrap().len() - job.checkpoint.offset;
    // Model a transient source mutation during the in-flight write that was
    // reverted before reconnect. The already visible bytes still match.
    job.checkpoint.pending[visible_tail as usize] ^= 1;
    let second = link(&f.remote, Fault::None).await;
    assert!(matches!(
        job.attempt(&second, true, &|_, _, _| ()).await,
        Err(SftpError::Remote(_))
    ));
    assert!(!f.target().exists());
}

#[tokio::test]
async fn existing_and_raced_targets_are_untouched() {
    for upload in [false, true] {
        let f = Fixture::new(upload);
        let s = link(&f.remote, Fault::None).await;
        disk::write(f.target(), b"original").unwrap();
        let mut job = f.job();
        assert!(matches!(
            job.attempt(&s, false, &|_, _, _| ()).await,
            Err(SftpError::Remote(_))
        ));
        assert!(job.stage.is_none());
        assert_eq!(disk::read(f.target()).unwrap(), b"original");
        disk::remove_file(f.target()).unwrap();
        job.attempt(&s, false, &|_, _, _| ()).await.unwrap();
        disk::write(f.target(), b"raced").unwrap();
        assert!(job.publish(&s).await.is_err());
        assert_eq!(disk::read(f.target()).unwrap(), b"raced");
    }
}

#[tokio::test]
async fn ambiguous_publication_does_not_repeat_or_delete() {
    let f = Fixture::new(true);
    let s = link(&f.remote, Fault::PublishLost).await;
    let mut job = f.job();
    job.attempt(&s, false, &|_, _, _| ()).await.unwrap();
    assert!(matches!(
        job.publish(&s).await,
        Err(SftpError::Transport(_))
    ));
    assert_eq!(disk::read(f.target()).unwrap(), f.bytes);
    assert_eq!(disk::read(f.part(&job)).unwrap(), f.bytes);
}

#[tokio::test]
async fn permission_error_is_not_retryable() {
    let f = Fixture::new(true);
    let s = link(&f.remote, Fault::Deny).await;
    let mut job = f.job();
    assert!(matches!(
        job.attempt(&s, false, &|_, _, _| ()).await,
        Err(SftpError::Remote(_))
    ));
    assert!(job.stage.is_none());
}

#[tokio::test(start_paused = true)]
async fn shared_recovery_only_dials_once() {
    use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
    let old = Arc::new(1);
    let current = Mutex::new(old.clone());
    let gate = Mutex::new(Recovery::default());
    let calls = AtomicUsize::new(0);
    let token = CancellationToken::new();
    let recover = || {
        recover_channel(
            &gate,
            &old,
            &token,
            || async { Ok(current.lock().await.clone()) },
            || async {
                calls.fetch_add(1, Relaxed);
                Ok(Arc::new(2))
            },
            |next| async {
                *current.lock().await = next;
                Ok(())
            },
        )
    };
    let (a, b) = tokio::join!(recover(), recover());
    assert!(Arc::ptr_eq(&a.unwrap(), &b.unwrap()));
    assert_eq!(calls.load(Relaxed), 1);
    assert_eq!(*old, 1); // Old users still retain their generation.
}

#[tokio::test(start_paused = true)]
async fn recovery_bounds_and_caches_nonretryable_failures() {
    for transport in [true, false] {
        let mut state = Recovery::default();
        let mut calls = 0;
        let start = tokio::time::Instant::now();
        let mut failed = || {
            calls += 1;
            std::future::ready(Err::<(), _>(if transport {
                SftpError::Transport("test transport".into())
            } else {
                SftpError::Auth("test auth refusal".into())
            }))
        };
        assert!(state.dial(&mut failed).await.is_err());
        assert!(state.dial(&mut failed).await.is_err());
        assert_eq!(calls, if transport { BACKOFF_MS.len() } else { 1 });
        assert_eq!(
            start.elapsed().as_millis(),
            if transport {
                BACKOFF_MS.iter().sum::<u64>()
            } else {
                BACKOFF_MS[0]
            } as u128
        );
    }
}

#[tokio::test(start_paused = true)]
async fn dial_deadline_stops_recovery_without_redialing() {
    let mut state = Recovery::default();
    let mut calls = 0;
    let start = tokio::time::Instant::now();
    let mut dial = || {
        calls += 1;
        std::future::pending::<Result<(), SftpError>>()
    };
    assert!(matches!(
        state.dial(&mut dial).await,
        Err(SftpError::Transport(_))
    ));
    assert!(matches!(
        state.dial(&mut dial).await,
        Err(SftpError::Transport(_))
    ));
    assert_eq!(calls, 1);
    assert_eq!(
        start.elapsed(),
        Duration::from_millis(BACKOFF_MS[0]) + Duration::from_secs(45)
    );
}

#[tokio::test(start_paused = true)]
async fn cancel_in_backoff_or_dial_and_panel_close() {
    for during_dial in [false, true] {
        let parent = CancellationToken::new();
        let token = parent.child_token();
        let other = parent.child_token();
        let old = Arc::new(1);
        let gate = Mutex::new(Recovery::default());
        let started = CancellationToken::new();
        let stopped = CancellationToken::new();
        let recover = recover_channel(
            &gate,
            &old,
            &token,
            || async { Ok(old.clone()) },
            || async {
                let _stop = stopped.clone().drop_guard();
                started.cancel();
                std::future::pending::<Result<Arc<i32>, _>>().await
            },
            |_| async { panic!("canceled recovery installed a connection") },
        );
        let (result, ()) = tokio::join!(recover, async {
            if during_dial {
                started.cancelled().await;
                parent.cancel();
            } else {
                tokio::time::sleep(Duration::from_millis(10)).await;
                token.cancel();
            }
        });
        assert!(matches!(result, Err(SftpError::Canceled)));
        assert_eq!(stopped.is_cancelled(), during_dial);
        assert_eq!(other.is_cancelled(), during_dial);
    }
}

#[tokio::test]
async fn disconnect_before_metadata_is_typed() {
    for upload in [false, true] {
        let f = Fixture::new(upload);
        let first = link(&f.remote, Fault::FirstPath).await;
        let mut job = f.job();
        assert!(matches!(
            job.attempt(&first, false, &|_, _, _| ()).await,
            Err(SftpError::Transport(_))
        ));
        assert!(job.stage.is_none());
        assert_eq!(job.checkpoint.offset, 0);
        let second = link(&f.remote, Fault::None).await;
        job.attempt(&second, true, &|_, _, _| ()).await.unwrap();
        job.publish(&second).await.unwrap();
        assert_eq!(disk::read(f.target()).unwrap(), f.bytes);
    }
}

#[tokio::test]
async fn simultaneous_tasks_have_distinct_staging_and_one_publisher() {
    let f = Fixture::new(true);
    let s = link(&f.remote, Fault::None).await;
    let (mut a, mut b) = (f.job(), f.job());
    let report = |_, _, _| ();
    let (pa, pb) = tokio::join!(a.attempt(&s, false, &report), b.attempt(&s, false, &report));
    pa.unwrap();
    pb.unwrap();
    assert_ne!(f.part(&a), f.part(&b));
    let (ra, rb) = tokio::join!(a.publish(&s), b.publish(&s));
    assert_ne!(ra.is_ok(), rb.is_ok());
    assert_eq!(disk::read(f.target()).unwrap(), f.bytes);
}

// Regression for 422aafc: the first attempt hashed the whole remote source before
// emitting any progress, so a real download sat at "0 B" for the duration of a
// silent full read. Progress must start before more than one chunk is read.
#[tokio::test]
async fn download_reports_progress_before_reading_whole_source() {
    use std::sync::atomic::Ordering;
    let f = Fixture::new(false);
    let reads = Arc::<std::sync::atomic::AtomicU64>::default();
    let s = link_counting(&f.remote, Fault::None, reads.clone()).await;
    let mut job = f.job();
    let seen = parking_lot::Mutex::new(Vec::new());
    job.attempt(&s, false, &|phase, bytes, total| {
        if matches!(phase, Phase::Transferring) {
            seen.lock()
                .push((bytes, total, reads.load(Ordering::Relaxed)));
        }
    })
    .await
    .unwrap();
    let seen = seen.into_inner();
    assert_eq!(
        seen.first().map(|s| (s.0, s.1)),
        Some((0, f.bytes.len() as u64))
    );
    assert_eq!(
        seen[0].2, 0,
        "source was read before the first progress event"
    );
    // Only the copy pass reads the source: no separate whole-file pre-hash.
    assert_eq!(reads.load(Ordering::Relaxed), f.bytes.len() as u64);
    job.publish(&s).await.unwrap();
    assert_eq!(disk::read(f.target()).unwrap(), f.bytes);
}

// Servers that don't advertise hardlink@openssh.com publish uploads via plain
// SSH_FXP_RENAME of the staged file (regression: refused at 0 B after 422aafc).
#[tokio::test]
async fn upload_without_hardlink_publishes_by_rename() {
    let f = Fixture::new(true);
    let s = link_plain(&f.remote, Fault::None).await;
    assert!(!s.supports_hardlink());
    let mut job = f.job();
    job.attempt(&s, false, &|_, _, _| ()).await.unwrap();
    let part = f.part(&job);
    assert!(part.exists());
    assert_eq!(job.publish(&s).await.unwrap(), f.bytes.len() as u64);
    assert_eq!(disk::read(f.target()).unwrap(), f.bytes);
    // The part was moved, and cleanup removed the then-empty staging directory.
    assert!(!part.exists());
    assert!(!part.parent().unwrap().exists());
    assert_eq!(disk::read_dir(&f.remote.0).unwrap().count(), 1);
}

#[tokio::test]
async fn upload_without_hardlink_never_overwrites() {
    // Target appears after the attempt but before publication's re-check.
    let f = Fixture::new(true);
    let s = link_plain(&f.remote, Fault::None).await;
    let mut job = f.job();
    job.attempt(&s, false, &|_, _, _| ()).await.unwrap();
    disk::write(f.target(), b"early").unwrap();
    let err = job.publish(&s).await.unwrap_err();
    assert_eq!(err.to_string(), exists().to_string());
    assert_eq!(disk::read(f.target()).unwrap(), b"early");
    assert_eq!(disk::read(f.part(&job)).unwrap(), f.bytes);

    // Target appears between the re-check and the server-side rename; the
    // no-clobber rename fails and is reported as the usual conflict.
    let f = Fixture::new(true);
    let s = link_plain(&f.remote, Fault::RaceRename).await;
    let mut job = f.job();
    job.attempt(&s, false, &|_, _, _| ()).await.unwrap();
    let err = job.publish(&s).await.unwrap_err();
    assert_eq!(err.to_string(), exists().to_string());
    assert_eq!(disk::read(f.target()).unwrap(), b"raced");
    assert_eq!(disk::read(f.part(&job)).unwrap(), f.bytes);
}

#[tokio::test]
async fn ambiguous_rename_publication_is_not_retried() {
    let f = Fixture::new(true);
    let s = link_plain(&f.remote, Fault::PublishLost).await;
    let mut job = f.job();
    job.attempt(&s, false, &|_, _, _| ()).await.unwrap();
    assert!(matches!(
        job.publish(&s).await,
        Err(SftpError::Transport(_))
    ));
    assert_eq!(disk::read(f.target()).unwrap(), f.bytes);
}

#[tokio::test]
async fn upload_without_hardlink_recovers_at_zero() {
    interrupted_on(true, true, false).await;
}
#[tokio::test]
async fn upload_without_hardlink_recovers_mid_file() {
    interrupted_on(true, false, false).await;
}
#[tokio::test]
async fn download_from_server_without_hardlink() {
    interrupted_on(false, false, false).await;
}
