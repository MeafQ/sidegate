// The few Workers runtime types this relay uses, so it typechecks with no install. They match
// @cloudflare/workers-types for every member used here.

interface WebSocket {
  accept(): void
  serializeAttachment(value: unknown): void
  deserializeAttachment(): unknown
}

interface ResponseInit {
  webSocket?: WebSocket | null
}

declare const WebSocketPair: {
  new (): { 0: WebSocket; 1: WebSocket }
}

declare class WebSocketRequestResponsePair {
  constructor(request: string, response: string)
}

interface DurableObjectState {
  acceptWebSocket(ws: WebSocket, tags?: string[]): void
  getWebSockets(tag?: string): WebSocket[]
  getTags(ws: WebSocket): string[]
  setWebSocketAutoResponse(pair?: WebSocketRequestResponsePair): void
}

interface DurableObjectId {
  toString(): string
}

interface DurableObjectStub {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
}

interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId
  get(id: DurableObjectId): DurableObjectStub
}
