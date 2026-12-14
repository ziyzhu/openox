package ai.openox.ox.runtime.files

import ai.openox.ox.runtime.vm.OxFunctionError
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import java.io.File

/** A validated PDF ready to send to a model, as iOS PreparedPDF. */
class PreparedPDF(val data: ByteArray, val pageCount: Int) {
    val mimeType = "application/pdf"
}

/** Validates PDFs before they reach a model: size limit, PDF header, readable pages and no encryption, as iOS PDFPreparer. */
object PDFPreparer {
    const val PDF_BYTES = 32 * 1024 * 1024

    fun prepareFile(data: ByteArray): PreparedPDF {
        if (data.size > PDF_BYTES) throw OxFunctionError("file_too_large", "PDF too large (${data.size} bytes; limit $PDF_BYTES).")
        if (!data.copyOfRange(0, minOf(5, data.size)).contentEquals("%PDF-".toByteArray())) throw OxFunctionError("invalid_pdf", "Couldn't read the PDF.")
        val file = File.createTempFile("ox-pdf", ".pdf")
        try {
            file.writeBytes(data)
            val pages = try {
                ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY).use { descriptor -> PdfRenderer(descriptor).use { it.pageCount } }
            } catch (_: SecurityException) {
                throw OxFunctionError("encrypted_pdf", "Encrypted PDFs aren't supported.")
            } catch (_: java.io.IOException) {
                throw OxFunctionError("invalid_pdf", "Couldn't read the PDF.")
            }
            if (pages <= 0) throw OxFunctionError("invalid_pdf", "Couldn't read the PDF.")
            return PreparedPDF(data, pages)
        } finally {
            file.delete()
        }
    }
}
