import { describe, expect, it } from "bun:test";
import { sdkMessageToStreamJson } from "../../scripts/sdk-runner.mjs";

describe("sdk-runner MCP remapping", () => {
  it("sanitizes generic SDK mcp tool calls with the same namespace convention as OpenCode MCP tools", () => {
    const event = sdkMessageToStreamJson({
      type: "tool_call",
      call_id: "call-1",
      name: "mcp",
      args: {
        providerIdentifier: "hybrid-memory",
        toolName: "memory-search",
        args: { query: "release notes" },
      },
    });

    expect(event).toEqual({
      type: "tool_call",
      subtype: "completed",
      call_id: "call-1",
      tool_call: {
        mcp__hybrid_memory__memory_search: {
          args: { query: "release notes" },
          result: undefined,
        },
      },
    });
  });

  it("drops running tool_call snapshots so partial args are never forwarded as final", () => {
    const event = sdkMessageToStreamJson({
      type: "tool_call",
      call_id: "call-2",
      name: "write",
      status: "running",
      truncated: { args: true },
      args: { path: "/tmp/foo.txt", content: "partial conten" },
    });

    expect(event).toBeNull();
  });

  it("forwards completed tool_call messages with a completed subtype", () => {
    const event = sdkMessageToStreamJson({
      type: "tool_call",
      call_id: "call-3",
      name: "write",
      status: "completed",
      args: { path: "/tmp/foo.txt", content: "full content" },
    });

    expect(event).toEqual({
      type: "tool_call",
      subtype: "completed",
      call_id: "call-3",
      tool_call: {
        write: {
          args: { path: "/tmp/foo.txt", content: "full content" },
          result: undefined,
        },
      },
    });
  });

  it("forwards error tool_call messages with a failed subtype", () => {
    const event = sdkMessageToStreamJson({
      type: "tool_call",
      call_id: "call-4",
      name: "write",
      status: "error",
      args: { path: "/tmp/foo.txt" },
      result: { error: "disk full" },
    });

    expect(event).toEqual({
      type: "tool_call",
      subtype: "failed",
      call_id: "call-4",
      tool_call: {
        write: {
          args: { path: "/tmp/foo.txt" },
          result: { error: "disk full" },
        },
      },
    });
  });

  it("reports a cancelled run as an error result instead of dropping it", () => {
    const event = sdkMessageToStreamJson({ type: "status", status: "CANCELLED" });

    expect(event).toEqual({
      type: "result",
      subtype: "error",
      is_error: true,
      error: { message: "Cursor run was cancelled" },
    });
  });

  it("reports an expired run as an error result instead of dropping it", () => {
    const event = sdkMessageToStreamJson({ type: "status", status: "EXPIRED" });

    expect(event).toEqual({
      type: "result",
      subtype: "error",
      is_error: true,
      error: { message: "Cursor run expired" },
    });
  });
});
