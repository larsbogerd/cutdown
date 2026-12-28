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
    let folder = dest
        .parent()
        .ok_or_else(|| CutdownError::new("Choose an output folder."))?;
    let dir = tempfile::Builder::new()
        .prefix(".cutdown-")
        .tempdir_in(folder)
        .map_err(|e| folder_error(folder, e))?;
    let part = part_path(dir.path(), &dest);
    Ok((dir, part))
}

fn part_path(dir: &Path, destination: &Path) -> PathBuf {
    let mut name = destination.file_name().unwrap().to_os_string();
    name.push(".cutdown.part");
    dir.join(name)
}

/// Picks a free output name and reserves its staging directory, after checking
/// that the finished file can be published there. This can block for as long as
/// macOS shows a folder permission prompt, so keep it off the async threads.
pub fn stage_output(
    desired: &Path,
    reserved: &HashSet<PathBuf>,
) -> Result<(PathBuf, tempfile::TempDir, PathBuf)> {
    let folder = desired
        .parent()
        .ok_or_else(|| CutdownError::new("Choose an output folder."))?;
    // Opening the folder for listing raises the macOS prompt. Publishing doesn't
    // need this to succeed, so the writes below decide whether the folder works.
    let _ = fs::read_dir(folder);
    // Create this first: it explains a bad folder better than `available_path`.
    let (dir, _) = private_part(desired)?;
    let output = available_path(desired, reserved)?;
    let part = part_path(dir.path(), &output);
    rehearse_publication(&part, &dir.path().with_added_extension("probe"))
        .map_err(|e| folder_error(folder, e))?;
    Ok((output, dir, part))
}

/// Publishes an empty file the way the export will be, so a refusal happens
/// before the encode instead of after it.
fn rehearse_publication(part: &Path, probe: &Path) -> io::Result<()> {
    fs::write(part, b"")?;
    publish_atomic_no_overwrite(part, probe)?;
    // Some shares allow adding files but not removing them. Exports still work there.
    let _ = fs::remove_file(probe);
    Ok(())
}

fn folder_error(folder: &Path, error: io::Error) -> CutdownError {
    let folder = folder.display();
    match error.kind() {
        io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem => {
            CutdownError::new(format!(
                "Cutdown isn't allowed to save in {folder}. Allow access or choose another folder."
            ))
        }
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => CutdownError::new(format!(
            "The output folder {folder} doesn't exist. Choose another folder."
        )),
        io::ErrorKind::StorageFull => error.into(),
        _ => CutdownError::new(format!(
            "Cutdown couldn't save in {folder}. Choose another folder. {error}"
        )),
    }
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

    #[test]
    fn staging_numbers_past_collisions_and_leaves_only_its_directory() {
        let d = tempfile::tempdir().unwrap();
        let desired = d.path().join("out.mp4");
        fs::write(&desired, b"old").unwrap();
        let entries = || fs::read_dir(d.path()).unwrap().count();

        let (output, dir, part) = stage_output(&desired, &HashSet::new()).unwrap();
        assert_eq!(output, d.path().join("out_2.mp4"));
        assert_eq!(part, dir.path().join("out_2.mp4.cutdown.part"));
        // FFmpeg refuses to overwrite, so the rehearsal must not leave the part.
        assert!(!part.exists());
        assert_eq!(entries(), 2);

        // Another writer takes the name during the encode.
        fs::write(&output, b"theirs").unwrap();
        fs::write(&part, b"ours").unwrap();
        assert_eq!(
            publish_atomic_no_overwrite(&part, &output)
                .unwrap_err()
                .kind(),
            io::ErrorKind::AlreadyExists
        );
        let next = available_path(&desired, &HashSet::new()).unwrap();
        publish_atomic_no_overwrite(&part, &next).unwrap();
        assert_eq!(fs::read(&output).unwrap(), b"theirs");
        assert_eq!(fs::read(next).unwrap(), b"ours");
        drop(dir);
        assert_eq!(entries(), 3);
    }
}
