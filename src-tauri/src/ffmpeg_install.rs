//! Downloads, checks and installs the pinned FFmpeg. Nothing here runs without a click.
use crate::{
    managed::{Install, Managed, Manifest, Programs, TEMP_PREFIX, programs_match},
    state::{AppBootstrap, AppState},
};
use cutdown_core::{
    CancellationToken, CutdownError, ErrorKind, FfmpegPaths, FfmpegVersion, Result,
    ffmpeg::new_tokio_command,
};
use liblzma::{read::XzDecoder, stream::Stream};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, BufReader, Read, Write},
    path::{Component, Path},
    process::Stdio,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// Without any data for this long, the download has stalled.
const READ_TIMEOUT: Duration = Duration::from_secs(30);
/// An antivirus program can scan these large files for a while before they first start.
const FIRST_RUN_TIMEOUT: Duration = Duration::from_secs(60);
/// The archives use a dictionary of 192 MiB. This leaves some room for the decoder itself.
const UNPACK_MEMORY: u64 = 256 * 1024 * 1024;
const TEXT_LIMIT: u64 = 1024 * 1024;
const TEXT_FILES: [&str; 2] = ["LICENSE.txt", "BUILD-INFO.txt"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Stage {
    Downloading,
    Verifying,
    Extracting,
    Testing,
    Done,
    Cancelled,
    Error,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    stage: Stage,
    downloaded_bytes: u64,
    total_bytes: u64,
    message: Option<String>,
}

#[tauri::command]
pub async fn ffmpeg_install(
    app: AppHandle,
    state: State<'_, AppState>,
    attempt_id: Option<String>,
) -> Result<AppBootstrap> {
    let manifest = state.manifest().clone();
    let total_bytes = manifest.archive().map_or(0, |archive| archive.size);
    let emit = |stage, downloaded_bytes, message| {
        let _ = app.emit(
            "ffmpeg-install-progress",
            Progress {
                stage,
                downloaded_bytes,
                total_bytes,
                message,
            },
        );
    };
    let Some(token) = state.jobs.lock().unwrap().begin_install(attempt_id)? else {
        emit(Stage::Cancelled, 0, None);
        return Err(cancelled());
    };
    let result = async {
        install(state.managed_root(), &manifest, &token, &|stage, bytes| {
            emit(stage, bytes, None)
        })
        .await?;
        let app = app.clone();
        tokio::task::spawn_blocking(move || app.state::<AppState>().reprobe(&app))
            .await
            .map_err(|e| CutdownError::new(format!("Could not start using FFmpeg. {e}")))?
    }
    .await;
    // Exports can start again now, and they use the new FFmpeg.
    state.jobs.lock().unwrap().installing = None;
    state.idle.notify_one();
    match &result {
        Ok(_) => emit(Stage::Done, total_bytes, None),
        Err(e) if e.kind == ErrorKind::Cancelled => emit(Stage::Cancelled, 0, None),
        Err(e) => emit(Stage::Error, 0, Some(e.summary.clone())),
    }
    result
}

#[tauri::command]
pub fn ffmpeg_install_cancel(state: State<'_, AppState>, attempt_id: Option<String>) {
    state.jobs.lock().unwrap().cancel_install(attempt_id);
}

/// Reads the installed files again and looks for FFmpeg again. Makes no network request.
#[tauri::command]
pub async fn ffmpeg_check(app: AppHandle) -> Result<AppBootstrap> {
    tokio::task::spawn_blocking(move || app.state::<AppState>().check_ffmpeg(&app))
        .await
        .map_err(|e| CutdownError::new(format!("Could not check FFmpeg. {e}")))?
}

fn cancelled() -> CutdownError {
    let mut error = CutdownError::new("The FFmpeg download was cancelled.");
    error.kind = ErrorKind::Cancelled;
    error
}

fn damaged() -> CutdownError {
    CutdownError::new(
        "The FFmpeg download was damaged or incomplete, so Cutdown did not install it. Try again.",
    )
}

fn offline() -> CutdownError {
    CutdownError::new("Could not download FFmpeg. Check your internet connection and try again.")
}

fn storage(e: io::Error) -> CutdownError {
    if e.kind() == io::ErrorKind::StorageFull {
        let mut error = CutdownError::new("The disk is full. Free up space and try again.");
        error.kind = ErrorKind::DiskFull;
        return error;
    }
    CutdownError::new(format!("Could not save FFmpeg. {e}"))
}

fn check_cancelled(token: &CancellationToken) -> Result<()> {
    if token.is_cancelled() {
        return Err(cancelled());
    }
    Ok(())
}

/// Installs the archive for this computer and makes it the current one. After an error or a
/// cancellation, the previous install is still in place and the unfinished files are gone.
async fn install(
    root: &Path,
    manifest: &Manifest,
    token: &CancellationToken,
    report: &(dyn Fn(Stage, u64) + Send + Sync),
) -> Result<Install> {
    let archive = manifest.archive().ok_or_else(|| {
        CutdownError::new(
            "Cutdown has no FFmpeg download for this computer. Choose an existing FFmpeg instead.",
        )
    })?;
    if archive.is_placeholder() {
        return Err(CutdownError::new(
            "The FFmpeg download for this version of Cutdown is not published yet. Choose an existing FFmpeg instead.",
        ));
    }
    std::fs::create_dir_all(root).map_err(storage)?;
    let temp = tempfile::Builder::new()
        .prefix(TEMP_PREFIX)
        .tempfile_in(root)
        .map_err(storage)?;
    report(Stage::Downloading, 0);
    let url = format!("{}{}", manifest.base_url, archive.file);
    let sha256 = download(
        &url,
        archive.size,
        temp.reopen().map_err(storage)?,
        token,
        report,
    )
    .await?;
    report(Stage::Verifying, archive.size);
    if sha256 != archive.sha256 {
        return Err(damaged());
    }

    report(Stage::Extracting, archive.size);
    let folder = Managed::new_folder(root, &manifest.build).map_err(storage)?;
    let packed = temp.reopen().map_err(storage)?;
    let (dir, files, stop) = (
        folder.path().to_owned(),
        archive.files.clone(),
        token.clone(),
    );
    tokio::task::spawn_blocking(move || {
        unpack(packed, &dir, &files, &stop)?;
        match programs_match(&dir, &files, &stop) {
            Ok(true) => Ok(()),
            Ok(false) => Err(damaged()),
            Err(_) if stop.is_cancelled() => Err(cancelled()),
            Err(e) => Err(storage(e)),
        }
    })
    .await
    .map_err(|e| CutdownError::new(format!("Could not unpack FFmpeg. {e}")))??;
    drop(temp);

    report(Stage::Testing, archive.size);
    let pair = FfmpegPaths::in_dir(folder.path());
    for program in [&pair.ffmpeg, &pair.ffprobe] {
        test_program(program, token).await?;
    }
    check_cancelled(token)?;
    let name = folder.path().file_name().unwrap_or_default();
    let install = Install::new(manifest, archive, name.to_string_lossy().into_owned());
    Managed::set_current(root, &install).map_err(storage)?;
    let _ = folder.keep();
    Ok(install)
}

fn http_client(url: &str) -> Result<reqwest::Client> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        // The provider of tauri-plugin-updater. It is deprecated because it lacks post-quantum
        // encryption, which a public file with a pinned hash does not need. This only fails when
        // the updater installed it in the meantime.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let builder = reqwest::Client::builder()
        .user_agent(concat!("cutdown/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT);
    // The manifest only allows plain HTTP to this computer, for development and tests.
    let builder = if url.starts_with("https://") {
        builder.https_only(true)
    } else {
        builder.no_proxy()
    };
    builder
        .build()
        .map_err(|e| CutdownError::new(format!("Could not start the FFmpeg download. {e}")))
}

/// Saves the URL and returns its SHA-256. Stops as soon as there is more data than expected.
async fn download(
    url: &str,
    size: u64,
    file: File,
    token: &CancellationToken,
    report: &(dyn Fn(Stage, u64) + Send + Sync),
) -> Result<String> {
    let client = http_client(url)?;
    let mut response = tokio::select! {
        biased;
        _ = token.cancelled() => return Err(cancelled()),
        response = client.get(url).send() => response.map_err(|_| offline())?,
    };
    if !response.status().is_success() {
        return Err(CutdownError::new(format!(
            "The FFmpeg download is not available right now (error {}). Try again later.",
            response.status().as_u16()
        )));
    }
    if response
        .content_length()
        .is_some_and(|length| length != size)
    {
        return Err(damaged());
    }
    let mut file = tokio::fs::File::from_std(file);
    let mut hash = Sha256::new();
    let mut done = 0;
    let mut reported = 0;
    loop {
        let chunk = tokio::select! {
            biased;
            _ = token.cancelled() => return Err(cancelled()),
            chunk = response.chunk() => chunk.map_err(|_| offline())?,
        };
        let Some(chunk) = chunk else {
            break;
        };
        done += chunk.len() as u64;
        if done > size {
            return Err(damaged());
        }
        hash.update(&chunk);
        file.write_all(&chunk).await.map_err(storage)?;
        // Chunks are small, so only publish visible steps.
        if done - reported >= size / 200 || done == size {
            reported = done;
            report(Stage::Downloading, done);
        }
    }
    file.flush().await.map_err(storage)?;
    if done != size {
        return Err(damaged());
    }
    Ok(format!("{:x}", hash.finalize()))
}

/// The name of an entry at the top of the archive, or `None` for anything in a folder.
fn top_level_name(path: &Path) -> Option<&str> {
    let mut parts = path
        .components()
        .filter(|part| !matches!(part, Component::CurDir));
    match (parts.next(), parts.next()) {
        (Some(Component::Normal(name)), None) => name.to_str(),
        _ => None,
    }
}

/// Unpacks the two programs and the two text files. Never writes anything else.
fn unpack(archive: File, dir: &Path, files: &Programs, token: &CancellationToken) -> Result<()> {
    // The hash of the archive is right, so reading it can only fail on this computer.
    let unreadable = |e: io::Error| match e.kind() {
        io::ErrorKind::StorageFull => storage(e),
        _ => CutdownError::new(format!("Could not unpack FFmpeg. {e}")),
    };
    let pair = FfmpegPaths::in_dir(Path::new(""));
    let mut expected = vec![
        (pair.ffmpeg, files.ffmpeg.size, 0o755),
        (pair.ffprobe, files.ffprobe.size, 0o755),
    ];
    expected.extend(TEXT_FILES.map(|name| (name.into(), TEXT_LIMIT, 0o644)));

    let decoder = Stream::new_stream_decoder(UNPACK_MEMORY, 0).map_err(|e| unreadable(e.into()))?;
    let mut tar = tar::Archive::new(XzDecoder::new_stream(BufReader::new(archive), decoder));
    for entry in tar.entries().map_err(unreadable)? {
        let mut entry = entry.map_err(unreadable)?;
        let path = entry.path().map_err(unreadable)?.into_owned();
        let Some(name) = top_level_name(&path) else {
            continue;
        };
        // Taking the name out of the list also rejects a second entry with the same name.
        let Some(index) = expected
            .iter()
            .position(|(file, ..)| file == Path::new(name))
        else {
            continue;
        };
        let (file, limit, mode) = expected.swap_remove(index);
        if !entry.header().entry_type().is_file() || entry.size() > limit {
            return Err(damaged());
        }
        write_file(&mut entry, &dir.join(file), mode, token)?;
    }
    if expected.is_empty() {
        Ok(())
    } else {
        Err(damaged())
    }
}

fn write_file(
    from: &mut impl Read,
    path: &Path,
    #[cfg_attr(not(unix), expect(unused_variables))] mode: u32,
    token: &CancellationToken,
) -> Result<()> {
    let mut options = File::options();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, mode);
    let mut file = options.open(path).map_err(storage)?;
    let mut buffer = vec![0; 256 * 1024];
    loop {
        check_cancelled(token)?;
        match from.read(&mut buffer).map_err(storage)? {
            0 => break,
            n => file.write_all(&buffer[..n]).map_err(storage)?,
        }
    }
    file.sync_all().map_err(storage)
}

/// Checks that a program starts and says that it is FFmpeg.
async fn test_program(program: &Path, token: &CancellationToken) -> Result<()> {
    let broken = || {
        CutdownError::new(
            "The downloaded FFmpeg does not work on this computer. Choose an existing FFmpeg instead.",
        )
    };
    let mut attempts = 0;
    let mut child = loop {
        let started = new_tokio_command(program)
            .arg("-version")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn();
        match started {
            Ok(child) => break child,
            // On Linux, another program that starts at the same moment can briefly hold the file.
            Err(e) if e.kind() == io::ErrorKind::ExecutableFileBusy && attempts < 10 => {
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(_) => return Err(broken()),
        }
    };
    let mut stdout = child.stdout.take().ok_or_else(broken)?;
    let answer = async {
        let mut text = Vec::new();
        stdout.read_to_end(&mut text).await?;
        Ok::<_, io::Error>((child.wait().await?, text))
    };
    let error = tokio::select! {
        biased;
        _ = token.cancelled() => cancelled(),
        answer = tokio::time::timeout(FIRST_RUN_TIMEOUT, answer) => match answer {
            Ok(Ok((status, text)))
                if status.success()
                    && FfmpegVersion::parse(&String::from_utf8_lossy(&text)).is_some() =>
            {
                return Ok(());
            }
            _ => broken(),
        },
    };
    // Windows cannot delete the folder while the program runs.
    let _ = child.kill().await;
    Err(error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::managed::tests::digest;
    use liblzma::write::XzEncoder;
    use serde_json::json;
    use std::{
        path::PathBuf,
        sync::{Mutex, OnceLock},
    };
    use tokio::net::{TcpListener, TcpStream};

    /// A small real program, because Windows cannot run a script with the name `ffmpeg.exe`.
    fn fake_program() -> &'static [u8] {
        static PROGRAM: OnceLock<Vec<u8>> = OnceLock::new();
        PROGRAM.get_or_init(|| {
            let dir = tempfile::tempdir().unwrap();
            let source = dir.path().join("fake.rs");
            let program = dir.path().join("fake.exe");
            std::fs::write(
                &source,
                r#"fn main() { println!("ffmpeg version 9.1 Copyright"); }"#,
            )
            .unwrap();
            let status = std::process::Command::new("rustc")
                .arg("-o")
                .args([&program, &source])
                .status()
                .unwrap();
            assert!(status.success());
            std::fs::read(program).unwrap()
        })
    }

    fn program_name(name: &str) -> String {
        format!("{name}{}", std::env::consts::EXE_SUFFIX)
    }

    fn pack(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut tar = tar::Builder::new(XzEncoder::new(Vec::new(), 1));
        for (name, data) in files {
            let mut header = tar::Header::new_ustar();
            // Writes the name directly, because set_path refuses the unsafe ones.
            header.as_old_mut().name[..name.len()].copy_from_slice(name.as_bytes());
            header.set_size(data.len() as u64);
            header.set_mode(0o600);
            header.set_cksum();
            tar.append(&header, *data).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap()
    }

    struct Release {
        manifest: serde_json::Value,
        archive: Vec<u8>,
    }

    impl Release {
        fn new(programs: [&[u8]; 2], extra: &[(&str, &[u8])]) -> Self {
            let names = ["ffmpeg", "ffprobe"].map(program_name);
            let mut files = vec![(names[0].as_str(), programs[0]), (&names[1], programs[1])];
            files.extend_from_slice(extra);
            let archive = pack(&files);
            let packed = digest(&archive);
            let manifest = json!({
                "schema": 1, "build": "9.1-1", "version": "9.1", "minimumSystemVersion": "6.1",
                "baseUrl": "",
                "platforms": {
                    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH): {
                        "file": "ffmpeg.tar.xz", "size": packed.size, "sha256": packed.sha256,
                        "files": { "ffmpeg": digest(programs[0]), "ffprobe": digest(programs[1]) }
                    }
                }
            });
            Self { manifest, archive }
        }

        fn working() -> Self {
            let program = fake_program();
            Self::new([program, program], TEXT)
        }

        fn manifest(&self, base_url: &str) -> Manifest {
            let mut json = self.manifest.clone();
            json["baseUrl"] = base_url.into();
            Manifest::parse(&json.to_string()).unwrap()
        }
    }

    const TEXT: &[(&str, &[u8])] = &[
        ("LICENSE.txt", b"GPLv3" as &[u8]),
        ("BUILD-INFO.txt", b"build"),
    ];

    async fn read_request(socket: &mut TcpStream) -> String {
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            request.push(socket.read_u8().await.unwrap());
        }
        String::from_utf8(request).unwrap()
    }

    /// Answers one request with this head and body. Keeps the connection open if it has to stall.
    async fn serve(head: String, body: Vec<u8>, stall: bool) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_request(&mut socket).await;
            assert!(request.starts_with("GET /ffmpeg.tar.xz HTTP/1.1\r\n"));
            let head = format!("HTTP/1.1 {head}\r\nConnection: close\r\n\r\n");
            socket.write_all(head.as_bytes()).await.unwrap();
            // The client hangs up when it has seen enough.
            let _ = socket.write_all(&body).await;
            if stall {
                std::future::pending::<()>().await;
            }
        });
        format!("http://{address}/")
    }

    async fn serve_file(body: &[u8]) -> String {
        let head = format!("200 OK\r\nContent-Length: {}", body.len());
        serve(head, body.to_vec(), false).await
    }

    /// Everything in the install folder.
    fn contents(root: &Path) -> Vec<String> {
        let mut names: Vec<_> = std::fs::read_dir(root)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    async fn fails(root: &Path, manifest: &Manifest) -> CutdownError {
        let before = std::fs::create_dir_all(root).map(|()| contents(root));
        let error = install(root, manifest, &CancellationToken::new(), &|_, _| {})
            .await
            .unwrap_err();
        assert_eq!(contents(root), before.unwrap());
        error
    }

    #[tokio::test]
    async fn downloads_checks_and_switches_to_a_new_install() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("data/ffmpeg");
        let release = Release::working();
        let manifest = release.manifest(&serve_file(&release.archive).await);
        let events = Mutex::new(Vec::new());
        let token = CancellationToken::new();
        let first = install(&root, &manifest, &token, &|stage, bytes| {
            events.lock().unwrap().push((stage, bytes));
        })
        .await
        .unwrap();

        let size = release.archive.len() as u64;
        let events = events.into_inner().unwrap();
        assert_eq!(events[0], (Stage::Downloading, 0));
        assert!(events.is_sorted_by_key(|(_, bytes)| *bytes));
        assert!(events.contains(&(Stage::Downloading, size)));
        assert_eq!(
            events[events.len() - 3..],
            [
                (Stage::Verifying, size),
                (Stage::Extracting, size),
                (Stage::Testing, size)
            ]
        );

        let managed = Managed::new(root.clone());
        assert_eq!(managed.current().as_ref(), Some(&first));
        assert!(managed.is_intact(&first, &manifest));
        assert_eq!(contents(&root), [first.folder.as_str(), "current.json"]);
        let mut files = contents(&managed.dir(&first));
        files.sort();
        let mut expected = ["ffmpeg", "ffprobe"].map(program_name).to_vec();
        expected.extend(TEXT.iter().map(|(name, _)| name.to_string()));
        expected.sort();
        assert_eq!(files, expected);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let program = managed.dir(&first).join("ffmpeg");
            let mode = program.metadata().unwrap().permissions().mode();
            assert_eq!(mode & 0o700, 0o700);
        }

        // A reinstall leaves the running programs alone and repairs changed files.
        let program = managed.dir(&first).join(program_name("ffmpeg"));
        std::fs::write(&program, b"damaged").unwrap();
        assert!(!managed.is_intact(&first, &manifest));
        let manifest = release.manifest(&serve_file(&release.archive).await);
        let second = install(&root, &manifest, &token, &|_, _| {}).await.unwrap();
        assert_ne!(first.folder, second.folder);
        assert_eq!(managed.current().as_ref(), Some(&second));
        assert!(managed.is_intact(&second, &manifest) && program.exists());
    }

    #[tokio::test]
    async fn rejects_changed_short_and_oversized_downloads() {
        let dir = tempfile::tempdir().unwrap();
        let release = Release::working();
        let mut changed = release.archive.clone();
        *changed.last_mut().unwrap() ^= 1;
        let mut longer = release.archive.clone();
        longer.extend([0; 100_000]);
        let shorter = release.archive[..1000].to_vec();
        let unsized_head = || "200 OK".to_string();
        for base_url in [
            serve_file(&changed).await,
            serve_file(&longer).await,
            serve_file(&shorter).await,
            serve(unsized_head(), longer.clone(), false).await,
            // Must not wait for the end of a response that never ends.
            serve(unsized_head(), longer, true).await,
            serve(unsized_head(), shorter, false).await,
        ] {
            let error = fails(dir.path(), &release.manifest(&base_url)).await;
            assert_eq!(error.summary, damaged().summary);
        }
        let base_url = serve("404 Not Found".into(), vec![], false).await;
        let error = fails(dir.path(), &release.manifest(&base_url)).await;
        assert!(error.summary.contains("error 404"));
        let error = fails(dir.path(), &release.manifest("http://127.0.0.1:1/")).await;
        assert_eq!(error.summary, offline().summary);
    }

    #[tokio::test]
    async fn cancelling_removes_the_partial_download() {
        let dir = tempfile::tempdir().unwrap();
        let release = Release::working();
        let head = format!("200 OK\r\nContent-Length: {}", release.archive.len());
        let half = release.archive[..release.archive.len() / 2].to_vec();
        let manifest = release.manifest(&serve(head, half, true).await);
        let token = CancellationToken::new();
        let error = install(dir.path(), &manifest, &token, &|_, bytes| {
            if bytes > 0 {
                assert_eq!(contents(dir.path()).len(), 1);
                token.cancel();
            }
        })
        .await
        .unwrap_err();
        assert_eq!(error.kind, ErrorKind::Cancelled);
        assert!(contents(dir.path()).is_empty());
    }

    #[tokio::test]
    async fn cancelling_a_later_step_keeps_the_previous_install() {
        let dir = tempfile::tempdir().unwrap();
        let release = Release::working();
        let manifest = release.manifest(&serve_file(&release.archive).await);
        let previous = install(dir.path(), &manifest, &CancellationToken::new(), &|_, _| {})
            .await
            .unwrap();
        let before = contents(dir.path());
        for stop_at in [Stage::Verifying, Stage::Extracting, Stage::Testing] {
            let manifest = release.manifest(&serve_file(&release.archive).await);
            let token = CancellationToken::new();
            let error = install(dir.path(), &manifest, &token, &|stage, _| {
                if stage == stop_at {
                    token.cancel();
                }
            })
            .await
            .unwrap_err();
            assert_eq!(error.kind, ErrorKind::Cancelled);
            assert_eq!(contents(dir.path()), before);
        }
        let managed = Managed::new(dir.path().to_owned());
        assert_eq!(managed.current(), Some(previous));
    }

    #[tokio::test]
    async fn rejects_archives_with_wrong_contents() {
        let dir = tempfile::tempdir().unwrap();
        let program = fake_program();
        let install_from = async |release: &Release| {
            let manifest = release.manifest(&serve_file(&release.archive).await);
            fails(dir.path(), &manifest).await.summary
        };

        // The archive is right, but one of the programs is not.
        let mut wrong_file = Release::working();
        for platform in wrong_file.manifest["platforms"].as_object_mut().unwrap() {
            platform.1["files"]["ffprobe"]["sha256"] = "ab".repeat(32).into();
        }
        assert_eq!(install_from(&wrong_file).await, damaged().summary);

        let no_license = Release::new([program, program], &TEXT[1..]);
        assert_eq!(install_from(&no_license).await, damaged().summary);

        let broken = Release::new([program, b"not a program"], TEXT);
        assert!(install_from(&broken).await.contains("does not work"));

        let mut unpublished = Release::working();
        for platform in unpublished.manifest["platforms"].as_object_mut().unwrap() {
            platform.1["sha256"] = "0".repeat(64).into();
        }
        // There is no server, so this also shows that Cutdown does not try to connect.
        let manifest = unpublished.manifest("http://127.0.0.1:1/");
        let error = fails(dir.path(), &manifest).await;
        assert!(error.summary.contains("not published yet"));
    }

    #[tokio::test]
    async fn never_writes_outside_the_new_folder() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("a/ffmpeg");
        let program = fake_program();
        let mut extra = TEXT.to_vec();
        extra.extend([
            ("../escaped.txt", b"x" as &[u8]),
            ("/tmp/cutdown-escaped.txt", b"x"),
            ("folder/ffmpeg", b"x"),
            ("..", b"x"),
            ("other.txt", b"x"),
        ]);
        let release = Release::new([program, program], &extra);
        let manifest = release.manifest(&serve_file(&release.archive).await);
        let installed = install(&root, &manifest, &CancellationToken::new(), &|_, _| {})
            .await
            .unwrap();
        assert_eq!(contents(&root), [installed.folder.as_str(), "current.json"]);
        assert_eq!(contents(&root.join(&installed.folder)).len(), 4);
        assert_eq!(contents(&dir.path().join("a")), ["ffmpeg"]);
        assert!(!PathBuf::from("/tmp/cutdown-escaped.txt").exists());
    }

    /// Installs a real archive. The workflow for the FFmpeg assets runs this on every platform,
    /// with a local server and `CUTDOWN_FFMPEG_MANIFEST`, before it publishes anything.
    #[tokio::test]
    #[ignore = "needs CUTDOWN_FFMPEG_MANIFEST and a server with the archives"]
    async fn installs_the_packed_archive() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = Manifest::load().unwrap();
        let start = std::time::Instant::now();
        let installed = install(
            dir.path(),
            &manifest,
            &CancellationToken::new(),
            &|stage, bytes| {
                if stage != Stage::Downloading || bytes == 0 {
                    println!("{:.1} s: {stage:?}", start.elapsed().as_secs_f64());
                }
            },
        )
        .await
        .unwrap();
        println!("{:.1} s: done", start.elapsed().as_secs_f64());
        let managed = Managed::new(dir.path().to_owned());
        assert!(managed.is_intact(&installed, &manifest));
        let checked = FfmpegPaths::in_dir(&managed.dir(&installed))
            .check()
            .unwrap();
        assert_eq!(checked.version.unwrap().label, manifest.version);
    }

    #[test]
    fn progress_matches_the_type_in_ipc_ts() {
        let progress = Progress {
            stage: Stage::Downloading,
            downloaded_bytes: 1,
            total_bytes: 2,
            message: None,
        };
        assert_eq!(
            serde_json::to_value(progress).unwrap(),
            json!({ "stage": "downloading", "downloadedBytes": 1, "totalBytes": 2, "message": null })
        );
    }
}
