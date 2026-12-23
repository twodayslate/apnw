export function removeDeliveryPolicySchema(sql: SqlStorage): void {
  sql.exec(`
    DROP INDEX deliveries_due;
    DROP INDEX deliveries_installation_status;
    DROP TABLE notification_digest_keys;
    DROP TABLE registration_generations;
    DROP TABLE notification_controls;
    DROP TABLE notification_retirements;
    ALTER TABLE devices DROP COLUMN delivery_policy;
    ALTER TABLE devices DROP COLUMN policy_revision;
    ALTER TABLE events DROP COLUMN notification_options;
    ALTER TABLE events DROP COLUMN expires_at;
    ALTER TABLE event_deliveries DROP COLUMN next_due_at;
    ALTER TABLE delivery_batches DROP COLUMN next_attempt_at;
  `);
}
