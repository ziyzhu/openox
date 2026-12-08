package ai.openox.ox.client.features.credentials

import ai.openox.ox.R
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.RowDivider
import ai.openox.ox.runtime.credentials.SecretError
import ai.openox.ox.runtime.credentials.SecretType
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SecureTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import java.util.UUID
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** One stored field of a secret, as iOS SecretFieldDraft. */
data class SecretFieldDraft(val name: String, val value: String, val id: UUID = UUID.randomUUID())

/** Decodes a stored secret value into its fields, as iOS SecretFieldCodec. */
object SecretFieldCodec {
    fun decode(json: String): List<SecretFieldDraft> {
        val fields = runCatching { Json.parseToJsonElement(json) as JsonObject }.getOrNull()
            ?.mapValues { (it.value as? JsonPrimitive)?.takeIf { value -> value.isString }?.content ?: throw SecretError("Secret entry must contain flat string fields") }
            ?: throw SecretError("Secret entry must contain flat string fields")
        return fields.keys.sorted().map { SecretFieldDraft(it, fields.getValue(it)) }
    }
}

val SecretType.title: Int
    get() = when (this) {
        SecretType.Account -> R.string.secret_type_account
        SecretType.ApiKey -> R.string.secret_type_api_key
        SecretType.Token -> R.string.secret_type_token
    }

fun SecretType.fieldTitle(field: String): Int = when (field) {
    "username" -> R.string.secret_field_username
    "password" -> R.string.secret_field_password
    "apiKey" -> R.string.secret_type_api_key
    else -> R.string.secret_type_token
}

fun SecretType.isComplete(values: Map<String, String>): Boolean = fields.all { !values[it].isNullOrEmpty() }

/** One input per field of a secret type, as iOS SecretTypedFieldsEditor. */
@Composable
fun SecretTypedFieldsEditor(type: SecretType, values: Map<String, String>, onValues: (Map<String, String>) -> Unit) {
    Column {
        type.fields.forEachIndexed { index, field ->
            if (index > 0) RowDivider()
            SecretFieldInput(type, field, values, onValues, Modifier.heightIn(min = OxSpacing.touch))
        }
    }
}

/** A field input: plain for usernames, concealed for everything else, as iOS SecretFieldInput. */
@Composable
fun SecretFieldInput(type: SecretType, field: String, values: Map<String, String>, onValues: (Map<String, String>) -> Unit, modifier: Modifier = Modifier) {
    val colors = TextFieldDefaults.colors(
        focusedContainerColor = Color.Transparent, unfocusedContainerColor = Color.Transparent,
        focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent,
    )
    val tag = Modifier.fillMaxWidth().then(modifier).testTag("secret-entry-field-$field")
    val placeholder: @Composable () -> Unit = { Text(stringResource(type.fieldTitle(field))) }
    if (field == "username") {
        TextField(
            value = values[field].orEmpty(),
            onValueChange = { onValues(values + (field to it)) },
            placeholder = placeholder,
            singleLine = true,
            colors = colors,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Email),
            modifier = tag,
        )
    } else {
        val state = rememberTextFieldState(values[field].orEmpty())
        LaunchedEffect(state) { snapshotFlow { state.text.toString() }.collect { if (it != values[field].orEmpty()) onValues(values + (field to it)) } }
        SecureTextField(state = state, placeholder = placeholder, colors = colors, modifier = tag)
    }
}

/** A name column of one third and a value column of two thirds, as iOS SecretFieldLayout. */
@Composable
fun SecretFieldLayout(name: String, value: @Composable RowScope.() -> Unit) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(OxSpacing.md), verticalAlignment = Alignment.CenterVertically) {
        Text(name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        Row(Modifier.weight(2f)) { value() }
    }
}
