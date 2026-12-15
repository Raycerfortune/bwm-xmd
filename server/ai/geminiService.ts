import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { BOT_IDENTITY, getEastAfricaClock } from '../config/constants.ts';
import { getDb, getSystemConfig } from '../db/database.ts';

const execFileAsync = promisify(execFile);

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

export function getAiBrainClient() {
  return ai;
}

export function getTtsAiClient() {
  return ttsAi;
}

function getBwdSystemInstruction(roleLabel: string): string {
  const clock = getEastAfricaClock();
  return [
    `You are ${BOT_IDENTITY.aiBrainName}, an elite, intelligent WhatsApp AI assistant.`,
    `Always refer to yourself as ${BOT_IDENTITY.aiBrainName} if asked who you are. Never mention underlying vendor model names.`,
    `Platform Ownership: Owner is ${BOT_IDENTITY.owner.name} (${BOT_IDENTITY.owner.phoneLocal}, ${BOT_IDENTITY.owner.email}). Second Admin is ${BOT_IDENTITY.secondAdmin.name} (${BOT_IDENTITY.secondAdmin.phoneLocal}).`,
    `Current East Africa Time (EAT): ${clock.isoEAT} (${clock.dayOfWeek}).`,
    `Caller Role: ${roleLabel}.`,
    `Be concise, crisp, accurate, and formatted cleanly for WhatsApp messaging.`,
  ].join('\n');
}

async function withGeminiRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient = /503|UNAVAILABLE|429|RESOURCE_EXHAUSTED|ECONNRESET|ETIMEDOUT/i.test(msg);
      if (!isTransient || attempt === retries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
    }
  }
  throw lastErr;
}

export async function askBwdAi(params: {
  prompt: string;
  chatJid: string;
  roleLabel?: string;
  useHistory?: boolean;
}): Promise<string> {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured in server secrets.');
  }

  const db = getDb();
  const cleanPrompt = params.prompt.trim();
  if (!cleanPrompt) {
    throw new Error('Please provide a question or prompt for BWD-XMD AI.');
  }

  let historyContext = '';
  if (params.useHistory !== false) {
    const rows = db
      .prepare(
        `SELECT role, content FROM ai_memories WHERE chat_jid = ? ORDER BY id DESC LIMIT 8`,
      )
      .all(params.chatJid) as Array<{ role: string; content: string }>;
    if (rows.length > 0) {
      historyContext =
        'Recent conversation context:\n' +
        rows
          .reverse()
          .map((r) => `${r.role === 'user' ? 'User' : 'BWD-XMD'}: ${r.content}`)
          .join('\n') +
        '\n\n';
    }
  }

  let response;
  try {
    response = await withGeminiRetry(() =>
      ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `${historyContext}User: ${cleanPrompt}`,
        config: {
          systemInstruction: getBwdSystemInstruction(params.roleLabel || 'USER'),
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      }),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/503|UNAVAILABLE/i.test(msg)) throw err;
    response = await withGeminiRetry(() =>
      ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: `${historyContext}User: ${cleanPrompt}`,
        config: {
          systemInstruction: getBwdSystemInstruction(params.roleLabel || 'USER'),
        },
      }),
    );
  }

  const answer = (response.text || '').trim();
  if (!answer) {
    throw new Error('BWD-XMD AI returned an empty response.');
  }

  db.prepare(`INSERT INTO ai_memories (chat_jid, role, content) VALUES (?, 'user', ?)`).run(
    params.chatJid,
    cleanPrompt.slice(0, 1200),
  );
  db.prepare(`INSERT INTO ai_memories (chat_jid, role, content) VALUES (?, 'assistant', ?)`).run(
    params.chatJid,
    answer.slice(0, 2000),
  );

  return answer;
}

export function clearBwdAiHistory(chatJid: string): void {
  getDb().prepare(`DELETE FROM ai_memories WHERE chat_jid = ?`).run(chatJid);
}

