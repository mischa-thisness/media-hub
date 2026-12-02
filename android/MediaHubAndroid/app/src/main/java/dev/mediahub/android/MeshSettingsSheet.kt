package dev.mediahub.android

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.LaptopMac
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private val ObsidianBg = Color(0xFF080A0F)
private val CardBg = Color(0xFF101420)
private val BorderCol = Color(0x1FFFFFFF)
private val AccentIndigo = Color(0xFF6366F1)
private val EmeraldOk = Color(0xFF34D399)
private val AmberWarn = Color(0xFFFBBF24)
private val RoseOff = Color(0xFFFB7185)
private val CyanStream = Color(0xFF22D3EE)

@Composable
fun MeshSettingsPanel(
  snapshot: MeshSnapshot,
  probing: Boolean,
  isModal: Boolean,
  onDismiss: () -> Unit,
  onSaveAndProbe: (HubMeshConfig) -> Unit,
  onProbeOnly: () -> Unit,
) {
  val cfg = snapshot.config
  var primaryLabel by remember(cfg.primaryLabel) { mutableStateOf(cfg.primaryLabel) }
  var primaryUrl by remember(cfg.primaryUrl) { mutableStateOf(cfg.primaryUrl) }
  var primaryNode by remember(cfg.primaryNodeName) { mutableStateOf(cfg.primaryNodeName) }
  var failoverLabel by remember(cfg.failoverLabel) { mutableStateOf(cfg.failoverLabel) }
  var failoverUrl by remember(cfg.failoverUrl) { mutableStateOf(cfg.failoverUrl) }
  var failoverNode by remember(cfg.failoverNodeName) { mutableStateOf(cfg.failoverNodeName) }
  var peerToken by remember(cfg.peerToken) { mutableStateOf(cfg.peerToken) }
  var showToken by remember { mutableStateOf(false) }
  var routingMode by remember(cfg.routingMode) { mutableStateOf(cfg.routingMode) }
  var directStreaming by remember(cfg.directPeerStreaming) { mutableStateOf(cfg.directPeerStreaming) }

  val textFieldColors = OutlinedTextFieldDefaults.colors(
    focusedTextColor = Color.White,
    unfocusedTextColor = Color(0xFFE4E4E7),
    focusedBorderColor = AccentIndigo,
    unfocusedBorderColor = BorderCol,
    focusedLabelColor = Color(0xFFA5B4FC),
    unfocusedLabelColor = Color(0xFF9CA3AF),
    cursorColor = AccentIndigo,
  )

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .background(ObsidianBg)
      .then(if (!isModal) Modifier.statusBarsPadding() else Modifier)
      .navigationBarsPadding()
      .verticalScroll(rememberScrollState())
      .padding(horizontal = 20.dp, vertical = 18.dp),
    verticalArrangement = Arrangement.spacedBy(14.dp),
  ) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.SpaceBetween,
    ) {
      Column {
        Text(
          text = if (isModal) "MediaHub Mesh & Failover" else "Connect MediaHub Pixel",
          color = Color.White,
          fontSize = 19.sp,
          fontWeight = FontWeight.Bold,
        )
        Text(
          text = "Prioritizes Primary Hub · Fails over automatically when offline",
          color = Color(0xFF94A3B8),
          fontSize = 12.sp,
        )
      }
      if (isModal) {
        IconButton(onClick = onDismiss) {
          Icon(Icons.Rounded.Close, contentDescription = "Close", tint = Color(0xFFCBD5E1))
        }
      }
    }

    // Live Dual-Hub Status Cards
    HubStatusCard(
      title = "Primary Hub (Downloads First)",
      hub = snapshot.primary,
      isActive = snapshot.activeRole == "primary",
      isPrimary = true,
    )
    HubStatusCard(
      title = "Failover Hub (Auto-Fallback)",
      hub = snapshot.failover,
      isActive = snapshot.activeRole == "failover",
      isPrimary = false,
    )

    // Routing Policy Selector
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
      Text("Routing & Download Policy", color = Color(0xFFCBD5E1), fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        RoutingMode.entries.forEach { mode ->
          val selected = routingMode == mode
          Box(
            modifier = Modifier
              .weight(1f)
              .clip(RoundedCornerShape(12.dp))
              .background(if (selected) AccentIndigo.copy(alpha = 0.25f) else CardBg)
              .border(1.dp, if (selected) AccentIndigo else BorderCol, RoundedCornerShape(12.dp))
              .clickable { routingMode = mode }
              .padding(vertical = 10.dp, horizontal = 6.dp),
            contentAlignment = Alignment.Center,
          ) {
            Text(
              text = when (mode) {
                RoutingMode.AUTO_PRIMARY_FIRST -> "Auto Failover"
                RoutingMode.PIN_PRIMARY -> "Pin Primary"
                RoutingMode.PIN_FAILOVER -> "Pin Failover"
              },
              color = if (selected) Color.White else Color(0xFF94A3B8),
              fontSize = 11.sp,
              fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
            )
          }
        }
      }
    }

    // Direct Peer Streaming Toggle
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .clip(RoundedCornerShape(14.dp))
        .background(CardBg)
        .border(1.dp, BorderCol, RoundedCornerShape(14.dp))
        .padding(horizontal = 14.dp, vertical = 10.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.SpaceBetween,
    ) {
      Column(modifier = Modifier.weight(1f).padding(end = 10.dp)) {
        Text("Direct Peer Streaming", color = Color.White, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        Text(
          "Stream files directly from the owning desktop hub without double-hop proxying.",
          color = Color(0xFF94A3B8),
          fontSize = 11.sp,
        )
      }
      Switch(checked = directStreaming, onCheckedChange = { directStreaming = it })
    }

    // Hub Endpoints & Shared Token
    OutlinedTextField(
      value = primaryUrl,
      onValueChange = { primaryUrl = it },
      label = { Text("Primary Hub URL (e.g. https://primary.example.ts.net:8446)") },
      singleLine = true,
      colors = textFieldColors,
      modifier = Modifier.fillMaxWidth(),
    )
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      OutlinedTextField(
        value = primaryLabel,
        onValueChange = { primaryLabel = it },
        label = { Text("Primary Label") },
        singleLine = true,
        colors = textFieldColors,
        modifier = Modifier.weight(1f),
      )
      OutlinedTextField(
        value = primaryNode,
        onValueChange = { primaryNode = it },
        label = { Text("Primary Node ID") },
        singleLine = true,
        colors = textFieldColors,
        modifier = Modifier.weight(1f),
      )
    }

    OutlinedTextField(
      value = failoverUrl,
      onValueChange = { failoverUrl = it },
      label = { Text("Failover Hub URL (e.g. https://failover.example.ts.net:8446)") },
      singleLine = true,
      colors = textFieldColors,
      modifier = Modifier.fillMaxWidth(),
    )
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      OutlinedTextField(
        value = failoverLabel,
        onValueChange = { failoverLabel = it },
        label = { Text("Failover Label") },
        singleLine = true,
        colors = textFieldColors,
        modifier = Modifier.weight(1f),
      )
      OutlinedTextField(
        value = failoverNode,
        onValueChange = { failoverNode = it },
        label = { Text("Failover Node ID") },
        singleLine = true,
        colors = textFieldColors,
        modifier = Modifier.weight(1f),
      )
    }

    OutlinedTextField(
      value = peerToken,
      onValueChange = { peerToken = it },
      label = { Text("Shared Peer-Mesh Token (secrets.json → peerToken)") },
      singleLine = true,
      visualTransformation = if (showToken) VisualTransformation.None else PasswordVisualTransformation(),
      trailingIcon = {
        IconButton(onClick = { showToken = !showToken }) {
          Icon(
            imageVector = if (showToken) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
            contentDescription = "Toggle token visibility",
            tint = Color(0xFF94A3B8),
          )
        }
      },
      colors = textFieldColors,
      modifier = Modifier.fillMaxWidth(),
    )

    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      OutlinedButton(
        onClick = onProbeOnly,
        enabled = !probing,
        modifier = Modifier.weight(1f),
        shape = RoundedCornerShape(14.dp),
      ) {
        if (probing) {
          CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = CyanStream)
        } else {
          Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(16.dp), tint = Color.White)
        }
        Spacer(modifier = Modifier.size(6.dp))
        Text("Probe Mesh", color = Color.White, fontSize = 13.sp)
      }

      Button(
        onClick = {
          onSaveAndProbe(
            HubMeshConfig(
              primaryNodeName = primaryNode.trim().ifBlank { "primary-hub" },
              primaryLabel = primaryLabel.trim().ifBlank { "Primary Hub" },
              primaryUrl = HubConfigStore.normalizeUrl(primaryUrl),
              failoverNodeName = failoverNode.trim().ifBlank { "failover-hub" },
              failoverLabel = failoverLabel.trim().ifBlank { "Failover Hub" },
              failoverUrl = HubConfigStore.normalizeUrl(failoverUrl),
              peerToken = peerToken.trim(),
              routingMode = routingMode,
              directPeerStreaming = directStreaming,
            ),
          )
        },
        enabled = !probing && peerToken.isNotBlank() && (primaryUrl.isNotBlank() || failoverUrl.isNotBlank()),
        colors = ButtonDefaults.buttonColors(containerColor = AccentIndigo),
        modifier = Modifier.weight(1.3f),
        shape = RoundedCornerShape(14.dp),
      ) {
        Icon(Icons.Rounded.CheckCircle, contentDescription = null, modifier = Modifier.size(16.dp))
        Spacer(modifier = Modifier.size(6.dp))
        Text("Save & Connect", fontSize = 13.sp, fontWeight = FontWeight.Bold)
      }
    }

    Spacer(modifier = Modifier.height(8.dp))
  }
}

