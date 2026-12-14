#![allow(dead_code)]

//! Google Drive adapter for the provider-neutral cloud connector SPI.
//!
//! The adapter deliberately delegates HTTP, OAuth, token refresh, and revocation
//! to an injected transport. This keeps credentials outside the connector and
//! makes deterministic fake-provider testing possible.

use crate::cloud::{
    BoxFuture, ChecksumAlgorithm, CloudAccountContext, CloudCapabilities, CloudConnector,
    CloudDownloadResult, CloudError, CloudErrorCode, CloudPolicy, CloudProvenance, CloudQuery,
    CloudResult, CloudStatus, CloudVersion, CloudVersionRef, DownloadRequest, DownloadSink,
    ErrorCategory, ExportFormat, Page, PinRequest, PinnedObject, ProviderChecksum,
    ProviderChecksumMatch,
};
use md5::{Digest, Md5};
use sha2::Sha256;
use std::io;
use std::sync::{Arc, Mutex};

pub const PROVIDER_ID: &str = "google-drive";
pub const DRIVE_READ_ONLY_SCOPE: &str = "https://www.googleapis.com/auth/drive.readonly";
const GOOGLE_FILES_MIME: &str = "application/vnd.google-apps.folder";

const GOOGLE_EXPORT_FORMATS: &[(&str, &str)] = &[
    ("application/pdf", ".pdf"),
    ("text/plain", ".txt"),
    (
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".docx",
    ),
    ("application/vnd.oasis.opendocument.text", ".odt"),
    ("application/rtf", ".rtf"),
    ("text/html", ".html"),
    ("application/epub+zip", ".epub"),
    (
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ".xlsx",
    ),
    ("application/vnd.oasis.opendocument.spreadsheet", ".ods"),
    ("text/csv", ".csv"),
    ("text/tab-separated-values", ".tsv"),
    (
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ".pptx",
    ),
    ("application/vnd.oasis.opendocument.presentation", ".odp"),
    ("image/jpeg", ".jpg"),
    ("image/png", ".png"),
    ("image/svg+xml", ".svg"),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoogleDriveFile {
    pub id: String,
    pub name: String,
    pub mime_type: Option<String>,
    pub size: Option<u64>,
    pub created_time: Option<String>,
    pub modified_time: Option<String>,
    pub md5_checksum: Option<String>,
    pub trashed: bool,
    pub parents: Vec<String>,
    pub web_view_link: Option<String>,
    pub version: Option<String>,
    pub head_revision_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoogleDriveRevision {
    pub id: String,
    pub modified_time: Option<String>,
    pub size: Option<u64>,
    pub md5_checksum: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GooglePage<T> {
    pub items: Vec<T>,
    pub next_page_token: Option<String>,
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoogleListRequest {
    pub query: String,
    pub page_size: u32,
    pub page_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoogleDownloadRequest {
    pub object_id: String,
    pub version_id: Option<String>,
    pub export: Option<ExportFormat>,
    pub start_offset: u64,
    pub max_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoogleTransferReceipt {
    pub bytes_transferred: u64,
    pub request_ids: Vec<String>,
    pub retries: u32,
    pub rate_limit_events: u32,
    pub provider_checksum: Option<ProviderChecksum>,
}

pub struct GoogleDownloadResponse {
    pub receipt: GoogleTransferReceipt,
    /// The transport must return the uncommitted sink after writing. The adapter
    /// commits it only after the post-download identity check succeeds.
    pub sink: Box<dyn DownloadSink>,
}

pub trait GoogleDriveTransport: Send + Sync {
    fn about<'a>(&'a self) -> BoxFuture<'a, CloudResult<GoogleAbout>>;
    fn list_files<'a>(
        &'a self,
        request: GoogleListRequest,
    ) -> BoxFuture<'a, CloudResult<GooglePage<GoogleDriveFile>>>;
    fn get_file<'a>(&'a self, object_id: &'a str) -> BoxFuture<'a, CloudResult<GoogleDriveFile>>;
    fn list_revisions<'a>(
        &'a self,
        object_id: &'a str,
        page_token: Option<String>,
    ) -> BoxFuture<'a, CloudResult<GooglePage<GoogleDriveRevision>>>;
    fn get_revision<'a>(
        &'a self,
        object_id: &'a str,
        version_id: &'a str,
    ) -> BoxFuture<'a, CloudResult<GoogleDriveRevision>>;
    fn download_media<'a>(
        &'a self,
        request: GoogleDownloadRequest,
        sink: Box<dyn DownloadSink>,
    ) -> BoxFuture<'a, CloudResult<GoogleDownloadResponse>>;
    fn revoke<'a>(&'a self) -> BoxFuture<'a, CloudResult<()>>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoogleAbout {
    pub subject_hash: String,
    pub display_name: Option<String>,
    pub email_redacted: Option<String>,
    pub domain: Option<String>,
    pub retrieved_at: String,
}

