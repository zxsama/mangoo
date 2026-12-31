pub const INITIAL_MIGRATION: &str = include_str!("../../migrations/0001_initial.sql");
pub const TASK_PROGRESS_MIGRATION: &str = include_str!("../../migrations/0002_task_progress.sql");
pub const BROWSING_INDEXES_MIGRATION: &str =
    include_str!("../../migrations/0003_browsing_indexes.sql");
pub const THUMBNAIL_STATE_MIGRATION: &str =
    include_str!("../../migrations/0004_thumbnail_state.sql");
pub const THUMBNAIL_SOURCE_FINGERPRINT_MIGRATION: &str =
    include_str!("../../migrations/0005_thumbnail_source_fingerprint.sql");
pub const THUMBNAIL_TASK_ATTEMPT_FINGERPRINT_MIGRATION: &str =
    include_str!("../../migrations/0006_thumbnail_task_attempt_fingerprint.sql");
pub const TASK_STATUS_CONTRACT_MIGRATION: &str =
    include_str!("../../migrations/0007_task_status_contract.sql");
#[allow(dead_code)]
pub const TASK_ATTEMPT_GENERATION_MIGRATION: &str =
    include_str!("../../migrations/0008_task_attempt_generation.sql");
pub const SCAN_RECONCILIATION_MIGRATION: &str =
    include_str!("../../migrations/0009_scan_reconciliation.sql");
pub const MEDIA_FTS_CONTENTLESS_DELETE_MIGRATION: &str =
    include_str!("../../migrations/0010_media_fts_contentless_delete.sql");
#[allow(dead_code)]
pub const PLUGINS_EXTENDED_MIGRATION: &str =
    include_str!("../../migrations/0011_plugins_extended.sql");
pub const PREVIEW_PIPELINE_REFACTOR_MIGRATION: &str =
    include_str!("../../migrations/0012_preview_pipeline_refactor.sql");
pub const PREVIEW_SERVED_BY_MIGRATION: &str =
    include_str!("../../migrations/0013_preview_served_by.sql");
pub const ROOT_STATUS_BROWSING_INDEXES_MIGRATION: &str =
    include_str!("../../migrations/0015_root_status_browsing_indexes.sql");
pub const FOLDER_STATUS_BROWSING_INDEXES_MIGRATION: &str =
    include_str!("../../migrations/0016_folder_status_browsing_indexes.sql");
pub const THUMBNAIL_TASK_INDEXES_MIGRATION: &str =
    include_str!("../../migrations/0017_thumbnail_task_indexes.sql");
pub const THUMB_FAILURE_KIND_MIGRATION: &str =
    include_str!("../../migrations/0018_thumb_failure_kind.sql");
pub const ROOT_PENDING_DELETE_MIGRATION: &str =
    include_str!("../../migrations/0019_root_pending_delete.sql");
pub const ROOT_PURGE_TASK_KIND_MIGRATION: &str =
    include_str!("../../migrations/0020_root_purge_task_kind.sql");
pub const NOTIFICATION_OUTBOX_MIGRATION: &str =
    include_str!("../../migrations/0021_notification_outbox.sql");
pub const FILE_OPERATION_JOURNAL_MIGRATION: &str =
    include_str!("../../migrations/0022_file_operation_journal.sql");
pub const FILE_OPERATION_RECOVERY_METADATA_MIGRATION: &str =
    include_str!("../../migrations/0023_file_operation_recovery_metadata.sql");
pub const FILE_OPERATION_OBJECT_BINDING_MIGRATION: &str =
    include_str!("../../migrations/0024_file_operation_object_binding.sql");
pub const PREVIEW_BLOBS_MIGRATION: &str = include_str!("../../migrations/0025_preview_blobs.sql");
pub const PREVIEW_FAILURES_MIGRATION: &str =
    include_str!("../../migrations/0026_preview_failures.sql");
pub const SYNC_PROTOCOL_FOUNDATION_MIGRATION: &str =
    include_str!("../../migrations/0027_sync_protocol_foundation.sql");
pub const REMOVE_CATALOG_PLUGINS_MIGRATION: &str =
    include_str!("../../migrations/0028_remove_catalog_plugins.sql");
pub const MEDIA_OBJECT_STORAGE_MIGRATION: &str =
    include_str!("../../migrations/0029_media_object_storage.sql");
pub const SYNC_ROOT_IDENTITY_MIGRATION: &str =
    include_str!("../../migrations/0030_sync_root_identity.sql");
pub const SYNC_ROOT_GENERATION_FENCE_MIGRATION: &str =
    include_str!("../../migrations/0031_sync_root_generation_fence.sql");
