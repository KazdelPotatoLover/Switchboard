import { chmodSync } from 'node:fs';
import { createServer, type Server as Listener, type Socket } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { SwitchboardStdioBridge } from '../client/bridge.js';
import type { ConnectionConfig } from '../client/connection.js';
import { REQUIRED_TOOLS } from '../client/setup.js';
import { DomainError } from '../domain/contracts.js';
import type { BridgeTarget } from './bridge-files.js';

const allowed = new Set<string>([...REQUIRED_TOOLS, 'switchboard_get_updates', 'switchboard_ack_updates',
  'switchboard_search_findings', 'switchboard_record_feedback', 'switchboard_record_relation', 'switchboard_record_feedback_use']);
const failure = () => new DomainError('LOCAL_BRIDGE_UNAVAILABLE', '本机桥接未启动。请检查私有目录、监听占用及登录状态后重新打开。', 409);
type Grant = {
  session: string;
  connection: ConnectionConfig;
  token: string;
  check: () => Promise<void>;
  checkArgs: (args: Record<string, unknown>) => Promise<void>;
};
type Endpoint = {
  listener: Listener;
  grant: Grant;
  peers: Set<Socket>;
  loaded: Set<Socket>;
};

// Unix sockets live in the launcher's owner-only state directory. No bearer
// token is sent over stdio, written to the checkout or inherited by Codex.
export class SoloBridgeHost {
  private endpoints = new Map<string, Endpoint>();
  private closing = new Set<Promise<void>>();

  status(target: BridgeTarget, session: string) {
    const channel = this.endpoints.get(target.socket);
    return { active: channel?.listener.listening && channel.grant.session === session,
      loaded: channel?.grant.session === session && channel.loaded.size > 0 };
  }

  async activate(target: BridgeTarget, grant: Grant) {
    const prior = this.endpoints.get(target.socket);
    if (prior) {
      if (!prior.listener.listening) throw failure();
      if (prior.grant.session !== grant.session || prior.grant.token !== grant.token ||
          prior.grant.connection.project_id !== grant.connection.project_id) {
        prior.loaded.clear();
        for (const peer of prior.peers) peer.destroy();
      }
      prior.grant = grant;
      return;
    }
    const listener = createServer();
    listener.maxConnections = 16;
    const channel: Endpoint = { listener, grant, peers: new Set(), loaded: new Set() };
    this.endpoints.set(target.socket, channel);
    listener.on('connection', socket => {
      channel.peers.add(socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => { channel.peers.delete(socket); channel.loaded.delete(socket); });
      void this.serve(target, channel, socket).catch(() => socket.destroy());
    });
    try {
      await new Promise<void>((ok, fail) => {
        listener.once('error', fail);
        listener.listen(target.socket, () => { listener.off('error', fail); ok(); });
      });
      chmodSync(target.socket, 0o600);
      listener.unref();
    } catch {
      this.endpoints.delete(target.socket);
      if (listener.listening) listener.close();
      throw failure();
    }
  }

  private async serve(target: BridgeTarget, channel: Endpoint, socket: Socket) {
    const grant = channel.grant;
    const check = async () => {
      try {
        await grant.check();
        if (socket.destroyed) throw failure();
      } catch { socket.destroy(); throw failure(); }
    };
    await check();
    const bridge = new SwitchboardStdioBridge({ cwd: target.journal, token: grant.token,
      managed: { connection: grant.connection, check }, log: () => {} });
    const server = new Server({ name: 'switchboard-solo', version: '1' }, { capabilities: { tools: {} } });
    socket.once('close', () => {
      const done = bridge.shutdown().then(() => server.close()).catch(() => {});
      this.closing.add(done);
      void done.finally(() => this.closing.delete(done));
    });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      await check();
      channel.loaded.delete(socket);
      const { tools } = await bridge.handleListTools();
      if (!server.getClientVersion() || !REQUIRED_TOOLS.every(name => tools.some(t => t.name === name))) throw failure();
      if (!socket.destroyed) channel.loaded.add(socket);
      return { tools: tools.filter(t => allowed.has(t.name)) };
    });
    server.setRequestHandler(CallToolRequestSchema, async req => {
      await check();
      const { name } = req.params;
      const args = { ...req.params.arguments };
      const id = grant.connection.project_id;
      try {
        if (!channel.loaded.has(socket) || !allowed.has(name) || (args.project_id !== undefined && args.project_id !== id)) throw failure();
        if (['switchboard_get_project', 'switchboard_begin_work', 'switchboard_search_findings'].includes(name)) args.project_id = id;
        await grant.checkArgs(args);
      } catch {
        return { isError: true, content: [{ type: 'text', text: '仅可调用当前已核验项目的对话工具。' }] };
      }
      const result = await bridge.handleCallTool(name, args);
      // Local HTTP credentials see the whole repository's project selector.
      // A project-scoped client must not inherit that selector, even in text.
      if (name === 'switchboard_get_project' && !result.isError) {
        const data = result.structuredContent?.data as { projects: { id: string }[]; selected_project_id: string } | undefined;
        if (!data || data.selected_project_id !== id) throw failure();
        data.projects = data.projects.filter(p => p.id === id);
        result.content = [{ type: 'text', text: JSON.stringify(result.structuredContent) }];
      }
      return result;
    });
    await server.connect(new StdioServerTransport(socket, socket, { maxBufferSize: 256 * 1024 }));
    bridge.startLifecycle();
  }

  async close() {
    await Promise.all([...this.endpoints.values()].map(({ listener, peers }) => {
      for (const socket of peers) socket.destroy();
      return new Promise<void>(resolve => listener.close(() => resolve()));
    }));
    this.endpoints.clear();
    await Promise.all(this.closing);
  }
}
