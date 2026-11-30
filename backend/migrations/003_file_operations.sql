CREATE TABLE IF NOT EXISTS server_file_operations (
  server_id char(36) PRIMARY KEY,
  FOREIGN KEY (server_id) REFERENCES servers(id)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

INSERT INTO server_file_operations (server_id)
SELECT id FROM servers
ON DUPLICATE KEY UPDATE server_id = VALUES(server_id);
