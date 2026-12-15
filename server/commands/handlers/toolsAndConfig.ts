import {
  BOT_IDENTITY,
  getEastAfricaClock,
} from '../../config/constants.ts';
import { getDb, getSystemConfig, setSystemConfig } from '../../db/database.ts';
import {
  buildAntiDeleteRestoreBox,
  listRecoveredMessagesDecrypted,
  resetMenuRotation,
  updateGroupSetting,
} from '../../automations/automationEngine.ts';
import {
  buildWelcomeNotificationText,
  ensureWelcomeVoiceAssets,
} from '../../whatsapp/onboarding.ts';
import {
  createBotUpdate,
  getUpdateDeliveryStats,
} from '../../whatsapp/updateNotifier.ts';
import type { RegisteredCommand } from '../types.ts';
import fs from 'node:fs';

const START_TIME_MS = Date.now();

function formatUptime(ms: number): string {
  const sec = Math.floor(ms / 1000);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${d}d ${h}h ${m}m ${s}s`;
}

export const toolsAndConfigCommands: RegisteredCommand[] = [
  {
    name: 'ping',
    aliases: ['speed', 'alive', 'status'],
    categoryId: 16,
    categoryTitle: 'BOT SETTINGS',
    description: 'Check BWD-XMD live status and response latency',
    usage: '.ping',
    minRole: 'USER',
    handler: async (ctx) => {
      const clock = getEastAfricaClock();
      return {
        replyText: [
          `⚡ *${BOT_IDENTITY.botName} ONLINE*`,
          `Session: ${ctx.sessionId}`,
          `Uptime: ${formatUptime(Date.now() - START_TIME_MS)}`,
          `Time (EAT): ${clock.isoEAT}`,
          `AI Brain: ${BOT_IDENTITY.aiBrainName}`,
          `Permanent Keepalive: ACTIVE`,
        ].join('\n'),
      };
    },
  },
  {
    name: 'owner',
    aliases: ['admins', 'creator', 'dev', 'support'],
    categoryId: 3,
    categoryTitle: 'ADMIN & UPDATES',
    description: 'View verified Owner and Second Admin contacts',
    usage: '.owner',
    minRole: 'USER',
    handler: async () => ({
      replyText: [
        `*${BOT_IDENTITY.botName} OFFICIAL OWNERSHIP*`,
        ``,
        `👑 *OWNER:* ${BOT_IDENTITY.owner.name}`,
        `📞 Phone: ${BOT_IDENTITY.owner.phoneLocal} (+${BOT_IDENTITY.owner.phoneIntl})`,
        `✉️ Email: ${BOT_IDENTITY.owner.email}`,
        ``,
        `🛡️ *SECOND ADMIN:* ${BOT_IDENTITY.secondAdmin.name}`,
        `📞 Phone: ${BOT_IDENTITY.secondAdmin.phoneLocal} (+${BOT_IDENTITY.secondAdmin.phoneIntl})`,
        ``,
        `${BOT_IDENTITY.creditLine}`,
      ].join('\n'),
    }),
  },
  {
    name: 'broadcastupdate',
    aliases: ['sendupdate', 'pushupdate'],
    categoryId: 3,
    categoryTitle: 'ADMIN & UPDATES',
    description: 'Publish an update and automatically DM all paired WhatsApp numbers',
    usage: '.broadcastupdate <title> | <message>',
    minRole: 'ADMIN',
    handler: async (ctx) => {
      const raw = ctx.rawArgs.trim();
      if (!raw) {
        return {
          replyText: `Usage: ${ctx.prefix}broadcastupdate Update Title | Update details to DM every paired number`,
        };
      }
      const parts = raw.split('|');
      const title = parts.length > 1 ? parts[0].trim() : `${BOT_IDENTITY.botName} LIVE UPDATE`;
      const body = parts.length > 1 ? parts.slice(1).join('|').trim() : raw;
      const update = createBotUpdate({
        title,
        messageBody: body,
        createdBy: ctx.senderName || ctx.senderRole,
      });
      return {
        replyText: `🚀 Update *${update.version}* published. Dispatching automatic DM to all connected paired numbers...`,
        broadcastUpdateId: update.id,
      };
    },
  },
  {
    name: 'updatesettings',
    aliases: ['autoupdatedm', 'updatestatus'],
    categoryId: 3,
    categoryTitle: 'ADMIN & UPDATES',
    description: 'Toggle or view automatic update DM broadcaster settings',
    usage: '.updatesettings [on|off]',
    minRole: 'ADMIN',
    handler: async (ctx) => {
      const arg = ctx.argsList[0]?.toLowerCase();
      if (arg === 'on' || arg === 'true') setSystemConfig('update_dm_enabled', 'true');
      if (arg === 'off' || arg === 'false') setSystemConfig('update_dm_enabled', 'false');
      const stats = getUpdateDeliveryStats();
      return {
        replyText: [
          `🚀 *AUTO-UPDATE DM SETTINGS*`,
          `Auto-DM Enabled: *${stats.enabled ? 'ON' : 'OFF'}*`,
          `Latest Version: ${stats.latest?.version || 'None'}`,
          `Delivered Logs: ${stats.recentDeliveries.length}`,
        ].join('\n'),
      };
    },
  },
  {
    name: 'antidelete',
    aliases: ['antideletesettings', 'ad'],
    categoryId: 5,
    categoryTitle: 'ANTI-DELETE & VAULT',
    description: 'Configure automatic deleted-message recycling & chat restoration',
    usage: '.antidelete [on|off|chat on|chat off|owner on|owner off]',
    minRole: 'ADMIN',
    handler: async (ctx) => {
      const sub = ctx.argsList[0]?.toLowerCase();
      const val = ctx.argsList[1]?.toLowerCase();
      if (sub === 'on' || sub === 'true') setSystemConfig('antidelete_global', 'true');
      else if (sub === 'off' || sub === 'false') setSystemConfig('antidelete_global', 'false');
      else if (sub === 'chat' && (val === 'on' || val === 'off')) {
        setSystemConfig('antidelete_restore_in_chat', val === 'on' ? 'true' : 'false');
      } else if (sub === 'owner' && (val === 'on' || val === 'off')) {
        setSystemConfig('antidelete_alert_owner', val === 'on' ? 'true' : 'false');
      }

      return {
        replyText: [
          `🔐 *BWD-XMD ANTI-DELETE CONFIG*`,
          `Global Capture: *${getSystemConfig('antidelete_global', 'true') === 'true' ? 'ON' : 'OFF'}*`,
          `Restore in Chat Menu: *${getSystemConfig('antidelete_restore_in_chat', 'true') === 'true' ? 'ON' : 'OFF'}*`,
          `Alert Owner DM: *${getSystemConfig('antidelete_alert_owner', 'true') === 'true' ? 'ON' : 'OFF'}*`,
          `Vault Encryption: *AES-256-GCM*`,
          `Retention Window: *${getSystemConfig('antidelete_retention_hours', '48')}h*`,
        ].join('\n'),
      };
    },
  },
  {
    name: 'recovermsg',
    aliases: ['recycled', 'deletedmsgs', 'restoremsg'],
    categoryId: 5,
    categoryTitle: 'ANTI-DELETE & VAULT',
    description: 'Decrypt and list the latest deleted messages captured in this chat or globally',
    usage: '.recovermsg [all]',
    minRole: 'USER',
    handler: async (ctx) => {
      const isAll = ctx.argsList[0]?.toLowerCase() === 'all' && ctx.senderRole !== 'USER';
      const rows = listRecoveredMessagesDecrypted(12).filter(
        (r) => isAll || r.chat_jid === ctx.chatJid,
      );
      if (rows.length === 0) {
        return { replyText: `♻️ No deleted messages currently archived for this chat.` };
      }
      const lines = rows.slice(0, 6).map((r, i) => {
        const who = r.sender_name || r.sender_jid.split('@')[0];
        const preview = r.text_content === '[Encrypted]' ? `[${r.message_type}]` : r.text_content;
        return `${i + 1}. *${who}* (${r.deleted_at || r.created_at}):\n   ${preview.slice(0, 180)}`;
      });
      return {
        replyText: `╭━━━〔 BWD-XMD ANTI-DELETE ARCHIVE 〕━━━╮\n\n${lines.join('\n\n')}`,
      };
    },
  },
  {
    name: 'voiceassistant',
    aliases: ['vassistant', 'autovoice'],
    categoryId: 1,
    categoryTitle: 'BWD-XMD AI & VOICE',
    description: 'Configure automatic voice assistant replies to incoming voice notes',
    usage: '.voiceassistant [on|off|voice Charon|Kore|Puck|Fenrir|Zephyr]',
    minRole: 'ADMIN',
    handler: async (ctx) => {
      const a0 = ctx.argsList[0]?.toLowerCase();
      const a1 = ctx.argsList[1];
      if (a0 === 'on' || a0 === 'off') {
        setSystemConfig('voice_assistant_auto_reply', a0 === 'on' ? 'true' : 'false');
      } else if (a0 === 'voice' && a1) {
        setSystemConfig('voice_assistant_voice', a1);
      }
      return {
        replyText: [
          `🎙️ *VOICE ASSISTANT SETTINGS*`,
          `Auto-Reply to Voice Notes: *${getSystemConfig('voice_assistant_auto_reply', 'true') === 'true' ? 'ON' : 'OFF'}*`,
          `Active Studio Voice: *${getSystemConfig('voice_assistant_voice', 'Charon')}*`,
        ].join('\n'),
      };
    },
  },
  {
    name: 'welcome',
    aliases: ['welcomeaudio', 'welcomesettings', 'voicewelcome'],
    categoryId: 16,
    categoryTitle: 'BOT SETTINGS',
    description: 'Preview the BWD-XMD welcome message & 30s voice audio or toggle welcome settings',
    usage: '.welcome [on|off]',
    minRole: 'USER',
    handler: async (ctx) => {
      if (ctx.senderRole !== 'USER' && (ctx.argsList[0] === 'on' || ctx.argsList[0] === 'off')) {
        setSystemConfig('welcome_dm_enabled', ctx.argsList[0] === 'on' ? 'true' : 'false');
      }
      const { oggPath } = await ensureWelcomeVoiceAssets();
      const text = buildWelcomeNotificationText({
        phoneNumber: ctx.senderJid.split('@')[0],
        sessionName: ctx.sessionId,
        prefix: ctx.prefix,
      });
      return {
        voiceReply: {
          oggBuffer: fs.readFileSync(oggPath),
          captionText: text,
        },
      };
    },
  },
  {
    name: 'downloadsettings',
    aliases: ['dlsettings'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Configure download engine limits and allowed sources',
    usage: '.downloadsettings [on|off|maxsize <mb>]',
    minRole: 'ADMIN',
    handler: async (ctx) => {
      const a0 = ctx.argsList[0]?.toLowerCase();
      const a1 = ctx.argsList[1];
      if (a0 === 'on' || a0 === 'off') setSystemConfig('downloads_enabled', a0 === 'on' ? 'true' : 'false');
      if (a0 === 'maxsize' && a1 && Number(a1) >= 4) {
        setSystemConfig('downloads_max_size_mb', String(Math.min(100, Number(a1))));
      }
      return {
        replyText: [
          `⚙️ *DOWNLOADER SETTINGS*`,
          `Enabled: *${getSystemConfig('downloads_enabled', 'true')}*`,
          `Max File Size: *${getSystemConfig('downloads_max_size_mb', '64')} MB*`,
          `Concurrency: *${getSystemConfig('downloads_max_concurrent', '3')}*`,
          `Allowed Sources: *${getSystemConfig('downloads_allowed_sources', 'all')}*`,
        ].join('\n'),
      };
    },
  },
  {
    name: 'resetrotation',
    aliases: ['resetmenu'],
    categoryId: 6,
    categoryTitle: 'MENU MEDIA STUDIO',
    description: 'Reset .menu display photo rotation index back to the first media item',
    usage: '.resetrotation',
    minRole: 'ADMIN',
    handler: async () => {
      resetMenuRotation();
      return { replyText: `🔄 Menu media rotation order reset to index 0.` };
    },
  },
  {
    name: 'prefix',
    aliases: ['setprefix'],
    categoryId: 16,
    categoryTitle: 'BOT SETTINGS',
    description: 'View or change active bot command prefix',
    usage: '.prefix [symbol]',
    minRole: 'OWNER',
    handler: async (ctx) => {
      const next = ctx.argsList[0]?.trim();
      if (next && next.length <= 3) {
        setSystemConfig('prefix', next);
        return { replyText: `✅ Command prefix updated to: *${next}*` };
      }
      return { replyText: `Active command prefix: *${getSystemConfig('prefix', '.')}*` };
    },
  },
  {
    name: 'mode',
    aliases: ['botmode', 'public', 'private'],
    categoryId: 16,
    categoryTitle: 'BOT SETTINGS',
    description: 'Switch bot between public and owner/admin private mode',
    usage: '.mode <public|private>',
    minRole: 'OWNER',
    handler: async (ctx) => {
      const target =
        ctx.commandName === 'public' || ctx.commandName === 'private'
          ? ctx.commandName
          : ctx.argsList[0]?.toLowerCase();
      if (target === 'public' || target === 'private') {
        setSystemConfig('bot_mode', target);
        return { replyText: `🛡️ BWD-XMD mode switched to *${target.toUpperCase()}*.` };
      }
      return { replyText: `Current bot mode: *${getSystemConfig('bot_mode', 'public').toUpperCase()}*` };
    },
  },
  {
    name: 'autotyping',
    aliases: ['typing', 'autotype'],
    categoryId: 12,
    categoryTitle: 'AUTOMATIONS & CRON',
    description: 'View or toggle live WhatsApp typing indicator (composing...)',
    usage: '.autotyping [on|off|status]',
    minRole: 'ADMIN',
    handler: async (ctx) => {
      const arg = ctx.argsList[0]?.toLowerCase();
      if (arg === 'on' || arg === 'true' || arg === 'enable' || arg === 'active') {
        setSystemConfig('auto_typing', 'true');
      } else if (arg === 'off' || arg === 'false' || arg === 'disable' || arg === 'pause') {
        setSystemConfig('auto_typing', 'false');
      }
      const typingOn = getSystemConfig('auto_typing', 'true') !== 'false';
      const recOn = getSystemConfig('auto_recording', 'true') !== 'false';
      return {
        replyText: [
          `⌨️ *BWD-XMD AUTOTYPING INDICATOR*`,
          `Autotyping: *${typingOn ? 'ACTIVE (ON)' : 'PAUSED (OFF)'}*`,
          `Autorecording: *${recOn ? 'ACTIVE (ON)' : 'PAUSED (OFF)'}*`,
          `Modify anytime: ${ctx.prefix}autotyping on | ${ctx.prefix}autotyping off`,
        ].join('\n'),
      };
    },
  },
  {
    name: 'autorecording',
    aliases: ['recording', 'autorecord', 'rec'],
    categoryId: 12,
    categoryTitle: 'AUTOMATIONS & CRON',
    description: 'View or toggle live WhatsApp recording indicator (recording audio...)',
    usage: '.autorecording [on|off|status]',
    minRole: 'ADMIN',
    handler: async (ctx) => {
      const arg = ctx.argsList[0]?.toLowerCase();
      if (arg === 'on' || arg === 'true' || arg === 'enable' || arg === 'active') {
        setSystemConfig('auto_recording', 'true');
      } else if (arg === 'off' || arg === 'false' || arg === 'disable' || arg === 'pause') {
        setSystemConfig('auto_recording', 'false');
      }
      const recOn = getSystemConfig('auto_recording', 'true') !== 'false';
      const typingOn = getSystemConfig('auto_typing', 'true') !== 'false';
      return {
        replyText: [
          `🎙️ *BWD-XMD AUTORECORDING INDICATOR*`,
          `Autorecording: *${recOn ? 'ACTIVE (ON)' : 'PAUSED (OFF)'}*`,
          `Autotyping: *${typingOn ? 'ACTIVE (ON)' : 'PAUSED (OFF)'}*`,
          `Modify anytime: ${ctx.prefix}autorecording on | ${ctx.prefix}autorecording off`,
        ].join('\n'),
      };
    },
  },
  {
    name: 'presencesettings',
    aliases: ['presence', 'typingstatus'],
    categoryId: 16,
    categoryTitle: 'BOT SETTINGS',
    description: 'Inspect or modify both Autotyping and Autorecording WhatsApp presence settings',
    usage: '.presencesettings [on|off | typing on|off | recording on|off]',
    minRole: 'ADMIN',
    handler: async (ctx) => {
      const a0 = ctx.argsList[0]?.toLowerCase();
      const a1 = ctx.argsList[1]?.toLowerCase();
      if (a0 === 'on' || a0 === 'off') {
        const val = a0 === 'on' ? 'true' : 'false';
        setSystemConfig('auto_typing', val);
        setSystemConfig('auto_recording', val);
      } else if (a0 === 'typing' && (a1 === 'on' || a1 === 'off')) {
        setSystemConfig('auto_typing', a1 === 'on' ? 'true' : 'false');
      } else if ((a0 === 'recording' || a0 === 'rec') && (a1 === 'on' || a1 === 'off')) {
        setSystemConfig('auto_recording', a1 === 'on' ? 'true' : 'false');
      }
      const typingOn = getSystemConfig('auto_typing', 'true') !== 'false';
      const recOn = getSystemConfig('auto_recording', 'true') !== 'false';
      return {
        replyText: [
          `⚡ *BWD-XMD LIVE PRESENCE STATUS*`,
          `⌨️ Autotyping (composing): *${typingOn ? 'ACTIVE' : 'OFF'}*`,
          `🎙️ Autorecording (recording audio): *${recOn ? 'ACTIVE' : 'OFF'}*`,
          ``,
          `Controls: ${ctx.prefix}autotyping on|off · ${ctx.prefix}autorecording on|off`,
        ].join('\n'),
      };
    },
  },
  {
    name: 'antilink',
    aliases: ['groupwelcome', 'groupgoodbye'],
    categoryId: 4,
    categoryTitle: 'GROUP CONTROL',
    description: 'Toggle group moderation settings (antilink, welcome, goodbye)',
    usage: '.antilink <on|off>',
    minRole: 'ADMIN',
    handler: async (ctx) => {
      if (!ctx.isGroup) return { replyText: `This command can only be used inside a WhatsApp group.` };
      const val = ctx.argsList[0]?.toLowerCase() === 'on';
      const field =
        ctx.commandName === 'groupwelcome'
          ? 'welcome_enabled'
          : ctx.commandName === 'groupgoodbye'
            ? 'goodbye_enabled'
            : 'antilink_enabled';
      updateGroupSetting(ctx.chatJid, field, val);
      return { replyText: `👥 Updated *${field}* -> *${val ? 'ON' : 'OFF'}* for this group.` };
    },
  },
  {
    name: 'kick',
    aliases: ['promote', 'demote', 'mute', 'unmute'],
    categoryId: 4,
    categoryTitle: 'GROUP CONTROL',
    description: 'Group administration actions on mentioned/quoted users or group chat',
    usage: '.kick @user',
    minRole: 'ADMIN',
    handler: async (ctx) => {
      if (!ctx.isGroup) return { replyText: `Group command only.` };
      const action = ctx.commandName as 'kick' | 'promote' | 'demote' | 'mute' | 'unmute';
      return {
        replyText: `Executing group *${action}* action...`,
        groupAction: { type: action, targets: ctx.mentionedJids },
      };
    },
  },
  {
    name: 'news',
    aliases: ['kenyanews', 'technews', 'worldnews'],
    categoryId: 9,
    categoryTitle: 'NEWS & FEEDS',
    description: 'Fetch live BBC/World/Kenya RSS headlines',
    usage: '.news [kenya|tech|world]',
    minRole: 'USER',
    handler: async (ctx) => {
      const topic = (ctx.argsList[0] || ctx.commandName).toLowerCase();
      const feedUrl = topic.includes('tech')
        ? 'https://feeds.bbci.co.uk/news/technology/rss.xml'
        : topic.includes('kenya') || topic.includes('africa')
          ? 'https://feeds.bbci.co.uk/news/world/africa/rss.xml'
          : 'https://feeds.bbci.co.uk/news/world/rss.xml';
      const res = await fetch(feedUrl, { signal: AbortSignal.timeout(12000) });
      const xml = await res.text();
      const titles = Array.from(xml.matchAll(/<item>[\s\S]*?<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>/g))
        .slice(0, 6)
        .map((m, idx) => `${idx + 1}. ${m[1].trim()}`);
      return {
        replyText: `📰 *BWD-XMD LIVE HEADLINES (${topic.toUpperCase()})*\n\n${titles.join('\n') || 'No headlines available.'}`,
      };
    },
  },
  {
    name: 'anime',
    aliases: ['animesearch', 'manga', 'waifu'],
    categoryId: 8,
    categoryTitle: 'ANIME & OTAKU',
    description: 'Lookup real anime metadata via Jikan MyAnimeList API',
    usage: '.anime <title>',
    minRole: 'USER',
    handler: async (ctx) => {
      const q = ctx.rawArgs.trim() || 'Solo Leveling';
      const res = await fetch(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(q)}&limit=1`, {
        signal: AbortSignal.timeout(12000),
      });
      const json = (await res.json()) as {
        data?: Array<{ title?: string; score?: number; episodes?: number; status?: string; synopsis?: string; url?: string }>;
      };
      const item = json.data?.[0];
      if (!item) return { replyText: `⛩️ No anime results found for "${q}".` };
      return {
        replyText: [
          `⛩️ *${item.title}*`,
          `Score: ${item.score ?? 'N/A'} · Episodes: ${item.episodes ?? '?'} · ${item.status}`,
          ``,
          (item.synopsis || '').slice(0, 420),
          item.url ? `\n🔗 ${item.url}` : '',
        ].join('\n'),
      };
    },
  },
  {
    name: 'wiki',
    aliases: ['wikipedia', 'weather', 'crypto'],
    categoryId: 10,
    categoryTitle: 'WEB SEARCH & WIKI',
    description: 'Live Wikipedia lookup, live weather (wttr.in), or CoinGecko crypto price',
    usage: '.wiki <topic> | .weather <city> | .crypto <coin>',
    minRole: 'USER',
    handler: async (ctx) => {
      const q = ctx.rawArgs.trim() || (ctx.commandName === 'crypto' ? 'bitcoin' : 'Nairobi');
      if (ctx.commandName === 'weather') {
        const res = await fetch(`https://wttr.in/${encodeURIComponent(q)}?format=3`, {
          signal: AbortSignal.timeout(10000),
        });
        return { replyText: `🌦️ ${await res.text()}` };
      }
      if (ctx.commandName === 'crypto') {
        const id = q.toLowerCase();
        const res = await fetch(
          `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=usd,kes`,
          { signal: AbortSignal.timeout(10000) },
        );
        const json = (await res.json()) as Record<string, { usd?: number; kes?: number }>;
        const data = json[id];
        if (!data) return { replyText: `Coin "${q}" not found (try bitcoin, ethereum, solana).` };
        return { replyText: `🪙 *${id.toUpperCase()}*\nUSD: $${data.usd}\nKES: KES ${data.kes}` };
      }
      const res = await fetch(
        `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q)}`,
        { signal: AbortSignal.timeout(10000) },
      );
      const json = (await res.json()) as { title?: string; extract?: string };
      return {
        replyText: json.extract ? `📚 *${json.title}*\n\n${json.extract}` : `No Wikipedia summary found for "${q}".`,
      };
    },
  },
  {
    name: 'runtime',
    aliases: ['stats', 'info'],
    categoryId: 16,
    categoryTitle: 'BOT SETTINGS',
    description: 'Display system stats and active command logs',
    usage: '.runtime',
    minRole: 'USER',
    handler: async () => {
      const cmdCount = (getDb().prepare(`SELECT COUNT(*) as c FROM command_logs`).get() as { c: number }).c;
      const sessCount = (
        getDb().prepare(`SELECT COUNT(*) as c FROM whatsapp_sessions WHERE status = 'CONNECTED'`).get() as {
          c: number;
        }
      ).c;
      return {
        replyText: [
          `⚙️ *BWD-XMD RUNTIME*`,
          `Uptime: ${formatUptime(Date.now() - START_TIME_MS)}`,
          `Connected Nodes: ${sessCount}`,
          `Commands Executed: ${cmdCount}`,
          `Memory RSS: ${Math.round(process.memoryUsage().rss / (1024 * 1024))} MB`,
        ].join('\n'),
      };
    },
  },
];
