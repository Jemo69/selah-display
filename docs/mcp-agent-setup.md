# Set up Selah MCP with an agent

Start Selah and open User Preferences > MCP Server. Copy the setup instructions and the HTTP JSON, then give both to your coding agent. The agent should merge the `selah` entry into the configuration for your client, reload the client, and list the MCP tools. Keep Selah running while using the tools. The address `127.0.0.1` only works on the Selah computer. For another computer, enable remote MCP access and replace it with the Selah computer's reachable address.

On the Selah computer, use the copied local URL, such as `http://127.0.0.1:4000/mcp`. From another computer, connect both devices to the same trusted network or an authorized private network. Replace `127.0.0.1` with the Selah computer's reachable IP address or hostname, and retain the port and `/mcp` path. Enable Allow LAN / Remote MCP Clients in Selah and copy a current bearer token into the client configuration. Verify that the client can list the Selah MCP tools. A firewall or network isolation can prevent the connection even when both devices are on the same network.

To find the address, open the active network connection's details in Windows Settings or macOS System Settings and look for its IPv4 address. On Linux, check the active connection in network settings or run `hostname -I` and choose the address for the connected network. For example, if the address is `192.168.1.25` and Selah uses port 4000, the remote URL is `http://192.168.1.25:4000/mcp`. Do not use this example address unless it is actually your Selah computer's address.

Remote HTTP clients need the bearer token from Get token. This is an admin credential. Share it only with a trusted agent and store it in a protected client configuration, outside version control. When it expires, use Get token again and update the client configuration. A token's signature does not authorize renewal after expiry.

For automatic renewal, run the stdio bridge on the agent's computer with Node.js and a copy of `server/mcp.js`. Configure the client with the absolute path to that file and the Selah URL:

```json
{
  "mcpServers": {
    "selah": {
      "command": "node",
      "args": ["/absolute/path/to/server/mcp.js"],
      "env": {
        "SELAH_URL": "https://selah.example",
        "SELAH_ADMIN_KEY": "YOUR_ADMIN_KEY"
      }
    }
  }
}
```

Replace the placeholders with your actual endpoint and admin key. To copy the key, open User Preferences > MCP Server on the computer running Selah and select Copy admin key. Use your client's secret storage or protected configuration file for the key. The bridge requests a token with the key and retries once with a new token after a 401. An optional `SELAH_API_TOKEN` can provide the first token. If it is expired, the bridge still needs the admin key to obtain another. The bridge does not renew tokens in direct HTTP client configurations.

The admin key grants broad access. Send it only over a trusted encrypted connection. Selah's built-in HTTP endpoint does not provide TLS, so remote use requires a trusted encrypted tunnel or HTTPS proxy.
