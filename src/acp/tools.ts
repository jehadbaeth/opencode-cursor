export interface ToolUpdate {
  sessionId: string;
  toolCallId: string;
  title?: string;
  kind?: 'read' | 'write' | 'edit' | 'search' | 'execute' | 'other';
  status?: 'pending' | 'in_progress' | 'completed' | 'failed';
  locations?: Array<{ path: string; line?: number }>;
  content?: Array<{ type: string; [key: string]: unknown }>;
  rawOutput?: string;
  startTime?: number;
  endTime?: number;
}

interface CursorEvent {
  type: string;
  call_id?: string;
  tool_call_id?: string;
  subtype?: string;
  tool_call?: {
    [key: string]: {
      args?: Record<string, unknown>;
      result?: Record<string, unknown>;
    };
  };
}

export class ToolMapper {
  // Some producers (the CLI-pool path forwarding cursor-agent's own
  // stream-json output) send a real "started" event before "completed" for
  // the same call_id, while others (the @cursor/sdk runner) only ever send
  // a completed/error snapshot. Tracking which ids this instance already
  // announced as pending/in_progress avoids re-sending that pair — and
  // regressing the client from in_progress back to pending — when a
  // completed event arrives for an id we've already seen. ToolMapper is
  // constructed fresh per request, so this set is naturally stream-scoped.
  private announcedToolCallIds = new Set<string>();

  async mapCursorEventToAcp(event: CursorEvent, sessionId: string): Promise<ToolUpdate[]> {
    if (event.type !== 'tool_call') {
      return [];
    }

    const updates: ToolUpdate[] = [];
    const toolCallId = event.call_id || event.tool_call_id || 'unknown';
    const subtype = event.subtype || 'started';
    const alreadyAnnounced = this.announcedToolCallIds.has(toolCallId);

    // Completed/failed events may arrive as a single already-final snapshot
    // with no preceding started event (the SDK runner only forwards
    // completed/error tool_call messages, never the intermediate running
    // ones, to avoid racing partial writes onto disk). The ACP client tracks
    // tool calls by toolCallId and needs to see a call "created"
    // (pending/in_progress) before it will accept a later update for that
    // same id — otherwise a completed-only event for an id it has never seen
    // is a no-op update to nothing. So synthesize the pending/in_progress
    // pair first (unless this id was already announced by an earlier event),
    // then the completed/failed update, all keyed to the same toolCallId.
    if (subtype === 'completed' || subtype === 'failed') {
      const result = this.extractResult(event.tool_call || {});
      const locations = result.locations?.length ? result.locations : this.extractLocations(event.tool_call || {});
      const title = this.buildToolTitle(event.tool_call || {});
      const kind = this.inferToolType(event.tool_call || {});

      if (!alreadyAnnounced) {
        updates.push({
          sessionId,
          toolCallId,
          title,
          kind,
          status: 'pending',
          locations,
          startTime: Date.now()
        });

        updates.push({
          sessionId,
          toolCallId,
          status: 'in_progress'
        });
      }

      updates.push({
        sessionId,
        toolCallId,
        title,
        kind,
        status: result.error ? 'failed' : 'completed',
        content: result.content,
        locations,
        rawOutput: result.rawOutput,
        endTime: Date.now()
      });

      this.announcedToolCallIds.add(toolCallId);
    } else {
      // Started events return 2 updates: pending and in_progress
      updates.push({
        sessionId,
        toolCallId,
        title: this.buildToolTitle(event.tool_call || {}),
        kind: this.inferToolType(event.tool_call || {}),
        status: 'pending',
        locations: this.extractLocations(event.tool_call || {}),
        startTime: Date.now()
      });

      updates.push({
        sessionId,
        toolCallId,
        status: 'in_progress'
      });

      this.announcedToolCallIds.add(toolCallId);
    }

    return updates;
  }

  private inferToolType(toolCall: Record<string, unknown>): ToolUpdate['kind'] {
    const keys = Object.keys(toolCall);
    for (const key of keys) {
      if (key.includes('read')) return 'read';
      if (key.includes('write') || key.includes('edit')) return 'edit';
      if (key.includes('grep') || key.includes('glob')) return 'search';
      if (key.includes('bash') || key.includes('shell')) return 'execute';
      if (key.toLowerCase().includes('todo') || key.toLowerCase().includes('plan')) return 'write';
    }
    return 'other';
  }

