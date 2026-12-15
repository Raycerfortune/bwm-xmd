import { BOT_IDENTITY, getEastAfricaClock } from '../config/constants.ts';
import { getDb, getSystemConfig, logSecurityEvent } from '../db/database.ts';
import { realtimeHub } from '../realtime/wsHub.ts';

export interface BotUpdateRecord {
  id: number;
  version: string;
  title: string;
  message_body: string;
  created_by: string;
  created_at: string;
}

export function getLatestBotUpdate(): BotUpdateRecord | null {
  const row = getDb()
    .prepare(`SELECT * FROM bot_updates ORDER BY id DESC LIMIT 1`)
    .get() as BotUpdateRecord | undefined;
  return row || null;
}

export function listBotUpdates(limit = 20): BotUpdateRecord[] {
  return getDb()
    .prepare(`SELECT * FROM bot_updates ORDER BY id DESC LIMIT ?`)
    .all(limit) as BotUpdateRecord[];
}

export function createBotUpdate(params: {
  version?: string;
  title: string;
  messageBody: string;
  createdBy: string;
}): BotUpdateRecord {
  const version =
    (params.version || '').trim() ||
    `upd-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
  const db = getDb();
  db.prepare(
    `INSERT INTO bot_updates (version, title, message_body, created_by)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(version) DO UPDATE SET
       title = excluded.title,
       message_body = excluded.message_body,
       created_by = excluded.created_by`,
  ).run(version, params.title.trim(), params.messageBody.trim(), params.createdBy);

  const created = db.prepare(`SELECT * FROM bot_updates WHERE version = ?`).get(version) as BotUpdateRecord;
  logSecurityEvent({
    level: 'INFO',
    eventType: 'SYSTEM_UPDATE_PUBLISHED',
    actor: params.createdBy,
    target: version,
    details: params.title,
  });
  realtimeHub.broadcastAdmin('updates:published', created);
  return created;
}

export function hasUpdateBeenDeliveredToUser(updateVersion: string, userJid: string): boolean {
  const cleanJid = userJid.split(':')[0];
  const row = getDb()
    .prepare(
      `SELECT id FROM update_dm_deliveries WHERE update_version = ? AND (user_jid = ? OR user_jid = ?) LIMIT 1`,
    )
    .get(updateVersion, userJid, cleanJid);
  return Boolean(row);
}

export function recordUpdateDmDelivery(params: {
  updateVersion: string;
  userJid: string;
  sessionId: string;
  status?: string;
}): void {
  const cleanJid = params.userJid.split(':')[0];
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO update_dm_deliveries (update_version, user_jid, session_id, status)
       VALUES (?, ?, ?, ?)`,
    )
    .run(params.updateVersion, cleanJid, params.sessionId, params.status || 'SENT');
}

export function buildUpdateDmMessage(update: BotUpdateRecord): string {
  const clock = getEastAfricaClock();
  return [
    `╭━━━〔 ${BOT_IDENTITY.botName} SYSTEM UPDATE 〕━━━╮`,
    `┃ 🚀 *${update.title}*`,
    `┃ 🏷️ VERSION: ${update.version}`,
    `┃ 🕒 SENT: ${clock.isoEAT}`,
    `┃ 👑 BY: ${update.created_by}`,
    `╰━━━━━━━━━━━━━━━━━━━━━━━━━━╯`,
    ``,
    update.message_body,
    ``,
    `_Automatic update notice delivered to your paired BWD-XMD number DM._`,
  ].join('\n');
}

export function isAutoUpdateDmEnabled(): boolean {
  return getSystemConfig('update_dm_enabled', 'true') !== 'false';
}

export function getUpdateDeliveryStats() {
  const db = getDb();
  const updates = listBotUpdates(10);
  const deliveries = db
    .prepare(`SELECT * FROM update_dm_deliveries ORDER BY id DESC LIMIT 50`)
    .all();
  return {
    enabled: isAutoUpdateDmEnabled(),
    latest: updates[0] || null,
    updates,
    recentDeliveries: deliveries,
  };
}
