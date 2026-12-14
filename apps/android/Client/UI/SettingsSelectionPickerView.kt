package ai.openox.ox.client.ui

import ai.openox.ox.R
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp

/** One choice in a settings picker, optionally opening nested choices, as iOS SettingsSelectionOption. */
data class SettingsSelectionOption<Value>(
    val id: String,
    val value: Value,
    val title: String,
    val accessibilityIdentifier: String,
    val systemImage: ImageVector? = null,
    val faviconDomain: String? = null,
    val faviconURL: String? = null,
    val subtitle: String? = null,
    val children: List<SettingsSelectionOption<Value>> = emptyList(),
)

/** A searchable settings page of options with the current one checked, as iOS SettingsSelectionPickerView. */
@Composable
fun <Value> SettingsSelectionPickerView(
    title: String,
    options: List<SettingsSelectionOption<Value>>,
    selection: Value,
    onSelect: (Value) -> Unit,
    onBack: () -> Unit,
    searchAccessibilityIdentifier: String? = null,
) {
    var opened by remember { mutableStateOf<SettingsSelectionOption<Value>?>(null) }
    opened?.let { parent ->
        BackHandler { opened = null }
        SettingsSelectionPickerView(parent.title, parent.children, selection, onSelect, onBack = { opened = null })
        return
    }
    val query = rememberTextFieldState()
    val needle = query.text.toString().trim()
    val displayed = if (needle.isEmpty()) options else options.filter { it.title.contains(needle, ignoreCase = true) || it.id.contains(needle, ignoreCase = true) }
    SettingsScaffold(title, "settings.selection", onBack = onBack) {
        searchAccessibilityIdentifier?.let { SearchField(query, stringResource(R.string.search), it, inset = 0.dp, fill = MaterialTheme.colorScheme.surface) }
        if (displayed.isEmpty() && options.isNotEmpty()) {
            MessageRow(stringResource(R.string.search_no_results, needle))
        } else {
            SettingsGroup(null) {
                displayed.forEachIndexed { index, option ->
                    if (index > 0) RowDivider()
                    OptionRow(option, selected = selection == option.value) {
                        if (option.children.isEmpty()) onSelect(option.value) else opened = option
                    }
                }
            }
        }
    }
}

@Composable
private fun <Value> OptionRow(option: SettingsSelectionOption<Value>, selected: Boolean, onClick: () -> Unit) {
    val selectedLabel = stringResource(R.string.option_selected)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = OxSpacing.touch)
            .clickable(onClick = onClick)
            .padding(horizontal = 20.dp, vertical = 14.dp)
            .semantics { if (selected && option.children.isEmpty()) stateDescription = selectedLabel }
            .testTag(option.accessibilityIdentifier),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(20.dp),
    ) {
        option.faviconDomain?.let { DomainFavicon(it, 24.dp, option.faviconURL) }
        option.systemImage?.let { Icon(it, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(24.dp)) }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(option.title, style = MaterialTheme.typography.bodyLarge)
            option.subtitle?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.muted) }
        }
        when {
            option.children.isNotEmpty() -> Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = LocalOxColors.current.muted, modifier = Modifier.size(20.dp))
            selected -> Icon(Icons.Filled.Check, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(20.dp))
        }
    }
}
