export interface AdminProfile {
  id: number;
  name: string;
  role: 'OWNER' | 'ADMIN';
  email: string;
  phone: string;
}

export interface AuthStatusResponse {
  identity: {
    botName: string;
    aiBrainName: string;
    tagline: string;
    welcomeTitle: string;
    welcomeSubtitle: string;
    creditLine: string;
    ownerName: string;
    secondAdminName: string;
  };
  clock: {
    dateStr: string;
    timeStr: string;
    isoEAT: string;
    dayOfWeek: string;
  };
  ownerClaimed: boolean;
  envPasscodeActive: boolean;
  authenticated: boolean;
  admin: AdminProfile | null;
}

export interface SessionSnapshot {
  sessionId: string;
  sessionName: string;
  status: 'CONNECTED' | 'PAIRING' | 'RECONNECTING' | 'DISCONNECTED' | 'LOGGED_OUT';
  phoneNumber: string;
  displayName: string;
  pairingCode: string | null;
  qrDataUrl: string | null;
  lastError: string | null;
  lastConnectedAt: string | null;
  autoReconnect: boolean;
}

export interface MenuMediaItem {
  id: number;
  file_name: string;
  media_type: 'image' | 'gif' | 'video';
  mime_type: string;
  disk_path: string;
  enabled: number;
  sort_order: number;
  source_origin: string;
  created_at: string;
}

export interface AdminOverviewResponse {
  admin: AdminProfile;
  identity: AuthStatusResponse['identity'] & {
    owner: { name: string; phoneLocal: string; phoneIntl: string; email: string };
    secondAdmin: { name: string; phoneLocal: string; phoneIntl: string };
  };
  clock: AuthStatusResponse['clock'];
  activePrefix: string;
  botMode: string;
  totalCommands: number;
  totalCategories: number;
  categories: Array<{ id: number; key: string; title: string; count: number; icon: string; description: string }>;
  commands: Array<{
    name: string;
    aliases: string[];
    categoryId: number;
    categoryTitle: string;
    description: string;
    usage: string;
    minRole: string;
  }>;
  sessions: SessionSnapshot[];
  capacity: {
    maxSessions: number;
    totalSessions: number;
    connectedCount: number;
    pairingCount: number;
    remainingSlots: number;
  };
  menuMediaCount: number;
  menuMediaEnabledCount: number;
  menuMedia: MenuMediaItem[];
  downloads: Array<{
    id: number;
    source_url: string;
    source_type: string;
    file_name: string;
    mime_type: string;
    file_size_bytes: number;
    status: string;
    adapter_name: string;
    original_title: string;
    whatsapp_sent: number;
    error_message: string;
    created_at: string;
  }>;
  downloadStats: {
    total: number;
    completed: number;
    failed: number;
    sentToChat: number;
    totalBytes: number;
    queue: { activeCount: number; queuedCount: number; maxConcurrent: number };
  };
  recoveredMessages: Array<{
    id: number;
    chat_jid: string;
    sender_jid: string;
    sender_name: string;
    message_type: string;
    text_content: string;
    has_media: boolean;
    restored_in_chat: number;
    deleted_at: string;
    created_at: string;
  }>;
  updates: {
    enabled: boolean;
    latest: { id: number; version: string; title: string; message_body: string; created_by: string; created_at: string } | null;
    updates: Array<{ id: number; version: string; title: string; message_body: string; created_by: string; created_at: string }>;
    recentDeliveries: Array<{ id: number; update_version: string; user_jid: string; session_id: string; status: string; delivered_at: string }>;
  };
  commandLogs: Array<{
    id: number;
    session_id: string;
    sender_jid: string;
    sender_role: string;
    command_name: string;
    args: string;
    success: number;
    duration_ms: number;
    created_at: string;
  }>;
  securityEvents: Array<{
    id: number;
    level: string;
    event_type: string;
    actor: string;
    target: string;
    details: string;
    created_at: string;
  }>;
  admins: Array<{
    id: number;
    name: string;
    role: 'OWNER' | 'ADMIN';
    email: string;
    phone_intl: string;
    owner_locked: number;
    is_active: number;
    created_at: string;
  }>;
  config: {
    antideleteGlobal: boolean;
    antideleteRestoreInChat: boolean;
    antideleteAlertOwner: boolean;
    voiceAssistantAutoReply: boolean;
    voiceAssistantVoice: string;
    autoTyping: boolean;
    autoRecording: boolean;
    updateDmEnabled: boolean;
    downloadsEnabled: boolean;
    downloadsMaxMb: number;
  };
}

// Held strictly in JS runtime memory (never localStorage/sessionStorage) for environments that block cookies
let inMemoryBearerToken: string | null = null;

export function setInMemoryAuthToken(token: string | null): void {
  inMemoryBearerToken = token && token.trim().length > 0 ? token.trim() : null;
}

export function getInMemoryAuthToken(): string | null {
  return inMemoryBearerToken;
}

export async function apiFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set('X-Requested-With', 'BWD-XMD');
  if (inMemoryBearerToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${inMemoryBearerToken}`);
  }
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    ...options,
    headers,
    credentials: 'include',
  });

  if (res.status === 401) {
    inMemoryBearerToken = null;
  }

  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}