pub const SYNC_ROOT_RECONCILIATION_MIGRATION: &str =
    include_str!("../../migrations/0032_sync_root_reconciliation.sql");
pub const MEDIA_MATERIALIZATION_DESTINATION_MIGRATION: &str =
    include_str!("../../migrations/0033_media_materialization_destination.sql");
pub const ALL_FILE_COLLECTION_MIGRATION: &str =
    include_str!("../../migrations/0034_all_file_collection.sql");
pub const MATERIALIZATION_STAGING_OWNERSHIP_MIGRATION: &str =
    include_str!("../../migrations/0035_materialization_staging_ownership.sql");
pub const ALL_FILE_BROWSING_MIGRATION: &str =
    include_str!("../../migrations/0036_all_file_browsing.sql");
pub const DECODER_PRESENTATIONS_MIGRATION: &str =
    include_str!("../../migrations/0037_decoder_presentations.sql");
pub const FOLDER_APPEARANCE_MIGRATION: &str =
    include_str!("../../migrations/0038_folder_appearance.sql");

pub const DIRECTORY_PREFERENCES_MIGRATION: &str =
    include_str!("../../migrations/0039_directory_preferences.sql");
pub const PLUGIN_RECORDS_MIGRATION: &str = include_str!("../../migrations/0040_plugin_records.sql");
pub const NOTEBOOK_SEARCH_MIGRATION: &str =
    include_str!("../../migrations/0041_notebook_search.sql");
pub const NOTEBOOK_SEARCH_PARTS_MIGRATION: &str =
    include_str!("../../migrations/0042_notebook_search_parts.sql");
pub const FILE_CACHE_REVISION_MIGRATION: &str =
    include_str!("../../migrations/0043_file_cache_revision.sql");
pub const FOLDER_FILE_COUNTS_MIGRATION: &str =
    include_str!("../../migrations/0044_folder_file_counts.sql");
pub const THUMBNAIL_WORKER_QUEUES_MIGRATION: &str =
    include_str!("../../migrations/0045_thumbnail_worker_queues.sql");
pub const THUMBNAIL_METADATA_MIGRATION: &str =
    include_str!("../../migrations/0046_thumbnail_metadata.sql");
pub const FILE_INDEX_CONSOLIDATION_MIGRATION: &str =
    include_str!("../../migrations/0047_file_index_consolidation.sql");
pub const FILE_KIND_BROWSING_MIGRATION: &str =
    include_str!("../../migrations/0048_file_kind_browsing.sql");
pub const FOLDER_KIND_COUNTS_MIGRATION: &str =
    include_str!("../../migrations/0049_folder_kind_counts.sql");
pub const SMALL_IMAGE_INDEX_MIGRATION: &str =
    include_str!("../../migrations/0050_small_image_index.sql");
pub const FORMAT_FILTER_MIGRATION: &str = include_str!("../../migrations/0051_format_filter.sql");
pub const CUSTOM_THUMBNAILS_MIGRATION: &str =
    include_str!("../../migrations/0052_custom_thumbnails.sql");
pub const REMOTE_MEDIA_INDEX_MIGRATION: &str =
    include_str!("../../migrations/0053_remote_media_index.sql");
pub const FILE_SIZE_ORDER_MIGRATION: &str =
    include_str!("../../migrations/0054_file_size_order.sql");
pub const NATURAL_NAME_SORT_MIGRATION: &str =
    include_str!("../../migrations/0055_natural_name_sort.sql");
pub const METADATA_LINKS_INDEXES_AND_SEARCH_MIGRATION: &str =
    include_str!("../../migrations/0056_metadata_links_indexes_and_search.sql");
pub const FOLDER_METADATA_MIGRATION: &str =
    include_str!("../../migrations/0057_folder_metadata.sql");
pub const FOLDER_MANUAL_SORT_MIGRATION: &str =
    include_str!("../../migrations/0058_folder_manual_sort.sql");
pub const RETRY_OVERSIZED_THUMBNAIL_FAILURES_MIGRATION: &str =
    include_str!("../../migrations/0059_retry_oversized_thumbnail_failures.sql");
pub const ROOT_EXCLUDED_DIRECTORIES_MIGRATION: &str =
    include_str!("../../migrations/0060_root_excluded_directories.sql");
pub const SCAN_STATS_AND_NOTIFICATION_INDEXES_MIGRATION: &str =
    include_str!("../../migrations/0061_scan_stats_and_notification_indexes.sql");
pub const LARGE_LIBRARY_SCALE_INDEXES_MIGRATION: &str =
    include_str!("../../migrations/0062_large_library_scale_indexes.sql");
