package dev.mediahub.android

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

data class HubHealth(
  val role: String, // "primary" or "failover"
  val nodeName: String,
  val label: String,
  val url: String,
  val online: Boolean = false,
  val latencyMs: Long = 0,
  val os: String = "",
  val version: String = "",
  val diskAvailBytes: Long = 0,
  val activeTorrentEngine: String? = null,
  val lastCheckedAt: Long = 0,
  val error: String? = null,
) {
  fun toJson(): JSONObject = JSONObject().apply {
    put("name", nodeName)
    put("label", label)
    put("url", url)
    put("online", online)
    put("latencyMs", latencyMs)
    put("diskAvailBytes", diskAvailBytes)
    put("activeTorrentEngine", activeTorrentEngine ?: JSONObject.NULL)
    put("error", error ?: JSONObject.NULL)
  }
}

data class MeshSnapshot(
  val config: HubMeshConfig,
  val primary: HubHealth,
  val failover: HubHealth,
  val activeRole: String, // "primary", "failover", or "offline"
) {
  val activeHub: HubHealth?
    get() = when (activeRole) {
      "primary" -> primary.takeIf { it.url.isNotBlank() }
      "failover" -> failover.takeIf { it.url.isNotBlank() }
      else -> primary.takeIf { it.url.isNotBlank() } ?: failover.takeIf { it.url.isNotBlank() }
    }

  val failoverActive: Boolean
    get() = config.routingMode == RoutingMode.AUTO_PRIMARY_FIRST &&
      activeRole == "failover" &&
      primary.url.isNotBlank()

  val activeLabel: String
    get() = activeHub?.label ?: "Offline"

  val activeNodeName: String
    get() = activeHub?.nodeName ?: ""

  fun toWebJson(): String = JSONObject().apply {
    put("activeRole", activeRole)
    put("activeLabel", activeLabel)
    put("activeNodeName", activeNodeName)
    put("routingMode", config.routingMode.wireValue)
    put("failoverActive", failoverActive)
    put("primary", primary.toJson())
    put("failover", failover.toJson())
  }.toString()
}

data class ResolvedStreamPlan(
  val urls: List<String>,
  val subtitleUrls: List<String>,
  val sourceLabel: String,
  val progressHubUrl: String,
)

class HubMeshManager(private val configStore: HubConfigStore) {
  val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  val probeClient: OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(2500, TimeUnit.MILLISECONDS)
    .readTimeout(3500, TimeUnit.MILLISECONDS)
    .writeTimeout(3500, TimeUnit.MILLISECONDS)
    .followRedirects(true)
    .build()

  val streamClient: OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(8, TimeUnit.SECONDS)
    .readTimeout(120, TimeUnit.SECONDS)
    .writeTimeout(60, TimeUnit.SECONDS)
    .callTimeout(0, TimeUnit.SECONDS)
    .followRedirects(true)
    .build()

  /**
   * Client for ExoPlayer media and subtitle requests. The device token is added by a network
   * interceptor, per hop (redirects included), and only when the request goes to the scheme, host
   * and port of the configured Primary or Failover hub. Any other http(s) URL is fetched without it.
   */
  val playerClient: OkHttpClient by lazy {
    streamClient.newBuilder()
      .addNetworkInterceptor(hubAuthInterceptor())
      .build()
  }

  /** Adds `Authorization: Bearer <device token>` to hub requests and strips it from everything else. */
  fun hubAuthInterceptor(): Interceptor = Interceptor { chain ->
    val req = chain.request()
    val cfg = currentConfig()
    val token = cfg.peerToken.trim()
    val builder = req.newBuilder().removeHeader("Authorization")
    if (token.isNotBlank() && isHubUrl(req.url, listOf(cfg.primaryUrl, cfg.failoverUrl))) {
      builder.header("Authorization", "Bearer $token")
    }
    chain.proceed(builder.build())
  }

  private val _state: MutableStateFlow<MeshSnapshot>
  val state: StateFlow<MeshSnapshot>

