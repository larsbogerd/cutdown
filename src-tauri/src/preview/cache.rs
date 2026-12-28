use super::{Session, Sessions};
use std::{
    fs::{self, File},
    io::{self, Write},
    path::Path,
};
use tempfile::TempDir;

const GIB: u64 = 1024 * 1024 * 1024;
pub(super) const BUDGET: u64 = 10 * GIB;

// The launch lock serializes creation with sweeping, including a crash before
// the per-launch lock file was created. Never follow symlinks in the cache.
pub(super) struct Launch {
    _lock: File,
    pub dir: TempDir,
}

impl Launch {
    pub fn new(root: &Path) -> io::Result<Self> {
        fs::create_dir_all(root)?;
        let guard = File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(root.join(".sweep"))?;
        guard.lock()?;
        for entry in fs::read_dir(root)?.flatten() {
            if !entry.file_name().to_string_lossy().starts_with("launch-")
                || !entry.file_type().is_ok_and(|t| t.is_dir())
            {
                continue;
            }
            let lock = entry.path().join("active.pid");
            match File::options().write(true).open(lock) {
                Ok(file) if file.try_lock().is_ok() => {
                    let _ = fs::remove_dir_all(entry.path());
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    let _ = fs::remove_dir_all(entry.path());
                }
                _ => {}
            }
        }
        let dir = tempfile::Builder::new()
            .prefix("launch-")
            .tempdir_in(root)?;
        let mut lock = File::create_new(dir.path().join("active.pid"))?;
        lock.try_lock()?;
        writeln!(lock, "{}", std::process::id())?;
        Ok(Self { _lock: lock, dir })
    }
}

#[cfg(unix)]
pub(super) fn free_space_bytes(path: &Path) -> io::Result<u64> {
    // POSIX df exposes the filesystem's available block count without a
    // platform-specific statvfs ABI. -P keeps the record on one line.
    let df = if Path::new("/bin/df").exists() {
        "/bin/df"
    } else {
        "/usr/bin/df"
    };
    let output = std::process::Command::new(df)
        .env("LC_ALL", "C")
        .arg("-Pk")
        .arg(path)
        .output()?;
    let text = String::from_utf8_lossy(&output.stdout);
    if output.status.success()
        && let Some(row) = text.lines().nth(1)
    {
        let fields: Vec<_> = row.split_whitespace().collect();
        if let Some(capacity) = fields.iter().position(|f| f.ends_with('%'))
            && capacity >= 4
            && let Ok(kib) = fields[capacity - 1].parse::<u64>()
        {
            return Ok(kib.saturating_mul(1024));
        }
    }
    Err(io::Error::other("Could not check free preview space."))
}

#[cfg(windows)]
pub(super) fn free_space_bytes(path: &Path) -> io::Result<u64> {
    use std::{os::windows::ffi::OsStrExt, ptr::null_mut};
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(
            path: *const u16,
            available: *mut u64,
            total: *mut u64,
            free: *mut u64,
        ) -> i32;
    }
    let path: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut available = 0;
    // SAFETY: path is NUL-terminated, available is writable, other outputs are optional.
    if unsafe { GetDiskFreeSpaceExW(path.as_ptr(), &mut available, null_mut(), null_mut()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(available)
}

pub(super) fn can_remux(size: u64, available: u64) -> bool {
    size <= BUDGET && available >= size.saturating_mul(6) / 5 + 2 * GIB
}

impl Session {
    pub(super) fn bytes(&self) -> u64 {
        // Only count files in the session directory, never a direct-play source.
        fs::read_dir(self.dir.path())
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|file| file.metadata().ok())
            .map(|m| m.len())
            .sum()
    }
}

impl Sessions {
    pub(super) fn trim(&mut self, budget: u64, keep: usize) -> u64 {
        let min_keep = usize::from(self.active_session_id.is_some());
        let keep = keep.max(min_keep);
        let mut total: u64 = self.recent.iter().map(|session| session.bytes()).sum();
        let mut freed = 0;
        let mut i = 0;
        while i < self.recent.len() && (self.recent.len() > keep || total > budget) {
            if self.active_session_id.as_deref() == Some(self.recent[i].id.as_str()) {
                i += 1;
                continue;
            }
            let old = self.recent.remove(i).unwrap();
            old.evicted.cancel();
            let size = old.bytes();
            total = total.saturating_sub(size);
            let dir = old.dir.path().to_owned();
            drop(old);
            if !dir.exists() {
                freed += size;
            }
        }
        freed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sweep_preserves_live_launch_and_unrelated_files() {
        let root = tempfile::tempdir().unwrap();
        let first = Launch::new(root.path()).unwrap();
        let stale = root.path().join("launch-stale");
        fs::create_dir(&stale).unwrap();
        fs::write(stale.join("active.pid"), b"1").unwrap();
        fs::create_dir(root.path().join("other")).unwrap();
        let _second = Launch::new(root.path()).unwrap();
        assert!(first.dir.path().exists() && !stale.exists() && root.path().join("other").exists());
        assert!(free_space_bytes(root.path()).unwrap() > 0);
    }
    #[test]
    fn remux_reserves_space_for_other_apps() {
        assert!(!can_remux(500, 2 * GIB + 599));
        assert!(can_remux(500, 2 * GIB + 600));
        assert!(!can_remux(BUDGET + 1, u64::MAX));
    }
}
