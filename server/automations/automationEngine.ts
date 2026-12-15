import fs from 'node:fs';
import path from 'node:path';
import { STORAGE_PATHS, ensureStorageDirectories, getEastAfricaClock } from '../config/constants.ts';
import { getDb, getSystemConfig, logSecurityEvent, seedMenuMediaCollection, setSystemConfig } from '../db/database.ts';
import { decryptBuffer, decryptText, encryptBuffer, encryptText, resolveConfinedPath } from '../security/auth.ts';
import { realtimeHub } from '../realtime/wsHub.ts';

export interface MenuMediaItem {
  id: number;
  file_name: string;
  media_type: 'image' | 'gif' | 'video';
  mime_type: string;
  disk_path: string;
  enabled: number;
  sort_order: number;
  source_origin: string;
  created_at: string;
}

export interface RetainedMessageRecord {
  id: number;
  session_id: string;
  chat_jid: string;
  message_id: string;
  sender_jid: string;
  sender_name: string;
  message_type: string;
  text_content: string;
  is_encrypted: number;
  encrypted_payload: string;
  media_ref: string;
  media_mime: string;
  media_name: string;
  deleted_flag: number;
  restored_in_chat: number;
  deleted_at: string;
  expires_at: string;
  created_at: string;
}

export interface DecryptedRecoveredMessage {
  record: RetainedMessageRecord;
  textContent: string;
  mediaBuffer?: Buffer;
  mediaMime?: string;
  mediaName?: string;
}

// ---------------------------------------------------------------------------
// Rotating Menu Media Collection (Non-Destructive: preserves all legacy & attached photos)
// ---------------------------------------------------------------------------
export function listMenuMedia(): MenuMediaItem[] {
  seedMenuMediaCollection(getDb());
  return getDb()
    .prepare(`SELECT * FROM menu_media ORDER BY sort_order ASC, id ASC`)
    .all() as MenuMediaItem[];
}

export function getNextRotatingMenuMedia(): {
  item: MenuMediaItem | null;
  buffer: Buffer | null;
  totalAvailable: number;
} {
  const db = getDb();
  seedMenuMediaCollection(db);
  const enabledItems = db
    .prepare(`SELECT * FROM menu_media WHERE enabled = 1 ORDER BY sort_order ASC, id ASC`)
    .all() as MenuMediaItem[];

  if (enabledItems.length === 0) {
    return { item: null, buffer: null, totalAvailable: 0 };
  }

  let currentIdx = Math.max(0, Number(getSystemConfig('menu_rotation_index', '0')) || 0);
  if (currentIdx >= enabledItems.length) currentIdx = 0;

  // Try starting from currentIdx and wrap gracefully if any file was removed/corrupted
  for (let offset = 0; offset < enabledItems.length; offset++) {
    const idx = (currentIdx + offset) % enabledItems.length;
    const candidate = enabledItems[idx];
    if (candidate.disk_path && fs.existsSync(candidate.disk_path)) {
      try {
        const buffer = fs.readFileSync(candidate.disk_path);
        if (buffer.length > 0) {
          const nextIdx = (idx + 1) % enabledItems.length;
          setSystemConfig('menu_rotation_index', String(nextIdx));
          return {
            item: candidate,
            buffer,
            totalAvailable: enabledItems.length,
          };
        }
      } catch {
        // Continue to next valid media
      }
    }
  }

  return { item: null, buffer: null, totalAvailable: enabledItems.length };
}

export function toggleMenuMediaEnabled(id: number, enabled: boolean): void {
  getDb()
    .prepare(`UPDATE menu_media SET enabled = ? WHERE id = ?`)
    .run(enabled ? 1 : 0, id);
}

export function deleteMenuMediaById(id: number): boolean {
  const row = getDb().prepare(`SELECT * FROM menu_media WHERE id = ?`).get(id) as MenuMediaItem | undefined;
  if (!row) return false;
  getDb().prepare(`DELETE FROM menu_media WHERE id = ?`).run(id);
  if (row.source_origin === 'admin_upload' && fs.existsSync(row.disk_path)) {
    try {
      fs.unlinkSync(row.disk_path);
    } catch {
      // Ignore cleanup error
    }
  }
  return true;
}

