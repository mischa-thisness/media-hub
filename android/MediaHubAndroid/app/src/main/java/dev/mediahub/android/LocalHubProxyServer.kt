package dev.mediahub.android

import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.ConnectException
import java.net.InetAddress
import java.net.NoRouteToHostException
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Embedded loopback-only HTTP/1.1 reverse-proxy gateway inside MediaHub Android.
 *
 * - Binds strictly to 127.0.0.1 on an ephemeral port (never reachable by external devices).
 * - Keeps the Peer-Mesh Bearer token strictly out of WebView JavaScript/localStorage.
 * - Serves only the app's own WebView: every request must carry a per-launch random secret (an HttpOnly
 *   cookie that MainActivity installs in the WebView cookie store), name this proxy in its Host header and,
 *   when it has an Origin, come from this proxy's own origin. Other apps and browsers on the phone get 403
 *   and never cause a request that carries the Bearer token.
 * - Forwards only the paths the SPA uses (/, static assets, /api/hub/...) and passes Origin upstream so the
 *   hub's own cross-origin check still applies.
 * - Routes requests to Primary hub first and automatically fails over to Failover hub
 *   whenever Primary is offline or returns 5xx on a catalog download request.
 * - Streams direct Peer-to-Pixel byte ranges (206 Partial Content) without double-hop proxying.
 * - Tells the WebView hanging up (scrolling past an image, seeking inline audio, navigating) apart from a hub
 *   failure: a client abort never marks a hub offline or re-sends the request, a response that has started is
 *   never followed by a second one, and a POST that may have reached a hub is not re-sent elsewhere (COR-15).
 */
