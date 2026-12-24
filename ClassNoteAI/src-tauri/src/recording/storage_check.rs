//! Can this computer store a recording right now?
//!
//! Asked before the microphone opens, so a lecture is never "recorded" into
//! a folder that refuses writes. Also names the reason of a failed write in
//! a form the frontend can turn into advice.

use std::fs::{self, File};
use std::io::{Error, ErrorKind, Write};
use std::path::Path;

/// Space kept aside while recording and given back just before the captions
/// go into the database, which usually sits on the same disk. Audio fills a
/// disk to the last byte; captions need far less than this.
const RESERVE_BYTES: usize = 8 << 20;
const RESERVE_FILE: &str = ".caption-reserve";
/// Free space required to start: roughly four minutes of 48 kHz audio.
const PROBE_BYTES: usize = 24 << 20;
const PROBE_FILE: &str = ".write-test";

fn reason(e: &Error) -> &'static str {
    match e.kind() {
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => "disk_full",
        ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => "read_only",
        // AlreadyExists: creating the folder through a link whose disk is gone.
        ErrorKind::NotFound | ErrorKind::NotADirectory | ErrorKind::AlreadyExists => "missing",
        // EIO and ENXIO: the disk was pulled out while in use.
        #[cfg(unix)]
        _ if matches!(e.raw_os_error(), Some(5 | 6)) => "missing",
        _ => "other",
    }
}

/// `[reason] what: the system's own message`. `src/services/recordingStorage.ts`
/// reads the tag.
pub fn describe_io_error(what: &str, e: &Error) -> String {
    format!("[{}] {}: {}", reason(e), what, e)
}

fn write_filled(path: &Path, bytes: usize) -> std::io::Result<()> {
    let block = vec![0xA5u8; 1 << 20];
    let mut f = File::create(path)?;
    for _ in 0..bytes / block.len() {
        f.write_all(&block)?;
    }
    f.flush()
}

pub fn check_writable(audio_dir: &Path, in_progress_dir: &Path) -> Result<(), String> {
    let probe = in_progress_dir.join(PROBE_FILE);
    let tested = fs::create_dir_all(in_progress_dir)
        .and_then(|()| write_filled(&in_progress_dir.join(RESERVE_FILE), RESERVE_BYTES))
        .and_then(|()| write_filled(&probe, PROBE_BYTES));
    let _ = fs::remove_file(&probe);
    // The finished WAV goes one level up, which can have its own permissions.
    let tested = tested.map_err(|e| (in_progress_dir, e)).and_then(|()| {
        let probe = audio_dir.join(PROBE_FILE);
        let written = fs::write(&probe, b"ok");
        let _ = fs::remove_file(&probe);
        written.map_err(|e| (audio_dir, e))
    });
    tested.map_err(|(dir, e)| {
        release_reserve(in_progress_dir);
        describe_io_error(&dir.to_string_lossy(), &e)
    })
}

pub fn release_reserve(in_progress_dir: &Path) {
    let _ = fs::remove_file(in_progress_dir.join(RESERVE_FILE));
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn a_writable_folder_passes_and_keeps_only_the_reserve() {
        let tmp = TempDir::new().unwrap();
        let audio = tmp.path().join("audio");
        let dir = audio.join("in-progress");
        check_writable(&audio, &dir).unwrap();
        let left: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(left, [RESERVE_FILE]);
        assert!(!audio.join(PROBE_FILE).exists());
        release_reserve(&dir);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_read_only_folder_is_reported_with_its_reason() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = TempDir::new().unwrap();
        let audio = tmp.path().join("audio");
        let dir = audio.join("in-progress");
        fs::create_dir_all(&dir).unwrap();
        for locked in [&dir, &audio] {
            fs::set_permissions(locked, fs::Permissions::from_mode(0o555)).unwrap();
            let result = check_writable(&audio, &dir);
            fs::set_permissions(locked, fs::Permissions::from_mode(0o755)).unwrap();
            let message = result.unwrap_err();
            assert!(message.starts_with("[read_only] "), "{message}");
            assert!(!dir.join(RESERVE_FILE).exists());
        }
    }

    #[test]
    fn reasons_cover_a_full_and_a_missing_disk() {
        let tag = |kind| describe_io_error("x", &Error::from(kind));
        assert!(tag(ErrorKind::StorageFull).starts_with("[disk_full]"));
        assert!(tag(ErrorKind::ReadOnlyFilesystem).starts_with("[read_only]"));
        assert!(tag(ErrorKind::NotFound).starts_with("[missing]"));
        assert!(tag(ErrorKind::BrokenPipe).starts_with("[other]"));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_an_unplugged_disk_counts_as_missing() {
        let tmp = TempDir::new().unwrap();
        let audio = tmp.path().join("audio");
        std::os::unix::fs::symlink(tmp.path().join("gone"), &audio).unwrap();
        let message = check_writable(&audio, &audio.join("in-progress")).unwrap_err();
        assert!(message.starts_with("[missing] "), "{message}");
    }
}
