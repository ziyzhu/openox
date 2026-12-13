package ai.openox.ox.client.features.files

import ai.openox.ox.android.remote.PendingPrompt
import ai.openox.ox.client.features.conversation.UserInputRequestCard
import ai.openox.ox.runtime.canvas.HTMLView
import ai.openox.ox.client.features.services.ServiceControl
import ai.openox.ox.client.features.services.ServiceControlView
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue

@Composable
fun CanvasInteractionView(canvas: HTMLView) {
    val interaction by canvas.interaction.collectAsState()
    val current = interaction ?: return
    if (current is HTMLView.Interaction.Control) {
        val control = when (val value = current.control) {
            is ai.openox.ox.runtime.services.ServiceControl.Login -> ServiceControl.Login(value.domain, value.serviceName)
            is ai.openox.ox.runtime.services.ServiceControl.BotControl -> ServiceControl.BotControl(value.domain, value.serviceName)
            is ai.openox.ox.runtime.services.ServiceControl.Payment -> ServiceControl.Payment(value.domain, value.serviceName)
        }
        ServiceControlView(
            control,
            login = { canvas.performControl(current.control, current.service) != null },
            onResolved = { canvas.resolveInteraction(current.id, it?.toString()) },
        )
        return
    }
    val prompt = when (current) {
        is HTMLView.Interaction.Approval -> PendingPrompt(current.id.toString(), current.request.prompt, current.request.options, allowsCustomAnswer = false, requiresApp = true)
        is HTMLView.Interaction.Control -> return
        is HTMLView.Interaction.Choice -> PendingPrompt(current.id.toString(), current.prompt, current.options, allowsCustomAnswer = false, requiresApp = true)
    }
    Column {
        if (current is HTMLView.Interaction.Choice) Text(canvas.title)
        UserInputRequestCard(prompt, onAnswer = { canvas.resolveInteraction(current.id, it) })
    }
}

