ALTER TABLE database_slots
  ADD COLUMN IF NOT EXISTS storage_class varchar(253),
  ADD COLUMN IF NOT EXISTS storage_size varchar(64);