@Composable
private fun HubStatusCard(
  title: String,
  hub: HubHealth,
  isActive: Boolean,
  isPrimary: Boolean,
) {
  val dotColor = when {
    hub.online -> EmeraldOk
    hub.url.isBlank() -> Color(0xFF64748B)
    else -> RoseOff
  }
  val border = if (isActive) {
    if (isPrimary) EmeraldOk.copy(alpha = 0.55f) else AmberWarn.copy(alpha = 0.55f)
  } else {
    BorderCol
  }

  Row(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(16.dp))
      .background(CardBg)
      .border(1.dp, border, RoundedCornerShape(16.dp))
      .padding(14.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    Box(
      modifier = Modifier
        .size(38.dp)
        .clip(RoundedCornerShape(12.dp))
        .background(if (hub.online) AccentIndigo.copy(alpha = 0.2f) else Color(0x14FFFFFF)),
      contentAlignment = Alignment.Center,
    ) {
      Icon(
        imageVector = if (isPrimary) Icons.Rounded.Computer else Icons.Rounded.LaptopMac,
        contentDescription = null,
        tint = if (hub.online) CyanStream else Color(0xFF94A3B8),
        modifier = Modifier.size(20.dp),
      )
    }

    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Box(modifier = Modifier.size(8.dp).clip(CircleShape).background(dotColor))
        Text(hub.label.ifBlank { title }, color = Color.White, fontSize = 14.sp, fontWeight = FontWeight.Bold)
        if (isActive) {
          Text(
            text = if (isPrimary) "ACTIVE" else "FAILOVER",
            color = if (isPrimary) EmeraldOk else AmberWarn,
            fontSize = 10.sp,
            fontWeight = FontWeight.ExtraBold,
          )
        }
      }
      Text(title, color = Color(0xFF94A3B8), fontSize = 11.sp)
      val detail = when {
        hub.online -> buildString {
          append("${hub.latencyMs}ms")
          if (hub.diskAvailBytes > 0) append(" · ${formatGigabytes(hub.diskAvailBytes)} free")
          if (!hub.activeTorrentEngine.isNullOrBlank()) append(" · ${hub.activeTorrentEngine}")
        }
        hub.url.isBlank() -> "Not configured"
        else -> hub.error ?: "Offline"
      }
      Text(detail, color = if (hub.online) Color(0xFFCBD5E1) else RoseOff, fontSize = 11.sp)
    }
  }
}

private fun formatGigabytes(bytes: Long): String {
  val gb = bytes / (1024.0 * 1024.0 * 1024.0)
  return if (gb >= 100.0) "${gb.toInt()} GB" else String.format("%.1f GB", gb)
}
