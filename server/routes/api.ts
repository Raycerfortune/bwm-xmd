import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Router } from 'express';
import multer from 'multer';
import {
  BOT_IDENTITY,
  MAX_PAIRING_SESSIONS,
  STORAGE_PATHS,
  ensureStorageDirectories,
  getEastAfricaClock,
  normalizePhoneDigits,
} from '../config/constants.ts';
import { getDb, getSystemConfig, logSecurityEvent, seedMenuMediaCollection, setSystemConfig } from '../db/database.ts';
import {
  authenticateAdminCredentials,
  claimInitialOwnerPassword,
  clearPermanentSessionCookie,
  createPermanentAdminSession,
  extractRequestToken,
  hashPassword,
  isEnvOwnerPasscodeConfigured,
  isOwnerClaimed,
  requireAdminAuth,
  requireOwnerAuth,
  resolveConfinedPath,
  revokeSessionToken,
  setPermanentSessionCookie,
  verifyPasswordHash,
  verifySessionToken,
} from '../security/auth.ts';
import { whatsappManager } from '../whatsapp/baileysEngine.ts';
import {
  deleteMenuMediaById,
  listMenuMedia,
  listRecoveredMessagesDecrypted,
  reorderMenuMedia,
  resetMenuRotation,
  toggleMenuMediaEnabled,
} from '../automations/automationEngine.ts';
import {
  downloadExactMediaByInput,
  getDownloadStatsSummary,
  markDownloadWhatsAppDispatched,
} from '../downloads/downloadEngine.ts';
import { createBotUpdate, getUpdateDeliveryStats } from '../whatsapp/updateNotifier.ts';
import { runVoiceAssistantTurn } from '../ai/geminiService.ts';
import { getMenuSummaryMeta, listRegisteredCommands } from '../commands/registry.ts';

ensureStorageDirectories();

const uploadStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    ensureStorageDirectories();
    cb(null, STORAGE_PATHS.menuMediaDir);
  },
  filename: (_req, file, cb) => {
    const clean = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 72);
    cb(null, `${Date.now()}_${clean}`);
  },
});

const uploadMenuMedia = multer({
  storage: uploadStorage,
  limits: { fileSize: 25 * 1024 * 1024 },
});

