package dev.mediahub.android

import android.app.PictureInPictureParams
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.net.Uri
import android.os.Bundle
import android.util.Rational
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.annotation.OptIn
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.lifecycleScope
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import androidx.media3.ui.PlayerView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

@OptIn(UnstableApi::class)
class NativePlayerActivity : ComponentActivity() {
  private var player: ExoPlayer? = null
  private var mediaSession: MediaSession? = null
  private var playerView: PlayerView? = null
  private var topBar: LinearLayout? = null
  private var errorBanner: TextView? = null
  private var progressSyncJob: Job? = null

  private var itemId: String = ""
  private var titleText: String = "MediaHub"
  private var sourceLabel: String = ""
  private var progressHubUrl: String = ""
  private var resumeSec: Long = 0L
  private var resumePart: Int = 0
  private var partCount: Int = 1
  private var lastSyncedSec: Long = -1L

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    WindowCompat.setDecorFitsSystemWindows(window, false)
    enterImmersiveMode()

    itemId = intent.getStringExtra(EXTRA_ITEM_ID).orEmpty()
    titleText = intent.getStringExtra(EXTRA_TITLE).orEmpty().ifBlank { "MediaHub" }
    sourceLabel = intent.getStringExtra(EXTRA_SOURCE_LABEL).orEmpty()
    progressHubUrl = intent.getStringExtra(EXTRA_PROGRESS_HUB_URL).orEmpty()
    resumeSec = intent.getLongExtra(EXTRA_RESUME_SEC, 0L).coerceAtLeast(0L)
    val urls = intent.getStringArrayListExtra(EXTRA_URLS).orEmpty()
    partCount = urls.size.coerceAtLeast(1)
    // COR-12: playlist entry to start at when resuming a multi-file audiobook (resumeSec is then the offset in it).
    resumePart = intent.getIntExtra(EXTRA_RESUME_PART, 0).let { if (it in 0 until partCount) it else 0 }
    val subtitleUrls = intent.getStringArrayListExtra(EXTRA_SUBTITLES).orEmpty()
    val isAudioOnly = urls.firstOrNull()?.let { isLikelyAudio(it) } == true

    if (!isAudioOnly) {
      requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
    }

