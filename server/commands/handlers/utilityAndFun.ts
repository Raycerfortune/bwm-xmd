import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import QRCode from 'qrcode';
import { BOT_IDENTITY } from '../../config/constants.ts';
import { getDb } from '../../db/database.ts';
import type { RegisteredCommand } from '../types.ts';

const execFileAsync = promisify(execFile);

function safeEvaluateMath(expr: string): number {
  const clean = expr.replace(/\s+/g, '');
  if (!/^[0-9+\-*/().%^]+$/.test(clean) || clean.length > 80) {
    throw new Error('Only numbers and operators + - * / ( ) % ^ are allowed.');
  }
  // Tokenize & evaluate via recursive-descent parser (no eval / Function)
  let pos = 0;
  function peek(): string {
    return clean[pos] || '';
  }
  function parseExpr(): number {
    let val = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const op = clean[pos++];
      const rhs = parseTerm();
      val = op === '+' ? val + rhs : val - rhs;
    }
    return val;
  }
  function parseTerm(): number {
    let val = parsePower();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = clean[pos++];
      const rhs = parsePower();
      if ((op === '/' || op === '%') && rhs === 0) throw new Error('Division by zero.');
      val = op === '*' ? val * rhs : op === '/' ? val / rhs : val % rhs;
    }
    return val;
  }
  function parsePower(): number {
    const base = parseFactor();
    if (peek() === '^') {
      pos++;
      return Math.pow(base, parsePower());
    }
    return base;
  }
  function parseFactor(): number {
    if (peek() === '+') {
      pos++;
      return parseFactor();
    }
    if (peek() === '-') {
      pos++;
      return -parseFactor();
    }
    if (peek() === '(') {
      pos++;
      const inner = parseExpr();
      if (peek() !== ')') throw new Error('Mismatched parentheses.');
      pos++;
      return inner;
    }
    const start = pos;
    while (/[0-9.]/.test(peek())) pos++;
    if (pos === start) throw new Error('Invalid expression syntax.');
    const num = Number(clean.slice(start, pos));
    if (!Number.isFinite(num)) throw new Error('Invalid number.');
    return num;
  }

  const result = parseExpr();
  if (pos !== clean.length || !Number.isFinite(result)) {
    throw new Error('Invalid arithmetic expression.');
  }
  return result;
}

