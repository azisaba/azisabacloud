CREATE TABLE IF NOT EXISTS users (
  id varchar(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  username varchar(255) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash char(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  user_id varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  expires_at datetime(6) NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX sessions_expires_at_idx (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
