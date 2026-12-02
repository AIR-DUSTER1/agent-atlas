-- 003_guest_password.sql — 访客临时密码到期时间
-- 临时密码用于给访客提供限时登录：到期后即使密码哈希仍在，登录也会拒绝。
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_expires_at timestamptz;