export function reorderMenuMedia(orderedIds: number[]): void {
  const db = getDb();
  const stmt = db.prepare(`UPDATE menu_media SET sort_order = ? WHERE id = ?`);
  const tx = db.transaction(() => {
    orderedIds.forEach((id, idx) => stmt.run(idx, id));
  });
  tx();
}

export function resetMenuRotation(): void {
  setSystemConfig('menu_rotation_index', '0');
}

// ---------------------------------------------------------------------------
// Encrypted Anti-Delete Retention & Automatic Chat Recycle/Restore
// ---------------------------------------------------------------------------
export function retainIncomingMessage(params: {
  sessionId: string;
  chatJid: string;
  messageId: string;
  senderJid: string;
  senderName: string;
  messageType: string;
  textContent: string;
  mediaBuffer?: Buffer;
  mediaMime?: string;
  mediaName?: string;
}): void {
  try {
    ensureStorageDirectories();
    const retentionHours = Math.max(1, Number(getSystemConfig('antidelete_retention_hours', '48')) || 48);
    const expiresAt = new Date(Date.now() + retentionHours * 3_600_000).toISOString();

    const encryptedPayload = params.textContent ? encryptText(params.textContent) : '';
    let mediaRef = '';

    if (params.mediaBuffer && params.mediaBuffer.length > 0 && params.mediaBuffer.length <= 12 * 1024 * 1024) {
      const safeId = `${Date.now()}_${params.messageId.replace(/[^a-zA-Z0-9_-]/g, '')}.enc`;
      const target = resolveConfinedPath(STORAGE_PATHS.antiDeleteMediaDir, safeId);
      fs.writeFileSync(target, encryptBuffer(params.mediaBuffer));
      mediaRef = safeId;
    }

    getDb()
      .prepare(
        `INSERT OR IGNORE INTO retained_messages
         (session_id, chat_jid, message_id, sender_jid, sender_name, message_type, text_content, is_encrypted, encrypted_payload, media_ref, media_mime, media_name, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, '[Encrypted]', 1, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.sessionId,
        params.chatJid,
        params.messageId,
        params.senderJid,
        params.senderName,
        params.messageType,
        encryptedPayload,
        mediaRef,
        params.mediaMime || '',
        params.mediaName || '',
        expiresAt,
      );
  } catch {
    // Non-blocking retention
  }
}

export function recoverRetainedMessageById(
  sessionId: string,
  chatJid: string,
  messageId: string,
  markDeleted = true,
): DecryptedRecoveredMessage | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT * FROM retained_messages WHERE session_id = ? AND chat_jid = ? AND message_id = ? LIMIT 1`,
    )
    .get(sessionId, chatJid, messageId) as RetainedMessageRecord | undefined;

  if (!row) return null;

  if (markDeleted && row.deleted_flag === 0) {
    db.prepare(
      `UPDATE retained_messages SET deleted_flag = 1, deleted_at = datetime('now') WHERE id = ?`,
    ).run(row.id);
    row.deleted_flag = 1;
  }

  let textContent = row.text_content;
  if (row.is_encrypted && row.encrypted_payload) {
    try {
      textContent = decryptText(row.encrypted_payload);
    } catch {
      textContent = '[Unable to decrypt archived payload]';
    }
  }

  let mediaBuffer: Buffer | undefined;
  if (row.media_ref) {
    try {
      const target = resolveConfinedPath(STORAGE_PATHS.antiDeleteMediaDir, row.media_ref);
      if (fs.existsSync(target)) {
        mediaBuffer = decryptBuffer(fs.readFileSync(target));
      }
    } catch {
      mediaBuffer = undefined;
    }
  }

  realtimeHub.broadcastAdmin('antidelete:recovered', {
    id: row.id,
    chatJid: row.chat_jid,
    senderName: row.sender_name || row.sender_jid,
    messageType: row.message_type,
    hasMedia: Boolean(mediaBuffer),
    textPreview: textContent.slice(0, 120),
  });

  logSecurityEvent({
    level: 'INFO',
    eventType: 'ANTIDELETE_RECYCLED',
    actor: row.sender_jid,
    target: row.chat_jid,
    details: `Recycled deleted ${row.message_type} (${row.message_id})`,
  });

  return {
    record: row,
    textContent,
    mediaBuffer,
    mediaMime: row.media_mime || undefined,
    mediaName: row.media_name || undefined,
  };
}

export function markRecoveredMessageRestoredInChat(id: number): void {
  getDb().prepare(`UPDATE retained_messages SET restored_in_chat = 1 WHERE id = ?`).run(id);
}

export function listRecoveredMessagesDecrypted(limit = 40) {
  const rows = getDb()
    .prepare(`SELECT * FROM retained_messages WHERE deleted_flag = 1 ORDER BY id DESC LIMIT ?`)
    .all(limit) as RetainedMessageRecord[];

  return rows.map((row) => {
    let textContent = row.text_content;
    if (row.is_encrypted && row.encrypted_payload) {
      try {
        textContent = decryptText(row.encrypted_payload);
      } catch {
        textContent = '[Encrypted]';
      }
    }
    return {
      ...row,
      text_content: textContent,
      has_media: Boolean(row.media_ref),
    };
  });
}

export function purgeExpiredRetainedMessages(): number {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const expired = db
    .prepare(`SELECT id, media_ref FROM retained_messages WHERE expires_at != '' AND expires_at < ?`)
    .all(nowIso) as Array<{ id: number; media_ref: string }>;

  for (const row of expired) {
    if (row.media_ref) {
      try {
        const target = resolveConfinedPath(STORAGE_PATHS.antiDeleteMediaDir, row.media_ref);
        if (fs.existsSync(target)) fs.unlinkSync(target);
      } catch {
        // Ignore cleanup failure
      }
    }
  }
  const res = db
    .prepare(`DELETE FROM retained_messages WHERE expires_at != '' AND expires_at < ?`)
    .run(nowIso);
  return res.changes;
}

export function buildAntiDeleteRestoreBox(recovered: DecryptedRecoveredMessage): string {
  const clock = getEastAfricaClock();
  const senderLabel = recovered.record.sender_name || recovered.record.sender_jid.split('@')[0];
  const body =
    recovered.textContent && recovered.textContent !== '[Encrypted]'
      ? recovered.textContent
      : `[${recovered.record.message_type.toUpperCase()} MEDIA RECOVERED]`;

  return [
    `╭━━━〔 BWD-XMD ANTI-DELETE 〕━━━╮`,
    `┃ ♻️ DELETED MESSAGE RESTORED`,
    `┃ 👤 SENDER: ${senderLabel}`,
    `┃ 📦 TYPE: ${recovered.record.message_type.toUpperCase()}`,
    `┃ 🕒 RECYCLED: ${clock.isoEAT}`,
    `╰━━━━━━━━━━━━━━━━━━━━━━━━━━╯`,
    ``,
    body,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Group Settings & Automations
// ---------------------------------------------------------------------------
export function getGroupSettings(chatJid: string) {
  const db = getDb();
  db.prepare(`INSERT OR IGNORE INTO group_settings (chat_jid) VALUES (?)`).run(chatJid);
  return db.prepare(`SELECT * FROM group_settings WHERE chat_jid = ?`).get(chatJid) as {
    chat_jid: string;
    antilink_enabled: number;
    antilink_action: string;
    welcome_enabled: number;
    goodbye_enabled: number;
    antidelete_enabled: number;
    mute_all: number;
  };
}

export function updateGroupSetting(
  chatJid: string,
  field: 'antilink_enabled' | 'welcome_enabled' | 'goodbye_enabled' | 'antidelete_enabled' | 'mute_all',
  value: boolean,
): void {
  getGroupSettings(chatJid);
  const allowed = new Set([
    'antilink_enabled',
    'welcome_enabled',
    'goodbye_enabled',
    'antidelete_enabled',
    'mute_all',
  ]);
  if (!allowed.has(field)) return;
  getDb()
    .prepare(`UPDATE group_settings SET ${field} = ?, updated_at = datetime('now') WHERE chat_jid = ?`)
    .run(value ? 1 : 0, chatJid);
}