pub struct GoogleDriveConnector<T> {
    transport: Arc<T>,
    policy: CloudPolicy,
    account: CloudAccountContext,
    authorization_record_id: String,
    scopes: Vec<String>,
}

impl<T: GoogleDriveTransport + 'static> GoogleDriveConnector<T> {
    pub fn new(
        transport: Arc<T>,
        policy: CloudPolicy,
        account: CloudAccountContext,
        authorization_record_id: impl Into<String>,
        scopes: Vec<String>,
    ) -> CloudResult<Self> {
        if account.provider != PROVIDER_ID {
            return Err(adapter_error(
                CloudErrorCode::AuthAccountMismatch,
                ErrorCategory::Authorization,
                false,
                "Google Drive connector requires a google-drive account context.",
            ));
        }
        if !scopes.iter().any(|scope| scope == DRIVE_READ_ONLY_SCOPE) {
            return Err(adapter_error(
                CloudErrorCode::AuthScopeDenied,
                ErrorCategory::Authorization,
                false,
                "Google Drive requires the read-only Drive scope.",
            ));
        }
        Ok(Self {
            transport,
            policy,
            account,
            authorization_record_id: authorization_record_id.into(),
            scopes,
        })
    }

    fn ensure_policy(&self) -> CloudResult<()> {
        if !self.policy.read_only {
            return Err(adapter_error(
                CloudErrorCode::PolicyCloudDenied,
                ErrorCategory::Policy,
                false,
                "Cloud acquisition requires a read-only policy.",
            ));
        }
        if !self.policy.allow_network {
            return Err(adapter_error(
                CloudErrorCode::PolicyNetworkDenied,
                ErrorCategory::Policy,
                false,
                "Network access is disabled by policy.",
            ));
        }
        if !self.policy.allow_cloud {
            return Err(adapter_error(
                CloudErrorCode::PolicyCloudDenied,
                ErrorCategory::Policy,
                false,
                "Cloud access is disabled by policy.",
            ));
        }
        if self.policy.max_bytes == 0 {
            return Err(adapter_error(
                CloudErrorCode::QuotaExceeded,
                ErrorCategory::Policy,
                false,
                "Cloud transfer quota is zero.",
            ));
        }
        Ok(())
    }

    fn provenance(&self, request_ids: Vec<String>) -> CloudProvenance {
        CloudProvenance {
            manifest_schema: crate::cloud::CLOUD_MANIFEST_SCHEMA.to_string(),
            authorization_record_id: self.authorization_record_id.clone(),
            request_ids,
            scopes: self.scopes.clone(),
        }
    }
}

