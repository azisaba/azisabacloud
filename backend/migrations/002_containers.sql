CREATE TABLE IF NOT EXISTS containers (
  id char(36) PRIMARY KEY,
  owner_id varchar(32) NOT NULL,
  name varchar(100) CHARACTER SET utf8mb4 NOT NULL,
  -- NULL is a custom container. Otherwise a preset or managed template ID.
  template varchar(64),
  namespace varchar(63) NOT NULL,
  resource_name varchar(63) NOT NULL,
  storage_class varchar(253) NOT NULL,
  plan json NOT NULL,
  spec json NOT NULL,
  template_config json,
  resolved_image varchar(512),
  desired_state enum('stopped', 'running', 'deleting') NOT NULL,
  observed_state enum('provisioning', 'stopped', 'starting', 'running', 'stopping', 'deleting', 'error') NOT NULL,
  deleted_at datetime(6),
  FOREIGN KEY (owner_id) REFERENCES users(id),
  UNIQUE (namespace, resource_name)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE IF NOT EXISTS minecraft_containers (
  container_id char(36) PRIMARY KEY,
  owner_id varchar(32) NOT NULL,
  -- Entered by the user and unique per owner. Part of the Velocity registration name.
  server_id varchar(16) NOT NULL,
  minecraft_version varchar(32) NOT NULL,
  velocity_name varchar(299) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL UNIQUE,
  UNIQUE KEY minecraft_containers_owner_server_id (owner_id, server_id),
  FOREIGN KEY (container_id) REFERENCES containers(id),
  FOREIGN KEY (owner_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE IF NOT EXISTS container_permissions (
  container_id char(36) NOT NULL,
  user_id varchar(32) NOT NULL,
  permission enum('read', 'manage', 'logs', 'files', 'console', 'database_connection') NOT NULL,
  FOREIGN KEY (container_id) REFERENCES containers(id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  PRIMARY KEY (container_id, user_id, permission)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE IF NOT EXISTS container_file_operations (
  container_id char(36) PRIMARY KEY,
  FOREIGN KEY (container_id) REFERENCES containers(id)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

-- File requests register a short lease instead of holding a row lock and a DB
-- connection for the whole transfer. Deletion waits until active leases end.
CREATE TABLE IF NOT EXISTS container_file_leases (
  id char(36) PRIMARY KEY,
  container_id char(36) NOT NULL,
  expires_at datetime(6) NOT NULL,
  INDEX container_file_leases_container (container_id, expires_at),
  FOREIGN KEY (container_id) REFERENCES containers(id)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE IF NOT EXISTS database_slots (
  container_id char(36) NOT NULL,
  slot enum('sql', 'redis') NOT NULL,
  engine enum('mysql', 'mariadb', 'redis') NOT NULL,
  requested_image varchar(512) NOT NULL,
  resolved_image varchar(512),
  storage_class varchar(253),
  storage_size varchar(64),
  state enum('provisioning', 'ready', 'error') NOT NULL,
  CHECK ((slot = 'sql' AND engine IN ('mysql', 'mariadb')) OR (slot = 'redis' AND engine = 'redis')),
  FOREIGN KEY (container_id) REFERENCES containers(id),
  PRIMARY KEY (container_id, slot)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE IF NOT EXISTS operations (
  id char(36) PRIMARY KEY,
  container_id char(36) NOT NULL,
  user_id varchar(32) NOT NULL,
  kind enum('create', 'start', 'stop', 'restart', 'delete', 'database') NOT NULL,
  slot enum('sql', 'redis'),
  state enum('pending', 'running', 'succeeded', 'failed') NOT NULL DEFAULT 'pending',
  created_at datetime(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  started_at datetime(6),
  finished_at datetime(6),
  failure_reason varchar(255),
  active_container char(36),
  CHECK ((state IN ('pending', 'running') AND active_container IS NOT NULL AND active_container = container_id)
    OR (state IN ('succeeded', 'failed') AND active_container IS NULL)),
  UNIQUE KEY operations_active_container (active_container),
  INDEX operations_queue (state, created_at),
  FOREIGN KEY (container_id) REFERENCES containers(id),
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
