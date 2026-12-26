-- 身份只保留一份，以 users 当前值为准。停用账号时仍要保留题目和审计关系。
CREATE TABLE users (
    user_id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE CHECK (length(trim(username)) BETWEEN 1 AND 64),
    display_name TEXT NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 80),
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'teacher', 'student')),
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 原始令牌只保存在浏览器 Cookie。每个浏览器各有一条会话，允许单独退出或整号撤销。
CREATE TABLE user_sessions (
    token_hash TEXT PRIMARY KEY NOT NULL CHECK (length(token_hash) = 64),
    user_id INTEGER NOT NULL REFERENCES users(user_id),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT
);
CREATE INDEX user_sessions_active ON user_sessions(user_id) WHERE revoked_at IS NULL;

-- 建号审计只记账号和当时的身份、状态，禁止记录密码、密码摘要或会话令牌。
CREATE TABLE user_admin_events (
    event_id INTEGER PRIMARY KEY,
    actor_id INTEGER NOT NULL REFERENCES users(user_id),
    target_id INTEGER NOT NULL REFERENCES users(user_id),
    action TEXT NOT NULL CHECK (action = 'create'),
    before_role TEXT,
    after_role TEXT NOT NULL,
    before_status TEXT,
    after_status TEXT NOT NULL,
    created_at TEXT NOT NULL
);
