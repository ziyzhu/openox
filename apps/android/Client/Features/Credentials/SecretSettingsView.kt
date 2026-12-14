package ai.openox.ox.client.features.credentials

import ai.openox.ox.R
import ai.openox.ox.client.ui.ChipButton
import ai.openox.ox.client.ui.ChipStyle
import ai.openox.ox.client.ui.ConfirmDialog
import ai.openox.ox.client.ui.GlassCircleButton
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.MessageRow
import ai.openox.ox.client.ui.OxSheet
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.RowDivider
import ai.openox.ox.client.ui.SettingsGroup
import ai.openox.ox.client.ui.SettingsRow
import ai.openox.ox.client.ui.SettingsScaffold
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.credentials.Secret
import ai.openox.ox.runtime.credentials.SecretEntry
import ai.openox.ox.runtime.credentials.SecretType
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect

/** The Profile's saved secrets with add, reveal, edit and delete, as iOS SecretSettingsView. */
@Composable
fun SecretSettingsView(secrets: Secret, onBack: () -> Unit) {
    var entries by remember { mutableStateOf<List<SecretEntry>>(emptyList()) }
    var showingEditor by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var opened by remember { mutableStateOf<String?>(null) }
    val reload = {
        runCatching {
            secrets.inferMissingTypes()
            secrets.entries().sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.displayName })
        }.onSuccess { entries = it; error = null }.onFailure { error = it.message }
    }
    opened?.let { key ->
        BackHandler { opened = null; reload() }
        SecretEntryDetailView(secrets, key) { opened = null; reload() }
        return
    }
    LaunchedEffect(Unit) { reload() }
    SettingsScaffold(
        stringResource(R.string.secrets), "secret-settings", onBack = onBack,
        action = { GlassCircleButton(Icons.Outlined.Add, stringResource(R.string.secret_add), "secret-settings-add") { showingEditor = true } },
    ) {
        error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 20.dp)) }
        SettingsGroup(null) {
            if (entries.isEmpty()) MessageRow(stringResource(R.string.secrets_empty))
            entries.forEachIndexed { index, entry ->
                if (index > 0) RowDivider()
                val available = runCatching { secrets.fields(entry.key) }.getOrNull() != null
                val type = entry.type
                SettingsRow(
                    null, entry.displayName,
                    subtitle = when {
                        !available -> stringResource(R.string.unavailable)
                        type != null -> stringResource(type.title) + (entry.serviceID?.let { " · $it" } ?: "")
                        else -> stringResource(R.string.secret_needs_setup)
                    },
                    tag = "secret-settings-row-${entry.key}",
                ) { opened = entry.key }
            }
        }
    }
    if (showingEditor) {
        SecretCreationView(secrets, onSaved = { showingEditor = false; reload() }) { showingEditor = false; reload() }
    }
}

private sealed interface Mode {
    data object Concealed : Mode
    data object Revealed : Mode
    data class Editing(val values: Map<String, String>) : Mode
}