export function createApiRouter(): Router {
  const router = express.Router();

  // -------------------------------------------------------------------------
  // Public Identity & Auth Gate Status (NO pairing portal, QR, or sessions exposed!)
  // -------------------------------------------------------------------------
  router.get('/public/auth-status', (req, res) => {
    const token = extractRequestToken(req);
    const admin = verifySessionToken(token);
    res.json({
      identity: {
        botName: BOT_IDENTITY.botName,
        aiBrainName: BOT_IDENTITY.aiBrainName,
        tagline: BOT_IDENTITY.tagline,
        welcomeTitle: BOT_IDENTITY.welcomeTitle,
        welcomeSubtitle: BOT_IDENTITY.welcomeSubtitle,
        creditLine: BOT_IDENTITY.creditLine,
        ownerName: BOT_IDENTITY.owner.name,
        secondAdminName: BOT_IDENTITY.secondAdmin.name,
      },
      clock: getEastAfricaClock(),
      ownerClaimed: isOwnerClaimed(),
      envPasscodeActive: isEnvOwnerPasscodeConfigured(),
      authenticated: Boolean(admin),
      admin: admin ? { id: admin.id, name: admin.name, role: admin.role, email: admin.email, phone: admin.phone } : null,
    });
  });

  // -------------------------------------------------------------------------
  // Owner-Locked Initialization & Permanent Admin Sign-In
  // -------------------------------------------------------------------------
  router.post('/auth/claim-owner', (req, res) => {
    try {
      const { ownerEmail, ownerPhone, password } = req.body as {
        ownerEmail?: string;
        ownerPhone?: string;
        password?: string;
      };
      const owner = claimInitialOwnerPassword({
        ownerEmail: ownerEmail || '',
        ownerPhone: ownerPhone || '',
        password: password || '',
      });
      const session = createPermanentAdminSession(owner);
      setPermanentSessionCookie(res, session.token, req);
      res.json({
        authenticated: true,
        admin: owner,
        token: session.token,
        expiresAt: session.expiresAt,
      });
    } catch (err) {
      res.status(403).json({ error: err instanceof Error ? err.message : 'Unable to initialize Owner lock.' });
    }
  });

  router.post('/auth/login', (req, res) => {
    try {
      const { identifier, password } = req.body as { identifier?: string; password?: string };
      const admin = authenticateAdminCredentials({
        identifier: identifier || '',
        password: password || '',
      });
      const session = createPermanentAdminSession(admin);
      setPermanentSessionCookie(res, session.token, req);
      logSecurityEvent({
        level: 'INFO',
        eventType: 'ADMIN_SIGN_IN',
        actor: admin.name,
        target: admin.role,
        details: 'Permanent 365-day admin session issued.',
      });
      res.json({
        authenticated: true,
        admin,
        token: session.token,
        expiresAt: session.expiresAt,
      });
    } catch (err) {
      res.status(401).json({ error: err instanceof Error ? err.message : 'Invalid credentials.' });
    }
  });

  router.post('/auth/request-otp', async (req, res) => {
    try {
      const { identifier } = req.body as { identifier?: string };
      const cleanDigits = normalizePhoneDigits(identifier || '');
      const lower = (identifier || '').trim().toLowerCase();
      const db = getDb();
      const admin = db
        .prepare(
          `SELECT id, name, role, email, phone_intl
           FROM admin_accounts
           WHERE is_active = 1 AND (phone_intl = ? OR LOWER(email) = ?) LIMIT 1`,
        )
        .get(cleanDigits, lower) as
        | { id: number; name: string; role: 'OWNER' | 'ADMIN'; email: string; phone_intl: string }
        | undefined;

      if (!admin) {
        res.status(403).json({ error: 'Only registered Owner and Admin phones can request login OTPs.' });
        return;
      }

      const otp = String(crypto.randomInt(100000, 999999));
      const otpHash = hashPassword(otp);
      const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();

      db.prepare(`INSERT INTO admin_otp_codes (admin_id, code_hash, expires_at) VALUES (?, ?, ?)`).run(
        admin.id,
        otpHash,
        expiresAt,
      );

      const sent = await whatsappManager.sendAdminOtpViaWhatsApp(admin.phone_intl, otp);
      if (!sent) {
        res.status(503).json({
          error: 'No WhatsApp bot node is currently connected to deliver an OTP. Sign in with your Admin Passcode.',
        });
        return;
      }
      res.json({ sent: true, message: `Verification code sent to ${admin.name}'s WhatsApp DM.` });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'OTP delivery failed.' });
    }
  });

  router.post('/auth/verify-otp', (req, res) => {
    try {
      const { identifier, code } = req.body as { identifier?: string; code?: string };
      const cleanDigits = normalizePhoneDigits(identifier || '');
      const lower = (identifier || '').trim().toLowerCase();
      const db = getDb();

      const admin = db
        .prepare(
          `SELECT id, name, role, email, phone_intl FROM admin_accounts
           WHERE is_active = 1 AND (phone_intl = ? OR LOWER(email) = ?) LIMIT 1`,
        )
        .get(cleanDigits, lower) as
        | { id: number; name: string; role: 'OWNER' | 'ADMIN'; email: string; phone_intl: string }
        | undefined;

      if (!admin || !code?.trim()) {
        res.status(401).json({ error: 'Invalid OTP request.' });
        return;
      }

      const otpRow = db
        .prepare(
          `SELECT id, code_hash, expires_at FROM admin_otp_codes
           WHERE admin_id = ? AND used = 0 ORDER BY id DESC LIMIT 1`,
        )
        .get(admin.id) as { id: number; code_hash: string; expires_at: string } | undefined;

      if (!otpRow || new Date(otpRow.expires_at).getTime() <= Date.now()) {
        res.status(401).json({ error: 'OTP expired. Request a new code.' });
        return;
      }
      if (!verifyPasswordHash(code.trim(), otpRow.code_hash)) {
        res.status(401).json({ error: 'Incorrect WhatsApp verification code.' });
        return;
      }

      db.prepare(`UPDATE admin_otp_codes SET used = 1 WHERE id = ?`).run(otpRow.id);
      const session = createPermanentAdminSession({
        id: admin.id,
        name: admin.name,
        role: admin.role,
        email: admin.email,
        phone: admin.phone_intl,
      });
      setPermanentSessionCookie(res, session.token, req);
      res.json({
        authenticated: true,
        admin: { id: admin.id, name: admin.name, role: admin.role, email: admin.email, phone: admin.phone_intl },
        token: session.token,
        expiresAt: session.expiresAt,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'OTP verification failed.' });
    }
  });

  router.post('/auth/logout', (req, res) => {
    const token = extractRequestToken(req);
    if (token) revokeSessionToken(token);
    clearPermanentSessionCookie(res, req);
    res.json({ ok: true });
  });

  // -------------------------------------------------------------------------
  // Everything Below Requires Verified Owner or Admin Authentication
  // -------------------------------------------------------------------------
  router.get('/admin/overview', requireAdminAuth, (req, res) => {
    const db = getDb();
    const sessions = whatsappManager.listSessionSnapshots();
    const capacity = whatsappManager.getCapacitySummary();
    const menuMedia = listMenuMedia();
    const downloads = db.prepare(`SELECT * FROM download_records ORDER BY id DESC LIMIT 25`).all();
    const recovered = listRecoveredMessagesDecrypted(25);
    const updates = getUpdateDeliveryStats();
    const logs = db.prepare(`SELECT * FROM command_logs ORDER BY id DESC LIMIT 30`).all();
    const security = db.prepare(`SELECT * FROM security_events ORDER BY id DESC LIMIT 30`).all();
    const admins = db
      .prepare(`SELECT id, name, role, email, phone_intl, owner_locked, is_active, created_at FROM admin_accounts`)
      .all();

    const menuMeta = getMenuSummaryMeta();

    res.json({
      admin: req.admin,
      identity: BOT_IDENTITY,
      clock: getEastAfricaClock(),
      activePrefix: getSystemConfig('prefix', '.'),
      botMode: getSystemConfig('bot_mode', 'public'),
      totalCommands: menuMeta.totalCommands,
      totalCategories: menuMeta.totalCategories,
      categories: menuMeta.categories,
      commands: listRegisteredCommands(),
      sessions,
      capacity,
      menuMediaCount: menuMedia.length,
      menuMediaEnabledCount: menuMedia.filter((m) => m.enabled === 1).length,
      menuMedia,
      downloads,
      downloadStats: getDownloadStatsSummary(),
      recoveredMessages: recovered,
      updates,
      commandLogs: logs,
      securityEvents: security,
      admins,
      config: {
        antideleteGlobal: getSystemConfig('antidelete_global', 'true') === 'true',
        antideleteRestoreInChat: getSystemConfig('antidelete_restore_in_chat', 'true') === 'true',
        antideleteAlertOwner: getSystemConfig('antidelete_alert_owner', 'true') === 'true',
        voiceAssistantAutoReply: getSystemConfig('voice_assistant_auto_reply', 'true') === 'true',
        voiceAssistantVoice: getSystemConfig('voice_assistant_voice', 'Charon'),
        autoTyping: getSystemConfig('auto_typing', 'true') !== 'false',
        autoRecording: getSystemConfig('auto_recording', 'true') !== 'false',
        updateDmEnabled: getSystemConfig('update_dm_enabled', 'true') === 'true',
        downloadsEnabled: getSystemConfig('downloads_enabled', 'true') === 'true',
        downloadsMaxMb: Number(getSystemConfig('downloads_max_size_mb', '64')) || 64,
      },
    });
  });

  // WhatsApp Pairing & Permanent Multi-Session Management (100 Slots — Admins Only!)
  router.post('/admin/pairing/start', requireAdminAuth, async (req, res) => {
    try {
      const { phoneNumber, method } = req.body as { phoneNumber?: string; method?: 'code' | 'qr' };
      const snap = await whatsappManager.startPairingSession({
        phoneNumber,
        method: method === 'qr' ? 'qr' : 'code',
        requestedBy: req.admin!.name,
      });
      res.json({ session: snap, capacity: whatsappManager.getCapacitySummary() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to start pairing.' });
    }
  });

  router.post('/admin/sessions/:sessionId/reconnect', requireAdminAuth, async (req, res) => {
    try {
      const sessionId = req.params.sessionId;
      getDb().prepare(`UPDATE whatsapp_sessions SET auto_reconnect = 1 WHERE session_id = ?`).run(sessionId);
      await whatsappManager.connectExistingSession(sessionId);
      res.json({ ok: true, sessions: whatsappManager.listSessionSnapshots() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Reconnect failed.' });
    }
  });

  router.post('/admin/sessions/:sessionId/disconnect', requireAdminAuth, async (req, res) => {
    try {
      await whatsappManager.disconnectAndUnpair(req.params.sessionId, req.admin!.name);
      res.json({ ok: true, sessions: whatsappManager.listSessionSnapshots() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Disconnect failed.' });
    }
  });

  // Update Auto-DM Broadcaster
  router.post('/admin/updates/broadcast', requireAdminAuth, async (req, res) => {
    try {
      const { title, messageBody, version } = req.body as {
        title?: string;
        messageBody?: string;
        version?: string;
      };
      if (!messageBody?.trim()) {
        res.status(400).json({ error: 'Update message body is required.' });
        return;
      }
      const update = createBotUpdate({
        version,
        title: title?.trim() || `${BOT_IDENTITY.botName} SYSTEM UPDATE`,
        messageBody: messageBody.trim(),
        createdBy: req.admin!.name,
      });
      const delivery = await whatsappManager.broadcastUpdateToAllConnectedSessions(update);
      res.json({ update, delivery, stats: getUpdateDeliveryStats() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Update broadcast failed.' });
    }
  });

  // Direct Media Downloader Execution (Web Admin Trigger)
  router.post('/admin/downloads/run', requireAdminAuth, async (req, res) => {
    try {
      const { input, mode, preferredSource } = req.body as {
        input?: string;
        mode?: 'auto' | 'video' | 'audio' | 'image' | 'gif' | 'document' | 'apk';
        preferredSource?: string;
      };
      if (!input?.trim()) {
        res.status(400).json({ error: 'Provide a URL or media search query.' });
        return;
      }
      const prepared = await downloadExactMediaByInput({
        input: input.trim(),
        requestedMode: mode || 'auto',
        preferredSource: preferredSource || 'auto',
        requestedBy: req.admin!.name,
      });
      markDownloadWhatsAppDispatched(prepared.record.id);
      res.json({
        record: prepared.record,
        downloadUrl: `/api/admin/downloads/file/${encodeURIComponent(path.basename(prepared.whatsappMedia.diskPath))}`,
        media: prepared.whatsappMedia,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Download failed.' });
    }
  });

  router.get('/admin/downloads/file/:fileName', requireAdminAuth, (req, res) => {
    try {
      const target = resolveConfinedPath(STORAGE_PATHS.downloadDir, req.params.fileName);
      if (!fs.existsSync(target)) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }
      res.sendFile(target);
    } catch (err) {
      res.status(403).json({ error: err instanceof Error ? err.message : 'Access denied.' });
    }
  });

  // Menu Media Vault Management (Non-destructive 19+ rotating media)
  router.get('/admin/menu-media/preview/:id', requireAdminAuth, (req, res) => {
    const row = getDb()
      .prepare(`SELECT * FROM menu_media WHERE id = ?`)
      .get(Number(req.params.id)) as { disk_path: string; mime_type: string } | undefined;
    if (!row || !fs.existsSync(row.disk_path)) {
      res.status(404).json({ error: 'Media item not found.' });
      return;
    }
    res.type(row.mime_type).sendFile(path.resolve(row.disk_path));
  });

  router.post('/admin/menu-media/upload', requireAdminAuth, uploadMenuMedia.array('files', 15), (req, res) => {
    seedMenuMediaCollection(getDb());
    res.json({ menuMedia: listMenuMedia() });
  });

  router.patch('/admin/menu-media/:id', requireAdminAuth, (req, res) => {
    const { enabled } = req.body as { enabled?: boolean };
    toggleMenuMediaEnabled(Number(req.params.id), Boolean(enabled));
    res.json({ menuMedia: listMenuMedia() });
  });

  router.post('/admin/menu-media/reorder', requireAdminAuth, (req, res) => {
    const { orderedIds } = req.body as { orderedIds?: number[] };
    if (Array.isArray(orderedIds)) reorderMenuMedia(orderedIds.map(Number));
    res.json({ menuMedia: listMenuMedia() });
  });

  router.post('/admin/menu-media/reset-rotation', requireAdminAuth, (_req, res) => {
    resetMenuRotation();
    res.json({ ok: true });
  });

  router.delete('/admin/menu-media/:id', requireAdminAuth, (req, res) => {
    deleteMenuMediaById(Number(req.params.id));
    res.json({ menuMedia: listMenuMedia() });
  });

  // Working Voice Assistant Console
  router.post('/admin/voice-assistant/ask', requireAdminAuth, async (req, res) => {
    try {
      const { prompt, voiceName } = req.body as { prompt?: string; voiceName?: string };
      if (!prompt?.trim()) {
        res.status(400).json({ error: 'Voice prompt is required.' });
        return;
      }
      const turn = await runVoiceAssistantTurn({
        textPrompt: prompt.trim(),
        chatJid: `admin_${req.admin!.id}`,
        roleLabel: req.admin!.role,
        voiceName,
      });
      res.json({
        transcript: turn.transcript,
        replyText: turn.replyText,
        audioBase64Wav: turn.wavBuffer.toString('base64'),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Voice Assistant failed.' });
    }
  });

  // System Settings Update
  router.post('/admin/settings', requireAdminAuth, (req, res) => {
    const body = req.body as Record<string, unknown>;
    const allowedKeys = new Map<string, string>([
      ['prefix', 'prefix'],
      ['botMode', 'bot_mode'],
      ['antideleteGlobal', 'antidelete_global'],
      ['antideleteRestoreInChat', 'antidelete_restore_in_chat'],
      ['antideleteAlertOwner', 'antidelete_alert_owner'],
      ['voiceAssistantAutoReply', 'voice_assistant_auto_reply'],
      ['voiceAssistantVoice', 'voice_assistant_voice'],
      ['autoTyping', 'auto_typing'],
      ['autoRecording', 'auto_recording'],
      ['updateDmEnabled', 'update_dm_enabled'],
      ['downloadsEnabled', 'downloads_enabled'],
      ['downloadsMaxMb', 'downloads_max_size_mb'],
    ]);
    for (const [k, dbKey] of allowedKeys.entries()) {
      if (body[k] !== undefined) {
        const val = typeof body[k] === 'boolean' ? (body[k] ? 'true' : 'false') : String(body[k]).slice(0, 64);
        setSystemConfig(dbKey, val);
      }
    }
    logSecurityEvent({
      level: 'INFO',
      eventType: 'SETTINGS_UPDATED',
      actor: req.admin!.name,
      target: 'SYSTEM_CONFIG',
      details: `Updated keys: ${Object.keys(body).join(', ')}`,
    });
    res.json({ ok: true });
  });

  // Owner-Only Admin Account Management (No one can claim or overwrite Owner)
  router.post('/owner/admins', requireOwnerAuth, (req, res) => {
    try {
      const { name, phone, email, password } = req.body as {
        name?: string;
        phone?: string;
        email?: string;
        password?: string;
      };
      const phoneIntl = normalizePhoneDigits(phone || '');
      if (!name?.trim() || !phoneIntl || !password || password.trim().length < 8) {
        res.status(400).json({ error: 'Name, valid phone number, and >=8 character passcode are required.' });
        return;
      }
      if (phoneIntl === BOT_IDENTITY.owner.phoneIntl) {
        res.status(403).json({ error: 'Owner account cannot be modified or replaced.' });
        return;
      }
      const pwHash = hashPassword(password.trim());
      getDb()
        .prepare(
          `INSERT INTO admin_accounts (name, role, email, phone_intl, password_hash, owner_locked, is_active)
           VALUES (?, 'ADMIN', ?, ?, ?, 0, 1)
           ON CONFLICT(phone_intl) DO UPDATE SET
             name = excluded.name,
             email = excluded.email,
             password_hash = excluded.password_hash,
             is_active = 1,
             updated_at = datetime('now')`,
        )
        .run(name.trim(), (email || '').trim(), phoneIntl, pwHash);
      logSecurityEvent({
        level: 'INFO',
        eventType: 'ADMIN_ACCOUNT_ADDED',
        actor: req.admin!.name,
        target: phoneIntl,
        details: `Added/updated admin ${name.trim()}`,
      });
      const admins = getDb()
        .prepare(`SELECT id, name, role, email, phone_intl, owner_locked, is_active, created_at FROM admin_accounts`)
        .all();
      res.json({ admins });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to add admin.' });
    }
  });

  router.delete('/owner/admins/:id', requireOwnerAuth, (req, res) => {
    const id = Number(req.params.id);
    const row = getDb().prepare(`SELECT role, phone_intl FROM admin_accounts WHERE id = ?`).get(id) as
      | { role: string; phone_intl: string }
      | undefined;
    if (!row || row.role === 'OWNER' || row.phone_intl === BOT_IDENTITY.owner.phoneIntl) {
      res.status(403).json({ error: 'Owner account is permanently protected and cannot be revoked.' });
      return;
    }
    getDb().prepare(`UPDATE admin_accounts SET is_active = 0 WHERE id = ?`).run(id);
    getDb().prepare(`DELETE FROM admin_sessions WHERE admin_id = ?`).run(id);
    res.json({ ok: true });
  });

  return router;
}
