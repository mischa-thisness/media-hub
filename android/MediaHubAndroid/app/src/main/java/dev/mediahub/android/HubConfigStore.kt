package dev.mediahub.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

enum class RoutingMode(val wireValue: String, val displayLabel: String) {
  AUTO_PRIMARY_FIRST("auto", "Auto (Primary → Failover)"),
  PIN_PRIMARY("primary", "Pin Primary"),
  PIN_FAILOVER("failover", "Pin Failover");

  companion object {
    fun fromWire(value: String?): RoutingMode =
      entries.firstOrNull { it.wireValue.equals(value, ignoreCase = true) } ?: AUTO_PRIMARY_FIRST
  }
}

data class HubMeshConfig(
  val primaryNodeName: String = "primary-hub",
  val primaryLabel: String = "Primary Hub",
  val primaryUrl: String = "",
  val failoverNodeName: String = "failover-hub",
  val failoverLabel: String = "Failover Hub",
  val failoverUrl: String = "",
  val peerToken: String = "",
  val routingMode: RoutingMode = RoutingMode.AUTO_PRIMARY_FIRST,
  val directPeerStreaming: Boolean = true,
) {
  val isConfigured: Boolean
    get() = peerToken.isNotBlank() && (primaryUrl.isNotBlank() || failoverUrl.isNotBlank())
}

class HubConfigStore(private val context: Context) {
  private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  fun load(): HubMeshConfig {
    ingestBootstrapIfPresent()
    val rawToken = decryptToken(prefs.getString(KEY_PEER_TOKEN_ENC, null))
    return HubMeshConfig(
      primaryNodeName = prefs.getString(KEY_PRIMARY_NODE, "primary-hub") ?: "primary-hub",
      primaryLabel = prefs.getString(KEY_PRIMARY_LABEL, "Primary Hub") ?: "Primary Hub",
      primaryUrl = normalizeUrl(prefs.getString(KEY_PRIMARY_URL, "") ?: ""),
      failoverNodeName = prefs.getString(KEY_FAILOVER_NODE, "failover-hub") ?: "failover-hub",
      failoverLabel = prefs.getString(KEY_FAILOVER_LABEL, "Failover Hub") ?: "Failover Hub",
      failoverUrl = normalizeUrl(prefs.getString(KEY_FAILOVER_URL, "") ?: ""),
      peerToken = rawToken,
      routingMode = RoutingMode.fromWire(prefs.getString(KEY_ROUTING_MODE, RoutingMode.AUTO_PRIMARY_FIRST.wireValue)),
      directPeerStreaming = prefs.getBoolean(KEY_DIRECT_STREAM, true),
    )
  }

  fun save(config: HubMeshConfig) {
    val encryptedToken = if (config.peerToken.isNotBlank()) encryptToken(config.peerToken.trim()) else ""
    prefs.edit()
      .putString(KEY_PRIMARY_NODE, config.primaryNodeName.trim().ifBlank { "primary-hub" })
      .putString(KEY_PRIMARY_LABEL, config.primaryLabel.trim().ifBlank { "Primary Hub" })
      .putString(KEY_PRIMARY_URL, normalizeUrl(config.primaryUrl))
      .putString(KEY_FAILOVER_NODE, config.failoverNodeName.trim().ifBlank { "failover-hub" })
      .putString(KEY_FAILOVER_LABEL, config.failoverLabel.trim().ifBlank { "Failover Hub" })
      .putString(KEY_FAILOVER_URL, normalizeUrl(config.failoverUrl))
      .putString(KEY_PEER_TOKEN_ENC, encryptedToken)
      .putString(KEY_ROUTING_MODE, config.routingMode.wireValue)
      .putBoolean(KEY_DIRECT_STREAM, config.directPeerStreaming)
      .apply()
  }

  /**
   * Optional one-time runtime provisioning via app-private provision.json (never committed to git).
   * Ingests into Android Keystore-encrypted preferences and immediately removes the plaintext file.
   */
  private fun ingestBootstrapIfPresent() {
    val candidates = listOfNotNull(
      context.getExternalFilesDir(null)?.let { File(it, "provision.json") },
      File(context.filesDir, "provision.json"),
    )
    for (file in candidates) {
      if (!file.exists() || !file.isFile) continue
      runCatching {
        val obj = JSONObject(file.readText(Charsets.UTF_8))
        val cfg = HubMeshConfig(
          primaryNodeName = obj.optString("primaryNodeName", "primary-hub"),
          primaryLabel = obj.optString("primaryLabel", "Primary Hub"),
          primaryUrl = normalizeUrl(obj.optString("primaryUrl", "")),
          failoverNodeName = obj.optString("failoverNodeName", "failover-hub"),
          failoverLabel = obj.optString("failoverLabel", "Failover Hub"),
          failoverUrl = normalizeUrl(obj.optString("failoverUrl", "")),
          peerToken = obj.optString("peerToken", "").trim(),
          routingMode = RoutingMode.fromWire(obj.optString("routingMode", "auto")),
          directPeerStreaming = obj.optBoolean("directPeerStreaming", true),
        )
        if (cfg.isConfigured) {
          save(cfg)
        }
      }
      runCatching { file.delete() }
    }
  }

  private fun getOrCreateKey(): SecretKey {
    val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
    val existing = ks.getKey(KEY_ALIAS, null) as? SecretKey
    if (existing != null) return existing
    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
    val spec = KeyGenParameterSpec.Builder(
      KEY_ALIAS,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .build()
    gen.init(spec)
    return gen.generateKey()
  }

  private fun encryptToken(plain: String): String {
    return runCatching {
      val cipher = Cipher.getInstance(AES_GCM)
      cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
      val iv = cipher.iv
      val ct = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
      "gcm:" + Base64.encodeToString(iv, Base64.NO_WRAP) + ":" + Base64.encodeToString(ct, Base64.NO_WRAP)
    }.getOrDefault("")
  }

  private fun decryptToken(stored: String?): String {
    if (stored.isNullOrBlank()) return ""
    if (!stored.startsWith("gcm:")) return ""
    return runCatching {
      val parts = stored.split(":")
      if (parts.size != 3) return ""
      val iv = Base64.decode(parts[1], Base64.NO_WRAP)
      val ct = Base64.decode(parts[2], Base64.NO_WRAP)
      val cipher = Cipher.getInstance(AES_GCM)
      cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
      String(cipher.doFinal(ct), Charsets.UTF_8)
    }.getOrDefault("")
  }

  companion object {
    private const val PREFS_NAME = "mediahub_mesh_prefs"
    private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
    private const val KEY_ALIAS = "mediahub_peer_token_key_v1"
    private const val AES_GCM = "AES/GCM/NoPadding"

    private const val KEY_PRIMARY_NODE = "primary_node"
    private const val KEY_PRIMARY_LABEL = "primary_label"
    private const val KEY_PRIMARY_URL = "primary_url"
    private const val KEY_FAILOVER_NODE = "failover_node"
    private const val KEY_FAILOVER_LABEL = "failover_label"
    private const val KEY_FAILOVER_URL = "failover_url"
    private const val KEY_PEER_TOKEN_ENC = "peer_token_enc"
    private const val KEY_ROUTING_MODE = "routing_mode"
    private const val KEY_DIRECT_STREAM = "direct_stream"

    fun normalizeUrl(raw: String): String {
      val trimmed = raw.trim().trimEnd('/')
      if (trimmed.isBlank()) return ""
      return if (trimmed.startsWith("http://", true) || trimmed.startsWith("https://", true)) {
        trimmed
      } else {
        "https://$trimmed"
      }
    }
  }
}
