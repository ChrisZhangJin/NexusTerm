use std::{fs, path::Path};

fn valid_target(raw: &str) -> bool {
    // Check the raw ending: Path::file_name normalizes trailing separators and
    // `.`. In particular, a trailing separator could dereference a symlink.
    let last = if cfg!(windows) {
        raw.rsplit(['/', '\\']).next()
    } else {
        raw.rsplit('/').next()
    };
    if matches!(last, None | Some("" | "." | "..")) || raw.contains(['\0', '\u{fffd}']) {
        return false;
    }

    // Require the same full path that was shown in the confirmation. Refuse
    // paths whose names may have changed in the listing's lossy conversion.
    let path = Path::new(raw);
    if !path.is_absolute() || path.file_name().is_none() {
        return false;
    }

    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        // Reject device namespaces, streams, and names subject to Win32's
        // trailing dot/space normalization (including aliases for `..`).
        if !matches!(path.components().next(), Some(Component::Prefix(p))
            if matches!(p.kind(), Prefix::Disk(_) | Prefix::UNC(..) | Prefix::VerbatimDisk(_) | Prefix::VerbatimUNC(..)))
            || last.is_some_and(|name| name.ends_with(['.', ' ']) || name.contains(':'))
        {
            return false;
        }
    }
    true
}

pub fn delete_item(raw: &str) -> Result<(), String> {
    if !valid_target(raw) {
        return Err(crate::tr!(
            "不是可安全删除的本地路径",
            "Not a local path that can safely be deleted"
        ));
    }
    let path = Path::new(raw);
    // Do not canonicalize or follow the final component. A link is removed as
    // a link, even if it points to a nonempty directory or a missing target.
    let metadata = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if needs_remove_dir(&metadata) {
        // This checks emptiness in the OS; never enumerate or recurse.
        fs::remove_dir(path)
    } else {
        fs::remove_file(path)
    }
    .map_err(|e| e.to_string())
}

#[cfg(not(windows))]
fn needs_remove_dir(metadata: &fs::Metadata) -> bool {
    metadata.is_dir()
}

#[cfg(windows)]
fn needs_remove_dir(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_DIRECTORY;

    // Windows requires RemoveDirectoryW for directory symlinks and junctions,
    // not DeleteFileW. Check the reparse entry's own directory attribute.
    metadata.file_attributes() & FILE_ATTRIBUTE_DIRECTORY != 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("nexus-delete-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn delete(path: &Path) -> Result<(), String> {
        delete_item(path.to_str().unwrap())
    }

    #[test]
    fn rejects_unsafe_paths() {
        for path in ["", "/", ".", "..", "relative.txt", "a\0b"] {
            assert!(!valid_target(path), "{path:?}");
        }
        let tmp = TestDir::new();
        let path = tmp.0.to_str().unwrap();
        for suffix in ["/", "/.", "/..", "/\u{fffd}.txt"] {
            assert!(!valid_target(&format!("{path}{suffix}")), "{suffix:?}");
        }
        assert!(valid_target(&format!("{path}/中文.txt")));
        #[cfg(windows)]
        for path in [
            r"C:\",
            r"C:relative.txt",
            r"C:\a\..",
            r"C:\a\.. ",
            r"C:\a\file.txt.",
            r"C:\a\file.txt:stream",
            r"\\server\share",
            r"\\server\share\",
            r"\\?\C:\",
            r"\\.\C:\a\file.txt",
        ] {
            assert!(!valid_target(path), "{path:?}");
        }
    }

    #[test]
    fn deletes_file_and_empty_directory() {
        let tmp = TestDir::new();
        let file = tmp.0.join("file.txt");
        let empty = tmp.0.join("empty");
        fs::write(&file, "test").unwrap();
        fs::create_dir(&empty).unwrap();
        for path in [file, empty] {
            delete(&path).unwrap();
            assert_eq!(
                fs::symlink_metadata(path).unwrap_err().kind(),
                std::io::ErrorKind::NotFound
            );
        }
    }

    #[test]
    fn refuses_nonempty_directory_without_touching_contents() {
        let tmp = TestDir::new();
        let file = tmp.0.join("keep.txt");
        fs::write(&file, "keep").unwrap();
        assert!(delete(&tmp.0).is_err());
        assert_eq!(fs::read_to_string(file).unwrap(), "keep");
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn deletes_links_without_touching_targets() {
        let tmp = TestDir::new();
        let dir = tmp.0.join("target");
        fs::create_dir(&dir).unwrap();
        let file = dir.join("keep.txt");
        fs::write(&file, "keep").unwrap();
        let missing = dir.join("missing.txt");
        let dir_link = tmp.0.join("dir-link");
        let file_link = tmp.0.join("file-link");
        let dangling_link = tmp.0.join("dangling-link");
        #[cfg(unix)]
        use std::os::unix::fs::{symlink as symlink_dir, symlink as symlink_file};
        #[cfg(windows)]
        use std::os::windows::fs::{symlink_dir, symlink_file};

        let result = symlink_dir(&dir, &dir_link);
        #[cfg(windows)]
        if result
            .as_ref()
            .is_err_and(|e| e.raw_os_error() == Some(1314))
        {
            // Creating Windows symlinks requires Developer Mode or privileges.
            eprintln!("Skipping link test: Windows symlink privilege not held");
            return;
        }
        result.unwrap();
        symlink_file(&file, &file_link).unwrap();
        symlink_file(&missing, &dangling_link).unwrap();

        assert!(delete_item(&format!("{}/", dir_link.display())).is_err());
        assert!(fs::symlink_metadata(&dir_link).is_ok());
        for link in [dir_link, file_link, dangling_link] {
            delete(&link).unwrap();
            assert_eq!(
                fs::symlink_metadata(link).unwrap_err().kind(),
                std::io::ErrorKind::NotFound
            );
        }
        assert_eq!(fs::read_to_string(file).unwrap(), "keep");
        assert!(!missing.exists());
    }
}
