import { BOT_IDENTITY, MENU_CATEGORIES } from '../config/constants.ts';
import { getDb } from '../db/database.ts';
import { intelligenceAndMediaCommands } from './handlers/intelligenceAndMedia.ts';
import { toolsAndConfigCommands } from './handlers/toolsAndConfig.ts';
import { utilityAndFunCommands } from './handlers/utilityAndFun.ts';
import type {
  CommandExecutionContext,
  CommandExecutionResult,
  CommandSenderRole,
  RegisteredCommand,
} from './types.ts';

const ALL_COMMANDS: RegisteredCommand[] = [];
const COMMAND_MAP = new Map<string, RegisteredCommand>();

export function registerCommand(cmd: RegisteredCommand): void {
  const existingIdx = ALL_COMMANDS.findIndex((c) => c.name.toLowerCase() === cmd.name.toLowerCase());
  if (existingIdx >= 0) {
    ALL_COMMANDS[existingIdx] = cmd;
  } else {
    ALL_COMMANDS.push(cmd);
  }
  COMMAND_MAP.set(cmd.name.toLowerCase(), cmd);
  for (const alias of cmd.aliases) {
    COMMAND_MAP.set(alias.toLowerCase(), cmd);
  }
}

export function registerCommands(cmds: RegisteredCommand[]): void {
  for (const cmd of cmds) {
    registerCommand(cmd);
  }
}

registerCommands([
  ...intelligenceAndMediaCommands,
  ...toolsAndConfigCommands,
  ...utilityAndFunCommands,
]);

function roleRank(role: CommandSenderRole): number {
  return role === 'OWNER' ? 3 : role === 'ADMIN' ? 2 : 1;
}

export function listRegisteredCommands() {
  return ALL_COMMANDS.map((c) => ({
    name: c.name,
    aliases: c.aliases,
    categoryId: c.categoryId,
    categoryTitle: c.categoryTitle,
    description: c.description,
    usage: c.usage,
    minRole: c.minRole,
  }));
}

export function getCommandsByCategory(categoryId: number) {
  return ALL_COMMANDS.filter((c) => c.categoryId === categoryId).map((c) => ({
    name: c.name,
    aliases: c.aliases,
    description: c.description,
    usage: c.usage,
    minRole: c.minRole,
  }));
}

export function getDynamicCategoryCounts(): Map<number, number> {
  const map = new Map<number, number>();
  for (const cat of MENU_CATEGORIES) {
    map.set(cat.id, 0);
  }
  for (const cmd of ALL_COMMANDS) {
    map.set(cmd.categoryId, (map.get(cmd.categoryId) || 0) + 1);
  }
  return map;
}

export function getTotalDynamicCommandCount(): number {
  return ALL_COMMANDS.length;
}

export function getMenuSummaryMeta() {
  const counts = getDynamicCategoryCounts();
  return {
    totalCategories: MENU_CATEGORIES.length,
    totalCommands: ALL_COMMANDS.length,
    categories: MENU_CATEGORIES.map((c) => ({
      ...c,
      count: counts.get(c.id) || 0,
    })),
    activeHandlers: ALL_COMMANDS.length,
  };
}

export async function dispatchBotCommand(
  ctx: CommandExecutionContext,
): Promise<CommandExecutionResult | null> {
  const started = Date.now();
  const cmdKey = ctx.commandName.toLowerCase();
  const cmd = COMMAND_MAP.get(cmdKey);

  // Support quick category/navigation shortcuts like .cat 2, .category 5, .back, .next, .prev
  if (!cmd && (cmdKey === 'cat' || cmdKey === 'category')) {
    const menuCmd = COMMAND_MAP.get('menu')!;
    return menuCmd.handler(ctx);
  }
  if (!cmd && (cmdKey === 'next' || cmdKey === 'prev' || cmdKey === 'back')) {
    const menuCmd = COMMAND_MAP.get('menu')!;
    return menuCmd.handler({ ...ctx, rawArgs: cmdKey, argsList: [cmdKey], isMenuReply: true });
  }

  if (!cmd) {
    return null;
  }

  if (roleRank(ctx.senderRole) < roleRank(cmd.minRole)) {
    return {
      replyText: `🚫 Permission Denied: *${ctx.prefix}${cmd.name}* requires *${cmd.minRole}* access (Owner: ${BOT_IDENTITY.owner.name} / Second Admin: ${BOT_IDENTITY.secondAdmin.name}).`,
    };
  }

  let success = true;
  try {
    return await cmd.handler(ctx);
  } catch (err) {
    success = false;
    const msg = err instanceof Error ? err.message : 'Command execution failed.';
    return {
      replyText: `⚠️ *${BOT_IDENTITY.botName} Notice*\n${msg}`,
    };
  } finally {
    try {
      getDb()
        .prepare(
          `INSERT INTO command_logs (session_id, sender_jid, sender_role, chat_jid, command_name, args, success, duration_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ctx.sessionId,
          ctx.senderJid,
          ctx.senderRole,
          ctx.chatJid,
          cmd.name,
          ctx.rawArgs.slice(0, 240),
          success ? 1 : 0,
          Date.now() - started,
        );
    } catch {
      // Ignore logging error
    }
  }
}
