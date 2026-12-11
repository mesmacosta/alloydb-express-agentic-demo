const ALLOWED_LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i;

/**
 * Checks whether a normalized lowercase hostname is an allowed loopback Origin/Host.
 * Note: HTTP headers represent IPv6 loopback in brackets (`[::1]`), whereas Node bind hosts use `::1`.
 */
export function isAllowedLocalHostname(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * Validates a raw HTTP Host header strictly against RFC 9110 loopback host[:port] grammar.
 * Rejects empty values, userinfo (`@`), paths (`/`), queries (`?`), fragments (`#`),
 * whitespace/CRLF, unbracketed IPv6 (`::1:3000`), numeric loopback aliases, and invalid ports.
 */
export function parseAllowedLocalHost(rawHost) {
  if (typeof rawHost !== "string" || rawHost.length === 0) {
    return { ok: false, hostname: null, port: null };
  }

  const match = ALLOWED_LOCAL_HOST_RE.exec(rawHost);
  if (!match) {
    return { ok: false, hostname: null, port: null };
  }

  const portStr = match[1];
  let hostname = rawHost;
  let port = null;
  if (portStr !== undefined) {
    if (portStr.startsWith("0")) {
      return { ok: false, hostname: null, port: null };
    }
    const portNum = Number(portStr);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, hostname: null, port: null };
    }
    hostname = rawHost.slice(0, rawHost.length - portStr.length - 1);
    port = portNum;
  }

  const normalized = hostname.toLowerCase();
  if (!isAllowedLocalHostname(normalized)) {
    return { ok: false, hostname: null, port: null };
  }

  return { ok: true, hostname: normalized, port };
}

/**
 * Enforces exact `http://<loopback-host>:<activePort>` Origin equality against the
 * live bound listener port, blocking cross-port localhost CSRF (`Origin: null`, etc.).
 */
export function isExactAllowedOrigin(originHeader, activePort) {
  if (typeof originHeader !== "string" || originHeader.length === 0 || originHeader === "null") {
    return false;
  }
  if (/\s/.test(originHeader)) {
    return false;
  }
  const boundPort = Number(activePort);
  if (!Number.isInteger(boundPort) || boundPort < 1 || boundPort > 65535) {
    return false;
  }

  let parsed;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }

  if (
    parsed.protocol !== "http:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    originHeader.toLowerCase() !== parsed.origin.toLowerCase()
  ) {
    return false;
  }

  if (!isAllowedLocalHostname(parsed.hostname.toLowerCase())) {
    return false;
  }

  const effectivePort = parsed.port ? Number(parsed.port) : 80;
  return effectivePort === boundPort;
}

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Formats an HTTP listen banner URL, enclosing bare IPv6 literals (such as `::1`) in brackets.
 */
export function formatListenUrl(host, port) {
  const formattedHost =
    host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${formattedHost}:${port}`;
}

/**
 * Enforces strict CSP (`style-src 'self'`), nosniff headers, loopback Host checks,
 * `Sec-Fetch-Site` on `/api/*`, and exact-port `Origin` + `application/json` on mutations.
 */
export function createSecurityMiddleware({ cfg }) {
  return (req, res, next) => {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");

    let parsedHost = null;
    if (!cfg.allowNonLoopback) {
      parsedHost = parseAllowedLocalHost(req.headers.host);
      if (!parsedHost.ok) {
        return res.status(403).json({ error: "Forbidden host header." });
      }
    }

    if (req.path.startsWith("/api/")) {
      const fetchSite = req.headers["sec-fetch-site"];
      if (fetchSite !== undefined) {
        const normalizedSite = String(fetchSite).trim().toLowerCase();
        if (normalizedSite !== "same-origin" && normalizedSite !== "none") {
          return res.status(403).json({ error: "Cross-site requests are forbidden." });
        }
      }
    }

    if (!SAFE_HTTP_METHODS.has(req.method)) {
      const origin = req.headers.origin;
      if (origin !== undefined) {
        const activePort = req.socket?.localPort || cfg.port;
        if (!isExactAllowedOrigin(origin, activePort)) {
          return res.status(403).json({ error: "Cross-origin requests are forbidden." });
        }
        if (parsedHost?.hostname) {
          const originHostname = new URL(origin).hostname.toLowerCase();
          if (originHostname !== parsedHost.hostname) {
            return res.status(403).json({ error: "Origin host does not match Host header." });
          }
        }
      }

      if (!req.is("application/json")) {
        return res.status(415).json({ error: "Content-Type: application/json is required." });
      }
    }

    return next();
  };
}