    buildLayout()
    initPlayer(urls, subtitleUrls)
  }

  private fun buildLayout() {
    val root = FrameLayout(this).apply {
      setBackgroundColor(0xFF000000.toInt())
    }

    val pv = PlayerView(this).apply {
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT,
      )
      useController = true
      setShowNextButton(true)
      setShowPreviousButton(true)
      setShowFastForwardButton(true)
      setShowRewindButton(true)
      setShowSubtitleButton(true)
      controllerShowTimeoutMs = 3500
      setControllerVisibilityListener(
        PlayerView.ControllerVisibilityListener { visibility ->
          topBar?.visibility = if (isInPictureInPictureMode) View.GONE else visibility
        },
      )
    }
    playerView = pv
    root.addView(pv)

    val dp = resources.displayMetrics.density
    val bar = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      setBackgroundColor(0xB8080A0F.toInt())
      val hPad = (16 * dp).toInt()
      val vPad = (12 * dp).toInt()
      setPadding(hPad, (28 * dp).toInt(), hPad, vPad)
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
      )
      gravity = android.view.Gravity.CENTER_VERTICAL
    }

    val backBtn = ImageButton(this).apply {
      setImageResource(android.R.drawable.ic_media_previous)
      setColorFilter(0xFFFFFFFF.toInt())
      background = null
      contentDescription = "Back"
      val sz = (40 * dp).toInt()
      layoutParams = LinearLayout.LayoutParams(sz, sz)
      setOnClickListener { finish() }
    }
    bar.addView(backBtn)

    val titleCol = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
        marginStart = (8 * dp).toInt()
        marginEnd = (8 * dp).toInt()
      }
    }
    val titleTv = TextView(this).apply {
      text = titleText
      setTextColor(0xFFFFFFFF.toInt())
      textSize = 15f
      maxLines = 1
      ellipsize = android.text.TextUtils.TruncateAt.END
    }
    titleCol.addView(titleTv)
    if (sourceLabel.isNotBlank()) {
      val subTv = TextView(this).apply {
        text = "Streaming from $sourceLabel · Pixel Hardware + FFmpeg"
        setTextColor(0xFF67E8F9.toInt())
        textSize = 11f
        maxLines = 1
      }
      titleCol.addView(subTv)
    }
    bar.addView(titleCol)

    val pipBtn = TextView(this).apply {
      text = "PiP"
      setTextColor(0xFFFFFFFF.toInt())
      textSize = 12f
      setBackgroundColor(0x33FFFFFF)
      val ph = (12 * dp).toInt()
      val pvPad = (6 * dp).toInt()
      setPadding(ph, pvPad, ph, pvPad)
      setOnClickListener { enterPipIfSupported() }
    }
    bar.addView(pipBtn)

    topBar = bar
    root.addView(bar)

    val errView = TextView(this).apply {
      visibility = View.GONE
      setTextColor(0xFFFCA5A5.toInt())
      setBackgroundColor(0xDD181018.toInt())
      textSize = 13f
      val p = (16 * dp).toInt()
      setPadding(p, p, p, p)
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.WRAP_CONTENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        android.view.Gravity.CENTER,
      )
    }
    errorBanner = errView
    root.addView(errView)

    setContentView(root)
  }

  private fun initPlayer(urls: List<String>, subtitleUrls: List<String>) {
    if (urls.isEmpty()) {
      showError("No playable stream URL available.")
      return
    }

    val app = application as MediaHubApp

    // The player client attaches the device token only to requests for a configured hub (see
    // HubMeshManager.playerClient), so a non-hub media or subtitle URL never receives it.
    val okHttpFactory = OkHttpDataSource.Factory(app.meshManager.playerClient)

    // EXTENSION_RENDERER_MODE_ON uses Pixel hardware video decoders (HEVC/AV1/H.264/VP9)
    // and falls back seamlessly to Jellyfin's bundled FFmpeg decoder for AC3/EAC3/DTS/TrueHD/FLAC!
    val renderersFactory = DefaultRenderersFactory(this)
      .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON)
      .setEnableDecoderFallback(true)

    val audioAttrs = AudioAttributes.Builder()
      .setUsage(C.USAGE_MEDIA)
      .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
      .build()

    val exo = ExoPlayer.Builder(this, renderersFactory)
      .setMediaSourceFactory(DefaultMediaSourceFactory(okHttpFactory))
      .setAudioAttributes(audioAttrs, true)
      .setHandleAudioBecomingNoisy(true)
      .setSeekBackIncrementMs(10_000L)
      .setSeekForwardIncrementMs(10_000L)
      .build()

    val subConfigs = subtitleUrls.mapIndexed { idx, subUrl ->
      MediaItem.SubtitleConfiguration.Builder(Uri.parse(subUrl))
        .setMimeType(guessSubtitleMime(subUrl))
        .setLanguage("en")
        .setLabel("External Sub ${idx + 1}")
        .setSelectionFlags(if (idx == 0) C.SELECTION_FLAG_DEFAULT else 0)
        .build()
    }

    val mediaItems = urls.mapIndexed { idx, streamUrl ->
      val meta = MediaMetadata.Builder()
        .setTitle(if (urls.size > 1) "$titleText (${idx + 1}/${urls.size})" else titleText)
        .setArtist(sourceLabel.ifBlank { "MediaHub" })
        .build()
      val builder = MediaItem.Builder()
        .setUri(Uri.parse(streamUrl))
        .setMediaMetadata(meta)
      if (idx == 0 && subConfigs.isNotEmpty()) {
        builder.setSubtitleConfigurations(subConfigs)
      }
      builder.build()
    }

    exo.setMediaItems(mediaItems)
    if (resumeSec > 5L || resumePart > 0) {
      exo.seekTo(resumePart, if (resumeSec > 5L) resumeSec * 1000L else 0L)
    }

    exo.addListener(
      object : Player.Listener {
        override fun onPlayerError(error: PlaybackException) {
          showError("Playback error: ${error.errorCodeName}\n${error.localizedMessage ?: ""}")
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
          if (!isPlaying) {
            // Buffering also stops playback; only a user pause (playWhenReady off) is reported as one.
            pushProgressNow(event = if (player?.playWhenReady == false) "pause" else null)
          }
        }

        override fun onPlaybackStateChanged(playbackState: Int) {
          if (playbackState == Player.STATE_ENDED) {
            pushProgressNow(forceCompleted = true, event = "stop")
          }
        }
      },
    )

    exo.prepare()
    exo.playWhenReady = true
    player = exo
    playerView?.player = exo

    mediaSession = MediaSession.Builder(this, exo)
      .setId("mediahub_pixel_${System.currentTimeMillis()}")
      .build()

    startProgressSyncLoop()
  }

  private fun startProgressSyncLoop() {
    if (itemId.isBlank() || progressHubUrl.isBlank()) return
    progressSyncJob?.cancel()
    progressSyncJob = lifecycleScope.launch {
      while (isActive) {
        // Each post is fanned out to the Peer Mesh by the hub; pauses, stops and the end post at once.
        delay(PROGRESS_SYNC_INTERVAL_MS)
        val p = player ?: continue
        if (p.isPlaying) {
          pushProgressNow()
        }
      }
    }
  }

  private fun pushProgressNow(forceCompleted: Boolean = false, event: String? = null) {
    if (itemId.isBlank() || progressHubUrl.isBlank()) return
    val p = player ?: return
    val posSec = (p.currentPosition / 1000L).coerceAtLeast(0L)
    val durSec = if (p.duration > 0 && p.duration != C.TIME_UNSET) p.duration / 1000L else 0L
    // Several URLs are the parts of one audiobook: report which part, and let only the last part complete it.
    val partIndex = if (partCount > 1) p.currentMediaItemIndex.coerceIn(0, partCount - 1) else -1
    val markCompleted = forceCompleted && (partIndex < 0 || partIndex == partCount - 1)
    if (!forceCompleted && posSec < 2L) return
    if (!forceCompleted && posSec == lastSyncedSec) return
    lastSyncedSec = posSec

    val app = application as MediaHubApp
    val token = app.meshManager.currentConfig().peerToken.trim()
    val payload = JSONObject().apply {
      put("itemId", itemId)
      put("positionSec", if (forceCompleted && durSec > 0) durSec else posSec)
      put("durationSec", durSec)
      if (markCompleted) put("completed", true)
      if (partIndex >= 0) put("partIndex", partIndex)
      if (event != null) put("event", event)
      put("source", "pixel-exo")
    }.toString()

    app.meshManager.scope.launch(Dispatchers.IO) {
      val targets = buildList {
        add(progressHubUrl)
        val snap = app.meshManager.state.value
        if (snap.failover.online && snap.failover.url.isNotBlank() && snap.failover.url != progressHubUrl) {
          add(snap.failover.url)
        }
      }
      for (hubUrl in targets) {
        try {
          val req = Request.Builder()
            .url("$hubUrl/api/hub/library/progress")
            .header("Authorization", "Bearer $token")
            .post(payload.toRequestBody(JSON_MEDIA_TYPE))
            .build()
          app.meshManager.probeClient.newCall(req).execute().use { resp ->
            if (resp.isSuccessful) return@launch
          }
        } catch (_: Exception) {
          // try failover hub
        }
      }
    }
  }

  private fun showError(msg: String) {
    errorBanner?.apply {
      text = msg
      visibility = View.VISIBLE
    }
  }

  private fun enterPipIfSupported() {
    val p = player ?: return
    val w = p.videoSize.width.takeIf { it > 0 } ?: 16
    val h = p.videoSize.height.takeIf { it > 0 } ?: 9
    val ratio = Rational(w, h).let { r ->
      val f = r.toFloat()
      when {
        f > 2.35f -> Rational(235, 100)
        f < 0.45f -> Rational(45, 100)
        else -> r
      }
    }
    runCatching {
      enterPictureInPictureMode(
        PictureInPictureParams.Builder()
          .setAspectRatio(ratio)
          .build(),
      )
    }
  }

  override fun onUserLeaveHint() {
    super.onUserLeaveHint()
    if (player?.isPlaying == true && (player?.videoSize?.width ?: 0) > 0) {
      enterPipIfSupported()
    }
  }

  override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
    super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
    playerView?.useController = !isInPictureInPictureMode
    topBar?.visibility = if (isInPictureInPictureMode) View.GONE else View.VISIBLE
  }

  override fun onPause() {
    super.onPause()
    pushProgressNow(event = if (isInPictureInPictureMode) null else "pause")
    if (!isInPictureInPictureMode) {
      player?.pause()
    }
  }

  override fun onDestroy() {
    pushProgressNow(event = "stop")
    progressSyncJob?.cancel()
    mediaSession?.release()
    mediaSession = null
    player?.release()
    player = null
    setResult(RESULT_OK)
    super.onDestroy()
  }

  private fun enterImmersiveMode() {
    val ctrl = WindowInsetsControllerCompat(window, window.decorView)
    ctrl.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    ctrl.hide(WindowInsetsCompat.Type.systemBars())
  }

  private fun guessSubtitleMime(url: String): String {
    val low = url.lowercase()
    return when {
      low.endsWith(".vtt") -> MimeTypes.TEXT_VTT
      low.endsWith(".ass") || low.endsWith(".ssa") -> MimeTypes.TEXT_SSA
      else -> MimeTypes.APPLICATION_SUBRIP
    }
  }

  private fun isLikelyAudio(url: String): Boolean {
    val low = url.lowercase()
    return low.endsWith(".mp3") || low.endsWith(".flac") || low.endsWith(".m4a") || low.endsWith(".m4b") || low.endsWith(".opus")
  }

  companion object {
    private const val PROGRESS_SYNC_INTERVAL_MS = 15_000L
    private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
    const val EXTRA_ITEM_ID = "item_id"
    const val EXTRA_TITLE = "title"
    const val EXTRA_SOURCE_LABEL = "source_label"
    const val EXTRA_PROGRESS_HUB_URL = "progress_hub_url"
    const val EXTRA_RESUME_SEC = "resume_sec"
    const val EXTRA_RESUME_PART = "resume_part"
    const val EXTRA_URLS = "urls"
    const val EXTRA_SUBTITLES = "subtitles"

    fun createIntent(
      context: Context,
      itemId: String,
      title: String,
      sourceLabel: String,
      progressHubUrl: String,
      resumeSec: Long,
      urls: List<String>,
      subtitles: List<String>,
      resumePart: Int = 0,
    ): Intent = Intent(context, NativePlayerActivity::class.java).apply {
      putExtra(EXTRA_ITEM_ID, itemId)
      putExtra(EXTRA_TITLE, title)
      putExtra(EXTRA_SOURCE_LABEL, sourceLabel)
      putExtra(EXTRA_PROGRESS_HUB_URL, progressHubUrl)
      putExtra(EXTRA_RESUME_SEC, resumeSec)
      putExtra(EXTRA_RESUME_PART, resumePart)
      putStringArrayListExtra(EXTRA_URLS, ArrayList(urls))
      putStringArrayListExtra(EXTRA_SUBTITLES, ArrayList(subtitles))
    }
  }
}
