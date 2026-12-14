package android.print

import android.os.Bundle
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import java.io.File
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext

/**
 * Drives a WebView print adapter to a PDF file without the system print UI. Lives in android.print because the
 * layout and write callbacks have package-private constructors.
 */
object PdfPrinter {
    private val attributes = PrintAttributes.Builder()
        .setMediaSize(PrintAttributes.MediaSize.NA_LETTER)
        .setResolution(PrintAttributes.Resolution("ox", "ox", 300, 300))
        .setMinMargins(PrintAttributes.Margins.NO_MARGINS)
        .build()

    /** Writes every page to [target] and returns the page count. */
    suspend fun print(adapter: PrintDocumentAdapter, target: File): Int = withContext(Dispatchers.Main.immediate) {
        val cancel = CancellationSignal()
        adapter.onStart()
        try {
            val info = suspendCancellableCoroutine { continuation ->
                continuation.invokeOnCancellation { cancel.cancel() }
                adapter.onLayout(null, attributes, cancel, object : PrintDocumentAdapter.LayoutResultCallback() {
                    override fun onLayoutFinished(info: PrintDocumentInfo, changed: Boolean) = continuation.resume(info)
                    override fun onLayoutFailed(error: CharSequence?) = continuation.resumeWithException(IllegalStateException(error?.toString() ?: "PDF layout failed"))
                    override fun onLayoutCancelled() = continuation.resumeWithException(IllegalStateException("PDF layout was cancelled"))
                }, Bundle())
            }
            target.parentFile?.mkdirs()
            ParcelFileDescriptor.open(target, ParcelFileDescriptor.MODE_CREATE or ParcelFileDescriptor.MODE_TRUNCATE or ParcelFileDescriptor.MODE_READ_WRITE).use { descriptor ->
                suspendCancellableCoroutine { continuation ->
                    continuation.invokeOnCancellation { cancel.cancel() }
                    adapter.onWrite(arrayOf(PageRange.ALL_PAGES), descriptor, cancel, object : PrintDocumentAdapter.WriteResultCallback() {
                        override fun onWriteFinished(pages: Array<out PageRange>) = continuation.resume(Unit)
                        override fun onWriteFailed(error: CharSequence?) = continuation.resumeWithException(IllegalStateException(error?.toString() ?: "PDF export failed"))
                        override fun onWriteCancelled() = continuation.resumeWithException(IllegalStateException("PDF export was cancelled"))
                    })
                }
            }
            val counted = runCatching {
                ParcelFileDescriptor.open(target, ParcelFileDescriptor.MODE_READ_ONLY).use { android.graphics.pdf.PdfRenderer(it).use { renderer -> renderer.pageCount } }
            }.getOrNull()
            counted ?: info.pageCount.takeIf { it > 0 } ?: 1
        } finally {
            adapter.onFinish()
        }
    }
}
