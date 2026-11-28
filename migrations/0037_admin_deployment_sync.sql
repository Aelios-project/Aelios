-- When the update button dispatched the sync workflow. The run is looked up from this time.
ALTER TABLE admin_deployment_update ADD COLUMN sync_started_at INTEGER;