  init {
    val initialConfig = configStore.load()
    val initSnap = buildSnapshot(
      config = initialConfig,
      primary = HubHealth(
        role = "primary",
        nodeName = initialConfig.primaryNodeName,
        label = initialConfig.primaryLabel,
        url = initialConfig.primaryUrl,
      ),
      failover = HubHealth(
        role = "failover",
        nodeName = initialConfig.failoverNodeName,
        label = initialConfig.failoverLabel,
        url = initialConfig.failoverUrl,
      ),
    )
    _state = MutableStateFlow(initSnap)
    state = _state.asStateFlow()
  }

  fun currentConfig(): HubMeshConfig = _state.value.config

  fun updateConfig(newConfig: HubMeshConfig) {
    configStore.save(newConfig)
    val prev = _state.value
    val p = if (prev.primary.url == newConfig.primaryUrl) {
      prev.primary.copy(nodeName = newConfig.primaryNodeName, label = newConfig.primaryLabel)
    } else {
      HubHealth("primary", newConfig.primaryNodeName, newConfig.primaryLabel, newConfig.primaryUrl)
    }
    val f = if (prev.failover.url == newConfig.failoverUrl) {
      prev.failover.copy(nodeName = newConfig.failoverNodeName, label = newConfig.failoverLabel)
    } else {
      HubHealth("failover", newConfig.failoverNodeName, newConfig.failoverLabel, newConfig.failoverUrl)
    }
    _state.value = buildSnapshot(newConfig, p, f)
  }

  suspend fun probeAll(): MeshSnapshot = coroutineScope {
    val cfg = _state.value.config
    val primaryJob = async(Dispatchers.IO) {
      probeSingleHub("primary", cfg.primaryNodeName, cfg.primaryLabel, cfg.primaryUrl, cfg.peerToken)
    }
    val failoverJob = async(Dispatchers.IO) {
      probeSingleHub("failover", cfg.failoverNodeName, cfg.failoverLabel, cfg.failoverUrl, cfg.peerToken)
    }
    val p = primaryJob.await()
    val f = failoverJob.await()
    val snap = buildSnapshot(cfg, p, f)
    _state.value = snap
    snap
  }

  fun markHubFailure(role: String, errorMsg: String) {
    val cur = _state.value
    val now = System.currentTimeMillis()
    val nextPrimary = if (role == "primary") cur.primary.copy(online = false, lastCheckedAt = now, error = errorMsg) else cur.primary
    val nextFailover = if (role == "failover") cur.failover.copy(online = false, lastCheckedAt = now, error = errorMsg) else cur.failover
    _state.value = buildSnapshot(cur.config, nextPrimary, nextFailover)
  }

  fun markHubSuccess(role: String) {
    val cur = _state.value
    val now = System.currentTimeMillis()
    val nextPrimary = if (role == "primary" && !cur.primary.online) cur.primary.copy(online = true, lastCheckedAt = now, error = null) else cur.primary
    val nextFailover = if (role == "failover" && !cur.failover.online) cur.failover.copy(online = true, lastCheckedAt = now, error = null) else cur.failover
    if (nextPrimary !== cur.primary || nextFailover !== cur.failover) {
      _state.value = buildSnapshot(cur.config, nextPrimary, nextFailover)
    }
  }

