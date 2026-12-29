//! A single owner claims work with start_next, then calls finish or cancel.
//! Settings are copied at insertion. A failed item never blocks the next claim.
use crate::*;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QueueItemStatus {
    Pending,
    Running,
    Completed(ExportResult),
    Failed(CutdownError),
    Cancelled,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueItem {
    pub id: u64,
    pub source: PathBuf,
    pub destination: Option<PathBuf>,
    /// Where a job without a destination saves its file. Kept from when the job was
    /// added, because the remembered folder can change before the job starts.
    pub folder: Option<PathBuf>,
    pub settings: ExportSettings,
    pub status: QueueItemStatus,
}

#[derive(Default, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchQueue {
    items: Vec<QueueItem>,
    next_id: u64,
}
impl BatchQueue {
    pub fn items(&self) -> &[QueueItem] {
        &self.items
    }
    pub fn add(&mut self, source: PathBuf, settings: ExportSettings) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        self.items.push(QueueItem {
            id,
            source,
            settings,
            destination: None,
            folder: None,
            status: QueueItemStatus::Pending,
        });
        id
    }
    pub fn bulk_add(
        &mut self,
        sources: impl IntoIterator<Item = PathBuf>,
        settings: &ExportSettings,
    ) -> Vec<u64> {
        sources
            .into_iter()
            .map(|source| self.add(source, settings.clone()))
            .collect()
    }
    /// Copies a job in any state into a new pending job directly below it. The
    /// original is left alone, so a running export carries on.
    pub fn duplicate(&mut self, id: u64, destination: PathBuf) -> Result<u64> {
        let pos = self
            .items
            .iter()
            .position(|i| i.id == id)
            .ok_or_else(|| CutdownError::new("This job has been removed."))?;
        let copy = QueueItem {
            id: self.next_id,
            source: self.items[pos].source.clone(),
            destination: Some(destination),
            folder: self.items[pos].folder.clone(),
            settings: self.items[pos].settings.clone(),
            status: QueueItemStatus::Pending,
        };
        let id = copy.id;
        self.next_id += 1;
        self.items.insert(pos + 1, copy);
        Ok(id)
    }
    fn editable(&self, id: u64) -> Result<usize> {
        self.items
            .iter()
            .position(|i| i.id == id && !matches!(i.status, QueueItemStatus::Running))
            .ok_or_else(|| CutdownError::new("This job is running or has been removed."))
    }
    pub fn remove(&mut self, id: u64) -> Result<QueueItem> {
        let pos = self.editable(id)?;
        Ok(self.items.remove(pos))
    }
    pub fn reorder(&mut self, id: u64, to: usize) -> Result<()> {
        if to >= self.items.len() {
            return Err(CutdownError::new("This queue position does not exist."));
        }
        let item = self.remove(id)?;
        self.items.insert(to, item);
        Ok(())
    }
    pub fn set_folder(&mut self, id: u64, folder: Option<PathBuf>) -> Result<()> {
        let pos = self.editable(id)?;
        self.items[pos].folder = folder;
        Ok(())
    }
    /// Editing a finished job puts it back into the pending list. Without a destination,
    /// the job gets a default name in the folder that it already had.
    pub fn update(
        &mut self,
        id: u64,
        settings: ExportSettings,
        destination: Option<PathBuf>,
    ) -> Result<()> {
        let pos = self.editable(id)?;
        let item = &mut self.items[pos];
        item.settings = settings;
        if destination.is_none()
            && let Some(folder) = item.destination.as_deref().and_then(Path::parent)
        {
            item.folder = Some(folder.to_owned());
        }
        item.destination = destination;
        item.status = QueueItemStatus::Pending;
        Ok(())
    }
    /// Puts a failed or cancelled job back into the pending list, in the same place.
    pub fn retry(&mut self, id: u64, destination: Option<PathBuf>) -> Result<()> {
        let item = self
            .items
            .iter_mut()
            .find(|i| {
                i.id == id
                    && matches!(
                        i.status,
                        QueueItemStatus::Failed(_) | QueueItemStatus::Cancelled
                    )
            })
            .ok_or_else(|| CutdownError::new("Only a failed or cancelled job can be retried."))?;
        item.destination = destination;
        item.status = QueueItemStatus::Pending;
        Ok(())
    }
    /// Shows the format found for a job that matches its source, once it is known.
    pub fn set_matched_format(&mut self, id: u64, matched: &ExportSettings) {
        if let Some(item) = self.items.iter_mut().find(|i| i.id == id)
            && item.settings.match_format
        {
            item.settings.codec = matched.codec;
            item.settings.container = matched.container;
            item.settings.pro_res_profile = matched.pro_res_profile;
        }
    }
    pub fn next_pending(&self) -> Option<&QueueItem> {
        if self
            .items
            .iter()
            .any(|i| matches!(i.status, QueueItemStatus::Running))
        {
            return None;
        }
        self.items
            .iter()
            .find(|i| matches!(i.status, QueueItemStatus::Pending))
    }
    pub fn start_next(&mut self) -> Option<QueueItem> {
        let id = self.next_pending()?.id;
        let item = self.items.iter_mut().find(|i| i.id == id)?;
        item.status = QueueItemStatus::Running;
        Some(item.clone())
    }
    fn running(&mut self, id: u64) -> Result<&mut QueueItem> {
        self.items
            .iter_mut()
            .find(|i| i.id == id && matches!(i.status, QueueItemStatus::Running))
            .ok_or_else(|| CutdownError::new("This export is not running."))
    }
    pub fn requeue(&mut self, id: u64) -> Result<()> {
        self.running(id)?.status = QueueItemStatus::Pending;
        Ok(())
    }
    pub fn finish(&mut self, id: u64, outcome: Result<ExportResult>) -> Result<()> {
        let item = self.running(id)?;
        item.status = match outcome {
            Ok(result) => QueueItemStatus::Completed(result),
            Err(error) if error.kind == ErrorKind::Cancelled => QueueItemStatus::Cancelled,
            Err(error) => QueueItemStatus::Failed(error),
        };
        Ok(())
    }
    pub fn cancel(&mut self, id: u64) -> Result<()> {
        self.finish(id, Err(CutdownError::cancelled()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failure_isolated_and_running_locked() {
        let mut q = BatchQueue::default();
        let ids = q.bulk_add(["a".into(), "b".into()], &Default::default());
        let a = q.start_next().unwrap();
        assert!(q.start_next().is_none());
        assert!(q.remove(a.id).is_err());
        q.finish(a.id, Err(CutdownError::new("Damaged input")))
            .unwrap();
        assert!(matches!(q.items()[0].status, QueueItemStatus::Failed(_)));
        assert_eq!(q.start_next().unwrap().id, ids[1]);
        q.cancel(ids[1]).unwrap();
        assert!(q.next_pending().is_none());
        assert!(q.cancel(ids[1]).is_err());
    }
    #[test]
    fn stopped_job_is_resumable() {
        let mut q = BatchQueue::default();
        let ids = q.bulk_add(["a".into(), "b".into()], &Default::default());
        let item = q.start_next().unwrap();
        q.requeue(item.id).unwrap();
        assert_eq!(q.start_next().unwrap().id, ids[0]);
    }
    #[test]
    fn retry_requeues_only_failed_and_cancelled_jobs_in_place() {
        let mut q = BatchQueue::default();
        let settings = ExportSettings {
            trim_in: 2.0,
            ..Default::default()
        };
        let ids = q.bulk_add(["a".into(), "b".into(), "c".into()], &settings);
        assert!(q.retry(ids[0], None).is_err());
        q.start_next().unwrap();
        assert!(q.retry(ids[0], None).is_err());
        q.finish(ids[0], Err(CutdownError::new("Disk full")))
            .unwrap();
        q.start_next().unwrap();
        q.cancel(ids[1]).unwrap();

        q.retry(ids[0], Some("a.mp4".into())).unwrap();
        q.retry(ids[1], None).unwrap();
        assert!(q.retry(99, None).is_err());
        assert!(
            q.items()
                .iter()
                .all(|i| matches!(i.status, QueueItemStatus::Pending))
        );
        assert_eq!(q.items().iter().map(|i| i.id).collect::<Vec<_>>(), ids);
        assert_eq!(q.items()[0].settings, settings);
        assert_eq!(q.items()[0].destination, Some("a.mp4".into()));
        assert_eq!(q.start_next().unwrap().id, ids[0]);
    }
    #[test]
    fn independent_snapshots() {
        let mut q = BatchQueue::default();
        let mut settings = ExportSettings::default();
        let ids = q.bulk_add(["a".into(), "b".into()], &settings);
        settings.trim_in = 3.0;
        settings.audio = AudioSelection::Mute;
        q.update(ids[1], settings, None).unwrap();
        q.reorder(ids[1], 0).unwrap();
        assert_eq!(q.next_pending().unwrap().settings.trim_in, 3.0);
        q.remove(ids[1]).unwrap();
        assert_eq!(q.items()[0].settings, Default::default());
    }

    #[test]
    fn update_without_a_destination_keeps_the_folder() {
        let mut q = BatchQueue::default();
        let id = q.add("clips/a.mkv".into(), Default::default());
        q.update(id, Default::default(), Some("chosen/a.mp4".into()))
            .unwrap();
        assert_eq!(q.items()[0].folder, None);
        for _ in 0..2 {
            q.update(id, Default::default(), None).unwrap();
            assert_eq!(q.items()[0].destination, None);
            assert_eq!(q.items()[0].folder, Some("chosen".into()));
        }
    }

    #[test]
    fn matched_formats_differ_per_job_and_leave_fixed_ones_alone() {
        let mut q = BatchQueue::default();
        let template = ExportSettings {
            match_format: true,
            ..Default::default()
        };
        let ids = q.bulk_add(["a".into(), "b".into()], &template);
        let fixed = q.add("c".into(), Default::default());
        let mov = ExportSettings {
            codec: VideoCodec::Hevc,
            container: ContainerFormat::Mov,
            trim_in: 9.0,
            ..Default::default()
        };
        q.set_matched_format(ids[0], &mov);
        q.set_matched_format(fixed, &mov);
        q.set_matched_format(99, &mov);
        assert_eq!(
            q.items()[0].settings,
            ExportSettings {
                match_format: true,
                trim_in: 0.0,
                ..mov
            }
        );
        assert_eq!(q.items()[1].settings, template);
        assert_eq!(q.items()[2].settings, Default::default());
    }

    #[test]
    fn duplicate_is_an_independent_pending_copy_below_the_original() {
        let mut q = BatchQueue::default();
        let settings = ExportSettings {
            trim_in: 1.0,
            trim_out: Some(4.0),
            crop: Some(CropRect {
                x: 2,
                y: 4,
                width: 640,
                height: 360,
            }),
            audio: AudioSelection::Mute,
            resolution: Resolution::Custom(Dimensions {
                width: 1280,
                height: 720,
            }),
            codec: VideoCodec::Hevc,
            rate_control: RateControl::FitToSize {
                target_mb: 10.0,
                max_quality: true,
            },
            ..Default::default()
        };
        let ids = q.bulk_add(["a".into(), "b".into()], &settings);

        let copy = q.duplicate(ids[0], "a_2.mp4".into()).unwrap();
        assert!(!ids.contains(&copy));
        assert_eq!(
            q.items().iter().map(|i| i.id).collect::<Vec<_>>(),
            [ids[0], copy, ids[1]]
        );
        let item = &q.items()[1];
        assert_eq!(item.source, PathBuf::from("a"));
        assert_eq!(item.destination, Some("a_2.mp4".into()));
        assert_eq!(item.settings, settings);
        assert!(matches!(item.status, QueueItemStatus::Pending));

        q.update(copy, Default::default(), Some("other.mp4".into()))
            .unwrap();
        assert_eq!(q.items()[0].settings, settings);
        assert_eq!(q.items()[0].destination, None);

        assert!(q.duplicate(99, "c.mp4".into()).is_err());
        assert_eq!(q.items().len(), 3);
        assert_ne!(q.add("c".into(), Default::default()), copy);
    }

    #[test]
    fn duplicate_copies_finished_and_running_jobs_as_pending() {
        let mut q = BatchQueue::default();
        let id = q.add("a".into(), Default::default());
        let pending_copy = |q: &mut BatchQueue, name: &str| {
            let copy = q.duplicate(id, name.into()).unwrap();
            let item = &q.items()[1];
            assert_eq!(item.id, copy);
            assert!(matches!(item.status, QueueItemStatus::Pending));
            q.remove(copy).unwrap();
        };

        q.start_next().unwrap();
        pending_copy(&mut q, "running.mp4");
        assert!(matches!(q.items()[0].status, QueueItemStatus::Running));

        q.finish(id, Err(CutdownError::new("Damaged input")))
            .unwrap();
        pending_copy(&mut q, "failed.mp4");
        assert!(matches!(q.items()[0].status, QueueItemStatus::Failed(_)));

        q.update(id, Default::default(), None).unwrap();
        q.start_next().unwrap();
        q.cancel(id).unwrap();
        pending_copy(&mut q, "cancelled.mp4");
        assert!(matches!(q.items()[0].status, QueueItemStatus::Cancelled));

        q.update(id, Default::default(), None).unwrap();
        q.start_next().unwrap();
        let result = ExportResult {
            output_path: "done.mp4".into(),
            size_bytes: 1,
            adjustment_note: None,
            encoder: "libx264".into(),
            attempts: 1,
            elapsed_seconds: 1.0,
            ffmpeg_command: String::new(),
            ffmpeg_stderr: String::new(),
        };
        q.finish(id, Ok(result)).unwrap();
        pending_copy(&mut q, "completed.mp4");
        assert!(matches!(q.items()[0].status, QueueItemStatus::Completed(_)));
    }
}
