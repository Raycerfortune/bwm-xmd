import { useState, type ChangeEvent, type FormEvent } from 'react';
import {
  Send,
  Upload,
  RotateCcw,
  Trash2,
  Download,
  Mic,
  Volume2,
  ShieldAlert,
} from 'lucide-react';
import { apiFetch, type AdminOverviewResponse } from '../lib/api.ts';

interface EnginePanelsProps {
  section: 'updates' | 'menu' | 'downloads' | 'antidelete';
  overview: AdminOverviewResponse;
  onRefresh: () => Promise<void>;
}

export function EnginePanels({ section, overview, onRefresh }: EnginePanelsProps) {
  const [updateTitle, setUpdateTitle] = useState('');
  const [updateBody, setUpdateBody] = useState('');
  const [updateResult, setUpdateResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [voicePrompt, setVoicePrompt] = useState('');
  const [voiceReply, setVoiceReply] = useState<{ transcript: string; replyText: string; audioUrl: string } | null>(null);

  const [dlInput, setDlInput] = useState('');
  const [dlMode, setDlMode] = useState<'auto' | 'audio' | 'video' | 'image' | 'document' | 'apk'>('audio');
  const [dlSource, setDlSource] = useState<string>('auto');
  const [dlResult, setDlResult] = useState<{ title: string; downloadUrl: string; sizeBytes: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleBroadcastUpdate(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setUpdateResult(null);
    try {
      const res = await apiFetch<{
        update: { version: string };
        delivery: { totalConnected: number; deliveredCount: number };
      }>('/api/admin/updates/broadcast', {
        method: 'POST',
        body: JSON.stringify({ title: updateTitle, messageBody: updateBody }),
      });
      setUpdateResult(
        `Update ${res.update.version} published — automatically sent to ${res.delivery.deliveredCount}/${res.delivery.totalConnected} connected paired DMs.`,
      );
      setUpdateTitle('');
      setUpdateBody('');
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update broadcast failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleVoiceAsk(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch<{ transcript: string; replyText: string; audioBase64Wav: string }>(
        '/api/admin/voice-assistant/ask',
        {
          method: 'POST',
          body: JSON.stringify({ prompt: voicePrompt, voiceName: overview.config.voiceAssistantVoice }),
        },
      );
      setVoiceReply({
        transcript: res.transcript,
        replyText: res.replyText,
        audioUrl: `data:audio/wav;base64,${res.audioBase64Wav}`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Voice Assistant failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleMenuUpload(e: ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      for (const f of Array.from(files)) form.append('files', f);
      await apiFetch('/api/admin/menu-media/upload', { method: 'POST', body: form });
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRunDownload(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setDlResult(null);
    try {
      const res = await apiFetch<{
        downloadUrl: string;
        media: { title: string; sizeBytes: number };
      }>('/api/admin/downloads/run', {
        method: 'POST',
        body: JSON.stringify({ input: dlInput, mode: dlMode, preferredSource: dlSource }),
      });
      setDlResult({
        title: res.media.title,
        downloadUrl: res.downloadUrl,
        sizeBytes: res.media.sizeBytes,
      });
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setBusy(false);
    }
  }

  async function toggleSetting(key: string, val: boolean | string) {
    await apiFetch('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify({ [key]: val }),
    });
    await onRefresh();
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="p-3.5 rounded-lg bg-red-950/50 border border-red-800/60 text-xs text-red-200">
          {error}
        </div>
      )}

      {section === 'updates' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="bg-[#0D131F] border border-slate-800 rounded-xl p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-display text-base font-semibold text-white">
                  Automatic Update DM Broadcaster
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Automatically DMs every paired WhatsApp number when an update is released
                </p>
              </div>
              <button
                type="button"
                onClick={() => void toggleSetting('updateDmEnabled', !overview.config.updateDmEnabled)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium ${
                  overview.config.updateDmEnabled
                    ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                    : 'bg-slate-800 text-slate-400'
                }`}
              >
                {overview.config.updateDmEnabled ? 'Auto-DM Active' : 'Auto-DM Paused'}
              </button>
            </div>

            {updateResult && (
              <div className="p-3 rounded-lg bg-emerald-950/40 border border-emerald-800/60 text-xs text-emerald-200">
                {updateResult}
              </div>
            )}

            <form onSubmit={handleBroadcastUpdate} className="space-y-3">
              <input
                type="text"
                value={updateTitle}
                onChange={(e) => setUpdateTitle(e.target.value)}
                placeholder="Update Title (e.g. Mdundo & Voice AI Upgrade)"
                className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-white focus:outline-none focus:border-emerald-500"
              />
              <textarea
                rows={4}
                required
                value={updateBody}
                onChange={(e) => setUpdateBody(e.target.value)}
                placeholder="Describe what changed. Every connected paired number receives this directly in their DM..."
                className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-white focus:outline-none focus:border-emerald-500"
              />
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold flex items-center gap-2 disabled:opacity-60"
              >
                <Send className="w-3.5 h-3.5" />
                {busy ? 'Dispatching...' : 'Publish & Auto-DM All Paired Numbers'}
              </button>
            </form>

            <div className="pt-3 border-t border-slate-800 text-xs text-slate-400">
              Latest Update Version: <span className="font-mono text-white">{overview.updates.latest?.version}</span> · Deliveries logged: <span className="font-mono text-white">{overview.updates.recentDeliveries.length}</span>
            </div>
          </div>

          <div className="bg-[#0D131F] border border-slate-800 rounded-xl p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-display text-base font-semibold text-white">
                  BWD-XMD Live Voice &amp; Presence Indicators
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Replies to voice notes and shows live WhatsApp typing / recording indicators (modifiable anytime)
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    void toggleSetting('autoTyping', !overview.config.autoTyping)
                  }
                  className={`px-3 py-1.5 rounded-md text-xs font-medium ${
                    overview.config.autoTyping
                      ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                      : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {overview.config.autoTyping ? 'Autotyping On' : 'Autotyping Off'}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void toggleSetting('autoRecording', !overview.config.autoRecording)
                  }
                  className={`px-3 py-1.5 rounded-md text-xs font-medium ${
                    overview.config.autoRecording
                      ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                      : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {overview.config.autoRecording ? 'Autorecording On' : 'Autorecording Off'}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void toggleSetting('voiceAssistantAutoReply', !overview.config.voiceAssistantAutoReply)
                  }
                  className={`px-3 py-1.5 rounded-md text-xs font-medium ${
                    overview.config.voiceAssistantAutoReply
                      ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                      : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {overview.config.voiceAssistantAutoReply ? 'Auto-Voice On' : 'Auto-Voice Off'}
                </button>
              </div>
            </div>

            <form onSubmit={handleVoiceAsk} className="space-y-3">
              <textarea
                rows={3}
                required
                value={voicePrompt}
                onChange={(e) => setVoicePrompt(e.target.value)}
                placeholder="Ask BWD-XMD Voice Assistant anything..."
                className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-white focus:outline-none focus:border-emerald-500"
              />
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2.5 rounded-lg bg-slate-100 hover:bg-white text-slate-950 text-xs font-semibold flex items-center gap-2 disabled:opacity-60"
              >
                <Mic className="w-3.5 h-3.5" />
                {busy ? 'Synthesizing Voice...' : 'Ask & Speak Response'}
              </button>
            </form>

            {voiceReply && (
              <div className="p-4 rounded-lg bg-slate-950 border border-slate-800 space-y-3">
                <div className="text-xs text-slate-300 leading-relaxed">{voiceReply.replyText}</div>
                <div className="flex items-center gap-2">
                  <Volume2 className="w-4 h-4 text-emerald-400 shrink-0" />
                  <audio controls src={voiceReply.audioUrl} className="w-full h-8" />
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {section === 'menu' && (
        <div className="bg-[#0D131F] border border-slate-800 rounded-xl p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h3 className="font-display text-base font-semibold text-white">
                Rotating Menu Media Collection ({overview.menuMediaEnabledCount} enabled / {overview.menuMediaCount} total)
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Preserves all existing menu photos alongside newly added attachments; rotates automatically on every .menu command
              </p>
            </div>
            <div className="flex items-center gap-2">
              <label className="px-3.5 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold cursor-pointer flex items-center gap-1.5">
                <Upload className="w-3.5 h-3.5" />
                Add Media
                <input type="file" multiple accept="image/*,video/*" onChange={handleMenuUpload} className="hidden" />
              </label>
              <button
                type="button"
                onClick={async () => {
                  await apiFetch('/api/admin/menu-media/reset-rotation', { method: 'POST' });
                  await onRefresh();
                }}
                className="px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 hover:bg-slate-800 text-xs text-slate-200 flex items-center gap-1.5"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Reset Order
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
            {overview.menuMedia.map((item) => (
              <div key={item.id} className="bg-slate-950 border border-slate-800 rounded-lg overflow-hidden flex flex-col">
                <div className="aspect-[4/3] bg-slate-900 relative overflow-hidden">
                  {item.media_type === 'video' ? (
                    <video
                      src={`/api/admin/menu-media/preview/${item.id}`}
                      className="w-full h-full object-cover"
                      muted
                    />
                  ) : (
                    <img
                      src={`/api/admin/menu-media/preview/${item.id}`}
                      alt={item.file_name}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  )}
                </div>
                <div className="p-3 space-y-2">
                  <div className="text-xs font-mono text-slate-200 truncate">{item.file_name}</div>
                  <div className="flex items-center justify-between text-[11px] text-slate-500">
                    <span>{item.source_origin}</span>
                    <span>#{item.sort_order + 1}</span>
                  </div>
                  <div className="flex items-center justify-between pt-1">
                    <button
                      type="button"
                      onClick={async () => {
                        await apiFetch(`/api/admin/menu-media/${item.id}`, {
                          method: 'PATCH',
                          body: JSON.stringify({ enabled: item.enabled !== 1 }),
                        });
                        await onRefresh();
                      }}
                      className={`px-2.5 py-1 rounded text-[11px] font-medium ${
                        item.enabled === 1
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'bg-slate-800 text-slate-400'
                      }`}
                    >
                      {item.enabled === 1 ? 'Enabled' : 'Disabled'}
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await apiFetch(`/api/admin/menu-media/${item.id}`, { method: 'DELETE' });
                        await onRefresh();
                      }}
                      className="p-1.5 rounded text-slate-500 hover:text-red-400"
                      title="Remove from rotation"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {section === 'downloads' && (
        <div className="space-y-6">
          <div className="bg-[#0D131F] border border-slate-800 rounded-xl p-6 space-y-4">
            <div>
              <h3 className="font-display text-base font-semibold text-white">
                26-Source Verified Song &amp; Media Downloader
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Verifies official track metadata (Deezer/iTunes), filters out type beats &amp; parodies, and downloads directly from SoundCloud, Dailymotion, Mdundo, Audius, YouTube, Archive.org, Wikimedia, GitHub, npm &amp; more
              </p>
            </div>

            <form onSubmit={handleRunDownload} className="grid grid-cols-1 md:grid-cols-12 gap-3">
              <input
                type="text"
                required
                value={dlInput}
                onChange={(e) => setDlInput(e.target.value)}
                placeholder="Song name or URL (SoundCloud, Dailymotion, Mdundo, Audius, YouTube, Archive, Direct URL...)"
                className="md:col-span-6 px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-white focus:outline-none focus:border-emerald-500"
              />
              <select
                value={dlSource}
                onChange={(e) => setDlSource(e.target.value)}
                className="md:col-span-2 px-3 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white"
              >
                <option value="auto">Auto (All 26 Sources)</option>
                <option value="soundcloud">SoundCloud</option>
                <option value="dailymotion">Dailymotion</option>
                <option value="mdundo">Mdundo.com</option>
                <option value="audius">Audius</option>
                <option value="youtube">YouTube.com</option>
                <option value="youtube_music">YouTube Music</option>
                <option value="archive_org">Internet Archive</option>
                <option value="wikimedia">Wikimedia Commons</option>
                <option value="github">GitHub Releases</option>
                <option value="npm">npm Registry</option>
              </select>
              <select
                value={dlMode}
                onChange={(e) => setDlMode(e.target.value as typeof dlMode)}
                className="md:col-span-2 px-3 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white"
              >
                <option value="audio">Audio MP3</option>
                <option value="video">Video MP4</option>
                <option value="image">Image</option>
                <option value="document">Document</option>
                <option value="apk">APK</option>
                <option value="auto">Auto</option>
              </select>
              <button
                type="submit"
                disabled={busy}
                className="md:col-span-2 px-4 py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-60"
              >
                <Download className="w-3.5 h-3.5" />
                {busy ? 'Fetching...' : 'Download'}
              </button>
            </form>

            {dlResult && (
              <div className="p-3.5 rounded-lg bg-emerald-950/30 border border-emerald-800/50 flex items-center justify-between gap-4 text-xs">
                <div className="text-emerald-200 truncate">
                  Ready: <span className="font-semibold">{dlResult.title}</span> ({Math.round(dlResult.sizeBytes / 1024)} KB)
                </div>
                <a
                  href={dlResult.downloadUrl}
                  download
                  className="px-3 py-1.5 rounded bg-emerald-500 text-slate-950 font-semibold whitespace-nowrap"
                >
                  Save File
                </a>
              </div>
            )}
          </div>

          <div className="bg-[#0D131F] border border-slate-800 rounded-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-800 text-sm font-semibold text-white">
              Recent Download Jobs ({overview.downloadStats.completed} completed · {overview.downloadStats.sentToChat} sent to WhatsApp)
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-950/70 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-4 font-medium">Title / File</th>
                    <th className="py-2.5 px-4 font-medium">Adapter</th>
                    <th className="py-2.5 px-4 font-medium">Status</th>
                    <th className="py-2.5 px-4 font-medium">Size</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {overview.downloads.map((d) => (
                    <tr key={d.id}>
                      <td className="py-2.5 px-4 text-slate-200 truncate max-w-[260px]">
                        {d.original_title || d.file_name || d.source_url}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-slate-400">{d.adapter_name}</td>
                      <td className="py-2.5 px-4 font-mono">
                        <span className={d.status === 'COMPLETED' ? 'text-emerald-400' : 'text-red-400'}>
                          {d.status}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 font-mono text-slate-400 tabular-nums">
                        {d.file_size_bytes ? `${(d.file_size_bytes / 1024).toFixed(1)} KB` : '—'}
                      </td>
                    </tr>
                  ))}
                  {overview.downloads.length === 0 && (
                    <tr>
                      <td colSpan={4} className="py-8 text-center text-slate-500">
                        No download records logged yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {section === 'antidelete' && (
        <div className="bg-[#0D131F] border border-slate-800 rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-2.5">
              <ShieldAlert className="w-4 h-4 text-emerald-400" />
              <div>
                <h3 className="font-display text-sm font-semibold text-white">
                  Encrypted Anti-Delete Recycle &amp; Chat Recovery Vault
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Automatically captures deleted messages/media and restores them directly into chat
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  void toggleSetting('antideleteRestoreInChat', !overview.config.antideleteRestoreInChat)
                }
                className={`px-3 py-1.5 rounded text-xs font-medium ${
                  overview.config.antideleteRestoreInChat
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'bg-slate-800 text-slate-400'
                }`}
              >
                {overview.config.antideleteRestoreInChat ? 'Chat Auto-Restore On' : 'Chat Auto-Restore Off'}
              </button>
              <button
                type="button"
                onClick={() => void toggleSetting('antideleteGlobal', !overview.config.antideleteGlobal)}
                className={`px-3 py-1.5 rounded text-xs font-medium ${
                  overview.config.antideleteGlobal
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'bg-slate-800 text-slate-400'
                }`}
              >
                {overview.config.antideleteGlobal ? 'Capture Enabled' : 'Capture Paused'}
              </button>
            </div>
          </div>

          <div className="divide-y divide-slate-800/70">
            {overview.recoveredMessages.map((msg) => (
              <div key={msg.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="text-xs font-medium text-white">
                    {msg.sender_name || msg.sender_jid} ·{' '}
                    <span className="font-mono text-slate-400">{msg.chat_jid}</span>
                  </div>
                  <div className="text-xs text-slate-300">{msg.text_content}</div>
                </div>
                <div className="text-[11px] font-mono text-slate-400 shrink-0 tabular-nums">
                  {msg.message_type.toUpperCase()} ·{' '}
                  {msg.restored_in_chat ? 'RESTORED IN CHAT' : 'ARCHIVED'}
                </div>
              </div>
            ))}
            {overview.recoveredMessages.length === 0 && (
              <div className="py-8 text-center text-xs text-slate-500">
                No deleted messages detected yet. Incoming chats are protected automatically with AES-256-GCM.
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
