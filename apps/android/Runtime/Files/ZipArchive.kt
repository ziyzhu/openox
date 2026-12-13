package ai.openox.ox.runtime.files

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.UUID
import java.util.zip.CRC32
import java.util.zip.Inflater

/** Why an archive was rejected, as iOS ZipArchiveError. */
class ZipArchiveError(val kind: Kind) : Exception(kind.name) {
    enum class Kind { TooLarge, InvalidArchive, Encrypted, UnsupportedCompression, UnsafePath, ChecksumMismatch }
}

/** An entry's bytes, held in memory or spilled to a file, as iOS ZipArchiveSource. */
sealed interface ZipArchiveSource {
    class Bytes(val data: ByteArray) : ZipArchiveSource
    class OnDisk(val file: File) : ZipArchiveSource
}

/**
 * Ox's ZIP codec, as iOS ZipArchiveCodec: writes stored UTF-8 entries, reads stored or deflated entries, and rejects
 * unsafe paths, symlinks, encryption, duplicates and anything over its size limits, so packages match iOS byte for byte.
 */
object ZipArchiveCodec {
    class Entry(val path: String, val data: ByteArray)

    private class Central(val path: String, val flags: Int, val method: Int, val checksum: Long, val compressedSize: Int, val uncompressedSize: Int, val localOffset: Int, val externalAttributes: Long)

    private fun fail(kind: ZipArchiveError.Kind): Nothing = throw ZipArchiveError(kind)

    fun encode(files: List<Entry>, maximumArchiveBytes: Int): ByteArray {
        if (files.isEmpty() || files.size > 0xFFFF) fail(ZipArchiveError.Kind.InvalidArchive)
        val archive = ByteArrayOutputStream()
        val central = ByteArrayOutputStream()
        val paths = mutableSetOf<String>()
        for (file in files) {
            validate(file.path, 0)
            val name = file.path.toByteArray()
            if (file.path.endsWith("/") || !paths.add(file.path.lowercase()) || name.size > 0xFFFF) fail(ZipArchiveError.Kind.InvalidArchive)
            val checksum = crc32(file.data)
            val offset = archive.size()
            archive.u32(0x04034b50).u16(20).u16(0x0800).u16(0).u16(0).u16(33).u32(checksum).u32(file.data.size.toLong()).u32(file.data.size.toLong()).u16(name.size).u16(0)
            archive.write(name)
            archive.write(file.data)
            central.u32(0x02014b50).u16(20).u16(20).u16(0x0800).u16(0).u16(0).u16(33).u32(checksum).u32(file.data.size.toLong()).u32(file.data.size.toLong())
                .u16(name.size).u16(0).u16(0).u16(0).u16(0).u32(0).u32(offset.toLong())
            central.write(name)
            if (archive.size() + central.size() + 22 > maximumArchiveBytes) fail(ZipArchiveError.Kind.TooLarge)
        }
        val centralOffset = archive.size()
        val centralBytes = central.toByteArray()
        archive.write(centralBytes)
        archive.u32(0x06054b50).u16(0).u16(0).u16(files.size).u16(files.size).u32(centralBytes.size.toLong()).u32(centralOffset.toLong()).u16(0)
        if (archive.size() > maximumArchiveBytes) fail(ZipArchiveError.Kind.TooLarge)
        return archive.toByteArray()
    }

    fun decode(data: ByteArray, maximumArchiveBytes: Int, maximumEntryBytes: Int, maximumEntries: Int, maximumTotalBytes: Long = Long.MAX_VALUE): List<Entry> =
        decodeSources(data, maximumArchiveBytes, maximumEntryBytes, maximumEntries, maximumTotalBytes).map { (path, source) ->
            Entry(path, (source as? ZipArchiveSource.Bytes)?.data ?: fail(ZipArchiveError.Kind.TooLarge))
        }

