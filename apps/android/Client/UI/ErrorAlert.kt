package ai.openox.ox.client.ui

import ai.openox.ox.R
import ai.openox.ox.client.automation.automation
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource

/** Shows [message] in an alert titled [title] while it is non-null, as iOS View.errorAlert. */
@Composable
fun ErrorAlert(title: String, message: String?, dismissIdentifier: String = "alert.error.dismiss", dismiss: () -> Unit) {
    message ?: return
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text(title) },
        text = { Text(message) },
        confirmButton = { TextButton(onClick = dismiss, modifier = Modifier.testTag(dismissIdentifier)) { Text(stringResource(R.string.ok)) } },
        containerColor = MaterialTheme.colorScheme.surface,
        shape = MaterialTheme.shapes.extraLarge,
        modifier = Modifier.automation(),
    )
}
