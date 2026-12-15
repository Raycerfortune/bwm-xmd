import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  BOT_IDENTITY,
  STORAGE_PATHS,
  ensureStorageDirectories,
  normalizePhoneDigits,
} from '../config/constants.ts';

let dbInstance: Database.Database | null = null;

export function getDb(): Database.Database {
  if (dbInstance) return dbInstance;
  ensureStorageDirectories();

  const db = new Database(STORAGE_PATHS.dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('OWNER', 'ADMIN')),
      email TEXT NOT NULL DEFAULT '',
      phone_intl TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL DEFAULT '',
      owner_locked INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS admin_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_hash TEXT NOT NULL UNIQUE,
      admin_id INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (admin_id) REFERENCES admin_accounts(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS admin_otp_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id INTEGER NOT NULL,
      code_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (admin_id) REFERENCES admin_accounts(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS whatsapp_sessions (
      session_id TEXT PRIMARY KEY,
      session_name TEXT NOT NULL,
      phone_number TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL DEFAULT '',
      paired_user_jid TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'DISCONNECTED',
      auto_reconnect INTEGER NOT NULL DEFAULT 1,
      last_error TEXT NOT NULL DEFAULT '',
      last_connected_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS menu_media (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_name TEXT NOT NULL UNIQUE,
      media_type TEXT NOT NULL CHECK(media_type IN ('image', 'gif', 'video')),
      mime_type TEXT NOT NULL,
      disk_path TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      source_origin TEXT NOT NULL DEFAULT 'legacy',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS welcome_deliveries (
      user_jid TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      phone_number TEXT NOT NULL DEFAULT '',
      text_sent INTEGER NOT NULL DEFAULT 0,
      voice_sent INTEGER NOT NULL DEFAULT 0,
      channel_followed INTEGER NOT NULL DEFAULT 0,
      sent_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS bot_updates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      version TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      message_body TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'GEORGE BUSH',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS update_dm_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      update_version TEXT NOT NULL,
      user_jid TEXT NOT NULL,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'SENT',
      delivered_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(update_version, user_jid)
    );

    CREATE TABLE IF NOT EXISTS download_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_url TEXT NOT NULL,
      source_type TEXT NOT NULL,
      file_name TEXT NOT NULL DEFAULT '',
      mime_type TEXT NOT NULL DEFAULT '',
      file_size_bytes INTEGER NOT NULL DEFAULT 0,
      sha256_hash TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'PENDING',
      progress_pct INTEGER NOT NULL DEFAULT 0,
      local_path TEXT NOT NULL DEFAULT '',
      external_url TEXT NOT NULL DEFAULT '',
      error_message TEXT NOT NULL DEFAULT '',
      trust_warning TEXT NOT NULL DEFAULT '',
      requested_by TEXT NOT NULL DEFAULT '',
      adapter_name TEXT NOT NULL DEFAULT '',
      original_title TEXT NOT NULL DEFAULT '',
      whatsapp_sent INTEGER NOT NULL DEFAULT 0,
      duration_sec REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS retained_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      chat_jid TEXT NOT NULL,
      message_id TEXT NOT NULL,
      sender_jid TEXT NOT NULL,
      sender_name TEXT NOT NULL DEFAULT '',
      message_type TEXT NOT NULL DEFAULT 'text',
      text_content TEXT NOT NULL DEFAULT '',
      is_encrypted INTEGER NOT NULL DEFAULT 1,
      encrypted_payload TEXT NOT NULL DEFAULT '',
      media_ref TEXT NOT NULL DEFAULT '',
      media_mime TEXT NOT NULL DEFAULT '',
      media_name TEXT NOT NULL DEFAULT '',
      deleted_flag INTEGER NOT NULL DEFAULT 0,
      restored_in_chat INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT NOT NULL DEFAULT '',
      expires_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, chat_jid, message_id)
    );

    CREATE TABLE IF NOT EXISTS system_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS group_settings (
      chat_jid TEXT PRIMARY KEY,
      antilink_enabled INTEGER NOT NULL DEFAULT 0,
      antilink_action TEXT NOT NULL DEFAULT 'delete',
      welcome_enabled INTEGER NOT NULL DEFAULT 1,
      goodbye_enabled INTEGER NOT NULL DEFAULT 1,
      antidelete_enabled INTEGER NOT NULL DEFAULT 1,
      mute_all INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS security_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL DEFAULT 'INFO',
      event_type TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT '',
      target TEXT NOT NULL DEFAULT '',
      details TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS command_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      sender_jid TEXT NOT NULL,
      sender_role TEXT NOT NULL DEFAULT 'USER',
      chat_jid TEXT NOT NULL,
      command_name TEXT NOT NULL,
      args TEXT NOT NULL DEFAULT '',
      success INTEGER NOT NULL DEFAULT 1,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS ai_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_jid TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS automation_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      trigger_keyword TEXT NOT NULL,
      reply_text TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL DEFAULT 'primary',
      chat_jid TEXT NOT NULL,
      message_text TEXT NOT NULL,
      run_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS user_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      owner_jid TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  dbInstance = db;
  seedDefaults(db);
  return db;
}

function seedDefaults(db: Database.Database): void {
  // 1. Seed verified Owner & Second Admin identities (without default plaintext passwords)
  db.prepare(
    `INSERT OR IGNORE INTO admin_accounts (name, role, email, phone_intl, password_hash, owner_locked, is_active)
     VALUES (?, 'OWNER', ?, ?, '', 0, 1)`,
  ).run(BOT_IDENTITY.owner.name, BOT_IDENTITY.owner.email, BOT_IDENTITY.owner.phoneIntl);

  db.prepare(
    `INSERT OR IGNORE INTO admin_accounts (name, role, email, phone_intl, password_hash, owner_locked, is_active)
     VALUES (?, 'ADMIN', '', ?, '', 0, 1)`,
  ).run(BOT_IDENTITY.secondAdmin.name, BOT_IDENTITY.secondAdmin.phoneIntl);

  // 2. Seed system defaults cleanly
  const defaultConfigs: Array<[string, string]> = [
    ['prefix', '.'],
    ['bot_mode', 'public'],
    ['auto_react', 'false'],
    ['auto_read', 'false'],
    ['auto_typing', 'true'],
    ['auto_recording', 'true'],
    ['auto_status_view', 'true'],
    ['antidelete_global', 'true'],
    ['antidelete_restore_in_chat', 'true'],
    ['antidelete_alert_owner', 'true'],
    ['antidelete_retention_hours', '48'],
    ['welcome_dm_enabled', 'true'],
    ['welcome_voice_enabled', 'true'],
    ['welcome_channel_follow', 'true'],
    ['welcome_audio_custom_path', ''],
    ['update_dm_enabled', 'true'],
    ['voice_assistant_auto_reply', 'true'],
    ['voice_assistant_voice', 'Charon'],
    ['downloads_enabled', 'true'],
    ['downloads_max_size_mb', '64'],
    ['downloads_allowed_sources', 'all'],
    ['downloads_max_concurrent', '3'],
    ['menu_rotation_index', '0'],
  ];

  const insertCfg = db.prepare(`INSERT OR IGNORE INTO system_config (key, value) VALUES (?, ?)`);
  for (const [k, v] of defaultConfigs) {
    insertCfg.run(k, v);
  }

  // 3. Seed current release update row (so new paired numbers or newly upgraded boots receive update DM once)
  db.prepare(
    `INSERT OR IGNORE INTO bot_updates (version, title, message_body, created_by)
     VALUES (?, ?, ?, ?)`,
  ).run(
    BOT_IDENTITY.updateVersion,
    `BWD-XMD CORE UPGRADE ${BOT_IDENTITY.updateVersion}`,
    BOT_IDENTITY.updateSummary,
    BOT_IDENTITY.owner.name,
  );

  // 4. Non-destructively register ALL existing menu photos AND newly attached PNGs from public/assets/aistudio
  seedMenuMediaCollection(db);

  // 5. Ensure primary session + discover any existing persisted Baileys session folders on disk
  db.prepare(
    `INSERT OR IGNORE INTO whatsapp_sessions (session_id, session_name, phone_number, status, auto_reconnect)
     VALUES ('primary', 'BWD-XMD Main Node', ?, 'DISCONNECTED', 1)`,
  ).run(`+${BOT_IDENTITY.owner.phoneIntl}`);

  try {
    if (fs.existsSync(STORAGE_PATHS.baileysSessionsDir)) {
      const dirs = fs.readdirSync(STORAGE_PATHS.baileysSessionsDir);
      for (const dirName of dirs) {
        const fullDir = path.join(STORAGE_PATHS.baileysSessionsDir, dirName);
        if (!fs.statSync(fullDir).isDirectory()) continue;
        const hasCreds = fs.existsSync(path.join(fullDir, 'creds.json'));
        if (!hasCreds && dirName !== 'primary') continue;

        const digits =
          dirName === 'primary'
            ? BOT_IDENTITY.owner.phoneIntl
            : normalizePhoneDigits(dirName.replace(/^num_/, ''));
        const label =
          dirName === 'primary'
            ? 'BWD-XMD Main Node'
            : digits
              ? `BWD-XMD (+${digits})`
              : `BWD-XMD (${dirName})`;
        db.prepare(
          `INSERT OR IGNORE INTO whatsapp_sessions (session_id, session_name, phone_number, status, auto_reconnect)
           VALUES (?, ?, ?, 'DISCONNECTED', 1)`,
        ).run(dirName, label, digits ? `+${digits}` : '');
        // Enforce auto_reconnect = 1 for permanent connection recovery
        db.prepare(`UPDATE whatsapp_sessions SET auto_reconnect = 1 WHERE session_id = ?`).run(dirName);
      }
    }
  } catch {
    // Ignore directory discovery errors on clean first boot
  }
}

export function seedMenuMediaCollection(db: Database.Database): void {
  const getMaxOrder = () => {
    const row = db.prepare(`SELECT COALESCE(MAX(sort_order), -1) as max_ord FROM menu_media`).get() as {
      max_ord: number;
    };
    return Number(row?.max_ord ?? -1);
  };

  let nextOrder = getMaxOrder() + 1;
  const insertMedia = db.prepare(
    `INSERT OR IGNORE INTO menu_media (file_name, media_type, mime_type, disk_path, enabled, sort_order, source_origin)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
  );

  const registerFromDir = (dirPath: string, origin: string) => {
    if (!fs.existsSync(dirPath)) return;
    const files = fs.readdirSync(dirPath).sort();
    for (const file of files) {
      const full = path.join(dirPath, file);
      if (!fs.statSync(full).isFile()) continue;
      const ext = path.extname(file).toLowerCase();
      if (!['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4'].includes(ext)) continue;

      const mediaType: 'image' | 'gif' | 'video' =
        ext === '.gif' ? 'gif' : ext === '.mp4' ? 'video' : 'image';
      const mimeType =
        ext === '.png'
          ? 'image/png'
          : ext === '.gif'
            ? 'image/gif'
            : ext === '.mp4'
              ? 'video/mp4'
              : ext === '.webp'
                ? 'image/webp'
                : 'image/jpeg';

      const info = insertMedia.run(file, mediaType, mimeType, full, nextOrder, origin);
      if (info.changes > 0) nextOrder++;
    }
  };

  // Preserve existing legacy menu media + earlier attachments first, then ADD new attachments without deleting existing ones
  registerFromDir(STORAGE_PATHS.publicLegacyMenuDir, 'legacy_preserved');
  registerFromDir(STORAGE_PATHS.publicAistudioDir, 'attached_batch');
  registerFromDir(STORAGE_PATHS.menuMediaDir, 'admin_upload');
}

export function getSystemConfig(key: string, fallback = ''): string {
  const row = getDb().prepare(`SELECT value FROM system_config WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  return row ? row.value : fallback;
}

export function setSystemConfig(key: string, value: string): void {
  getDb()
    .prepare(
      `INSERT INTO system_config (key, value, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    )
    .run(key, value);
}

export function logSecurityEvent(params: {
  level?: 'INFO' | 'WARN' | 'ERROR';
  eventType: string;
  actor?: string;
  target?: string;
  details?: string;
}): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO security_events (level, event_type, actor, target, details)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        params.level || 'INFO',
        params.eventType,
        params.actor || 'system',
        params.target || '',
        params.details || '',
      );
  } catch {
    // Non-fatal logging failure
  }
}
