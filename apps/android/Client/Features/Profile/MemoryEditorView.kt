package ai.openox.ox.client.features.profile

import ai.openox.ox.R
import ai.openox.ox.android.Platform
import ai.openox.ox.client.features.settings.Loadable
import ai.openox.ox.client.features.settings.SettingsViewModel
import ai.openox.ox.client.ui.LoadingRow
import ai.openox.ox.client.ui.MessageRow
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle

@Composable
fun MemoryPage(model: SettingsViewModel, platform: Platform, onBack: () -> Unit) {
    val memory by model.memory.collectAsStateWithLifecycle()
    LaunchedEffect(model) { model.loadMemory() }
    LaunchedEffect(model) { model.messages.collect { if (it == "saved") platform.toast(platform.string(R.string.memory_saved)) else platform.toast(it) } }
    val state = memory
    PersonalContextEditor(
        title = stringResource(R.string.memory),
        guidance = stringResource(R.string.memory_guidance),
        editorIdentifier = "settings.memoryEditor",
        saveIdentifier = "settings.memorySave",
        copyIdentifier = "settings.memoryCopy",
        logName = "Memory",
        platform = platform,
        draft = model.memoryText,
        saved = (state as? Loadable.Loaded)?.value?.saved,
        write = model::saveMemory,
        onBack = onBack,
        content = when (state) {
            Loadable.Loading -> { { LoadingRow() } }
            is Loadable.Failed -> { { MessageRow(state.message) } }
            is Loadable.Loaded -> null
        },
    )
}