impl<T: GoogleDriveTransport + 'static> CloudConnector for GoogleDriveConnector<T> {
    fn provider_id(&self) -> &str {
        PROVIDER_ID
    }

    fn capabilities(&self) -> CloudCapabilities {
        CloudCapabilities {
            provider: PROVIDER_ID.to_string(),
            api_version: "drive-v3-read-only".to_string(),
            read_only: true,
            list_sources: true,
            object_metadata: true,
            versions: true,
            resumable_downloads: true,
            provider_checksums: vec![ChecksumAlgorithm::Md5],
            exports: google_export_formats(),
        }
    }

    fn account_context<'a>(&'a self) -> BoxFuture<'a, CloudResult<CloudAccountContext>> {
        Box::pin(async move {
            self.ensure_policy()?;
            let about = self.transport.about().await?;
            Ok(CloudAccountContext {
                provider: PROVIDER_ID.to_string(),
                subject_hash: about.subject_hash,
                display_name: about.display_name,
                email_redacted: about.email_redacted,
                domain: about.domain,
                scopes: self.scopes.clone(),
                retrieved_at: about.retrieved_at,
                evidence: "google-drive-about-read-only".to_string(),
            })
        })
    }

    fn list_sources<'a>(
        &'a self,
        query: CloudQuery,
        cursor: Option<String>,
    ) -> BoxFuture<'a, CloudResult<Page<crate::cloud::CloudObjectSummary>>> {
        Box::pin(async move {
            self.ensure_policy()?;
            let query_string = build_drive_query(&query)?;
            let page = self
                .transport
                .list_files(GoogleListRequest {
                    query: query_string,
                    page_size: query.page_size.clamp(1, 1000),
                    page_token: cursor,
                })
                .await?;
            Ok(Page {
                items: page.items.into_iter().map(to_summary).collect(),
                has_more: page.next_page_token.is_some(),
                next_cursor: page.next_page_token,
            })
        })
    }

    fn get_object<'a>(
        &'a self,
        object_id: &'a str,
    ) -> BoxFuture<'a, CloudResult<crate::cloud::CloudObject>> {
        Box::pin(async move {
            self.ensure_policy()?;
            if object_id.trim().is_empty() {
                return Err(adapter_error(
                    CloudErrorCode::ObjectNotFound,
                    ErrorCategory::Object,
                    false,
                    "Object ID cannot be empty.",
                ));
            }
            Ok(to_object(self.transport.get_file(object_id).await?))
        })
    }

    fn list_versions<'a>(
        &'a self,
        object_id: &'a str,
        cursor: Option<String>,
    ) -> BoxFuture<'a, CloudResult<Page<CloudVersion>>> {
        Box::pin(async move {
            self.ensure_policy()?;
            if object_id.trim().is_empty() {
                return Err(adapter_error(
                    CloudErrorCode::ObjectNotFound,
                    ErrorCategory::Object,
                    false,
                    "Object ID cannot be empty.",
                ));
            }
            let page = self.transport.list_revisions(object_id, cursor).await?;
            Ok(Page {
                items: page
                    .items
                    .into_iter()
                    .map(|revision| CloudVersion {
                        provider: PROVIDER_ID.to_string(),
                        object_id: object_id.to_string(),
                        version_id: revision.id,
                        modified_time: revision.modified_time,
                        size: revision.size,
                        checksum: revision.md5_checksum.map(md5_checksum),
                        is_pinned: false,
                    })
                    .collect(),
                has_more: page.next_page_token.is_some(),
                next_cursor: page.next_page_token,
            })
        })
    }

    fn pin_version<'a>(&'a self, request: PinRequest) -> BoxFuture<'a, CloudResult<PinnedObject>> {
        Box::pin(async move {
            self.ensure_policy()?;
            if request.object_id.trim().is_empty() {
                return Err(adapter_error(
                    CloudErrorCode::ObjectNotFound,
                    ErrorCategory::Object,
                    false,
                    "Object ID cannot be empty.",
                ));
            }
            let file = self.transport.get_file(&request.object_id).await?;
            let version_id = request
                .version_id
                .or_else(|| file.version.clone().or(file.head_revision_id.clone()));
            let (size, modified_time, checksum) = if let Some(ref version) = version_id {
                let revision = self
                    .transport
                    .get_revision(&request.object_id, version)
                    .await?;
                (
                    revision.size.or(file.size),
                    revision.modified_time.or(file.modified_time),
                    revision
                        .md5_checksum
                        .map(md5_checksum)
                        .or_else(|| file.md5_checksum.clone().map(md5_checksum)),
                )
            } else {
                (
                    file.size,
                    file.modified_time,
                    file.md5_checksum.map(md5_checksum),
                )
            };
            Ok(PinnedObject {
                object_id: request.object_id,
                version_id,
                size,
                modified_time,
                checksum,
            })
        })
    }

    fn download_object<'a>(
        &'a self,
        request: DownloadRequest,
        sink: Box<dyn DownloadSink>,
    ) -> BoxFuture<'a, CloudResult<CloudDownloadResult>> {
        Box::pin(async move {
            self.ensure_policy()?;
            if request.object_id.trim().is_empty() {
                return Err(adapter_error(
                    CloudErrorCode::ObjectNotFound,
                    ErrorCategory::Object,
                    false,
                    "Object ID cannot be empty.",
                ));
            }
            if request.max_bytes == 0 || request.max_bytes > self.policy.max_bytes {
                return Err(adapter_error(
                    CloudErrorCode::QuotaExceeded,
                    ErrorCategory::Policy,
                    false,
                    "Requested transfer exceeds the configured cloud quota.",
                ));
            }
            validate_checkpoint(&request)?;
            if let Some(export) = &request.export {
                validate_export(export)?;
            }
            let initial = self.transport.get_file(&request.object_id).await?;
            let pinned = self
                .pin_version(PinRequest {
                    object_id: request.object_id.clone(),
                    version_id: request.version_id.clone(),
                })
                .await?;
            let state = Arc::new(Mutex::new(HashState::default()));
            let hashing_sink = Box::new(HashingSink {
                inner: Some(sink),
                state: Arc::clone(&state),
            });
            let response = self
                .transport
                .download_media(
                    GoogleDownloadRequest {
                        object_id: request.object_id.clone(),
                        version_id: pinned.version_id.clone(),
                        export: request.export.clone(),
                        start_offset: request
                            .checkpoint
                            .as_ref()
                            .map(|checkpoint| checkpoint.committed_bytes)
                            .unwrap_or(0),
                        max_bytes: request.max_bytes,
                    },
                    hashing_sink,
                )
                .await?;
            let final_file = self.transport.get_file(&request.object_id).await?;
            let source_modified =
                pinned.version_id.is_none() && identity_changed(&initial, &final_file);
            let state_guard = state.lock().map_err(|_| {
                adapter_error(
                    CloudErrorCode::ProviderUnavailable,
                    ErrorCategory::Transfer,
                    false,
                    "Download hash state was poisoned.",
                )
            })?;
            let local_sha256 = format!("{:x}", state_guard.sha256_hasher.clone().finalize());
            let local_md5 = format!("{:x}", state_guard.md5_hasher.clone().finalize());
            drop(state_guard);
            let checksum_match =
                response
                    .receipt
                    .provider_checksum
                    .as_ref()
                    .map(|provider| ProviderChecksumMatch {
                        algorithm: provider.algorithm.clone(),
                        provider_value: provider.value.clone(),
                        local_value: local_md5.clone(),
                        matched: provider.algorithm == ChecksumAlgorithm::Md5
                            && provider.value.eq_ignore_ascii_case(&local_md5),
                    });
            if source_modified {
                response.sink.abort();
                return Err(adapter_error(
                    CloudErrorCode::VersionChanged,
                    ErrorCategory::Version,
                    false,
                    "The unpinned Google Drive object changed during download.",
                ));
            }
            if checksum_match
                .as_ref()
                .is_some_and(|match_result| !match_result.matched)
            {
                response.sink.abort();
                return Err(adapter_error(
                    CloudErrorCode::ChecksumMismatch,
                    ErrorCategory::Transfer,
                    false,
                    "Google Drive provider checksum did not match downloaded bytes.",
                ));
            }
            let bytes = state
                .lock()
                .map_err(|_| {
                    adapter_error(
                        CloudErrorCode::ProviderUnavailable,
                        ErrorCategory::Transfer,
                        false,
                        "Download hash state was poisoned.",
                    )
                })?
                .bytes;
            if bytes > request.max_bytes {
                response.sink.abort();
                return Err(adapter_error(
                    CloudErrorCode::QuotaExceeded,
                    ErrorCategory::Transfer,
                    false,
                    "Downloaded bytes exceeded the requested quota.",
                ));
            }
            response
                .sink
                .commit()
                .map_err(|error| io_error("Output commit failed", error))?;
            Ok(CloudDownloadResult {
                provider: PROVIDER_ID.to_string(),
                object_id: request.object_id,
                version_id: pinned.version_id,
                destination: request.destination,
                bytes_expected: pinned.size,
                bytes_transferred: bytes,
                source_modified: false,
                local_sha256,
                provider_checksum: checksum_match,
                status: CloudStatus::Verified,
                checkpoint: None,
                retries: response.receipt.retries,
                rate_limit_events: response.receipt.rate_limit_events,
                provenance: self.provenance(response.receipt.request_ids),
                limitations: if response.receipt.provider_checksum.is_none() {
                    vec![
                        "Google Drive did not provide a comparable checksum for this object."
                            .to_string(),
                    ]
                } else {
                    Vec::new()
                },
            })
        })
    }

    fn revoke<'a>(&'a self) -> BoxFuture<'a, CloudResult<()>> {
        Box::pin(async move {
            self.ensure_policy()?;
            self.transport.revoke().await
        })
    }
}

