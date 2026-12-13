package ai.openox.ox.android

import ai.openox.ox.client.automation.ClientAutomation
import ai.openox.ox.BuildConfig
import ai.openox.ox.client.app.OxApp
import ai.openox.ox.diagnostics.LogFile
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.diagnostics.PerfMonitor
import ai.openox.ox.diagnostics.flushObserver
import ai.openox.ox.platform.Device
import ai.openox.ox.platform.models.AppLocale
import ai.openox.ox.platform.models.AppRegion
import ai.openox.ox.runtime.modelproviders.ModelProviders
import ai.openox.ox.runtime.rpc.AgentProbe
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import ai.openox.ox.runtime.services.FolderPicker
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.core.content.IntentCompat
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val packages = MutableStateFlow<Uri?>(null)
    private val shared = MutableStateFlow<SharedContent?>(null)
    private val folders = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { FolderPicker.deliver(it) }
    private val chooseFolder: () -> Unit = { folders.launch(null) }
    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { ai.openox.ox.runtime.services.native.NativePermission.deliver(it) }
    private val requestPermissions: (Array<String>) -> Unit = { permissions.launch(it) }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        OxLog.attach(filesDir)
        Device.attach(this)
        OxLog.info("device.identity", "id" to Device.id, "internal" to Device.isInternal)
        PerfMonitor.start(this)
        AppRegion.get(this).start()
        AppLocale.get(this).applyToInterface()
        lifecycle.addObserver(LogFile.flushObserver)
        lifecycle.addObserver(ai.openox.ox.runtime.conversations.ConversationFeedback.observer)
        FolderPicker.attach(chooseFolder)
        ClientAutomation.stageShare = { shared.value = it }
        ai.openox.ox.runtime.services.native.NativePermission.attach(requestPermissions)
        receive(intent)
        probe(intent)
        overrideEndpoints(intent)
        setContent {
            OxApp(shared, onShareConsumed = { shared.value = null }, packages = packages, onPackageConsumed = { uri -> if (packages.value == uri) packages.value = null })
        }
    }

    override fun onDestroy() {
        FolderPicker.detach(chooseFolder)
        ClientAutomation.stageShare = null
        ai.openox.ox.runtime.services.native.NativePermission.detach(requestPermissions)
        super.onDestroy()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receive(intent)
        probe(intent)
        overrideEndpoints(intent)
    }

    private fun probe(intent: Intent) {
        val prompt = intent.getStringExtra(AGENT_PROBE_EXTRA)?.takeIf { BuildConfig.DEBUG } ?: return
        lifecycleScope.launch { AgentProbe.run(applicationContext, prompt) }
    }

    private fun overrideEndpoints(intent: Intent) {
        val overrides = intent.getStringExtra(PROVIDER_ENDPOINTS_EXTRA)?.takeIf { BuildConfig.DEBUG } ?: return
        ModelProviders.get(applicationContext).apply {
            endpointOverrides = overrides.split(',').mapNotNull { pair -> pair.split('=', limit = 2).takeIf { it.size == 2 }?.let { it[0] to it[1] } }.toMap()
            refresh()
        }
        OxLog.info("providers.endpoints.overridden", "count" to overrides.split(',').size)
    }

    private fun receive(intent: Intent) {
        val candidate = when (intent.action) {
            Intent.ACTION_VIEW -> intent.data
            Intent.ACTION_SEND -> IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
            else -> null
        }
        if (candidate != null && candidate.scheme in setOf("content", "file")) {
            val name = runCatching { contentResolver.query(candidate, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null } }.getOrNull() ?: candidate.lastPathSegment.orEmpty()
            if (name.substringAfterLast('.').lowercase() in setOf("conversation", "chat", "service", "skill")) {
                packages.value = candidate
                OxLog.info("PackageImport.received", "source" to name)
                return
            }
        }
        val uris = when (intent.action) {
            Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
            Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
            else -> return
        }
        val text = listOfNotNull(intent.getStringExtra(Intent.EXTRA_SUBJECT), intent.getStringExtra(Intent.EXTRA_TEXT)).joinToString("\n").trim()
        if (text.isEmpty() && uris.isEmpty()) return
        OxLog.info("share.received", "chars" to text.length, "files" to uris.size)
        shared.value = SharedContent(text, uris)
    }

    private companion object {
        const val AGENT_PROBE_EXTRA = "ox.debug.agentProbe"
        const val PROVIDER_ENDPOINTS_EXTRA = "ox.debug.providerEndpoints"
    }
}
