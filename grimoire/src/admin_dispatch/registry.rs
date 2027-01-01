//! registry of admin commands carried over the `freqhole-admin/1` ALPN.
//!
//! consumed by:
//! - the typescript codegen tool, which emits `admin_commands.ts` with
//!   per-command zod schemas wired to the same names the rust dispatcher
//!   matches against
//! - any future runtime that needs to enumerate the surface (docs,
//!   debug introspection)
//!
//! every entry references rust type names registered with the zod schema
//! generator. unknown type names will fail codegen with a clear message,
//! mirroring how `RouteInfo` validation already works.
//!
//! remaining library/config/server commands are untyped passthrough until
//! their contracts are registered here.

use std::sync::OnceLock;

pub use haruspex::api::{AdminAuth, AdminCommandInfo};

/// freqhole-owned commands registered for codegen.
const GRIMOIRE_ADMIN_COMMANDS: &[AdminCommandInfo] = &[
    AdminCommandInfo {
        name: "jobs_close_idle_sessions",
        request_type: "serde_json::Value",
        response_type: "serde_json::Value",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "jobs_close_idle_session",
        request_type: "serde_json::Value",
        response_type: "serde_json::Value",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "jobs_dashboard",
        request_type: "serde_json::Value",
        response_type: "serde_json::Value",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "jobs_retry",
        request_type: "serde_json::Value",
        response_type: "serde_json::Value",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "maintenance_audit_blob_references",
        request_type: "serde_json::Value",
        response_type: "serde_json::Value",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "maintenance_blob_reference_status",
        request_type: "serde_json::Value",
        response_type: "serde_json::Value",
        auth: AdminAuth::Admin,
    },
    // -- removable library sources --
    AdminCommandInfo {
        name: "library_list_removable_volumes",
        request_type: "EmptyRequest",
        response_type: "Vec<RemovableVolume>",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "library_list_sources",
        request_type: "EmptyRequest",
        response_type: "Vec<LibrarySource>",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "library_source_availability",
        request_type: "EmptyRequest",
        response_type: "Vec<SourceAvailability>",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "library_browse_volume",
        request_type: "SourceSelection",
        response_type: "Vec<SourceFolder>",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "library_register_source",
        request_type: "LibraryRegisterSourceRequest",
        response_type: "LibrarySource",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "library_source_summaries",
        request_type: "EmptyRequest",
        response_type: "Vec<LibrarySourceSummary>",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "library_active_scans",
        request_type: "EmptyRequest",
        response_type: "Vec<ActiveLibraryScan>",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "library_rendition_settings",
        request_type: "EmptyRequest",
        response_type: "LibraryRenditionSettings",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "library_remove_source",
        request_type: "LibrarySourceByIdRequest",
        response_type: "bool",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "library_scan_source",
        request_type: "LibrarySourceByIdRequest",
        response_type: "LibraryScanResponse",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "library_scan_status",
        request_type: "LibraryScanStatusRequest",
        response_type: "SessionJobCounts",
        auth: AdminAuth::Admin,
    },
    // -- maintenance --
    AdminCommandInfo {
        name: "maintenance_retranscode_video_renditions",
        request_type: "RetranscodeVideoRenditionsRequest",
        response_type: "RetranscodeVideoRenditionsSummary",
        auth: AdminAuth::Admin,
    },
    // -- radio --
    AdminCommandInfo {
        name: "radio_stations_list",
        request_type: "EmptyRequest",
        response_type: "Vec<RadioStation>",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_stations_get",
        request_type: "RadioStationsByIdRequest",
        response_type: "RadioStation",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_stations_create",
        request_type: "CreateStationRequest",
        response_type: "RadioStation",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_stations_update",
        request_type: "UpdateStationRequest",
        response_type: "RadioStation",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_stations_delete",
        request_type: "RadioStationsByIdRequest",
        response_type: "EmptyResponse",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_filters_list",
        request_type: "RadioStationByStationIdRequest",
        response_type: "Vec<StationFilter>",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_filters_add",
        request_type: "RadioFiltersAddRequest",
        response_type: "StationFilter",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_filters_remove",
        request_type: "RadioFiltersRemoveRequest",
        response_type: "EmptyResponse",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_seed_suggest",
        request_type: "RadioSeedSuggestRequest",
        response_type: "Vec<RadioSeedSuggestion>",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_config_get",
        request_type: "EmptyRequest",
        response_type: "RadioConfigPayload",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_config_set",
        request_type: "RadioConfigPayload",
        response_type: "RadioConfigPayload",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_supervisor_status",
        request_type: "EmptyRequest",
        response_type: "RadioSupervisorStatusResponse",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_supervisor_start",
        request_type: "RadioSupervisorStationRequest",
        response_type: "RadioSupervisorStatusResponse",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_supervisor_stop",
        request_type: "RadioSupervisorStationRequest",
        response_type: "RadioSupervisorStatusResponse",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_supervisor_restart",
        request_type: "RadioSupervisorStationRequest",
        response_type: "RadioSupervisorStatusResponse",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_supervisor_skip_track",
        request_type: "RadioSupervisorStationRequest",
        response_type: "RadioSupervisorStatusResponse",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_bumpers_list",
        request_type: "RadioBumpersListRequest",
        response_type: "Vec<RadioBumper>",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_bumpers_add",
        request_type: "RadioBumpersAddRequest",
        response_type: "RadioBumper",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_bumpers_remove",
        request_type: "RadioBumpersRemoveRequest",
        response_type: "EmptyResponse",
        auth: AdminAuth::Admin,
    },
    AdminCommandInfo {
        name: "radio_bumpers_set_frequency",
        request_type: "RadioBumpersSetFrequencyRequest",
        response_type: "EmptyResponse",
        auth: AdminAuth::Admin,
    },
];

/// accessor mirroring `offal::all_routes()` for use by codegen.
pub fn all_commands() -> &'static [AdminCommandInfo] {
    static ALL_COMMANDS: OnceLock<Vec<AdminCommandInfo>> = OnceLock::new();
    ALL_COMMANDS.get_or_init(|| {
        let haruspex_commands = haruspex::api::admin_commands();
        let mut commands =
            Vec::with_capacity(GRIMOIRE_ADMIN_COMMANDS.len() + haruspex_commands.len());
        commands.extend_from_slice(GRIMOIRE_ADMIN_COMMANDS);
        commands.extend_from_slice(haruspex_commands);
        commands
    })
}
