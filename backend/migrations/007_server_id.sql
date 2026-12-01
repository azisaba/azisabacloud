ALTER TABLE servers
  ADD COLUMN server_id varchar(16) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER id,
  MODIFY COLUMN velocity_name varchar(299) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  ADD UNIQUE KEY servers_owner_server_id (owner_id, server_id);
