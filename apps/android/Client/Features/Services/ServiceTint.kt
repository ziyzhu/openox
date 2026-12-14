package ai.openox.ox.client.features.services

import ai.openox.ox.android.remote.ServiceRow
import androidx.compose.ui.graphics.Color

fun Color(hex: UInt): Color = Color(0xFF000000.toInt() or hex.toInt())

val ServiceRow.tint: Color get() = Color(hex = tintHex(domain))

private val brandedTints = mapOf("ios:browser" to 0x007AFFu)

private fun tintHex(domain: String): UInt = brandedTints[domain] ?: tintFor(domain)

private fun tintFor(seed: String): UInt {
    var hash = 0x811c9dc5u
    for (byte in seed.encodeToByteArray()) hash = (hash xor byte.toUByte().toUInt()) * 0x01000193u
    val red = 0x40u + (hash and 0x7fu)
    val green = 0x40u + ((hash shr 8) and 0x7fu)
    val blue = 0x40u + ((hash shr 16) and 0x7fu)
    return (red shl 16) or (green shl 8) or blue
}
