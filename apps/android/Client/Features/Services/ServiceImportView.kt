package ai.openox.ox.client.features.services

import ai.openox.ox.R
import ai.openox.ox.client.features.conversation.ImportReviewSheet
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.services.repository.ServicePackagePayload
import ai.openox.ox.runtime.services.string
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

@Composable
internal fun ServiceImportView(proposal: ServicePackagePayload, host: LocalHost, isSaving: Boolean, install: (Boolean) -> Unit, dismissProposal: () -> Unit) {
    var hasLocalService by remember { mutableStateOf(false) }
    LaunchedEffect(proposal, host) { hasLocalService = Repository.loadPackage(host.repository.localRoot, Repository.Provenance.Local).services.any { it.runtimeID == proposal.domain } }
    ImportReviewSheet(stringResource(R.string.package_import_service), "serviceImport", isSaving, dismissProposal, actions = {
        Button({ install(hasLocalService) }, Modifier.fillMaxWidth().testTag("serviceImport.add"), enabled = !isSaving,
            colors = ButtonDefaults.buttonColors(containerColor = if (hasLocalService) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary)) {
            Text(stringResource(if (hasLocalService) R.string.package_replace_service else R.string.package_add_service))
        }
    }) {
        Text(proposal.manifest.string("name") ?: proposal.domain, style = MaterialTheme.typography.headlineSmall)
        Text(proposal.domain)
        Text(proposal.manifest.string("description").orEmpty())
        val actions = (proposal.manifest["actions"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
        if (actions.isNotEmpty()) {
            Text(stringResource(R.string.package_actions), style = MaterialTheme.typography.titleSmall)
            actions.forEach { Text(it.string("label") ?: it.string("id").orEmpty()) }
        }
        Text(stringResource(R.string.package_service_permissions))
        if (hasLocalService) Text(stringResource(R.string.package_service_conflict), color = MaterialTheme.colorScheme.error)

    }
}
