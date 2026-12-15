import fs from 'node:fs';
import {
  BOT_IDENTITY,
  MENU_CATEGORIES,
  SUPPORTED_DOWNLOAD_SOURCES,
  getEastAfricaClock,
} from '../../config/constants.ts';
import { getSystemConfig } from '../../db/database.ts';
import {
  askBwdAi,
  clearBwdAiHistory,
  convertWavBufferToWhatsAppOgg,
  runVoiceAssistantTurn,
  synthesizeSpeechWav,
} from '../../ai/geminiService.ts';
import {
  downloadExactMediaByInput,
  getDownloadStatsSummary,
  probeWebsiteUrl,
  searchMdundoTrack,
  searchYouTubeVideo,
} from '../../downloads/downloadEngine.ts';
import { getNextRotatingMenuMedia, listMenuMedia } from '../../automations/automationEngine.ts';
import { ensureMenuVoiceAsset } from '../../whatsapp/onboarding.ts';
import type { CommandExecutionContext, CommandExecutionResult, RegisteredCommand } from '../types.ts';
import {
  getCommandsByCategory,
  getDynamicCategoryCounts,
  getTotalDynamicCommandCount,
} from '../registry.ts';
import { applyMenuNavigationAction } from '../menuSessionStore.ts';

const MENU_PAGE_SIZE = 7;

interface CategoryTheme {
  topBorder: string;
  midBorder: string;
  botBorder: string;
  sideChar: string;
  accentLabel: string;
  footer: string;
}