    fun decodeSources(
        data: ByteArray, maximumArchiveBytes: Int, maximumEntryBytes: Int, maximumEntries: Int, maximumTotalBytes: Long = Long.MAX_VALUE,
        spillAbove: Int = Int.MAX_VALUE, spillDirectory: File? = null,
    ): List<Pair<String, ZipArchiveSource>> {
        if (data.size > maximumArchiveBytes) fail(ZipArchiveError.Kind.TooLarge)
        val end = endRecord(data)
        val count = u16(data, end + 10)
        val centralSize = u32(data, end + 12).toInt()
        val centralOffset = u32(data, end + 16).toInt()
        if (count <= 0 || count > maximumEntries || centralOffset < 0 || centralSize < 0 || centralOffset + centralSize > end) fail(ZipArchiveError.Kind.InvalidArchive)
        val entries = mutableListOf<Central>()
        val paths = mutableSetOf<String>()
        var total = 0L
        var cursor = centralOffset
        val centralEnd = centralOffset + centralSize
        repeat(count) {
            if (u32(data, cursor) != 0x02014b50L || cursor + 46 > centralEnd) fail(ZipArchiveError.Kind.InvalidArchive)
            val compressed = u32(data, cursor + 20)
            val uncompressed = u32(data, cursor + 24)
            val nameLength = u16(data, cursor + 28)
            val next = cursor + 46 + nameLength + u16(data, cursor + 30) + u16(data, cursor + 32)
            if (u16(data, cursor + 34) != 0 || nameLength == 0 || next > centralEnd || compressed > maximumArchiveBytes || uncompressed > maximumEntryBytes ||
                uncompressed > maximumTotalBytes - total
            ) fail(ZipArchiveError.Kind.TooLarge)
            total += uncompressed
            val path = runCatching { Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(data, cursor + 46, nameLength)).toString() }.getOrElse { fail(ZipArchiveError.Kind.UnsafePath) }
            val external = u32(data, cursor + 38)
            validate(path, external)
            if (!paths.add(path.lowercase())) fail(ZipArchiveError.Kind.InvalidArchive)
            entries += Central(path, u16(data, cursor + 8), u16(data, cursor + 10), u32(data, cursor + 16), compressed.toInt(), uncompressed.toInt(), u32(data, cursor + 42).toInt(), external)
            cursor = next
        }
        if (cursor != centralEnd) fail(ZipArchiveError.Kind.InvalidArchive)
        return entries.filterNot { it.path.endsWith("/") || it.externalAttributes and 0x10L != 0L }.map { entry ->
            if (entry.uncompressedSize > spillAbove && spillDirectory != null) entry.path to ZipArchiveSource.OnDisk(spill(entry, data, centralOffset, spillDirectory))
            else entry.path to ZipArchiveSource.Bytes(extract(entry, data, centralOffset))
        }
    }

    private fun endRecord(data: ByteArray): Int {
        if (data.size < 22) fail(ZipArchiveError.Kind.InvalidArchive)
        var cursor = data.size - 22
        val lower = maxOf(0, data.size - 65_557)
        while (cursor >= lower) {
            if (u32(data, cursor) == 0x06054b50L && cursor + 22 + u16(data, cursor + 20) == data.size && u16(data, cursor + 4) == 0 && u16(data, cursor + 6) == 0 &&
                u16(data, cursor + 8) == u16(data, cursor + 10) && u16(data, cursor + 10) != 0xFFFF
            ) return cursor
            cursor -= 1
        }
        fail(ZipArchiveError.Kind.InvalidArchive)
    }

    private fun validate(path: String, externalAttributes: Long) {
        if (path.isEmpty() || path.startsWith("/") || '\\' in path) fail(ZipArchiveError.Kind.UnsafePath)
        val parts = path.removeSuffix("/").split("/")
        if (parts.isEmpty() || parts.any { it.isEmpty() || it == "." || it == ".." }) fail(ZipArchiveError.Kind.UnsafePath)
        if (((externalAttributes shr 16) and 0xF000L) == 0xA000L) fail(ZipArchiveError.Kind.UnsafePath)
    }

    private fun bodyRange(entry: Central, data: ByteArray, centralOffset: Int): IntRange {
        if (entry.flags and 1 != 0) fail(ZipArchiveError.Kind.Encrypted)
        if (entry.method != 0 && entry.method != 8) fail(ZipArchiveError.Kind.UnsupportedCompression)
        if (entry.localOffset < 0 || entry.localOffset + 30 > centralOffset || u32(data, entry.localOffset) != 0x04034b50L) fail(ZipArchiveError.Kind.InvalidArchive)
        val nameLength = u16(data, entry.localOffset + 26)
        val nameStart = entry.localOffset + 30
        val start = nameStart + nameLength + u16(data, entry.localOffset + 28)
        val end = start + entry.compressedSize
        if (u16(data, entry.localOffset + 6) != entry.flags || u16(data, entry.localOffset + 8) != entry.method || nameStart + nameLength > centralOffset ||
            !data.copyOfRange(nameStart, nameStart + nameLength).contentEquals(entry.path.toByteArray()) || end > centralOffset
        ) fail(ZipArchiveError.Kind.InvalidArchive)
        return start until end
    }

    private fun extract(entry: Central, data: ByteArray, centralOffset: Int): ByteArray {
        val range = bodyRange(entry, data, centralOffset)
        val compressed = data.copyOfRange(range.first, range.last + 1)
        val body = if (entry.method == 0) {
            if (entry.compressedSize != entry.uncompressedSize) fail(ZipArchiveError.Kind.InvalidArchive)
            compressed
        } else {
            val inflater = Inflater(true)
            try {
                inflater.setInput(compressed)
                val output = ByteArray(entry.uncompressedSize + 1)
                val written = inflater.inflate(output)
                if (written != entry.uncompressedSize) fail(ZipArchiveError.Kind.InvalidArchive)
                output.copyOf(written)
            } finally {
                inflater.end()
            }
        }
        if (crc32(body) != entry.checksum) fail(ZipArchiveError.Kind.ChecksumMismatch)
        return body
    }

    private fun spill(entry: Central, data: ByteArray, centralOffset: Int, directory: File): File {
        if (entry.method != 0) fail(ZipArchiveError.Kind.TooLarge)
        val range = bodyRange(entry, data, centralOffset)
        if (range.count() != entry.uncompressedSize) fail(ZipArchiveError.Kind.InvalidArchive)
        val file = File(directory, UUID.randomUUID().toString())
        val crc = CRC32()
        file.outputStream().use { out -> out.write(data, range.first, range.count()) }
        crc.update(data, range.first, range.count())
        if (crc.value != entry.checksum) fail(ZipArchiveError.Kind.ChecksumMismatch)
        return file
    }

    fun crc32(data: ByteArray): Long = CRC32().apply { update(data) }.value

    private fun u16(data: ByteArray, offset: Int): Int {
        if (offset < 0 || offset + 2 > data.size) fail(ZipArchiveError.Kind.InvalidArchive)
        return (data[offset].toInt() and 0xFF) or ((data[offset + 1].toInt() and 0xFF) shl 8)
    }

    private fun u32(data: ByteArray, offset: Int): Long {
        if (offset < 0 || offset + 4 > data.size) fail(ZipArchiveError.Kind.InvalidArchive)
        return (0..3).fold(0L) { value, i -> value or ((data[offset + i].toLong() and 0xFF) shl (8 * i)) }
    }

    internal fun ByteArrayOutputStream.u16(value: Int) = apply { write(value and 0xFF); write((value shr 8) and 0xFF) }

    internal fun ByteArrayOutputStream.u32(value: Long) = apply { (0..3).forEach { write(((value shr (8 * it)) and 0xFF).toInt()) } }
}

