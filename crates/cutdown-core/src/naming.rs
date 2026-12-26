use crate::{ContainerFormat, CutdownError, Result};
use std::{
    collections::HashSet,
    ffi::OsString,
    fs, io,
    path::{Path, PathBuf},
};

pub fn output_path(
    source: &Path,
    folder: Option<&Path>,
    container: ContainerFormat,
    reserved: &HashSet<PathBuf>,
) -> Result<PathBuf> {
    let mut stem = source
        .file_stem()
        .ok_or_else(|| CutdownError::new("Choose a video file."))?
        .to_owned();
    stem.push("_cutdown.");
    stem.push(container.extension());
    available_path(
        &folder
            .or_else(|| source.parent())
            .unwrap_or(Path::new("."))
            .join(stem),
        reserved,
    )
}
pub fn available_path(desired: &Path, reserved: &HashSet<PathBuf>) -> Result<PathBuf> {
    let stem = desired
        .file_stem()
        .ok_or_else(|| CutdownError::new("Choose an output filename."))?;
    for n in 1..=u32::MAX {
        let mut name = OsString::from(stem);
        if n > 1 {
            name.push(format!("_{n}"));
        }
        if let Some(ext) = desired.extension() {
            name.push(".");
            name.push(ext);
        }
        let path = desired.with_file_name(name);
        if reserved.contains(&path) {
            continue;
        }
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(path),
            Err(e) => return Err(e.into()),
            Ok(_) => continue,
        }
    }
    Err(CutdownError::new("Choose a different output filename."))
}

/// Reserve a private directory on the destination volume. Its guard cleans up
/// the part and any pass logs together, even when the future is dropped.
pub fn private_part(destination: &Path) -> Result<(tempfile::TempDir, PathBuf)> {
    let dest = std::path::absolute(destination)?;
    let dir = tempfile::Builder::new().prefix(".cutdown-").tempdir_in(
        dest.parent()
            .ok_or_else(|| CutdownError::new("Choose an output folder."))?,
    )?;
    let mut name = dest.file_name().unwrap().to_os_string();
    name.push(".cutdown.part");
    let part = dir.path().join(name);
    Ok((dir, part))
}

/// A same-volume hard link creates the complete destination atomically or fails
/// if it already exists. On filesystems without hard-link support (e.g. exFAT/FAT32),
/// fall back to an exclusive `create_new` copy so an existing file is never clobbered.
pub fn publish_atomic_no_overwrite(part: &Path, destination: &Path) -> io::Result<()> {
    publish_with_link(part, destination, fs::hard_link(part, destination))
}

fn publish_with_link(part: &Path, destination: &Path, link: io::Result<()>) -> io::Result<()> {
    match link {
        Ok(()) => {
            // Publication has committed. The temp directory guard also retries cleanup.
            let _ = fs::remove_file(part);
            Ok(())
        }
        Err(e)
            if !matches!(
                e.kind(),
                io::ErrorKind::AlreadyExists | io::ErrorKind::StorageFull | io::ErrorKind::NotFound
            ) =>
        {
            let mut src = fs::File::open(part)?;
            let mut dst = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(destination)?;
            if let Err(copy_err) = io::copy(&mut src, &mut dst).and_then(|_| dst.sync_all()) {
                drop(dst);
                let _ = fs::remove_file(destination);
                return Err(copy_err);
            }
            drop(dst);
            drop(src);
            let _ = fs::remove_file(part);
            Ok(())
        }
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn increments_and_reserves() {
        let d = tempfile::tempdir().unwrap();
        let src = d.path().join("a.b.mkv");
        let first = d.path().join("a.b_cutdown.mp4");
        fs::write(&first, b"old").unwrap();
        let reserved = HashSet::from([d.path().join("a.b_cutdown_2.mp4")]);
        assert_eq!(
            output_path(&src, None, ContainerFormat::Mp4, &reserved).unwrap(),
            d.path().join("a.b_cutdown_3.mp4")
        );
    }
    #[test]
    fn denied_hard_link_uses_exclusive_copy() {
        let d = tempfile::tempdir().unwrap();
        let part = d.path().join("part");
        let dest = d.path().join("out");
        fs::write(&part, b"first").unwrap();
        let denied =
            || publish_with_link(&part, &dest, Err(io::ErrorKind::PermissionDenied.into()));
        denied().unwrap();
        assert!(!part.exists());
        fs::write(&part, b"second").unwrap();
        assert_eq!(denied().unwrap_err().kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&dest).unwrap(), b"first");
        assert_eq!(fs::read(&part).unwrap(), b"second");
    }

    #[test]
    fn racing_publication_cannot_clobber() {
        let d = tempfile::tempdir().unwrap();
        let dest = d.path().join("out.mp4");
        let (_a, a) = private_part(&dest).unwrap();
        let (_b, b) = private_part(&dest).unwrap();
        fs::write(&a, b"first").unwrap();
        fs::write(&b, b"second").unwrap();
        publish_atomic_no_overwrite(&a, &dest).unwrap();
        assert_eq!(
            publish_atomic_no_overwrite(&b, &dest).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read(dest).unwrap(), b"first");
    }
}