const CATEGORY_THEMES: Record<number, CategoryTheme> = {
  1: {
    topBorder: '┏━━〔 🧠 BWD-XMD AI & VOICE 〕━━┓',
    midBorder: '┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫',
    botBorder: '┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛',
    sideChar: '┃',
    accentLabel: 'NEURAL CORE · VOICE SYNTHESIS',
    footer: '✦ BWD-XMD NEURAL ENGINE · CONVERSATIONAL & VOICE INTELLIGENCE ✦',
  },
  2: {
    topBorder: '╭━━〔 📥 MEDIA DOWNLOADER 〕━━╮',
    midBorder: '┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫',
    botBorder: '╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯',
    sideChar: '┃',
    accentLabel: '26-SOURCE VERIFIED MEDIA PIPELINE',
    footer: '⚡ DIRECT-TO-CHAT MEDIA · ANTI-TYPE-BEAT VERIFIED DOWNLOADS ⚡',
  },
  3: {
    topBorder: '╔══〔 🛡️ ADMIN & UPDATES 〕══╗',
    midBorder: '╠══════════════════════════════╣',
    botBorder: '╚══════════════════════════════╝',
    sideChar: '║',
    accentLabel: 'OWNER RBAC · BROADCAST CONTROL',
    footer: '👑 OWNER-LOCKED GOVERNANCE · GEORGE BUSH & DISMAS KE 👑',
  },
  4: {
    topBorder: '┌──〔 👥 GROUP CONTROL 〕──┐',
    midBorder: '├──────────────────────────────┤',
    botBorder: '└──────────────────────────────┘',
    sideChar: '│',
    accentLabel: 'MODERATION · ANTILINK · GUARD',
    footer: '🛡️ AUTOMATED GROUP SHIELD · CLEAN COMMUNITY ENFORCEMENT 🛡️',
  },
  5: {
    topBorder: '┏━━〔 🔐 ANTI-DELETE & VAULT 〕━━┓',
    midBorder: '┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫',
    botBorder: '┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛',
    sideChar: '┃',
    accentLabel: 'AES-256-GCM RECOVERY ARCHIVE',
    footer: '🔐 ZERO-LOSS CHAT PROTECTION · INSTANT RECYCLE & RESTORE 🔐',
  },
  6: {
    topBorder: '╭━━〔 🖼️ MENU MEDIA STUDIO 〕━━╮',
    midBorder: '┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫',
    botBorder: '╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯',
    sideChar: '┃',
    accentLabel: 'ROTATING BANNER & VISUAL VAULT',
    footer: '🎨 DYNAMIC VISUAL IDENTITY · AUTO-ROTATING MENU ENGINE 🎨',
  },
  7: {
    topBorder: '╔══〔 💬 WHATSAPP UTILITIES 〕══╗',
    midBorder: '╠══════════════════════════════╣',
    botBorder: '╚══════════════════════════════╝',
    sideChar: '║',
    accentLabel: 'JID & QUOTED MESSAGE DIAGNOSTICS',
    footer: '💬 PRECISION WHATSAPP INSPECTOR · MULTI-SESSION READY 💬',
  },
  8: {
    topBorder: '╭━━〔 ⛩️ ANIME & OTAKU 〕━━╮',
    midBorder: '┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫',
    botBorder: '╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯',
    sideChar: '┃',
    accentLabel: 'MYANIMELIST LIVE ARCHIVE',
    footer: '⛩️ OTAKU DATA FEED · SERIES, CHARACTERS & TOP RANKINGS ⛩️',
  },
  9: {
    topBorder: '┏━━〔 📰 NEWS & FEEDS 〕━━┓',
    midBorder: '┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫',
    botBorder: '┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛',
    sideChar: '┃',
    accentLabel: 'LIVE GLOBAL & KENYA HEADLINES',
    footer: '📰 REAL-TIME WIRE DISPATCH · WORLD, AFRICA & TECH NEWS 📰',
  },
  10: {
    topBorder: '┌──〔 🔎 WEB SEARCH & WIKI 〕──┐',
    midBorder: '├──────────────────────────────┤',
    botBorder: '└──────────────────────────────┘',
    sideChar: '│',
    accentLabel: 'ENCYCLOPEDIA · WEATHER · CRYPTO',
    footer: '🔎 LIVE KNOWLEDGE STREAM · WIKIPEDIA, METEO & COIN RATES 🔎',
  },
  11: {
    topBorder: '╭━━〔 🎨 STICKERS & IMAGE FX 〕━━╮',
    midBorder: '┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫',
    botBorder: '╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯',
    sideChar: '┃',
    accentLabel: 'WEBP STICKER & QR MATRIX LAB',
    footer: '🎨 CREATIVE MEDIA FORGE · INSTANT STICKERS & QR CODES 🎨',
  },
  12: {
    topBorder: '┏━━〔 ⚡ AUTOMATIONS & CRON 〕━━┓',
    midBorder: '┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫',
    botBorder: '┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛',
    sideChar: '┃',
    accentLabel: 'LIVE PRESENCE & AUTO-ENGINE',
    footer: '⚡ AUTOTYPING & AUTORECORDING · 24/7 CONTINUOUS PRESENCE ⚡',
  },
  13: {
    topBorder: '╔══〔 🎮 GAMES & TRIVIA 〕══╗',
    midBorder: '╠══════════════════════════════╣',
    botBorder: '╚══════════════════════════════╝',
    sideChar: '║',
    accentLabel: 'INTERACTIVE ARENA & RNG',
    footer: '🎮 FAIR CRYPTOGRAPHIC PLAY · LIVE TRIVIA, DICE & TOSS 🎮',
  },
  14: {
    topBorder: '┌──〔 💻 DEV & NETWORK TOOLS 〕──┐',
    midBorder: '├──────────────────────────────┤',
    botBorder: '└──────────────────────────────┘',
    sideChar: '│',
    accentLabel: 'HASHING · BASE64 · JSON · DNS',
    footer: '💻 DEVELOPER UTILITY BELT · FAST DIAGNOSTICS IN CHAT 💻',
  },
  15: {
    topBorder: '╭━━〔 📝 NOTES & REMINDERS 〕━━╮',
    midBorder: '┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫',
    botBorder: '╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯',
    sideChar: '┃',
    accentLabel: 'ISOLATED VAULT NOTES & MATH',
    footer: '📝 PERSONAL WORKSPACE · PRIVATE PER-SESSION STORAGE 📝',
  },
  16: {
    topBorder: '┏━━〔 ⚙️ BOT SETTINGS 〕━━┓',
    midBorder: '┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫',
    botBorder: '┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛',
    sideChar: '┃',
    accentLabel: 'SYSTEM CORE & CONFIGURATION',
    footer: '⚙️ BWD-XMD SYSTEM KERNEL · PERMANENT CONNECTION ENGINE ⚙️',
  },
};

