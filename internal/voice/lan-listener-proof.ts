import { get } from "node:https";
import { checkServerIdentity } from "node:tls";

/** The destination must reach this exact listener through its own loopback. */
export async function verifyLanTakeoverListener(
	certificate: string | Buffer,
	fingerprint: string,
	value: unknown,
	signal: AbortSignal,
	browserRealm?: string,
): Promise<void> {
	if (
		typeof value !== "object" ||
		value === null ||
		!("port" in value) ||
		!("token" in value) ||
		typeof value["port"] !== "number" ||
		!Number.isInteger(value["port"]) ||
		value["port"] < 1 ||
		value["port"] > 65535 ||
		typeof value["token"] !== "string" ||
		!/^[a-f0-9-]{36}$/.test(value["token"])
	)
		throw new Error("Invalid LAN listener proof");
	const { port, token } = value;
	await new Promise<void>((resolve, reject) => {
		const request = get(
			{
				hostname: "127.0.0.1",
				port,
				path: `/api/takeover-proof?token=${token}`,
				ca: certificate,
				rejectUnauthorized: true,
				checkServerIdentity: (host, peer) =>
					checkServerIdentity(host, peer) ??
					(peer.fingerprint256 === fingerprint
						? undefined
						: new Error("LAN listener certificate does not match the offer")),
				agent: false,
				signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
			},
			(response) => {
				let body = "";
				response.setEncoding("utf8");
				response.on("data", (chunk: string) => {
					body += chunk;
					if (body.length > 256)
						request.destroy(new Error("Invalid LAN listener proof"));
				});
				response.on("error", reject);
				response.on("end", () =>
					response.statusCode === 200 &&
					body === (browserRealm ? token + ":" + browserRealm : token)
						? resolve()
						: reject(
								new Error(
									"The target could not verify the source LAN listener on this machine",
								),
							),
				);
			},
		);
		request.setTimeout(5_000, () =>
			request.destroy(
				new Error(
					"Same-address LAN takeover requires a reachable listener on this machine",
				),
			),
		);
		request.on("error", reject);
	});
}
