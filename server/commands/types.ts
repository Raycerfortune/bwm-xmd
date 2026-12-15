import type { ChatPreparedDownload } from '../downloads/downloadEngine.ts';
import type { MenuMediaItem } from '../automations/automationEngine.ts';

export type CommandSenderRole = 'OWNER' | 'ADMIN' | 'USER';

export interface CommandExecutionContext {
  sessionId: string;
  chatJid: string;
  senderJid: string;
  senderName: string;
  senderRole: CommandSenderRole;
  isGroup: boolean;
  prefix: string;
  commandName: string;
  rawArgs: string;
  argsList: string[];
  quotedText?: string;
  quotedStanzaId?: string;
  quotedImageBuffer?: Buffer;
  quotedAudioBuffer?: Buffer;
  quotedAudioMime?: string;
  mentionedJids?: string[];
  isMenuReply?: boolean;
}

export interface CommandExecutionResult {
  replyText?: string;
  downloadedMedia?: ChatPreparedDownload['whatsappMedia'] & { recordId: number };
  voiceReply?: {
    oggBuffer: Buffer;
    captionText?: string;
  };
  imageBuffer?: {
    buffer: Buffer;
    caption?: string;
  };
  menuMedia?: {
    item: MenuMediaItem;
    buffer: Buffer;
  };
  menuVoiceBuffer?: Buffer;
  isMenuMessage?: boolean;
  groupAction?: {
    type: 'kick' | 'promote' | 'demote' | 'mute' | 'unmute';
    targets?: string[];
  };
  broadcastUpdateId?: number;
  stickerBuffer?: Buffer;
}

export type CommandHandler = (ctx: CommandExecutionContext) => Promise<CommandExecutionResult>;

export interface RegisteredCommand {
  name: string;
  aliases: string[];
  categoryId: number;
  categoryTitle: string;
  description: string;
  usage: string;
  minRole: CommandSenderRole;
  handler: CommandHandler;
}