function formatMainDashboard(ctx: CommandExecutionContext): string {
  const clock = getEastAfricaClock();
  const userTag = `@${ctx.senderJid.split('@')[0]}`;
  const counts = getDynamicCategoryCounts();
  const totalDynamic = getTotalDynamicCommandCount();

  const verticalCategoryLines = MENU_CATEGORIES.map((c) => {
    const numStr = String(c.id).padStart(2, '0');
    const cmdCount = counts.get(c.id) ?? 0;
    return `┃ *[${numStr}]* ${c.title} *[${String(cmdCount).padStart(2, '0')}]*`;
  });

  return [
    `┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓`,
    `┃ ✦ *BWD-XMD COMMAND DASHBOARD* ✦`,
    `┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛`,
    `◈ *USER:* ${userTag}`,
    `◈ *CLOCK:* ${clock.dateStr} · ${clock.timeStr}`,
    `◈ *NODE:* ${ctx.sessionId}`,
    `◈ *COMMANDS:* ${totalDynamic} Live · 16 Categories`,
    ``,
    `━━〔 *SELECT CATEGORY (01–16)* 〕━━`,
    ``,
    ...verticalCategoryLines,
    ``,
    `━━〔 *NAVIGATION* 〕━━`,
    `▸ Reply directly to this message with *01*–*16*`,
    `▸ Or send *${ctx.prefix}menu <01–16>*`,
    ``,
    `_${BOT_IDENTITY.creditLine}_`,
  ].join('\n');
}

function formatCategoryDashboard(
  ctx: CommandExecutionContext,
  catId: number,
  requestedPage: number,
): string {
  const cat = MENU_CATEGORIES.find((c) => c.id === catId);
  if (!cat) return formatMainDashboard(ctx);

  const theme = CATEGORY_THEMES[cat.id] || CATEGORY_THEMES[1];
  const allCmds = getCommandsByCategory(cat.id);
  const totalPages = Math.max(1, Math.ceil(allCmds.length / MENU_PAGE_SIZE));
  const curPage = Math.min(Math.max(1, requestedPage), totalPages);
  const sliceCmds = allCmds.slice((curPage - 1) * MENU_PAGE_SIZE, curPage * MENU_PAGE_SIZE);

  const commandBlocks: string[] = [];
  for (const cmd of sliceCmds) {
    commandBlocks.push(`◆ *${ctx.prefix}${cmd.name}*`);
    commandBlocks.push(`  ↳ ${cmd.description}`);
  }
  if (commandBlocks.length === 0) {
    commandBlocks.push(`◆ *${ctx.prefix}menu*`);
    commandBlocks.push(`  ↳ Return to the main 16-category dashboard`);
  }

  const navHints = [
    totalPages > 1 ? `${theme.sideChar} • Reply *NEXT* / *PREV* / *PAGE <n>* to paginate` : null,
    `${theme.sideChar} • Reply *01*–*16* to switch category`,
    `${theme.sideChar} • Reply *BACK* for previous view`,
    `${theme.sideChar} • Reply *MENU* or *0* for main dashboard`,
  ].filter((x): x is string => Boolean(x));

  return [
    theme.topBorder,
    `${theme.sideChar} CATEGORY ID: [${String(cat.id).padStart(2, '0')}/16]`,
    `${theme.sideChar} MODULE: ${theme.accentLabel}`,
    `${theme.sideChar} COMMANDS: ${allCmds.length} · PAGE ${curPage}/${totalPages}`,
    theme.midBorder,
    `${theme.sideChar} ${cat.description}`,
    theme.midBorder,
    ``,
    ...commandBlocks,
    ``,
    theme.midBorder,
    ...navHints,
    theme.botBorder,
    ``,
    `_${theme.footer}_`,
  ].join('\n');
}