  private buildToolTitle(toolCall: Record<string, unknown>): string {
    const keys = Object.keys(toolCall);
    for (const key of keys) {
      const tool = toolCall[key] as { args?: Record<string, unknown> } | undefined;
      const args = tool?.args || {};
      const filePath = args.path ?? args.filePath ?? args.targetFile;

      if (key.includes('edit') && filePath) return `Edit ${filePath}`;
      if (key.includes('read') && filePath) return `Read ${filePath}`;
      if (key.includes('write') && filePath) return `Write ${filePath}`;
      if (key.includes('grep')) {
        const pattern = args.pattern || 'pattern';
        const path = filePath ?? args.directory;
        return path ? `Search ${path} for ${pattern}` : `Search for ${pattern}`;
      }
      if (key.includes('glob') && args.pattern) return `Glob ${args.pattern}`;
      if ((key.includes('bash') || key.includes('shell')) && (args.command || args.cmd)) {
        return `\`${args.command || args.cmd}\``;
      }
      if ((key.includes('bash') || key.includes('shell')) && args.commands && Array.isArray(args.commands)) {
        return `\`${args.commands.join(' && ')}\``;
      }
      if (key.toLowerCase().includes('todo') && Array.isArray(args.todos)) {
        const todos = args.todos as Array<{ content?: unknown; status?: unknown }>;
        const current = todos.find((t) => t.status === 'inProgress' || t.status === 'in_progress');
        const done = todos.filter((t) => t.status === 'completed').length;
        if (current?.content) return `Update TODOs (${done}/${todos.length}): ${current.content}`;
        return `Update TODOs (${done}/${todos.length} done)`;
      }
    }
    return 'other';
  }

  private extractLocations(toolCall: Record<string, unknown>): ToolUpdate['locations'] {
    const keys = Object.keys(toolCall);
    for (const key of keys) {
      const tool = toolCall[key] as { args?: Record<string, unknown> } | undefined;
      const args = tool?.args || {};
      const filePath = args.path ?? args.filePath ?? args.targetFile;

      if (filePath) {
        if (typeof filePath === 'string') {
          return [{ path: filePath, line: args.line as number | undefined }];
        }
        if (Array.isArray(filePath)) {
          return filePath.map((p: string | { path: string; line?: number }) =>
            typeof p === 'string' ? { path: p } : { path: p.path, line: p.line }
          );
        }
      }

      if (args.paths && Array.isArray(args.paths)) {
        return args.paths.map((p: string | { path: string; line?: number }) =>
          typeof p === 'string' ? { path: p } : { path: p.path, line: p.line }
        );
      }
    }
    return undefined;
  }

  private extractResult(toolCall: Record<string, unknown>): {
    error?: string;
    content?: ToolUpdate['content'];
    locations?: ToolUpdate['locations'];
    rawOutput?: string;
  } {
    const keys = Object.keys(toolCall);
    for (const key of keys) {
      const tool = toolCall[key] as {
        result?: Record<string, unknown>;
        args?: Record<string, unknown>;
      } | undefined;
      const result = tool?.result || {};

      if (result.error) {
        return { error: result.error as string };
      }

      const locations: ToolUpdate['locations'] = [];
      if (result.matches && Array.isArray(result.matches)) {
        locations.push(...result.matches.map((m: { path: string; line?: number }) => ({
          path: m.path,
          line: m.line
        })));
      }
      if (result.files && Array.isArray(result.files)) {
        locations.push(...result.files.map((f: string) => ({ path: f })));
      }
      if (result.path) {
        locations.push({ path: result.path as string, line: result.line as number | undefined });
      }

      const content: ToolUpdate['content'] = [];

      // Handle write operations with diff generation
      if (key.includes('write') || key.includes('edit')) {
        const oldText = result.oldText ?? null;
        const newText = result.newText as string | undefined;
        const path = (tool?.args?.path as string) || (tool?.args?.filePath as string) || (tool?.args?.targetFile as string) || (result.path as string);
        if (newText !== undefined || oldText !== undefined) {
          content.push({
            type: 'diff',
            path,
            oldText,
            newText
          });
        }
      }

      if (result.content) {
        content.push({
          type: 'content',
          content: { text: result.content as string }
        });
      }

      if (result.output !== undefined || result.exitCode !== undefined) {
        content.push({
          type: 'content',
          content: {
            text: `Exit code: ${result.exitCode ?? 0}\n${result.output || '(no output)'}`
          }
        });
      }

      return {
        content: content.length > 0 ? content : undefined,
        locations: locations.length > 0 ? locations : undefined,
        rawOutput: JSON.stringify(result)
      };
    }
    return {};
  }
}
