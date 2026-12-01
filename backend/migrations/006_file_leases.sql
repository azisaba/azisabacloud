-- File requests register a short lease instead of holding a row lock and a DB
-- connection for the whole transfer. Deletion waits until active leases end.
CREATE TABLE IF NOT EXISTS server_file_leases (
  id char(36) PRIMARY KEY,
  server_id char(36) NOT NULL,
  expires_at datetime(6) NOT NULL,
  INDEX server_file_leases_server (server_id, expires_at),
  FOREIGN KEY (server_id) REFERENCES servers(id)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;