async function handleMenu(ctx: CommandExecutionContext): Promise<CommandExecutionResult> {
  const rawArg = ctx.rawArgs.trim();

  const nextState = applyMenuNavigationAction({
    sessionId: ctx.sessionId,
    chatJid: ctx.chatJid,
    senderJid: ctx.senderJid,
    actionArg: rawArg || 'menu',
    quotedText: ctx.quotedText,
    getTotalPagesForCategory: (catId) => {
      const count = getCommandsByCategory(catId).length;
      return Math.max(1, Math.ceil(count / MENU_PAGE_SIZE));
    },
  });

  if (nextState.view === 'CATEGORY' && nextState.categoryId) {
    const replyText = formatCategoryDashboard(ctx, nextState.categoryId, nextState.page || 1);
    return {
      replyText,
      isMenuMessage: true,
    };
  }

  const replyText = formatMainDashboard(ctx);

  // When user directly opens .menu (not replying BACK/MENU inside navigation), attach rotating media + welcome voice note
  if (!ctx.isMenuReply && !rawArg) {
    const { item, buffer } = getNextRotatingMenuMedia();
    const menuVoiceBuffer = await ensureMenuVoiceAsset().catch(() => undefined);
    return {
      replyText,
      isMenuMessage: true,
      ...(item && buffer ? { menuMedia: { item, buffer } } : {}),
      ...(menuVoiceBuffer ? { menuVoiceBuffer } : {}),
    };
  }

  return {
    replyText,
    isMenuMessage: true,
  };
}

async function handleAiPrompt(ctx: CommandExecutionContext): Promise<CommandExecutionResult> {
  const prompt = ctx.rawArgs.trim() || ctx.quotedText?.trim() || '';
  if (!prompt) {
    return { replyText: `Usage: ${ctx.prefix}${ctx.commandName} <your question or prompt>` };
  }
  const answer = await askBwdAi({
    prompt,
    chatJid: ctx.chatJid,
    roleLabel: ctx.senderRole,
  });
  return { replyText: `*${BOT_IDENTITY.aiBrainName} AI*\n\n${answer}` };
}

async function handleVoiceAssistant(ctx: CommandExecutionContext): Promise<CommandExecutionResult> {
  const prompt = ctx.rawArgs.trim() || ctx.quotedText?.trim() || '';
  if (!prompt && !ctx.quotedAudioBuffer) {
    return {
      replyText: `Usage: ${ctx.prefix}${ctx.commandName} <question> or reply to a voice note with ${ctx.prefix}voice`,
    };
  }

  const turn = await runVoiceAssistantTurn({
    audioBuffer: ctx.quotedAudioBuffer,
    audioMimeType: ctx.quotedAudioMime,
    textPrompt: prompt || undefined,
    chatJid: ctx.chatJid,
    roleLabel: ctx.senderRole,
  });

  return {
    voiceReply: {
      oggBuffer: turn.oggBuffer,
      captionText: `🎙️ *${BOT_IDENTITY.aiBrainName} Voice Assistant*\n> _"${turn.transcript.slice(0, 120)}"_\n\n${turn.replyText}`,
    },
  };
}

async function handleTts(ctx: CommandExecutionContext): Promise<CommandExecutionResult> {
  const text = ctx.rawArgs.trim() || ctx.quotedText?.trim() || '';
  if (!text) {
    return { replyText: `Usage: ${ctx.prefix}${ctx.commandName} <text to speak>` };
  }
  const wav = await synthesizeSpeechWav({ text });
  const oggBuffer = await convertWavBufferToWhatsAppOgg(wav);
  return {
    voiceReply: {
      oggBuffer,
      captionText: `🔊 *${BOT_IDENTITY.botName} TTS Voice*`,
    },
  };
}

function makeDownloadHandler(
  requestedMode: 'auto' | 'video' | 'audio' | 'image' | 'gif' | 'document' | 'apk',
  preferredSource = 'auto',
  exampleHint?: string,
) {
  return async (ctx: CommandExecutionContext): Promise<CommandExecutionResult> => {
    const input = ctx.rawArgs.trim() || ctx.quotedText?.trim() || '';
    if (!input) {
      const sample =
        exampleHint ||
        (preferredSource === 'mdundo'
          ? 'Sauti Sol Suzanna'
          : preferredSource === 'youtube'
            ? 'https://youtube.com/watch?v=...'
            : preferredSource === 'npm'
              ? 'lodash'
              : preferredSource === 'github'
                ? 'https://github.com/owner/repo'
                : 'https://example.com/media');
      return {
        replyText: `Usage: ${ctx.prefix}${ctx.commandName} <URL or exact title>\nExample: ${ctx.prefix}${ctx.commandName} ${sample}`,
      };
    }

    const prepared = await downloadExactMediaByInput({
      input,
      requestedMode,
      preferredSource,
      requestedBy: `${ctx.senderName} (${ctx.senderJid.split('@')[0]})`,
    });

    return {
      downloadedMedia: {
        ...prepared.whatsappMedia,
        recordId: prepared.record.id,
      },
    };
  };
}

