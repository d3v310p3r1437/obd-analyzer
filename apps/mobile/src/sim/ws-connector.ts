import { SocketTransport, utf8Decode, utf8Encode, type SocketConnector, type Transport } from "@obda/core";

/**
 * WebSocket -> core SocketConnector, for the obdsim simulator (`python -m obdsim --ws-port 35080`).
 * Uses the platform's built-in WebSocket (React Native, or Node 22+ in tests): no native module.
 * ELM traffic is ASCII, so frames are sent and received as text.
 */
export const wsConnector: SocketConnector = {
  connect({ host, port, timeoutMs }, handlers) {
    return new Promise((resolve, reject) => {
      let opened = false;
      const ws = new WebSocket(`ws://${host}:${port}`);
      ws.binaryType = "arraybuffer";
      const timer = setTimeout(() => {
        if (opened) return;
        ws.close();
        reject(new Error(`WebSocket connect timed out after ${timeoutMs} ms`));
      }, timeoutMs);

      ws.onopen = () => {
        opened = true;
        clearTimeout(timer);
        resolve({
          write: async (data) => ws.send(utf8Decode(data)),
          close: () => ws.close(),
        });
      };
      ws.onmessage = (event: { data: unknown }) => {
        const d = event.data;
        if (typeof d === "string") handlers.onData(utf8Encode(d));
        else if (d instanceof ArrayBuffer) handlers.onData(new Uint8Array(d));
      };
      ws.onerror = () => {
        if (!opened) {
          clearTimeout(timer);
          reject(new Error(`WebSocket connection to ${host}:${port} failed`));
        }
      };
      ws.onclose = () => {
        clearTimeout(timer);
        if (opened) handlers.onClose();
        else reject(new Error(`WebSocket to ${host}:${port} closed before opening`));
      };
    });
  },
};

export function createSimulatorTransport(host: string, port: number): Transport {
  return new SocketTransport(wsConnector, { host, port });
}
