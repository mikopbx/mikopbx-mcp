import { createHash } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { Agent, buildConnector } from "undici";
import type { Config } from "./config.js";

/** "sha256:<hex>" of the SubjectPublicKeyInfo of the server certificate, or undefined if there is none. */
function observedSpki(socket: TLSSocket): string | undefined {
  const cert = socket.getPeerX509Certificate?.();
  if (!cert) return undefined;
  return "sha256:" + createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("hex");
}

/**
 * Connects over TLS and hands the socket out only when the server's public key has the pinned hash.
 * The pin replaces the CA chain and the host name check; nothing is sent before it matched.
 */
function pinnedConnector(pin: string): buildConnector.connector {
  // No session reuse: a resumed connection may not show the certificate again.
  const connect = buildConnector({ rejectUnauthorized: false, maxCachedSessions: 0 });
  return (options, callback) =>
    connect(options, (...result) => {
      if (result[0]) return callback(result[0], null);
      const socket = result[1];
      const seen = options.protocol === "https:" ? observedSpki(socket as TLSSocket) : undefined;
      if (seen === pin) return callback(null, socket);
      socket.destroy();
      callback(new Error(`the PBX certificate does not match MIKOPBX_TLS_SPKI_SHA256 (its key is ${seen ?? "unknown"})`), null);
    });
}

/** undici dispatcher for the TLS settings; undefined = Node defaults (public CAs). */
export function createDispatcher(config: Config): Agent | undefined {
  if (config.tlsSpkiSha256) return new Agent({ connect: pinnedConnector(config.tlsSpkiSha256) });
  if (config.insecureTls || config.caCert) {
    return new Agent({
      connect: config.insecureTls
        ? { rejectUnauthorized: false }
        : { ca: config.caCert },
    });
  }
  return undefined;
}
