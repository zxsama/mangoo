BEGIN IMMEDIATE;

-- Remove obsolete test sync provider rows in foreign-key order.
DELETE FROM sync_restore_plans
WHERE account_uuid IN (
  SELECT account_uuid FROM plugin_accounts WHERE plugin_id = 'com.mangoo.fake-sync'
);

DELETE FROM sync_reconnect_plans
WHERE account_uuid IN (
  SELECT account_uuid FROM plugin_accounts WHERE plugin_id = 'com.mangoo.fake-sync'
);

DELETE FROM library_sync_bindings
WHERE plugin_id = 'com.mangoo.fake-sync'
   OR account_uuid IN (
     SELECT account_uuid FROM plugin_accounts WHERE plugin_id = 'com.mangoo.fake-sync'
   );

DELETE FROM plugin_accounts WHERE plugin_id = 'com.mangoo.fake-sync';
DELETE FROM plugin_configuration WHERE plugin_id = 'com.mangoo.fake-sync';
DELETE FROM plugin_configuration_plans WHERE plugin_id = 'com.mangoo.fake-sync';
DELETE FROM plugin_credential_retirements WHERE plugin_id = 'com.mangoo.fake-sync';
DELETE FROM plugin_auth_flow_ownership WHERE plugin_id = 'com.mangoo.fake-sync';
DELETE FROM plugin_secret_handles WHERE plugin_id = 'com.mangoo.fake-sync';
DELETE FROM plugin_secret_creations WHERE plugin_id = 'com.mangoo.fake-sync';
DELETE FROM sync_unbind_plans WHERE plugin_id = 'com.mangoo.fake-sync';
DELETE FROM sync_preflight_tokens WHERE plugin_id = 'com.mangoo.fake-sync';
DELETE FROM host_plugin_records WHERE plugin_id = 'com.mangoo.fake-sync';
DELETE FROM host_plugin_record_revisions WHERE plugin_id = 'com.mangoo.fake-sync';
DELETE FROM host_plugin_mirror_state WHERE plugin_id = 'com.mangoo.fake-sync';
DELETE FROM workspace_leases WHERE plugin_id = 'com.mangoo.fake-sync';
DELETE FROM plugin_installations WHERE plugin_id = 'com.mangoo.fake-sync';

-- Default-enable the bundled PPM file decoder when untouched.
UPDATE plugin_installations
SET enabled_intent = 1,
    granted_permissions_json = requested_permissions_json
WHERE plugin_id = 'com.mangoo.ppm-decoder'
  AND trust_policy_id = 'embedded-v1'
  AND enabled_intent = 0
  AND granted_permissions_json = '[]';

UPDATE plugin_runtime_state
SET state = 'starting'
WHERE plugin_id = 'com.mangoo.ppm-decoder'
  AND state = 'disabled'
  AND EXISTS(
    SELECT 1 FROM plugin_installations
    WHERE plugin_id = 'com.mangoo.ppm-decoder'
      AND trust_policy_id = 'embedded-v1'
      AND enabled_intent = 1
  );

UPDATE host_meta SET schema_version = 26 WHERE singleton = 1;
COMMIT;
