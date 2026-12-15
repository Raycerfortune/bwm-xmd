import { useState, type FormEvent } from 'react';
import { LogOut, UserPlus, Trash2 } from 'lucide-react';
import { apiFetch, type AdminOverviewResponse } from '../lib/api.ts';
import { PairingPortal } from './PairingPortal.tsx';
import { EnginePanels } from './EnginePanels.tsx';

interface AdminDashboardProps {
  overview: AdminOverviewResponse;
  onRefresh: () => Promise<void>;
  onLogout: () => Promise<void>;
}

type ActiveTab = 'pairing' | 'updates' | 'menu' | 'downloads' | 'antidelete' | 'access';

export function AdminDashboard({ overview, onRefresh, onLogout }: AdminDashboardProps) {
  const [tab, setTab] = useState<ActiveTab>('pairing');
  const [newAdminName, setNewAdminName] = useState('');
  const [newAdminPhone, setNewAdminPhone] = useState('');
  const [newAdminPass, setNewAdminPass] = useState('');
  const [accessMsg, setAccessMsg] = useState<string | null>(null);
  const [accessErr, setAccessErr] = useState<string | null>(null);

  async function handleAddAdmin(e: FormEvent) {
    e.preventDefault();
    setAccessErr(null);
    setAccessMsg(null);
    try {
      await apiFetch('/api/owner/admins', {
        method: 'POST',
        body: JSON.stringify({
          name: newAdminName,
          phone: newAdminPhone,
          password: newAdminPass,
        }),
      });
      setAccessMsg(`Authorized admin ${newAdminName} saved.`);
      setNewAdminName('');
      setNewAdminPhone('');
      setNewAdminPass('');
      await onRefresh();
    } catch (err) {
      setAccessErr(err instanceof Error ? err.message : 'Unable to add admin.');
    }
  }

  return (
    <div className="min-h-screen bg-[#070B12] text-slate-100 flex flex-col">
      {/* Three-Zone Top Bar Contract */}
      <header className="border-b border-slate-800 bg-[#0A0F1A]">
        <div className="max-w-7xl mx-auto px-6 h-16 flex items-center justify-between gap-8">
          <span className="font-display text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0">
            {overview.identity.botName}
          </span>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-400">
            <button
              type="button"
              onClick={() => setTab('pairing')}
              className={`whitespace-nowrap shrink-0 transition-colors ${tab === 'pairing' ? 'text-white' : 'hover:text-slate-200'}`}
            >
              Pairing
            </button>
            <button
              type="button"
              onClick={() => setTab('updates')}
              className={`whitespace-nowrap shrink-0 transition-colors ${tab === 'updates' ? 'text-white' : 'hover:text-slate-200'}`}
            >
              Updates &amp; Voice
            </button>
            <button
              type="button"
              onClick={() => setTab('menu')}
              className={`whitespace-nowrap shrink-0 transition-colors ${tab === 'menu' ? 'text-white' : 'hover:text-slate-200'}`}
            >
              Menu Media
            </button>
            <button
              type="button"
              onClick={() => setTab('downloads')}
              className={`whitespace-nowrap shrink-0 transition-colors ${tab === 'downloads' ? 'text-white' : 'hover:text-slate-200'}`}
            >
              Downloader
            </button>
            <button
              type="button"
              onClick={() => setTab('antidelete')}
              className={`whitespace-nowrap shrink-0 transition-colors ${tab === 'antidelete' ? 'text-white' : 'hover:text-slate-200'}`}
            >
              Anti-Delete
            </button>
            <button
              type="button"
              onClick={() => setTab('access')}
              className={`whitespace-nowrap shrink-0 transition-colors ${tab === 'access' ? 'text-white' : 'hover:text-slate-200'}`}
            >
              Admin Access
            </button>
          </nav>

          <button
            type="button"
            onClick={() => void onLogout()}
            className="px-4 py-2 rounded-lg bg-slate-900 border border-slate-800 hover:bg-slate-800 text-xs font-medium text-slate-200 flex items-center gap-2 whitespace-nowrap shrink-0"
          >
            <LogOut className="w-3.5 h-3.5" />
            Sign Out ({overview.admin.role})
          </button>
        </div>

        {/* Mobile Tab Switcher */}
        <div className="md:hidden px-4 pb-3 flex gap-2 overflow-x-auto">
          {(['pairing', 'updates', 'menu', 'downloads', 'antidelete', 'access'] as ActiveTab[]).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTab(t)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 ${
                tab === t ? 'bg-emerald-500 text-slate-950 font-semibold' : 'bg-slate-900 text-slate-400'
              }`}
            >
              {t.charAt(0).toUpperCase() + t.slice(1)}
            </button>
          ))}
        </div>
      </header>

      <main className="max-w-7xl w-full mx-auto px-6 py-8 flex-1 space-y-8">
        {/* Clean Unboxed KPI Bar */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-[#0D131F] border border-slate-800 rounded-xl p-4">
            <div className="text-xs text-slate-400">Active WhatsApp Nodes</div>
            <div className="mt-1 font-mono text-2xl font-semibold text-white tabular-nums">
              {overview.capacity.connectedCount} / {overview.capacity.maxSessions}
            </div>
          </div>
          <div className="bg-[#0D131F] border border-slate-800 rounded-xl p-4">
            <div className="text-xs text-slate-400">Command Registry</div>
            <div className="mt-1 font-mono text-2xl font-semibold text-white tabular-nums">
              {overview.totalCommands} · {overview.totalCategories} cats
            </div>
          </div>
          <div className="bg-[#0D131F] border border-slate-800 rounded-xl p-4">
            <div className="text-xs text-slate-400">Menu Display Photos</div>
            <div className="mt-1 font-mono text-2xl font-semibold text-white tabular-nums">
              {overview.menuMediaEnabledCount} active
            </div>
          </div>
          <div className="bg-[#0D131F] border border-slate-800 rounded-xl p-4">
            <div className="text-xs text-slate-400">Signed-In Authority</div>
            <div className="mt-1 text-base font-semibold text-emerald-400 truncate">
              {overview.admin.name}
            </div>
          </div>
        </div>

        {tab === 'pairing' && <PairingPortal overview={overview} onRefresh={onRefresh} />}
        {(tab === 'updates' || tab === 'menu' || tab === 'downloads' || tab === 'antidelete') && (
          <EnginePanels section={tab} overview={overview} onRefresh={onRefresh} />
        )}

        {tab === 'access' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-[#0D131F] border border-slate-800 rounded-xl p-6 space-y-4">
              <h3 className="font-display text-base font-semibold text-white">
                Verified Portal Administrators
              </h3>
              <p className="text-xs text-slate-400">
                Owner George Bush&apos;s access is permanently locked and cannot be claimed or deleted.
              </p>

              <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg overflow-hidden">
                {overview.admins.map((a) => (
                  <div key={a.id} className="p-3.5 flex items-center justify-between gap-3 bg-slate-950/60">
                    <div>
                      <div className="text-sm font-medium text-white">
                        {a.name} · <span className="font-mono text-xs text-emerald-400">{a.role}</span>
                      </div>
                      <div className="text-xs font-mono text-slate-400">
                        +{a.phone_intl} {a.email ? `· ${a.email}` : ''}
                      </div>
                    </div>
                    {a.role !== 'OWNER' && overview.admin.role === 'OWNER' && (
                      <button
                        type="button"
                        onClick={async () => {
                          await apiFetch(`/api/owner/admins/${a.id}`, { method: 'DELETE' });
                          await onRefresh();
                        }}
                        className="p-2 rounded text-slate-500 hover:text-red-400"
                        title="Revoke Admin"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {overview.admin.role === 'OWNER' && (
              <div className="bg-[#0D131F] border border-slate-800 rounded-xl p-6 space-y-4">
                <h3 className="font-display text-base font-semibold text-white">
                  Authorize Secondary Admin
                </h3>
                {accessErr && (
                  <div className="p-3 rounded-lg bg-red-950/50 border border-red-800/60 text-xs text-red-200">
                    {accessErr}
                  </div>
                )}
                {accessMsg && (
                  <div className="p-3 rounded-lg bg-emerald-950/40 border border-emerald-800/60 text-xs text-emerald-200">
                    {accessMsg}
                  </div>
                )}
                <form onSubmit={handleAddAdmin} className="space-y-3">
                  <input
                    type="text"
                    required
                    value={newAdminName}
                    onChange={(e) => setNewAdminName(e.target.value)}
                    placeholder="Admin Name (e.g. DISMAS KE)"
                    className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-white"
                  />
                  <input
                    type="text"
                    required
                    value={newAdminPhone}
                    onChange={(e) => setNewAdminPhone(e.target.value)}
                    placeholder="Admin Phone (e.g. 0701171694)"
                    className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm font-mono text-white"
                  />
                  <input
                    type="password"
                    required
                    minLength={8}
                    value={newAdminPass}
                    onChange={(e) => setNewAdminPass(e.target.value)}
                    placeholder="Admin Passcode (min 8 chars)"
                    className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-white"
                  />
                  <button
                    type="submit"
                    className="px-4 py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold flex items-center gap-2"
                  >
                    <UserPlus className="w-3.5 h-3.5" />
                    Save Admin Credential
                  </button>
                </form>
              </div>
            )}
          </div>
        )}
      </main>

      <footer className="border-t border-slate-800/80 py-5 px-6 text-center text-xs text-slate-500">
        {overview.identity.creditLine} · Owner: {overview.identity.owner.name} ({overview.identity.owner.phoneLocal}) · Second Admin: {overview.identity.secondAdmin.name} ({overview.identity.secondAdmin.phoneLocal})
      </footer>
    </div>
  );
}
