// A tiny stdio MCP server used by tests. It speaks newline-delimited
// JSON-RPC 2.0 and implements just enough of the protocol to exercise the
// Selah extension host: initialize, tools/list, tools/call, ping.
const write = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo text back.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  },
  {
    name: 'env_keys',
    description: 'List the environment variable names this process received.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'fail',
    description: 'Always fails.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'close_stdin',
    description: 'Closes stdin without answering, then exits.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'huge',
    description: 'Returns a message larger than the host accepts.',
    inputSchema: { type: 'object', properties: {} },
  },
];

const callTool = (name, args = {}) => {
  if (name === 'echo') {
    return {
      content: [{ type: 'text', text: `echo:${args.text ?? ''}` }],
      structuredContent: { echo: args.text ?? '' },
    };
  }
  if (name === 'env_keys') {
    const keys = Object.keys(process.env).sort();
    return {
      content: [{ type: 'text', text: keys.join(',') }],
      structuredContent: { keys },
    };
  }
  if (name === 'fail') {
    return { content: [{ type: 'text', text: 'boom' }], isError: true };
  }
  if (name === 'huge') {
    return { content: [{ type: 'text', text: 'x'.repeat(600 * 1024) }] };
  }
  return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true };
};

const handle = (message) => {
  if (!message || typeof message !== 'object') return;
  const { id, method, params } = message;

  if (method === 'initialize') {
    write({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'fake-mcp-server', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'ping') {
    write({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    write({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    if (params?.name === 'close_stdin') {
      process.stdin.destroy();
      setTimeout(() => process.exit(0), 1500);
      return;
    }
    write({
      jsonrpc: '2.0',
      id,
      result: callTool(params?.name, params?.arguments),
    });
    return;
  }
  if (id !== undefined && id !== null) {
    write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
};

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline).replace(/\r$/, '');
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    try {
      handle(JSON.parse(line));
    } catch {
      // Ignore malformed input, same as a real server would reject it.
    }
  }
});
process.stdin.on('end', () => process.exit(0));