export const utilityAndFunCommands: RegisteredCommand[] = [
  // Category 7: WHATSAPP UTILITIES
  {
    name: 'jid',
    aliases: ['myjid', 'chatid', 'id'],
    categoryId: 7,
    categoryTitle: 'WHATSAPP UTILITIES',
    description: 'Show current WhatsApp chat JID, sender JID, role & paired session ID',
    usage: '.jid',
    minRole: 'USER',
    handler: async (ctx) => ({
      replyText: [
        `💬 *${BOT_IDENTITY.botName} WHATSAPP JID INSPECTOR*`,
        `◆ Chat JID: \`${ctx.chatJid}\``,
        `◆ Sender JID: \`${ctx.senderJid}\``,
        `◆ Access Role: *${ctx.senderRole}*`,
        `◆ Active Node: \`${ctx.sessionId}\``,
      ].join('\n'),
    }),
  },
  {
    name: 'quoted',
    aliases: ['inspectmsg', 'qinfo'],
    categoryId: 7,
    categoryTitle: 'WHATSAPP UTILITIES',
    description: 'Inspect quoted WhatsApp message text, stanza ID & attachment details',
    usage: '.quoted (reply to any message)',
    minRole: 'USER',
    handler: async (ctx) => {
      if (!ctx.quotedText && !ctx.quotedStanzaId && !ctx.quotedImageBuffer && !ctx.quotedAudioBuffer) {
        return { replyText: `Reply to any message with *${ctx.prefix}quoted* to inspect it.` };
      }
      return {
        replyText: [
          `💬 *QUOTED MESSAGE DETAILS*`,
          `◆ Stanza ID: \`${ctx.quotedStanzaId || 'N/A'}\``,
          `◆ Has Image: ${ctx.quotedImageBuffer ? 'YES' : 'NO'}`,
          `◆ Has Audio: ${ctx.quotedAudioBuffer ? 'YES' : 'NO'}`,
          ctx.quotedText ? `\n📝 *Text / Caption:*\n${ctx.quotedText.slice(0, 800)}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      };
    },
  },

  // Category 8: ANIME & OTAKU (alongside .anime)
  {
    name: 'character',
    aliases: ['animechar', 'char'],
    categoryId: 8,
    categoryTitle: 'ANIME & OTAKU',
    description: 'Search anime characters and lore via MyAnimeList Jikan API',
    usage: '.character <name>',
    minRole: 'USER',
    handler: async (ctx) => {
      const q = ctx.rawArgs.trim() || 'Sung Jinwoo';
      const res = await fetch(`https://api.jikan.moe/v4/characters?q=${encodeURIComponent(q)}&limit=1`, {
        signal: AbortSignal.timeout(12000),
      });
      const json = (await res.json()) as {
        data?: Array<{ name?: string; name_kanji?: string; favorites?: number; about?: string; url?: string }>;
      };
      const ch = json.data?.[0];
      if (!ch) return { replyText: `⛩️ No anime character found for "${q}".` };
      return {
        replyText: [
          `⛩️ *${ch.name}* ${ch.name_kanji ? `(${ch.name_kanji})` : ''}`,
          `Favorites: ${ch.favorites ?? 0}`,
          ``,
          (ch.about || 'No biography available.').slice(0, 460),
          ch.url ? `\n🔗 ${ch.url}` : '',
        ].join('\n'),
      };
    },
  },
  {
    name: 'topanime',
    aliases: ['animetop', 'trendinganime'],
    categoryId: 8,
    categoryTitle: 'ANIME & OTAKU',
    description: 'Fetch live top-ranked anime series from MyAnimeList',
    usage: '.topanime',
    minRole: 'USER',
    handler: async () => {
      const res = await fetch('https://api.jikan.moe/v4/top/anime?limit=6', {
        signal: AbortSignal.timeout(12000),
      });
      const json = (await res.json()) as {
        data?: Array<{ rank?: number; title?: string; score?: number; episodes?: number }>;
      };
      const lines = (json.data || []).map(
        (a, i) => `◆ *#${a.rank || i + 1} ${a.title}* — ⭐ ${a.score ?? '?'} (${a.episodes ?? '?'} eps)`,
      );
      return {
        replyText: `⛩️ *TOP ANIME RANKINGS*\n\n${lines.join('\n') || 'Unable to fetch rankings right now.'}`,
      };
    },
  },

  // Category 9: NEWS & FEEDS (alongside .news)
  {
    name: 'breaking',
    aliases: ['headlines', 'bbcnews'],
    categoryId: 9,
    categoryTitle: 'NEWS & FEEDS',
    description: 'Fetch latest breaking BBC World & Africa news headlines',
    usage: '.breaking',
    minRole: 'USER',
    handler: async () => {
      const res = await fetch('https://feeds.bbci.co.uk/news/world/africa/rss.xml', {
        signal: AbortSignal.timeout(12000),
      });
      const xml = await res.text();
      const titles = Array.from(xml.matchAll(/<item>[\s\S]*?<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>/g))
        .slice(0, 6)
        .map((m, idx) => `${idx + 1}. ${m[1].trim()}`);
      return {
        replyText: `📰 *BREAKING AFRICA & WORLD HEADLINES*\n\n${titles.join('\n') || 'No headlines available right now.'}`,
      };
    },
  },

  // Category 11: STICKERS & IMAGE FX
  {
    name: 'qr',
    aliases: ['qrcode', 'makeqr'],
    categoryId: 11,
    categoryTitle: 'STICKERS & IMAGE FX',
    description: 'Generate a real scannable PNG QR code from any link or text',
    usage: '.qr <text or url>',
    minRole: 'USER',
    handler: async (ctx) => {
      const text = ctx.rawArgs.trim() || ctx.quotedText?.trim() || '';
      if (!text) return { replyText: `Usage: ${ctx.prefix}qr <text or URL>` };
      const buffer = await QRCode.toBuffer(text.slice(0, 1200), { width: 512, margin: 2 });
      return {
        imageBuffer: {
          buffer,
          caption: `🎨 *${BOT_IDENTITY.botName} QR GENERATOR*\nEncoded: ${text.slice(0, 120)}`,
        },
      };
    },
  },
  {
    name: 'sticker',
    aliases: ['s', 'stiker', 'tosticker'],
    categoryId: 11,
    categoryTitle: 'STICKERS & IMAGE FX',
    description: 'Convert a quoted photo into a crisp 512x512 WhatsApp WebP sticker',
    usage: '.sticker (reply to an image)',
    minRole: 'USER',
    handler: async (ctx) => {
      if (!ctx.quotedImageBuffer) {
        return { replyText: `Reply to a photo with *${ctx.prefix}sticker* to convert it into a WhatsApp sticker.` };
      }
      const tmpIn = path.join(os.tmpdir(), `bwd_st_in_${Date.now()}_${crypto.randomInt(1000, 9999)}.png`);
      const tmpOut = path.join(os.tmpdir(), `bwd_st_out_${Date.now()}_${crypto.randomInt(1000, 9999)}.webp`);
      try {
        fs.writeFileSync(tmpIn, ctx.quotedImageBuffer);
        await execFileAsync('/usr/bin/ffmpeg', [
          '-y',
          '-i',
          tmpIn,
          '-vf',
          'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
          '-vcodec',
          'libwebp',
          '-lossless',
          '0',
          '-q:v',
          '80',
          tmpOut,
        ]);
        const webpBuf = fs.readFileSync(tmpOut);
        return { stickerBuffer: webpBuf };
      } finally {
        if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
        if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
      }
    },
  },

  // Category 13: GAMES & TRIVIA
  {
    name: 'trivia',
    aliases: ['quiz', 'question'],
    categoryId: 13,
    categoryTitle: 'GAMES & TRIVIA',
    description: 'Play a live general knowledge trivia question from OpenTDB',
    usage: '.trivia',
    minRole: 'USER',
    handler: async () => {
      const res = await fetch('https://opentdb.com/api.php?amount=1&type=multiple&encode=url3986', {
        signal: AbortSignal.timeout(10000),
      });
      const json = (await res.json()) as {
        results?: Array<{
          category?: string;
          difficulty?: string;
          question?: string;
          correct_answer?: string;
          incorrect_answers?: string[];
        }>;
      };
      const q = json.results?.[0];
      if (!q?.question || !q.correct_answer) {
        return { replyText: `🎮 Trivia service is busy right now. Try again in a moment!` };
      }
      const decode = (s: string) => decodeURIComponent(s);
      const choices = [q.correct_answer, ...(q.incorrect_answers || [])]
        .map(decode)
        .sort(() => crypto.randomInt(0, 3) - 1);
      return {
        replyText: [
          `🎮 *BWD-XMD LIVE TRIVIA* (${decode(q.category || 'General')} · ${decode(q.difficulty || 'medium').toUpperCase()})`,
          ``,
          `❓ ${decode(q.question)}`,
          ``,
          ...choices.map((c, idx) => `${['A', 'B', 'C', 'D'][idx] || idx + 1}. ${c}`),
          ``,
          `✅ Answer: ||*${decode(q.correct_answer)}*||`,
        ].join('\n'),
      };
    },
  },
  {
    name: 'roll',
    aliases: ['dice'],
    categoryId: 13,
    categoryTitle: 'GAMES & TRIVIA',
    description: 'Roll a fair N-sided dice (default 6 sides)',
    usage: '.roll [sides]',
    minRole: 'USER',
    handler: async (ctx) => {
      const sidesRaw = Number(ctx.argsList[0]);
      const sides = Number.isFinite(sidesRaw) && sidesRaw >= 2 && sidesRaw <= 1000 ? Math.floor(sidesRaw) : 6;
      const result = crypto.randomInt(1, sides + 1);
      return { replyText: `🎲 Rolled a *${sides}-sided* die: *${result}*` };
    },
  },
  {
    name: 'flip',
    aliases: ['coin', 'toss'],
    categoryId: 13,
    categoryTitle: 'GAMES & TRIVIA',
    description: 'Flip a fair cryptographic Heads/Tails coin',
    usage: '.flip',
    minRole: 'USER',
    handler: async () => {
      const side = crypto.randomInt(0, 2) === 0 ? 'HEADS' : 'TAILS';
      return { replyText: `🪙 Coin Toss Result: *${side}*` };
    },
  },

  // Category 14: DEV & NETWORK TOOLS
  {
    name: 'base64',
    aliases: ['b64'],
    categoryId: 14,
    categoryTitle: 'DEV & NETWORK TOOLS',
    description: 'Encode or decode Base64 strings cleanly',
    usage: '.base64 <encode|decode> <text>',
    minRole: 'USER',
    handler: async (ctx) => {
      const mode = (ctx.argsList[0] || '').toLowerCase();
      const payload = ctx.argsList.slice(1).join(' ').trim() || ctx.quotedText?.trim() || '';
      if (!payload || (mode !== 'encode' && mode !== 'decode')) {
        return { replyText: `Usage: ${ctx.prefix}base64 encode <text> OR ${ctx.prefix}base64 decode <base64>` };
      }
      const out =
        mode === 'encode'
          ? Buffer.from(payload, 'utf8').toString('base64')
          : Buffer.from(payload, 'base64').toString('utf8');
      return { replyText: `💻 *BASE64 ${mode.toUpperCase()}*\n\n\`${out}\`` };
    },
  },
  {
    name: 'hash',
    aliases: ['sha256', 'md5'],
    categoryId: 14,
    categoryTitle: 'DEV & NETWORK TOOLS',
    description: 'Generate SHA-256 and MD5 cryptographic hashes of text',
    usage: '.hash <text>',
    minRole: 'USER',
    handler: async (ctx) => {
      const text = ctx.rawArgs.trim() || ctx.quotedText?.trim() || '';
      if (!text) return { replyText: `Usage: ${ctx.prefix}hash <text>` };
      const sha256 = crypto.createHash('sha256').update(text).digest('hex');
      const md5 = crypto.createHash('md5').update(text).digest('hex');
      return {
        replyText: [
          `💻 *CRYPTOGRAPHIC HASHES*`,
          `◆ SHA-256: \`${sha256}\``,
          `◆ MD5: \`${md5}\``,
        ].join('\n'),
      };
    },
  },
  {
    name: 'json',
    aliases: ['formatjson', 'jsonfmt'],
    categoryId: 14,
    categoryTitle: 'DEV & NETWORK TOOLS',
    description: 'Validate and pretty-format raw JSON payloads',
    usage: '.json <raw json>',
    minRole: 'USER',
    handler: async (ctx) => {
      const raw = ctx.rawArgs.trim() || ctx.quotedText?.trim() || '';
      if (!raw) return { replyText: `Usage: ${ctx.prefix}json {"key":"value"}` };
      const parsed = JSON.parse(raw);
      return { replyText: `💻 *VALID JSON*\n\`\`\`\n${JSON.stringify(parsed, null, 2).slice(0, 2800)}\n\`\`\`` };
    },
  },
  {
    name: 'dns',
    aliases: ['nslookup', 'ip'],
    categoryId: 14,
    categoryTitle: 'DEV & NETWORK TOOLS',
    description: 'Perform live DNS A/AAAA/MX record lookup for a domain',
    usage: '.dns <domain>',
    minRole: 'USER',
    handler: async (ctx) => {
      const host = ctx.argsList[0]?.trim().replace(/^https?:\/\//i, '').split('/')[0];
      if (!host || !/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(host)) {
        return { replyText: `Usage: ${ctx.prefix}dns example.com` };
      }
      const [a4, mx] = await Promise.allSettled([dns.resolve4(host), dns.resolveMx(host)]);
      const aLines = a4.status === 'fulfilled' ? a4.value.join(', ') : 'None';
      const mxLines =
        mx.status === 'fulfilled'
          ? mx.value.slice(0, 4).map((m) => `${m.exchange} (${m.priority})`).join(', ')
          : 'None';
      return {
        replyText: [
          `💻 *DNS LOOKUP: ${host}*`,
          `◆ A (IPv4): ${aLines}`,
          `◆ MX (Mail): ${mxLines}`,
        ].join('\n'),
      };
    },
  },

  // Category 15: NOTES & REMINDERS
  {
    name: 'note',
    aliases: ['addnote', 'savenote'],
    categoryId: 15,
    categoryTitle: 'NOTES & REMINDERS',
    description: 'Save a private session-isolated note into your BWD-XMD vault',
    usage: '.note <title> | <content>',
    minRole: 'USER',
    handler: async (ctx) => {
      const raw = ctx.rawArgs.trim() || ctx.quotedText?.trim() || '';
      if (!raw) return { replyText: `Usage: ${ctx.prefix}note Shopping | Milk and bread` };
      const parts = raw.split('|');
      const title = (parts.length > 1 ? parts[0] : 'Quick Note').trim().slice(0, 80);
      const content = (parts.length > 1 ? parts.slice(1).join('|') : raw).trim().slice(0, 1500);
      const ownerJid = ctx.senderJid.split(':')[0];
      const info = getDb()
        .prepare(`INSERT INTO user_notes (session_id, owner_jid, title, content) VALUES (?, ?, ?, ?)`)
        .run(ctx.sessionId, ownerJid, title, content);
      return {
        replyText: `📝 Saved Note *#${info.lastInsertRowid}* — *${title}*\nUse *${ctx.prefix}notes* to view your saved notes.`,
      };
    },
  },
  {
    name: 'notes',
    aliases: ['listnotes', 'mynotes'],
    categoryId: 15,
    categoryTitle: 'NOTES & REMINDERS',
    description: 'List all saved personal notes for your WhatsApp account',
    usage: '.notes',
    minRole: 'USER',
    handler: async (ctx) => {
      const ownerJid = ctx.senderJid.split(':')[0];
      const rows = getDb()
        .prepare(
          `SELECT id, title, content, created_at FROM user_notes
           WHERE session_id = ? AND owner_jid = ? ORDER BY id DESC LIMIT 12`,
        )
        .all(ctx.sessionId, ownerJid) as Array<{ id: number; title: string; content: string; created_at: string }>;
      if (rows.length === 0) {
        return { replyText: `📝 You have no saved notes yet. Add one with *${ctx.prefix}note Title | Content*.` };
      }
      const list = rows.map((r) => `◆ *#${r.id} ${r.title}*\n  ↳ ${r.content.slice(0, 140)} _(${r.created_at})_`);
      return { replyText: `📝 *YOUR SAVED NOTES*\n\n${list.join('\n\n')}` };
    },
  },
  {
    name: 'delnote',
    aliases: ['rmnote'],
    categoryId: 15,
    categoryTitle: 'NOTES & REMINDERS',
    description: 'Delete one of your saved notes by its numeric ID',
    usage: '.delnote <id>',
    minRole: 'USER',
    handler: async (ctx) => {
      const id = Number(ctx.argsList[0]);
      if (!Number.isInteger(id) || id <= 0) return { replyText: `Usage: ${ctx.prefix}delnote <id>` };
      const ownerJid = ctx.senderJid.split(':')[0];
      const info = getDb()
        .prepare(`DELETE FROM user_notes WHERE id = ? AND session_id = ? AND owner_jid = ?`)
        .run(id, ctx.sessionId, ownerJid);
      return {
        replyText: info.changes > 0 ? `🗑️ Deleted note *#${id}*.` : `Note *#${id}* not found in your account.`,
      };
    },
  },
  {
    name: 'calc',
    aliases: ['math', 'calculate'],
    categoryId: 15,
    categoryTitle: 'NOTES & REMINDERS',
    description: 'Evaluate arithmetic expressions safely (+ - * / ^ % parentheses)',
    usage: '.calc (25 * 4) + 12.5',
    minRole: 'USER',
    handler: async (ctx) => {
      const expr = ctx.rawArgs.trim();
      if (!expr) return { replyText: `Usage: ${ctx.prefix}calc (25 * 4) + 12.5` };
      const value = safeEvaluateMath(expr);
      return { replyText: `🧮 *${expr}* = *${value}*` };
    },
  },
];