export const intelligenceAndMediaCommands: RegisteredCommand[] = [
  {
    name: 'menu',
    aliases: ['help', 'list', 'start', 'cmds'],
    categoryId: 1,
    categoryTitle: 'BWD-XMD AI & VOICE',
    description: 'Display BWD-XMD rotating menu media, toolbar categories & welcome voice note',
    usage: '.menu [1-16]',
    minRole: 'USER',
    handler: handleMenu,
  },
  {
    name: 'ai',
    aliases: ['ask', 'gpt', 'bwd', 'bwdai', 'chat', 'gemini'],
    categoryId: 1,
    categoryTitle: 'BWD-XMD AI & VOICE',
    description: 'Ask the BWD-XMD AI brain any question',
    usage: '.ai <question>',
    minRole: 'USER',
    handler: handleAiPrompt,
  },
  {
    name: 'clearai',
    aliases: ['resetai', 'newchat'],
    categoryId: 1,
    categoryTitle: 'BWD-XMD AI & VOICE',
    description: 'Clear BWD-XMD AI conversation memory for this chat',
    usage: '.clearai',
    minRole: 'USER',
    handler: async (ctx) => {
      clearBwdAiHistory(ctx.chatJid);
      return { replyText: `✅ BWD-XMD AI memory cleared for this chat.` };
    },
  },
  {
    name: 'code',
    aliases: ['debug', 'script', 'devai'],
    categoryId: 1,
    categoryTitle: 'BWD-XMD AI & VOICE',
    description: 'Generate or debug code using BWD-XMD AI',
    usage: '.code <task>',
    minRole: 'USER',
    handler: async (ctx) => {
      const prompt = ctx.rawArgs.trim();
      if (!prompt) return { replyText: `Usage: ${ctx.prefix}code <coding request>` };
      const answer = await askBwdAi({
        prompt: `Act as an expert software engineer. Solve cleanly:\n${prompt}`,
        chatJid: ctx.chatJid,
        roleLabel: ctx.senderRole,
      });
      return { replyText: answer };
    },
  },
  {
    name: 'summarize',
    aliases: ['tldr', 'sum'],
    categoryId: 1,
    categoryTitle: 'BWD-XMD AI & VOICE',
    description: 'Summarize quoted text or provided content',
    usage: '.summarize <text>',
    minRole: 'USER',
    handler: async (ctx) => {
      const text = ctx.rawArgs.trim() || ctx.quotedText?.trim() || '';
      if (!text) return { replyText: `Reply to a message or pass text: ${ctx.prefix}summarize <text>` };
      const answer = await askBwdAi({
        prompt: `Provide a concise bulleted summary of:\n${text}`,
        chatJid: ctx.chatJid,
        roleLabel: ctx.senderRole,
      });
      return { replyText: answer };
    },
  },
  {
    name: 'translate',
    aliases: ['tr'],
    categoryId: 1,
    categoryTitle: 'BWD-XMD AI & VOICE',
    description: 'Translate text into any target language (default English/Swahili)',
    usage: '.translate <lang> <text>',
    minRole: 'USER',
    handler: async (ctx) => {
      const text = ctx.rawArgs.trim() || ctx.quotedText?.trim() || '';
      if (!text) return { replyText: `Usage: ${ctx.prefix}translate Swahili Hello friend` };
      const answer = await askBwdAi({
        prompt: `Translate the following accurately and return only the translation and detected source language:\n${text}`,
        chatJid: ctx.chatJid,
        roleLabel: ctx.senderRole,
      });
      return { replyText: answer };
    },
  },
  {
    name: 'voice',
    aliases: ['askvoice', 'voiceai', 'va'],
    categoryId: 1,
    categoryTitle: 'BWD-XMD AI & VOICE',
    description: 'BWD-XMD Voice Assistant: speaks answer as real WhatsApp voice note',
    usage: '.voice <question or reply to voice note>',
    minRole: 'USER',
    handler: handleVoiceAssistant,
  },
  {
    name: 'tts',
    aliases: ['say', 'speak'],
    categoryId: 1,
    categoryTitle: 'BWD-XMD AI & VOICE',
    description: 'Convert exact text into a WhatsApp voice message',
    usage: '.tts <text>',
    minRole: 'USER',
    handler: handleTts,
  },
  {
    name: 'download',
    aliases: ['dl', 'get', 'fetch'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Search all 24 verified sources or fetch direct URL into current DM',
    usage: '.download <URL or exact title>',
    minRole: 'USER',
    handler: makeDownloadHandler('auto', 'auto'),
  },
  {
    name: 'mdundo',
    aliases: ['mdundodl', 'ke_song'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Search & download exact MP3 song from Mdundo.com directly into DM',
    usage: '.mdundo <song title or URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('audio', 'mdundo', 'Sauti Sol Suzanna'),
  },
  {
    name: 'youtube',
    aliases: ['yt', 'ytdl', 'ytmp4'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download exact video from YouTube directly into DM',
    usage: '.youtube <URL or title>',
    minRole: 'USER',
    handler: makeDownloadHandler('video', 'youtube', 'https://youtube.com/watch?v=...'),
  },
  {
    name: 'ytmp3',
    aliases: ['ytaudio', 'ytsong'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download exact YouTube track as MP3 directly into DM',
    usage: '.ytmp3 <URL or song title>',
    minRole: 'USER',
    handler: makeDownloadHandler('audio', 'youtube', 'https://youtube.com/watch?v=...'),
  },
  {
    name: 'ytmusic',
    aliases: ['youtubemusic', 'ytm'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download exact audio from YouTube Music directly into DM',
    usage: '.ytmusic <URL or song title>',
    minRole: 'USER',
    handler: makeDownloadHandler('audio', 'youtube_music', 'https://music.youtube.com/watch?v=...'),
  },
  {
    name: 'song',
    aliases: ['music', 'play', 'mp3', 'audio'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Multi-source exact audio/song search across all integrated catalogs',
    usage: '.song <song title or URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('audio', 'auto', 'Sauti Sol Suzanna'),
  },
  {
    name: 'video',
    aliases: ['mp4', 'mp4dl', 'vid'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Multi-source exact video download directly into WhatsApp DM',
    usage: '.video <URL or title>',
    minRole: 'USER',
    handler: makeDownloadHandler('video', 'auto'),
  },
  {
    name: 'audiomack',
    aliases: ['amdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Resolve public Audiomack audio directly into DM (no DRM bypass)',
    usage: '.audiomack <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('audio', 'auto', 'https://audiomack.com/...'),
  },
  {
    name: 'soundcloud',
    aliases: ['sc', 'scdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Search or download genuine SoundCloud song audio directly into DM',
    usage: '.soundcloud <song title or URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('audio', 'soundcloud', 'Alan Walker Faded'),
  },
  {
    name: 'audius',
    aliases: ['audiusdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Search or download genuine song MP3 from Audius directly into DM',
    usage: '.audius <song title or URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('audio', 'audius', 'https://audius.co/...'),
  },
  {
    name: 'bandcamp',
    aliases: ['bcdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download public Bandcamp track audio directly into DM',
    usage: '.bandcamp <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('audio', 'auto', 'https://artist.bandcamp.com/track/...'),
  },
  {
    name: 'boomplay',
    aliases: ['bpdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Inspect Boomplay track URL and report public availability honestly',
    usage: '.boomplay <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('audio', 'auto', 'https://boomplay.com/...'),
  },
  {
    name: 'spotify',
    aliases: ['spdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Check Spotify track metadata & DRM restriction notice (no DRM bypass)',
    usage: '.spotify <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('audio', 'auto', 'https://open.spotify.com/track/...'),
  },
  {
    name: 'applemusic',
    aliases: ['itunesdl', 'amusic'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Check Apple Music track metadata & FairPlay DRM notice',
    usage: '.applemusic <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('audio', 'auto', 'https://music.apple.com/...'),
  },
  {
    name: 'tiktok',
    aliases: ['tt', 'ttdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download TikTok video without watermark directly into DM',
    usage: '.tiktok <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('video', 'auto', 'https://tiktok.com/@user/video/...'),
  },
  {
    name: 'instagram',
    aliases: ['ig', 'igdl', 'reel'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download public Instagram reel/image directly into DM',
    usage: '.instagram <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('auto', 'auto', 'https://instagram.com/reel/...'),
  },
  {
    name: 'facebook',
    aliases: ['fb', 'fbdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download public Facebook video directly into DM',
    usage: '.facebook <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('video', 'auto', 'https://facebook.com/...'),
  },
  {
    name: 'twitter',
    aliases: ['x', 'xdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download X/Twitter video or photo directly into DM',
    usage: '.twitter <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('auto', 'auto', 'https://x.com/user/status/...'),
  },
  {
    name: 'dailymotion',
    aliases: ['dmdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download public Dailymotion MP4 video directly into DM',
    usage: '.dailymotion <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('video', 'auto', 'https://dailymotion.com/video/...'),
  },
  {
    name: 'vimeo',
    aliases: ['vimeodl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download public Vimeo progressive MP4 directly into DM',
    usage: '.vimeo <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('video', 'auto', 'https://vimeo.com/...'),
  },
  {
    name: 'archive',
    aliases: ['archiveorg', 'ia'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Search or download genuine media/books from Internet Archive',
    usage: '.archive <URL or query>',
    minRole: 'USER',
    handler: makeDownloadHandler('auto', 'archive_org', 'Apollo 11 audio'),
  },
  {
    name: 'wikimedia',
    aliases: ['commons', 'wikimediadl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Search or download Wikimedia Commons media directly into DM',
    usage: '.wikimedia <URL or query>',
    minRole: 'USER',
    handler: makeDownloadHandler('auto', 'wikimedia', 'Mount Kenya'),
  },
  {
    name: 'pixabay',
    aliases: ['pixabaydl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download public stock media from Pixabay URL directly into DM',
    usage: '.pixabay <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('auto', 'auto', 'https://pixabay.com/...'),
  },
  {
    name: 'pexels',
    aliases: ['pexelsdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download public stock photo/video from Pexels URL directly into DM',
    usage: '.pexels <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('auto', 'auto', 'https://pexels.com/...'),
  },
  {
    name: 'mixkit',
    aliases: ['mixkitdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download public stock video/audio from Mixkit URL directly into DM',
    usage: '.mixkit <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('auto', 'auto', 'https://mixkit.co/...'),
  },
  {
    name: 'github',
    aliases: ['gh', 'ghdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Search or download GitHub repository archive or latest release asset',
    usage: '.github <owner/repo or URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('document', 'github', 'https://github.com/lodash/lodash'),
  },
  {
    name: 'gitlab',
    aliases: ['gldl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download GitLab repository archive or raw file directly into DM',
    usage: '.gitlab <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('document', 'auto', 'https://gitlab.com/...'),
  },
  {
    name: 'sourceforge',
    aliases: ['sfdl'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download verified binary/release file from SourceForge URL',
    usage: '.sourceforge <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('document', 'auto', 'https://sourceforge.net/...'),
  },
  {
    name: 'npm',
    aliases: ['npmdl', 'npmpkg'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Fetch genuine npm package .tgz tarball directly into DM',
    usage: '.npm <package name or npmjs.com URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('document', 'npm', 'lodash'),
  },
  {
    name: 'image',
    aliases: ['img', 'imgdl', 'photo'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download direct image from URL or Wikimedia into DM',
    usage: '.image <URL or query>',
    minRole: 'USER',
    handler: makeDownloadHandler('image', 'auto'),
  },
  {
    name: 'document',
    aliases: ['doc', 'pdfdl', 'zipdl', 'file'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download PDF, ZIP, TGZ, or publisher document directly into DM',
    usage: '.document <URL or query>',
    minRole: 'USER',
    handler: makeDownloadHandler('document', 'auto'),
  },
  {
    name: 'apk',
    aliases: ['apkdl', 'fdroid'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Download Android APK from F-Droid, GitHub Release, or direct APK URL',
    usage: '.apk <URL>',
    minRole: 'USER',
    handler: makeDownloadHandler('apk', 'auto'),
  },
  {
    name: 'probe',
    aliases: ['inspecturl', 'mdundosearch', 'ytsearch'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'Search Mdundo/YouTube or inspect downloadable media streams on a URL',
    usage: '.probe <URL or query>',
    minRole: 'USER',
    handler: async (ctx) => {
      const q = ctx.rawArgs.trim();
      if (!q) return { replyText: `Usage: ${ctx.prefix}${ctx.commandName} <URL or search query>` };
      if (ctx.commandName === 'mdundosearch') {
        const res = await searchMdundoTrack(q);
        return { replyText: `🎵 *Mdundo Match*\nTitle: ${res.title}\nPage: ${res.songPageUrl}` };
      }
      if (ctx.commandName === 'ytsearch') {
        const res = await searchYouTubeVideo(q);
        return { replyText: `🎬 *YouTube Match*\nTitle: ${res.title}\nURL: ${res.url}` };
      }
      const probe = await probeWebsiteUrl(q);
      const list = probe.mediaItems.slice(0, 5).map((m, i) => `${i + 1}. [${m.type.toUpperCase()}] ${m.url}`);
      return {
        replyText: `🔎 *Media Probe: ${probe.title}*\nSite: ${probe.siteName}\nFound ${probe.mediaItems.length} stream(s):\n${list.join('\n') || 'None'}`,
      };
    },
  },
  {
    name: 'downloadsources',
    aliases: ['dlsources', 'sources'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: `List all ${SUPPORTED_DOWNLOAD_SOURCES.length} verified download sources supported by BWD-XMD`,
    usage: '.downloadsources',
    minRole: 'USER',
    handler: async () => {
      const lines = SUPPORTED_DOWNLOAD_SOURCES.map(
        (s, i) => `${String(i + 1).padStart(2, '0')}. *${s.name}* — ${s.url}`,
      );
      return {
        replyText: [
          `╭━━━〔 BWD-XMD ${SUPPORTED_DOWNLOAD_SOURCES.length} DOWNLOAD SOURCES 〕━━━╮`,
          `Every download command searches & verifies official track metadata + SHA-256 integrity across supported sources honestly (rejecting type beats & parodies):`,
          ``,
          ...lines,
          ``,
          `_Respects copyright, access restrictions & platform DRM terms. Never fabricates files._`,
        ].join('\n'),
      };
    },
  },
  {
    name: 'downloadstats',
    aliases: ['dlstats'],
    categoryId: 2,
    categoryTitle: 'MEDIA DOWNLOADER',
    description: 'View download engine statistics and queue state',
    usage: '.downloadstats',
    minRole: 'USER',
    handler: async () => {
      const s = getDownloadStatsSummary();
      return {
        replyText: [
          `📊 *BWD-XMD DOWNLOAD STATS*`,
          `Total Jobs: ${s.total} · Completed: ${s.completed} · Failed: ${s.failed}`,
          `Sent to Chat: ${s.sentToChat}`,
          `Queue: ${s.queue.activeCount}/${s.queue.maxConcurrent} active (${s.queue.queuedCount} queued)`,
        ].join('\n'),
      };
    },
  },
  {
    name: 'menumedia',
    aliases: ['mediastatus'],
    categoryId: 6,
    categoryTitle: 'MENU MEDIA STUDIO',
    description: 'View count of active rotating .menu display photos',
    usage: '.menumedia',
    minRole: 'USER',
    handler: async () => {
      const all = listMenuMedia();
      const enabled = all.filter((m) => m.enabled === 1);
      return {
        replyText: `🖼️ *BWD-XMD MENU MEDIA VAULT*\nTotal Registered: ${all.length}\nEnabled for Rotation: ${enabled.length}\nCurrent Index: ${getSystemConfig('menu_rotation_index', '0')}`,
      };
    },
  },
];
