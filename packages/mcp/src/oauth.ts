import { randomBytes } from "node:crypto";
import {
	type AuthorizationServerMetadata,
	checkResourceAllowed,
	computeScopeUnion,
	discoverAuthorizationServerMetadata,
	discoverOAuthProtectedResourceMetadata,
	exchangeAuthorization,
	extractWWWAuthenticateParams,
	isStrictScopeSuperset,
	type OAuthClientInformationMixed,
	OAuthError,
	OAuthErrorCode,
	type OAuthTokens,
	refreshAuthorization,
	registerClient,
	resolveClientMetadata,
	resourceUrlFromServerUrl,
	startAuthorization,
	validateAuthorizationResponseIssuer,
	validateClientMetadataUrl,
} from "@modelcontextprotocol/client";

export interface McpOAuthChallenge {
	readonly resourceMetadataUrl?: URL;
	readonly scope?: string;
	readonly stepUp?: boolean;
}

export function mcpOAuthChallenge(
	response: Response,
): McpOAuthChallenge | undefined {
	if (response.status !== 401 && response.status !== 403) return;
	const { error, scope, resourceMetadataUrl } =
		extractWWWAuthenticateParams(response);
	if (response.status === 403 && error !== "insufficient_scope") return;
	return {
		...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
		...(scope ? { scope } : {}),
		...(response.status === 403 ? { stepUp: true } : {}),
	};
}

export interface McpOAuthTarget {
	readonly endpoint: string;
	readonly resource: string;
	readonly metadata: AuthorizationServerMetadata;
	readonly scope?: string;
}

export interface McpOAuthCredentials {
	readonly target: McpOAuthTarget;
	readonly client: OAuthClientInformationMixed;
	readonly tokens: OAuthTokens;
}

type OAuthFetch = typeof globalThis.fetch;

/** Discover without registering a client or transmitting any credentials. */
export async function discoverMcpOAuth(
	endpoint: string,
	challenge: McpOAuthChallenge,
	fetch: OAuthFetch,
	options: { issuer?: string; previous?: McpOAuthCredentials } = {},
): Promise<McpOAuthTarget> {
	const resource = await discoverOAuthProtectedResourceMetadata(
		endpoint,
		challenge.resourceMetadataUrl
			? { resourceMetadataUrl: challenge.resourceMetadataUrl }
			: undefined,
		fetch,
	).catch(() => {
		throw new Error("Could not discover MCP protected resource metadata");
	});
	if (
		!checkResourceAllowed({
			requestedResource: resourceUrlFromServerUrl(endpoint),
			configuredResource: resource.resource,
		})
	)
		throw new Error(
			"OAuth protected resource metadata does not identify this MCP endpoint",
		);
	const issuer = options.issuer ?? resource.authorization_servers?.[0];
	if (!issuer || !resource.authorization_servers?.includes(issuer))
		throw new Error(
			"MCP protected resource does not advertise the requested authorization server",
		);
	const metadata = await discoverAuthorizationServerMetadata(issuer, {
		fetchFn: fetch,
	}).catch(() => {
		throw new Error("Could not validate MCP authorization server metadata");
	});
	// The SDK also accepts a trailing slash mismatch for legacy servers; the
	// MCP discovery spec requires the exact issuer identifier.
	if (metadata?.issuer !== issuer)
		throw new Error(
			"MCP authorization server metadata does not match its advertised issuer",
		);
	const previous = options.previous;
	const previousScope =
		previous?.target.metadata.issuer === issuer &&
		previous.target.endpoint === endpoint &&
		previous.target.resource === resource.resource
			? previous.tokens.scope
			: undefined;
	const scope = computeScopeUnion(
		previousScope,
		challenge.scope ?? resource.scopes_supported?.join(" "),
	);
	return {
		endpoint,
		resource: resource.resource,
		metadata,
		...(scope ? { scope } : {}),
	};
}

export interface McpOAuthClientIdentity {
	readonly redirectUri: string;
	readonly clientName: string;
	readonly clientMetadataUrl?: string;
	readonly registered?: {
		readonly issuer: string;
		readonly client: OAuthClientInformationMixed;
	};
}

export function mcpOAuthClientMetadata(identity: McpOAuthClientIdentity) {
	return resolveClientMetadata({
		redirectUrl: identity.redirectUri,
		clientMetadata: {
			client_name: identity.clientName,
			redirect_uris: [identity.redirectUri],
			response_types: ["code"],
			grant_types: ["authorization_code", "refresh_token"],
			token_endpoint_auth_method: "none",
		},
	});
}