class LocalHubProxyServer(
  private val meshManager: HubMeshManager,
) {
  private val running = AtomicBoolean(false)
  private var serverSocket: ServerSocket? = null
  private val executor: ExecutorService = Executors.newCachedThreadPool()

  @Volatile
  var port: Int = 0
    private set

  val baseUrl: String
    get() = "http://127.0.0.1:$port"

  /** 32 random bytes (hex), generated once per app process. Never leaves this process except as the WebView cookie. */
  private val sessionSecret: String = ByteArray(32).also { SecureRandom().nextBytes(it) }
    .joinToString("") { "%02x".format(it) }

  /** Set-Cookie value for [baseUrl]; HttpOnly keeps the secret away from page JavaScript. */
  fun sessionCookie(): String = "$SESSION_COOKIE=$sessionSecret; Path=/; HttpOnly; SameSite=Strict"

  fun start(): Int {
    if (running.getAndSet(true)) return port
    val sock = ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"))
    serverSocket = sock
    port = sock.localPort
    executor.execute {
      while (running.get() && !sock.isClosed) {
        try {
          val client = sock.accept()
          executor.execute { handleClient(client) }
        } catch (_: IOException) {
          if (!running.get()) break
        }
      }
    }
    return port
  }

  fun stop() {
    running.set(false)
    runCatching { serverSocket?.close() }
    serverSocket = null
  }

  private fun handleClient(socket: Socket) {
    socket.use { sock ->
      sock.soTimeout = 30_000
      val input = BufferedInputStream(sock.getInputStream(), 16 * 1024)
      // Write failures on the client socket surface as ClientAbortException, never as hub errors (COR-15).
      val output = ClientOutput(sock.getOutputStream())

      val requestLine = readHttpLine(input) ?: return
      val parts = requestLine.split(' ')
      if (parts.size < 2) return
      val method = parts[0].uppercase()
      val targetPath = parts[1]

      val headers = LinkedHashMap<String, String>()
      while (true) {
        val line = readHttpLine(input) ?: break
        if (line.isEmpty()) break
        val colon = line.indexOf(':')
        if (colon > 0) {
          val name = line.substring(0, colon).trim()
          val value = line.substring(colon + 1).trim()
          headers[name.lowercase()] = value
        }
      }

      // Gate every request before anything is read further or sent upstream with the Bearer token.
      val denial = rejectionReason(targetPath, headers)
      if (denial != null) {
        writeSimpleResponse(
          output,
          403,
          "Forbidden",
          "application/json; charset=utf-8",
          """{"error":"$denial"}""".toByteArray(Charsets.UTF_8),
        )
        return
      }

      val bodyBytes = readRequestBody(input, headers)
      val token = meshManager.currentConfig().peerToken.trim()
      if (token.isBlank()) {
        writeSimpleResponse(
          output,
          503,
          "Service Unavailable",
          "application/json; charset=utf-8",
          """{"error":"MediaHub Android mesh is not configured yet"}""".toByteArray(Charsets.UTF_8),
        )
        return
      }

      // Fast-path: Direct Peer-to-Pixel media / subtitle / thumbnail streaming (zero double-hop!)
      val directUpstream = resolveDirectPeerUpstream(targetPath)
      if (directUpstream != null) {
        val (hub, rewrittenPath) = directUpstream
        try {
          executeUpstream(hub, rewrittenPath, method, headers, bodyBytes, token, null, output)
          meshManager.markHubSuccess(hub.role)
          return
        } catch (_: ClientAbortException) {
          // The WebView cancelled the request: nothing to retry.
          return
        } catch (_: IOException) {
          // Once headers or bytes went out a second response would corrupt the stream: stop here.
          if (output.committed) return
          // Otherwise fall back cleanly to standard hub routing.
        }
      }

      val targets = meshManager.resolveTargetHubs(targetPath, method)
      if (targets.isEmpty()) {
        writeSimpleResponse(
          output,
          503,
          "Service Unavailable",
          "application/json; charset=utf-8",
          """{"error":"No MediaHub hubs configured"}""".toByteArray(Charsets.UTF_8),
        )
        return
      }

      val isDownloadReq = method == "POST" && targetPath.startsWith("/api/hub/download/")
      // POST / PATCH are not safe to repeat: one that may already have reached a hub is never re-sent to the next.
      val nonIdempotent = method == "POST" || method == "PATCH"
      val primaryLabel = meshManager.state.value.primary.label
      var lastError = "Unable to reach MediaHub hubs"

      for (idx in targets.indices) {
        val hub = targets[idx]
        val hasFallback = idx + 1 < targets.size
        val failoverNotice = when {
          isDownloadReq && hub.role == "failover" && meshManager.state.value.primary.url.isNotBlank() ->
            "$primaryLabel offline — downloading on ${hub.label}"
          else -> null
        }

        try {
          val okReq = buildUpstreamRequest(hub.url + targetPath, method, headers, bodyBytes, token)
          val resp = meshManager.streamClient.newCall(okReq).execute()
          // If Primary returns 5xx on a download request and Failover is available, fail over cleanly!
          if (isDownloadReq && hasFallback && resp.code >= 500) {
            lastError = "${hub.label} returned HTTP ${resp.code}"
            resp.close()
            continue
          }
          resp.use {
            meshManager.markHubSuccess(hub.role)
            pipeUpstreamResponse(it, output, failoverNotice)
          }
          return
        } catch (_: ClientAbortException) {
          // The WebView cancelled the request (broken pipe / reset): the hub is fine, do not retry.
          return
        } catch (e: IOException) {
          val reason = e.message ?: e.javaClass.simpleName
          // The upstream body broke off after the response started: no second response can follow.
          if (output.committed) return
          if (nonIdempotent && !isConnectFailure(e)) {
            // Sent, but no answer (e.g. the 120 s read timeout of a slow smart download): the hub may still
            // carry it out, so re-sending it to the next hub could queue the same download twice.
            writeSimpleResponse(
              output,
              504,
              "Gateway Timeout",
              "application/json; charset=utf-8",
              """{"error":"No answer from ${jsonEscape(hub.label)}; the request may still have been carried out, so it was not re-sent to another hub"}""".toByteArray(Charsets.UTF_8),
            )
            return
          }
          lastError = "${hub.label}: $reason"
          meshManager.markHubFailure(hub.role, reason)
          if (!hasFallback) break
        }
      }

      val escaped = lastError.replace("\\", "\\\\").replace("\"", "\\\"")
      writeSimpleResponse(
        output,
        502,
        "Bad Gateway",
        "application/json; charset=utf-8",
        """{"error":"All MediaHub hubs unreachable ($escaped)"}""".toByteArray(Charsets.UTF_8),
      )
    }
  }

  private fun executeUpstream(
    hub: HubHealth,
    rewrittenPath: String,
    method: String,
    headers: Map<String, String>,
    bodyBytes: ByteArray?,
    token: String,
    failoverNotice: String?,
    output: OutputStream,
  ) {
    val req = buildUpstreamRequest(hub.url + rewrittenPath, method, headers, bodyBytes, token)
    meshManager.streamClient.newCall(req).execute().use { resp ->
      pipeUpstreamResponse(resp, output, failoverNotice)
    }
  }

  private fun buildUpstreamRequest(
    fullUrl: String,
    method: String,
    headers: Map<String, String>,
    bodyBytes: ByteArray?,
    token: String,
  ): Request {
    val rb = Request.Builder()
      .url(fullUrl)
      .header("Authorization", "Bearer $token")

    // Forward safe client headers (explicitly omit Host, Cookie, Connection, Proxy-*, Content-Length).
    // Origin was already checked against this proxy's own origin and is passed on so the hub can apply
    // its own cross-origin rule.
    for ((k, v) in headers) {
      when (k) {
        "range", "if-range", "if-none-match", "if-modified-since", "accept", "accept-language", "user-agent", "origin" -> {
          rb.header(k, v)
        }
      }
    }

    val contentType = headers["content-type"]?.toMediaTypeOrNull()
    val reqBody = when (method) {
      "GET", "HEAD" -> null
      "POST", "PUT", "PATCH", "DELETE" -> (bodyBytes ?: ByteArray(0)).toRequestBody(contentType)
      else -> bodyBytes?.toRequestBody(contentType)
    }
    rb.method(method, reqBody)
    return rb.build()
  }

  /** Returns null when the request may be proxied, otherwise a short reason for the 403 body. */
  private fun rejectionReason(targetPath: String, headers: Map<String, String>): String? {
    // DNS-rebinding defence: the request must be addressed to this proxy by its loopback name.
    val host = headers["host"]?.trim()?.lowercase().orEmpty()
    if (host != "127.0.0.1:$port" && host != "localhost:$port") return "Unexpected Host header"

    // Browsers send Origin on cross-origin and on non-GET requests; only this proxy's own origin is accepted.
    val origin = headers["origin"]?.trim()?.lowercase()
    if (origin != null && origin != "http://127.0.0.1:$port" && origin != "http://localhost:$port") {
      return "Cross-origin request refused"
    }
    if (headers["sec-fetch-site"]?.trim()?.lowercase() == "cross-site") return "Cross-site request refused"

    if (!hasValidSessionCookie(headers["cookie"])) return "Missing or invalid MediaHub session"
    if (!isAllowedPath(targetPath)) return "Path is not available through the MediaHub Android proxy"
    return null
  }

  private fun hasValidSessionCookie(cookieHeader: String?): Boolean {
    if (cookieHeader.isNullOrEmpty()) return false
    val expected = sessionSecret.toByteArray(Charsets.ISO_8859_1)
    var ok = false
    for (part in cookieHeader.split(';')) {
      val eq = part.indexOf('=')
      if (eq <= 0) continue
      if (part.substring(0, eq).trim() != SESSION_COOKIE) continue
      val presented = part.substring(eq + 1).trim().toByteArray(Charsets.ISO_8859_1)
      // Constant-time comparison.
      if (MessageDigest.isEqual(expected, presented)) ok = true
    }
    return ok
  }

  /** Only origin-form targets for the SPA shell, its static assets and the hub client API are proxied. */
  private fun isAllowedPath(targetPath: String): Boolean {
    // Must be an origin-form path: an absolute URI or "@host" would redirect the Bearer token elsewhere.
    if (!targetPath.startsWith("/") || targetPath.startsWith("//")) return false
    if (targetPath.any { it.code < 0x21 || it.code == 0x7f || it == '\\' }) return false
    val pathOnly = targetPath.substringBefore('?').substringBefore('#')
    if (pathOnly.contains("/../") || pathOnly.endsWith("/..")) return false
    return pathOnly == "/" ||
      pathOnly == "/index.html" ||
      pathOnly == "/emulator.html" ||
      pathOnly == "/favicon.ico" ||
      pathOnly.startsWith("/assets/") ||
      pathOnly.startsWith("/api/hub/")
  }

  private fun pipeUpstreamResponse(resp: Response, output: OutputStream, failoverNotice: String?) {
    val statusMsg = resp.message.ifBlank { reasonPhrase(resp.code) }
    val sb = StringBuilder()
    sb.append("HTTP/1.1 ").append(resp.code).append(' ').append(statusMsg).append("\r\n")

    val forwardHeaders = listOf(
      "content-type",
      "content-length",
      "content-range",
      "accept-ranges",
      "cache-control",
      "etag",
      "last-modified",
      "content-disposition",
    )
    for (h in forwardHeaders) {
      val v = resp.header(h)
      if (v != null) {
        sb.append(h).append(": ").append(v).append("\r\n")
      }
    }
    if (!failoverNotice.isNullOrBlank()) {
      sb.append("X-MediaHub-Failover-Notice: ").append(failoverNotice).append("\r\n")
    }
    sb.append("Connection: close\r\n\r\n")
    output.write(sb.toString().toByteArray(Charsets.ISO_8859_1))

    val body = resp.body
    if (body != null) {
      val buf = ByteArray(32 * 1024)
      body.byteStream().use { stream ->
        while (true) {
          val n = stream.read(buf)
          if (n <= 0) break
          output.write(buf, 0, n)
        }
      }
    }
    output.flush()
  }

  private fun resolveDirectPeerUpstream(path: String): Pair<HubHealth, String>? {
    PEER_STREAM_RE.find(path)?.let { m ->
      val hub = meshManager.findDirectHubByNodeName(m.groupValues[1]) ?: return null
      return hub to "/api/hub/peer/remote/file/${m.groupValues[2]}${m.groupValues[3]}"
    }
    PEER_SUB_RE.find(path)?.let { m ->
      val hub = meshManager.findDirectHubByNodeName(m.groupValues[1]) ?: return null
      return hub to "/api/hub/peer/remote/sub/${m.groupValues[2]}/${m.groupValues[3]}"
    }
    PEER_THUMB_RE.find(path)?.let { m ->
      val hub = meshManager.findDirectHubByNodeName(m.groupValues[1]) ?: return null
      return hub to "/api/hub/peer/remote/thumb/${m.groupValues[2]}"
    }
    return null
  }

  private fun readRequestBody(input: InputStream, headers: Map<String, String>): ByteArray? {
    val contentLength = headers["content-length"]?.toIntOrNull()
    if (contentLength != null && contentLength > 0) {
      val maxAllowed = 4 * 1024 * 1024
      val capped = minOf(contentLength, maxAllowed)
      val buf = ByteArray(capped)
      var offset = 0
      while (offset < capped) {
        val n = input.read(buf, offset, capped - offset)
        if (n <= 0) break
        offset += n
      }
      return if (offset == capped) buf else buf.copyOf(offset)
    }
    if (headers["transfer-encoding"]?.contains("chunked", ignoreCase = true) == true) {
      val out = ByteArrayOutputStream()
      while (true) {
        val sizeLine = readHttpLine(input) ?: break
        val chunkSize = sizeLine.substringBefore(';').trim().toIntOrNull(16) ?: break
        if (chunkSize == 0) {
          readHttpLine(input)
          break
        }
        val chunk = ByteArray(chunkSize)
        var off = 0
        while (off < chunkSize) {
          val n = input.read(chunk, off, chunkSize - off)
          if (n <= 0) break
          off += n
        }
        out.write(chunk, 0, off)
        readHttpLine(input) // trailing CRLF
      }
      return out.toByteArray()
    }
    return null
  }

  private fun readHttpLine(input: InputStream): String? {
    val out = ByteArrayOutputStream()
    var prev = -1
    var sawAny = false
    while (true) {
      val b = input.read()
      if (b == -1) {
        return if (!sawAny) null else out.toString("ISO-8859-1")
      }
      sawAny = true
      if (b == '\n'.code) {
        val raw = out.toByteArray()
        val len = if (prev == '\r'.code && raw.isNotEmpty()) raw.size - 1 else raw.size
        return String(raw, 0, len, Charsets.ISO_8859_1)
      }
      out.write(b)
      prev = b
    }
  }

  private fun writeSimpleResponse(output: OutputStream, code: Int, reason: String, contentType: String, body: ByteArray) {
    val hdr = "HTTP/1.1 $code $reason\r\nContent-Type: $contentType\r\nContent-Length: ${body.size}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
    output.write(hdr.toByteArray(Charsets.ISO_8859_1))
    output.write(body)
    output.flush()
  }

  /** True when the request certainly never reached the hub (no connection was made), so another hub may get it. */
  private fun isConnectFailure(e: IOException): Boolean = when (e) {
    is ConnectException, is NoRouteToHostException, is UnknownHostException -> true
    is SocketTimeoutException -> e.message?.contains("connect", ignoreCase = true) == true
    else -> false
  }

  private fun jsonEscape(value: String): String = value.replace("\\", "\\\\").replace("\"", "\\\"")

  private fun reasonPhrase(code: Int): String = when (code) {
    200 -> "OK"
    204 -> "No Content"
    206 -> "Partial Content"
    304 -> "Not Modified"
    400 -> "Bad Request"
    401 -> "Unauthorized"
    403 -> "Forbidden"
    404 -> "Not Found"
    416 -> "Range Not Satisfiable"
    500 -> "Internal Server Error"
    502 -> "Bad Gateway"
    503 -> "Service Unavailable"
    504 -> "Gateway Timeout"
    else -> "Status"
  }

  companion object {
    private const val SESSION_COOKIE = "mh_proxy"
    private val PEER_STREAM_RE = Regex("""^/api/hub/peer/stream/([^/?]+)/([^/?]+)(\?.*)?$""")
    private val PEER_SUB_RE = Regex("""^/api/hub/peer/sub/([^/?]+)/([^/?]+)/([^/?]+)""")
    private val PEER_THUMB_RE = Regex("""^/api/hub/peer/thumb/([^/?]+)/([^/?]+)""")
  }
}

/** A write to the WebView's socket failed: the client hung up, which says nothing about the hub (COR-15). */
private class ClientAbortException(cause: IOException) : IOException("client closed the connection", cause)

/**
 * The client socket's output stream. Write failures surface as [ClientAbortException] so they are never taken for
 * upstream errors, and [committed] records that a response has started, after which no other may be written.
 */
private class ClientOutput(private val out: OutputStream) : OutputStream() {
  @Volatile
  var committed = false
    private set

  override fun write(b: Int) {
    committed = true
    try {
      out.write(b)
    } catch (e: IOException) {
      throw ClientAbortException(e)
    }
  }

  override fun write(b: ByteArray, off: Int, len: Int) {
    committed = true
    try {
      out.write(b, off, len)
    } catch (e: IOException) {
      throw ClientAbortException(e)
    }
  }

  override fun flush() {
    try {
      out.flush()
    } catch (e: IOException) {
      throw ClientAbortException(e)
    }
  }
}
