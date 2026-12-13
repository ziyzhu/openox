package ai.openox.ox.client.features.services

import ai.openox.ox.R
import ai.openox.ox.android.remote.ServiceRow
import ai.openox.ox.client.ui.ChipButton
import ai.openox.ox.client.ui.ChipStyle
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.RowDivider
import ai.openox.ox.client.ui.SettingsGroup
import ai.openox.ox.client.ui.SettingsRow
import ai.openox.ox.client.ui.SettingsScaffold
import ai.openox.ox.diagnostics.OxLog
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

enum class ServiceDetailPrimaryAction {
    StartConversation,
    Attach;

    fun label(isAttached: Boolean): Int = when (this) {
        StartConversation -> R.string.start_conversation
        Attach -> if (isAttached) R.string.remove else R.string.attach_service
    }

    fun accessibilityIdentifier(domain: String, isAttached: Boolean): String = when (this) {
        StartConversation -> "conversation.attach.startConversation.$domain"
        Attach -> if (isAttached) "conversation.attach.remove.$domain" else "conversation.attach.attach.$domain"
    }
}

class ServiceManagement(val reload: () -> Unit, val refreshAuth: () -> Unit)

@Composable
fun ServiceDetailView(
    service: ServiceRow,
    primaryAction: ServiceDetailPrimaryAction?,
    isAttached: Boolean,
    onPrimaryAction: (() -> Unit)?,
    management: ServiceManagement?,
    onBack: () -> Unit,
) {
    var inspect by remember(service.domain) { mutableStateOf(false) }
    if (inspect) {
        Dialog(onDismissRequest = { inspect = false }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
            Surface(Modifier.fillMaxSize().systemBarsPadding()) {
                ServicePageInspector(service, dismiss = { inspect = false })
            }
        }
    }
    LaunchedEffect(service.domain) { OxLog.info("ServiceDetail.show", "domain" to service.domain, "actions" to service.actions.size) }
    SettingsScaffold(
        service.title,
        "service.detail.${service.domain}",
        onBack = onBack,
        action = if (primaryAction != null && onPrimaryAction != null) ({
            ChipButton(
                stringResource(primaryAction.label(isAttached)),
                primaryAction.accessibilityIdentifier(service.domain, isAttached),
                style = ChipStyle.Primary,
                onClick = onPrimaryAction,
            )
        }) else null,
    ) {
        if (service.manifest?.text("baseUrl") != null || service.domain == "browser") {
            LivePageCard(
                service, service.title, stringResource(R.string.view_live_page),
                LivePageCard.Placeholder.Invitation(stringResource(R.string.open_live_page)),
                "conversation.message.serviceInspector.${service.domain}", "serviceInspector.open",
                isCollapsed = true, expand = { inspect = true },
            )
        }
        DescriptionSection(service)
        ActionsSection(service)
        SettingsGroup(null) {
            SettingsRow(null, stringResource(R.string.domain), value = service.domain, tag = "conversation.attach.domain.${service.domain}", onClick = null)
        }
        management?.let { manage ->
            SettingsGroup(null) {
                SettingsRow(null, stringResource(R.string.service_reload), tag = "service.detail.reload.${service.domain}", chevron = false, onClick = manage.reload)
                RowDivider()
                SettingsRow(null, stringResource(R.string.service_refresh_auth), tag = "service.detail.refreshAuth.${service.domain}", chevron = false, onClick = manage.refreshAuth)
            }
        }
    }
}

@Composable
private fun DescriptionSection(service: ServiceRow) {
    val summary = service.manifest?.text("description").orEmpty()
    SettingsGroup(null) {
        Text(
            summary.ifEmpty { stringResource(R.string.service_no_description) },
            style = MaterialTheme.typography.bodyLarge,
            color = if (summary.isEmpty()) LocalOxColors.current.secondary else MaterialTheme.colorScheme.onSurface,
            modifier = Modifier.padding(horizontal = 20.dp, vertical = 14.dp),
        )
    }
}

@Composable
private fun ActionsSection(service: ServiceRow) {
    Column(verticalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
        Text(stringResource(R.string.service_actions), style = MaterialTheme.typography.labelLarge, color = LocalOxColors.current.secondary, modifier = Modifier.padding(start = 20.dp))
        if (service.actions.isEmpty()) {
            Text(stringResource(R.string.service_no_actions), style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.secondary, modifier = Modifier.padding(horizontal = 20.dp))
        } else {
            service.actions.forEach { action -> ActionRow(action) }
        }
    }
}

@Composable
private fun ActionRow(action: JsonObject) {
    val id = action.text("id").orEmpty()
    val isStandard = (action["standard"] as? JsonPrimitive)?.booleanOrNull == true
    val requiresAuth = (action["requireAuth"] as? JsonPrimitive)?.booleanOrNull == true
    Column(
        Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surface, RoundedCornerShape(24.dp)).padding(horizontal = 20.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(OxSpacing.xs),
    ) {
        Text(action.text("label") ?: id, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.testTag("conversation.attach.action.$id"))
        action.text("description")?.takeIf { it.isNotEmpty() }?.let { description ->
            HorizontalDivider(Modifier.padding(vertical = 4.dp), color = MaterialTheme.colorScheme.outlineVariant)
            Text(description, style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.secondary)
        }
        if (isStandard || requiresAuth) {
            Row(Modifier.padding(top = OxSpacing.xs), horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
                if (isStandard) Chip(stringResource(R.string.service_action_standard))
                if (requiresAuth) Chip(stringResource(R.string.service_action_authenticated))
            }
        }
    }
}

@Composable
private fun Chip(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.labelSmall,
        modifier = Modifier.background(LocalOxColors.current.chip, RoundedCornerShape(50)).padding(horizontal = OxSpacing.sm, vertical = 2.dp),
    )
}

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
