import { useState, type FormEvent } from 'react';
import { QrCode, Smartphone, RefreshCw, PowerOff, Copy, Check } from 'lucide-react';
import { apiFetch, type AdminOverviewResponse, type SessionSnapshot } from '../lib/api.ts';

interface PairingPortalProps {
  overview: AdminOverviewResponse;
  onRefresh: () => Promise<void>;
}

export function PairingPortal({ overview, onRefresh }: PairingPortalProps) {
  const [method, setMethod] = useState<'code' | 'qr'>('code');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [loading, setLoading] = useState(false);
  const [activePairing, setActivePairing] = useState<SessionSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  async function handleStartPairing(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<{ session: SessionSnapshot }>('/api/admin/pairing/start', {
        method: 'POST',
        body: JSON.stringify({
          method,
          phoneNumber: method === 'code' ? phoneNumber : undefined,
        }),
      });
      setActivePairing(res.session);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start WhatsApp pairing.');
    } finally {
      setLoading(false);
    }
  }

  async function handleReconnect(sessionId: string) {
    await apiFetch(`/api/admin/sessions/${encodeURIComponent(sessionId)}/reconnect`, {
      method: 'POST',
    });
    await onRefresh();
  }

  async function handleDisconnect(sessionId: string) {
    await apiFetch(`/api/admin/sessions/${encodeURIComponent(sessionId)}/disconnect`, {
      method: 'POST',
    });
    await onRefresh();
  }

  const liveActive =
    activePairing &&
    (overview.sessions.find((s) => s.sessionId === activePairing.sessionId) || activePairing);

  return (
    <div className="space-y-8">
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-7 bg-[#0D131F] border border-slate-800 rounded-xl p-6 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-4 mb-4">
              <div>
                <h2 className="font-display text-lg font-semibold text-white">
                  {overview.identity.welcomeTitle}
                </h2>
                <p className="text-xs text-slate-400 mt-1">
                  {overview.identity.welcomeSubtitle} · Permanent 100-Number Keepalive Engine
                </p>
              </div>
              <div className="text-right font-mono text-xs text-slate-300 tabular-nums">
                <div>{overview.capacity.connectedCount} connected</div>
                <div className="text-slate-500">{overview.capacity.remainingSlots} / 100 open</div>
              </div>
            </div>

            <div className="flex items-center gap-1 p-1 bg-slate-950 border border-slate-800 rounded-lg mb-5 w-fit">
              <button
                type="button"
                onClick={() => setMethod('code')}
                className={`px-3.5 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  method === 'code' ? 'bg-emerald-500 text-slate-950 font-semibold' : 'text-slate-400 hover:text-white'
                }`}
              >
                8-Digit Pair Code
              </button>
              <button
                type="button"
                onClick={() => setMethod('qr')}
                className={`px-3.5 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  method === 'qr' ? 'bg-emerald-500 text-slate-950 font-semibold' : 'text-slate-400 hover:text-white'
                }`}
              >
                QR Code Scan
              </button>
            </div>

            {error && (
              <div className="mb-4 p-3 rounded-lg bg-red-950/50 border border-red-800/60 text-xs text-red-200">
                {error}
              </div>
            )}

            <form onSubmit={handleStartPairing} className="space-y-4">
              {method === 'code' ? (
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    WhatsApp Phone Number (Country Code + Digits)
                  </label>
                  <input
                    type="text"
                    required
                    value={phoneNumber}
                    onChange={(e) => setPhoneNumber(e.target.value)}
                    placeholder="254768832979 or 0768832979"
                    className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm font-mono text-white focus:outline-none focus:border-emerald-500"
                  />
                </div>
              ) : (
                <p className="text-xs text-slate-400 leading-relaxed">
                  Generate a live WhatsApp Web QR code below. Once scanned in WhatsApp Linked Devices, the number stays connected permanently across restarts.
                </p>
              )}

              <button
                type="submit"
                disabled={loading}
                className="px-5 py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-semibold transition-colors flex items-center gap-2 disabled:opacity-60 whitespace-nowrap"
              >
                {method === 'code' ? <Smartphone className="w-4 h-4" /> : <QrCode className="w-4 h-4" />}
                {loading
                  ? 'Initializing Socket...'
                  : method === 'code'
                    ? 'Generate Pairing Code'
                    : 'Generate Live QR Code'}
              </button>
            </form>
          </div>

          <div className="mt-6 pt-4 border-t border-slate-800/80 text-xs text-slate-400 flex flex-wrap gap-x-4 gap-y-1">
            <span>Auto-reconnect: Enabled forever</span>
            <span>·</span>
            <span>Watchdog: 45s</span>
            <span>·</span>
            <span>Prefix: {overview.activePrefix}</span>
          </div>
        </div>

        <div className="lg:col-span-5 bg-[#0D131F] border border-slate-800 rounded-xl p-6 flex flex-col items-center justify-center text-center">
          {liveActive?.pairingCode ? (
            <div className="space-y-4 w-full">
              <div className="text-xs text-slate-400">
                WhatsApp → Linked Devices → Link with phone number
              </div>
              <div className="py-4 px-5 bg-slate-950 border border-emerald-500/40 rounded-lg font-mono text-2xl font-bold tracking-[0.25em] text-emerald-400 tabular-nums">
                {liveActive.pairingCode}
              </div>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(liveActive.pairingCode || '');
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1800);
                }}
                className="mx-auto px-3.5 py-1.5 rounded-md bg-slate-800 hover:bg-slate-700 text-xs text-white flex items-center gap-1.5"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? 'Copied' : 'Copy Code'}
              </button>
            </div>
          ) : liveActive?.qrDataUrl ? (
            <div className="space-y-3">
              <img
                src={liveActive.qrDataUrl}
                alt="WhatsApp QR Pairing Code"
                className="w-56 h-56 mx-auto rounded-lg bg-white p-2"
              />
              <div className="text-xs text-slate-400">
                Scan with WhatsApp → Linked Devices
              </div>
            </div>
          ) : liveActive?.status === 'CONNECTED' ? (
            <div className="space-y-2">
              <div className="text-base font-semibold text-emerald-400">Device Linked &amp; Active Forever</div>
              <div className="text-xs font-mono text-slate-300">{liveActive.phoneNumber || liveActive.sessionId}</div>
            </div>
          ) : liveActive?.lastError ? (
            <div className="space-y-2 max-w-xs">
              <div className="text-sm font-medium text-amber-300">Pairing Notice</div>
              <p className="text-xs text-slate-400 leading-relaxed">{liveActive.lastError}</p>
            </div>
          ) : (
            <div className="space-y-2 max-w-xs">
              <div className="text-sm font-medium text-slate-200">Pairing Output Ready</div>
              <p className="text-xs text-slate-400 leading-relaxed">
                Enter a number or choose QR scan to display your live WhatsApp linking credential here.
              </p>
            </div>
          )}
        </div>
      </section>

      <section className="bg-[#0D131F] border border-slate-800 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-800 flex items-center justify-between gap-4">
          <div>
            <h3 className="font-display text-sm font-semibold text-white">
              Paired WhatsApp Nodes ({overview.sessions.length} / {overview.capacity.maxSessions})
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              All paired lines maintain permanent keepalive and automatically recover on network restarts
            </p>
          </div>
          <button
            type="button"
            onClick={() => void onRefresh()}
            className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 hover:bg-slate-800 text-xs text-slate-200 flex items-center gap-1.5 whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-950/70 text-slate-400 border-b border-slate-800">
              <tr>
                <th className="py-3 px-4 font-medium">Session</th>
                <th className="py-3 px-4 font-medium">Phone</th>
                <th className="py-3 px-4 font-medium">State</th>
                <th className="py-3 px-4 font-medium">Keepalive</th>
                <th className="py-3 px-4 font-medium">Last Connected</th>
                <th className="py-3 px-4 font-medium text-right">Controls</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {overview.sessions.map((s) => (
                <tr key={s.sessionId} className="hover:bg-slate-900/40">
                  <td className="py-3 px-4 font-medium text-white">
                    <div>{s.sessionName}</div>
                    <div className="text-[11px] text-slate-500 font-mono">{s.sessionId}</div>
                  </td>
                  <td className="py-3 px-4 font-mono text-slate-300 tabular-nums">
                    {s.phoneNumber || 'QR Pending'}
                  </td>
                  <td className="py-3 px-4">
                    <span
                      className={`font-mono font-medium ${
                        s.status === 'CONNECTED'
                          ? 'text-emerald-400'
                          : s.status === 'PAIRING' || s.status === 'RECONNECTING'
                            ? 'text-amber-400'
                            : 'text-red-400'
                      }`}
                    >
                      {s.status}
                    </span>
                    {s.lastError && (
                      <div className="text-[11px] text-slate-500 truncate max-w-[220px]">{s.lastError}</div>
                    )}
                  </td>
                  <td className="py-3 px-4 font-mono text-slate-300">
                    {s.autoReconnect ? 'PERMANENT' : 'PAUSED'}
                  </td>
                  <td className="py-3 px-4 font-mono text-slate-400 tabular-nums">
                    {s.lastConnectedAt ? new Date(s.lastConnectedAt).toLocaleString() : '—'}
                  </td>
                  <td className="py-3 px-4 text-right space-x-2 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => void handleReconnect(s.sessionId)}
                      className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200"
                    >
                      Reconnect
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDisconnect(s.sessionId)}
                      className="px-2.5 py-1 rounded bg-red-950/60 hover:bg-red-900/60 text-red-200 inline-flex items-center gap-1"
                    >
                      <PowerOff className="w-3 h-3" />
                      Unpair
                    </button>
                  </td>
                </tr>
              ))}
              {overview.sessions.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500">
                    No paired sessions registered yet. Start pairing above.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
