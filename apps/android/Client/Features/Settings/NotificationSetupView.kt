package ai.openox.ox.client.features.settings

import ai.openox.ox.R
import ai.openox.ox.client.ui.CellularAutomatonLoader
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.SettingsScaffold
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.native.NativePermission
import ai.openox.ox.runtime.services.native.NativePermissionState
import ai.openox.ox.runtime.services.native.NotificationAuthorization
import android.content.Context
import android.content.Intent
import android.provider.Settings
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import kotlinx.coroutines.launch

@Composable
fun NotificationSetupView(onBack: () -> Unit) {
    SettingsScaffold(stringResource(R.string.notifications), "settings.notificationsPage", onBack = onBack) {
        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
            Box(Modifier.widthIn(max = 560.dp)) { NotificationSetupContent() }
        }
    }
}

@Composable
fun NotificationSetupContent() {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var permissionState by remember { mutableStateOf(notificationState(context)) }
    var updating by remember { mutableStateOf(false) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { permissionState = notificationState(context) }
    val updatePermission = {
        if (!updating) {
            updating = true
            scope.launch {
                if (notificationState(context) == NativePermissionState.Denied) {
                    context.startActivity(
                        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    )
                } else {
                    NativePermission.Notifications.request(context)
                }
                permissionState = notificationState(context)
                updating = false
                OxLog.info("Notifications.permission", "state" to permissionState.raw)
            }
        }
    }
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(OxSpacing.xl)) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(OxSpacing.md)) {
            Text(stringResource(R.string.notifications_title), style = MaterialTheme.typography.headlineMedium, textAlign = TextAlign.Center)
            Text(
                stringResource(
                    when (permissionState) {
                        NativePermissionState.Granted -> R.string.notifications_granted_message
                        NativePermissionState.Denied -> R.string.notifications_denied_message
                        NativePermissionState.NotDetermined -> R.string.notifications_prompt_message
                    },
                ),
                style = MaterialTheme.typography.bodyLarge,
                color = LocalOxColors.current.secondary,
                textAlign = TextAlign.Center,
            )
        }
        when (permissionState) {
            NativePermissionState.NotDetermined -> Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(OxSpacing.lg)) {
                NotificationPermissionCard(updating, onAllow = updatePermission)
                Row(Modifier.fillMaxWidth().padding(horizontal = OxSpacing.md)) {
                    Box(Modifier.weight(1f))
                    Box(Modifier.weight(1f), contentAlignment = Alignment.Center) { Icon(Icons.Filled.KeyboardArrowUp, contentDescription = null) }
                }
            }
            NativePermissionState.Granted -> Text(
                stringResource(R.string.notifications_already_on),
                style = MaterialTheme.typography.bodyLarge,
                color = LocalOxColors.current.secondary,
                modifier = Modifier.testTag("notifications.permission"),
            )
            NativePermissionState.Denied -> Button(
                onClick = updatePermission,
                enabled = !updating,
                modifier = Modifier.widthIn(min = 180.dp).testTag("notifications.permission"),
            ) {
                if (updating) CellularAutomatonLoader(size = 16.dp, tint = MaterialTheme.colorScheme.onPrimary)
                else {
                    Icon(Icons.Outlined.Settings, contentDescription = null, modifier = Modifier.size(18.dp))
                    Text(stringResource(R.string.notifications_open_settings), modifier = Modifier.padding(start = OxSpacing.sm))
                }
            }
        }
    }
}

private fun notificationState(context: Context): NativePermissionState = when {
    NotificationAuthorization.allowsDelivery(context) -> NativePermissionState.Granted
    NativePermission.Notifications.state(context) == NativePermissionState.NotDetermined -> NativePermissionState.NotDetermined
    else -> NativePermissionState.Denied
}

@Composable
private fun NotificationPermissionCard(updating: Boolean, onAllow: () -> Unit) {
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(28.dp)).background(MaterialTheme.colorScheme.surface)) {
        Text(
            stringResource(R.string.notifications_card_title),
            style = MaterialTheme.typography.titleMedium,
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth().padding(start = OxSpacing.lg, end = OxSpacing.lg, top = OxSpacing.xl, bottom = OxSpacing.lg),
        )
        Row(Modifier.fillMaxWidth().padding(OxSpacing.md), horizontalArrangement = Arrangement.spacedBy(OxSpacing.md)) {
            NotificationPromptControl(stringResource(R.string.notifications_dont_allow), isPrimary = false, Modifier.weight(1f))
            val allowLabel = stringResource(R.string.notifications_allow_label)
            Box(
                Modifier.weight(1f).clip(CircleShape).clickable(enabled = !updating, onClick = onAllow)
                    .semantics { contentDescription = allowLabel }.testTag("notifications.permission"),
                contentAlignment = Alignment.Center,
            ) {
                NotificationPromptControl(stringResource(R.string.notifications_allow), isPrimary = true, Modifier.fillMaxWidth())
                if (updating) CellularAutomatonLoader(size = 16.dp, tint = Color.White)
            }
        }
    }
}

@Composable
private fun NotificationPromptControl(title: String, isPrimary: Boolean, modifier: Modifier) {
    Box(
        modifier.heightIn(min = 44.dp).clip(CircleShape).background(if (isPrimary) SYSTEM_BLUE else LocalOxColors.current.chip),
        contentAlignment = Alignment.Center,
    ) {
        Text(title, style = MaterialTheme.typography.titleMedium, color = if (isPrimary) Color.White else MaterialTheme.colorScheme.onSurface)
    }
}

private val SYSTEM_BLUE = Color(0xFF007AFF)
