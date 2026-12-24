//! Writing samples at a known place in the in-progress recording.
//!
//! Uses only the standard library, so the Windows PR check can compile and
//! run these tests by themselves (`rustc --test`) without building the app.
//! File permissions differ between systems; compiling is not enough.

use std::fs::OpenOptions;
use std::io::{Seek, SeekFrom, Write};
use std::path::Path;

/// Write i16 little-endian samples so that they begin at `start_sample`, or at
/// the end of the file for `None`. A shorter file is filled up with silence,
/// a longer one is cut. Returns the file size in bytes and the number of
/// silent samples added. A failed write is undone.
pub fn write_samples_at(
    path: &Path,
    start_sample: Option<u64>,
    samples: &[i16],
) -> std::io::Result<(u64, u64)> {
    // Not `append(true)`: on Windows that opens the file without the right to
    // change its length, even together with `write(true)`, and every write
    // that has to add silence is refused.
    let mut f = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(path)?;
    let before = f.metadata()?.len();
    let start = start_sample.map_or(before, |n| n * 2);
    // i16 little-endian is the WAV PCM canonical encoding. Keeping the
    // on-disk bytes in the same format that WAV wants means finalize is
    // a pure prefix-with-header operation — no conversion.
    let mut buf = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        buf.extend_from_slice(&s.to_le_bytes());
    }
    let written = (|| {
        if start != before {
            f.set_len(start)?; // Extending fills with zeros, i.e. silence.
        }
        f.seek(SeekFrom::Start(start))?;
        f.write_all(&buf)?;
        f.flush()
    })();
    if let Err(e) = written {
        let _ = f.set_len(before.min(start));
        return Err(e);
    }
    Ok((start + buf.len() as u64, start.saturating_sub(before) / 2))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    struct TempFile(PathBuf);

    impl TempFile {
        fn new(name: &str) -> Self {
            let file = format!("classnoteai-{}-{}.pcm", std::process::id(), name);
            Self(std::env::temp_dir().join(file))
        }

        fn samples(&self) -> Vec<i16> {
            fs::read(&self.0)
                .unwrap()
                .chunks(2)
                .map(|b| i16::from_le_bytes([b[0], b[1]]))
                .collect()
        }
    }

    impl Drop for TempFile {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }

    #[test]
    fn writes_in_a_row_follow_each_other() {
        let file = TempFile::new("row");
        assert_eq!(write_samples_at(&file.0, None, &[1, 2]).unwrap(), (4, 0));
        assert_eq!(write_samples_at(&file.0, None, &[3]).unwrap(), (6, 0));
        assert_eq!(write_samples_at(&file.0, Some(3), &[4]).unwrap(), (8, 0));
        assert_eq!(file.samples(), [1, 2, 3, 4]);
    }

    /// What happens once a disk is back after more than the 30 minutes that
    /// memory holds: the dropped part has to become silence.
    #[test]
    fn dropped_audio_becomes_silence() {
        let file = TempFile::new("gap");
        write_samples_at(&file.0, Some(0), &[1, 2]).unwrap();
        assert_eq!(write_samples_at(&file.0, Some(5), &[9]).unwrap(), (12, 3));
        assert_eq!(file.samples(), [1, 2, 0, 0, 0, 9]);
        // Writing simply goes on from there.
        assert_eq!(write_samples_at(&file.0, Some(6), &[8]).unwrap(), (14, 0));
        assert_eq!(file.samples(), [1, 2, 0, 0, 0, 9, 8]);
    }

    #[test]
    fn a_half_written_attempt_is_replaced() {
        let file = TempFile::new("half");
        fs::write(&file.0, [1, 0, 2, 0, 7, 7, 7]).unwrap();
        assert_eq!(write_samples_at(&file.0, Some(2), &[3, 4]).unwrap(), (8, 0));
        assert_eq!(file.samples(), [1, 2, 3, 4]);
    }
}