#[derive(Default)]
struct HashState {
    bytes: u64,
    sha256: String,
    md5: String,
    sha256_hasher: Sha256,
    md5_hasher: Md5,
}

struct HashingSink {
    inner: Option<Box<dyn DownloadSink>>,
    state: Arc<Mutex<HashState>>,
}

impl DownloadSink for HashingSink {
    fn write_chunk(&mut self, offset: u64, bytes: &[u8]) -> io::Result<()> {
        let state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("download hash state poisoned"))?;
        drop(state);
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("download hash state poisoned"))?;
        if offset != state.bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "download chunks must be contiguous",
            ));
        }
        state.sha256_hasher.update(bytes);
        state.md5_hasher.update(bytes);
        state.bytes += bytes.len() as u64;
        self.inner
            .as_mut()
            .ok_or_else(|| io::Error::other("download sink unavailable"))?
            .write_chunk(offset, bytes)
    }

    fn commit(mut self: Box<Self>) -> io::Result<()> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("download hash state poisoned"))?;
        state.sha256 = format!("{:x}", state.sha256_hasher.clone().finalize());
        state.md5 = format!("{:x}", state.md5_hasher.clone().finalize());
        drop(state);
        self.inner
            .take()
            .ok_or_else(|| io::Error::other("download sink unavailable"))?
            .commit()
    }

    fn abort(mut self: Box<Self>) {
        if let Some(inner) = self.inner.take() {
            inner.abort();
        }
    }
}

fn to_summary(file: GoogleDriveFile) -> crate::cloud::CloudObjectSummary {
    crate::cloud::CloudObjectSummary {
        provider: PROVIDER_ID.to_string(),
        object_id: file.id,
        name: file.name,
        mime_type: file.mime_type,
        size: file.size,
        modified_time: file.modified_time,
        trashed: file.trashed,
        evidence: "google-drive-file-metadata".to_string(),
    }
}

fn to_object(file: GoogleDriveFile) -> crate::cloud::CloudObject {
    let version = file
        .version
        .clone()
        .or(file.head_revision_id.clone())
        .map(|id| CloudVersionRef {
            id,
            is_pinned: false,
        });
    crate::cloud::CloudObject {
        summary: to_summary(file.clone()),
        created_time: file.created_time,
        parents: file.parents,
        checksum: file.md5_checksum.map(md5_checksum),
        version,
        web_link: file.web_view_link,
        provider_fields: vec![("provider".to_string(), PROVIDER_ID.to_string())],
    }
}