  /**
   * Returns ordered upstream hubs for an incoming request.
   * For catalog downloads (/api/hub/download/...) in AUTO mode, the Primary hub is ALWAYS prioritized
   * first whenever configured/online, automatically failing over to the Failover hub if Primary is offline or fails.
   */
  fun resolveTargetHubs(requestPath: String, method: String): List<HubHealth> {
    val snap = _state.value
    val cfg = snap.config
    val primary = snap.primary.takeIf { it.url.isNotBlank() }
    val failover = snap.failover.takeIf { it.url.isNotBlank() }
    val isDownload = method.equals("POST", ignoreCase = true) && requestPath.startsWith("/api/hub/download/")

    return when (cfg.routingMode) {
      RoutingMode.PIN_PRIMARY -> listOfNotNull(primary, failover)
      RoutingMode.PIN_FAILOVER -> listOfNotNull(failover, primary)
      RoutingMode.AUTO_PRIMARY_FIRST -> {
        if (isDownload) {
          // Prioritize Primary hub. If primary was recently confirmed offline (<12s ago), jump straight to Failover to avoid delay;
          // otherwise try Primary first and fail over to Failover automatically if Primary is down or returns 5xx.
          val primaryRecentlyOffline = primary != null &&
            !primary.online &&
            primary.lastCheckedAt > 0 &&
            (System.currentTimeMillis() - primary.lastCheckedAt) < 12_000L
          if (primaryRecentlyOffline && failover != null) {
            listOf(failover, primary)
          } else {
            listOfNotNull(primary, failover)
          }
        } else {
          when (snap.activeRole) {
            "primary" -> listOfNotNull(primary, failover)
            "failover" -> listOfNotNull(failover, primary)
            else -> listOfNotNull(primary, failover)
          }
        }
      }
    }
  }

  /**
   * Finds a directly reachable hub matching a peer nodeName (e.g. "primary-hub" or "failover-hub")
   * so media & subtitle streams go direct Peer -> Android with zero double-hop latency.
   */
  fun findDirectHubByNodeName(peerName: String): HubHealth? {
    val snap = _state.value
    if (!snap.config.directPeerStreaming || peerName.isBlank()) return null
    val key = peerName.trim().lowercase()
    val candidates = listOf(snap.primary, snap.failover)
    return candidates.firstOrNull { hub ->
      hub.url.isNotBlank() &&
        hub.online &&
        (hub.nodeName.equals(key, ignoreCase = true) || hub.label.equals(key, ignoreCase = true))
    }
  }

  /**
   * Resolves streamable HTTPS URLs + sidecar subtitle URLs for Jetpack Media3 ExoPlayer,
   * choosing direct peer-to-Pixel streaming whenever the item lives on a directly reachable hub.
   */
  fun resolvePlayerPlan(
    itemId: String,
    rawFilePath: String,
    rawFiles: List<String>,
    rawSubtitles: List<String>,
    sourceLabelHint: String,
  ): ResolvedStreamPlan {
    val snap = _state.value
    val active = snap.activeHub
    val activeUrl = active?.url ?: ""

    val resolvedUrls = mutableListOf<String>()
    var effectiveLabel = sourceLabelHint.ifBlank { active?.label ?: "MediaHub" }

    val inputs = if (rawFiles.isNotEmpty()) rawFiles else listOf(rawFilePath)

    // Case 1: Peer-prefixed itemId ("peer:<peerName>:<remoteId>") -> prefer direct stream from owning hub!
    val peerRef = parsePeerId(itemId)
    if (peerRef != null && inputs.size == 1 && !rawFilePath.contains("?part=")) {
      val directHub = findDirectHubByNodeName(peerRef.first)
      if (directHub != null) {
        resolvedUrls += "${directHub.url}/api/hub/peer/remote/file/${urlEnc(peerRef.second)}"
        effectiveLabel = directHub.label
      }
    }

    if (resolvedUrls.isEmpty()) {
      for (idx in inputs.indices) {
        val raw = inputs[idx].trim()
        val mapped = mapSingleMediaUrl(raw, itemId, idx, inputs.size, activeUrl)
        if (mapped != null) {
          resolvedUrls += mapped.first
          if (mapped.second != null && idx == 0) {
            effectiveLabel = mapped.second!!
          }
        }
      }
    }

    val resolvedSubs = rawSubtitles.mapNotNull { sub -> mapSubtitleUrl(sub.trim(), activeUrl) }.distinct()

    return ResolvedStreamPlan(
      urls = resolvedUrls,
      subtitleUrls = resolvedSubs,
      sourceLabel = effectiveLabel,
      progressHubUrl = activeUrl,
    )
  }

