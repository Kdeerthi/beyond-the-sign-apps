CREATE TABLE IF NOT EXISTS bts_entry (
  row_no bigint GENERATED ALWAYS AS IDENTITY (START WITH 2) PRIMARY KEY,
  kind text NOT NULL,
  record_key text NOT NULL,
  session_key text NOT NULL,
  payload jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  synced_version integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  UNIQUE(kind, record_key)
);
CREATE INDEX IF NOT EXISTS bts_entry_session ON bts_entry(session_key, kind);
CREATE TABLE IF NOT EXISTS bts_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL,
  record_key text NOT NULL,
  version integer NOT NULL,
  actor text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS bts_review (
  id uuid PRIMARY KEY,
  session_key text NOT NULL,
  photo_key text NOT NULL UNIQUE,
  reviewer text NOT NULL,
  review_row bigint GENERATED ALWAYS AS IDENTITY (START WITH 2) UNIQUE,
  permission_id text,
  published boolean NOT NULL DEFAULT false
);
