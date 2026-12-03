package dev.mediahub.android

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color as AndroidColor
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.lifecycleScope
import java.io.ByteArrayInputStream
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONObject

class MainActivity : ComponentActivity() {
  private lateinit var app: MediaHubApp
  private var webViewRef: WebView? = null
  private var fullScreenContainer: FrameLayout? = null
  private var customView: View? = null
  private var customViewCallback: WebChromeClient.CustomViewCallback? = null

  private val showSettingsSheet = mutableStateOf(false)
  private val isProbing = mutableStateOf(true)
  private val webLoadError = mutableStateOf<String?>(null)
  private val initialProbeDone = mutableStateOf(false)
  private val hasLoadedWebOnce = mutableStateOf(false)
  private var pollJob: Job? = null

  private val playerLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
    webViewRef?.post {
      webViewRef?.evaluateJavascript("window.__mediahubProgressUpdated && window.__mediahubProgressUpdated();", null)
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    app = application as MediaHubApp

    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(AndroidColor.TRANSPARENT),
      navigationBarStyle = SystemBarStyle.dark(AndroidColor.TRANSPARENT),
    )

    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          if (customView != null) {
            hideCustomView()
            return
          }
          if (showSettingsSheet.value) {
            showSettingsSheet.value = false
            return
          }
          val wv = webViewRef
          if (wv != null) {
            wv.evaluateJavascript("Boolean(window.__mediahubAndroidBack && window.__mediahubAndroidBack())") { res ->
              if (res?.trim() != "true") {
                if (wv.canGoBack()) {
                  wv.goBack()
                } else {
                  isEnabled = false
                  onBackPressedDispatcher.onBackPressed()
                  isEnabled = true
                }
              }
            }
          } else {
            isEnabled = false
            onBackPressedDispatcher.onBackPressed()
          }
        }
      },
    )

    // Kick off initial probe immediately
    triggerProbe(reloadAfter = true)

    setContent {
      MaterialTheme(
        colorScheme = darkColorScheme(
          primary = Color(0xFF6366F1),
          background = Color(0xFF080A0F),
          surface = Color(0xFF101420),
        ),
      ) {
        MediaHubRootScreen()
      }
    }
  }

  override fun onResume() {
    super.onResume()
    webViewRef?.onResume()
    webViewRef?.resumeTimers()
    startHealthPoller()
  }

  override fun onPause() {
    pollJob?.cancel()
    pollJob = null
    // Stop the SPA's polls and timers (downloads poll, hero rotation) while the app is not in front,
    // so they do not keep the radio busy over the mesh. pauseTimers() is process-wide; this is the only WebView.
    webViewRef?.onPause()
    webViewRef?.pauseTimers()
    super.onPause()
  }

  private fun startHealthPoller() {
    pollJob?.cancel()
    pollJob = lifecycleScope.launch {
      while (isActive) {
        delay(20_000L)
        if (app.meshManager.currentConfig().isConfigured) {
          val prevRole = app.meshManager.state.value.activeRole
          val snap = app.meshManager.probeAll()
          pushMeshStateToWeb(snap)
          if (prevRole == "offline" && snap.activeRole != "offline") {
            webLoadError.value = null
            reloadHubInWebView()
          }
        }
      }
    }
  }

  private fun triggerProbe(reloadAfter: Boolean = false) {
    lifecycleScope.launch {
      isProbing.value = true
      val snap = app.meshManager.probeAll()
      isProbing.value = false
      initialProbeDone.value = true
      pushMeshStateToWeb(snap)
      if (reloadAfter && snap.activeRole != "offline") {
        webLoadError.value = null
        reloadHubInWebView()
      }
    }
  }

  /**
   * Gives the WebView the per-launch secret that the loopback proxy requires on every request.
   * The cookie lives in this app's private WebView cookie store, so other apps and browsers cannot present it.
   */
  private fun installProxySessionCookie() {
    val cookies = CookieManager.getInstance()
    cookies.setAcceptCookie(true)
    cookies.setCookie(app.localProxy.baseUrl, app.localProxy.sessionCookie())
  }

  private fun isLoopbackHost(host: String): Boolean =
    host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]"

  private fun reloadHubInWebView() {
    webViewRef?.post {
      val url = "${app.localProxy.baseUrl}/"
      installProxySessionCookie()
      if (webViewRef?.url.isNullOrBlank() || webLoadError.value != null) {
        webViewRef?.loadUrl(url)
      } else {
        webViewRef?.reload()
      }
    }
  }

  private fun pushMeshStateToWeb(snap: MeshSnapshot) {
    val json = snap.toWebJson()
    webViewRef?.post {
      webViewRef?.evaluateJavascript(
        "window.__mediahubMeshUpdated && window.__mediahubMeshUpdated($json);",
        null,
      )
    }
  }

  private fun hideCustomView() {
    customView?.let { v ->
      fullScreenContainer?.removeView(v)
      fullScreenContainer?.visibility = View.GONE
    }
    customView = null
    customViewCallback?.onCustomViewHidden()
    customViewCallback = null
  }

  @OptIn(ExperimentalMaterial3Api::class)
  @Composable
  private fun MediaHubRootScreen() {
    val snap by app.meshManager.state.collectAsState()
    val probing by isProbing
    val probeDone by initialProbeDone
    val loadedOnce by hasLoadedWebOnce
    val loadErr by webLoadError
    val sheetOpen by showSettingsSheet

    LaunchedEffect(snap) {
      pushMeshStateToWeb(snap)
      if (snap.activeRole != "offline") {
        hasLoadedWebOnce.value = true
      }
    }

    if (!snap.config.isConfigured) {
      MeshSettingsPanel(
        snapshot = snap,
        probing = probing,
        isModal = false,
        onDismiss = {},
        onProbeOnly = { triggerProbe(reloadAfter = true) },
        onSaveAndProbe = { newCfg ->
          app.meshManager.updateConfig(newCfg)
          triggerProbe(reloadAfter = true)
        },
      )
      return
    }

    Box(
      modifier = Modifier
        .fillMaxSize()
        .background(Color(0xFF080A0F))
        .statusBarsPadding()
        .navigationBarsPadding(),
    ) {
      if (probeDone && (snap.activeRole != "offline" || loadedOnce) && loadErr == null) {
        MediaHubWebView(proxyUrl = "${app.localProxy.baseUrl}/")
      } else if (!probeDone) {
        ConnectingSplash(snap = snap)
      } else {
        OfflineRecoveryOverlay(
          snap = snap,
          errorText = loadErr,
          probing = probing,
          onRetry = {
            webLoadError.value = null
            triggerProbe(reloadAfter = true)
          },
          onOpenSettings = { showSettingsSheet.value = true },
        )
      }

      if (sheetOpen) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        ModalBottomSheet(
          onDismissRequest = { showSettingsSheet.value = false },
          sheetState = sheetState,
          containerColor = Color(0xFF080A0F),
        ) {
          MeshSettingsPanel(
            snapshot = snap,
            probing = probing,
            isModal = true,
            onDismiss = { showSettingsSheet.value = false },
            onProbeOnly = { triggerProbe(reloadAfter = false) },
            onSaveAndProbe = { newCfg ->
              app.meshManager.updateConfig(newCfg)
              showSettingsSheet.value = false
              webLoadError.value = null
              triggerProbe(reloadAfter = true)
            },
          )
        }
      }
    }
  }

  @SuppressLint("SetJavaScriptEnabled")
  @Composable
  private fun MediaHubWebView(proxyUrl: String) {
    val bridge = remember { AndroidWebBridge() }

    AndroidView(
      modifier = Modifier.fillMaxSize(),
      factory = { ctx ->
        val root = FrameLayout(ctx).apply {
          setBackgroundColor(0xFF080A0F.toInt())
        }
        val wv = WebView(ctx).apply {
          layoutParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
          )
          setBackgroundColor(0xFF080A0F.toInt())
          settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
            useWideViewPort = true
            loadWithOverviewMode = true
          }
          addJavascriptInterface(bridge, "MediaHubAndroid")
          webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
              val uri = request?.url ?: return false
              val host = uri.host?.lowercase().orEmpty()
              val scheme = uri.scheme?.lowercase().orEmpty()
              if (isLoopbackHost(host)) {
                // Stay in the WebView only for the proxy itself; never navigate to another local server.
                return uri.port != app.localProxy.port
              }
              if (scheme == "http" || scheme == "https") {
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
                return true
              }
              return true
            }

            override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
              // Cookies are not port-scoped: block requests to any other loopback server so the proxy
              // session cookie can never be sent to another app listening on this phone.
              val uri = request?.url ?: return null
              val host = uri.host?.lowercase().orEmpty()
              if (isLoopbackHost(host) && uri.port != app.localProxy.port) {
                return WebResourceResponse(
                  "text/plain",
                  "utf-8",
                  403,
                  "Forbidden",
                  emptyMap(),
                  ByteArrayInputStream(ByteArray(0)),
                )
              }
              return null
            }

            override fun onPageFinished(view: WebView?, url: String?) {
              super.onPageFinished(view, url)
              pushMeshStateToWeb(app.meshManager.state.value)
            }

            override fun onReceivedError(
              view: WebView?,
              request: WebResourceRequest?,
              error: WebResourceError?,
            ) {
              super.onReceivedError(view, request, error)
              if (request?.isForMainFrame == true) {
                webLoadError.value = error?.description?.toString() ?: "Unable to connect to MediaHub"
              }
            }
          }
          webChromeClient = object : WebChromeClient() {
            override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
              if (customView != null) {
                callback?.onCustomViewHidden()
                return
              }
              customView = view
              customViewCallback = callback
              fullScreenContainer?.apply {
                removeAllViews()
                if (view != null) addView(view)
                visibility = View.VISIBLE
              }
            }

            override fun onHideCustomView() {
              hideCustomView()
            }
          }
          installProxySessionCookie()
          loadUrl(proxyUrl)
        }
        val fs = FrameLayout(ctx).apply {
          layoutParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
          )
          setBackgroundColor(0xFF000000.toInt())
          visibility = View.GONE
        }
        root.addView(wv)
        root.addView(fs)
        webViewRef = wv
        fullScreenContainer = fs
        root
      },
    )
  }

  @Composable
  private fun ConnectingSplash(snap: MeshSnapshot) {
    Column(
      modifier = Modifier.fillMaxSize().padding(32.dp),
      verticalArrangement = Arrangement.Center,
      horizontalAlignment = Alignment.CenterHorizontally,
    ) {
      CircularProgressIndicator(color = Color(0xFF6366F1), strokeWidth = 3.dp)
      Spacer(modifier = Modifier.height(18.dp))
      Text("Connecting to MediaHub Mesh", color = Color.White, fontSize = 17.sp, fontWeight = FontWeight.Bold)
      Spacer(modifier = Modifier.height(6.dp))
      Text(
        "Checking ${snap.primary.label} (Primary) → ${snap.failover.label} (Failover)...",
        color = Color(0xFF94A3B8),
        fontSize = 12.sp,
        textAlign = TextAlign.Center,
      )
    }
  }

  @Composable
  private fun OfflineRecoveryOverlay(
    snap: MeshSnapshot,
    errorText: String?,
    probing: Boolean,
    onRetry: () -> Unit,
    onOpenSettings: () -> Unit,
  ) {
    Column(
      modifier = Modifier.fillMaxSize().padding(28.dp),
      verticalArrangement = Arrangement.Center,
      horizontalAlignment = Alignment.CenterHorizontally,
    ) {
      Icon(painterResource(R.drawable.ic_cloud_off), contentDescription = null, tint = Color(0xFFFB7185), modifier = Modifier.size(48.dp))
      Spacer(modifier = Modifier.height(14.dp))
      Text("MediaHub Hubs Offline", color = Color.White, fontSize = 19.sp, fontWeight = FontWeight.Bold)
      Spacer(modifier = Modifier.height(6.dp))
      Text(
        text = errorText
          ?: "Neither ${snap.primary.label} nor ${snap.failover.label} responded over Tailscale. Ensure Tailscale is connected on your Pixel.",
        color = Color(0xFF94A3B8),
        fontSize = 13.sp,
        textAlign = TextAlign.Center,
      )
      Spacer(modifier = Modifier.height(20.dp))
      Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Button(
          onClick = onRetry,
          enabled = !probing,
          colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF6366F1)),
          shape = RoundedCornerShape(14.dp),
        ) {
          Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(16.dp))
          Spacer(modifier = Modifier.size(6.dp))
          Text(if (probing) "Probing..." else "Retry Mesh")
        }
        OutlinedButton(onClick = onOpenSettings, shape = RoundedCornerShape(14.dp)) {
          Icon(Icons.Rounded.Settings, contentDescription = null, modifier = Modifier.size(16.dp), tint = Color.White)
          Spacer(modifier = Modifier.size(6.dp))
          Text("Mesh Settings", color = Color.White)
        }
      }
    }
  }

  inner class AndroidWebBridge {
    @JavascriptInterface
    fun getMeshState(): String = app.meshManager.state.value.toWebJson()

    @JavascriptInterface
    fun postMessage(msgJson: String) {
      val obj = runCatching { JSONObject(msgJson) }.getOrNull() ?: return
      val action = obj.optString("action")
      runOnUiThread {
        when (action) {
          "playInIINA" -> handlePlayNative(obj)
          "openMeshSettings" -> {
            showSettingsSheet.value = true
            triggerProbe(reloadAfter = false)
          }
          "refreshMesh" -> triggerProbe(reloadAfter = false)
          "openWindow" -> {
            val u = obj.optString("url")
            if (u.startsWith("https://") || u.startsWith("http://")) {
              runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(u))) }
            }
          }
        }
      }
    }

    private fun handlePlayNative(obj: JSONObject) {
      val itemId = obj.optString("itemId")
      val filePath = obj.optString("filePath")
      val title = obj.optString("title", "MediaHub")
      val resumeSec = obj.optLong("resumeSec", 0L)
      val resumePart = obj.optInt("resumePart", 0)
      val sourceLabelHint = obj.optString("sourceLabel")

      val filesArr = obj.optJSONArray("files")
      val rawFiles = mutableListOf<String>()
      if (filesArr != null) {
        for (i in 0 until filesArr.length()) {
          val s = filesArr.optString(i)
          if (s.isNotBlank()) rawFiles += s
        }
      }
      val subsArr = obj.optJSONArray("subtitles")
      val rawSubs = mutableListOf<String>()
      if (subsArr != null) {
        for (i in 0 until subsArr.length()) {
          val s = subsArr.optString(i)
          if (s.isNotBlank()) rawSubs += s
        }
      }

      val plan = app.meshManager.resolvePlayerPlan(
        itemId = itemId,
        rawFilePath = filePath,
        rawFiles = rawFiles,
        rawSubtitles = rawSubs,
        sourceLabelHint = sourceLabelHint,
      )

      if (plan.urls.isEmpty()) {
        webViewRef?.evaluateJavascript(
          "window.__mediahubToast && window.__mediahubToast('Unable to resolve stream URL on Mesh.');",
          null,
        )
        return
      }

      val intent = NativePlayerActivity.createIntent(
        context = this@MainActivity,
        itemId = itemId,
        title = title,
        sourceLabel = plan.sourceLabel,
        progressHubUrl = plan.progressHubUrl,
        resumeSec = resumeSec,
        urls = plan.urls,
        subtitles = plan.subtitleUrls,
        resumePart = resumePart,
      )
      playerLauncher.launch(intent)
    }
  }
}
