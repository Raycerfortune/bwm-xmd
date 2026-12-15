import { useState, type FormEvent } from 'react';
import { Lock, KeyRound, Smartphone, ShieldCheck } from 'lucide-react';
import { apiFetch, setInMemoryAuthToken, type AuthStatusResponse } from '../lib/api.ts';

interface AdminAuthGateProps {
  authStatus: AuthStatusResponse;
  onAuthenticated: () => void;
}

export function AdminAuthGate({ authStatus, onAuthenticated }: AdminAuthGateProps) {
  const [mode, setMode] = useState<'passcode' | 'otp' | 'claim'>(
    !authStatus.ownerClaimed ? 'claim' : 'passcode',
  );
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [ownerPhone, setOwnerPhone] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpRequested, setOtpRequested] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function handlePasscodeLogin(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<{ token?: string }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ identifier, password }),
      });
      if (res.token) setInMemoryAuthToken(res.token);
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setLoading(false);
    }
  }

  async function handleClaimOwner(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<{ token?: string }>('/api/auth/claim-owner', {
        method: 'POST',
        body: JSON.stringify({ ownerEmail, ownerPhone, password }),
      });
      if (res.token) setInMemoryAuthToken(res.token);
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Owner lock verification failed.');
    } finally {
      setLoading(false);
    }
  }

  async function handleRequestOtp() {
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ sent: boolean; message: string }>('/api/auth/request-otp', {
        method: 'POST',
        body: JSON.stringify({ identifier }),
      });
      setOtpRequested(true);
      setNotice(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to send WhatsApp login code.');
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyOtp(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<{ token?: string }>('/api/auth/verify-otp', {
        method: 'POST',
        body: JSON.stringify({ identifier, code: otpCode }),
      });
      if (res.token) setInMemoryAuthToken(res.token);
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'OTP verification failed.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#070B12] text-slate-100 flex flex-col justify-between px-4 py-8">
      <div className="max-w-5xl w-full mx-auto flex items-center justify-between border-b border-slate-800/80 pb-5">
        <span className="font-display text-lg font-bold tracking-tight text-white">
          {authStatus.identity.botName}
        </span>
        <div className="text-xs text-slate-400 font-mono tabular-nums">
          <span>Restricted Admin Portal</span>
          <span className="mx-2 text-slate-600">/</span>
          <span>{authStatus.clock.isoEAT}</span>
        </div>
      </div>

      <main className="max-w-md w-full mx-auto my-12 bg-[#0D131F] border border-slate-800 rounded-xl p-7">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 rounded-lg bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-center text-emerald-400">
            <Lock className="w-5 h-5" />
          </div>
          <div>
            <h1 className="font-display text-xl font-semibold text-white">
              {authStatus.identity.welcomeTitle}
            </h1>
            <p className="text-xs text-slate-400 mt-0.5">
              {authStatus.identity.welcomeSubtitle}
            </p>
          </div>
        </div>

        <p className="text-sm text-slate-300 leading-relaxed mb-6">
          This pairing portal and console are permanently locked to Owner{' '}
          <span className="text-white font-medium">{authStatus.identity.ownerName}</span> and authorized Admins (
          <span className="text-white font-medium">{authStatus.identity.secondAdminName}</span>). Sign in stays active permanently once verified.
        </p>

        {!authStatus.ownerClaimed && (
          <div className="flex items-center gap-1 p-1 bg-slate-900/90 border border-slate-800 rounded-lg mb-5">
            <button
              type="button"
              onClick={() => {
                setMode('claim');
                setError(null);
              }}
              className={`flex-1 py-2 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                mode === 'claim' ? 'bg-emerald-500 text-slate-950 font-semibold' : 'text-slate-400 hover:text-white'
              }`}
            >
              Initialize Owner Lock
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('passcode');
                setError(null);
              }}
              className={`flex-1 py-2 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                mode === 'passcode' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              Admin Sign In
            </button>
          </div>
        )}

        {authStatus.ownerClaimed && (
          <div className="flex items-center gap-1 p-1 bg-slate-900/90 border border-slate-800 rounded-lg mb-5">
            <button
              type="button"
              onClick={() => {
                setMode('passcode');
                setError(null);
              }}
              className={`flex-1 py-2 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                mode === 'passcode' ? 'bg-emerald-500 text-slate-950 font-semibold' : 'text-slate-400 hover:text-white'
              }`}
            >
              Admin Passcode
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('otp');
                setError(null);
              }}
              className={`flex-1 py-2 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                mode === 'otp' ? 'bg-emerald-500 text-slate-950 font-semibold' : 'text-slate-400 hover:text-white'
              }`}
            >
              WhatsApp OTP
            </button>
          </div>
        )}

        {error && (
          <div className="mb-4 p-3 rounded-lg bg-red-950/50 border border-red-800/60 text-xs text-red-200">
            {error}
          </div>
        )}

        {notice && (
          <div className="mb-4 p-3 rounded-lg bg-emerald-950/40 border border-emerald-800/60 text-xs text-emerald-200">
            {notice}
          </div>
        )}

        {mode === 'claim' && !authStatus.ownerClaimed && (
          <form onSubmit={handleClaimOwner} className="space-y-4">
            <div className="text-xs text-amber-300 bg-amber-950/30 border border-amber-800/40 rounded-lg p-3">
              First-run setup: enter Owner George Bush&apos;s exact registered email and phone to set and permanently lock Owner access.
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Registered Owner Email
              </label>
              <input
                type="email"
                required
                value={ownerEmail}
                onChange={(e) => setOwnerEmail(e.target.value)}
                placeholder="bushgeorge477@gmail.com"
                className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-white focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Registered Owner Phone
              </label>
              <input
                type="text"
                required
                value={ownerPhone}
                onChange={(e) => setOwnerPhone(e.target.value)}
                placeholder="0768832979"
                className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-white font-mono focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Create Permanent Owner Passcode (min 8 chars)
              </label>
              <input
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter strong passcode"
                className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-white focus:outline-none focus:border-emerald-500"
              />
            </div>
            <button
              type="submit"
              disabled={loading}
              className="w-full py-2.5 px-4 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-semibold transition-colors flex items-center justify-center gap-2 disabled:opacity-60"
            >
              <ShieldCheck className="w-4 h-4" />
              {loading ? 'Locking Ownership...' : 'Lock Owner Access & Sign In'}
            </button>
          </form>
        )}

        {mode === 'passcode' && (
          <form onSubmit={handlePasscodeLogin} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Admin Email or WhatsApp Phone
              </label>
              <input
                type="text"
                required
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                placeholder="0768832979 or 0701171694"
                className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-white font-mono focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Owner / Admin Passcode
              </label>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter permanent passcode"
                className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-white focus:outline-none focus:border-emerald-500"
              />
            </div>
            <button
              type="submit"
              disabled={loading}
              className="w-full py-2.5 px-4 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-semibold transition-colors flex items-center justify-center gap-2 disabled:opacity-60"
            >
              <KeyRound className="w-4 h-4" />
              {loading ? 'Verifying...' : 'Sign In Permanently'}
            </button>
          </form>
        )}

        {mode === 'otp' && (
          <form onSubmit={handleVerifyOtp} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Verified Admin Phone or Email
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  required
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  placeholder="0768832979"
                  className="flex-1 px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-white font-mono focus:outline-none focus:border-emerald-500"
                />
                <button
                  type="button"
                  disabled={loading || !identifier.trim()}
                  onClick={handleRequestOtp}
                  className="px-3.5 py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-white whitespace-nowrap disabled:opacity-50"
                >
                  Send Code
                </button>
              </div>
            </div>

            {otpRequested && (
              <>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    6-Digit WhatsApp DM Code
                  </label>
                  <input
                    type="text"
                    required
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value)}
                    placeholder="123456"
                    className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-white font-mono tracking-widest focus:outline-none focus:border-emerald-500"
                  />
                </div>
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full py-2.5 px-4 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-semibold transition-colors flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  <Smartphone className="w-4 h-4" />
                  {loading ? 'Verifying...' : 'Verify & Keep Signed In'}
                </button>
              </>
            )}
          </form>
        )}
      </main>

      <footer className="max-w-5xl w-full mx-auto text-center text-xs text-slate-500 border-t border-slate-800/60 pt-5">
        {authStatus.identity.creditLine}
      </footer>
    </div>
  );
}
