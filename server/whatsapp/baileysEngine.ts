import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import QRCode from 'qrcode';
import {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  makeWASocket,
  proto,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import {
  BOT_IDENTITY,
  MAX_PAIRING_SESSIONS,
  STORAGE_PATHS,
  ensureStorageDirectories,
  normalizePhoneDigits,
  toSessionIdFromPhone,
} from '../config/constants.ts';
import { getDb, getSystemConfig, logSecurityEvent } from '../db/database.ts';
import { resolveWhatsAppRoleFromJid } from '../security/auth.ts';
import { realtimeHub } from '../realtime/wsHub.ts';
import {
  buildAntiDeleteRestoreBox,
  markRecoveredMessageRestoredInChat,
  purgeExpiredRetainedMessages,
  recoverRetainedMessageById,
  retainIncomingMessage,
} from '../automations/automationEngine.ts';
import {
  buildWelcomeNotificationText,
  ensureWelcomeVoiceAssets,
  hasUserReceivedWelcome,
  recordWelcomeDelivery,
} from './onboarding.ts';
import {
  buildUpdateDmMessage,
  getLatestBotUpdate,
  hasUpdateBeenDeliveredToUser,
  isAutoUpdateDmEnabled,
  recordUpdateDmDelivery,
  type BotUpdateRecord,
} from './updateNotifier.ts';
import { dispatchBotCommand } from '../commands/registry.ts';
import {
  isTrackedMenuMessage,
  parseMenuReplyCommand,
  recordSentMenuMessageId,
} from '../commands/menuSessionStore.ts';
import { markDownloadWhatsAppDispatched } from '../downloads/downloadEngine.ts';
import { runVoiceAssistantTurn } from '../ai/geminiService.ts';

export interface SessionStateSnapshot {
  sessionId: string;
  sessionName: string;
  status: 'CONNECTED' | 'PAIRING' | 'RECONNECTING' | 'DISCONNECTED' | 'LOGGED_OUT';
  phoneNumber: string;
  displayName: string;
  pairingCode: string | null;
  qrDataUrl: string | null;
  lastError: string | null;
  lastConnectedAt: string | null;
  autoReconnect: boolean;
}

interface ActiveNodeRuntime {
  sessionId: string;
  socket: WASocket | null;
  status: SessionStateSnapshot['status'];
  pairingCode: string | null;
  qrDataUrl: string | null;
  lastError: string | null;
  reconnectAttempts: number;
  reconnectTimer: NodeJS.Timeout | null;
  pairingTargetPhone: string | null;
  pairingMethod: 'code' | 'qr';
  isConnecting: boolean;
  consecutive401: number;
}

const logger = pino({ level: 'silent' });

class WhatsAppManager {
  private nodes = new Map<string, ActiveNodeRuntime>();
  private watchdogTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private cachedWaVersion: [number, number, number] | null = null;

  private getOrCreateRuntime(sessionId: string): ActiveNodeRuntime {
    let rt = this.nodes.get(sessionId);
    if (!rt) {
      rt = {
        sessionId,
        socket: null,
        status: 'DISCONNECTED',
        pairingCode: null,
        qrDataUrl: null,
        lastError: null,
        reconnectAttempts: 0,
        reconnectTimer: null,
        pairingTargetPhone: null,
        pairingMethod: 'code',
        isConnecting: false,
        consecutive401: 0,
      };
      this.nodes.set(sessionId, rt);
    }
    return rt;
  }

  private getAuthDir(sessionId: string): string {
    ensureStorageDirectories();
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
    const dir = path.resolve(STORAGE_PATHS.baileysSessionsDir, safe || 'primary');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private hasCredsOnDisk(sessionId: string): boolean {
    const credsPath = path.join(this.getAuthDir(sessionId), 'creds.json');
    return fs.existsSync(credsPath);
  }

  private updateDbSession(
    sessionId: string,
    patch: Partial<{
      sessionName: string;
      phoneNumber: string;
      displayName: string;
      pairedUserJid: string;
      status: string;
      autoReconnect: number;
      lastError: string;
      lastConnectedAt: string;
    }>,
  ): void {
    const db = getDb();
    db.prepare(
      `INSERT OR IGNORE INTO whatsapp_sessions (session_id, session_name, auto_reconnect)
       VALUES (?, ?, 1)`,
    ).run(sessionId, patch.sessionName || `BWD-XMD (${sessionId})`);

    const sets: string[] = [`updated_at = datetime('now')`];
    const params: unknown[] = [];

    if (patch.sessionName !== undefined) {
      sets.push(`session_name = ?`);
      params.push(patch.sessionName);
    }
    if (patch.phoneNumber !== undefined) {
      sets.push(`phone_number = ?`);
      params.push(patch.phoneNumber);
    }
    if (patch.displayName !== undefined) {
      sets.push(`display_name = ?`);
      params.push(patch.displayName);
    }
    if (patch.pairedUserJid !== undefined) {
      sets.push(`paired_user_jid = ?`);
      params.push(patch.pairedUserJid);
    }
    if (patch.status !== undefined) {
      sets.push(`status = ?`);
      params.push(patch.status);
    }
    if (patch.autoReconnect !== undefined) {
      sets.push(`auto_reconnect = ?`);
      params.push(patch.autoReconnect);
    }
    if (patch.lastError !== undefined) {
      sets.push(`last_error = ?`);
      params.push(patch.lastError);
    }
    if (patch.lastConnectedAt !== undefined) {
      sets.push(`last_connected_at = ?`);
      params.push(patch.lastConnectedAt);
    }

    params.push(sessionId);
    db.prepare(`UPDATE whatsapp_sessions SET ${sets.join(', ')} WHERE session_id = ?`).run(...params);
  }

  private broadcastState(): void {
    realtimeHub.broadcastAdmin('whatsapp:sessions', {
      sessions: this.listSessionSnapshots(),
    });
  }

  public listSessionSnapshots(): SessionStateSnapshot[] {
    const rows = getDb()
      .prepare(`SELECT * FROM whatsapp_sessions ORDER BY CASE WHEN session_id = 'primary' THEN 0 ELSE 1 END, updated_at DESC`)
      .all() as Array<{
      session_id: string;
      session_name: string;
      phone_number: string;
      display_name: string;
      status: string;
      auto_reconnect: number;
      last_error: string;
      last_connected_at: string;
    }>;

    return rows.map((row) => {
      const rt = this.nodes.get(row.session_id);
      return {
        sessionId: row.session_id,
        sessionName: row.session_name,
        status: (rt?.status || row.status || 'DISCONNECTED') as SessionStateSnapshot['status'],
        phoneNumber: row.phone_number,
        displayName: row.display_name,
        pairingCode: rt?.pairingCode || null,
        qrDataUrl: rt?.qrDataUrl || null,
        lastError: rt?.lastError || row.last_error || null,
        lastConnectedAt: row.last_connected_at || null,
        autoReconnect: row.auto_reconnect === 1,
      };
    });
  }

  public getCapacitySummary() {
    const sessions = this.listSessionSnapshots();
    return {
      maxSessions: MAX_PAIRING_SESSIONS,
      totalSessions: sessions.length,
      connectedCount: sessions.filter((s) => s.status === 'CONNECTED').length,
      pairingCount: sessions.filter((s) => s.status === 'PAIRING').length,
      remainingSlots: Math.max(0, MAX_PAIRING_SESSIONS - sessions.length),
    };
  }

  private async getWaVersion(): Promise<[number, number, number] | undefined> {
    if (this.cachedWaVersion) return this.cachedWaVersion;
    try {
      const { version } = await fetchLatestBaileysVersion();
      this.cachedWaVersion = version;
      return version;
    } catch {
      return undefined;
    }
  }

  // -------------------------------------------------------------------------
  // Permanent Startup Restoration & 24/7 Keepalive Watchdog
  // -------------------------------------------------------------------------
  public async initializeAndRestore(): Promise<void> {
    const rows = getDb()
      .prepare(`SELECT session_id, phone_number, status, auto_reconnect FROM whatsapp_sessions`)
      .all() as Array<{ session_id: string; phone_number: string; status: string; auto_reconnect: number }>;

    for (const row of rows) {
      if (row.auto_reconnect === 1 && row.status !== 'LOGGED_OUT' && this.hasCredsOnDisk(row.session_id)) {
        void this.connectExistingSession(row.session_id);
      }
    }

    // Watchdog every 45s: reconnect any auto_reconnect=1 session that isn't CONNECTED or permanently LOGGED_OUT
    if (!this.watchdogTimer) {
      this.watchdogTimer = setInterval(() => {
        try {
          void purgeExpiredRetainedMessages();
          const persisted = getDb()
            .prepare(`SELECT session_id, status, auto_reconnect FROM whatsapp_sessions WHERE auto_reconnect = 1`)
            .all() as Array<{ session_id: string; status: string; auto_reconnect: number }>;

          for (const item of persisted) {
            const rt = this.getOrCreateRuntime(item.session_id);
            if (
              item.status !== 'LOGGED_OUT' &&
              rt.status !== 'CONNECTED' &&
              rt.status !== 'PAIRING' &&
              rt.status !== 'LOGGED_OUT' &&
              !rt.isConnecting &&
              !rt.reconnectTimer &&
              this.hasCredsOnDisk(item.session_id)
            ) {
              void this.connectExistingSession(item.session_id);
            }
          }
        } catch {
          // Non-fatal watchdog tick
        }
      }, 45_000);
    }

    // Presence heartbeat every 4 minutes to prevent idle carrier/NAT drops
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        for (const rt of this.nodes.values()) {
          if (rt.status === 'CONNECTED' && rt.socket) {
            void rt.socket.sendPresenceUpdate('available').catch(() => {});
          }
        }
      }, 240_000);
    }
  }

  public async startPairingSession(params: {
    phoneNumber?: string;
    method: 'code' | 'qr';
    requestedBy: string;
  }): Promise<SessionStateSnapshot> {
    const digits = params.phoneNumber ? normalizePhoneDigits(params.phoneNumber) : '';
    if (params.method === 'code' && (!digits || digits.length < 10 || digits.length > 15)) {
      throw new Error('Enter a valid international WhatsApp phone number (e.g., 254768832979 or 0768832979).');
    }

    const sessionId = digits ? toSessionIdFromPhone(digits) : `qr_${Date.now()}`;
    const existingRows = this.listSessionSnapshots();
    const existingSnap = existingRows.find((s) => s.sessionId === sessionId);
    if (existingSnap?.status === 'CONNECTED') {
      return existingSnap;
    }
    if (!existingSnap && existingRows.length >= MAX_PAIRING_SESSIONS) {
      throw new Error(`Maximum ${MAX_PAIRING_SESSIONS} paired WhatsApp numbers reached.`);
    }

    const rt = this.getOrCreateRuntime(sessionId);
    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }
    if (rt.socket) {
      try {
        rt.socket.end(undefined);
      } catch {
        // Ignore old socket close
      }
      rt.socket = null;
    }
    rt.isConnecting = false;

    // Always wipe stale/unlinked auth creds when initiating fresh pairing so a fresh code/QR is generated
    const authDir = this.getAuthDir(sessionId);
    fs.rmSync(authDir, { recursive: true, force: true });
    fs.mkdirSync(authDir, { recursive: true });

    rt.pairingTargetPhone = digits || null;
    rt.pairingMethod = params.method;
    rt.pairingCode = null;
    rt.qrDataUrl = null;
    rt.lastError = null;
    rt.status = 'PAIRING';
    rt.consecutive401 = 0;

    const label =
      sessionId === 'primary'
        ? 'BWD-XMD Main Node'
        : digits
          ? `BWD-XMD (+${digits})`
          : `BWD-XMD QR Slot`;
    this.updateDbSession(sessionId, {
      sessionName: label,
      phoneNumber: digits ? `+${digits}` : '',
      status: 'PAIRING',
      autoReconnect: 1,
      lastError: '',
    });
    this.broadcastState();

    await this.openBaileysSocket(sessionId, true);

    // Wait briefly (up to ~6s) so QR code or 8-char Pairing Code is populated immediately in API response
    const deadline = Date.now() + 6500;
    while (Date.now() < deadline) {
      const snap = this.listSessionSnapshots().find((s) => s.sessionId === sessionId);
      if (snap?.pairingCode || snap?.qrDataUrl || snap?.status === 'CONNECTED' || snap?.lastError) break;
      await new Promise((r) => setTimeout(r, 250));
    }

    logSecurityEvent({
      level: 'INFO',
      eventType: 'WHATSAPP_PAIRING_STARTED',
      actor: params.requestedBy,
      target: sessionId,
      details: `Method=${params.method} Phone=${digits || 'QR'}`,
    });

    return this.listSessionSnapshots().find((s) => s.sessionId === sessionId)!;
  }

  public async connectExistingSession(sessionId: string): Promise<void> {
    const rt = this.getOrCreateRuntime(sessionId);
    if (rt.isConnecting || rt.status === 'CONNECTED') return;
    if (!this.hasCredsOnDisk(sessionId)) return;
    rt.pairingTargetPhone = null;
    await this.openBaileysSocket(sessionId, false);
  }

  public async disconnectAndUnpair(sessionId: string, requestedBy: string): Promise<void> {
    const rt = this.getOrCreateRuntime(sessionId);
    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }
    this.updateDbSession(sessionId, { status: 'DISCONNECTED', autoReconnect: 0, lastError: 'Stopped by Admin' });
    if (rt.socket) {
      try {
        await rt.socket.logout().catch(() => {});
        rt.socket.end(undefined);
      } catch {
        // Ignore close error
      }
      rt.socket = null;
    }
    rt.status = 'DISCONNECTED';
    rt.pairingCode = null;
    rt.qrDataUrl = null;
    this.broadcastState();
    logSecurityEvent({
      level: 'WARN',
      eventType: 'WHATSAPP_SESSION_UNPAIRED',
      actor: requestedBy,
      target: sessionId,
      details: 'Admin disabled permanent keepalive and disconnected session.',
    });
  }

  private async openBaileysSocket(sessionId: string, isPairingFlow: boolean): Promise<void> {
    const rt = this.getOrCreateRuntime(sessionId);
    if (rt.isConnecting) return;
    rt.isConnecting = true;

    try {
      const authDir = this.getAuthDir(sessionId);
      const { state, saveCreds } = await useMultiFileAuthState(authDir);
      const version = await this.getWaVersion();

      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: state,
        logger,
        browser: Browsers.ubuntu('Chrome'),
        printQRInTerminal: false,
        markOnlineOnConnect: true,
        syncFullHistory: false,
        keepAliveIntervalMs: 20_000,
        connectTimeoutMs: 60_000,
        defaultQueryTimeoutMs: 60_000,
        retryRequestDelayMs: 500,
        generateHighQualityLinkPreview: false,
      });

      rt.socket = sock;
      let pairingRequested = false;

      try {
        const wsEmitter = sock.ws as unknown as { on?: (event: string, cb: (err: unknown) => void) => void };
        wsEmitter?.on?.('error', () => {
          // Handled via connection.update close event
        });
      } catch {
        // Non-fatal
      }

      sock.ev.on('creds.update', async () => {
        try {
          await saveCreds();
        } catch {
          // Ignore write contention
        }
      });

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          if (isPairingFlow && rt.pairingMethod === 'code' && rt.pairingTargetPhone && !pairingRequested) {
            pairingRequested = true;
            setTimeout(async () => {
              try {
                if (!sock.authState.creds.registered && rt.pairingTargetPhone) {
                  const code = await sock.requestPairingCode(rt.pairingTargetPhone);
                  rt.pairingCode = code;
                  rt.status = 'PAIRING';
                  this.updateDbSession(sessionId, { status: 'PAIRING', lastError: '' });
                  this.broadcastState();
                }
              } catch (err) {
                rt.lastError = err instanceof Error ? err.message : 'Failed to request pairing code.';
                this.updateDbSession(sessionId, { lastError: rt.lastError });
                this.broadcastState();
              }
            }, 1200);
          }

          if (!isPairingFlow || rt.pairingMethod === 'qr') {
            try {
              rt.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
              rt.status = 'PAIRING';
              this.updateDbSession(sessionId, { status: 'PAIRING', lastError: '' });
              this.broadcastState();
            } catch {
              // Ignore QR encode error
            }
          }
        }

        if (connection === 'open') {
          rt.isConnecting = false;
          rt.reconnectAttempts = 0;
          rt.consecutive401 = 0;
          rt.status = 'CONNECTED';
          rt.pairingCode = null;
          rt.qrDataUrl = null;
          rt.lastError = null;

          const userJid = jidNormalizedUser(sock.user?.id || '');
          const digits = userJid.split('@')[0];
          const displayName = sock.user?.name || BOT_IDENTITY.botName;

          this.updateDbSession(sessionId, {
            phoneNumber: digits ? `+${digits}` : '',
            displayName,
            pairedUserJid: userJid,
            status: 'CONNECTED',
            autoReconnect: 1,
            lastError: '',
            lastConnectedAt: new Date().toISOString(),
          });
          this.broadcastState();

          if (userJid) {
            void this.runPostConnectAutomation(sessionId, sock, userJid, digits);
          }
        }

        if (connection === 'close') {
          rt.isConnecting = false;
          const statusCode =
            (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode || 0;
          const errMsg = lastDisconnect?.error?.message || `Connection closed (${statusCode})`;

          const dbRow = getDb()
            .prepare(`SELECT auto_reconnect FROM whatsapp_sessions WHERE session_id = ?`)
            .get(sessionId) as { auto_reconnect: number } | undefined;
          const keepAlive = dbRow ? dbRow.auto_reconnect === 1 : true;

          if (statusCode === DisconnectReason.loggedOut) {
            rt.consecutive401++;
            // Protect against single transient 401; only mark logged out if creds unregistered or consecutive 401s
            if (!state.creds.registered || rt.consecutive401 >= 3) {
              rt.status = 'LOGGED_OUT';
              rt.lastError = 'Device unlinked from WhatsApp Linked Devices. Re-pair via Admin Portal.';
              this.updateDbSession(sessionId, {
                status: 'LOGGED_OUT',
                lastError: rt.lastError,
              });
              this.broadcastState();
              return;
            }
          }

          if (!keepAlive) {
            rt.status = 'DISCONNECTED';
            this.updateDbSession(sessionId, { status: 'DISCONNECTED' });
            this.broadcastState();
            return;
          }

          // Permanent forever-active reconnect loop with capped exponential backoff (2s -> 30s)
          rt.reconnectAttempts++;
          const delayMs = Math.min(30_000, 2000 * Math.pow(1.6, Math.min(rt.reconnectAttempts - 1, 6)));
          rt.status = 'RECONNECTING';
          rt.lastError = errMsg;
          this.updateDbSession(sessionId, { status: 'RECONNECTING', lastError: errMsg });
          this.broadcastState();

          if (rt.reconnectTimer) clearTimeout(rt.reconnectTimer);
          rt.reconnectTimer = setTimeout(() => {
            rt.reconnectTimer = null;
            void this.openBaileysSocket(sessionId, false);
          }, delayMs);
        }
      });

      // ---------------------------------------------------------------------
      // Incoming Messages, Command Router, Voice Assistant & Anti-Delete Capture
      // ---------------------------------------------------------------------
      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        for (const msg of messages) {
          try {
            if (!msg.message) continue;
            const chatJid = msg.key.remoteJid || '';
            if (!chatJid || chatJid === 'status@broadcast') {
              if (chatJid === 'status@broadcast' && getSystemConfig('auto_status_view', 'true') === 'true') {
                await sock.readMessages([msg.key]).catch(() => {});
              }
              continue;
            }

            // Detect inline WhatsApp revoke protocolMessage (type === 0)
            if (msg.message.protocolMessage?.type === 0 && msg.message.protocolMessage.key?.id) {
              await this.handleDeletedMessageEvent(
                sessionId,
                sock,
                chatJid,
                msg.message.protocolMessage.key.id,
              );
              continue;
            }

            if (type === 'notify' || type === 'append') {
              await this.captureMessageForAntiDelete(sessionId, sock, msg);
            }

            if (type !== 'notify') continue;

            if (getSystemConfig('auto_read', 'false') === 'true') {
              await sock.readMessages([msg.key]).catch(() => {});
            }

            await this.handleIncomingMessage(sessionId, sock, msg);
          } catch {
            // Keep message pipeline resilient
          }
        }
      });

      // Detect delete events emitted via messages.update
      sock.ev.on('messages.update', async (updates) => {
        for (const upd of updates) {
          try {
            const chatJid = upd.key.remoteJid || '';
            const msgId = upd.key.id || '';
            if (!chatJid || !msgId) continue;
            const stubType = (upd.update as { messageStubType?: number } | undefined)?.messageStubType;
            const isRevoke =
              stubType === 1 ||
              upd.update.message === null ||
              upd.update.message?.protocolMessage?.type === 0;
            if (isRevoke) {
              await this.handleDeletedMessageEvent(sessionId, sock, chatJid, msgId);
            }
          } catch {
            // Keep update listener resilient
          }
        }
      });
    } catch (err) {
      rt.isConnecting = false;
      rt.lastError = err instanceof Error ? err.message : 'Socket initialization error';
      rt.status = 'RECONNECTING';
      this.updateDbSession(sessionId, { status: 'RECONNECTING', lastError: rt.lastError });
      this.broadcastState();

      if (rt.reconnectTimer) clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = setTimeout(() => {
        rt.reconnectTimer = null;
        void this.openBaileysSocket(sessionId, false);
      }, 5000);
    }
  }

  private async runPostConnectAutomation(
    sessionId: string,
    sock: WASocket,
    userJid: string,
    phoneDigits: string,
  ): Promise<void> {
    const prefix = getSystemConfig('prefix', '.');

    // 1. One-time Welcome DM + 30s Welcome Voice Note + Channel Auto-Follow
    if (!hasUserReceivedWelcome(userJid) && getSystemConfig('welcome_dm_enabled', 'true') !== 'false') {
      let textSent = false;
      let voiceSent = false;
      let channelFollowed = false;

      try {
        const welcomeText = buildWelcomeNotificationText({
          phoneNumber: `+${phoneDigits}`,
          sessionName: sessionId,
          prefix,
        });
        await sock.sendMessage(userJid, { text: welcomeText });
        textSent = true;
      } catch {
        // Continue to voice attempt
      }

      if (getSystemConfig('welcome_voice_enabled', 'true') !== 'false') {
        try {
          const { oggPath } = await ensureWelcomeVoiceAssets();
          if (fs.existsSync(oggPath)) {
            await sock.sendMessage(userJid, {
              audio: fs.readFileSync(oggPath),
              mimetype: 'audio/ogg; codecs=opus',
              ptt: true,
            });
            voiceSent = true;
          }
        } catch {
          // Ignore voice error
        }
      }

      if (getSystemConfig('welcome_channel_follow', 'true') !== 'false') {
        try {
          const maybeFollow = (sock as unknown as { newsletterFollow?: (jid: string) => Promise<unknown> })
            .newsletterFollow;
          if (typeof maybeFollow === 'function') {
            await maybeFollow.call(sock, BOT_IDENTITY.defaultChannelJid);
            channelFollowed = true;
          }
        } catch {
          // Channel follow may not apply to all regions/numbers
        }
      }

      recordWelcomeDelivery({
        userJid,
        sessionId,
        phoneNumber: phoneDigits,
        textSent,
        voiceSent,
        channelFollowed,
      });
    }

    // 2. Automatic Update DM Sender whenever a new update exists for this paired number
    if (isAutoUpdateDmEnabled()) {
      const latest = getLatestBotUpdate();
      if (latest && !hasUpdateBeenDeliveredToUser(latest.version, userJid)) {
        try {
          await sock.sendMessage(userJid, { text: buildUpdateDmMessage(latest) });
          recordUpdateDmDelivery({
            updateVersion: latest.version,
            userJid,
            sessionId,
            status: 'SENT',
          });
        } catch {
          // Retry on next connect tick
        }
      }
    }
  }

  public async broadcastUpdateToAllConnectedSessions(update: BotUpdateRecord): Promise<{
    totalConnected: number;
    deliveredCount: number;
  }> {
    let totalConnected = 0;
    let deliveredCount = 0;

    for (const [sessionId, rt] of this.nodes.entries()) {
      if (rt.status !== 'CONNECTED' || !rt.socket?.user?.id) continue;
      totalConnected++;
      const userJid = jidNormalizedUser(rt.socket.user.id);
      if (hasUpdateBeenDeliveredToUser(update.version, userJid)) continue;
      try {
        await rt.socket.sendMessage(userJid, { text: buildUpdateDmMessage(update) });
        recordUpdateDmDelivery({
          updateVersion: update.version,
          userJid,
          sessionId,
          status: 'SENT',
        });
        deliveredCount++;
      } catch {
        // Continue delivering to remaining nodes
      }
    }
    return { totalConnected, deliveredCount };
  }

  private unwrapMessageContent(m?: proto.IMessage | null): proto.IMessage | undefined {
    let cur: proto.IMessage | null | undefined = m;
    for (let depth = 0; depth < 6 && cur; depth++) {
      if (cur.ephemeralMessage?.message) {
        cur = cur.ephemeralMessage.message;
        continue;
      }
      if (cur.viewOnceMessage?.message) {
        cur = cur.viewOnceMessage.message;
        continue;
      }
      if (cur.viewOnceMessageV2?.message) {
        cur = cur.viewOnceMessageV2.message;
        continue;
      }
      if (cur.viewOnceMessageV2Extension?.message) {
        cur = cur.viewOnceMessageV2Extension.message;
        continue;
      }
      if (cur.documentWithCaptionMessage?.message) {
        cur = cur.documentWithCaptionMessage.message;
        continue;
      }
      if (cur.editedMessage?.message?.protocolMessage?.editedMessage) {
        cur = cur.editedMessage.message.protocolMessage.editedMessage;
        continue;
      }
      break;
    }
    return cur || undefined;
  }

  private extractTextFromContent(m?: proto.IMessage): string {
    if (!m) return '';
    return (
      m.conversation ||
      m.extendedTextMessage?.text ||
      m.imageMessage?.caption ||
      m.videoMessage?.caption ||
      m.documentMessage?.caption ||
      m.buttonsResponseMessage?.selectedDisplayText ||
      m.buttonsResponseMessage?.selectedButtonId ||
      m.listResponseMessage?.title ||
      m.templateButtonReplyMessage?.selectedDisplayText ||
      ''
    ).trim();
  }

  private extractContextInfo(m?: proto.IMessage): proto.IContextInfo | undefined {
    if (!m) return undefined;
    return (
      m.extendedTextMessage?.contextInfo ||
      m.imageMessage?.contextInfo ||
      m.videoMessage?.contextInfo ||
      m.documentMessage?.contextInfo ||
      m.audioMessage?.contextInfo ||
      m.stickerMessage?.contextInfo ||
      m.buttonsResponseMessage?.contextInfo ||
      m.listResponseMessage?.contextInfo ||
      m.templateButtonReplyMessage?.contextInfo ||
      undefined
    );
  }

  private extractMessageText(msg: WAMessage): string {
    const m = this.unwrapMessageContent(msg.message);
    return this.extractTextFromContent(m);
  }

  private async captureMessageForAntiDelete(
    sessionId: string,
    sock: WASocket,
    msg: WAMessage,
  ): Promise<void> {
    if (getSystemConfig('antidelete_global', 'true') === 'false') return;
    const chatJid = msg.key.remoteJid || '';
    const msgId = msg.key.id || '';
    if (!chatJid || !msgId || msg.message?.protocolMessage) return;

    const m = msg.message;
    if (!m) return;

    const senderJid = jidNormalizedUser(msg.key.participant || (msg.key.fromMe ? sock.user?.id || '' : chatJid));
    const senderName = msg.pushName || senderJid.split('@')[0];
    const text = this.extractMessageText(msg);

    let msgType = 'text';
    let mediaMime = '';
    let mediaName = '';
    let mediaBuffer: Buffer | undefined;

    if (m.imageMessage) {
      msgType = 'image';
      mediaMime = m.imageMessage.mimetype || 'image/jpeg';
    } else if (m.videoMessage) {
      msgType = 'video';
      mediaMime = m.videoMessage.mimetype || 'video/mp4';
    } else if (m.audioMessage) {
      msgType = 'audio';
      mediaMime = m.audioMessage.mimetype || 'audio/ogg';
    } else if (m.stickerMessage) {
      msgType = 'sticker';
      mediaMime = m.stickerMessage.mimetype || 'image/webp';
    } else if (m.documentMessage) {
      msgType = 'document';
      mediaMime = m.documentMessage.mimetype || 'application/octet-stream';
      mediaName = m.documentMessage.fileName || 'document.bin';
    }

    if (msgType !== 'text') {
      try {
        const dl = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
        if (Buffer.isBuffer(dl) && dl.length <= 12 * 1024 * 1024) {
          mediaBuffer = dl;
        }
      } catch {
        // Save text/metadata even if media fetch fails
      }
    }

    if (!text && !mediaBuffer && msgType === 'text') return;

    retainIncomingMessage({
      sessionId,
      chatJid,
      messageId: msgId,
      senderJid,
      senderName,
      messageType: msgType,
      textContent: text,
      mediaBuffer,
      mediaMime,
      mediaName,
    });
  }

  private async handleDeletedMessageEvent(
    sessionId: string,
    sock: WASocket,
    chatJid: string,
    deletedMessageId: string,
  ): Promise<void> {
    if (getSystemConfig('antidelete_global', 'true') === 'false') return;
    const recovered = recoverRetainedMessageById(sessionId, chatJid, deletedMessageId, true);
    if (!recovered) return;

    const box = buildAntiDeleteRestoreBox(recovered);

    const dispatchToTarget = async (targetJid: string) => {
      if (recovered.mediaBuffer) {
        const t = recovered.record.message_type;
        if (t === 'image') {
          await sock.sendMessage(targetJid, { image: recovered.mediaBuffer, caption: box });
        } else if (t === 'video') {
          await sock.sendMessage(targetJid, { video: recovered.mediaBuffer, caption: box });
        } else if (t === 'audio') {
          await sock.sendMessage(targetJid, { text: box });
          await sock.sendMessage(targetJid, {
            audio: recovered.mediaBuffer,
            mimetype: recovered.mediaMime || 'audio/ogg; codecs=opus',
            ptt: true,
          });
        } else if (t === 'sticker') {
          await sock.sendMessage(targetJid, { text: box });
          await sock.sendMessage(targetJid, { sticker: recovered.mediaBuffer });
        } else {
          await sock.sendMessage(targetJid, {
            document: recovered.mediaBuffer,
            mimetype: recovered.mediaMime || 'application/octet-stream',
            fileName: recovered.mediaName || 'recovered_file',
            caption: box,
          });
        }
      } else {
        await sock.sendMessage(targetJid, { text: box });
      }
    };

    // 1. Automatically recycle & restore directly in the chat where it was deleted
    if (getSystemConfig('antidelete_restore_in_chat', 'true') !== 'false') {
      try {
        await dispatchToTarget(chatJid);
        markRecoveredMessageRestoredInChat(recovered.record.id);
      } catch {
        // Non-fatal chat restore failure
      }
    }

    // 2. Also notify Owner DM if different from chatJid
    const ownerJid = `${BOT_IDENTITY.owner.phoneIntl}@s.whatsapp.net`;
    if (getSystemConfig('antidelete_alert_owner', 'true') !== 'false' && chatJid !== ownerJid) {
      try {
        await dispatchToTarget(ownerJid);
      } catch {
        // Non-fatal owner notify failure
      }
    }
  }

  private async sendPresence(
    sock: WASocket,
    chatJid: string,
    presence: 'composing' | 'recording' | 'paused',
  ): Promise<void> {
    if (!chatJid || chatJid === 'status@broadcast' || chatJid.endsWith('@newsletter')) return;
    await sock.sendPresenceUpdate(presence, chatJid).catch(() => {});
  }

  private async handleIncomingMessage(
    sessionId: string,
    sock: WASocket,
    msg: WAMessage,
  ): Promise<void> {
    const chatJid = msg.key.remoteJid || '';
    const isGroup = chatJid.endsWith('@g.us');
    const senderJid = jidNormalizedUser(msg.key.participant || (msg.key.fromMe ? sock.user?.id || '' : chatJid));
    const senderName = msg.pushName || senderJid.split('@')[0];
    const senderRole = resolveWhatsAppRoleFromJid(senderJid, Boolean(msg.key.fromMe));
    const botMode = getSystemConfig('bot_mode', 'public');

    if (botMode === 'private' && senderRole === 'USER' && !msg.key.fromMe) {
      return;
    }

    const prefix = getSystemConfig('prefix', '.') || '.';
    const rawText = this.extractMessageText(msg);
    const autoTyping = getSystemConfig('auto_typing', 'true') !== 'false';
    const autoRecording = getSystemConfig('auto_recording', 'true') !== 'false';

    // 1. Voice Assistant auto-reply for direct PTT voice notes
    if (
      !rawText &&
      msg.message?.audioMessage?.ptt &&
      !msg.key.fromMe &&
      !isGroup &&
      getSystemConfig('voice_assistant_auto_reply', 'true') !== 'false'
    ) {
      let recTimer: NodeJS.Timeout | undefined;
      if (autoRecording) {
        await this.sendPresence(sock, chatJid, 'recording');
        recTimer = setInterval(() => {
          void this.sendPresence(sock, chatJid, 'recording');
        }, 4000);
      }
      try {
        const audioBuf = (await downloadMediaMessage(
          msg,
          'buffer',
          {},
          { logger, reuploadRequest: sock.updateMediaMessage },
        )) as Buffer;
        const turn = await runVoiceAssistantTurn({
          audioBuffer: audioBuf,
          audioMimeType: msg.message.audioMessage.mimetype || 'audio/ogg',
          chatJid,
          roleLabel: senderRole,
        });
        await sock.sendMessage(
          chatJid,
          { text: `🎙️ *${BOT_IDENTITY.aiBrainName} Voice Assistant*\n> _"${turn.transcript}"_\n\n${turn.replyText}` },
          { quoted: msg },
        );
        await sock.sendMessage(
          chatJid,
          { audio: turn.oggBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: true },
          { quoted: msg },
        );
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Voice Assistant failed.';
        await sock.sendMessage(chatJid, { text: `🎙️ Voice Assistant Notice: ${errMsg}` }, { quoted: msg });
      } finally {
        if (recTimer) clearInterval(recTimer);
        if (autoRecording) await this.sendPresence(sock, chatJid, 'paused');
      }
      return;
    }

    const unwrappedMsg = this.unwrapMessageContent(msg.message);
    const contextInfo = this.extractContextInfo(unwrappedMsg);
    const quotedStanzaId = contextInfo?.stanzaId || undefined;
    const unwrappedQuoted = this.unwrapMessageContent(contextInfo?.quotedMessage);
    const quotedText = this.extractTextFromContent(unwrappedQuoted);

    let commandName = '';
    let rawArgs = '';
    let argsList: string[] = [];
    let isMenuReply = false;

    if (!rawText.startsWith(prefix)) {
      const replyAction = rawText ? parseMenuReplyCommand(rawText) : null;
      if (
        replyAction &&
        isTrackedMenuMessage({
          sessionId,
          chatJid,
          senderJid,
          quotedStanzaId,
          quotedText,
        })
      ) {
        commandName = 'menu';
        rawArgs = replyAction;
        argsList = replyAction.split(/\s+/);
        isMenuReply = true;
      } else {
        if (!msg.key.fromMe && !isGroup) {
          if (unwrappedMsg?.audioMessage && autoRecording) {
            await this.sendPresence(sock, chatJid, 'recording');
            setTimeout(() => void this.sendPresence(sock, chatJid, 'paused'), 1600);
          } else if (rawText && autoTyping) {
            await this.sendPresence(sock, chatJid, 'composing');
            setTimeout(() => void this.sendPresence(sock, chatJid, 'paused'), 1600);
          }
        }
        return;
      }
    } else {
      const withoutPrefix = rawText.slice(prefix.length).trim();
      if (!withoutPrefix) return;

      const spaceIdx = withoutPrefix.search(/\s/);
      commandName = (spaceIdx === -1 ? withoutPrefix : withoutPrefix.slice(0, spaceIdx)).toLowerCase();
      rawArgs = spaceIdx === -1 ? '' : withoutPrefix.slice(spaceIdx + 1).trim();
      argsList = rawArgs ? rawArgs.split(/\s+/) : [];
    }

    const AUDIO_RECORDING_COMMANDS = new Set([
      'voice',
      'askvoice',
      'voiceai',
      'va',
      'tts',
      'say',
      'speak',
      'welcome',
      'welcomeaudio',
      'welcomesettings',
      'voicewelcome',
      'mdundo',
      'mdundodl',
      'ke_song',
      'song',
      'music',
      'play',
      'mp3',
      'audio',
      'ytmp3',
      'ytaudio',
      'ytsong',
      'ytmusic',
      'youtubemusic',
      'ytm',
      'soundcloud',
      'sc',
      'scdl',
      'audiomack',
      'amdl',
      'boomplay',
      'bpdl',
      'audius',
      'audiusdl',
      'bandcamp',
      'bcdl',
    ]);

    const initialPresence: 'recording' | 'composing' | null = AUDIO_RECORDING_COMMANDS.has(commandName)
      ? autoRecording
        ? 'recording'
        : null
      : autoTyping
        ? 'composing'
        : null;

    let presenceTimer: NodeJS.Timeout | undefined;
    if (initialPresence) {
      await this.sendPresence(sock, chatJid, initialPresence);
      presenceTimer = setInterval(() => {
        void this.sendPresence(sock, chatJid, initialPresence);
      }, 4000);
    }

    try {
      let quotedAudioBuffer: Buffer | undefined;
      let quotedAudioMime: string | undefined;
      if (unwrappedQuoted?.audioMessage) {
        try {
          const fakeQuoted: WAMessage = {
            key: { remoteJid: chatJid, id: quotedStanzaId || msg.key.id, fromMe: false },
            message: unwrappedQuoted,
          };
          const dl = await downloadMediaMessage(
            fakeQuoted,
            'buffer',
            {},
            { logger, reuploadRequest: sock.updateMediaMessage },
          );
          if (Buffer.isBuffer(dl)) {
            quotedAudioBuffer = dl;
            quotedAudioMime = unwrappedQuoted.audioMessage.mimetype || 'audio/ogg';
          }
        } catch {
          // Ignore quoted audio failure
        }
      }

      let quotedImageBuffer: Buffer | undefined;
      if (unwrappedQuoted?.imageMessage) {
        try {
          const fakeQuotedImg: WAMessage = {
            key: { remoteJid: chatJid, id: quotedStanzaId || msg.key.id, fromMe: false },
            message: unwrappedQuoted,
          };
          const dl = await downloadMediaMessage(
            fakeQuotedImg,
            'buffer',
            {},
            { logger, reuploadRequest: sock.updateMediaMessage },
          );
          if (Buffer.isBuffer(dl) && dl.length <= 12 * 1024 * 1024) {
            quotedImageBuffer = dl;
          }
        } catch {
          // Ignore quoted image failure
        }
      }

      const result = await dispatchBotCommand({
        sessionId,
        chatJid,
        senderJid,
        senderName,
        senderRole,
        isGroup,
        prefix,
        commandName,
        rawArgs,
        argsList,
        quotedText,
        quotedStanzaId,
        quotedImageBuffer,
        quotedAudioBuffer,
        quotedAudioMime,
        mentionedJids: contextInfo?.mentionedJid || [],
        isMenuReply,
      });

      if (!result) return;

      if (getSystemConfig('auto_react', 'false') === 'true') {
        await sock.sendMessage(chatJid, { react: { text: '⚡', key: msg.key } }).catch(() => {});
      }

      // Dispatch Menu Media + Vertical Dashboard Caption + Menu Voice Note
      if (result.menuMedia) {
        const { item, buffer } = result.menuMedia;
        let sentMenuMsg: WAMessage | undefined;
        if (item.media_type === 'video' || item.media_type === 'gif') {
          sentMenuMsg = await sock.sendMessage(
            chatJid,
            {
              video: buffer,
              gifPlayback: item.media_type === 'gif',
              caption: result.replyText || '',
              mentions: [senderJid],
            },
            { quoted: msg },
          );
        } else {
          sentMenuMsg = await sock.sendMessage(
            chatJid,
            {
              image: buffer,
              caption: result.replyText || '',
              mentions: [senderJid],
            },
            { quoted: msg },
          );
        }
        if (result.isMenuMessage) {
          recordSentMenuMessageId(sessionId, chatJid, senderJid, sentMenuMsg?.key?.id);
        }
        if (result.menuVoiceBuffer && result.menuVoiceBuffer.length > 0) {
          if (autoRecording) {
            await this.sendPresence(sock, chatJid, 'recording');
          }
          await sock
            .sendMessage(
              chatJid,
              { audio: result.menuVoiceBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: true },
              { quoted: msg },
            )
            .catch(() => {});
        }
        return;
      }

      if (result.menuVoiceBuffer && result.menuVoiceBuffer.length > 0) {
        if (result.replyText) {
          const sentMenuMsg = await sock.sendMessage(
            chatJid,
            { text: result.replyText, mentions: [senderJid] },
            { quoted: msg },
          );
          if (result.isMenuMessage) {
            recordSentMenuMessageId(sessionId, chatJid, senderJid, sentMenuMsg?.key?.id);
          }
        }
        if (autoRecording) {
          await this.sendPresence(sock, chatJid, 'recording');
        }
        await sock
          .sendMessage(
            chatJid,
            { audio: result.menuVoiceBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: true },
            { quoted: msg },
          )
          .catch(() => {});
        return;
      }

      if (result.stickerBuffer) {
        await sock.sendMessage(chatJid, { sticker: result.stickerBuffer }, { quoted: msg });
        return;
      }

      if (result.imageBuffer) {
        await sock.sendMessage(
          chatJid,
          { image: result.imageBuffer.buffer, caption: result.imageBuffer.caption || '' },
          { quoted: msg },
        );
        return;
      }

    // Dispatch Direct Downloaded Media directly into chat
    if (result.downloadedMedia) {
      const media = result.downloadedMedia;
      const fileBuf = fs.readFileSync(media.diskPath);

      if (media.mediaCategory === 'video') {
        await sock.sendMessage(
          chatJid,
          { video: fileBuf, mimetype: media.mimeType || 'video/mp4', caption: media.caption },
          { quoted: msg },
        );
      } else if (media.mediaCategory === 'gif') {
        await sock.sendMessage(
          chatJid,
          { video: fileBuf, gifPlayback: true, caption: media.caption },
          { quoted: msg },
        );
      } else if (media.mediaCategory === 'audio') {
        await sock.sendMessage(chatJid, { text: media.caption }, { quoted: msg });
        await sock.sendMessage(
          chatJid,
          {
            audio: fileBuf,
            mimetype: media.mimeType || 'audio/mpeg',
            fileName: media.fileName,
            ptt: false,
          },
          { quoted: msg },
        );
      } else if (media.mediaCategory === 'image') {
        await sock.sendMessage(
          chatJid,
          { image: fileBuf, caption: media.caption },
          { quoted: msg },
        );
      } else {
        await sock.sendMessage(
          chatJid,
          {
            document: fileBuf,
            mimetype: media.mimeType || 'application/octet-stream',
            fileName: media.fileName,
            caption: media.caption,
          },
          { quoted: msg },
        );
      }
      markDownloadWhatsAppDispatched(media.recordId);
      return;
    }

    // Dispatch Voice Assistant Reply
    if (result.voiceReply) {
      if (result.voiceReply.captionText) {
        await sock.sendMessage(chatJid, { text: result.voiceReply.captionText }, { quoted: msg });
      }
      await sock.sendMessage(
        chatJid,
        { audio: result.voiceReply.oggBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: true },
        { quoted: msg },
      );
      return;
    }

    // Broadcast update DM trigger if issued via .broadcastupdate
    if (result.broadcastUpdateId) {
      const upd = getDb()
        .prepare(`SELECT * FROM bot_updates WHERE id = ?`)
        .get(result.broadcastUpdateId) as BotUpdateRecord | undefined;
      if (upd) {
        void this.broadcastUpdateToAllConnectedSessions(upd);
      }
    }

    // Group action execution
    if (result.groupAction && isGroup) {
      const targets = result.groupAction.targets || [];
      if (result.groupAction.type === 'mute') {
        await sock.groupSettingUpdate(chatJid, 'announcement').catch(() => {});
      } else if (result.groupAction.type === 'unmute') {
        await sock.groupSettingUpdate(chatJid, 'not_announcement').catch(() => {});
      } else if (targets.length > 0) {
        const act =
          result.groupAction.type === 'kick'
            ? 'remove'
            : result.groupAction.type === 'promote'
              ? 'promote'
              : 'demote';
        await sock.groupParticipantsUpdate(chatJid, targets, act).catch(() => {});
      }
    }

      if (result.replyText) {
        const sentTextMsg = await sock.sendMessage(
          chatJid,
          result.isMenuMessage
            ? { text: result.replyText, mentions: [senderJid] }
            : { text: result.replyText },
          { quoted: msg },
        );
        if (result.isMenuMessage) {
          recordSentMenuMessageId(sessionId, chatJid, senderJid, sentTextMsg?.key?.id);
        }
      }
    } finally {
      if (presenceTimer) clearInterval(presenceTimer);
      if (initialPresence || autoRecording || autoTyping) {
        await this.sendPresence(sock, chatJid, 'paused');
      }
    }
  }

  public async sendAdminOtpViaWhatsApp(phoneIntl: string, otpCode: string): Promise<boolean> {
    const targetJid = `${phoneIntl}@s.whatsapp.net`;
    for (const rt of this.nodes.values()) {
      if (rt.status === 'CONNECTED' && rt.socket) {
        try {
          await rt.socket.sendMessage(targetJid, {
            text: `🔐 *${BOT_IDENTITY.botName} ADMIN LOGIN CODE*\n\nYour verified sign-in code is: *${otpCode}*\nValid for 5 minutes. Only Owner & Admins may access the pairing portal.`,
          });
          return true;
        } catch {
          // Try next active node
        }
      }
    }
    return false;
  }
}

export const whatsappManager = new WhatsAppManager();