/** Called only after the host's human approves the discovered OAuth target. */
export async function beginMcpOAuth(
	target: McpOAuthTarget,
	identity: McpOAuthClientIdentity,
	fetch: OAuthFetch,
) {
	const { metadata, resource, scope } = target;
	const issuer = metadata.issuer;
	if (identity.registered && identity.registered.issuer !== issuer)
		throw new Error(
			"Pre-registered MCP OAuth client belongs to a different issuer",
		);
	if (identity.clientMetadataUrl)
		validateClientMetadataUrl(identity.clientMetadataUrl);
	const client =
		identity.registered?.client ??
		(metadata.client_id_metadata_document_supported &&
		identity.clientMetadataUrl
			? {
					client_id: identity.clientMetadataUrl,
				}
			: await registerMcpOAuthClient(target, identity, fetch));
	const state = randomBytes(32).toString("base64url");
	const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
		metadata,
		clientInformation: client,
		redirectUrl: identity.redirectUri,
		state,
		resource,
		...(scope ? { scope } : {}),
	}).catch(() => {
		throw new Error(
			"MCP authorization server does not support the requested PKCE flow",
		);
	});
	return {
		authorizationUrl,
		state,
		async finish(
			params: URLSearchParams,
			fetchCallback: OAuthFetch,
		): Promise<McpOAuthCredentials> {
			const authorizationCode = validateCallback(state, params, metadata);
			const iss = params.get("iss");
			const tokens = await exchangeAuthorization(issuer, {
				metadata,
				clientInformation: client,
				authorizationCode,
				codeVerifier,
				redirectUri: identity.redirectUri,
				resource,
				...(iss === null ? {} : { iss }),
				fetchFn: fetchCallback,
			}).catch(() => {
				throw new Error("MCP authorization code exchange failed");
			});
			return { target, client, tokens: bearerTokens(tokens, scope) };
		},
	};
}

async function registerMcpOAuthClient(
	target: McpOAuthTarget,
	identity: McpOAuthClientIdentity,
	fetch: OAuthFetch,
) {
	const { metadata, scope } = target;
	if (!metadata.registration_endpoint)
		throw new Error(
			"This MCP authorization server requires a pre-registered client",
		);
	return registerClient(metadata.issuer, {
		metadata,
		clientMetadata: mcpOAuthClientMetadata(identity),
		...(scope ? { scope } : {}),
		fetchFn: fetch,
	}).catch(() => {
		throw new Error("MCP dynamic client registration failed");
	});
}

function validateCallback(
	state: string,
	params: URLSearchParams,
	metadata: AuthorizationServerMetadata,
): string {
	for (const name of ["state", "iss", "code", "error"])
		if (params.getAll(name).length > 1)
			throw new Error("Ambiguous MCP authorization response");
	if (params.get("state") !== state)
		throw new Error("MCP authorization state does not match");
	try {
		validateAuthorizationResponseIssuer({
			iss: params.get("iss") ?? undefined,
			expectedIssuer: metadata.issuer,
			issParameterSupported:
				metadata.authorization_response_iss_parameter_supported === true,
		});
	} catch {
		throw new Error("MCP authorization response issuer does not match");
	}
	const code = params.get("code");
	if (!code || params.has("error"))
		throw new Error("MCP authorization was not approved");
	return code;
}

function bearerTokens(
	tokens: OAuthTokens,
	requestedScope?: string,
): OAuthTokens {
	if (
		tokens.token_type.toLowerCase() !== "bearer" ||
		!/^[A-Za-z0-9._~+/-]+=*$/.test(tokens.access_token)
	)
		throw new Error(
			"MCP authorization server did not return a usable bearer token",
		);
	return {
		...tokens,
		...(tokens.scope || !requestedScope ? {} : { scope: requestedScope }),
	};
}

export async function refreshMcpOAuth(
	credentials: McpOAuthCredentials,
	challenge: McpOAuthChallenge,
	fetch: OAuthFetch,
): Promise<McpOAuthCredentials | undefined> {
	const { target, client, tokens } = credentials;
	if (
		!tokens.refresh_token ||
		isStrictScopeSuperset(challenge.scope, tokens.scope)
	)
		return;
	try {
		const refreshed = await refreshAuthorization(target.metadata.issuer, {
			metadata: target.metadata,
			clientInformation: client,
			refreshToken: tokens.refresh_token,
			resource: target.resource,
			fetchFn: fetch,
		});
		return { target, client, tokens: bearerTokens(refreshed, tokens.scope) };
	} catch (error) {
		if (
			error instanceof OAuthError &&
			(error.code === OAuthErrorCode.InvalidGrant ||
				error.code === OAuthErrorCode.InvalidClient ||
				error.code === OAuthErrorCode.UnauthorizedClient)
		)
			return;
		throw new Error("MCP OAuth token refresh failed");
	}
}