fn md5_checksum(value: String) -> ProviderChecksum {
    ProviderChecksum {
        algorithm: ChecksumAlgorithm::Md5,
        value,
    }
}

fn build_drive_query(query: &CloudQuery) -> CloudResult<String> {
    if query.page_size == 0 {
        return Err(adapter_error(
            CloudErrorCode::QuotaExceeded,
            ErrorCategory::Policy,
            false,
            "Page size must be positive.",
        ));
    }
    let mut clauses = Vec::new();
    if !query.object_ids.is_empty() {
        clauses.push(
            query
                .object_ids
                .iter()
                .map(|id| format!("'{}' in parents", escape_query(id)))
                .collect::<Vec<_>>()
                .join(" or "),
        );
    }
    if let Some(parent) = &query.parent_id {
        clauses.push(format!("'{}' in parents", escape_query(parent)));
    }
    if let Some(name) = &query.name {
        clauses.push(format!("name = '{}'", escape_query(name)));
    }
    if let Some(mime) = &query.mime_type {
        clauses.push(format!("mimeType = '{}'", escape_query(mime)));
    }
    if let Some(after) = &query.modified_after {
        clauses.push(format!("modifiedTime >= '{}'", escape_query(after)));
    }
    if let Some(before) = &query.modified_before {
        clauses.push(format!("modifiedTime <= '{}'", escape_query(before)));
    }
    if !query.include_trashed {
        clauses.push("trashed = false".to_string());
    }
    if clauses.len() == 1 && clauses[0] == "trashed = false" {
        return Err(adapter_error(
            CloudErrorCode::PolicyCloudDenied,
            ErrorCategory::Policy,
            false,
            "Unbounded Google Drive listing is denied; select an object, parent, or typed filter.",
        ));
    }
    Ok(clauses.join(" and "))
}

fn escape_query(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "\\'")
}

fn validate_export(export: &ExportFormat) -> CloudResult<()> {
    if GOOGLE_EXPORT_FORMATS.iter().any(|(mime_type, extension)| {
        *mime_type == export.mime_type.as_str() && *extension == export.extension.as_str()
    }) {
        Ok(())
    } else {
        Err(adapter_error(
            CloudErrorCode::ExportUnsupported,
            ErrorCategory::Object,
            false,
            "Requested Google-native export format is not allowlisted.",
        ))
    }
}

fn google_export_formats() -> Vec<ExportFormat> {
    GOOGLE_EXPORT_FORMATS
        .iter()
        .map(|(mime_type, extension)| ExportFormat {
            mime_type: (*mime_type).to_string(),
            extension: (*extension).to_string(),
        })
        .collect()
}

fn validate_checkpoint(request: &DownloadRequest) -> CloudResult<()> {
    if let Some(checkpoint) = &request.checkpoint {
        if checkpoint.object_id != request.object_id
            || checkpoint.version_id != request.version_id
            || checkpoint.destination != request.destination
        {
            return Err(adapter_error(
                CloudErrorCode::CheckpointInvalid,
                ErrorCategory::Transfer,
                false,
                "Resume checkpoint does not match the requested object, version, or destination.",
            ));
        }
        if checkpoint.local_sha256.len() != 64
            || !checkpoint
                .local_sha256
                .chars()
                .all(|character| character.is_ascii_hexdigit())
        {
            return Err(adapter_error(
                CloudErrorCode::CheckpointInvalid,
                ErrorCategory::Transfer,
                false,
                "Resume checkpoint contains an invalid SHA-256 value.",
            ));
        }
    }
    Ok(())
}

fn identity_changed(initial: &GoogleDriveFile, final_file: &GoogleDriveFile) -> bool {
    initial.id != final_file.id
        || initial.version != final_file.version
        || initial.head_revision_id != final_file.head_revision_id
        || initial.modified_time != final_file.modified_time
        || initial.size != final_file.size
}

fn adapter_error(
    code: CloudErrorCode,
    category: ErrorCategory,
    retryable: bool,
    message: &str,
) -> CloudError {
    CloudError {
        provider: PROVIDER_ID.to_string(),
        code,
        category,
        retryable,
        safe_message: message.to_string(),
        provider_status: None,
        request_id: None,
        object_id: None,
        checkpoint: None,
        remediation: None,
    }
}

