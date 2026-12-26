//! A single owner claims work with start_next, then calls finish or cancel.
//! Settings are copied at insertion. A failed item never blocks the next claim.
use crate::*;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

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
    /// Editing a finished job puts it back into the pending list.
    pub fn update(
        &mut self,
        id: u64,
        settings: ExportSettings,
        destination: Option<PathBuf>,
    ) -> Result<()> {
        let pos = self.editable(id)?;
        let item = &mut self.items[pos];
        item.settings = settings;
        item.destination = destination;
        item.status = QueueItemStatus::Pending;
        Ok(())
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
}
