import { WebSocket, WebSocketServer } from 'ws';

export function createBrowserWsServer() {
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set();

  wss.on('connection', ws => {
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
  });

  function broadcast(payload) {
    const serialized = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }

  return {
    wss,
    broadcast,
    close: () => new Promise(resolve => wss.close(resolve))
  };
}