  private fun mapSingleMediaUrl(
    raw: String,
    itemId: String,
    index: Int,
    totalCount: Int,
    activeUrl: String,
  ): Pair<String, String?>? {
    if (activeUrl.isBlank()) return null

    // Rewrite desktop loopback peer stream URLs (http://127.0.0.1:3100/api/hub/peer/stream/<peer>/<remoteId>)
    val peerStreamMatch = PEER_STREAM_REGEX.find(raw)
    if (peerStreamMatch != null) {
      val pName = peerStreamMatch.groupValues[1]
      val rId = peerStreamMatch.groupValues[2]
      val qs = peerStreamMatch.groupValues[3]
      val directHub = findDirectHubByNodeName(pName)
      if (directHub != null) {
        return "${directHub.url}/api/hub/peer/remote/file/$rId$qs" to directHub.label
      }
      return "$activeUrl/api/hub/peer/stream/$pName/$rId$qs" to null
    }

    // Relative /api/hub/... path (already produced for multi-track albums & audiobooks)
    if (raw.startsWith("/api/hub/")) {
      // Check if it is /api/hub/file/peer%3A... or /api/hub/file/peer:...
      val fileMatch = FILE_ROUTE_REGEX.find(raw)
      if (fileMatch != null) {
        val decodedId = java.net.URLDecoder.decode(fileMatch.groupValues[1], "UTF-8")
        val qs = fileMatch.groupValues[2]
        val peerRef = parsePeerId(decodedId)
        if (peerRef != null) {
          val directHub = findDirectHubByNodeName(peerRef.first)
          if (directHub != null) {
            return "${directHub.url}/api/hub/peer/remote/file/${urlEnc(peerRef.second)}$qs" to directHub.label
          }
        }
      }
      return "$activeUrl$raw" to null
    }

    // Local disk path on hub (e.g. C:\Users\username\movie.mkv or /Users/username/movie.mkv) -> stream via itemId!
    if (itemId.isNotBlank()) {
      val peerRef = parsePeerId(itemId)
      val partSuffix = if (totalCount > 1) "?part=$index" else ""
      if (peerRef != null) {
        val directHub = findDirectHubByNodeName(peerRef.first)
        if (directHub != null) {
          return "${directHub.url}/api/hub/peer/remote/file/${urlEnc(peerRef.second)}$partSuffix" to directHub.label
        }
      }
      return "$activeUrl/api/hub/file/${urlEnc(itemId)}$partSuffix" to null
    }

    if (raw.startsWith("https://") || raw.startsWith("http://")) {
      return raw to null
    }
    return null
  }

  private fun mapSubtitleUrl(raw: String, activeUrl: String): String? {
    if (raw.isBlank() || activeUrl.isBlank()) return null
    val peerSubMatch = PEER_SUB_REGEX.find(raw)
    if (peerSubMatch != null) {
      val pName = peerSubMatch.groupValues[1]
      val rId = peerSubMatch.groupValues[2]
      val idx = peerSubMatch.groupValues[3]
      val directHub = findDirectHubByNodeName(pName)
      if (directHub != null) {
        return "${directHub.url}/api/hub/peer/remote/sub/$rId/$idx"
      }
      return "$activeUrl/api/hub/peer/sub/$pName/$rId/$idx"
    }
    if (raw.startsWith("/api/hub/")) {
      return "$activeUrl$raw"
    }
    if (raw.startsWith("https://") || raw.startsWith("http://")) {
      return raw
    }
    return null
  }