/** Streams stored entries into a ZIP file with each entry's size and SHA-256, as iOS ZipArchiveWriter. */
class ZipArchiveWriter(private val target: File, private val maximumBytes: Long) {
    private val file = RandomAccessFile(target, "rw").apply { setLength(0) }
    private val central = ByteArrayOutputStream()
    private val paths = mutableSetOf<String>()

    fun append(path: String, source: ZipArchiveSource): Pair<Long, String> {
        if (path.isEmpty() || path.startsWith("/") || path.endsWith("/") || '\\' in path || path.split("/").any { it.isEmpty() || it == "." || it == ".." }) {
            throw ZipArchiveError(ZipArchiveError.Kind.UnsafePath)
        }
        val name = path.toByteArray()
        if (!paths.add(path.lowercase()) || paths.size >= 0xFFFF || name.size > 0xFFFF) throw ZipArchiveError(ZipArchiveError.Kind.InvalidArchive)
        val size = when (source) { is ZipArchiveSource.Bytes -> source.data.size.toLong(); is ZipArchiveSource.OnDisk -> source.file.length() }
        val offset = file.filePointer
        if (offset + 30 + name.size + size + central.size() + 46 + name.size + 22 > maximumBytes || size > 0xFFFF_FFFFL) throw ZipArchiveError(ZipArchiveError.Kind.TooLarge)
        val header = ByteArrayOutputStream()
        with(ZipArchiveCodec) { header.u32(0x04034b50).u16(20).u16(0x0800).u16(0).u16(0).u16(33).u32(0).u32(size).u32(size).u16(name.size).u16(0) }
        header.write(name)
        file.write(header.toByteArray())
        val crc = CRC32()
        val hash = MessageDigest.getInstance("SHA-256")
        when (source) {
            is ZipArchiveSource.Bytes -> { crc.update(source.data); hash.update(source.data); file.write(source.data) }
            is ZipArchiveSource.OnDisk -> source.file.inputStream().use { input ->
                val buffer = ByteArray(1024 * 1024)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    crc.update(buffer, 0, read); hash.update(buffer, 0, read); file.write(buffer, 0, read)
                }
            }
        }
        val end = file.filePointer
        file.seek(offset + 14)
        file.write(ByteArrayOutputStream().also { with(ZipArchiveCodec) { it.u32(crc.value) } }.toByteArray())
        file.seek(end)
        with(ZipArchiveCodec) {
            central.u32(0x02014b50).u16(20).u16(20).u16(0x0800).u16(0).u16(0).u16(33).u32(crc.value).u32(size).u32(size).u16(name.size).u16(0).u16(0).u16(0).u16(0).u32(0).u32(offset)
        }
        central.write(name)
        return size to hash.digest().joinToString("") { "%02x".format(it) }
    }

    fun finish() {
        if (paths.isEmpty()) throw ZipArchiveError(ZipArchiveError.Kind.InvalidArchive)
        val offset = file.filePointer
        val bytes = central.toByteArray()
        file.write(bytes)
        file.write(ByteArrayOutputStream().also { with(ZipArchiveCodec) { it.u32(0x06054b50).u16(0).u16(0).u16(paths.size).u16(paths.size).u32(bytes.size.toLong()).u32(offset).u16(0) } }.toByteArray())
        file.close()
    }
}

