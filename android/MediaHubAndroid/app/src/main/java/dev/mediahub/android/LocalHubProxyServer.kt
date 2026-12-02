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
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Embedded loopback-only HTTP/1.1 reverse-proxy gateway inside MediaHub Android.
 *
 * - Binds strictly to 127.0.0.1 on an ephemeral port (never reachable by external devices).
 * - Keeps the Peer-Mesh Bearer token strictly out of WebView JavaScript/localStorage.
 * - Routes requests to Primary hub first and automatically fails over to Failover hub
 *   whenever Primary is offline or returns 5xx on a catalog download request.
 * - Streams direct Peer-to-Pixel byte ranges (206 Partial Content) without double-hop proxying.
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
      val output = sock.getOutputStream()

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

      // Local diagnostic endpoint for Android WebView
      if (targetPath == "/__android/mesh") {
        val json = meshManager.state.value.toWebJson().toByteArray(Charsets.UTF_8)
        writeSimpleResponse(output, 200, "OK", "application/json; charset=utf-8", json)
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
        } catch (_: IOException) {
          // Fall back cleanly to standard hub routing if direct hop fails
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
        } catch (e: IOException) {
          lastError = "${hub.label}: ${e.message ?: e.javaClass.simpleName}"
          meshManager.markHubFailure(hub.role, e.message ?: e.javaClass.simpleName)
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

    // Forward safe client headers (explicitly omit Host, Origin, Connection, Proxy-*, Content-Length)
    for ((k, v) in headers) {
      when (k) {
        "range", "if-range", "if-none-match", "if-modified-since", "accept", "accept-language", "user-agent" -> {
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
    else -> "Status"
  }

  companion object {
    private val PEER_STREAM_RE = Regex("""^/api/hub/peer/stream/([^/?]+)/([^/?]+)(\?.*)?$""")
    private val PEER_SUB_RE = Regex("""^/api/hub/peer/sub/([^/?]+)/([^/?]+)/([^/?]+)""")
    private val PEER_THUMB_RE = Regex("""^/api/hub/peer/thumb/([^/?]+)/([^/?]+)""")
  }
}