  private fun probeSingleHub(
    role: String,
    defaultNodeName: String,
    defaultLabel: String,
    url: String,
    token: String,
  ): HubHealth {
    val now = System.currentTimeMillis()
    if (url.isBlank()) {
      return HubHealth(role, defaultNodeName, defaultLabel, "", online = false, lastCheckedAt = now, error = "Not configured")
    }
    if (token.isBlank()) {
      return HubHealth(role, defaultNodeName, defaultLabel, url, online = false, lastCheckedAt = now, error = "Missing Peer Token")
    }
    val startMs = System.currentTimeMillis()
    return try {
      val req = Request.Builder()
        .url("$url/api/hub/peer/remote/ping")
        .header("Authorization", "Bearer $token")
        .get()
        .build()
      probeClient.newCall(req).execute().use { resp ->
        val elapsed = System.currentTimeMillis() - startMs
        val bodyStr = resp.body?.string().orEmpty()
        if (!resp.isSuccessful) {
          return HubHealth(
            role = role,
            nodeName = defaultNodeName,
            label = defaultLabel,
            url = url,
            online = false,
            latencyMs = elapsed,
            lastCheckedAt = System.currentTimeMillis(),
            error = "HTTP ${resp.code}",
          )
        }
        val obj = runCatching { JSONObject(bodyStr) }.getOrNull()
        HubHealth(
          role = role,
          nodeName = obj?.optString("nodeName")?.takeIf { it.isNotBlank() } ?: defaultNodeName,
          label = obj?.optString("nodeLabel")?.takeIf { it.isNotBlank() } ?: defaultLabel,
          url = url,
          online = true,
          latencyMs = elapsed,
          os = obj?.optString("os").orEmpty(),
          version = obj?.optString("version").orEmpty(),
          diskAvailBytes = obj?.optLong("diskAvailBytes", 0L) ?: 0L,
          activeTorrentEngine = obj?.optString("activeTorrentEngine")?.takeIf { it.isNotBlank() && it != "null" },
          lastCheckedAt = System.currentTimeMillis(),
          error = null,
        )
      }
    } catch (e: Exception) {
      HubHealth(
        role = role,
        nodeName = defaultNodeName,
        label = defaultLabel,
        url = url,
        online = false,
        latencyMs = System.currentTimeMillis() - startMs,
        lastCheckedAt = System.currentTimeMillis(),
        error = e.javaClass.simpleName + (e.message?.let { ": ${it.take(60)}" } ?: ""),
      )
    }
  }

  private fun buildSnapshot(config: HubMeshConfig, primary: HubHealth, failover: HubHealth): MeshSnapshot {
    val activeRole = when (config.routingMode) {
      RoutingMode.PIN_PRIMARY -> when {
        primary.online -> "primary"
        failover.online -> "failover"
        else -> "offline"
      }
      RoutingMode.PIN_FAILOVER -> when {
        failover.online -> "failover"
        primary.online -> "primary"
        else -> "offline"
      }
      RoutingMode.AUTO_PRIMARY_FIRST -> when {
        primary.online -> "primary"
        failover.online -> "failover"
        else -> "offline"
      }
    }
    return MeshSnapshot(
      config = config,
      primary = primary,
      failover = failover,
      activeRole = activeRole,
    )
  }

  companion object {
    private val PEER_STREAM_REGEX = Regex("""/api/hub/peer/stream/([^/?]+)/([^/?]+)(\?.*)?$""")
    private val PEER_SUB_REGEX = Regex("""/api/hub/peer/sub/([^/?]+)/([^/?]+)/([^/?]+)""")
    private val FILE_ROUTE_REGEX = Regex("""^/api/hub/file/([^/?]+)(\?.*)?$""")

    /** True when [url] has the same scheme, host and port as one of the configured hub base URLs. */
    fun isHubUrl(url: HttpUrl, hubBaseUrls: List<String>): Boolean =
      hubBaseUrls.any { base ->
        val hub = base.trim().takeIf { it.isNotBlank() }?.toHttpUrlOrNull() ?: return@any false
        hub.scheme == url.scheme && hub.host.equals(url.host, ignoreCase = true) && hub.port == url.port
      }

    fun parsePeerId(id: String): Pair<String, String>? {
      if (!id.startsWith("peer:")) return null
      val rest = id.removePrefix("peer:")
      val idx = rest.indexOf(':')
      if (idx <= 0 || idx >= rest.length - 1) return null
      return rest.substring(0, idx) to rest.substring(idx + 1)
    }

    private fun urlEnc(s: String): String = URLEncoder.encode(s, "UTF-8").replace("+", "%20")
  }
}
