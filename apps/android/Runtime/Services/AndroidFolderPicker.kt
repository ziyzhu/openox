package ai.openox.ox.runtime.services

import android.net.Uri
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CancellationException

object FolderPicker {
    @Volatile
    private var launcher: (() -> Unit)? = null

    @Volatile
    private var pending: CompletableDeferred<Uri?>? = null

    fun attach(launch: () -> Unit) {
        launcher = launch
    }

    fun detach(launch: () -> Unit) {
        if (launcher === launch) launcher = null
    }

    fun deliver(uri: Uri?) {
        pending?.complete(uri)
    }

    suspend fun choose(): Uri {
        val launch = launcher ?: throw IllegalStateException("Bring Ox to the foreground to authorize folder access")
        val request = CompletableDeferred<Uri?>()
        pending?.cancel()
        pending = request
        launch()
        return try {
            request.await() ?: throw CancellationException("Folder selection was cancelled")
        } finally {
            if (pending === request) pending = null
        }
    }
}
