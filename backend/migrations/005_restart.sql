ALTER TABLE operations
  MODIFY COLUMN kind enum('create', 'start', 'stop', 'delete', 'database', 'restart') NOT NULL;
