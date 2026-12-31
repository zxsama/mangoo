import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { parse } from "yaml";

const root = path.resolve(import.meta.dirname, "..", "..", "..");

function read(relativePath) {
  // Keep contract regex checks stable on Windows checkouts with CRLF endings.
  return readFileSync(path.join(root, relativePath), "utf8").replace(/\r\n/g, "\n");
}

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
}

function dereference(value) {
  if (!value?.$ref) return value;
  const parts = value.$ref.replace(/^#\//, "").split("/");
  let current = parsedContract;
  for (const part of parts) {
    current = current?.[part];
  }
  return current;
}

function schemaAllowsNull(schema) {
  const value = dereference(schema);
  return (
    value?.nullable === true ||
    value?.type === "null" ||
    (Array.isArray(value?.type) && value.type.includes("null")) ||
    value?.anyOf?.some(schemaAllowsNull) ||
    value?.oneOf?.some(schemaAllowsNull)
  );
}

function schemaTsType(schema) {
  if (schema?.$ref) return schema.$ref.split("/").at(-1);
  const value = dereference(schema);
  if (!value) return "unknown";
  if (value.allOf?.length === 1) return schemaTsType(value.allOf[0]);
  if (value.anyOf || value.oneOf) {
    const variants = [...(value.anyOf ?? []), ...(value.oneOf ?? [])]
      .filter((variant) => dereference(variant)?.type !== "null")
      .map(schemaTsType);
    return [...new Set(variants)].join(" | ") || "null";
  }
  if (value.$ref) return value.$ref.split("/").at(-1);
  if (Object.hasOwn(value, "const")) return JSON.stringify(value.const);
  if (value.type === "array") return `${schemaTsType(value.items)}[]`;
  if (value.enum) return value.enum.map((item) => JSON.stringify(item)).join(" | ");
  if (value.type === "integer" || value.type === "number") return "number";
  if (value.type === "string") return "string";
  if (value.type === "boolean") return "boolean";
  return "unknown";
}

function expectedPropertyLine(name, schema, required) {
  const optional = required ? "" : "?";
  const nullable = schemaAllowsNull(schema) ? " | null" : "";
  return `${name}${optional}: ${schemaTsType(schema)}${nullable};`;
}

function interfaceBody(name, seen = new Set()) {
  if (seen.has(name)) return "";
  seen.add(name);
  const declaration = new RegExp(
    `export\\s+interface\\s+${name}(?:<[^>]+>)?(?:\\s+extends\\s+([^\\{]+))?\\s*{`
  ).exec(generated);
  if (!declaration) return "";

  const bodyStart = declaration.index + declaration[0].length;
  let depth = 1;
  for (let index = bodyStart; index < generated.length; index += 1) {
    if (generated[index] === "{") depth += 1;
    if (generated[index] === "}") depth -= 1;
    if (depth === 0) {
      const ownBody = generated.slice(bodyStart, index);
      const inheritedBodies = (declaration[1] ?? "")
        .split(",")
        .map((parent) => parent.trim().replace(/<.*>$/, ""))
        .filter(Boolean)
        .map((parent) => interfaceBody(parent, seen))
        .join("\n");
      return `${ownBody}\n${inheritedBodies}`;
    }
  }
  return "";
}

function requireLine(body, line, context) {
  if (!body.includes(line)) {
    fail(`${context} must include '${line}'`);
  }
}

function requireNotLine(body, line, context) {
  if (body.includes(line)) {
    fail(`${context} must not include '${line}'`);
  }
}

function schema(name) {
  const value = schemas[name];
  if (!value) {
    fail(`OpenAPI contract missing schema ${name}`);
  }
  return value;
}

function assertInterfaceMatchesSchema(name) {
  const openApiSchema = schema(name);
  const body = interfaceBody(name);
  if (!body) {
    fail(`generated-contract.ts missing interface ${name}`);
    return;
  }

  const required = new Set(openApiSchema.required ?? []);
  for (const [propertyName, propertySchema] of Object.entries(openApiSchema.properties ?? {})) {
    const expected = expectedPropertyLine(propertyName, propertySchema, required.has(propertyName));
    requireLine(body, expected, `generated-contract.ts ${name}`);

    if (!required.has(propertyName)) {
      requireNotLine(
        body,
        expectedPropertyLine(propertyName, propertySchema, true),
        `generated-contract.ts ${name}`
      );
    }
  }
}

function generatedTypeBody(name) {
  const match = generated.match(new RegExp(`export\\s+type\\s+${name}\\s*=([\\s\\S]*?);`));
  return match?.[1]?.replace(/\s+/g, " ").replace(/^\s*\|\s*/, "").trim() ?? "";
}

function assertEnumMatchesGeneratedType(name) {
  const expected = (schema(name).enum ?? []).map((item) => JSON.stringify(item)).join(" | ");
  const actual = generatedTypeBody(name);
  if (actual !== expected) {
    fail(`generated-contract.ts ${name} must equal OpenAPI enum ${expected}`);
  }
}

function parameterName(parameter) {
  if (parameter?.$ref) {
    const componentName = parameter.$ref.split("/").at(-1);
    return componentName === "contextRevision" ? componentName : dereference(parameter)?.name;
  }
  return parameter?.name;
}

function operation(operationId) {
  for (const [route, pathItem] of Object.entries(contract.paths ?? {})) {
    for (const [method, candidate] of Object.entries(pathItem ?? {})) {
      if (candidate?.operationId === operationId) {
        return { route, method, operation: candidate };
      }
    }
  }
  fail(`OpenAPI contract missing operation ${operationId}`);
  return null;
}

function assertOperationParameters(operationId, names) {
  const found = operation(operationId);
  if (!found) return;
  const actual = (found.operation.parameters ?? []).map(parameterName);
  for (const name of names) {
    if (!actual.includes(name)) {
      fail(`OpenAPI operation ${operationId} missing parameter ${name}`);
    }
  }
}

function assertExactOperationParameters(operationId, names) {
  const found = operation(operationId);
  if (!found) return;
  const actual = (found.operation.parameters ?? []).map(parameterName);
  if (actual.length !== names.length || names.some((name) => !actual.includes(name))) {
    fail(`OpenAPI operation ${operationId} parameters must be exactly ${names.join(", ")}`);
  }
}

function assertOperationRoute(operationId, method, route) {
  const found = operation(operationId);
  if (!found) return;
  if (found.method !== method || found.route !== route) {
    fail(`OpenAPI operation ${operationId} must be ${method.toUpperCase()} ${route}`);
  }
}

function assertOperationRequestSchema(operationId, schemaName) {
  const found = operation(operationId);
  if (!found) return;
  const requestSchema = found.operation.requestBody?.content?.["application/json"]?.schema;
  if (requestSchema?.$ref !== `#/components/schemas/${schemaName}`) {
    fail(`OpenAPI operation ${operationId} request body must use ${schemaName}`);
  }
}

function operationParameter(operationId, name) {
  const found = operation(operationId);
  return (found?.operation.parameters ?? [])
    .map(dereference)
    .find((parameter) => parameter?.name === name);
}

function assertIntegerParameterBounds(operationId, name, minimum, maximum) {
  const parameter = operationParameter(operationId, name);
  if (!parameter) {
    fail(`OpenAPI operation ${operationId} missing parameter ${name}`);
    return;
  }
  const parameterSchema = dereference(parameter.schema);
  if (parameterSchema?.type !== "integer") {
    fail(`OpenAPI parameter ${name} for ${operationId} must be an integer`);
  }
  if (parameterSchema?.minimum !== minimum) {
    fail(`OpenAPI parameter ${name} for ${operationId} must have minimum ${minimum}`);
  }
  if (parameterSchema?.maximum !== maximum) {
    fail(`OpenAPI parameter ${name} for ${operationId} must have maximum ${maximum}`);
  }
}

function assertIntegerSchemaPropertyBounds(schemaName, propertyName, minimum, maximum) {
  const propertySchema = dereference(schema(schemaName)?.properties?.[propertyName]);
  if (propertySchema?.type !== "integer") {
    fail(`OpenAPI ${schemaName}.${propertyName} must be an integer`);
  }
  if (propertySchema?.minimum !== minimum) {
    fail(`OpenAPI ${schemaName}.${propertyName} must have minimum ${minimum}`);
  }
  if (propertySchema?.maximum !== maximum) {
    fail(`OpenAPI ${schemaName}.${propertyName} must have maximum ${maximum}`);
  }
}

function assertParamLine(interfaceName, parameterName, line) {
  const parameter = operationParameter(
    interfaceName === "ListMediaParams" ? "listMedia" : "listFolderChildren",
    parameterName
  );
  if (!parameter) {
    fail(`OpenAPI parameter ${parameterName} missing for ${interfaceName}`);
    return;
  }
  requireLine(interfaceBody(interfaceName), line, `generated-contract.ts ${interfaceName}`);
}

const parsedContract = parse(read("contracts/core-api/openapi.yaml"));
const contract = parsedContract;
const generated = read("packages/core-client/src/generated-contract.ts");
const client = read("packages/core-client/src/client.ts");

const schemas = contract.components?.schemas ?? {};

if (schemas.ListNotificationOutboxParams) {
  fail("OpenAPI must define notification outbox query parameters on the endpoint, not a duplicate component schema");
}

for (const name of [
  "AcceptedRootResponse",
  "ScanTaskRequest",
  "InteractiveFolderScanTaskRequest",
  "ThumbnailPriorityScopeSyncRequest",
  "ThumbnailPriority",
  "ScanSummary",
  "RootRecord",
  "RootListResponse",
  "FolderRecord",
  "FolderMetadataRecord",
  "FolderDetailsResponse",
  "FolderTagsResponse",
  "FolderListResponse",
  "VideoDetailsSummary",
  "AudioDetailsSummary",
  "MediaDetailsResponse",
  "MediaRecord",
  "MediaPositionResponse",
  "MediaListResponse",
  "ThumbnailFailureRecord",
  "ThumbnailFailureListResponse",
  "ThumbnailCacheSnapshotResponse",
  "ThumbnailAsset",
  "ThumbnailStateBatchResponse",
  "ThumbnailResponse",
  "TaskKind",
  "TaskStatus",
  "TaskRecord",
  "TaskListResponse",
  "NotificationOrigin",
  "NotificationPresentation",
  "NotificationOperationStatus",
  "NotificationOperationSnapshot",
  "NotificationOutboxEvent",
  "NotificationOutboxResponse",
  "NotificationOutboxAckRequest",
  "NotificationOutboxAckResponse",
  "TagRecord",
  "TagListResponse",
  "CreateTagRequest",
  "DeleteTagResponse",
  "MediaLinkRecord",
  "UserMetadataRecord",
  "UserMetadataUpdate",
  "FileTagsResponse",
  "AddFileTagRequest",
  "SetFileTagsRequest",
  "FileOperationRecord",
  "FileOperationsResponse",
  "FileOperationListResponse",
  "RenameRequest",
  "MoveRequest",
  "DeleteRequest",
  "HostPluginProjection",
  "HostPluginViewDocument",
  "PluginUiView",
  "PluginUiContribution",
  "HostPluginListResponse",
  "PluginDiscoveryError",
  "PluginDiscoveryResponse",
  "PluginCommandResponse",
  "PluginGrantRequest",
  "PluginVersionRequest",
  "PluginAuthBeginResponse",
  "PluginAuthCompleteRequest",
  "PluginAuthCancelRequest",
  "PluginConfiguration",
  "PluginConfigurationField",
  "PluginContributions",
  "PluginAuthenticationContribution",
  "PluginPresentationContribution",
  "PluginExternalLink",
  "PluginExternalLinkRequest",
  "PluginConfigurationPlanRequest",
  "PluginConfigurationPlan",
  "PluginConfigurationCommitRequest",
  "PluginHealthResponse",
  "PluginDiagnosticsResponse",
  "SyncProviderStatus",
  "LibrarySyncStatus",
  "SyncStatusSnapshot",
  "SyncOperation",
  "SyncCommandRequest",
  "SyncPreflightRequest",
  "SyncPreflightResponse",
  "SyncEnableRequest",
  "SyncUnbindPlan",
  "SyncUnbindCommitRequest",
  "SyncReconnectPreflightRequest",
  "SyncReconnectPlan",
  "SyncReconnectCommitRequest",
  "RemoteLibrarySummary",
  "RemoteLibraryRoot",
  "RemoteLibraryRootListResponse",
  "SyncRestoreStartItem",
  "SyncRestorePreflightRequest",
  "SyncRestorePreflight",
  "SyncRestoreStartRequest",
  "SyncRestorePlan",
  "SyncRestoreListResponse",
  "SyncConflictRecord",
  "SyncConflictListResponse",
  "SyncConflictResolutionRequest",
  "SyncFolderInventoryState",
  "LocalRootBindingState",
  "SyncFolderAllowedAction",
  "RootPathPreflightMode",
  "RootPathPreflightReason",
  "RootOperationKind",
  "RootOperationState",
  "RootOperationPhase",
  "RootRelocationMode",
  "SyncRootLifecycle",
  "RootComparisonStatus",
  "RootComparisonClassification",
  "RootComparisonResolution",
  "SyncFolderDescriptor",
  "LocalRootBinding",
  "SyncFolderRecord",
  "RootRebindEvidence",
  "SyncFolderListResponse",
  "SyncFolderSettings",
  "UpdateSyncFolderSettingsRequest",
  "RootMutationRequest",
  "RootPathPreflightRequest",
  "RootPathPreflightResult",
  "RootEnrollmentCommitRequest",
  "RootSelectionItem",
  "RootSelectionPreflightRequest",
  "RootSelectionPreflightResult",
  "RootSelectionCommitRequest",
  "RootRebindPreflightRequest",
  "RootRebindPlan",
  "RootRebindCommitRequest",
  "RootComparisonPlan",
  "RootComparisonItem",
  "RootComparisonItemListResponse",
  "RootComparisonItemResolutionRequest",
  "RootReenableCommitRequest",
  "RootLogicalRenameRequest",
  "RootLogicalRenamePlan",
  "RootRelocationPreflightRequest",
  "RootRelocationCommitRequest",
  "RootOperation",
  "RootOperationListResponse",
  "RootOperationPageResponse",
  "RootLocationConflict",
  "RootConflictListResponse",
  "RootLocationConflictResolutionRequest",
  "SyncFolderErrorResponse"
]) {
  schema(name);
}

for (const workspaceType of ["WorkspaceLeaseOpen", "WorkspaceLeaseFence", "WorkspaceLease", "WorkspaceWindowOutcome", "WorkspaceLeaseRelease", "WorkspaceReleaseReceipt", "WorkspaceReleaseStatus"]) {
  assertInterfaceMatchesSchema(workspaceType);
}
assertInterfaceMatchesSchema("BrowseStatus");
assertInterfaceMatchesSchema("ScanSummary");
assertInterfaceMatchesSchema("LibrarySummary");
assertInterfaceMatchesSchema("LibraryListResponse");
assertInterfaceMatchesSchema("ActiveLibraryResponse");
assertInterfaceMatchesSchema("LibraryContentRootInput");
assertEnumMatchesGeneratedType("LibraryPreflightReason");
assertEnumMatchesGeneratedType("LibraryPreflightPathRole");
assertInterfaceMatchesSchema("LibraryPreflightRequest");
assertInterfaceMatchesSchema("LibraryPreflightResponse");
assertInterfaceMatchesSchema("CreateLibraryRequest");
assertInterfaceMatchesSchema("UpdateLibraryRequest");
assertInterfaceMatchesSchema("CreateLibraryResponse");
assertInterfaceMatchesSchema("OpenLibraryRequest");
assertInterfaceMatchesSchema("OpenLibraryResponse");
for (const name of ["LibraryPreflightRequest", "CreateLibraryRequest"]) {
  const roots = schema(name).properties.contentRoots;
  const kindBranch = schema(name).allOf?.find((branch) => branch.if?.required?.includes("kind") && branch.if.properties?.kind?.const === "notes");
  if (kindBranch?.else?.properties?.contentRoots?.minItems !== 1 || kindBranch?.then?.properties?.contentRoots?.maxItems !== 0
      || roots?.minItems || roots?.items?.$ref !== "#/components/schemas/LibraryContentRootInput") {
    fail(`${name} requires ordered roots for media libraries and an empty root list for notebooks`);
  }
}
for (const name of ["LibrarySummary", "LibraryPreflightRequest", "CreateLibraryRequest", "OpenLibraryRequest", "SyncRestoreLegacyItem", "SyncRestorePlan"]) {
  if (Object.hasOwn(schema(name).properties, "managedRoot")) fail(`${name} must use explicit storage/content path roles`);
  requireNotLine(interfaceBody(name), "managedRoot:", `generated-contract.ts ${name}`);
}
const normalizedRoots = schema("LibraryPreflightResponse").properties.normalizedContentRoots;
const successRoots = normalizedRoots.anyOf?.find((variant) => variant.type === "array");
if (!schemaAllowsNull(normalizedRoots) || (successRoots?.minItems ?? 0) !== 0 || successRoots?.items?.$ref !== "#/components/schemas/LibraryContentRootInput") {
  fail("LibraryPreflightResponse must allow null failure roots and successful LibraryContentRootInput roots including empty notebooks");
}
if (schema("LibraryContentRootInput").properties.path.minLength !== 1) {
  fail("LibraryContentRootInput must reject empty placeholder paths");
}
const preflightResultBranch = schema("LibraryPreflightResponse").allOf?.find((branch) => branch.if?.properties?.ok?.const === true);
for (const [property, successType] of [["normalizedDatabasePath", "string"], ["normalizedContentRoots", "array"], ["preflightToken", "string"]]) {
  if (preflightResultBranch?.then?.properties?.[property]?.type !== successType || preflightResultBranch?.else?.properties?.[property]?.type !== "null") {
    fail(`LibraryPreflightResponse ${property} must be populated only on success and null on failure`);
  }
}
assertOperationRoute("preflightLibrary", "post", "/libraries/preflight");
assertOperationRequestSchema("preflightLibrary", "LibraryPreflightRequest");
assertOperationRoute("createLibrary", "post", "/libraries");
assertOperationRequestSchema("createLibrary", "CreateLibraryRequest");
assertOperationRoute("openLibrary", "post", "/libraries/open");
assertOperationRequestSchema("openLibrary", "OpenLibraryRequest");
assertExactOperationParameters("openLibrary", ["contextRevision"]);
assertOperationRoute("forgetLibrary", "delete", "/libraries/{libraryUuid}/registration");
assertExactOperationParameters("forgetLibrary", ["libraryUuid", "contextRevision"]);
assertInterfaceMatchesSchema("LibraryErrorResponse");
assertInterfaceMatchesSchema("AcceptedRootResponse");
assertInterfaceMatchesSchema("ScanTaskRequest");
assertInterfaceMatchesSchema("InteractiveFolderScanTaskRequest");
assertInterfaceMatchesSchema("ThumbnailPriorityScopeSyncRequest");
assertInterfaceMatchesSchema("RootRecord");
assertInterfaceMatchesSchema("FolderRecord");
assertInterfaceMatchesSchema("FolderMetadataRecord");
assertInterfaceMatchesSchema("FolderDetailsResponse");
assertInterfaceMatchesSchema("VideoDetailsSummary");
assertInterfaceMatchesSchema("AudioDetailsSummary");
assertInterfaceMatchesSchema("MediaDetailsResponse");
assertInterfaceMatchesSchema("FolderTagsResponse");
assertOperationRoute("getFolderDetails", "get", "/folders/{folderId}/details");
assertExactOperationParameters("getFolderDetails", ["folderId"]);
assertOperationRoute("getMediaDetails", "get", "/media/{fileId}/details");
assertExactOperationParameters("getMediaDetails", ["fileId"]);
assertOperationRoute("getFolderMetadata", "get", "/folders/{folderId}/metadata");
assertExactOperationParameters("getFolderMetadata", ["folderId"]);
assertOperationRoute("updateFolderMetadata", "put", "/folders/{folderId}/metadata");
assertOperationRequestSchema("updateFolderMetadata", "UserMetadataUpdate");
assertExactOperationParameters("updateFolderMetadata", ["folderId", "contextRevision"]);
assertOperationRoute("setFolderTags", "put", "/folders/{folderId}/tags");
assertOperationRequestSchema("setFolderTags", "SetFileTagsRequest");
assertExactOperationParameters("setFolderTags", ["folderId", "contextRevision"]);
for (const name of ["DirectorySortRule", "DirectorySortSource", "DirectorySortState", "DirectorySortMutationResult", "ReorderFolderChildrenRequest"]) {
  assertInterfaceMatchesSchema(name);
}
assertEnumMatchesGeneratedType("DirectorySortOrder");
assertEnumMatchesGeneratedType("FolderReorderPlacement");
assertOperationRoute("reorderFolderChildren", "post", "/folders/{folderId}/children/reorder");
assertOperationRequestSchema("reorderFolderChildren", "ReorderFolderChildrenRequest");
assertExactOperationParameters("reorderFolderChildren", ["folderId", "contextRevision"]);
for (const kind of ["Root", "Folder"]) {
  const id = `${kind.toLowerCase()}Id`;
  const route = `/${kind.toLowerCase()}s/{${id}}/sort`;
  for (const [prefix, method] of [["get", "get"], ["update", "patch"], ["reset", "delete"]]) {
    assertOperationRoute(`${prefix}${kind}Sort`, method, route);
    assertExactOperationParameters(`${prefix}${kind}Sort`, method === "get" ? [id] : [id, "contextRevision"]);
  }
  assertOperationRequestSchema(`update${kind}Sort`, "DirectorySortRule");
}
assertOperationRoute("updateRootAppearance", "patch", "/roots/{rootId}/appearance");
assertOperationRequestSchema("updateRootAppearance", "UpdateFolderAppearanceRequest");
assertExactOperationParameters("updateRootAppearance", ["rootId", "contextRevision"]);
assertInterfaceMatchesSchema("MediaRecord");
assertInterfaceMatchesSchema("PlaybackSession");
assertInterfaceMatchesSchema("PlaybackCompatibility");
assertInterfaceMatchesSchema("TextPreviewResponse");
assertInterfaceMatchesSchema("SaveTextPreviewRequest");
assertInterfaceMatchesSchema("SaveTextPreviewResponse");
assertInterfaceMatchesSchema("TransformImageRequest");
assertInterfaceMatchesSchema("CreateWebLinkRequest");
assertInterfaceMatchesSchema("WebLinkCreated");
assertOperationRoute("createWebLink", "post", "/folders/{folderId}/web-links");
assertOperationRequestSchema("createWebLink", "CreateWebLinkRequest");
assertExactOperationParameters("createWebLink", ["folderId", "contextRevision"]);
assertOperationRoute("setCustomThumbnail", "put", "/media/{fileId}/custom-thumbnail");
assertOperationRoute("resetCustomThumbnail", "delete", "/media/{fileId}/custom-thumbnail");
assertOperationRoute("getTextPreview", "get", "/media/{fileId}/text-preview");
assertOperationRoute("saveTextPreview", "put", "/media/{fileId}/text-preview");
assertOperationRequestSchema("saveTextPreview", "SaveTextPreviewRequest");
assertExactOperationParameters("saveTextPreview", ["fileId", "contextRevision"]);
assertOperationRoute("transformImage", "post", "/media/{fileId}/image-transform");
assertOperationRequestSchema("transformImage", "TransformImageRequest");
assertExactOperationParameters("transformImage", ["fileId", "contextRevision"]);
assertOperationRoute("getPlaybackCompatibility", "get", "/playback-sessions/{sessionId}/compatibility");
assertOperationRoute("getPlaybackSegment", "get", "/playback-sessions/{sessionId}/segments/{index}");
assertExactOperationParameters("getPlaybackSegment", ["sessionId", "index", "profile", "format"]);
assertInterfaceMatchesSchema("MediaPositionResponse");
assertInterfaceMatchesSchema("ThumbnailFailureRecord");
assertInterfaceMatchesSchema("ThumbnailAsset");
assertInterfaceMatchesSchema("ThumbnailResponse");
assertInterfaceMatchesSchema("ThumbnailStateBatchResponse");
assertInterfaceMatchesSchema("TaskRecord");
assertInterfaceMatchesSchema("NotificationOperationSnapshot");
assertInterfaceMatchesSchema("NotificationOutboxEvent");
assertInterfaceMatchesSchema("NotificationOutboxResponse");
assertInterfaceMatchesSchema("NotificationOutboxAckRequest");
assertInterfaceMatchesSchema("NotificationOutboxAckResponse");
assertInterfaceMatchesSchema("TagRecord");
assertInterfaceMatchesSchema("CreateTagRequest");
assertInterfaceMatchesSchema("DeleteTagResponse");
assertInterfaceMatchesSchema("MediaLinkRecord");
assertInterfaceMatchesSchema("UserMetadataRecord");
assertInterfaceMatchesSchema("UserMetadataUpdate");
assertInterfaceMatchesSchema("FileTagsResponse");
assertInterfaceMatchesSchema("AddFileTagRequest");
assertInterfaceMatchesSchema("SetFileTagsRequest");
assertInterfaceMatchesSchema("FileOperationRecord");
assertInterfaceMatchesSchema("FileOperationsResponse");
assertInterfaceMatchesSchema("FileOperationListResponse");
assertInterfaceMatchesSchema("RenameRequest");
assertInterfaceMatchesSchema("MoveRequest");
assertInterfaceMatchesSchema("DeleteRequest");
assertInterfaceMatchesSchema("HostPluginProjection");
assertInterfaceMatchesSchema("HostPluginViewDocument");
assertInterfaceMatchesSchema("PluginUiView");
assertInterfaceMatchesSchema("PluginUiContribution");
assertEnumMatchesGeneratedType("PluginUiSlot");
for (const name of ["PluginRecord", "PluginRecordPage", "PluginRecordBatchRequest", "PluginRecordBatchResponse", "PluginRecordChanges"]) {
  assertInterfaceMatchesSchema(name);
}
assertInterfaceMatchesSchema("PluginNotificationRequest");
assertInterfaceMatchesSchema("PluginNotificationReceipt");
assertOperationRoute("publishPluginNotification", "post", "/plugin-data/{pluginId}/notifications");
assertOperationRequestSchema("publishPluginNotification", "PluginNotificationRequest");
assertOperationRoute("listPluginRecords", "get", "/plugin-data/{pluginId}/records");
assertOperationRoute("getPluginRecord", "get", "/plugin-data/{pluginId}/records/{recordId}");
assertOperationRoute("applyPluginRecordBatch", "post", "/plugin-data/{pluginId}/batch");
assertOperationRequestSchema("applyPluginRecordBatch", "PluginRecordBatchRequest");
assertOperationRoute("waitPluginRecordChanges", "get", "/plugin-data/{pluginId}/changes");
assertOperationRoute("listSharedPluginRecords", "get", "/plugin-data/{pluginId}/shared/records");
assertOperationRoute("getSharedPluginRecord", "get", "/plugin-data/{pluginId}/shared/records/{recordId}");
assertOperationRoute("applySharedPluginRecordBatch", "post", "/plugin-data/{pluginId}/shared/batch");
assertOperationRequestSchema("applySharedPluginRecordBatch", "PluginRecordBatchRequest");
for (const name of ["ImageViewerFormats", "ImageViewerFolderEntry", "ImageViewerFolder", "ImageViewerExif", "ImageViewerMetadata"]) {
  assertInterfaceMatchesSchema(name);
}
assertOperationParameters("getImageViewerFolder", ["path", "recursive"]);
for (const name of [
  "MangaTranslatorBackend",
  "MangaTranslatorExternalServerKind",
  "MangaTranslatorModelState",
  "MangaFolderJobState"
]) {
  assertEnumMatchesGeneratedType(name);
}
for (const name of [
  "MangaTranslatorConfig",
  "UpdateMangaTranslatorConfigRequest",
  "MangaTranslatorModelStatus",
  "MangaTranslatorModelListResponse",
  "MangaTextBlock",
  "MangaPageTranslation",
  "MangaPageTranslationLookup",
  "TranslateMangaPageRequest",
  "StartMangaFolderJobRequest",
  "MangaFolderJobStatus",
  "MangaTranslatorCacheClearResponse"
]) {
  assertInterfaceMatchesSchema(name);
}
for (const [operationId, method, route] of [
  ["getMangaTranslatorConfig", "get", "/manga-translator/config"],
  ["updateMangaTranslatorConfig", "put", "/manga-translator/config"],
  ["listMangaTranslatorModels", "get", "/manga-translator/models"],
  ["downloadMangaTranslatorModel", "post", "/manga-translator/models/{modelId}/download"],
  ["deleteMangaTranslatorModel", "delete", "/manga-translator/models/{modelId}"],
  ["getMangaPageTranslation", "get", "/manga-translator/pages/{fileId}"],
  ["translateMangaPage", "post", "/manga-translator/pages/{fileId}/translate"],
  ["startMangaFolderJob", "post", "/manga-translator/folder-jobs"],
  ["getMangaFolderJob", "get", "/manga-translator/folder-jobs/current"],
  ["cancelMangaFolderJob", "delete", "/manga-translator/folder-jobs/current"],
  ["clearMangaTranslatorCache", "delete", "/manga-translator/cache"]
]) {
  assertOperationRoute(operationId, method, route);
}
assertOperationRoute("getPluginViewDocument", "get", "/plugins/{pluginId}/views/{viewId}");
assertInterfaceMatchesSchema("PluginDiscoveryError");
assertInterfaceMatchesSchema("PluginDiscoveryResponse");
assertInterfaceMatchesSchema("PluginCommandResponse");
for (const name of [
  "SyncProviderStatus", "LibrarySyncStatus", "SyncStatusSnapshot", "SyncOperation",
  "SyncCommandRequest", "SyncPreflightRequest", "SyncPreflightResponse", "SyncEnableRequest",
  "SyncUnbindPlan", "SyncUnbindCommitRequest", "SyncReconnectPreflightRequest",
  "SyncReconnectPlan", "SyncReconnectCommitRequest", "RemoteLibrarySummary",
  "RemoteLibraryRoot", "RemoteLibraryRootListResponse",
  "SyncRestoreLegacyItem", "SyncRestoreRootChoice", "SyncRestoreRootAwareItem",
  "SyncRestorePreflightRequest", "SyncRestorePreflight", "SyncRestoreRootResult", "SyncRestoreVolumeResult", "SyncRestoreStartRequest", "SyncRestorePlan",
  "SyncRestoreListResponse", "SyncConflictRecord", "SyncConflictListResponse",
  "SyncConflictResolutionRequest", "SyncFolderDescriptor", "LocalRootBinding",
  "SyncFolderRecord", "SyncFolderListResponse", "SyncFolderSettings",
  "RootRebindEvidence",
  "UpdateSyncFolderSettingsRequest", "RootMutationRequest", "RootPathPreflightRequest",
  "RootPathPreflightResult", "RootEnrollmentCommitRequest", "RootSelectionItem",
  "RootSelectionPreflightRequest", "RootSelectionPreflightResult", "RootSelectionCommitRequest",
  "RootRebindPreflightRequest", "RootRebindPlan", "RootRebindCommitRequest",
  "RootComparisonPlan", "RootComparisonItem", "RootComparisonItemListResponse",
  "RootComparisonItemResolutionRequest", "RootReenableCommitRequest", "RootLogicalRenameRequest",
  "RootLogicalRenamePlan", "RootLogicalRenameCommitRequest", "RootRelocationPreflightRequest", "RootRelocationCommitRequest",
  "RootOperation", "RootOperationListResponse", "RootOperationPageResponse", "RootLocationConflict",
  "RootConflictListResponse", "RootLocationConflictResolutionRequest", "SyncFolderErrorResponse"
]) assertInterfaceMatchesSchema(name);

if (generatedTypeBody("SyncRestoreStartItem") !== "SyncRestoreLegacyItem | SyncRestoreRootAwareItem") {
  fail("generated-contract.ts SyncRestoreStartItem must preserve the strict legacy/root-aware union");
}

for (const name of [
  "SyncFolderInventoryState", "LocalRootBindingState", "SyncFolderAllowedAction",
  "RootPathPreflightMode", "RootPathPreflightReason", "RootOperationKind",
  "RootOperationState", "RootOperationPhase", "RootRelocationMode", "SyncRootLifecycle",
  "RootComparisonStatus", "RootComparisonClassification", "RootComparisonResolution"
]) assertEnumMatchesGeneratedType(name);

for (const [operationId, method, route] of [
  ["listRemoteLibraryRoots", "get", "/sync/remote-libraries/{accountUuid}/{libraryUuid}/roots"],
  ["listSyncFolders", "get", "/libraries/{libraryUuid}/sync-folders"],
  ["getSyncFolder", "get", "/libraries/{libraryUuid}/sync-folders/{rootUuid}"],
  ["listSyncFolderOperations", "get", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/operations"],
  ["getSyncFolderOperation", "get", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/operations/{operationUuid}"],
  ["getSyncFolderSettings", "get", "/libraries/{libraryUuid}/sync-folders/settings"],
  ["updateSyncFolderSettings", "patch", "/libraries/{libraryUuid}/sync-folders/settings"],
  ["preflightSyncFolderEnrollment", "post", "/libraries/{libraryUuid}/sync-folders/enrollment/preflight"],
  ["commitSyncFolderEnrollment", "post", "/libraries/{libraryUuid}/sync-folders/enrollment/commit"],
  ["preflightSyncFolderSelection", "post", "/libraries/{libraryUuid}/sync-folders/selection/preflight"],
  ["commitSyncFolderSelection", "post", "/libraries/{libraryUuid}/sync-folders/selection/commit"],
  ["preflightSyncFolderRebind", "post", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/rebind/preflight"],
  ["commitSyncFolderRebind", "post", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/rebind/commit"],
  ["commandSyncFolder", "post", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/commands/{command}"],
  ["preflightSyncFolderReenable", "post", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/reenable/preflight"],
  ["commitSyncFolderReenable", "post", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/reenable/commit"],
  ["getSyncFolderComparison", "get", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/reenable/comparisons/{planUuid}"],
  ["listSyncFolderComparisonItems", "get", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/reenable/comparisons/{planUuid}/items"],
  ["resolveSyncFolderComparisonItem", "post", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/reenable/comparisons/{planUuid}/items/{itemOrdinal}/resolve"],
  ["preflightSyncFolderRename", "post", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/rename/preflight"],
  ["commitSyncFolderRename", "post", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/rename/commit"],
  ["preflightSyncFolderRelocation", "post", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/relocations/preflight"],
  ["startSyncFolderRelocation", "post", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/relocations"],
  ["getSyncFolderRelocation", "get", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/relocations/{operationUuid}"],
  ["commandSyncFolderRelocation", "post", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/relocations/{operationUuid}/{action}"],
  ["listSyncFolderConflicts", "get", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/conflicts"],
  ["resolveSyncFolderConflict", "post", "/libraries/{libraryUuid}/sync-folders/{rootUuid}/conflicts/{conflictUuid}/resolve"]
]) assertOperationRoute(operationId, method, route);

assertOperationRequestSchema("preflightSyncFolderReenable", "RootOperationFenceRequest");

for (const operationId of [
  "updateSyncFolderSettings", "commitSyncFolderEnrollment", "commitSyncFolderSelection",
  "commitSyncFolderRebind", "commandSyncFolder", "commitSyncFolderReenable",
  "resolveSyncFolderComparisonItem", "commitSyncFolderRename", "startSyncFolderRelocation",
  "commandSyncFolderRelocation", "resolveSyncFolderConflict"
]) assertOperationParameters(operationId, ["contextRevision"]);

const fileOperationSchema = schema("FileOperationRecord");
const operationGroupSchema = fileOperationSchema.properties?.operationGroupId;
if (!operationGroupSchema) {
  fail("OpenAPI FileOperationRecord must expose operationGroupId");
} else {
  if ((fileOperationSchema.required ?? []).includes("operationGroupId")) {
    fail("OpenAPI FileOperationRecord.operationGroupId must remain optional");
  }
  if (!schemaAllowsNull(operationGroupSchema)) {
    fail("OpenAPI FileOperationRecord.operationGroupId must remain nullable");
  }
}

for (const name of ["NotificationOrigin", "NotificationPresentation", "NotificationOperationStatus"]) {
  assertEnumMatchesGeneratedType(name);
}

const notificationSnapshotBody = interfaceBody("NotificationOperationSnapshot");
requireLine(
  notificationSnapshotBody,
  'category: "task" | "file_operation" | "error" | "thumbnail_cache" | "sync";',
  "generated-contract.ts NotificationOperationSnapshot"
);

const pageBody = interfaceBody("Page");
for (const line of ["items: T[];", "nextCursor: string | null;", "totalCount?: number;"]) {
  requireLine(pageBody, line, "generated-contract.ts Page");
}

const listMediaBody = interfaceBody("ListMediaParams");
for (const [name, line] of [
  ["preferInventory", "preferInventory?: boolean;"],
  ["rootId", "rootId?: number;"],
  ["folderId", "folderId?: number;"],
  ["limit", "limit?: number;"],
  ["offset", "offset?: number;"],
  ["cursor", "cursor?: string;"],
  ["sort", `sort?: ${operationParameter("listMedia", "sort")?.schema?.enum.map((item) => JSON.stringify(item)).join(" | ")};`],
  ["kind", `kind?: ${operationParameter("listMedia", "kind")?.schema?.enum.map((item) => JSON.stringify(item)).join(" | ")};`]
]) {
  assertParamLine("ListMediaParams", name, line);
}

const listFolderChildrenBody = interfaceBody("ListFolderChildrenParams");
if (!listFolderChildrenBody) {
  fail("generated-contract.ts missing ListFolderChildrenParams");
}
for (const [name, line] of [
  ["limit", "limit?: number;"],
  ["cursor", "cursor?: string;"],
  ["includeDescendants", "includeDescendants?: boolean;"]
]) {
  assertParamLine("ListFolderChildrenParams", name, line);
}

assertOperationParameters("listFolderChildren", ["folderId", "limit", "cursor", "includeDescendants"]);
assertOperationParameters("listFolderAncestors", ["folderId"]);
assertOperationParameters("getBrowseStatus", ["rootId", "folderId", "includeDescendants"]);
assertOperationParameters("listMedia", ["rootId", "preferInventory", "folderId", "limit", "offset", "cursor", "sort", "kind"]);
assertOperationParameters("getMedia", ["fileId"]);
assertOperationParameters("getMediaPosition", ["fileId", "rootId", "folderId", "includeDescendants", "sort"]);
assertOperationRoute("getMediaPosition", "get", "/media/{fileId}/position");
const mediaSorts = operationParameter("listMedia", "sort")?.schema?.enum;
for (const operation of ["getMediaPosition", "searchMedia"]) {
  if (JSON.stringify(operationParameter(operation, "sort")?.schema?.enum) !== JSON.stringify(mediaSorts)) {
    fail(`${operation} must support the same sort orders as listMedia`);
  }
}
assertOperationRoute("listLibraries", "get", "/libraries");
assertOperationRoute("createLibrary", "post", "/libraries");
assertOperationRoute("getActiveLibrary", "get", "/libraries/active");
assertOperationRoute("preflightLibrary", "post", "/libraries/preflight");
assertOperationRoute("activateLibrary", "post", "/libraries/{libraryUuid}/activate");
assertOperationRoute("removeLocalLibrary", "delete", "/libraries/{libraryUuid}/local-copy");
assertOperationParameters("listThumbnailCacheFailures", ["limit"]);
assertOperationParameters("getThumbnail", ["fileId", "target", "priority"]);
assertOperationRoute("getThumbnailStates", "get", "/thumbnails/states");
assertExactOperationParameters("getThumbnailStates", ["fileIds", "target", "priority", "waitMs"]);
assertIntegerParameterBounds("getThumbnailStates", "waitMs", 0, 200);
assertExactOperationParameters("getThumbnailBlob", ["fileId", "target", "v", "sessionOnly"]);
assertOperationRoute("getThumbnailBlobs", "get", "/thumbnails/blobs");
assertExactOperationParameters("getThumbnailBlobs", ["fileIds", "versions", "target"]);
assertOperationParameters("getPreview", ["fileId", "viewportLongPx"]);
// The declared bounds must stay pinned: the route clamps to the maximum and
// 400s a non-integer, so a contract that drifted from these numbers would be
// promising behaviour the server does not implement.
assertIntegerParameterBounds("getPreview", "viewportLongPx", 1, 16384);
operation("syncThumbnailPriorityScope");
assertOperationParameters("searchMedia", ["rootId", "folderId", "limit", "offset", "cursor", "sort", "kind"]);
assertOperationRoute("listNotificationOutbox", "get", "/notifications/outbox");
assertOperationRoute("ackNotificationOutbox", "post", "/notifications/outbox/ack");
assertExactOperationParameters("listNotificationOutbox", ["afterSequence", "limit", "waitMs"]);
assertIntegerParameterBounds("listNotificationOutbox", "afterSequence", 0, 9007199254740991);
assertIntegerParameterBounds("listNotificationOutbox", "limit", 1, 200);
assertIntegerParameterBounds("listNotificationOutbox", "waitMs", 0, 30000);
assertIntegerSchemaPropertyBounds("NotificationOutboxEvent", "sequence", 0, 9007199254740991);
assertIntegerSchemaPropertyBounds(
  "NotificationOutboxResponse",
  "maxSequence",
  0,
  9007199254740991
);
assertIntegerSchemaPropertyBounds(
  "NotificationOutboxAckRequest",
  "maxSequence",
  0,
  9007199254740991
);

const listNotificationOutboxBody = interfaceBody("ListNotificationOutboxParams");
for (const line of [
  "afterSequence?: number;",
  "limit?: number;",
  "waitMs?: number;"
]) {
  requireLine(listNotificationOutboxBody, line, "generated-contract.ts ListNotificationOutboxParams");
}

for (const method of [
  "listRoots",
  "addRoot",
  "removeRoot",
  "enqueueScan",
  "enqueueInteractiveFolderScan",
  "syncThumbnailPriorityScope",
  "listFolderChildren",
  "listFolderAncestors",
  "getFolderDetails",
  "getFolderMetadata",
  "updateFolderMetadata",
  "setFolderTags",
  "getBrowseStatus",
  "listMedia",
  "getMedia",
  "getMediaDetails",
  "getMediaPosition",
  "transformImage",
  "getThumbnail",
  "getThumbnailStates",
  "getThumbnailBlob",
  "getThumbnailBlobs",
  "listThumbnailCacheFailures",
  "getPreviewBlob",
  "getPreviewResource",
  "getImageViewerFormats",
  "getImageViewerFolder",
  "getImageViewerImage",
  "getImageViewerThumbnail",
  "getImageViewerMetadata",
  "getMangaTranslatorConfig",
  "updateMangaTranslatorConfig",
  "listMangaTranslatorModels",
  "downloadMangaTranslatorModel",
  "deleteMangaTranslatorModel",
  "getMangaPageTranslation",
  "translateMangaPage",
  "startMangaFolderJob",
  "getMangaFolderJob",
  "cancelMangaFolderJob",
  "clearMangaTranslatorCache",
  "listPluginRecords",
  "publishPluginNotification",
  "getPluginRecord",
  "applyPluginRecordBatch",
  "waitPluginRecordChanges",
  "listSharedPluginRecords",
  "getSharedPluginRecord",
  "applySharedPluginRecordBatch",
  "listTasks",
  "cancelTask",
  "retryTask",
  "listTags",
  "createTag",
  "deleteTag",
  "getUserMetadata",
  "updateUserMetadata",
  "setFileTags",
  "addFileTag",
  "removeFileTag",
  "searchMedia",
  "renameFileOp",
  "moveFileOps",
  "deleteFileOps",
  "listFileOperations",
  "listNotificationOutbox",
  "ackNotificationOutbox",
  "listPlugins",
  "getPlugin",
  "discoverPlugins",
  "enablePlugin",
  "disablePlugin",
  "unregisterPlugin",
  "updatePluginGrants",
  "retryPlugin",
  "selectPluginVersion",
  "rollbackPluginVersion",
  "beginPluginAuth",
  "completePluginAuth",
  "signOutPlugin",
  "getPluginHealth",
  "getPluginDiagnostics"
]) {
  if (!client.includes(`${method}:`)) {
    fail(`client.ts missing operation ${method}`);
  }
}

if (
  !/listNotificationOutbox:\s*\(\s*params:\s*ListNotificationOutboxParams,\s*options:\s*CoreRequestOptions\s*=\s*\{\}\s*\)\s*=>[\s\S]*?request<NotificationOutboxResponse>\(\s*`\/notifications\/outbox\$\{notificationOutboxQuery\(params\)\}`,\s*\{[\s\S]*?requestPriority:\s*options\.requestPriority\s*\?\?\s*"metadata",[\s\S]*?signal:\s*options\.signal[\s\S]*?\}\s*\)/.test(
    client
  )
) {
  fail("client.ts listNotificationOutbox must serialize the typed query and forward metadata priority overrides and abort signals");
}

if (
  !/ackNotificationOutbox:\s*\(body:\s*NotificationOutboxAckRequest\)\s*=>\s*request<NotificationOutboxAckResponse>\("\/notifications\/outbox\/ack",\s*\{[\s\S]*?method:\s*"POST",[\s\S]*?requestPriority:\s*"metadata",[\s\S]*?body:\s*JSON\.stringify\(body\)[\s\S]*?\}\s*\)/.test(
    client
  )
) {
  fail("client.ts ackNotificationOutbox must POST the typed acknowledgement at metadata priority");
}

if (
  !/function notificationOutboxQuery\(params:\s*ListNotificationOutboxParams\):\s*string[\s\S]*?typeof params\.afterSequence !== "undefined"[\s\S]*?typeof params\.limit !== "undefined"[\s\S]*?typeof params\.waitMs !== "undefined"/.test(
    client
  )
) {
  fail("client.ts notificationOutboxQuery must serialize only defined query values");
}

const thumbnailBody = interfaceBody("ThumbnailResponse");
for (const line of [
  'target: "grid_320";',
  'state: "pending" | "queued" | "ready" | "failed" | "skipped_small" | "unavailable";',
  'shortSidePx: number;',
  'outputFormat: "image/webp";',
  "width: number | null;",
  "height: number | null;",
  "byteSize: number | null;",
  'servedBy: "db_blob" | null;',
  "asset: ThumbnailAsset | null;",
  "error: string | null;"
]) {
  requireLine(thumbnailBody, line, "generated-contract.ts ThumbnailResponse");
}

const mediaBody = interfaceBody("MediaRecord");
for (const line of [
  "previewPlaceholder?: number[] | null;",
  "previewPlaceholderFormat?: string | null;"
]) {
  requireLine(mediaBody, line, "generated-contract.ts MediaRecord");
}

const thumbnailAssetBody = interfaceBody("ThumbnailAsset");
for (const line of [
  "width: number;",
  "height: number;",
  "byteSize: number;"
]) {
  requireLine(thumbnailAssetBody, line, "generated-contract.ts ThumbnailAsset");
}
requireNotLine(thumbnailAssetBody, "cacheKey:", "generated-contract.ts ThumbnailAsset");

const taskBody = interfaceBody("TaskRecord");
for (const line of [
  "kind: TaskKind;",
  "status: TaskStatus;",
  "folderId: number | null;",
  "itemsSeen: number;",
  "itemsTotal: number | null;",
  "foldersSeen: number;",
  "mediaFilesSeen: number;",
  "skippedFiles: number;"
]) {
  requireLine(taskBody, line, "generated-contract.ts TaskRecord");
}

for (const line of [
  'export type TaskKind = "root_scan" | "interactive_folder_scan" | "thumbnail" | "root_purge";',
  'export type TaskStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled";'
]) {
  if (!generated.includes(line)) {
    fail(`generated-contract.ts missing '${line}'`);
  }
}

for (const line of [
  'export type FileOperationKind =',
  '  | "rename"',
  '  | "move"',
  '  | "delete_recycle"',
  '  | "delete_permanent";',
  'export type FileOperationStatus = "succeeded" | "failed";'
]) {
  if (!generated.includes(line)) {
    fail(`generated-contract.ts missing '${line}'`);
  }
}

if (
  !/listTasks:\s*\(\s*options:\s*CoreRequestOptions\s*=\s*\{\}\s*\)\s*=>\s*request<Page<TaskRecord>>\("\/tasks",\s*\{[\s\S]*?requestPriority:\s*options\.requestPriority\s*\?\?\s*"navigation",[\s\S]*?signal:\s*options\.signal\s*\}\)/.test(
    client
  )
) {
  fail("client.ts listTasks must request typed task pages and forward abort signals");
}

if (!/cancelTask:\s*\(taskId:\s*number\)\s*=>\s*request<AcceptedRootResponse>\(`\/tasks\/\$\{taskId\}\/cancel`,\s*\{[\s\S]*?method:\s*"POST",[\s\S]*?requestPriority:\s*"interactive"[\s\S]*?\}\)/.test(client)) {
  fail("client.ts cancelTask must call POST /tasks/{taskId}/cancel");
}

if (!/retryTask:\s*\(taskId:\s*number\)\s*=>\s*request<AcceptedRootResponse>\(`\/tasks\/\$\{taskId\}\/retry`,\s*\{[\s\S]*?method:\s*"POST",[\s\S]*?requestPriority:\s*"interactive"[\s\S]*?\}\)/.test(client)) {
  fail("client.ts retryTask must call POST /tasks/{taskId}/retry");
}

if (
  !/listFolderChildren:\s*\(\s*folderId:\s*number,\s*params:\s*ListFolderChildrenParams\s*=\s*\{\},\s*options:\s*CoreRequestOptions\s*=\s*\{\}\s*\)\s*=>[\s\S]*?request<FolderChildrenPage>\(`\/folders\/\$\{folderId\}\/children\$\{query\(params\)\}`,\s*\{[\s\S]*?requestPriority:\s*options\.requestPriority\s*\?\?\s*"navigation",[\s\S]*?signal:\s*options\.signal\s*\}\)/.test(
    client
  )
) {
  fail("client.ts listFolderChildren must accept typed limit/cursor params, serialize them, and forward abort signals");
}

if (
  !/listFolderAncestors:\s*\(\s*folderId:\s*number,\s*options:\s*CoreRequestOptions\s*=\s*\{\}\s*\)\s*=>[\s\S]*?request<Page<FolderRecord>>\(`\/folders\/\$\{folderId\}\/ancestors`,\s*\{[\s\S]*?requestPriority:\s*options\.requestPriority\s*\?\?\s*"navigation",[\s\S]*?signal:\s*options\.signal\s*\}\)/.test(
    client
  )
) {
  fail("client.ts listFolderAncestors must request the ordered folder path and forward abort signals");
}

if (
  !/listMedia:\s*\(\s*params:\s*ListMediaParams\s*=\s*\{\},\s*options:\s*CoreRequestOptions\s*=\s*\{\}\s*\)\s*=>[\s\S]*?request<Page<MediaRecord>>\(`\/media\$\{query\(params\)\}`,\s*\{[\s\S]*?requestPriority:\s*options\.requestPriority\s*\?\?\s*"navigation",[\s\S]*?signal:\s*options\.signal\s*\}\)/.test(
    client
  )
) {
  fail("client.ts listMedia must serialize typed query params and forward abort signals");
}

if (!/export type ThumbnailPriority = "background" \| "ahead" \| "visible" \| "selected";/.test(generated)) {
  fail("generated-contract.ts must define ThumbnailPriority as the foreground thumbnail priority vocabulary");
}

const thumbnailPriorityScopeSyncBody = interfaceBody("ThumbnailPriorityScopeSyncRequest");
for (const line of [
  "rootId: number;",
  "selectedFileIds: number[];",
  "visibleFileIds: number[];",
  "aheadFileIds: number[];"
]) {
  requireLine(
    thumbnailPriorityScopeSyncBody,
    line,
    "generated-contract.ts ThumbnailPriorityScopeSyncRequest"
  );
}
const thumbnailCacheScopeBody = interfaceBody("ThumbnailCacheScopeParams");
for (const line of ["rootId?: number;", "folderId?: number;", "includeDescendants?: boolean;"]) {
  requireLine(thumbnailCacheScopeBody, line, "generated-contract.ts ThumbnailCacheScopeParams");
}
if (
  !generated.includes(
    'export type ThumbnailCacheRefreshMode =\n  | "missingOnly"\n  | "staleOrMissing"\n  | "retryFailedAndStale";'
  )
) {
  fail("generated-contract.ts must define ThumbnailCacheRefreshMode");
}
const thumbnailCacheTaskBody = interfaceBody("ThumbnailCacheTaskRequest");
for (const line of ["fileIds?: number[];", "refreshMode: ThumbnailCacheRefreshMode;", "limit?: number;"]) {
  requireLine(thumbnailCacheTaskBody, line, "generated-contract.ts ThumbnailCacheTaskRequest");
}
const thumbnailCacheStatsBody = interfaceBody("ThumbnailCacheStatsResponse");
for (const line of [
  "cachedCount: number;",
  "missingCount: number;",
  "staleCount: number;",
  "failedCount: number;",
  "pendingCandidateCount: number;",
  "totalBlobBytes: number;",
  "activeBulkTaskCount: number;"
]) {
  requireLine(thumbnailCacheStatsBody, line, "generated-contract.ts ThumbnailCacheStatsResponse");
}
const thumbnailCacheEnqueueBody = interfaceBody("ThumbnailCacheEnqueueResponse");
requireLine(
  thumbnailCacheEnqueueBody,
  "acceptedCount: number;",
  "generated-contract.ts ThumbnailCacheEnqueueResponse"
);
const thumbnailCacheClearBody = interfaceBody("ThumbnailCacheClearResponse");
for (const line of [
  "cleared: boolean;",
  "deletedBlobCount: number;",
  "resetThumbnailCount: number;"
]) {
  requireLine(thumbnailCacheClearBody, line, "generated-contract.ts ThumbnailCacheClearResponse");
}
if (
  !/getThumbnail:\s*\(\s*fileId:\s*number,\s*target:\s*"grid_320"\s*=\s*"grid_320",\s*priority:\s*ThumbnailPriority\s*=\s*"background",\s*options:\s*CoreRequestOptions\s*=\s*\{\}\s*\)\s*=>[\s\S]*?request<ThumbnailResponse>\(`\/media\/\$\{fileId\}\/thumbnail\$\{query\(\{\s*target,\s*priority\s*}\)\}`,\s*\{[\s\S]*?requestPriority:\s*options\.requestPriority\s*\?\?\s*thumbnailPriorityCoreRequestPriority\(priority\),[\s\S]*?signal:\s*options\.signal\s*\}\)/.test(
    client
  )
) {
  fail("client.ts getThumbnail must send typed thumbnail priority through the query string and forward abort signals");
}

if (!/getThumbnailBlob:\s*async\s*\(\s*fileId:\s*number,\s*target:\s*"grid_320"\s*=\s*"grid_320",\s*options:\s*BlobRequestOptions\s*&\s*{\s*sessionOnly\?:\s*boolean\s*}\s*=\s*{}\s*\)\s*=>\s*\{[\s\S]*fetchBlob\(\s*`\/media\/\$\{fileId\}\/thumbnail\/blob\$\{query\(\{\s*target,\s*v:\s*options\.version,\s*sessionOnly:\s*options\.sessionOnly\s*}\)\}`,\s*\{[\s\S]*?\.\.\.options,[\s\S]*?requestPriority:\s*options\.requestPriority\s*\?\?\s*"resource"[\s\S]*?\}\s*\)/.test(client)) {
  fail("client.ts getThumbnailBlob must request thumbnail blob with default grid_320 target");
}

if (!/interface\s+BlobRequestOptions[\s\S]*?version\?:\s*number\s*\|\s*string\s*\|\s*null/.test(client)) {
  fail("client.ts blob helpers must expose an optional version cache-buster");
}

if (!/getThumbnailBlob[\s\S]*?query\(\{\s*target,\s*v:\s*options\.version/.test(client)) {
  fail("client.ts getThumbnailBlob must serialize version cache-buster as v");
}

if (!/getPreviewBlob:\s*\(fileId:\s*number,\s*options:\s*BlobRequestOptions\s*=\s*{}\)\s*=>\s*fetchBlob\(`\/media\/\$\{fileId\}\/preview\$\{query\(\{\s*v:\s*options\.version\s*}\)\}`,\s*\{[\s\S]*?\.\.\.options,[\s\S]*?requestPriority:\s*options\.requestPriority\s*\?\?\s*"interactive"[\s\S]*?\}\)/.test(client)) {
  fail("client.ts getPreviewBlob must request original media bytes from /media/{fileId}/preview");
}

if (!/getPreviewResource:\s*\(fileId:\s*number,\s*options:\s*PreviewResourceOptions\s*=\s*\{\}\)\s*=>\s*fetchBlobWithTier\(/.test(client)) {
  fail("client.ts getPreviewResource must request the resolved preview representation");
}
if (!/x-mangoo-preview-tier/.test(client)) {
  fail("client.ts must read the x-mangoo-preview-tier response header");
}
// The query serialiser is a whitelist; a parameter it does not know is dropped
// silently and the server never sees a viewport.
if (!/search\.set\("viewportLongPx"/.test(client)) {
  fail("client.ts query() must serialize viewportLongPx");
}

if (!/removeRoot:\s*\(rootId:\s*number\)\s*=>\s*request<AcceptedRootResponse>\(`\/roots\/\$\{rootId\}`,\s*\{[\s\S]*?method:\s*"DELETE",[\s\S]*?requestPriority:\s*"interactive"[\s\S]*?\}\)/.test(client)) {
  fail("client.ts removeRoot must call DELETE /roots/{rootId}");
}

if (!/ScanTaskRequest/.test(client)) {
  fail("client.ts enqueueScan must use the typed ScanTaskRequest body");
}

if (!/enqueueScan:\s*\(rootId:\s*number\)\s*=>\s*request<AcceptedRootResponse>\("\/tasks\/scan",\s*\{[\s\S]*?method:\s*"POST",[\s\S]*?requestPriority:\s*"interactive",[\s\S]*?body:\s*JSON\.stringify\([\s\S]*rootId[\s\S]*\)\s*\}\)/.test(client)) {
  fail("client.ts enqueueScan must call POST /tasks/scan with typed rootId body");
}

if (!/InteractiveFolderScanTaskRequest/.test(client)) {
  fail("client.ts enqueueInteractiveFolderScan must use the typed InteractiveFolderScanTaskRequest body");
}

if (
  !/enqueueInteractiveFolderScan:\s*\(\s*folderId:\s*number,\s*options:\s*CoreRequestOptions\s*=\s*\{\}\s*\)\s*=>\s*request<AcceptedRootResponse>\("\/tasks\/interactive-folder-scan",\s*\{[\s\S]*?method:\s*"POST",[\s\S]*?requestPriority:\s*options\.requestPriority\s*\?\?\s*"interactive",[\s\S]*?body:\s*JSON\.stringify\([\s\S]*folderId[\s\S]*InteractiveFolderScanTaskRequest[\s\S]*\),[\s\S]*?signal:\s*options\.signal\s*\}\)/.test(
    client
  )
) {
  fail("client.ts enqueueInteractiveFolderScan must call POST /tasks/interactive-folder-scan with typed folderId body and forward abort signals");
}

if (!/ThumbnailPriorityScopeSyncRequest/.test(client)) {
  fail("client.ts syncThumbnailPriorityScope must use the typed ThumbnailPriorityScopeSyncRequest body");
}

if (
  !/syncThumbnailPriorityScope:\s*\(\s*input:\s*ThumbnailPriorityScopeSyncRequest,\s*options:\s*CoreRequestOptions\s*=\s*\{\}\s*\)\s*=>\s*request<AcceptedRootResponse>\("\/tasks\/thumbnail-priority-scope",\s*\{[\s\S]*?method:\s*"POST",[\s\S]*?requestPriority:\s*options\.requestPriority\s*\?\?\s*"interactive",[\s\S]*?body:\s*JSON\.stringify\(input\),[\s\S]*?signal:\s*options\.signal\s*\}\)/.test(
    client
  )
) {
  fail(
    "client.ts syncThumbnailPriorityScope must call POST /tasks/thumbnail-priority-scope with the typed scope payload at interactive priority and forward abort signals"
  );
}
if (
  !/getThumbnailCacheStats:\s*\(\s*params:\s*ThumbnailCacheScopeParams\s*=\s*\{\},\s*options:\s*CoreRequestOptions\s*=\s*\{\}\s*\)\s*=>\s*request<ThumbnailCacheSnapshotResponse>\(`\/thumbnails\/cache\/stats\$\{query\(params\)\}`,\s*\{[\s\S]*?requestPriority:\s*options\.requestPriority\s*\?\?\s*"metadata",[\s\S]*?signal:\s*options\.signal\s*\}\)/.test(
    client
  )
) {
  fail("client.ts getThumbnailCacheStats must serialize typed scope params and forward abort signals");
}
if (
  !/enqueueThumbnailCache:\s*\(\s*input:\s*ThumbnailCacheTaskRequest,\s*options:\s*CoreRequestOptions\s*=\s*\{\}\s*\)\s*=>\s*request<ThumbnailCacheEnqueueResponse>\("\/tasks\/thumbnail-cache",\s*\{[\s\S]*?method:\s*"POST",[\s\S]*?requestPriority:\s*options\.requestPriority\s*\?\?\s*"background",[\s\S]*?body:\s*JSON\.stringify\(input\),[\s\S]*?signal:\s*options\.signal\s*\}\)/.test(
    client
  )
) {
  fail("client.ts enqueueThumbnailCache must call POST /tasks/thumbnail-cache with typed body and forward abort signals");
}
if (
  !/clearThumbnailCache:\s*\(\s*options:\s*CoreRequestOptions\s*=\s*\{\}\s*\)\s*=>\s*request<ThumbnailCacheClearResponse>\("\/thumbnails\/cache\/clear",\s*\{[\s\S]*?method:\s*"POST",[\s\S]*?requestPriority:\s*options\.requestPriority\s*\?\?\s*"interactive",[\s\S]*?signal:\s*options\.signal\s*\}\)/.test(
    client
  )
) {
  fail("client.ts clearThumbnailCache must call POST /thumbnails/cache/clear");
}

if (!/async function readResponseBody\(response:\s*Response\):\s*Promise<unknown>/.test(client)) {
  fail("client.ts must parse response bodies without leaking JSON.parse errors on non-OK responses");
}

if (!/async function readResponseBody[\s\S]*?try\s*{[\s\S]*?JSON\.parse\(text\)[\s\S]*?}\s*catch\s*{[\s\S]*?return text;[\s\S]*?}/.test(client)) {
  fail("client.ts readResponseBody must return raw text for malformed JSON error bodies");
}

if (!/if \(!response\.ok\)\s*{[\s\S]*?const body = await readResponseBody\(response\);[\s\S]*?throw new CoreApiError\(response\.status, body\);[\s\S]*?}\s*const body = await readJson\(response\);/.test(client)) {
  fail("client.ts must use tolerant body parsing only for non-OK CoreApiError responses");
}

if (!client.includes("x-mangoo-session")) {
  fail("client.ts must send x-mangoo-session when configured");
}

if (!generated.includes("Generated-client boundary placeholder")) {
  fail("generated-contract.ts must mark the generated-client boundary");
}

const notesPath = "/notebooks/{libraryId}/notes";
const notePath = notesPath + "/{noteId}";
for (const [id, verb, route] of [
  ["getNotebookTree", "get", "/notebooks/{libraryId}/tree"],
  ["updateNotebookAppearance", "put", "/notebooks/{libraryId}/appearances/{entryId}"],
  ["createNotebookFolder", "post", "/notebooks/{libraryId}/folders"],
  ["updateNotebookFolder", "put", "/notebooks/{libraryId}/folders/{notebookFolderId}"],
  ["deleteNotebookFolder", "delete", "/notebooks/{libraryId}/folders/{notebookFolderId}"],
  ["moveNotebookNote", "put", notePath + "/folder"],
  ["listNotes", "get", notesPath], ["createNote", "post", notesPath],
  ["getNote", "get", notePath], ["updateNote", "put", notePath], ["deleteNote", "delete", notePath],
  ["uploadNoteAttachment", "post", notePath + "/attachments"],
  ["getNoteAttachment", "get", notePath + "/attachments/{attachmentId}"]
]) {
  assertOperationRoute(id, verb, route);
  if (verb !== "get") assertOperationParameters(id, ["contextRevision"]);
}
assertEnumMatchesGeneratedType("NoteFormat");
assertOperationParameters("listNotes", ["query"]);
for (const name of ["NoteInput", "NoteSummary", "NoteAttachment"]) assertInterfaceMatchesSchema(name);
assertOperationRequestSchema("createNote", "CreateNoteRequest");
assertOperationRequestSchema("createNotebookFolder", "NotebookFolderInput");
assertOperationRequestSchema("updateNotebookFolder", "UpdateNotebookFolderRequest");
assertOperationRequestSchema("moveNotebookNote", "MoveNotebookNoteRequest");
assertOperationRequestSchema("updateNotebookAppearance", "NotebookAppearance");
assertOperationRequestSchema("updateNote", "UpdateNoteRequest");

if (!process.exitCode) {
  console.log("PASS: core-client contract boundary");
}