@Composable
private fun SecretEntryDetailView(secrets: Secret, key: String, onDismiss: () -> Unit) {
    var entry by remember { mutableStateOf<SecretEntry?>(null) }
    var fields by remember { mutableStateOf<List<SecretFieldDraft>?>(null) }
    var mode by remember { mutableStateOf<Mode>(Mode.Concealed) }
    var confirmingDelete by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val draft = (mode as? Mode.Editing)?.values
    val reload = {
        if (mode == Mode.Revealed) mode = Mode.Concealed
        runCatching {
            secrets.inferMissingTypes()
            val loaded = secrets.entry(key)
            val order = loaded?.type?.fields.orEmpty()
            loaded to secrets.fields(key)?.toSortedMap()?.map { SecretFieldDraft(it.key, it.value) }
                ?.sortedWith(compareBy({ order.indexOf(it.name).let { index -> if (index < 0) order.size else index } }, { it.name }))
        }.onSuccess { (loaded, values) ->
            entry = loaded
            fields = values
            error = null
        }.onFailure {
            fields = null
            error = it.message
        }
    }
    LaunchedEffect(key) { reload() }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) {
        fields = null
        mode = Mode.Concealed
    }
    LifecycleEventEffect(Lifecycle.Event.ON_START) { reload() }
    DisposableEffect(Unit) { onDispose { fields = null } }
    if (draft != null) BackHandler { mode = Mode.Concealed }
    val current = entry
    val type = current?.type
    SettingsScaffold(
        current?.displayName ?: stringResource(R.string.secrets), "secret-detail",
        onBack = if (draft == null) onDismiss else null,
        action = {
            if (draft != null) {
                Row(horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
                    ChipButton(stringResource(R.string.cancel), "secret-detail-cancel") { mode = Mode.Concealed }
                    ChipButton(stringResource(R.string.save), "secret-detail-save", style = ChipStyle.Primary, enabled = type?.isComplete(draft) == true) {
                        runCatching { secrets.setTyped(key, type!!, current.serviceID, draft) }
                            .onSuccess { mode = Mode.Concealed; reload() }
                            .onFailure { error = it.message }
                    }
                }
            } else {
                ChipButton(stringResource(R.string.edit_action), "secret-detail-edit", enabled = type != null) {
                    mode = Mode.Editing(runCatching { secrets.fields(key) }.getOrNull().orEmpty())
                }
            }
        },
    ) {
        if (current != null) {
            if (type == null) fields?.let { stored -> SecretFieldMappingView(secrets, key, stored.map { it.name }) { reload() } }
            SettingsGroup(null) {
                val values = fields
                when {
                    type != null && draft != null -> type.fields.forEachIndexed { index, field ->
                        if (index > 0) RowDivider()
                        Box(Modifier.padding(horizontal = 20.dp, vertical = 6.dp)) {
                            SecretFieldLayout(field) { SecretFieldInput(type, field, draft, { mode = Mode.Editing(it) }) }
                        }
                    }
                    values != null -> values.forEachIndexed { index, field ->
                        if (index > 0) RowDivider()
                        Box(Modifier.padding(horizontal = 20.dp, vertical = 14.dp)) {
                            SecretFieldLayout(field.name) {
                                SelectionContainer(Modifier.horizontalScroll(rememberScrollState())) {
                                    Text(
                                        if (mode == Mode.Revealed || field.name == "username") field.value else "••••••••",
                                        style = MaterialTheme.typography.bodyLarge.copy(fontFamily = FontFamily.Monospace),
                                        color = LocalOxColors.current.muted, maxLines = 1,
                                    )
                                }
                            }
                        }
                    }
                    else -> MessageRow(stringResource(R.string.unavailable))
                }
            }
            SettingsGroup(null) {
                if (fields != null) {
                    SettingsRow(
                        null, stringResource(if (mode == Mode.Revealed) R.string.secret_hide else R.string.secret_show), tag = "secret-detail-show",
                        tint = if (draft == null) MaterialTheme.colorScheme.primary else LocalOxColors.current.muted, chevron = false,
                        onClick = if (draft == null) ({ mode = if (mode == Mode.Revealed) Mode.Concealed else Mode.Revealed }) else null,
                    )
                    RowDivider()
                }
                SettingsRow(null, stringResource(R.string.secret_delete), tag = "secret-detail-delete", tint = MaterialTheme.colorScheme.error, chevron = false) { confirmingDelete = true }
            }
        }
        error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 20.dp)) }
    }
    if (confirmingDelete) {
        ConfirmDialog(stringResource(R.string.secret_delete_title), stringResource(R.string.secret_delete_message), stringResource(R.string.delete), "secret-detail-delete-confirm",
            onConfirm = {
                runCatching { secrets.delete(key) }.onSuccess { onDismiss() }.onFailure { error = it.message }
            }, onDismiss = { confirmingDelete = false })
    }
}

