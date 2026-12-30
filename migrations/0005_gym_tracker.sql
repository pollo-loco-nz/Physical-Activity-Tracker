-- Private per-user gym workout tracker.
-- Every table is scoped to user_id (directly or via parent FK) and never exposed to other users.

CREATE TABLE IF NOT EXISTS gym_exercises (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  unit        TEXT NOT NULL DEFAULT 'kg' CHECK (unit IN ('kg', 'lb')),
  notes       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_gym_exercises_user ON gym_exercises(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_gym_exercises_user_name ON gym_exercises(user_id, lower(name));

CREATE TABLE IF NOT EXISTS gym_routines (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_gym_routines_user ON gym_routines(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_gym_routines_user_name ON gym_routines(user_id, lower(name));

CREATE TABLE IF NOT EXISTS gym_routine_exercises (
  routine_id  INTEGER NOT NULL REFERENCES gym_routines(id) ON DELETE CASCADE,
  exercise_id INTEGER NOT NULL REFERENCES gym_exercises(id) ON DELETE CASCADE,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (routine_id, exercise_id)
);
CREATE INDEX IF NOT EXISTS idx_gym_routine_exercises_ex ON gym_routine_exercises(exercise_id);

CREATE TABLE IF NOT EXISTS gym_logs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exercise_id  INTEGER NOT NULL REFERENCES gym_exercises(id) ON DELETE CASCADE,
  routine_id   INTEGER REFERENCES gym_routines(id) ON DELETE SET NULL,
  unit         TEXT NOT NULL CHECK (unit IN ('kg', 'lb')),
  notes        TEXT NOT NULL DEFAULT '',
  performed_at TEXT NOT NULL,             -- ISO 8601 UTC timestamp
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_gym_logs_user_ex_time ON gym_logs(user_id, exercise_id, performed_at DESC);
CREATE INDEX IF NOT EXISTS idx_gym_logs_user_time ON gym_logs(user_id, performed_at DESC);

CREATE TABLE IF NOT EXISTS gym_sets (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  log_id      INTEGER NOT NULL REFERENCES gym_logs(id) ON DELETE CASCADE,
  set_number  INTEGER NOT NULL,
  weight      REAL NOT NULL,
  reps        INTEGER NOT NULL,
  is_failure  INTEGER NOT NULL DEFAULT 0 CHECK (is_failure IN (0, 1)),
  notes       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_gym_sets_log ON gym_sets(log_id, set_number);
