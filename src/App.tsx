import { useCallback, useEffect, useState } from 'react';
import {
  apiFetch,
  getInMemoryAuthToken,
  setInMemoryAuthToken,
  type AdminOverviewResponse,
  type AuthStatusResponse,
} from './lib/api.ts';
import { AdminAuthGate } from './components/AdminAuthModal.tsx';
import { AdminDashboard } from './components/AdminDashboard.tsx';

export default function App() {
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const loadWorkspace = useCallback(async () => {
    setFetchError(null);
    try {
      const status = await apiFetch<AuthStatusResponse>('/api/public/auth-status');
      setAuthStatus(status);
      if (status.authenticated) {
        const data = await apiFetch<AdminOverviewResponse>('/api/admin/overview');
        setOverview(data);
      } else {
        setOverview(null);
      }
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : 'Unable to reach BWD-XMD server.');
      setOverview(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  // Automatic short retry if initial boot returned a transient connection error
  useEffect(() => {
    if (!fetchError || authStatus) return;
    const timer = setTimeout(() => {
      void loadWorkspace();
    }, 2500);
    return () => clearTimeout(timer);
  }, [fetchError, authStatus, loadWorkspace]);

  // Authenticated WebSocket listener for real-time pairing & recovery updates
  useEffect(() => {
    if (!authStatus?.authenticated) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = getInMemoryAuthToken();
    const qs = token ? `?token=${encodeURIComponent(token)}` : '';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws${qs}`);
    ws.onmessage = () => {
      void loadWorkspace();
    };
    return () => {
      ws.close();
    };
  }, [authStatus?.authenticated, loadWorkspace]);

  async function handleLogout() {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } finally {
      setInMemoryAuthToken(null);
      setOverview(null);
      await loadWorkspace();
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-[#070B12] text-slate-300 flex items-center justify-center text-sm font-mono">
        Verifying BWD-XMD Admin Session...
      </div>
    );
  }

  if (!authStatus) {
    return (
      <div className="min-h-screen bg-[#070B12] text-slate-200 flex items-center justify-center px-4">
        <div className="max-w-md w-full bg-[#0D131F] border border-slate-800 rounded-xl p-6 text-center space-y-4">
          <div className="font-display text-lg font-semibold text-white">BWD-XMD Connection Interrupted</div>
          <p className="text-xs text-slate-400 leading-relaxed">
            {fetchError || 'Waiting for the BWD-XMD pairing backend to come online.'}
          </p>
          <button
            type="button"
            onClick={() => {
              setLoading(true);
              void loadWorkspace();
            }}
            className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold"
          >
            Retry Connection
          </button>
        </div>
      </div>
    );
  }

  if (authStatus.authenticated && !overview && fetchError) {
    return (
      <div className="min-h-screen bg-[#070B12] text-slate-200 flex items-center justify-center px-4">
        <div className="max-w-md w-full bg-[#0D131F] border border-slate-800 rounded-xl p-6 text-center space-y-4">
          <div className="font-display text-lg font-semibold text-white">Unable to Load Admin Workspace</div>
          <p className="text-xs text-slate-400 leading-relaxed">{fetchError}</p>
          <div className="flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => void loadWorkspace()}
              className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!authStatus.authenticated || !overview) {
    return <AdminAuthGate authStatus={authStatus} onAuthenticated={() => void loadWorkspace()} />;
  }

  return <AdminDashboard overview={overview} onRefresh={loadWorkspace} onLogout={handleLogout} />;
}