fun ZipArchiveCodec.decodeSources(
    archive: File, maximumArchiveBytes: Long, maximumEntryBytes: Long, maximumEntries: Int,
    spillAbove: Int, spillDirectory: File,
): List<Pair<String, ZipArchiveSource>> {
    fun fail(kind: ZipArchiveError.Kind): Nothing = throw ZipArchiveError(kind)
    if (archive.length() > maximumArchiveBytes) fail(ZipArchiveError.Kind.TooLarge)
    data class Record(val path: String, val size: Long, val checksum: Long)
    val records = RandomAccessFile(archive, "r").use { file ->
        fun u16(): Int = java.lang.Short.reverseBytes(file.readShort()).toInt() and 0xFFFF
        fun u32(): Long = java.lang.Integer.reverseBytes(file.readInt()).toLong() and 0xFFFF_FFFFL
        var end = file.length() - 22
        var found = false
        while (end >= maxOf(0, file.length() - 65_557)) {
            file.seek(end)
            if (u32() == 0x06054b50L) {
                file.seek(end + 20)
                if (end + 22 + u16() == file.length()) { found = true; break }
            }
            end--
        }
        if (!found) fail(ZipArchiveError.Kind.InvalidArchive)
        file.seek(end + 4)
        if (u16() != 0 || u16() != 0) fail(ZipArchiveError.Kind.InvalidArchive)
        val count = u16()
        if (count != u16() || count !in 1..maximumEntries) fail(ZipArchiveError.Kind.InvalidArchive)
        val centralSize = u32()
        val centralOffset = u32()
        if (centralOffset + centralSize > end) fail(ZipArchiveError.Kind.InvalidArchive)
        var cursor = centralOffset
        val paths = mutableSetOf<String>()
        var total = 0L
        buildList {
            repeat(count) {
                file.seek(cursor)
                if (u32() != 0x02014b50L || cursor + 46 > centralOffset + centralSize) fail(ZipArchiveError.Kind.InvalidArchive)
                u16(); u16()
                val flags = u16()
                val method = u16()
                u16(); u16()
                val checksum = u32()
                val compressed = u32()
                val size = u32()
                val nameLength = u16()
                val extra = u16()
                val comment = u16()
                val disk = u16()
                u16()
                val external = u32()
                val offset = u32()
                val next = cursor + 46 + nameLength + extra + comment
                if (disk != 0 || nameLength == 0 || next > centralOffset + centralSize || offset + 30 > centralOffset) fail(ZipArchiveError.Kind.InvalidArchive)
                if (flags and 1 != 0) fail(ZipArchiveError.Kind.Encrypted)
                if (method != 0 && method != 8) fail(ZipArchiveError.Kind.UnsupportedCompression)
                if (size > maximumEntryBytes || compressed > maximumArchiveBytes || size > maximumArchiveBytes - total) fail(ZipArchiveError.Kind.TooLarge)
                total += size
                val name = ByteArray(nameLength).also(file::readFully)
                val path = runCatching { Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(name)).toString() }.getOrElse { fail(ZipArchiveError.Kind.UnsafePath) }
                if (path.startsWith('/') || '\\' in path || path.removeSuffix("/").split('/').any { it.isEmpty() || it == "." || it == ".." } || external shr 16 and 0xF000L == 0xA000L) fail(ZipArchiveError.Kind.UnsafePath)
                if (!paths.add(path.lowercase())) fail(ZipArchiveError.Kind.InvalidArchive)
                file.seek(offset)
                if (u32() != 0x04034b50L) fail(ZipArchiveError.Kind.InvalidArchive)
                u16()
                if (u16() != flags || u16() != method) fail(ZipArchiveError.Kind.InvalidArchive)
                file.seek(offset + 26)
                val localNameLength = u16()
                val localExtra = u16()
                if (offset + 30 + localNameLength + localExtra + compressed > centralOffset || localNameLength != nameLength || !ByteArray(localNameLength).also(file::readFully).contentEquals(name)) fail(ZipArchiveError.Kind.InvalidArchive)
                if (!path.endsWith('/') && external and 0x10L == 0L) add(Record(path, size, checksum))
                cursor = next
            }
            if (cursor != centralOffset + centralSize) fail(ZipArchiveError.Kind.InvalidArchive)
        }
    }
    return java.util.zip.ZipFile(archive).use { zip ->
        records.map { record ->
            val entry = zip.getEntry(record.path) ?: fail(ZipArchiveError.Kind.InvalidArchive)
            val crc = CRC32()
            var written = 0L
            val target = if (record.size > spillAbove) File(spillDirectory, UUID.randomUUID().toString()) else null
            val memory = if (target == null) ByteArrayOutputStream() else null
            val output = target?.outputStream() ?: memory!!
            try {
                output.use { out -> zip.getInputStream(entry).use { input ->
                    val buffer = ByteArray(128 * 1024)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        written += count
                        if (written > record.size) fail(ZipArchiveError.Kind.InvalidArchive)
                        crc.update(buffer, 0, count)
                        out.write(buffer, 0, count)
                    }
                } }
                if (written != record.size) fail(ZipArchiveError.Kind.InvalidArchive)
                if (crc.value != record.checksum) fail(ZipArchiveError.Kind.ChecksumMismatch)
                record.path to if (target == null) ZipArchiveSource.Bytes(memory!!.toByteArray()) else ZipArchiveSource.OnDisk(target)
            } catch (error: Exception) { target?.delete(); throw error }
        }
    }
}
