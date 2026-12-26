-- 题包按原始 ZIP 的 SHA-256 复用，文件只放在私有 packages 目录。
-- metadata_json 保留原始 tests 顺序及分值，教师改题面时不复制或改写这些数据。
CREATE TABLE problem_packages (
    sha256 TEXT PRIMARY KEY NOT NULL
        CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
    metadata_json TEXT NOT NULL,
    time_limit_ms INTEGER NOT NULL CHECK (time_limit_ms > 0),
    memory_limit_mib INTEGER NOT NULL CHECK (memory_limit_mib > 0),
    test_count INTEGER NOT NULL CHECK (test_count > 0)
);

CREATE TABLE problems (
    problem_id INTEGER PRIMARY KEY AUTOINCREMENT,
    teacher_id INTEGER NOT NULL REFERENCES users(user_id),
    problem_type TEXT NOT NULL DEFAULT 'default' CHECK (problem_type = 'default'),
    state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'published', 'withdrawn')),
    published_version INTEGER,
    updated_at TEXT NOT NULL,
    CHECK ((state = 'published') = (published_version IS NOT NULL)),
    -- 用题号和版本号一起约束，不能让本题的公开指针指向另一题的 V1。
    FOREIGN KEY (problem_id, published_version) REFERENCES problem_versions(problem_id, version)
);

-- 延续界面沿用的四位题号，首道真实题目从 1001 开始。
INSERT INTO sqlite_sequence (name, seq) VALUES ('problems', 1000);

CREATE TABLE problem_versions (
    problem_id INTEGER NOT NULL REFERENCES problems(problem_id),
    version INTEGER NOT NULL CHECK (version > 0),
    title TEXT NOT NULL CHECK (length(trim(title)) > 0),
    statement TEXT NOT NULL CHECK (length(statement) > 0),
    package_sha256 TEXT NOT NULL REFERENCES problem_packages(sha256),
    created_at TEXT NOT NULL,
    PRIMARY KEY (problem_id, version)
);

CREATE INDEX problems_by_teacher ON problems(teacher_id, updated_at DESC, problem_id DESC);
CREATE INDEX problems_by_state ON problems(state, problem_id);
