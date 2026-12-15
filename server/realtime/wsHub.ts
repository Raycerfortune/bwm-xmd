import { WebSocketServer, WebSocket } from 'ws';
import type { Server } from 'node:http';
import { parseCookies, ADMIN_COOKIE_NAME, verifySessionToken } from '../security/auth.ts';

class RealtimeHub {
  private wss: WebSocketServer | null = null;
  private adminClients = new Set<WebSocket>();

  attach(server: Server): void {
    this.wss = new WebSocketServer({ server, path: '/ws' });
    this.wss.on('connection', (ws, req) => {
      const cookies = parseCookies(req.headers.cookie);
      const url = new URL(req.url || '/ws', 'http://localhost');
      const token = cookies[ADMIN_COOKIE_NAME] || url.searchParams.get('token') || '';
      const admin = verifySessionToken(token);

      if (!admin) {
        ws.close(4001, 'Unauthorized: Admin authentication required.');
        return;
      }

      this.adminClients.add(ws);
      ws.send(
        JSON.stringify({
          type: 'auth:verified',
          payload: { name: admin.name, role: admin.role },
        }),
      );

      ws.on('close', () => {
        this.adminClients.delete(ws);
      });
      ws.on('error', () => {
        this.adminClients.delete(ws);
      });
    });
  }

  broadcastAdmin(event: string, payload: unknown): void {
    if (!this.adminClients.size) return;
    const raw = JSON.stringify({ type: event, payload, ts: Date.now() });
    for (const client of this.adminClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(raw);
      }
    }
  }
}

export const realtimeHub = new RealtimeHub();