@Composable
private fun SecretFieldMappingView(secrets: Secret, key: String, storedFields: List<String>, onMapped: () -> Unit) {
    var type by remember { mutableStateOf(SecretType.Account) }
    var mapping by remember(type) { mutableStateOf<Map<String, String>>(emptyMap()) }
    var error by remember { mutableStateOf<String?>(null) }
    SettingsGroup(stringResource(R.string.secret_needs_setup)) {
        SecretPicker(stringResource(R.string.secret_type), stringResource(type.title), "secret-mapping-type",
            SecretType.entries.map { stringResource(it.title) to it }) { type = it }
        type.fields.forEach { field ->
            RowDivider()
            SecretPicker(stringResource(type.fieldTitle(field)), mapping[field] ?: stringResource(R.string.secret_choose), "secret-mapping-$field",
                storedFields.map { it to it }) { mapping = mapping + (field to it) }
        }
        RowDivider()
        SettingsRow(null, stringResource(R.string.secret_save_type), tag = "secret-mapping-save", tint = MaterialTheme.colorScheme.primary, chevron = false,
            onClick = if (type.fields.all { !mapping[it].isNullOrEmpty() }) ({
                runCatching { secrets.mapFields(key, type, mapping) }.onSuccess { onMapped() }.onFailure { error = it.message }
            }) else null)
        error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 20.dp, vertical = 14.dp)) }
    }
}

@Composable
private fun <T> SecretPicker(title: String, value: String, tag: String, options: List<Pair<String, T>>, onSelect: (T) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        SettingsRow(null, title, value = value, tag = tag, chevron = false) { expanded = true }
        DropdownMenu(expanded, { expanded = false }, shape = MaterialTheme.shapes.large) {
            options.forEach { (label, option) -> DropdownMenuItem(text = { Text(label) }, onClick = { expanded = false; onSelect(option) }) }
        }
    }
}

@Composable
private fun SecretCreationView(secrets: Secret, onSaved: () -> Unit, onDismiss: () -> Unit) {
    var key by remember { mutableStateOf("") }
    var type by remember { mutableStateOf(SecretType.Account) }
    var domain by remember { mutableStateOf("") }
    var values by remember(type) { mutableStateOf<Map<String, String>>(emptyMap()) }
    var error by remember { mutableStateOf<String?>(null) }
    val colors = TextFieldDefaults.colors(
        focusedContainerColor = Color.Transparent, unfocusedContainerColor = Color.Transparent,
        focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent,
    )
    val save = {
        val host = domain.trim().lowercase()
        val serviceID = host.takeIf { it.isNotEmpty() }?.let { "${if (type == SecretType.Account) "web" else "api"}:$it" }
        runCatching { secrets.setTyped(key, type, serviceID, values) }
            .onSuccess { OxLog.info("secret.created", "key" to key, "type" to type.raw); onSaved() }
            .onFailure { error = it.message }
        Unit
    }
    OxSheet(onDismiss, stringResource(R.string.secret_add), "secret-editor") {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(horizontal = 20.dp).padding(bottom = OxSpacing.xl),
            verticalArrangement = Arrangement.spacedBy(OxSpacing.xxl),
        ) {
            SettingsGroup(null) {
                SecretPicker(stringResource(R.string.secret_type), stringResource(type.title), "secret-editor-type", SecretType.entries.map { stringResource(it.title) to it }) { type = it }
                RowDivider()
                TextField(key, { key = it }, placeholder = { Text(stringResource(R.string.secret_key)) }, singleLine = true, colors = colors,
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
                    modifier = Modifier.fillMaxWidth().testTag("secret-editor-key"))
                RowDivider()
                TextField(domain, { domain = it }, placeholder = { Text(stringResource(R.string.secret_domain)) }, singleLine = true, colors = colors,
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri),
                    modifier = Modifier.fillMaxWidth().testTag("secret-editor-domain"))
            }
            SettingsGroup(stringResource(type.title)) { SecretTypedFieldsEditor(type, values) { values = it } }
            error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
            Row(horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm), modifier = Modifier.fillMaxWidth()) {
                ChipButton(stringResource(R.string.cancel), "secret-editor-cancel", Modifier.weight(1f), fill = true, onClick = onDismiss)
                ChipButton(stringResource(R.string.save), "secret-editor-save", Modifier.weight(1f), style = ChipStyle.Primary, fill = true,
                    enabled = key.isNotEmpty() && type.isComplete(values), onClick = save)
            }
        }
    }
}