fn io_error(message: &str, error: io::Error) -> CloudError {
    adapter_error(
        CloudErrorCode::OutputCollision,
        ErrorCategory::Output,
        false,
        &format!("{message}: {error}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::DownloadCheckpoint;
    use std::future::Future;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};

    #[derive(Clone, Default)]
    struct RecordingSinkState {
        bytes: Vec<u8>,
        committed: bool,
        aborted: bool,
    }

    struct RecordingSink {
        state: Arc<Mutex<RecordingSinkState>>,
    }

    impl DownloadSink for RecordingSink {
        fn write_chunk(&mut self, offset: u64, bytes: &[u8]) -> io::Result<()> {
            let mut state = self
                .state
                .lock()
                .map_err(|_| io::Error::other("recording sink state poisoned"))?;
            if offset != state.bytes.len() as u64 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "recording sink received a non-contiguous chunk",
                ));
            }
            state.bytes.extend_from_slice(bytes);
            Ok(())
        }

        fn commit(self: Box<Self>) -> io::Result<()> {
            self.state
                .lock()
                .map_err(|_| io::Error::other("recording sink state poisoned"))?
                .committed = true;
            Ok(())
        }

        fn abort(self: Box<Self>) {
            if let Ok(mut state) = self.state.lock() {
                state.aborted = true;
            }
        }
    }

    #[derive(Clone)]
    struct FakeTransport {
        files: Arc<Mutex<Vec<GoogleDriveFile>>>,
        payload: Arc<Vec<u8>>,
        provider_checksum: Option<ProviderChecksum>,
        download_calls: Arc<AtomicUsize>,
        last_download: Arc<Mutex<Option<GoogleDownloadRequest>>>,
    }

    impl FakeTransport {
        fn new(files: Vec<GoogleDriveFile>, payload: &[u8]) -> Self {
            Self {
                files: Arc::new(Mutex::new(files)),
                payload: Arc::new(payload.to_vec()),
                provider_checksum: None,
                download_calls: Arc::new(AtomicUsize::new(0)),
                last_download: Arc::new(Mutex::new(None)),
            }
        }

        fn with_checksum(mut self, checksum: &str) -> Self {
            self.provider_checksum = Some(ProviderChecksum {
                algorithm: ChecksumAlgorithm::Md5,
                value: checksum.to_string(),
            });
            self
        }

        fn error(message: &str) -> CloudError {
            adapter_error(
                CloudErrorCode::ProviderUnavailable,
                ErrorCategory::Provider,
                false,
                message,
            )
        }
    }

    impl GoogleDriveTransport for FakeTransport {
        fn about<'a>(&'a self) -> BoxFuture<'a, CloudResult<GoogleAbout>> {
            Box::pin(async { Err(Self::error("fake about is not configured")) })
        }

        fn list_files<'a>(
            &'a self,
            _request: GoogleListRequest,
        ) -> BoxFuture<'a, CloudResult<GooglePage<GoogleDriveFile>>> {
            Box::pin(async { Err(Self::error("fake listing is not configured")) })
        }

        fn get_file<'a>(
            &'a self,
            _object_id: &'a str,
        ) -> BoxFuture<'a, CloudResult<GoogleDriveFile>> {
            let files = Arc::clone(&self.files);
            Box::pin(async move {
                let mut files = files
                    .lock()
                    .map_err(|_| Self::error("fake file state poisoned"))?;
                if files.is_empty() {
                    return Err(Self::error("fake file sequence exhausted"));
                }
                Ok(files.remove(0))
            })
        }

        fn list_revisions<'a>(
            &'a self,
            _object_id: &'a str,
            _page_token: Option<String>,
        ) -> BoxFuture<'a, CloudResult<GooglePage<GoogleDriveRevision>>> {
            Box::pin(async { Err(Self::error("fake revisions are not configured")) })
        }

        fn get_revision<'a>(
            &'a self,
            _object_id: &'a str,
            _version_id: &'a str,
        ) -> BoxFuture<'a, CloudResult<GoogleDriveRevision>> {
            Box::pin(async { Err(Self::error("fake revision is not configured")) })
        }

        fn download_media<'a>(
            &'a self,
            request: GoogleDownloadRequest,
            mut sink: Box<dyn DownloadSink>,
        ) -> BoxFuture<'a, CloudResult<GoogleDownloadResponse>> {
            let payload = Arc::clone(&self.payload);
            let provider_checksum = self.provider_checksum.clone();
            let download_calls = Arc::clone(&self.download_calls);
            let last_download = Arc::clone(&self.last_download);
            Box::pin(async move {
                download_calls.fetch_add(1, Ordering::Relaxed);
                last_download
                    .lock()
                    .map_err(|_| Self::error("fake request state poisoned"))?
                    .replace(request.clone());
                let start = request.start_offset as usize;
                if start > payload.len() {
                    return Err(Self::error("fake range starts past payload"));
                }
                let bytes = &payload[start..];
                let midpoint = bytes.len() / 2;
                for (offset, chunk) in [
                    (start, &bytes[..midpoint]),
                    (start + midpoint, &bytes[midpoint..]),
                ] {
                    if !chunk.is_empty() {
                        sink.write_chunk(offset as u64, chunk).map_err(|error| {
                            Self::error(&format!("fake sink write failed: {error}"))
                        })?;
                    }
                }
                Ok(GoogleDownloadResponse {
                    receipt: GoogleTransferReceipt {
                        bytes_transferred: bytes.len() as u64,
                        request_ids: vec!["fake-request-1".to_string()],
                        retries: 0,
                        rate_limit_events: 0,
                        provider_checksum,
                    },
                    sink,
                })
            })
        }

        fn revoke<'a>(&'a self) -> BoxFuture<'a, CloudResult<()>> {
            Box::pin(async { Ok(()) })
        }
    }

    fn block_on<F: Future>(future: F) -> F::Output {
        fn clone(_: *const ()) -> RawWaker {
            RawWaker::new(std::ptr::null(), &VTABLE)
        }
        fn wake(_: *const ()) {}
        fn wake_by_ref(_: *const ()) {}
        fn drop(_: *const ()) {}
        static VTABLE: RawWakerVTable = RawWakerVTable::new(clone, wake, wake_by_ref, drop);
        let waker = unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VTABLE)) };
        let mut context = Context::from_waker(&waker);
        let mut future = std::pin::pin!(future);
        loop {
            match future.as_mut().poll(&mut context) {
                Poll::Ready(value) => return value,
                Poll::Pending => std::thread::yield_now(),
            }
        }
    }

    fn test_file() -> GoogleDriveFile {
        GoogleDriveFile {
            id: "file-1".to_string(),
            name: "evidence.bin".to_string(),
            mime_type: Some("application/octet-stream".to_string()),
            size: Some(22),
            created_time: Some("2026-01-01T00:00:00Z".to_string()),
            modified_time: Some("2026-01-02T00:00:00Z".to_string()),
            md5_checksum: None,
            trashed: false,
            parents: vec!["folder-1".to_string()],
            web_view_link: None,
            version: None,
            head_revision_id: None,
        }
    }

    fn test_account() -> CloudAccountContext {
        CloudAccountContext {
            provider: PROVIDER_ID.to_string(),
            subject_hash: "subject-hash".to_string(),
            display_name: None,
            email_redacted: None,
            domain: None,
            scopes: vec![DRIVE_READ_ONLY_SCOPE.to_string()],
            retrieved_at: "2026-01-03T00:00:00Z".to_string(),
            evidence: "test-account".to_string(),
        }
    }

    fn test_request(max_bytes: u64) -> DownloadRequest {
        DownloadRequest {
            object_id: "file-1".to_string(),
            version_id: None,
            destination: "/case/evidence.bin".to_string(),
            checkpoint: None,
            max_bytes,
            export: None,
        }
    }

    fn test_connector(
        transport: Arc<FakeTransport>,
        policy: CloudPolicy,
    ) -> GoogleDriveConnector<FakeTransport> {
        GoogleDriveConnector::new(
            transport,
            policy,
            test_account(),
            "auth-record-1",
            vec![DRIVE_READ_ONLY_SCOPE.to_string()],
        )
        .expect("test connector")
    }

    fn permitted_policy(max_bytes: u64) -> CloudPolicy {
        CloudPolicy {
            read_only: true,
            allow_network: true,
            allow_cloud: true,
            max_bytes,
        }
    }

    #[test]
    fn download_integration_hashes_and_commits_verified_bytes() {
        let payload = b"forensic cloud fixture";
        let transport = Arc::new(
            FakeTransport::new(vec![test_file(), test_file(), test_file()], payload)
                .with_checksum(&format!("{:x}", Md5::digest(payload))),
        );
        let connector = test_connector(Arc::clone(&transport), permitted_policy(1024));
        let sink_state = Arc::new(Mutex::new(RecordingSinkState::default()));
        let result = block_on(connector.download_object(
            test_request(1024),
            Box::new(RecordingSink {
                state: Arc::clone(&sink_state),
            }),
        ))
        .expect("verified download");
        let sink = sink_state.lock().expect("sink state");
        assert_eq!(sink.bytes, payload);
        assert!(sink.committed);
        assert!(!sink.aborted);
        assert_eq!(result.status, CloudStatus::Verified);
        assert_eq!(result.bytes_transferred, payload.len() as u64);
        assert_eq!(result.provider_checksum.as_ref().unwrap().matched, true);
        assert_eq!(transport.download_calls.load(Ordering::Relaxed), 1);
        assert_eq!(result.provenance.request_ids, vec!["fake-request-1"]);
    }

    #[test]
    fn download_integration_denies_network_before_transport_access() {
        let transport = Arc::new(FakeTransport::new(Vec::new(), b"blocked"));
        let connector = test_connector(
            Arc::clone(&transport),
            CloudPolicy {
                read_only: true,
                allow_network: false,
                allow_cloud: true,
                max_bytes: 1024,
            },
        );
        let sink_state = Arc::new(Mutex::new(RecordingSinkState::default()));
        let error = block_on(connector.download_object(
            test_request(1024),
            Box::new(RecordingSink {
                state: Arc::clone(&sink_state),
            }),
        ))
        .unwrap_err();
        assert_eq!(error.code, CloudErrorCode::PolicyNetworkDenied);
        assert_eq!(transport.download_calls.load(Ordering::Relaxed), 0);
        let sink = sink_state.lock().expect("sink state");
        assert!(sink.bytes.is_empty());
        assert!(!sink.committed);
        assert!(!sink.aborted);
    }

    #[test]
    fn download_integration_aborts_on_provider_checksum_mismatch() {
        let transport = Arc::new(
            FakeTransport::new(
                vec![test_file(), test_file(), test_file()],
                b"checksum fixture",
            )
            .with_checksum(&"0".repeat(32)),
        );
        let connector = test_connector(Arc::clone(&transport), permitted_policy(1024));
        let sink_state = Arc::new(Mutex::new(RecordingSinkState::default()));
        let error = block_on(connector.download_object(
            test_request(1024),
            Box::new(RecordingSink {
                state: Arc::clone(&sink_state),
            }),
        ))
        .unwrap_err();
        assert_eq!(error.code, CloudErrorCode::ChecksumMismatch);
        let sink = sink_state.lock().expect("sink state");
        assert!(!sink.committed);
        assert!(sink.aborted);
    }

    #[test]
    fn download_integration_aborts_when_unpinned_object_changes() {
        let mut changed = test_file();
        changed.modified_time = Some("2026-01-04T00:00:00Z".to_string());
        let transport = Arc::new(FakeTransport::new(
            vec![test_file(), test_file(), changed],
            b"version fixture",
        ));
        let connector = test_connector(Arc::clone(&transport), permitted_policy(1024));
        let sink_state = Arc::new(Mutex::new(RecordingSinkState::default()));
        let error = block_on(connector.download_object(
            test_request(1024),
            Box::new(RecordingSink {
                state: Arc::clone(&sink_state),
            }),
        ))
        .unwrap_err();
        assert_eq!(error.code, CloudErrorCode::VersionChanged);
        let sink = sink_state.lock().expect("sink state");
        assert!(!sink.committed);
        assert!(sink.aborted);
    }

    #[test]
    fn download_integration_aborts_when_transfer_quota_is_exceeded() {
        let transport = Arc::new(FakeTransport::new(
            vec![test_file(), test_file(), test_file()],
            b"quota fixture",
        ));
        let connector = test_connector(Arc::clone(&transport), permitted_policy(1024));
        let sink_state = Arc::new(Mutex::new(RecordingSinkState::default()));
        let error = block_on(connector.download_object(
            test_request(3),
            Box::new(RecordingSink {
                state: Arc::clone(&sink_state),
            }),
        ))
        .unwrap_err();
        assert_eq!(error.code, CloudErrorCode::QuotaExceeded);
        let sink = sink_state.lock().expect("sink state");
        assert!(!sink.committed);
        assert!(sink.aborted);
    }

    #[test]
    fn typed_drive_query_is_bounded_and_escaped() {
        let query = CloudQuery {
            name: Some("O'Reilly".to_string()),
            parent_id: Some("folder\\id".to_string()),
            ..CloudQuery::default()
        };
        let built = build_drive_query(&query).expect("query");
        assert!(built.contains("O\\'Reilly"));
        assert!(built.contains("folder\\\\id"));
        assert!(build_drive_query(&CloudQuery::default()).is_err());
    }

    #[test]
    fn export_allowlist_supports_document_conversion_formats() {
        assert!(validate_export(&ExportFormat {
            mime_type: "application/pdf".into(),
            extension: ".pdf".into()
        })
        .is_ok());
        for (mime_type, extension) in GOOGLE_EXPORT_FORMATS {
            assert!(validate_export(&ExportFormat {
                mime_type: (*mime_type).into(),
                extension: (*extension).into(),
            })
            .is_ok());
        }
        assert!(validate_export(&ExportFormat {
            mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                .into(),
            extension: ".pdf".into(),
        })
        .is_err());
        assert_eq!(
            validate_export(&ExportFormat {
                mime_type: "application/x-custom".into(),
                extension: ".bin".into()
            })
            .unwrap_err()
            .code,
            CloudErrorCode::ExportUnsupported
        );
    }

    #[test]
    fn checkpoint_must_match_object_version_and_destination() {
        let request = DownloadRequest {
            object_id: "file".into(),
            version_id: Some("rev".into()),
            destination: "/out".into(),
            checkpoint: Some(DownloadCheckpoint {
                object_id: "other".into(),
                version_id: Some("rev".into()),
                committed_bytes: 4,
                local_sha256: "a".repeat(64),
                destination: "/out".into(),
            }),
            max_bytes: 10,
            export: None,
        };
        assert_eq!(
            validate_checkpoint(&request).unwrap_err().code,
            CloudErrorCode::CheckpointInvalid
        );
    }
}
