export function authoringGuide(
	apps: boolean,
	remote: boolean,
	events: boolean,
): string {
	const guide = [
		"Build the server in the workspace. With the official TypeScript SDK 2.x, export a factory that creates McpServer from @modelcontextprotocol/server and registers tools with registerTool. Use serveStdio(factory) from @modelcontextprotocol/server/stdio. Reserve stdout for MCP and log to stderr.",
		"Return MCP content blocks. Register with mcp_register using name, command and args. Discover the tool schema with mcp_list and try the tool with mcp_call.",
		"Official example: https://github.com/modelcontextprotocol/typescript-sdk/tree/main/examples/dual-era",
	];
	if (remote)
		guide.push(
			"For Streamable HTTP, serve createMcpHandler(factory) at an MCP endpoint. Register with name and the endpoint url instead of command and args. The host grants network access and supplies any credentials separately.",
		);
	if (apps)
		guide.push(
			"For UI, use @modelcontextprotocol/ext-apps/server 2.x: registerAppTool with _meta.ui.resourceUri and registerAppResource at the same ui:// URI. Return HTML as text/html;profile=mcp-app. Bundle scripts, CSS and assets locally by default. Declare required external origins in the resource content's _meta.ui.csp.",
			'Use App from @modelcontextprotocol/ext-apps inside the HTML. Set ontoolinput and ontoolresult before App.connect(). For user-only result blocks set annotations.audience to ["user"]; structuredContent is also available to program callers. Use App.callServerTool for interaction. Set _meta.ui.visibility to ["app"] for UI-only tools.',
			"Official App examples: https://github.com/modelcontextprotocol/ext-apps/tree/main/examples",
		);
	if (events)
		guide.push(
			"For event sources, advertise io.modelcontextprotocol/events on MCP 2026-07-28 or later. Implement events/list and only the delivery modes you can serve. Local stdio can serve push or poll without a webhook. Use mcp_events to discover the event before creating a watch.",
			"Events specification: https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx",
		);
	return guide.join("\n");
}
