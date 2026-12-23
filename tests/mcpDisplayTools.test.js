// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';
import { MCP_TOOLS, handleMcpMessage } from '../server/mcpCore.js';
import { clearTickerInternal, getTickerState } from '../server/events.js';
import { resolveTickerForOutput } from '../shared/showControl.js';

async function callTool(name, args) {
  return handleMcpMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
}

function toolResult(response) {
  return response.result?.structuredContent;
}

describe('MCP announcement ticker tools', () => {
  beforeEach(() => {
    clearTickerInternal();
  });

  it('lists the announcement display tools', async () => {
    const response = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = response.result.tools.map((tool) => tool.name);
    for (const name of [
      'get_announcements',
      'add_announcement',
      'show_announcement',
      'remove_announcement',
      'clear_announcements',
    ]) {
      expect(names).toContain(name);
    }
    expect(MCP_TOOLS.map((tool) => tool.name)).toContain('add_announcement');
  });

  it('adds a targeted, styled announcement and returns the live ticker state', async () => {
    const response = await callTool('add_announcement', {
      text: '  Welcome home  ',
      targetOutput: 'output2',
      style: { fontSize: 'lg', color: 'amber', align: 'bogus', bold: false },
    });

    expect(response.result.isError).toBe(false);
    const state = toolResult(response);
    expect(state.item.text).toBe('Welcome home');
    expect(state.item.targetOutput).toBe('output2');
    // Unknown style values clamp to the safe default instead of leaking through.
    expect(state.item.style).toEqual({
      fontSize: 'lg',
      bold: false,
      italic: false,
      align: 'center',
      color: 'amber',
    });
    expect(state.queue).toHaveLength(1);
    expect(state.activeId).toBe(state.item.id);
    expect(state.active.id).toBe(state.item.id);
    // The queued text routes to its output and nowhere else.
    expect(resolveTickerForOutput(state.queue, state.activeId, 'output2')?.id).toBe(state.item.id);
    expect(resolveTickerForOutput(state.queue, state.activeId, 'output1')).toBeNull();
  });

  it('keeps the first announcement active and shows a chosen one on demand', async () => {
    const first = toolResult(await callTool('add_announcement', { text: 'First' })).item;
    const second = toolResult(await callTool('add_announcement', { text: 'Second' })).item;

    expect(getTickerState().activeId).toBe(first.id);

    const shown = await callTool('show_announcement', { id: second.id });
    expect(shown.result.isError).toBe(false);
    expect(toolResult(shown).activeId).toBe(second.id);
    expect(toolResult(shown).active.id).toBe(second.id);
  });

  it('rejects empty, non-string, and oversized text without touching the queue', async () => {
    for (const args of [{}, { text: '' }, { text: '   ' }, { text: 42 }, { text: 'x'.repeat(281) }]) {
      const response = await callTool('add_announcement', args);
      expect(response.result.isError).toBe(true);
    }
    expect(getTickerState().queue).toHaveLength(0);

    const max = await callTool('add_announcement', { text: 'x'.repeat(280) });
    expect(max.result.isError).toBe(false);
    expect(toolResult(max).item.text).toHaveLength(280);
  });

  it('strips control characters and rejects text that would render invisibly', async () => {
    for (const text of ['\u0000\u001b', '\u200b\u2800', '\u{E0001}\u{E0100}', ' \u0000\u001b ']) {
      const invisible = await callTool('add_announcement', { text });
      expect(invisible.result.isError).toBe(true);
      // An invisible announcement must not take a queue slot and suppress later ones.
      expect(getTickerState().queue).toHaveLength(0);
    }

    const mixed = await callTool('add_announcement', { text: 'Hello\u0000 World' });
    expect(mixed.result.isError).toBe(false);
    expect(toolResult(mixed).item.text).toBe('Hello World');
  });

  it('rejects targets the display cannot route instead of broadcasting everywhere', async () => {
    for (const targetOutput of ['stream', 'outpt2', `custom_${'a'.repeat(78)}`, 'custom_lobby', '', '   ', [], ['output2'], 42, null]) {
      const response = await callTool('add_announcement', { text: 'Nope', targetOutput });
      expect(response.result.isError).toBe(true);
      expect(response.result.content[0].text).toMatch(/targetOutput/);
    }
    expect(getTickerState().queue).toHaveLength(0);

    const global = await callTool('add_announcement', { text: 'Everyone', targetOutput: 'all' });
    expect(global.result.isError).toBe(false);
    expect(toolResult(global).item.targetOutput).toBeUndefined();

    const targeted = await callTool('add_announcement', { text: 'Stage note', targetOutput: 'stage' });
    expect(targeted.result.isError).toBe(false);
    expect(toolResult(targeted).item.targetOutput).toBe('stage');
  });

  it('rejects unknown argument names instead of silently broadcasting', async () => {
    const legacy = await callTool('add_announcement', { text: 'Legacy alias', targetOutputKey: 'stage' });
    expect(legacy.result.isError).toBe(true);
    expect(legacy.result.content[0].text).toMatch(/Unknown argument/);
    expect(getTickerState().queue).toHaveLength(0);
  });

  it('keeps hostile text literal on the server side', async () => {
    const hostile = '<img src=x onerror="alert(1)"><b>Bold</b>';
    const response = await callTool('add_announcement', { text: hostile });
    expect(toolResult(response).item.text).toBe(hostile);
  });

  it('caps the queue at 20 announcements', async () => {
    for (let index = 0; index < 20; index += 1) {
      const response = await callTool('add_announcement', { text: `Item ${index}` });
      expect(response.result.isError).toBe(false);
    }
    const overflow = await callTool('add_announcement', { text: 'Overflow' });
    expect(overflow.result.isError).toBe(true);
    expect(overflow.result.content[0].text).toMatch(/queue full/i);
    expect(getTickerState().queue).toHaveLength(20);
  });

  it('removes one announcement, rejects unknown ids, and clears the rest', async () => {
    const first = toolResult(await callTool('add_announcement', { text: 'First' })).item;
    const second = toolResult(await callTool('add_announcement', { text: 'Second' })).item;

    const removed = await callTool('remove_announcement', { id: first.id });
    expect(removed.result.isError).toBe(false);
    expect(toolResult(removed).queue.map((item) => item.id)).toEqual([second.id]);
    // Removing the active item promotes the next one instead of leaving a dead overlay.
    expect(toolResult(removed).activeId).toBe(second.id);

    const unknown = await callTool('remove_announcement', { id: 'missing-id' });
    expect(unknown.result.isError).toBe(true);

    const cleared = await callTool('clear_announcements');
    expect(cleared.result.isError).toBe(false);
    expect(toolResult(cleared)).toEqual({ queue: [], activeId: null, active: null });
  });

  it('rejects show and remove without a queued string id', async () => {
    for (const name of ['show_announcement', 'remove_announcement']) {
      for (const args of [{}, { id: '' }, { id: 123 }, { id: null }]) {
        const response = await callTool(name, args);
        expect(response.result.isError).toBe(true);
      }
    }

    const unknown = await callTool('show_announcement', { id: 'missing-id' });
    expect(unknown.result.isError).toBe(true);
    expect(unknown.result.content[0].text).toMatch(/not found/i);
  });

  it('reads ticker state', async () => {
    const response = await callTool('get_announcements');
    expect(response.result.isError).toBe(false);
    expect(toolResult(response)).toEqual({ queue: [], activeId: null, active: null });
  });
});