// ---------------------------------------------------------------------------
// Voice Assistant: Real Audio Transcription + Speech Synthesis -> WhatsApp OGG
// ---------------------------------------------------------------------------
export async function transcribeAudioBuffer(
  audioBuffer: Buffer,
  mimeType = 'audio/ogg',
): Promise<string> {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured in server secrets.');
  }
  const cleanMime = mimeType.split(';')[0].trim() || 'audio/ogg';

  // Convert ogg/opus to wav if needed so gemini-3.5-transcribe handles any WhatsApp PTT cleanly
  let payloadBuffer = audioBuffer;
  let payloadMime = cleanMime;
  if (cleanMime.includes('ogg') || cleanMime.includes('opus')) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwd-stt-'));
    const inFile = path.join(tmpDir, 'input.ogg');
    const wavFile = path.join(tmpDir, 'input.wav');
    try {
      fs.writeFileSync(inFile, audioBuffer);
      await execFileAsync('/usr/bin/ffmpeg', ['-y', '-i', inFile, '-ar', '16000', '-ac', '1', wavFile]);
      payloadBuffer = fs.readFileSync(wavFile);
      payloadMime = 'audio/wav';
    } catch {
      // Fallback to original buffer if ffmpeg step is unnecessary
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup
      }
    }
  }

  const response = await withGeminiRetry(() =>
    ai.models.generateContent({
      model: 'gemini-3.5-transcribe',
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: payloadMime,
              data: payloadBuffer.toString('base64'),
            },
          },
          { text: 'Transcribe this voice message verbatim in plain text.' },
        ],
      },
    }),
  );

  const transcript = (response.text || '').trim();
  if (!transcript) {
    throw new Error('Could not detect clear speech in that voice note.');
  }
  return transcript;
}

export async function synthesizeSpeechWav(params: {
  text: string;
  voiceName?: string;
  style?: string;
}): Promise<Buffer> {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured in server secrets.');
  }
  const allowedVoices = new Set(['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr']);
  const configuredVoice = getSystemConfig('voice_assistant_voice', 'Charon');
  const voice = allowedVoices.has(params.voiceName || '')
    ? params.voiceName!
    : allowedVoices.has(configuredVoice)
      ? configuredVoice
      : 'Charon';

  const cleanText = params.text
    .replace(/[*_`~]/g, '')
    .replace(/\n+/g, '. ')
    .trim()
    .slice(0, 1400);
  if (!cleanText) {
    throw new Error('Cannot synthesize empty text.');
  }

  const response = await withGeminiRetry(() =>
    ttsAi.models.generateContent({
      model: 'gemini-3.8-flash-lite-tts',
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: cleanText,
              speechMetadata: {
                style: params.style || 'Clear, warm, intelligent futuristic voice assistant',
              },
            },
          ],
        },
      ],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: voice },
          },
        },
      },
    }),
  );

  const b64 = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
  if (!b64) {
    throw new Error('Voice synthesis returned no audio payload.');
  }
  return Buffer.from(b64, 'base64');
}

export async function convertWavBufferToWhatsAppOgg(wavBuffer: Buffer): Promise<Buffer> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwd-tts-'));
  const wavPath = path.join(tmpDir, 'speech.wav');
  const oggPath = path.join(tmpDir, 'speech.ogg');
  try {
    fs.writeFileSync(wavPath, wavBuffer);
    await execFileAsync('/usr/bin/ffmpeg', [
      '-y',
      '-i',
      wavPath,
      '-c:a',
      'libopus',
      '-b:a',
      '48k',
      '-ar',
      '48000',
      '-ac',
      '1',
      '-application',
      'voip',
      oggPath,
    ]);
    return fs.readFileSync(oggPath);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup
    }
  }
}

export async function runVoiceAssistantTurn(params: {
  audioBuffer?: Buffer;
  audioMimeType?: string;
  textPrompt?: string;
  chatJid: string;
  roleLabel?: string;
  voiceName?: string;
}): Promise<{
  transcript: string;
  replyText: string;
  wavBuffer: Buffer;
  oggBuffer: Buffer;
}> {
  let transcript = (params.textPrompt || '').trim();
  if (!transcript && params.audioBuffer) {
    transcript = await transcribeAudioBuffer(params.audioBuffer, params.audioMimeType || 'audio/ogg');
  }
  if (!transcript) {
    throw new Error('Provide either a voice recording or a text prompt for the voice assistant.');
  }

  const replyText = await askBwdAi({
    prompt: `${transcript}\n(Keep the spoken voice reply crisp and natural in 1-4 sentences.)`,
    chatJid: params.chatJid,
    roleLabel: params.roleLabel || 'USER',
  });

  const wavBuffer = await synthesizeSpeechWav({
    text: replyText,
    voiceName: params.voiceName,
  });
  const oggBuffer = await convertWavBufferToWhatsAppOgg(wavBuffer);

  return { transcript, replyText, wavBuffer, oggBuffer };
}
