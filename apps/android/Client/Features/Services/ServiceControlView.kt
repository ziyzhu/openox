package ai.openox.ox.client.features.services

import ai.openox.ox.R
import ai.openox.ox.android.remote.ServiceRow
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.glass
import androidx.compose.foundation.clickable
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CreditCard
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberCoroutineScope
import ai.openox.ox.client.ui.ChipButton
import ai.openox.ox.diagnostics.OxLog
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

sealed interface ServiceControl {
    val domain: String
    val serviceName: String?

    data class Login(override val domain: String, override val serviceName: String?) : ServiceControl
    data class BotControl(override val domain: String, override val serviceName: String?) : ServiceControl
    data class Payment(override val domain: String, override val serviceName: String?) : ServiceControl

    companion object {
        fun decode(value: JsonObject): ServiceControl? {
            fun text(key: String) = (value[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            val domain = text("domain") ?: return null
            val name = text("serviceName")
            return when (text("type")) {
                "signIn" -> Login(domain, name)
                "botControl" -> BotControl(domain, name)
                "payment" -> Payment(domain, name)
                else -> null
            }
        }
    }
}

val LocalServiceLogin = compositionLocalOf<((String) -> Unit)?> { null }

val LocalServiceRows = compositionLocalOf { emptyList<ServiceRow>() }

private enum class ServiceControlPhase { Ready, Working, Completed }

@Composable
fun ServiceControlView(control: ServiceControl, login: (suspend (String) -> Boolean)? = null, onResolved: ((JsonElement?) -> Unit)? = null) {
    var phase by remember(control) { mutableStateOf(ServiceControlPhase.Ready) }
    val scope = rememberCoroutineScope()
    val service = LocalServiceRows.current.firstOrNull { it.domain == control.domain }
    val name = control.serviceName ?: service?.title ?: control.domain
    val message = stringResource(
        when (control) {
            is ServiceControl.Login -> R.string.awaiting_login
            is ServiceControl.BotControl -> R.string.awaiting_verification
            is ServiceControl.Payment -> R.string.awaiting_payment
        },
    )
    val onLogin = LocalServiceLogin.current?.takeIf { control is ServiceControl.Login }
    val shape = RoundedCornerShape(18.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = OxSpacing.touch)
            .glass(shape)
            .then(if (onLogin != null) Modifier.clickable { onLogin(control.domain) } else Modifier)
            .padding(OxSpacing.md)
            .testTag("conversation.serviceControl.${control.domain}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm),
    ) {
        val iconShape = RoundedCornerShape(8.dp)
        if (service != null) {
            ServiceAvatar(service.title, service.favicon, 34.dp, service.tint, iconShape)
        } else {
            Box(Modifier.size(34.dp).background(MaterialTheme.colorScheme.primary.copy(alpha = 0.12f), iconShape), contentAlignment = Alignment.Center) {
                Icon(
                    when (control) {
                        is ServiceControl.Login -> Icons.Filled.Key
                        is ServiceControl.BotControl -> Icons.Filled.VerifiedUser
                        is ServiceControl.Payment -> Icons.Filled.CreditCard
                    },
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(18.dp),
                )
            }
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(name, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(message, style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.secondary, maxLines = 2)
        }
        if (control is ServiceControl.Login && login != null && onResolved != null && phase != ServiceControlPhase.Completed) {
            if (phase == ServiceControlPhase.Ready) {
                ChipButton(stringResource(R.string.dismiss), "conversation.attach.loginDismiss.${control.domain}") { onResolved(null) }
            }
            ChipButton(
                stringResource(if (phase == ServiceControlPhase.Working) R.string.canvas_logging_in else R.string.awaiting_login),
                "conversation.attach.${if (phase == ServiceControlPhase.Working) "loginProgress" else "login"}.${control.domain}",
                enabled = phase == ServiceControlPhase.Ready,
            ) {
                phase = ServiceControlPhase.Working
                scope.launch {
                    val completed = try {
                        login(control.domain)
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: Exception) {
                        OxLog.error("ServiceControl.login failed", error, "domain" to control.domain)
                        false
                    }
                    phase = if (completed) ServiceControlPhase.Completed else ServiceControlPhase.Ready
                    onResolved(if (completed) JsonNull else null)
                }
            }
        }
    }
}
