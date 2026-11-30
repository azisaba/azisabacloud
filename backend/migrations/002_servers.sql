CREATE TABLE IF NOT EXISTS servers (
  id char(36) PRIMARY KEY,
  owner_id varchar(32) NOT NULL,
  name varchar(100) CHARACTER SET utf8mb4 NOT NULL,
  minecraft_version varchar(32) NOT NULL,
  namespace varchar(63) NOT NULL,
  resource_name varchar(63) NOT NULL,
  velocity_name varchar(63) NOT NULL UNIQUE,
  configuration json NOT NULL,
  desired_state enum('stopped', 'running', 'deleting') NOT NULL,
  observed_state enum('provisioning', 'stopped', 'starting', 'running', 'stopping', 'deleting', 'error') NOT NULL,
  deleted_at datetime(6),
  FOREIGN KEY (owner_id) REFERENCES users(id),
  UNIQUE (namespace, resource_name)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE IF NOT EXISTS server_permissions (
  server_id char(36) NOT NULL,
  user_id varchar(32) NOT NULL,
  permission enum('read', 'manage', 'logs', 'files', 'commands', 'database_connection') NOT NULL,
  FOREIGN KEY (server_id) REFERENCES servers(id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  PRIMARY KEY (server_id, user_id, permission)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE IF NOT EXISTS database_slots (
  server_id char(36) NOT NULL,
  slot enum('sql', 'redis') NOT NULL,
  engine enum('mysql', 'mariadb', 'redis') NOT NULL,
  requested_image varchar(512) NOT NULL,
  resolved_image varchar(512),
  state enum('provisioning', 'ready', 'error') NOT NULL,
  CHECK ((slot = 'sql' AND engine IN ('mysql', 'mariadb')) OR (slot = 'redis' AND engine = 'redis')),
  FOREIGN KEY (server_id) REFERENCES servers(id),
  PRIMARY KEY (server_id, slot)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE IF NOT EXISTS operations (
  id char(36) PRIMARY KEY,
  server_id char(36) NOT NULL,
  user_id varchar(32) NOT NULL,
  kind enum('create', 'start', 'stop', 'delete', 'database') NOT NULL,
  slot enum('sql', 'redis'),
  state enum('pending', 'running', 'succeeded', 'failed') NOT NULL DEFAULT 'pending',
  created_at datetime(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  started_at datetime(6),
  finished_at datetime(6),
  failure_reason varchar(255),
  active_server char(36),
  CHECK ((state IN ('pending', 'running') AND active_server IS NOT NULL AND active_server = server_id)
    OR (state IN ('succeeded', 'failed') AND active_server IS NULL)),
  UNIQUE KEY operations_active_server (active_server),
  INDEX operations_queue (state, created_at),
  FOREIGN KEY (server_id) REFERENCES servers(id),
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id varchar(32) NOT NULL,
  scope varchar(64) NOT NULL,
  request_key varchar(200) NOT NULL,
  fingerprint char(64) NOT NULL,
  operation_id char(36),
  PRIMARY KEY (user_id, scope, request_key),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (operation_id) REFERENCES operations(id)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;
