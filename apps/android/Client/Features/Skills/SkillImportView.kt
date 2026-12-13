package ai.openox.ox.client.features.skills

import ai.openox.ox.R
import ai.openox.ox.client.features.conversation.ImportReviewSheet
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.skills.*
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource

@Composable
internal fun SkillImportView(proposal: SkillImportProposal, coordinator: SkillImportCoordinator, host: LocalHost) {
    val skill = proposal.skill
    val hasConflict = host.skills.all.any { it.name == skill.name && it.owner == SkillOwner.User } ||
        host.skills.conflicts.any { it.name == skill.name && it.candidates.any { candidate -> candidate.owner == SkillOwner.User } }
    val saving = coordinator.isSaving
    ImportReviewSheet(stringResource(R.string.package_add_skill), "skillImport", saving, coordinator::dismissProposal, actions = {
        if (hasConflict) {
            Button({ coordinator.install(SkillImportCoordinator.Resolution.Replace) }, Modifier.fillMaxWidth().testTag("skillImport.replace"), enabled = !saving, colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error)) { Text(stringResource(R.string.package_replace_skill)) }
            OutlinedButton({ coordinator.install(SkillImportCoordinator.Resolution.Copy) }, Modifier.fillMaxWidth().testTag("skillImport.copy"), enabled = !saving) { Text(stringResource(R.string.package_save_copy)) }
        } else Button({ coordinator.install(SkillImportCoordinator.Resolution.Add) }, Modifier.fillMaxWidth().testTag("skillImport.add"), enabled = !saving) { Text(stringResource(R.string.package_add_skill)) }
    }) {
        Text("/${skill.name}", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.testTag("skillImport.preview"))
        Text(skill.description)
        if (skill.services.isEmpty()) Text(stringResource(R.string.package_no_services)) else {
            Text(stringResource(R.string.package_requested_services), style = MaterialTheme.typography.titleSmall)
            skill.services.forEach { Text(it) }
        }
        if (hasConflict) Text(stringResource(R.string.package_skill_conflict, skill.name), color = MaterialTheme.colorScheme.error)
    }
}
