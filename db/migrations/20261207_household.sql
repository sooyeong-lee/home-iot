-- 세대(동·호수) · 동 공용 엘리베이터 구조로 바꾸기 (2026-12-07)
-- 이미 만들어진 스키마(dev / prod / 로컬)에 한 번 실행합니다. 새로 만드는 스키마는 db/schema.sql 만 실행하면 됩니다.
--
-- 사용: psql -v schema=<스키마 이름> -f db/migrations/20261207_household.sql
--
-- 주의: 기존 기기는 세대 정보가 없어서 새 구조에서 쓸 수 없으므로 모두 지웁니다 (팀 결정: 삭제 후 새로 등록).
--   지워지는 것: devices 와 그 기기의 device_states · commands · elevator_calls · device_events · simulators
--   사용자 계정(users)은 그대로 남습니다. 로그인하면 동·호수 입력 화면이 먼저 나옵니다.
--   여러 번 실행해도 안전합니다 (이미 바뀐 부분은 건너뜀).
\set ON_ERROR_STOP on
\if :{?schema}
\else
  \echo 'schema 변수가 필요합니다. 예: psql -v schema=dev -f db/migrations/20261207_household.sql'
  \quit
\endif

SET client_min_messages = warning;
SET search_path TO :"schema";
BEGIN;

-- 1. 세대
CREATE TABLE IF NOT EXISTS households (
    household_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    dong         varchar(4)  NOT NULL,
    ho           varchar(4)  NOT NULL,
    use_elevator boolean     NOT NULL DEFAULT false,
    created_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_households_dong_ho UNIQUE (dong, ho)
);

-- 2. 사용자 → 세대
ALTER TABLE users ADD COLUMN IF NOT EXISTS household_id bigint REFERENCES households(household_id) ON DELETE SET NULL;

-- 3. 기존 기기 삭제 (세대 정보가 없는 기기)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'devices' AND column_name = 'household_id') THEN
    DELETE FROM devices WHERE household_id IS NULL AND type <> 'elevator';
    DELETE FROM devices WHERE type = 'elevator' AND home_id IS NULL;
  ELSE
    DELETE FROM devices;
  END IF;
END $$;

-- 4. 기기 → 세대 / 동 공용
ALTER TABLE devices ADD COLUMN IF NOT EXISTS household_id bigint REFERENCES households(household_id) ON DELETE CASCADE;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS dong varchar(4);
ALTER TABLE devices ADD COLUMN IF NOT EXISTS home_id varchar(20);
ALTER TABLE devices ALTER COLUMN dong SET NOT NULL;
ALTER TABLE devices ALTER COLUMN home_id SET NOT NULL;

-- 공용 엘리베이터는 주인이 없으므로 user_id 를 비울 수 있게 하고, 사용자를 지워도 기기는 남긴다
ALTER TABLE devices ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE devices DROP CONSTRAINT IF EXISTS devices_user_id_fkey;
ALTER TABLE devices ADD CONSTRAINT devices_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE SET NULL;

ALTER TABLE devices DROP CONSTRAINT IF EXISTS devices_owner_check;
ALTER TABLE devices ADD CONSTRAINT devices_owner_check CHECK (
    (type = 'elevator' AND household_id IS NULL) OR (type <> 'elevator' AND household_id IS NOT NULL));

CREATE INDEX IF NOT EXISTS idx_devices_household_type ON devices (household_id, type);
CREATE UNIQUE INDEX IF NOT EXISTS uq_devices_elevator_dong ON devices (dong) WHERE type = 'elevator';

COMMIT;

-- 결과 확인
SELECT (SELECT count(*) FROM households) AS households,
       (SELECT count(*) FROM users WHERE household_id IS NULL) AS users_without_household,
       (SELECT count(*) FROM devices) AS devices;
